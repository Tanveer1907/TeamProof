import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createGitHubReader, scopeSchema } from './githubReadOnly.js';

const digest = text => createHash('sha256').update(text).digest('hex');
const abort = code => { throw Object.assign(new Error('GitHub synchronization unavailable'), { code }); };
const limit = 120;
const sorted = (rows, key) => [...rows.values()].sort((a, b) =>
  Date.parse(b.at) - Date.parse(a.at) || String(a[key]).localeCompare(String(b[key])));

function reconcile(previous, batch) {
  const commits = new Map(previous?.commits.map(row => [row.sha, row]));
  const pulls = new Map(previous?.pulls.map(row => [row.number, row]));
  for (const { sha, at, diff } of batch.commits) {
    const before = commits.get(sha);
    if (before && Date.parse(before.at) !== Date.parse(at)) abort('conflict');
    // GitHub may render a different patch for the same object over time.
    const patchHash = typeof diff === 'string' ? digest(diff) : before?.patchHash ?? null;
    commits.set(sha, { sha, at, patchHash });
  }
  for (const row of batch.pulls) {
    const before = pulls.get(row.number);
    if (before && (Date.parse(before.at) > Date.parse(row.at) ||
        (before.state === 'merged' && row.state !== 'merged'))) continue;
    // No old approval is carried across a head change or unsampled update.
    const reviews = row.reviews ?? (before?.head === row.head && before.at === row.at ? before.reviews : undefined);
    pulls.set(row.number, reviews ? { ...row, reviews } : row);
  }
  return {
    commits: sorted(commits, 'sha').slice(0, limit),
    pulls: sorted(pulls, 'number').slice(0, limit),
  };
}

// The storage adapter owns the atomic check of the binding generation and
// expected revision at commit time. No implicit store or background worker.
export function createGitHubSync(binding, {
  projectId, generation, authorize, store, appJwt, transport, now = Date.now,
}) {
  const scope = scopeSchema.parse(binding);
  if (typeof projectId !== 'string' || !/^[0-9a-f]{24}$/.test(projectId) ||
      !Number.isSafeInteger(generation) || generation < 1 ||
      ![authorize, store?.read, store?.compareAndSwap].every(fn => typeof fn === 'function')) abort('invalid');
  const lease = Object.freeze({ projectId, generation, ...scope });
  const key = digest(JSON.stringify(lease));
  let revoked = false;
  let busy = false;
  const valid = async () => !revoked && await authorize(lease) === true && !revoked;
  const reader = createGitHubReader(scope, { authorize: valid, appJwt, transport, now });
  const revoke = () => { revoked = true; reader.revoke(); };
  const check = async () => {
    if (!await valid()) { revoke(); abort('revoked'); }
  };
  async function sync(options) {
    if (busy) abort('busy');
    busy = true;
    try {
      await check();
      const previous = await store.read(key);
      if (previous != null && (previous.key !== key || !Number.isSafeInteger(previous.revision) ||
          previous.revision < 1 || previous.revision >= Number.MAX_SAFE_INTEGER ||
          !Array.isArray(previous.commits) || previous.commits.length > limit ||
          !Array.isArray(previous.pulls) || previous.pulls.length > limit)) abort('invalid');
      const batch = await reader.backfill(options);
      const records = reconcile(previous, batch);
      const changed = !previous || !isDeepStrictEqual(records, {
        commits: previous.commits, pulls: previous.pulls,
      });
      const prior = previous?.revision ?? 0;
      const revision = changed ? prior + 1 : prior;
      await check();
      if (changed) {
        const snapshot = { key, revision, ...records };
        const accepted = await store.compareAndSwap(lease, prior, snapshot, valid);
        await check();
        if (accepted !== true) abort('conflict');
      }
      return { changed, revision, since: batch.since, until: batch.until, truncated: batch.truncated,
        commits: records.commits.length, pulls: records.pulls.length };
    } catch (error) {
      if (revoked || error?.code === 'revoked') { revoke(); abort('revoked'); }
      if (error?.code === 'rate_limited' && Number.isFinite(error.retryAt)) {
        throw Object.assign(new Error('GitHub synchronization deferred'), { code: 'rate_limited', retryAt: error.retryAt });
      }
      abort(['invalid', 'conflict', 'oversize', 'temporary'].includes(error?.code) ? error.code : 'unavailable');
    } finally { busy = false; }
  }
  return Object.freeze({ sync, revoke });
}
