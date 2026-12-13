import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { afterAll, beforeAll, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';
import { Project } from '../src/models/Project.js';
import { Activity } from '../src/models/Activity.js';
import { Membership } from '../src/models/Membership.js';
import { User } from '../src/models/User.js';
import { projectAccess } from '../src/services/authority.js';
import { inspectReservation, reconcileReservation, reserveChange } from '../src/services/projectMembershipRecovery.js';

const body = { title: 'Recovery case', description: 'Synthetic project' };
const workerFile = new URL('./fixtures/interruptedMembershipRecovery.mjs', import.meta.url);
beforeAll(async () => {
  expect((await connectDB(testUri)).connection.name).toBe('teamproof_v2_test');
  await Promise.all([Project.init(), Membership.init()]);
});
afterAll(closeDB);

async function register() {
  const result = await request(app).post('/api/v1/auth/register').send({
    name: 'Recovery user', password: randomUUID(), email: randomUUID() + '@example.invalid',
  }).expect(201);
  const cookie = result.headers['set-cookie'][0].split(';')[0];
  const create = (key, data = body) => request(app).post('/api/v1/projects')
    .set('Cookie', cookie).set('Idempotency-Key', key).send(data);
  return { id: result.body.user._id, create };
}

async function inspect(user) {
  const review = await inspectReservation(user);
  const snapshot = await Promise.all([
    User.findById(user).select('membershipWrite membershipRevision').lean(),
    Project.findById(review.projectId).select('+commandHolder').lean(),
    Membership.find({ project: review.projectId }).lean(),
    Activity.find({ project: review.projectId }).lean(),
  ]);
  return { review, proof: {
    fingerprint: review.fingerprint, writersStopped: true, holderCannotResume: true, recordsReconciled: true,
    snapshotSha256: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'),
  } };
}

it('binds creation retries to the same account, request and current authority without exposing the key', async () => {
  const a = await register();
  const b = await register();
  const key = randomUUID();
  await a.create('invalid').expect(400);
  await a.create(key, { ...body, startDate: 'invalid' }).expect(400);
  const first = await a.create(key).expect(201);
  const again = await a.create(key).expect(200);
  const project = first.body.project._id;
  expect(again.body.project._id).toBe(project);
  expect(JSON.stringify([first.body, again.body])).not.toMatch(/creationKey|creationDigest|membershipWrite/);
  await a.create(key, { ...body, title: 'Different payload' }).expect(409);
  const other = await b.create(key).expect(201);
  expect(other.body.project._id).not.toBe(project);
  await Membership.updateOne({ project, user: a.id }, { $set: { status: 'left' } });
  await a.create(key).expect(409);
  expect(await Project.countDocuments({ owner: a.id })).toBe(1);
});

it.each(['reservation', 'project', 'audit'])('recovers a terminated writer after %s', async stage => {
  const account = await register();
  const key = randomUUID();
  const worker = fork(workerFile, [account.id, key, stage], { execArgv: [] });
  const done = once(worker, 'exit');
  try {
    expect((await Promise.race([once(worker, 'message'), done]))[0]).toBe('ready');
    expect(worker.kill('SIGKILL')).toBe(true);
    expect(await done).toEqual([null, 'SIGKILL']);
  } finally {
    if (worker.connected) worker.send('release');
    await done;
  }
  await account.create(key).expect(409);
  const { review, proof } = await inspect(account.id);
  expect(review.outcome).toBe(stage === 'reservation' ? 'no-project-write' : 'finish-creation');
  expect(await projectAccess(review.projectId, account.id)).toBeNull();
  await expect(reconcileReservation(account.id, { ...proof, writersStopped: false })).rejects.toThrow();
  await expect(reconcileReservation(account.id, { ...proof, fingerprint: '0'.repeat(64) })).rejects.toThrow();
  await reconcileReservation(account.id, proof);
  await expect(reconcileReservation(account.id, proof)).rejects.toThrow();
  const retry = await account.create(key).expect(stage === 'reservation' ? 201 : 200);
  const project = retry.body.project._id;
  if (stage !== 'reservation') expect(project).toBe(review.projectId);
  expect(await Project.countDocuments({ owner: account.id })).toBe(1);
  expect(await Activity.countDocuments({ project, action: 'project_created' })).toBe(1);
  expect(await Membership.countDocuments({ project, role: 'owner' })).toBe(1);
  expect((await projectAccess(project, account.id)).membership.role).toBe('owner');
}, 15000);

it.each([true, false])('releases only the bound join command, preserving activation %s', async active => {
  const owner = await register();
  const member = await register();
  const result = await owner.create(randomUUID()).expect(201);
  const project = result.body.project._id;
  const holder = randomUUID();
  await Project.updateOne({ _id: project }, { $set: { commandHolder: holder, commandStartedAt: new Date() } });
  await reserveChange(await User.findById(member.id), {
    kind: 'join', project, actor: owner.id, holder, role: 'member',
  });
  if (active) await Membership.create({ project, user: member.id, role: 'member' });
  const { review, proof } = await inspect(member.id);
  expect(review.outcome).toBe(active ? 'joined' : 'no-activation');
  await Project.updateOne({ _id: project }, { $set: { commandHolder: randomUUID() } });
  await expect(reconcileReservation(member.id, proof)).rejects.toThrow();
  await Project.updateOne({ _id: project }, { $set: { commandHolder: holder } });
  await reconcileReservation(member.id, (await inspect(member.id)).proof);
  expect(Boolean(await projectAccess(project, member.id))).toBe(active);
  expect((await Project.findById(project).select('+commandHolder')).commandHolder).toBeUndefined();
});
