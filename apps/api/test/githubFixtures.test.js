import { createHash, createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { testUri, webhookSecret } from '../src/config/local.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { Project } from '../src/models/Project.js';
import { Membership } from '../src/models/Membership.js';
import { GitHubActivity } from '../src/models/GitHubActivity.js';
import { GitHubReceipt } from '../src/models/GitHubReceipt.js';
import { Evidence } from '../src/models/Evidence.js';
import { Attribution } from '../src/models/Attribution.js';

const api = '/api/v1';
const get = (user, url) => request(app).get(url).set('Cookie', user.cookie);
const post = (user, url, data) => request(app).post(url).set('Cookie', user.cookie).send(data);
const submitted = '2026-01-01T00:00:00.000Z';
const revised = '2026-01-02T00:00:00.000Z';
const external = 'https://untrusted.example.invalid/fixture';
const commit = () => ({
  id: randomBytes(20).toString('hex'), message: 'Review labels', timestamp: submitted,
  author: { username: 'sample-author' }, url: external,
});

function deliver(payload, { event = 'push', delivery = randomUUID(), signed } = {}) {
  const bytes = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const digest = createHmac('sha256', webhookSecret).update(signed ?? bytes).digest('hex');
  const req = request(app).post(api + '/github/webhook').type('json')
    .set('x-github-event', event).set('x-hub-signature-256', 'sha256=' + digest);
  if (delivery !== null) req.set('x-github-delivery', delivery);
  return req.send(bytes);
}

async function register() {
  const email = randomUUID() + '@example.invalid';
  const res = await request(app).post(api + '/auth/register')
    .send({ email, name: 'Fixture Student', password: randomUUID() }).expect(201);
  return { email, id: res.body.user._id, cookie: res.headers['set-cookie'][0].split(';')[0] };
}

describe('Signed GitHub fixtures on the isolated test server', () => {
  let owner, member, outsider;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    owner = await register();
    member = await register();
    outsider = await register();
  });
  afterAll(closeDB);

  async function fixture(connect = true) {
    const { body } = await post(owner, api + '/projects', {
      title: 'Fixture review', description: 'Local event handling',
    }).expect(201);
    const project = body.project._id;
    await Membership.create({ project, user: member.id, role: 'member' });
    const url = api + '/projects/' + project + '/github';
    const binding = {
      fullName: 'fixture-group/work-' + randomUUID(),
      installationId: randomInt(10000, 1000000000), repositoryId: randomInt(10000, 1000000000),
    };
    if (connect) await post(owner, url + '/connect', binding).expect(200);
    const scope = {
      installation: { id: binding.installationId },
      repository: { id: binding.repositoryId, full_name: binding.fullName.toUpperCase() },
    };
    const push = { ...scope, ref: 'refs/heads/main', commits: [commit()] };
    const records = () => GitHubActivity.find({ project }).lean();
    const receipts = () => GitHubReceipt.find({ project }).lean();
    return { project, url, binding, scope, push, records, receipts };
  }

  it('limits fixture configuration to the effective leader and rejects invalid bindings and inactive candidates', async () => {
    const { project, url, binding, records } = await fixture(false);
    for (const patch of [
      { repositoryId: 0 }, { installationId: 1.5 }, { installationId: '43' }, { fullName: 'without-owner' },
    ]) await post(owner, url + '/connect', { ...binding, ...patch }).expect(400);
    const mapping = { githubUsername: 'sample-author', userId: member.id };
    await post(member, url + '/connect', binding).expect(403);
    await post(owner, url + '/connect', binding).expect(200);
    await post(member, url + '/disconnect').expect(403);
    await post(member, url + '/map-contributor', mapping).expect(403);
    await post(member, url + '/activities/' + project + '/link', {}).expect(403);
    await post(owner, url + '/map-contributor', { ...mapping, userId: outsider.id }).expect(400);
    await Membership.updateOne({ project, user: member.id }, { $set: { status: 'left' } });
    await post(owner, url + '/map-contributor', mapping).expect(400);
    await get(member, url + '/activity').expect(403);
    expect(await records()).toEqual([]);
  });

  it('validates exact signed bytes, delivery, event and the entire batch before writing', async () => {
    const { push, records, receipts } = await fixture();
    await deliver(JSON.stringify(push) + ' ', { signed: JSON.stringify(push) }).expect(401);
    for (const delivery of [null, 'invalid.id', 'x'.repeat(101)]) {
      await deliver(push, { delivery }).expect(400);
    }
    await deliver(push, { event: 'unrecognized' }).expect(400);
    for (const patch of [
      { installation: undefined }, { installation: { id: -1 } }, { repository: { id: 5 } },
      { repository: { ...push.repository, id: '5' } }, { commits: [] },
      { commits: Array.from({ length: 101 }, commit) },
      { commits: [commit(), { ...commit(), id: 'x'.repeat(40) }] },
      { commits: [{ ...commit(), timestamp: 'yesterday' }] },
    ]) await deliver({ ...push, ...patch }).expect(400);
    expect(await records()).toEqual([]);
    expect(await receipts()).toEqual([]);
  });

  it('requires one exact binding, ignores disconnected and mismatched sources and refuses ambiguity', async () => {
    const { url, push, binding, records, receipts } = await fixture();
    const ignored = async payload => {
      expect((await deliver(payload).expect(200)).body).toEqual({ ignored: true });
    };
    await ignored({ ...push, installation: { id: binding.installationId + 1 } });
    await ignored({ ...push, repository: { ...push.repository, id: binding.repositoryId + 1 } });
    await ignored({ ...push, repository: { ...push.repository, full_name: binding.fullName + '-other' } });
    const duplicate = await Project.create({
      title: 'Ambiguous binding', description: 'Conflicting fixture', owner: owner.id,
      githubConnection: binding,
    });
    await deliver(push).expect(409);
    expect(await GitHubActivity.countDocuments({ project: duplicate._id })).toBe(0);
    await Project.updateOne({ _id: duplicate._id }, { $unset: { githubConnection: 1 } });
    await post(owner, url + '/disconnect').expect(200);
    await ignored(push);
    expect(await records()).toEqual([]);
    expect(await receipts()).toEqual([]);
  });

  it('deduplicates racing deliveries and repeated commits while keeping identical SHAs in separate bindings', async () => {
    const a = await fixture();
    const b = await fixture();
    const delivery = randomUUID();
    // Both event shapes are valid so that changing only the event tests receipt identity.
    const raw = JSON.stringify({
      ...a.push, issue: { number: 9, title: 'Other signal', state: 'open', created_at: submitted },
    }, null, 2);
    const race = await Promise.all([deliver(raw, { delivery }), deliver(raw, { delivery })]);
    expect(race.map(r => r.status)).toEqual([200, 200]);
    expect(race.map(r => r.body.processedCount).sort()).toEqual([0, 1]);
    const reserved = await a.receipts();
    await deliver(raw + ' ', { delivery }).expect(409);
    await deliver(raw, { delivery, event: 'issues' }).expect(409);
    const receipts = await a.receipts();
    expect(receipts).toHaveLength(1);
    expect(receipts).toEqual(reserved);
    expect(receipts[0]).toMatchObject({
      event: 'push', deliveryId: delivery, complete: true, digest: createHash('sha256').update(raw).digest('hex'),
      revisions: [{ externalId: a.push.commits[0].id, revisionDigest: expect.stringMatching(/^[0-9a-f]{64}$/) }],
    });
    const replay = await deliver(a.push).expect(200);
    expect(replay.body).toMatchObject({ success: true, processedCount: 0 });
    const sameCommit = await deliver({ ...b.push, commits: a.push.commits }, { delivery }).expect(200);
    expect(sameCommit.body.processedCount).toBe(1);
    expect(await a.receipts()).toHaveLength(2);
    for (const fixture of [a, b]) {
      const rows = await fixture.records();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        externalId: a.push.commits[0].id, isDemoData: true, revisionDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
    }
  });

  it('retries an interrupted batch without duplicating a previously written commit', async () => {
    const { push, receipts, records } = await fixture();
    const batch = { ...push, commits: [commit(), commit()] };
    const delivery = randomUUID();
    const original = GitHubActivity.findOneAndUpdate.bind(GitHubActivity);
    const write = vi.spyOn(GitHubActivity, 'findOneAndUpdate')
      .mockImplementationOnce(original)
      .mockImplementationOnce(() => { throw new Error('Synthetic interruption'); });
    try {
      const error = await deliver(batch, { delivery }).expect(500);
      expect(error.text).not.toContain('Synthetic interruption');
    } finally {
      write.mockRestore();
    }
    expect(await records()).toHaveLength(1);
    expect((await receipts()).map(row => row.complete)).toEqual([false]);
    await deliver({ ...batch, commits: [commit()] }, { delivery }).expect(409);
    expect((await deliver(batch, { delivery }).expect(200)).body.processedCount).toBe(1);
    expect((await receipts()).map(row => row.complete)).toEqual([true]);
    expect((await records()).map(row => row.externalId).sort()).toEqual(batch.commits.map(c => c.id).sort());
  });

  it('separates PR and issue numbers, ignores out-of-order versions and scopes filtered reads', async () => {
    const { scope, records, url } = await fixture();
    for (const event of ['issues', 'pull_request']) {
      const field = event === 'issues' ? 'issue' : event;
      const item = {
        number: 17, title: 'Closed item', state: 'closed', updated_at: revised, html_url: external,
        user: { login: 'sample-author', email: member.email }, ...(field === 'issue' ? {} : { head: { sha: commit().id } }),
      };
      await deliver({ ...scope, [field]: { ...item, number: 0 } }, { event }).expect(400);
      const latest = await deliver({ ...scope, action: 'closed', [field]: item }, { event }).expect(200);
      expect(latest.body.processedCount).toBe(1);
      const old = { ...item, state: 'open', title: 'Old title', updated_at: submitted };
      const stale = await deliver({ ...scope, action: 'opened', [field]: old }, { event }).expect(200);
      expect(stale.body.processedCount).toBe(0);
      const page = await get(member, url + '/activity?type=' + field + '&limit=1').expect(200);
      expect(page.body.activities.map(a => a.activityType)).toEqual([field]);
      expect(page.body.activities[0]).toMatchObject({ title: item.title, state: 'closed' });
    }
    expect(await records()).toHaveLength(2);
    for (const query of ['type=unsupported', 'limit=0', 'limit=51', 'limit=1.5']) {
      await get(member, url + '/activity?' + query).expect(400);
    }
    await get(outsider, url + '/activity').expect(403);
  });

  it('keeps identity tentative and never imports author email, external links or official records', async () => {
    const { url, project, push, records } = await fixture();
    await post(owner, url + '/map-contributor', { githubUsername: 'sample-author', userId: member.id }).expect(200);
    const emailOnly = { ...commit(), author: { email: owner.email } };
    const mapped = { ...commit(), author: { username: 'sample-author', email: owner.email, avatar_url: external } };
    await deliver({ ...push, commits: [emailOnly, mapped] }).expect(200);
    const rows = await records();
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.externalId === emailOnly.id).candidate ?? null).toBeNull();
    expect(String(rows.find(row => row.externalId === mapped.id).candidate)).toBe(member.id);
    expect(rows.every(row => !row.contributor && row.isDemoData)).toBe(true);
    const page = await get(member, url + '/activity?type=commit&limit=50').expect(200);
    expect(page.body.activities).toHaveLength(2);
    for (const data of [rows, page.body]) {
      expect(JSON.stringify(data)).not.toContain(owner.email);
      expect(JSON.stringify(data)).not.toContain(external);
    }
    expect(await Evidence.countDocuments({ project })).toBe(0);
    expect(await Attribution.countDocuments({ project })).toBe(0);
  });

  it('redacts untrusted legacy metadata from activity responses as well as new fixture rows', async () => {
    const { url, project, binding } = await fixture();
    await GitHubActivity.create({
      project, repository: binding.fullName, activityType: 'commit', title: 'Legacy event', isDemoData: true,
      contributor: member.id, githubAuthorEmail: member.email, externalUrl: external, githubAuthorAvatar: external,
    });
    // Do not mix legacy unbound fixtures into an active binding.
    expect((await get(member, url + '/activity').expect(200)).body.activities).toEqual([]);
    await post(owner, url + '/disconnect').expect(200);
    const result = await get(member, url + '/activity?type=all').expect(200);
    expect(result.body.activities.map(row => row.title)).toEqual(['Legacy event']);
    expect(result.text).not.toContain(member.email);
    expect(result.text).not.toContain(external);
  });
});
