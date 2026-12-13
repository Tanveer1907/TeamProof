import { describe, expect, it, vi } from 'vitest';
import { createGitHubReader } from '../src/services/githubReadOnly.js';

const binding = { installationId: 57, repositoryId: 83, fullName: 'Workshop/Navigation' };
const repository = { id: binding.repositoryId, full_name: binding.fullName };
const sha = 'a'.repeat(40);
const now = Date.parse('2026-03-17T11:00:00Z');
const date = delta => new Date(now + delta).toISOString();
const commit = (hash = sha) => ({
  sha: hash, commit: { committer: { date: date(-1000) }, message: 'restricted' },
  author: { id: 567, email: 'redacted@example.invalid' },
});
const pull = {
  number: 4, state: 'closed', merged_at: date(-1000), updated_at: date(-1000), head: { sha }, base: { repo: repository },
};
const diff = 'diff --git a/file b/file\n@@ -1 +1 @@\n-old\n+new\n';
const response = (result, status = 200, headers = {}) =>
  new Response(typeof result === 'string' ? result : JSON.stringify(result), { status, headers });

function setup({ override = () => null, authorize = async () => true, grant = {}, scope = binding } = {}) {
  let clock = now;
  const transport = vi.fn(async (url, options) => {
    const target = new URL(url);
    const path = target.pathname.replace('/repos/' + binding.fullName, '');
    const custom = override(path, options, target.searchParams);
    if (custom) return custom;
    if (path === '/app/installations/57/access_tokens') return response({
      token: 'synthetic', expires_at: new Date(clock + 3600000).toISOString(),
      permissions: { contents: 'read', pull_requests: 'read', metadata: 'read' },
      repositories: [repository], ...grant,
    }, 201);
    if (path === '') return response(repository);
    if (path === '/commits') return response([commit()]);
    if (path === '/pulls') return response([pull]);
    if (path === '/pulls/4/reviews') return response([
      { id: 1, commit_id: sha, state: 'APPROVED', submitted_at: date(-1000), body: 'restricted' },
      { id: 2, commit_id: 'b'.repeat(40), state: 'CHANGES_REQUESTED', submitted_at: date(-2000) },
      { id: 3, state: 'PENDING' },
    ]);
    if (path === '/commits/' + sha) return response(diff);
    throw new Error('Unexpected request');
  });
  const appJwt = vi.fn(async () => 'synthetic-jwt');
  const reader = createGitHubReader(scope, { transport, authorize, appJwt, now: () => clock });
  return { ...reader, transport, appJwt, advance: ms => { clock += ms; } };
}

