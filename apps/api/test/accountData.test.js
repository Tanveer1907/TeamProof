import { randomUUID } from 'node:crypto';
import { it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { connectDB, closeDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';
import { User } from '../src/models/User.js';
import { Session } from '../src/models/Session.js';

beforeAll(async () => {
  expect((await connectDB(testUri)).connection.name).toBe('teamproof_v2_test');
});
afterAll(closeDB);

async function signUp() {
  const data = { name: 'Synthetic test', password: randomUUID(), email: randomUUID() + '@example.invalid' };
  const r = await request(app).post('/api/v1/auth/register').send(data).expect(201);
  const cookie = r.headers['set-cookie'][0].split(';')[0];
  const call = (url, body) => request(app).post('/api/v1/' + url).set('Cookie', cookie).send(body);
  const erase = () => call('account', { action: 'delete', password: data.password, confirm: 'DELETE' });
  return { ...data, id: r.body.user._id, cookie, call, erase };
}

it('exports only personal fields after reauthentication and stores no reusable cookie in the database', async () => {
  const a = await signUp();
  const session = await Session.findOne({ user: a.id }).select('+sessionId').lean();
  expect(session.sessionId === a.cookie.split('=')[1]).toBe(false);
  expect(session.sessionId.startsWith('sha256:')).toBe(true);
  await a.call('account', { action: 'export', password: randomUUID() }).expect(403);
  await a.call('account', { action: 'export', password: a.password, user: a.id }).expect(400);
  const r = await a.call('account', { action: 'export', password: a.password }).expect(200);
  expect(r.headers['cache-control']).toContain('no-store');
  expect(r.body).toEqual({ generatedAt: expect.any(String), profile: {
    name: a.name, email: a.email, role: 'student', createdAt: expect.any(String), bio: '',
  }, retained: [] });
  await a.call('account', { action: 'delete', password: a.password }).expect(400);
});

it('blocks active account removal, verifies departure and irreversibly removes an isolated test profile', async () => {
  const leader = await signUp();
  const subject = await signUp();
  const r = await leader.call('projects', { title: 'Project access', description: 'Synthetic test only' }).expect(201);
  const project = 'projects/' + r.body.project._id;
  await leader.call(project + '/members', { email: subject.email }).expect(201);
  await leader.call(project + '/leave', { confirm: 'LEAVE' }).expect(409);
  await subject.erase().expect(409);
  await subject.call(project + '/leave', { confirm: 'LEAVE' }).expect(204);
  await subject.call('reports', { kind: 'progress', projectId: r.body.project._id }).expect(403);
  await subject.erase().expect(204);
  await request(app).get('/api/v1/auth/me').set('Cookie', subject.cookie).expect(401);
  await request(app).post('/api/v1/auth/login').send({ email: subject.email, password: subject.password }).expect(401);
  const profile = await User.findById(subject.id);
  expect(profile.name).toBe('Deleted account');
  expect(profile.email).not.toBe(subject.email);
  await leader.erase().expect(409);
});

it('refuses account deletion and activation during an interrupted membership write', async () => {
  const subject = await signUp();
  const leader = await signUp();
  const r = await leader.call('projects', { title: 'Membership guard', description: 'Synthetic test only' }).expect(201);
  const members = 'projects/' + r.body.project._id + '/members';
  const key = randomUUID();
  await User.updateOne({ _id: subject.id }, { $set: { membershipWrite: key }, $inc: { membershipRevision: 1 } });
  await subject.erase().expect(409);
  await leader.call(members, { email: subject.email }).expect(409);
  await subject.call('projects', { title: 'Unavailable', description: 'Synthetic test only' }).expect(409);
  await User.updateOne({ _id: subject.id, membershipWrite: key }, { $unset: { membershipWrite: 1 } });
  await subject.erase().expect(204);
  const closed = await User.findById(subject.id);
  await leader.call(members, { email: closed.email }).expect(404);
});
