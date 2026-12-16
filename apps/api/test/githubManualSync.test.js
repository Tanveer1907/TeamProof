import { createHmac, createHash, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectDB, closeDB } from '../src/config/db.js';
import request from 'supertest';
import { app } from '../src/server.js';
import { Session } from '../src/models/Session.js';
import { User } from '../src/models/User.js';
import { cookieName, githubConfig, testUri, webhookSecret } from '../src/config/local.js';
import { Membership } from '../src/models/Membership.js';
import { Project } from '../src/models/Project.js';
import { GitHubActivity } from '../src/models/GitHubActivity.js';
import { syncRepositoryActivities, verifyWebhookSignature } from '../src/services/githubService.js';

const mode = vi.hoisted(() => ({ historical: false }));
vi.mock('../src/config/local.js', async importOriginal => ({
  ...await importOriginal(),
  get githubLive() { return !mode.historical; },
  get productionEnv() { return mode.historical; },
  githubConfig: {
    appId: '123',
    privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
      .export({ type: 'pkcs8', format: 'pem' }).toString(),
  },
}));

const target = '6b06f922ca77af68fa3f63f3';
const owner = new mongoose.Types.ObjectId();
const original = new mongoose.Types.ObjectId();
const binding = { installationId: 185391120, repositoryId: 1469931623, fullName: 'Tanveer1907/TeamProof',
  defaultBranch: 'main', lastSyncedAt: new Date('2021-01-01') };
const user = { id: 7, login: 'Alice' };
const commit = hex => ({ sha: hex.repeat(40), author: user, commit: { message: 'new title' } });
const pr = number => ({ number, title: 'new PR', state: 'closed', user });
const counts = (syncedCommits, syncedPRs, syncedIssues) => ({ syncedCommits, syncedPRs, syncedIssues });
let project, other, Activity, Projects, Memberships, responses, writes;
const sync = () => syncRepositoryActivities(project);

