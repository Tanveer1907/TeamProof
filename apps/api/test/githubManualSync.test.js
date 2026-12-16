import { createHash, generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectDB, closeDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';
import { Membership } from '../src/models/Membership.js';
import { Project } from '../src/models/Project.js';
import { GitHubActivity } from '../src/models/GitHubActivity.js';
import { syncRepositoryActivities } from '../src/services/githubService.js';

vi.mock('../src/config/local.js', async importOriginal => ({
  ...await importOriginal(),
  githubLive: true,
  githubConfig: {
    appId: '123',
    privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
      .export({ type: 'pkcs8', format: 'pem' }).toString(),
  },
}));

const target = '6b06f922ca77af68fa3f63f3';
const owner = new mongoose.Types.ObjectId();
const original = new mongoose.Types.ObjectId();
const binding = { installationId: 123, repositoryId: 456, fullName: 'fixture/repo',
  defaultBranch: 'main', lastSyncedAt: new Date('2021-01-01') };
const user = { id: 7, login: 'Alice' };
const commit = hex => ({ sha: hex.repeat(40), author: user, commit: { message: 'new title' } });
const pr = number => ({ number, title: 'new PR', state: 'closed', user });
const counts = (syncedCommits, syncedPRs, syncedIssues) => ({ syncedCommits, syncedPRs, syncedIssues });
let project, other, Activity, Projects, Memberships, responses, writes;
const sync = () => syncRepositoryActivities(project);

// Read wire BSON directly so field order, dates, attribution and version keys count.
async function snapshot(activityIds) {
  const hash = createHash('sha256');
  for (const model of [Projects, Memberships, Activity]) {
    const filter = model === Activity && activityIds ? { _id: { $in: activityIds } } : {};
    const rows = await model.collection.collection.find(filter, { raw: true }).sort({ _id: 1 }).toArray();
    for (const row of rows) {
      expect(Buffer.isBuffer(row)).toBe(true);
      hash.update(row);
    }
  }
  return hash.digest('hex');
}

beforeAll(async () => {
  await connectDB(testUri);
  // Separate collections per run in the guarded loopback test DB. No cleanup
  // queries or migrations. Exercise the deployed schemas with auto-indexing off.
  const suffix = new mongoose.Types.ObjectId().toString();
  function isolated(model) {
    const schema = model.schema.clone();
    schema.set('autoIndex', false);
    return mongoose.model(model.modelName + suffix, schema, model.collection.name + suffix);
  }
  Projects = isolated(Project);
  Activity = isolated(GitHubActivity);
  Memberships = isolated(Membership);
  const data = { title: 'Synthetic project', description: 'Isolated test', owner,
    githubConnection: binding, githubContributorMappings: [{ githubUsername: 'alice', user: owner }] };
  project = await Projects.create({ ...data, _id: target });
  other = await Projects.create(data);
  await Memberships.create({ project: target, user: owner });
  const historical = { project: target, repository: 'Fixture/Repo', title: 'keep',
    candidate: original, contributor: original, githubUsername: 'legacy', state: 'open',
    occurredAt: new Date('2020-01-01'), relatedEvidence: original };
  await Activity.create([
    { ...historical, activityType: 'commit', externalId: commit('a').sha },
    { ...historical, installationId: 123, repositoryId: 456, activityType: 'pull_request', externalId: '1' },
    { ...historical, activityType: 'issue', externalId: '3' },
    { ...historical, project: other._id, activityType: 'commit', externalId: commit('b').sha },
  ]);
});

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('GITHUB_PROJECT_ID', target);
  vi.stubEnv('GITHUB_INSTALLATION_ID', '123');
  vi.stubEnv('GITHUB_REPOSITORY_ID', '456');
  vi.spyOn(Membership, 'exists').mockImplementation(query => Memberships.exists(query));
  vi.spyOn(GitHubActivity, 'exists').mockImplementation(query => Activity.exists(query));
  writes = vi.spyOn(GitHubActivity, 'create').mockImplementation(doc => Activity.create(doc));
  responses = {
    access_tokens: { token: 'fixture' },
    repositories: { repositories: [{ id: 456, full_name: binding.fullName, owner: user }] },
    commits: [commit('a')], pulls: [pr(1)], issues: [{ number: 3, user }],
  };
  vi.stubGlobal('fetch', vi.fn(async url => {
    const key = new URL(url).pathname.split('/').pop();
    if (!(key in responses)) throw new Error('Unexpected request');
    const body = responses[key];
    return body instanceof Response ? body : Response.json(body);
  }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
afterAll(closeDB);

it('rejects another project even if the environment points at it, and rejects scope drift', async () => {
  await expect(syncRepositoryActivities(other)).rejects.toThrow('scope');
  vi.stubEnv('GITHUB_PROJECT_ID', other.id);
  await expect(syncRepositoryActivities(other)).rejects.toThrow('scope');
  await expect(sync()).rejects.toThrow('scope');
  vi.stubEnv('GITHUB_PROJECT_ID', target);
  vi.stubEnv('GITHUB_INSTALLATION_ID', '999');
  await expect(sync()).rejects.toThrow('scope');
  vi.stubEnv('GITHUB_INSTALLATION_ID', '123');
  vi.stubEnv('GITHUB_REPOSITORY_ID', '999');
  await expect(sync()).rejects.toThrow('scope');
  expect(fetch).not.toHaveBeenCalled();
});

it('preserves legacy and scoped records, mappings, timestamps and the sibling project byte-for-byte', async () => {
  const before = await snapshot();
  await expect(sync()).resolves.toMatchObject(counts(0, 0, 0));
  expect(writes).not.toHaveBeenCalled();
  expect(await snapshot()).toBe(before);
  console.log('Historical BSON SHA-256 before and after', before, await snapshot());
});

it('fails closed on repository mismatch, malformed IDs and failed remote pages', async () => {
  const before = await snapshot();
  responses.repositories.repositories[0].id = 999;
  await expect(sync()).rejects.toThrow('access denied');
  responses.repositories.repositories[0].id = 456;
  responses.commits = [commit('c')];
  responses.pulls = [pr(undefined)];
  await expect(sync()).rejects.toThrow('identifier');
  for (const resource of ['commits', 'pulls', 'issues']) {
    const old = responses[resource];
    responses[resource] = new Response(null, { status: 503 });
    await expect(sync()).rejects.toThrow('503');
    responses[resource] = old;
  }
  expect(writes).not.toHaveBeenCalled();
  expect(await snapshot()).toBe(before);
});

it('inserts new activity only once across concurrent runs and counts only actual inserts', async () => {
  expect((await Activity.collection.indexes()).map(i => i.name)).toEqual(['_id_']);
  const historicalIds = await Activity.distinct('_id');
  const originalHash = await snapshot(historicalIds);
  responses.commits.push(commit('b'), commit('B'));
  responses.pulls.push(pr(2));
  responses.issues.push({ number: 2, pull_request: {} }, { number: 4, user });
  const results = await Promise.all([sync(), sync()]);
  for (const key of Object.keys(counts())) expect(results[0][key] + results[1][key]).toBe(1);
  const preservedHash = await snapshot(historicalIds);
  expect(preservedHash).toBe(originalHash);
  console.log('Mixed import historical BSON SHA-256', originalHash, preservedHash);
  expect(await Activity.countDocuments({ project: target })).toBe(6);
  expect(await Activity.countDocuments({ project: other._id })).toBe(1);
  for (const [activityType, externalId] of [['commit', commit('b').sha], ['pull_request', '2'], ['issue', '4']]) {
    const row = await Activity.findOne({ project: target, activityType, externalId });
    expect(row).toMatchObject({ repositoryId: 456, installationId: 123, isDemoData: false, githubUsername: 'alice' });
    expect(String(row.contributor)).toBe(String(owner));
  }
  const before = await snapshot();
  responses.pulls[1].title = 'must not replace';
  await expect(sync()).resolves.toMatchObject(counts(0, 0, 0));
  expect(await snapshot()).toBe(before);
  console.log('Repeat BSON SHA-256 before and after', before, await snapshot());
});

it('propagates partial database failures and retries only missing activities', async () => {
  responses.commits = [commit('d')];
  responses.pulls = [pr(5)];
  writes.mockImplementationOnce(doc => Activity.create(doc))
    .mockRejectedValueOnce(Object.assign(new Error('unrelated constraint'), { code: 11000 }));
  await expect(sync()).rejects.toThrow('unrelated constraint');
  const first = await Activity.findOne({ externalId: commit('d').sha }).lean();
  expect(first).toBeTruthy();
  await expect(sync()).resolves.toMatchObject(counts(0, 1, 0));
  expect(await Activity.findOne({ externalId: commit('d').sha }).lean()).toEqual(first);
  expect(await Activity.countDocuments({ externalId: '5' })).toBe(1);
});

it('remains insert-only with the declared partial unique index and a legacy binding', async () => {
  await Activity.createIndexes();
  expect((await Activity.collection.indexes()).some(i => i.unique && i.partialFilterExpression)).toBe(true);
  const historicalIds = await Activity.distinct('_id');
  const before = await snapshot(historicalIds);
  responses.commits.push(commit('e'));
  responses.pulls.push(pr(6));
  await expect(sync()).resolves.toMatchObject(counts(1, 1, 0));
  await expect(sync()).resolves.toMatchObject(counts(0, 0, 0));
  expect(await snapshot(historicalIds)).toBe(before);
});
