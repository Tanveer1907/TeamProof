import { createHash, randomBytes, randomInt } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { testUri } from '../src/config/local.js';
import { connectDB, closeDB } from '../src/config/db.js';
import { openGitHubStore } from '../src/services/githubStore.js';
import { createGitHubSync } from '../src/services/githubSync.js';

beforeAll(async () => {
  const db = await connectDB(testUri);
  expect(db.connection.name).toBe('teamproof_v2_test');
});
afterAll(closeDB);

const id = () => randomBytes(12).toString('hex');
const numeric = () => randomInt(1000000, 100000000000);
const yes = () => true;
async function setup() {
  const scope = { installationId: numeric(), repositoryId: numeric(), fullName: 'Sandbox/Local' };
  const lease = { projectId: id(), generation: 1, ...scope };
  const key = createHash('sha256').update(JSON.stringify(lease)).digest('hex');
  let clock = Date.parse('2026-03-17T11:00:00Z');
  let allow = true;
  const options = { authorize: () => allow, now: () => clock };
  const store = await openGitHubStore(lease, options);
  expect(await store.activate()).toBe(true);
  const candidate = { userId: id(), githubUserId: numeric(), verifiedAt: new Date(clock).toISOString(),
    installationId: scope.installationId, repositoryId: scope.repositoryId };
  return { scope, lease, key, store, candidate, options, next: { key, revision: 1, commits: [], pulls: [] },
    advance: ms => { clock += ms; }, deny: () => { allow = false; } };
}

it('persists bounded GitHub observations across worker restarts without raw patches or account IDs', async () => {
  const f = await setup();
  const repo = { id: f.scope.repositoryId, full_name: f.scope.fullName };
  const sha = 'a'.repeat(40);
  const transport = async url => {
    const path = new URL(url).pathname.replace('/repos/' + f.scope.fullName, '');
    if (path === '/app/installations/' + f.scope.installationId + '/access_tokens') {
      return Response.json({ token: 'synthetic', repositories: [repo],
        expires_at: new Date(f.options.now() + 3600000).toISOString(),
        permissions: { contents: 'read', pull_requests: 'read' } }, { status: 201 });
    }
    if (!path) return Response.json(repo);
    if (path === '/commits') return Response.json([{
      sha, author: { id: 423 }, commit: { committer: { date: f.candidate.verifiedAt } },
    }]);
    if (path === '/commits/' + sha) return new Response('diff --git a/file b/file\n+private');
    if (path === '/pulls') return Response.json([]);
    throw new Error('Unexpected transport');
  };
  async function run() {
    const store = await openGitHubStore(f.lease, f.options);
    return createGitHubSync(f.scope, {
      projectId: f.lease.projectId, generation: 1, authorize: store.authorize, now: f.options.now,
      appJwt: () => 'synthetic', transport, store,
    }).sync();
  }
  expect(await run()).toMatchObject({ changed: true, revision: 1, commits: 1 });
  expect(await run()).toMatchObject({ changed: false, revision: 1 });
  const saved = await f.store.read(f.key);
  expect(saved.commits[0].patchHash).toHaveLength(64);
  expect(JSON.stringify(saved)).not.toMatch(/synthetic|private|authorAccountId/);
  await f.store.revoke();
});

it('enforces one-to-one links within and across active leases and projects only personal status', async () => {
  const [a, b] = await Promise.all([setup(), setup()]);
  const candidate = a.candidate;
  const other = { ...candidate, userId: id() };
  const linked = await Promise.all([a.store.link(candidate), a.store.link(other)]);
  expect(linked.filter(Boolean)).toHaveLength(1);
  const winner = linked[0] ? candidate : other;
  expect(await a.store.link(winner)).toBe(true);
  expect(await a.store.link({ ...winner, githubUserId: numeric() })).toBe(false);
  expect(await b.store.link({ ...b.candidate, githubUserId: winner.githubUserId })).toBe(false);
  expect(await b.store.link({ ...b.candidate, userId: winner.userId })).toBe(false);
  expect(await a.store.projection(winner.userId)).toEqual({ linked: true, verifiedAt: winner.verifiedAt, revision: 0 });
  expect(await a.store.projection(id())).toEqual({ linked: false, verifiedAt: null, revision: 0 });
  expect(await a.store.unlink(winner)).toBe(true);
  expect(await a.store.unlink(winner)).toBe(false);
  expect(await a.store.link(winner)).toBe(false);
  a.advance(20);
  expect(await a.store.link({ ...winner, verifiedAt: new Date(a.options.now()).toISOString() })).toBe(true);
  expect(await a.store.unlink(winner)).toBe(false);
  await a.store.revoke();
  expect(await b.store.link({ ...b.candidate, githubUserId: winner.githubUserId })).toBe(true);
  await b.store.revoke();
});

it('serializes revisions and rejects a write racing revocation or a delayed previous generation', async () => {
  const { store, lease, key, next, options } = await setup();
  const write = () => store.compareAndSwap(lease, 0, next, yes);
  expect((await Promise.all([write(), write()])).filter(Boolean)).toHaveLength(1);
  expect(await store.activate()).toBe(true);
  expect(await store.read(key)).toEqual(next);
  const replacement = await openGitHubStore({ ...lease, generation: 2 }, options);
  expect(await replacement.activate()).toBe(false);
  expect(await store.compareAndSwap(lease, 1, { ...next, revision: 2 }, async () => {
    await store.revoke();
    return true;
  })).toBe(false);
  expect(await store.revoke()).toBe(false);
  expect(await store.activate()).toBe(false);
  await expect(store.read(key)).rejects.toMatchObject({ code: 'revoked' });
  expect(await replacement.activate()).toBe(true);
  expect(await store.revoke()).toBe(false);
  expect(await store.authorize(lease)).toBe(false);
  expect(await replacement.authorize({ ...lease, generation: 2 })).toBe(true);
  await replacement.revoke();
});

it('fails closed on invalid scope, oversized input, prohibited raw data, expired verification and policy loss', async () => {
  const { store, candidate, lease, key, next, advance, deny } = await setup();
  expect(await store.link({ ...candidate, installationId: numeric() })).toBe(false);
  advance(300001);
  expect(await store.link(candidate)).toBe(false);
  const row = { sha: 'd'.repeat(40), at: candidate.verifiedAt, patchHash: null };
  for (const commits of [[{ ...row, diff: 'private' }], [row, row], Array(121).fill(row)]) {
    await expect(store.compareAndSwap(lease, 0, { ...next, commits }, yes)).rejects.toMatchObject({ code: 'invalid' });
  }
  expect(await store.read(key)).toBeNull();
  expect(await store.compareAndSwap(lease, 0, next, () => false)).toBe(false);
  deny();
  expect(await store.projection(candidate.userId)).toBeNull();
  expect(await store.compareAndSwap(lease, 0, next, yes)).toBe(false);
  await expect(store.read(key)).rejects.toMatchObject({ code: 'revoked' });
  expect(await store.revoke()).toBe(true);
});
