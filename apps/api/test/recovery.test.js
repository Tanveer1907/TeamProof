import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { app } from '../src/server.js';
import { testUri } from '../src/config/local.js';
import { connectDB, closeDB } from '../src/config/db.js';
import { Session, sessionIsCurrent } from '../src/models/Session.js';
import { createEvidenceSchema } from '../src/validators/schemas.js';
import { User } from '../src/models/User.js';
import { testRecoveryMessage } from '../src/services/recoveryDelivery.js';

const auth = '/api/v1/auth/';
const post = (path, body) => request(app).post(auth + path).send(body);
const email = () => randomUUID() + '@example.invalid';
const forget = address => post('forgot-password', { email: address });
const reset = (token, newPassword = randomUUID()) => post('reset-password', { token, newPassword });
const me = cookie => request(app).get(auth + 'me').set('Cookie', cookie);
const cookie = res => res.headers['set-cookie'][0].split(';')[0];

async function account() {
  const credentials = { email: email(), password: randomUUID() };
  const res = await post('register', { name: 'Recovery example', ...credentials }).expect(201);
  return { ...credentials, id: res.body.user._id, cookie: cookie(res) };
}

async function issue(address) {
  await forget(address).expect(202);
  return testRecoveryMessage(address).token;
}

describe('Local recovery and session retirement', () => {
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
  });
  afterAll(closeDB);

  it('keeps the same response for unknown accounts and stores only a hidden digest', async () => {
    const a = await account();
    const missing = email();
    const absent = await forget(missing).expect(202);
    const known = await forget(a.email.toUpperCase()).expect(202);
    expect(absent.body).toEqual(known.body);
    expect(known.headers['cache-control']).toBe('private, no-store');
    expect(known.headers['set-cookie']).toBeUndefined();
    expect(testRecoveryMessage(missing)).toBeUndefined();
    const { token, expiresAt } = testRecoveryMessage(a.email);
    expect(token.length).toBe(43);
    expect(expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(15 * 60 * 1000);
    const stored = await User.findById(a.id).select('+recoveryDigest +recoveryExpires').lean();
    expect(stored.recoveryDigest).toBe(createHash('sha256').update(token).digest('hex'));
    expect(stored.recoveryExpires).toEqual(expiresAt);
    expect(JSON.stringify(stored).includes(token)).toBe(false);
    expect(await User.findById(a.id).lean()).not.toHaveProperty('recoveryDigest');
    expect((await me(a.cookie).expect(200)).body.user).not.toHaveProperty('recoveryDigest');
  });

  it('accepts only one racing reset and invalidates every old session for just that user', async () => {
    const a = await account();
    const b = await account();
    const second = cookie(await post('login', { email: a.email, password: a.password }).expect(200));
    const token = await issue(a.email);
    const passwords = [randomUUID(), randomUUID()];
    const results = await Promise.all(passwords.map(password => reset(token, password)));
    expect(results.map(r => r.status).sort()).toEqual([200, 400]);
    expect(results.every(r => !r.headers['set-cookie'] && r.headers['cache-control'] === 'private, no-store')).toBe(true);
    await reset(token).expect(400);
    await me(a.cookie).expect(401);
    await me(second).expect(401);
    await me(b.cookie).expect(200);
    expect(await Session.countDocuments({ user: a.id })).toBe(0);
    await post('login', { email: a.email, password: a.password }).expect(401);
    const password = passwords[results.findIndex(r => r.status === 200)];
    const signed = await post('login', { email: a.email, password }).expect(200);
    await me(cookie(signed)).expect(200);
  });

  it('rejects superseded and expired tokens without changing a password or ending a valid session', async () => {
    const a = await account();
    const old = await issue(a.email);
    const next = await issue(a.email);
    await reset(old).expect(400);
    await reset(next, a.password).expect(400);
    await User.updateOne({ _id: a.id }, { $set: { recoveryExpires: new Date(0) } });
    await reset(next).expect(400);
    await me(a.cookie).expect(200);
    await post('login', { email: a.email, password: a.password }).expect(200);
  });

  it('retires a pending token on password change and denies a late session from the prior version', async () => {
    const a = await account();
    const other = cookie(await post('login', { email: a.email, password: a.password }).expect(200));
    const token = await issue(a.email);
    const newPassword = randomUUID();
    await post('change-password', { currentPassword: a.password, newPassword }).set('Cookie', a.cookie).expect(200);
    await reset(token).expect(400);
    await me(other).expect(401);
    await me(a.cookie).expect(401);
    // Simulate an earlier successful password check whose session insert completed late.
    await Session.create({ sessionId: other.split('=')[1], user: a.id, sessionVersion: 0,
      expiresAt: new Date(Date.now() + 60000) });
    expect(await sessionIsCurrent(other.split('=')[1], a.id)).toBe(false);
    await me(other).expect(401);
    const fresh = await post('login', { email: a.email, password: newPassword }).expect(200);
    expect(await sessionIsCurrent(cookie(fresh).split('=')[1], a.id)).toBe(true);
    await me(cookie(fresh)).expect(200);
  });

  it('rejects malformed input, query and actor overrides and weak credentials', async () => {
    const a = await account();
    const token = await issue(a.email);
    await post('register', { name: 'Example', email: email(), password: 'short' }).expect(400);
    await post('forgot-password?query=1', { email: a.email }).expect(400);
    await post('forgot-password', { email: [a.email] }).expect(400);
    await post('reset-password?query=1', { token, newPassword: randomUUID() }).expect(400);
    await post('reset-password', { token, newPassword: randomUUID(), user: a.id }).expect(400);
    await reset(token, 'short').expect(400);
    await reset(token, ' '.repeat(30)).expect(400);
    await reset(token, 'a'.repeat(257)).expect(400);
    await reset(token).expect(200);
  });

  it('throttles repeated requests for a normalized address including an unknown one', async () => {
    const address = email();
    for (let i = 0; i < 5; i++) await forget(address).expect(202);
    await forget(address.toUpperCase()).expect(429);
  });
});

it('limits evidence references to credential-free web links', () => {
  const valid = externalUrl => createEvidenceSchema.safeParse({
    title: 'Report', description: 'A synthetic report.', category: 'Documentation', externalUrl,
  }).success;
  expect(valid('https://example.invalid/notes')).toBe(true);
  expect(valid('data:text/plain,example')).toBe(false);
  expect(valid('file:///unavailable')).toBe(false);
  expect(valid('https://author@example.invalid/notes')).toBe(false);
});
