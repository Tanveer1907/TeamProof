import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { testUri } from '../src/config/local.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { Membership } from '../src/models/Membership.js';
import { Project } from '../src/models/Project.js';
import { ProjectDNA } from '../src/models/ProjectDNA.js';

const api = '/api/v1';
const content = {
  domain: 'Software', problem: 'Unclear changes', objectives: 'Document decisions',
  requirements: [{ id: 'R-1', text: 'Show changes', acceptance: 'Each entry identifies a revision' }],
  approach: 'Track revisions', deliverables: 'Review log', responsibilities: 'Leader reviews drafts',
};
const draft = (parentId = null) => ({ parentId, content, reason: 'Team review', reviewed: true });
const get = (user, url) => request(app).get(url).set('Cookie', user.cookie);
const post = (user, url, data) => request(app).post(url).set('Cookie', user.cookie).send(data);

function check(response, status) {
  expect(response.status).toBe(status);
  expect(response.headers['cache-control']).toBe('private, no-store');
  if (status >= 400) expect(response.body).toEqual({ error: expect.any(String) });
  return response.body;
}

async function register(name) {
  const email = randomUUID() + '@example.invalid';
  const res = await request(app).post(api + '/auth/register')
    .send({ name, email, password: randomUUID() }).expect(201);
  return { id: res.body.user._id, cookie: res.headers['set-cookie'][0].split(';')[0] };
}

async function workspace(owner) {
  const { body } = await post(owner, api + '/projects', {
    title: 'Review history', description: 'Private fixture description',
  }).expect(201);
  const id = body.project._id;
  return {
    id, url: api + '/projects/' + id + '/dna',
    rows: () => ProjectDNA.find({ project: id }).sort({ version: 1 }).lean(),
  };
}

