import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';

// Deliberately unmounted. This module has no ambient credentials, DB or default
// HTTP client. A future caller must supply an authorized, V2-only installation.
const id = z.number().int().positive().safe();
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const instant = z.string().datetime({ offset: true });
const repository = z.object({
  id, full_name: z.string().regex(/^[a-zA-Z0-9-]{1,39}\/[a-zA-Z0-9_.-]{1,100}$/)
    .refine(value => !['.', '..'].includes(value.split('/')[1])),
});
export const scopeSchema = z.object({ installationId: id, repositoryId: id, fullName: repository.shape.full_name }).strict();
const tokenSchema = z.object({
  token: z.string().min(1).max(2048).regex(/^[\x21-\x7e]+$/),
  expires_at: instant, repositories: z.array(repository).length(1),
  permissions: z.object({
    contents: z.literal('read'), pull_requests: z.literal('read'), metadata: z.literal('read').optional(),
  }).strict(),
});
const commitSchema = z.object({
  sha, commit: z.object({ committer: z.object({ date: instant }) }),
  author: z.object({ id }).nullish(),
});
const pullSchema = z.object({
  number: id, state: z.enum(['open', 'closed']), updated_at: instant, merged_at: instant.nullable(),
  head: z.object({ sha }), base: z.object({ repo: repository }),
});
const reviewSchema = z.object({
  id, state: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING']),
  commit_id: sha.nullish(), submitted_at: instant.nullish(),
});
const limits = z.object({
  days: id.max(30).default(7), pages: id.max(3).default(2),
  reviewLimit: z.number().int().min(0).max(5).default(3),
  diffLimit: z.number().int().min(0).max(5).default(2),
}).strict();
const pageSize = 20;
const origin = 'https://api.github.com';
const prefix = 'application/vnd.github';
const failure = (code, retryAt) => Object.assign(new Error('GitHub read unavailable'), { code, retryAt });
const parse = (schema, value) => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw failure('invalid');
  return parsed.data;
};

export async function boundedBody(response, maximum) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maximum) throw failure('oversize');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