describe('Unwired GitHub App reader with injected synthetic HTTP', () => {
  it('mints a scoped token and reads commit diffs and pull review context without profiles or bodies', async () => {
    const f = setup();
    const data = await f.backfill();
    expect(f.transport.mock.calls[0][0]).toBe('https://api.github.com/app/installations/57/access_tokens');
    expect(JSON.parse(f.transport.mock.calls[0][1].body)).toEqual({
      repository_ids: [83], permissions: { contents: 'read', pull_requests: 'read' },
    });
    expect(f.transport.mock.calls.slice(1).every(([url, options]) =>
      url.startsWith('https://api.github.com/repos/Workshop/Navigation') && options.method === 'GET' &&
      options.redirect === 'error' && options.headers.Authorization === 'Bearer synthetic')).toBe(true);
    expect(data.commits).toEqual([{ sha, at: date(-1000), authorAccountId: 567, diff }]);
    expect(data.pulls[0]).toMatchObject({ number: 4, head: sha, state: 'merged' });
    expect(data.pulls[0].reviews.map(r => r.currentHead)).toEqual([true, false]);
    expect(JSON.stringify(data)).not.toMatch(/restricted|example\.invalid|synthetic/);
  });

  it('rejects untrusted paths or invalid bounds before any request', async () => {
    expect(() => setup({ scope: { ...binding, fullName: 'Workshop/..' } })).toThrow();
    const f = setup();
    for (const options of [{ days: 31 }, { pages: 4 }, { diffLimit: 6 }, { repository: 'Other' }]) {
      await expect(f.backfill(options)).rejects.toMatchObject({ code: 'invalid' });
    }
    expect(f.transport).not.toHaveBeenCalled();
  });

  it('fails closed when the token is broader, missing a repository, expired or bound elsewhere', async () => {
    for (const grant of [{ repositories: [] }, { repositories: [repository, repository] },
      { permissions: { contents: 'write', pull_requests: 'read' } }, { expires_at: date(-1000) },
      { repositories: [{ ...repository, id: 89 }] }]) {
      const f = setup({ grant });
      await expect(f.backfill()).rejects.toThrow('GitHub read unavailable');
      expect(f.transport).toHaveBeenCalledTimes(1);
    }
  });

  it('deduplicates repeated pages and signals the page limit without following Link URLs', async () => {
    const f = setup({ override: path => path === '/commits'
      ? response(Array.from({ length: 20 }, () => commit()), 200, { Link: '<https://example.invalid/>; rel="next"' }) : null });
    const data = await f.backfill({ pages: 2, days: 1, reviewLimit: 0, diffLimit: 0 });
    expect(data.commits).toHaveLength(1);
    expect(data.truncated).toEqual(['commits']);
    const urls = f.transport.mock.calls.map(([url]) => url);
    expect(urls.some(url => url.endsWith('page=2'))).toBe(true);
    expect(urls.some(url => url.includes('example.invalid'))).toBe(false);
    expect(data.commits[0]).not.toHaveProperty('diff');
    expect(data.pulls[0]).not.toHaveProperty('reviews');
  });

  it('drops oversized patches instead of handing downstream analysis a partial diff', async () => {
    const f = setup({ override: path => path.startsWith('/commits/') ? response(diff + 'x'.repeat(65536)) : null });
    const result = await f.backfill();
    expect(result.commits[0].diff).toBeNull();
    expect(result.truncated).toEqual(['diff-' + sha]);
  });

  it('renews on expiry and retries an expired installation request only once', async () => {
    let attempts = 0;
    const f = setup({ override: path => path === '/commits' && attempts++ === 0 ? response('', 401) : null });
    await f.backfill();
    expect(f.appJwt).toHaveBeenCalledTimes(2);
    await f.backfill();
    expect(f.appJwt).toHaveBeenCalledTimes(2);
    f.advance(3560000);
    await f.backfill({ days: 2 });
    expect(f.appJwt).toHaveBeenCalledTimes(3);
    const expired = setup({ override: path => path === '/pulls' ? response('', 401) : null });
    await expect(expired.backfill()).rejects.toMatchObject({ code: 'revoked' });
    expect(expired.appJwt).toHaveBeenCalledTimes(2);
  });

  it('pauses until the later of Retry-After and primary reset', async () => {
    let attempts = 0;
    const f = setup({ override: path => path === '/commits' && attempts++ === 0
      ? response('', 403, { 'Retry-After': '5', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(now / 1000 + 60) })
      : null });
    await expect(f.backfill()).rejects.toMatchObject({ code: 'rate_limited', retryAt: now + 60000 });
    const count = f.transport.mock.calls.length;
    f.advance(10000);
    await expect(f.backfill()).rejects.toMatchObject({ code: 'rate_limited' });
    expect(f.transport).toHaveBeenCalledTimes(count);
    f.advance(50000);
    await expect(f.backfill()).resolves.toMatchObject({ truncated: [] });
  });

  it('does not return a partial batch after revoked permission, transfer or repository mismatch', async () => {
    let allowed = true;
    const f = setup({ authorize: async () => allowed, override: path => {
      if (path.startsWith('/commits/')) allowed = false;
    } });
    await expect(f.backfill()).rejects.toMatchObject({ code: 'revoked' });
    allowed = true;
    await expect(f.backfill()).rejects.toMatchObject({ code: 'revoked' });
    for (const result of [response('', 404), response({ ...repository, id: 84 })]) {
      const mismatch = setup({ override: path => path === '' ? result : null });
      await expect(mismatch.backfill()).rejects.toMatchObject({ code: 'revoked' });
    }
  });

  it('bounds retries and does not forward sensitive provider errors', async () => {
    const f = setup({ override: path => path === '/commits' ? response('sensitive', 503) : null });
    await expect(f.backfill()).rejects.toMatchObject({ code: 'temporary', message: 'GitHub read unavailable' });
    expect(f.transport.mock.calls.filter(([url]) => url.includes('/commits?'))).toHaveLength(2);
    const denied = setup({ override: () => { throw new Error('restricted'); } });
    await expect(denied.backfill()).rejects.toMatchObject({ code: 'unavailable', message: 'GitHub read unavailable' });
  });

  it('blocks overlapping jobs and refuses explicit revocation before token mint', async () => {
    const f = setup();
    const first = f.backfill();
    await expect(f.backfill()).rejects.toMatchObject({ code: 'busy' });
    await first;
    f.revoke();
    await expect(f.backfill()).rejects.toMatchObject({ code: 'revoked' });
    expect(f.appJwt).toHaveBeenCalledTimes(1);
  });
});