describe('Private project DNA approvals', () => {
  let owner, member, outsider;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    owner = await register('Project Leader');
    member = await register('Project Member');
    outsider = await register('Another Leader');
  });
  afterAll(closeDB);

  it('snapshots exact approved fields and preserves history through project and requirement changes', async () => {
    const { url, id, rows } = await workspace(owner);
    expect(check(await get(owner, url), 200)).toEqual({ canApprove: true, current: null });
    check(await get(owner, url + '/1'), 404);
    const result = check(await post(owner, url, {
      ...draft(), reason: ' Team review ', content: { ...content, objectives: ' Document decisions ' },
    }), 201);
    expect(result).toEqual({ revision: {
      id: expect.stringMatching(/^[0-9a-f]{24}$/), title: 'Review history', parentId: null,
      version: 1, content: { ...content, decisions: '' }, reason: 'Team review',
      approvedAt: expect.any(String), approvedBy: owner.id,
    } });
    const first = result.revision;
    expect(new Date(first.approvedAt).toISOString()).toBe(first.approvedAt);
    const [original] = await rows();
    expect(String(original._id)).toBe(first.id);
    await Project.updateOne({ _id: id }, { $set: { title: 'Revised scope' } });
    const successor = {
      ...content, decisions: 'Handle unplanned accessibility work',
      requirements: [{ ...content.requirements[0], text: 'Show accessible changes' }],
    };
    const next = check(await post(owner, url, { ...draft(first.id), content: successor }), 201);
    expect(next).toEqual({ revision: {
      id: expect.stringMatching(/^[0-9a-f]{24}$/), title: 'Revised scope', parentId: first.id,
      version: 2, content: successor, reason: 'Team review',
      approvedAt: expect.any(String), approvedBy: owner.id,
    } });
    expect(next.revision.id).not.toBe(first.id);
    expect(check(await get(owner, url), 200)).toEqual({ canApprove: true, current: next.revision });
    expect(check(await get(owner, url + '/1'), 200)).toEqual(result);
    expect(check(await get(owner, url + '/2'), 200)).toEqual(next);
    check(await get(owner, url + '/3'), 404);
    expect((await rows())[0]).toEqual(original);
  });

  it('requires active membership for all reads and both owner checks for approval', async () => {
    const { url, id, rows } = await workspace(owner);
    const first = check(await post(owner, url, draft()), 201);
    const before = await rows();
    const reply = draft(first.revision.id);
    check(await request(app).get(url), 401);
    check(await request(app).get(url + '/1'), 401);
    check(await request(app).post(url).send(reply), 401);
    await Membership.create({ project: id, user: member.id, role: 'member' });
    const denied = async actor => {
      check(await get(actor, url), 403);
      check(await get(actor, url + '/1'), 403);
      check(await post(actor, url, reply), 403);
    };
    await denied(outsider);
    const readOnly = async actor => {
      expect(check(await get(actor, url), 200)).toEqual({ canApprove: false, current: first.revision });
      expect(check(await get(actor, url + '/1'), 200)).toEqual(first);
      check(await post(actor, url, reply), 403);
    };
    await readOnly(member);
    // Neither a stale owner role nor Project.owner alone confers approval authority.
    await Membership.updateOne({ project: id, user: member.id }, { $set: { role: 'owner' } });
    await readOnly(member);
    await Membership.updateOne({ project: id, user: owner.id }, { $set: { role: 'member' } });
    await readOnly(owner);
    await Membership.updateOne({ project: id, user: owner.id }, { $set: { role: 'owner', status: 'left' } });
    await denied(owner);
    expect(await rows()).toEqual(before);
  });

  it('serializes concurrent initial and successor approvals and rejects stale and foreign parents', async () => {
    const { url, rows } = await workspace(owner);
    const foreign = await workspace(outsider);
    const other = check(await post(outsider, foreign.url, draft()), 201).revision;
    const race = async (a, b) => {
      const responses = await Promise.all([post(owner, url, a), post(owner, url, b)]);
      const [winner, loser] = responses.sort((x, y) => x.status - y.status);
      check(loser, 409);
      return check(winner, 201).revision;
    };
    const first = await race(draft(), draft());
    expect(first.version).toBe(1);
    const second = await race(draft(first.id), { ...draft(first.id), reason: 'Alternative decision' });
    expect(second).toMatchObject({ version: 2, parentId: first.id });
    for (const parent of [first.id, other.id, null]) check(await post(owner, url, draft(parent)), 409);
    expect((await rows()).map(r => String(r._id))).toEqual([first.id, second.id]);
    expect(check(await get(owner, url + '/1'), 200)).toEqual({ revision: first });
    expect(check(await get(owner, url + '/2'), 200)).toEqual({ revision: second });
    expect(check(await get(outsider, foreign.url + '/1'), 200)).toEqual({ revision: other });
  });

  it('rejects overrides, unchecked approvals, invalid requirements and oversized text before writing', async () => {
    const { url, rows } = await workspace(owner);
    const requirement = content.requirements[0];
    const many = Array.from({ length: 31 }, (_, i) => ({ ...requirement, id: 'R-' + (i + 1) }));
    for (const patch of [
      { approvedBy: outsider.id }, { userId: outsider.id }, { approvedAt: new Date().toISOString() },
      { project: outsider.id }, { title: 'Forged title' }, { version: 2 }, { reviewed: false },
      { reviewed: 'true' }, { reviewed: undefined }, { parentId: undefined }, { parentId: 'bad' },
      { reason: ' ' }, { reason: 'x'.repeat(301) },
    ]) check(await post(owner, url, { ...draft(), ...patch }), 400);
    for (const patch of [
      { domain: 'Other' }, { fileUrl: '/uploads/private.pdf' }, { milestoneId: outsider.id },
      { approach: ' ' }, { decisions: 'x'.repeat(2001) }, { problem: 'x'.repeat(2001) },
      { responsibilities: undefined }, { requirements: [] }, { requirements: many },
      { requirements: [requirement, { ...requirement, text: 'Different text' }] },
    ]) check(await post(owner, url, { ...draft(), content: { ...content, ...patch } }), 400);
    for (const patch of [
      { id: 'R-01' }, { id: 'R-0' }, { id: 'R-10000' }, { id: 'r-1' }, { text: ' ' },
      { acceptance: '' }, { text: 'x'.repeat(501) }, { acceptance: 'x'.repeat(501) }, { link: outsider.id },
    ]) {
      const requirements = [{ ...requirement, ...patch }];
      check(await post(owner, url, { ...draft(), content: { ...content, requirements } }), 400);
    }
    check(await get(owner, api + '/projects/%ZZ/dna'), 400);
    check(await get(owner, url + '?userId=' + outsider.id), 400);
    for (const version of ['0', '-1', '1.2', 'invalid']) check(await get(owner, url + '/' + version), 400);
    check(await get(owner, url).send({ userId: outsider.id }), 400);
    const denied = await post(owner, url, draft()).set('Origin', 'https://example.invalid').expect(403);
    expect(denied.text).toBe('Forbidden');
    expect(denied.headers['cache-control']).toBe('private, no-store');
    check(await request(app).post(url).set('Cookie', owner.cookie).type('json').send('{'), 400);
    expect(await rows()).toEqual([]);
  });

  it('accepts domain and length boundaries without truncation', async () => {
    const { url } = await workspace(owner);
    const requirements = Array.from({ length: 30 }, (_, i) => ({
      id: 'R-' + (9999 - i), text: '例'.repeat(500), acceptance: '語'.repeat(500),
    }));
    let parent = null;
    for (const domain of ['Research', 'Design']) {
      const data = { ...content, domain, requirements, approach: 'क'.repeat(2000), decisions: '試'.repeat(2000) };
      const body = { ...draft(parent), content: data, reason: 'z'.repeat(300) };
      const { revision } = check(await post(owner, url, body), 201);
      expect(revision.content).toEqual(data);
      expect(revision.reason).toBe(body.reason);
      parent = revision.id;
    }
  });

  it('refuses edits and deletes and blocks direct model updates on approved rows', async () => {
    const { url, rows } = await workspace(owner);
    const { revision } = check(await post(owner, url, draft()), 201);
    const before = await rows();
    for (const target of [url, url + '/1']) {
      for (const method of ['patch', 'put', 'delete']) {
        const response = await request(app)[method](target).set('Cookie', owner.cookie);
        expect([404, 405]).toContain(response.status);
        expect(response.headers['cache-control']).toBe('private, no-store');
      }
    }
    await expect(ProjectDNA.updateOne({ _id: revision.id }, { $set: { reason: 'Replaced' } }).exec())
      .rejects.toThrow(/append-only/);
    expect(await rows()).toEqual(before);
  });
});