export function createGitHubReader(binding, { authorize, appJwt, transport, now = Date.now }) {
  const scope = Object.freeze(parse(scopeSchema, binding));
  if (![authorize, appJwt, transport, now].every(fn => typeof fn === 'function')) throw failure('invalid');
  const repo = '/repos/' + scope.fullName;
  let key;
  let revoked = false;
  let busy = false;
  let retryAt = 0;
  let throttles = 0;
  const lifetime = new AbortController();
  const revoke = () => { revoked = true; key = undefined; lifetime.abort(); };
  const deny = () => { revoke(); throw failure('revoked'); };
  const sameRepository = data => {
    if (data.id !== scope.repositoryId || data.full_name.toLowerCase() !== scope.fullName.toLowerCase()) deny();
  };

  async function check() {
    if (revoked || await authorize(scope) !== true || revoked) deny();
    if (now() < retryAt) throw failure('rate_limited', retryAt);
  }

  async function send(path, bearer, body, diff, signal) {
    await check();
    signal.throwIfAborted();
    const controller = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    const response = await transport(origin + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: controller,
      headers: {
        Accept: prefix + (diff ? '.diff' : '+json'), Authorization: 'Bearer ' + bearer,
        'User-Agent': 'TeamProof-V2', 'X-GitHub-Api-Version': '2026-03-10',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const { status, headers } = response;
    if (response.redirected || status !== (body ? 201 : 200)) {
      await response.body?.cancel();
      const exhausted = headers.get('x-ratelimit-remaining') === '0';
      if (status === 429 || (status === 403 && (exhausted || headers.has('retry-after')))) {
        const seconds = Number(headers.get('retry-after'));
        const reset = exhausted ? Number(headers.get('x-ratelimit-reset')) * 1000 : 0;
        const earliest = Math.max(Number.isFinite(seconds) ? now() + seconds * 1000 : 0,
          Number.isFinite(reset) ? reset : 0);
        retryAt = earliest > now() ? earliest : now() + 60000 * 2 ** Math.min(throttles, 5);
        throttles++;
        throw failure('rate_limited', retryAt);
      }
      if (status === 401 && !body) throw failure('expired');
      if ([401, 403, 404, 410].includes(status)) deny();
      if (status >= 500 && !body) throw failure('temporary');
      throw failure('unavailable');
    }
    const raw = await boundedBody(response, diff ? 65536 : 2 * 1024 * 1024);
    controller.throwIfAborted();
    if (revoked) deny();
    throttles = 0;
    if (headers.get('x-ratelimit-remaining') === '0') {
      const reset = Number(headers.get('x-ratelimit-reset')) * 1000;
      retryAt = Number.isFinite(reset) && reset > now() ? reset : now() + 60000;
    }
    if (diff) {
      if (raw && (!raw.startsWith('diff --git ') || raw.includes('\0'))) throw failure('invalid');
      return raw;
    }
    return JSON.parse(raw);
  }

  async function token(signal) {
    if (key && key.expires > now() + 60000) return key.value;
    await check();
    const jwt = await appJwt(scope);
    if (typeof jwt !== 'string' || !/^[a-zA-Z0-9_.-]{1,4096}$/.test(jwt)) throw failure('invalid');
    const grant = parse(tokenSchema, await send('/app/installations/' + scope.installationId + '/access_tokens', jwt, {
      repository_ids: [scope.repositoryId], permissions: { contents: 'read', pull_requests: 'read' },
    }, false, signal));
    sameRepository(grant.repositories[0]);
    const expires = Date.parse(grant.expires_at);
    if (!(expires > now() + 60000 && expires <= now() + 3660000)) throw failure('invalid');
    key = { value: grant.token, expires };
    return key.value;
  }

  async function get(path, signal, diff = false) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return await send(repo + path, await token(signal), null, diff, signal); }
      catch (error) {
        if (error.code === 'expired') {
          key = undefined;
          if (attempt) deny();
        } else if (error.code === 'temporary' && !attempt) {
          await delay(250, undefined, { signal });
        } else throw error;
      }
    }
  }

  async function run(options, signal) {
    const { days, pages, reviewLimit, diffLimit } = parse(limits, options);
    const until = now();
    const since = until - days * 86400000;
    const inRange = date => Date.parse(date) >= since && Date.parse(date) <= until;
    const dateQuery = new URLSearchParams({ since: new Date(since).toISOString(), until: new Date(until).toISOString() });
    const truncated = [];
    async function list(path, schema, keyOf, name) {
      const items = new Map();
      for (let page = 1; page <= pages; page++) {
        // Construct pagination locally. An upstream Link header is never a target.
        const url = path + (path.includes('?') ? '&' : '?') + 'per_page=' + pageSize + '&page=' + page;
        const rows = parse(z.array(schema).max(pageSize), await get(url, signal));
        for (const row of rows) if (!items.has(keyOf(row))) items.set(keyOf(row), row);
        if (rows.length < pageSize) break;
        if (page === pages) truncated.push(name);
      }
      return [...items.values()];
    }

    sameRepository(parse(repository, await get('', signal)));
    const commits = (await list('/commits?' + dateQuery, commitSchema, row => row.sha, 'commits'))
      .filter(row => inRange(row.commit.committer.date)).map(row => ({
        sha: row.sha, at: row.commit.committer.date, authorAccountId: row.author?.id ?? null,
      }));
    const pulls = (await list('/pulls?state=all&sort=updated&direction=desc', pullSchema, row => row.number, 'pulls'))
      .filter(row => inRange(row.updated_at)).map(row => {
        sameRepository(row.base.repo);
        return { number: row.number, state: row.merged_at ? 'merged' : row.state, head: row.head.sha, at: row.updated_at };
      });
    for (const row of pulls.slice(0, reviewLimit)) {
      row.reviews = (await list('/pulls/' + row.number + '/reviews', reviewSchema, r => r.id, 'reviews-' + row.number))
        .filter(r => r.state !== 'PENDING' && r.submitted_at && inRange(r.submitted_at))
        .map(r => ({ id: r.id, state: r.state, at: r.submitted_at, currentHead: r.commit_id === row.head }));
    }
    for (const row of commits.slice(0, diffLimit)) {
      try { row.diff = await get('/commits/' + row.sha, signal, true); }
      catch (error) {
        if (error.code !== 'oversize') throw error;
        row.diff = null;
        truncated.push('diff-' + row.sha);
      }
    }
    sameRepository(parse(repository, await get('', signal)));
    await check();
    return { commits, pulls, truncated, since: new Date(since).toISOString(), until: new Date(until).toISOString() };
  }

  async function backfill(options = {}) {
    if (busy) throw failure('busy');
    busy = true;
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(45000)]);
    try {
      return await run(options, signal);
    } catch (error) {
      if (revoked) deny();
      if (['invalid', 'rate_limited', 'oversize', 'temporary', 'revoked', 'unavailable'].includes(error.code)) {
        throw failure(error.code, retryAt || undefined);
      }
      throw failure('unavailable');
    } finally { busy = false; }
  }
  return Object.freeze({ backfill, revoke });
}