// Read wire BSON directly so field order, dates, attribution and version keys count.
async function snapshot(activityIds, phase) {
  const hash = createHash('sha256');
  for (const model of [Projects, Memberships, Activity]) {
    const filter = model === Activity && activityIds ? { _id: { $in: activityIds } } : {};
    const rows = await model.collection.collection.find(filter, { raw: true }).sort({ _id: 1 }).toArray();
    if (phase) {
      const digest = createHash('sha256').update(Buffer.concat(rows)).digest('hex');
      const collection = model === Projects ? 'projects' : model === Memberships ? 'memberships' : 'activity';
      console.log('BSON SHA-256', phase, collection, rows.length, digest);
    }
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
  const historical = { project: target, repository: 'tanveer1907/teamproof', title: 'keep',
    candidate: original, contributor: original, githubUsername: 'legacy', state: 'open',
    occurredAt: new Date('2020-01-01'), relatedEvidence: original };
  await Activity.create([
    { ...historical, activityType: 'commit', externalId: commit('a').sha },
    { ...historical, installationId: 185391120, repositoryId: 1469931623, activityType: 'pull_request', externalId: '1' },
    { ...historical, activityType: 'issue', externalId: '3' },
    { ...historical, project: other._id, activityType: 'commit', externalId: commit('b').sha },
  ]);
});

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('GITHUB_PROJECT_ID', target);
  vi.stubEnv('GITHUB_INSTALLATION_ID', '185391120');
  vi.stubEnv('GITHUB_REPOSITORY_ID', '1469931623');
  vi.spyOn(Membership, 'exists').mockImplementation(query => Memberships.exists(query));
  vi.spyOn(GitHubActivity, 'exists').mockImplementation(query => Activity.exists(query));
  writes = vi.spyOn(GitHubActivity, 'create').mockImplementation(doc => Activity.create(doc));
  responses = {
    access_tokens: { token: 'fixture', expires_at: new Date(Date.now() + 3600000).toISOString() },
    repositories: { repositories: [{ id: 1469931623, full_name: binding.fullName, owner: user }] },
    commits: [commit('a')], pulls: [pr(1)], issues: [{ number: 3, user }],
  };
  vi.stubGlobal('fetch', vi.fn(async url => {
    const key = new URL(url).pathname.split('/').pop();
    if (!(key in responses)) throw new Error('Unexpected request');
    const body = responses[key];
    return body instanceof Response ? body : Response.json(body);
  }));
});
afterEach(() => { mode.historical = false; vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
afterAll(closeDB);

it('rejects another project even if the environment points at it, and rejects scope drift', async () => {
  await expect(syncRepositoryActivities(other)).rejects.toThrow('scope');
  vi.stubEnv('GITHUB_PROJECT_ID', other.id);
  await expect(syncRepositoryActivities(other)).rejects.toThrow('scope');
  await expect(sync()).rejects.toThrow('scope');
  vi.stubEnv('GITHUB_PROJECT_ID', target);
  vi.stubEnv('GITHUB_INSTALLATION_ID', '999');
  await expect(sync()).rejects.toThrow('scope');
  vi.stubEnv('GITHUB_INSTALLATION_ID', '185391120');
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
  responses.repositories.repositories[0].id = 1469931623;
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
  const originalHash = await snapshot(historicalIds, 'before');
  responses.commits.push(commit('b'), commit('B'));
  responses.pulls.push(pr(2));
  responses.issues.push({ number: 2, pull_request: {} }, { number: 4, user });
  const results = await Promise.all([sync(), sync()]);
  for (const key of Object.keys(counts())) expect(results[0][key] + results[1][key]).toBe(1);
  const preservedHash = await snapshot(historicalIds, 'after');
  expect(preservedHash).toBe(originalHash);
  console.log('Mixed import historical BSON SHA-256', originalHash, preservedHash);
  expect(await Activity.countDocuments({ project: target })).toBe(6);
  expect(await Activity.countDocuments({ project: other._id })).toBe(1);
  for (const [activityType, externalId] of [['commit', commit('b').sha], ['pull_request', '2'], ['issue', '4']]) {
    const row = await Activity.findOne({ project: target, activityType, externalId });
    expect(row).toMatchObject({ repositoryId: 1469931623, installationId: 185391120, isDemoData: false, githubUsername: 'alice' });
    expect(String(row.contributor)).toBe(String(owner));
  }
  const before = await snapshot(undefined, 'imported');
  responses.pulls[1].title = 'must not replace';
  await expect(sync()).resolves.toMatchObject(counts(0, 0, 0));
  expect(await snapshot()).toBe(before);
  console.log('Repeat BSON SHA-256 before and after', before, await snapshot(undefined, 'replayed'));
});

it('propagates partial database failures and retries only missing activities', async () => {
  responses.commits = [commit('d')];
  responses.pulls = [pr(5)];
  writes.mockImplementationOnce(doc => Activity.create(doc))
    .mockRejectedValueOnce(Object.assign(new Error('unrelated constraint'), { code: 11000 }));
  await expect(sync()).rejects.toThrow('unrelated constraint');
  const first = await Activity.findOne({ externalId: commit('d').sha }).lean();
  expect(first).toBeTruthy();
  const retries = await Promise.all([sync(), sync()]);
  expect(retries.map(r => r.syncedPRs).sort()).toEqual([0, 1]);
  for (const retry of retries) expect(retry).toMatchObject({ syncedCommits: 0, syncedIssues: 0 });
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

it('rejects absent or expired installation tokens before reading repository activity', async () => {
  responses.access_tokens = {};
  await expect(sync()).rejects.toThrow();
  responses.access_tokens = { token: 'fixture', expires_at: '2020-01-01T00:00:00Z' };
  await expect(sync()).rejects.toThrow();
  expect(writes).not.toHaveBeenCalled();
});

it('surfaces an incomplete import when the page limit leaves older records', async () => {
  responses.issues = Response.json(Array.from({ length: 100 }, () => ({ number: 3, user })), {
    headers: { link: '<https://api.github.com/ignored>; rel="next"' },
  });
  await expect(sync()).resolves.toMatchObject({ truncated: ['issues'] });
  expect(writes).not.toHaveBeenCalled();
});

it('fails a second-page rate limit before any inserts', async () => {
  const before = await snapshot();
  responses.commits = Array.from({ length: 100 }, () => commit('f'));
  const normal = fetch.getMockImplementation();
  fetch.mockImplementation(url => url.endsWith('page=2') ? new Response(null, { status: 429 }) : normal(url));
  await expect(sync()).rejects.toThrow('429');
  expect(writes).not.toHaveBeenCalled();
  expect(await snapshot()).toBe(before);
});

it('validates the approved binding even when environment and project drift together', async () => {
  vi.stubEnv('GITHUB_INSTALLATION_ID', '777');
  await expect(syncRepositoryActivities({ _id: target, githubConnection: { ...binding, installationId: 777 } }))
    .rejects.toThrow('scope');
  expect(fetch).not.toHaveBeenCalled();
});

it('verifies the repository with the same scoped token used for all activity requests', async () => {
  await sync();
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/access_tokens'))).toHaveLength(1);
});

it('signs the actual exchange, scopes read access and keeps credentials out of failures', async () => {
  await sync();
  const [, options] = fetch.mock.calls[0];
  const [header, payload, signature] = options.headers.Authorization.slice(7).split('.');
  expect(verify('RSA-SHA256', Buffer.from(header + '.' + payload), githubConfig.privateKey,
    Buffer.from(signature, 'base64url'))).toBe(true);
  const claims = JSON.parse(Buffer.from(payload, 'base64url'));
  expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
  expect(claims.iss).toBe(githubConfig.appId);
  expect(JSON.parse(options.body)).toEqual({ repository_ids: [binding.repositoryId],
    permissions: { contents: 'read', pull_requests: 'read', issues: 'read' } });
  const refs = fetch.mock.calls.filter(([url]) => url.includes('/commits?'))
    .map(([url]) => new URL(url).searchParams.get('sha'));
  expect(refs).toEqual([null, 'deployment/teamproof-production']);
  responses.access_tokens = new Response('SYNTHETIC_DETAIL', { status: 401 });
  await expect(sync()).rejects.toThrow(/^Failed to obtain installation token \(401\)$/);
});

it('keeps PR and issue identities separate and ignores unmapped users', async () => {
  responses.pulls = [pr(80)];
  responses.issues = [{ number: 80, user: { login: 'unmapped' } }];
  await expect(sync()).resolves.toMatchObject(counts(0, 1, 1));
  const rows = await Activity.find({ externalId: '80' }).lean();
  expect(rows.map(r => r.activityType).sort()).toEqual(['issue', 'pull_request']);
  expect(rows.find(r => r.activityType === 'issue').contributor).toBeUndefined();
  await expect(sync()).resolves.toMatchObject(counts(0, 0, 0));
});

it('rejects changed authorization after fetching and before the first insert', async () => {
  responses.commits = [commit('7')];
  await expect(syncRepositoryActivities(project, async () => { throw new Error('revoked'); }))
    .rejects.toThrow('revoked');
  expect(writes).not.toHaveBeenCalled();
});

it('enforces the real session and membership chain and returns bounded import status', async () => {
  const createCookie = async id => {
    const sessionId = randomBytes(32).toString('hex');
    await User.create({ _id: id, email: id + '@example.invalid', name: 'Synthetic', passwordHash: 'unused' });
    await Session.create({ sessionId, user: id, expiresAt: new Date(Date.now() + 60000) });
    return cookieName + '=' + sessionId;
  };
  const member = await createCookie(owner);
  const outsider = await createCookie(new mongoose.Types.ObjectId());
  vi.spyOn(Project, 'findById').mockImplementation(id => Projects.findById(id));
  vi.spyOn(Project, 'exists').mockImplementation(filter => Projects.exists(filter));
  vi.spyOn(Membership, 'findOne').mockImplementation(filter => Memberships.findOne(filter));
  vi.spyOn(GitHubActivity, 'find').mockImplementation(filter => Activity.find(filter));
  const url = '/api/v1/projects/' + target + '/github/';
  const post = () => request(app).post(url + 'sync');
  await post().expect(401);
  await post().set('Cookie', outsider).expect(403);
  await request(app).post(url.replace(target, other.id) + 'sync').set('Cookie', member).expect(403);
  expect(fetch).not.toHaveBeenCalled();
  const result = await post().set('Cookie', member).expect(200);
  expect(result.body).toMatchObject({ success: true, ...counts(0, 0, 0), truncated: [] });
  const list = await request(app).get(url + 'activity?type=commit&limit=100').set('Cookie', member).expect(200);
  expect(list.body.activities.length).toBeGreaterThan(0);
  expect(list.body.activities.every(row => row.project === target && row.activityType === 'commit')).toBe(true);
  responses.issues = Response.json([{ number: 3 }], { headers: { link: '<unused>; rel="next"' } });
  const limited = await post().set('Cookie', member).expect(200);
  expect(limited.body).toMatchObject({ success: false, truncated: ['issues'], message: expect.stringMatching(/Partial import/) });
});

it('returns real saved activity and historical mode with synchronization disabled', async () => {
  mode.historical = true;
  vi.spyOn(Project, 'findById').mockImplementation(id => Projects.findById(id));
  vi.spyOn(GitHubActivity, 'find').mockImplementation(filter => Activity.find(filter));
  const { getGitHubStatus, listGitHubActivity } = await import('../src/controllers/githubController.js');
  const req = { params: { projectId: target }, query: { type: 'all', limit: '100' } };
  const res = { json: vi.fn() };
  await getGitHubStatus(req, res);
  expect(res.json.mock.calls[0][0]).toMatchObject({ historical: true, fixture: false, isConfigured: false });
  await listGitHubActivity(req, res);
  const { activities, meta } = res.json.mock.calls[1][0];
  expect(meta).toMatchObject({ fixture: false, status: 'Historical' });
  expect(activities.some(row => row.title === 'keep')).toBe(true);
  expect(activities.every(row => String(row.project) === target && !row.isDemoData)).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
  expect(writes).not.toHaveBeenCalled();
});

it('blocks signed writes and unsigned deliveries while manual import works independently', async () => {
  const info = await request(app).get('/api/v1/github/app-info').expect(200);
  expect(info.body).toMatchObject({ configured: true, webhookEnabled: false });
  const before = await snapshot();
  const payload = JSON.stringify({
    installation: { id: binding.installationId },
    repository: { id: binding.repositoryId, full_name: binding.fullName },
    commits: [commit('a'), commit('9')].map(c => ({ id: c.sha, message: 'blocked' })),
  });
  const signature = 'sha256=' + createHmac('sha256', webhookSecret).update(payload).digest('hex');
  expect(verifyWebhookSignature(Buffer.from(payload), signature)).toBe(true);
  expect(verifyWebhookSignature(Buffer.from(payload + ' '), signature)).toBe(false);
  const send = () => request(app).post('/api/v1/github/webhook')
    .set('Content-Type', 'application/json').set('x-github-event', 'push')
    .set('x-github-delivery', 'isolated-disabled').send(payload);
  await send().set('x-hub-signature-256', signature).expect(503, /webhook processing is disabled/);
  await send().expect(503, /webhook processing is disabled/);
  expect(await snapshot()).toBe(before);
  expect(writes).not.toHaveBeenCalled();
  responses.commits = [commit('9')];
  await expect(sync()).resolves.toMatchObject(counts(1, 0, 0));
  const imported = await snapshot();
  await send().set('x-hub-signature-256', signature).expect(503);
  await expect(sync()).resolves.toMatchObject(counts(0, 0, 0));
  expect(await snapshot()).toBe(imported);
});

it('imports deployment-only commits and counts a shared SHA just once', async () => {
  const normal = fetch.getMockImplementation();
  responses.commits = [commit('6')];
  fetch.mockImplementation(url => new URL(url).searchParams.has('sha')
    ? Response.json([commit('6'), commit('8')]) : normal(url));
  await expect(sync()).resolves.toMatchObject(counts(2, 0, 0));
  expect((await Activity.findOne({ externalId: commit('6').sha })).branch).toBe('main');
  expect((await Activity.findOne({ externalId: commit('8').sha })).branch).toBe('deployment/teamproof-production');
  await expect(sync()).resolves.toMatchObject(counts(0, 0, 0));
});
