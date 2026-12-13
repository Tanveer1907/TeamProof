import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createAppSigner, startAssociation } from '../src/services/githubIdentity.js';
import { createGitHubSync } from '../src/services/githubSync.js';

const scope = { installationId: 57, repositoryId: 83, fullName: 'Workshop/Navigation' };
const repository = { id: 83, full_name: scope.fullName };
const now = () => Date.parse('2026-03-17T11:00:00Z');
const date = seconds => new Date(now() + seconds * 1000).toISOString();
const clientId = 'synthetic';
const session = { userId: 'local', sessionId: 'browser', membershipVersion: '2' };
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

it('signs a nine-minute RS256 assertion with an ephemeral private key', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const [header, payload, signature] = createAppSigner({ key: privateKey, clientId, now })().split('.');
  expect(JSON.parse(Buffer.from(header, 'base64url'))).toEqual({ typ: 'JWT', alg: 'RS256' });
  expect(JSON.parse(Buffer.from(payload, 'base64url'))).toEqual({
    iat: now() / 1000 - 60, exp: now() / 1000 + 480, iss: clientId,
  });
  expect(verify('RSA-SHA256', Buffer.from(header + '.' + payload), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
  expect(() => createAppSigner({ key: publicKey, clientId })).toThrow();
});

function association(repo = repository) {
  let time = now();
  const authorize = vi.fn(() => true);
  const transport = vi.fn(async url => {
    if (url === 'https://github.com/login/oauth/access_token') {
      return json({ token_type: 'bearer', access_token: 'ghu_synthetic' });
    }
    if (url === 'https://api.github.com/user') return json({ type: 'User', id: 432, login: 'ignored' });
    if (url === 'https://api.github.com/user/installations/57/repositories?per_page=10') {
      return json({ total_count: 1, repositories: [repo] });
    }
    throw new Error('Unexpected target');
  });
  const flow = startAssociation(scope, session, {
    clientId, callback: 'https://sandbox.invalid/callback', authorize, transport,
    clientSecret: () => 'synthetic', now: () => time,
  });
  const query = new URL(flow.url).searchParams;
  return { flow, query, authorize, transport, response: { code: 'code', state: query.get('state') },
    expire: () => { time += 300000; } };
}

it('binds a PKCE exchange to one person and repository, returning no token or login', async () => {
  const { flow, query, transport, response } = association();
  expect(await flow.finish(session, response)).toEqual({
    userId: 'local', githubUserId: 432, repositoryId: 83, installationId: 57, verifiedAt: date(0),
  });
  const verifier = new URLSearchParams(transport.mock.calls[0][1].body).get('code_verifier');
  expect(query.get('code_challenge')).toBe(createHash('sha256').update(verifier).digest('base64url'));
  await expect(flow.finish(session, response)).rejects.toThrow();
  expect(transport).toHaveBeenCalledTimes(3);
});

it('denies expired, substituted, revoked and cross-repository associations', async () => {
  for (const field of ['state', 'userId', 'sessionId', 'membershipVersion', 'expired', 'revoked']) {
    const f = association();
    if (field === 'expired') f.expire();
    if (field === 'revoked') f.authorize.mockReturnValue(false);
    if (field === 'state') f.response.state = 'wrong';
    await expect(f.flow.finish({ ...session, [field]: 'different' }, f.response)).rejects.toThrow();
    expect(f.transport).not.toHaveBeenCalled();
  }
  const wrong = association({ ...repository, id: 42 });
  await expect(wrong.flow.finish(session, wrong.response)).rejects.toThrow();
});

function fixture() {
  const sha = 'f'.repeat(40);
  const pull = { number: 2, state: 'open', head: { sha }, updated_at: date(-10), merged_at: null,
    base: { repo: repository } };
  const transport = vi.fn(async url => {
    const path = new URL(url).pathname.replace('/repos/' + scope.fullName, '');
    if (path === '/app/installations/57/access_tokens') return json({
      token: 'synthetic', permissions: { contents: 'read', pull_requests: 'read' },
      repositories: [repository], expires_at: date(3600),
    }, 201);
    if (!path) return json(repository);
    if (path === '/commits') return json([{ sha, commit: { committer: { date: date(-5) } }, author: { id: 432 } }]);
    if (path === '/commits/' + sha) return new Response('diff --git a/file b/file\n+restricted');
    if (path === '/pulls') return json([pull]);
    if (path === '/pulls/2/reviews') return json([{ id: 3, state: 'APPROVED', commit_id: sha, submitted_at: date(-11) }]);
    throw new Error('Unexpected request');
  });
  let saved;
  const store = {
    read: () => saved,
    compareAndSwap: vi.fn(async (lease, expected, next, valid) => {
      if (!await valid() || lease.generation !== 1 || (saved?.revision ?? 0) !== expected) return false;
      saved = next;
      return true;
    }),
  };
  const authorize = vi.fn(() => true);
  const worker = createGitHubSync(scope, {
    generation: 1, projectId: 'b'.repeat(24), authorize, appJwt: () => 'mock', now, transport, store,
  });
  return { ...worker, pull, transport, authorize, store };
}

it('replays safely, drops raw material and reconciles reviews without regressing a merge', async () => {
  const f = fixture();
  expect(await f.sync()).toMatchObject({ changed: true, revision: 1 });
  expect(await f.sync()).toMatchObject({ changed: false, revision: 1 });
  expect(f.store.compareAndSwap).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(f.store.read())).not.toMatch(/restricted|synthetic|authorAccountId/);
  expect(f.store.read().commits[0].patchHash).toHaveLength(64);
  f.pull.head.sha = 'a'.repeat(40);
  f.pull.updated_at = date(-8);
  expect(await f.sync({ reviewLimit: 0 })).toMatchObject({ revision: 2 });
  expect(f.store.read().pulls[0].reviews).toBeUndefined();
  Object.assign(f.pull, { state: 'closed', merged_at: date(-4), updated_at: date(-4) });
  await f.sync();
  Object.assign(f.pull, { state: 'open', merged_at: null, updated_at: date(-7) });
  expect(await f.sync()).toMatchObject({ changed: false, revision: 3 });
  expect(f.store.read().pulls[0].state).toBe('merged');
});

it('surfaces conflicting revisions and tolerates a lost write acknowledgement', async () => {
  const f = fixture();
  f.store.compareAndSwap.mockResolvedValueOnce(false);
  await expect(f.sync()).rejects.toMatchObject({ code: 'conflict' });
  const write = f.store.compareAndSwap.getMockImplementation();
  f.store.compareAndSwap.mockImplementationOnce(async (...args) => {
    await write(...args);
    throw new Error('restricted');
  });
  await expect(f.sync()).rejects.toMatchObject({ code: 'unavailable', message: 'GitHub synchronization unavailable' });
  expect(await f.sync()).toMatchObject({ changed: false, revision: 1 });
});

it('aborts a revoked worker and prevents an in-flight commit and all retries', async () => {
  const f = fixture();
  const write = f.store.compareAndSwap.getMockImplementation();
  f.store.compareAndSwap.mockImplementationOnce(async (...args) => {
    f.revoke();
    return write(...args);
  });
  await expect(f.sync()).rejects.toMatchObject({ code: 'revoked' });
  expect(f.store.read()).toBeUndefined();
  expect(f.transport.mock.calls[0][1].signal.aborted).toBe(true);
  f.transport.mockClear();
  await expect(f.sync()).rejects.toMatchObject({ code: 'revoked' });
  expect(f.transport).not.toHaveBeenCalled();
});
