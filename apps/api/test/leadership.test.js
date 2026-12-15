import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { testUri } from '../src/config/local.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { Membership } from '../src/models/Membership.js';
import { User } from '../src/models/User.js';
import { Evidence } from '../src/models/Evidence.js';

const api = '/api/v1';
const get = (user, url) => request(app).get(url).set('Cookie', user.cookie);
const post = (user, url, data) => request(app).post(url).set('Cookie', user.cookie).send(data);
const patch = (user, url) => request(app).patch(url).set('Cookie', user.cookie).send({ title: 'Updated workspace' });
const command = (action, expectedRevision) => ({ action, expectedRevision });
const offer = (recipient, revision = 0) => ({ ...command('offer', revision), recipientId: recipient.id });
const day = 86400000;

async function checked(req, status = 200) {
  const response = await req.expect(status);
  expect(response.headers['cache-control']).toBe('private, no-store');
  if (status >= 400) expect(response.body).toEqual({ error: expect.any(String) });
  return response.body;
}

async function register(name) {
  const res = await request(app).post(api + '/auth/register').send({
    name, email: randomUUID() + '@example.invalid', password: randomUUID(),
  }).expect(201);
  return { id: res.body.user._id, cookie: res.headers['set-cookie'][0].split(';')[0] };
}

describe('Explicit leadership succession', () => {
  let owner, recipient, peer, faculty, outsider;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    owner = await register('Original Leader');
    recipient = await register('Next Leader');
    peer = await register('Team Member');
    faculty = await register('Faculty Advisor');
    outsider = await register('Outside Member');
    await User.updateOne({ _id: faculty.id }, { $set: { role: 'faculty' } });
  });
  afterAll(closeDB);

  async function workspace() {
    const res = await post(owner, api + '/projects', {
      title: 'Shared workspace', description: 'Project led by a student',
    }).expect(201);
    const id = res.body.project._id;
    const base = api + '/projects/' + id;
    await Membership.insertMany([
      { project: id, user: recipient.id }, { project: id, user: peer.id },
      { project: id, user: faculty.id, role: 'faculty_reviewer' },
    ]);
    const set = (user, fields) => Membership.updateOne({ project: id, user: user.id }, { $set: fields });
    const dashboard = api + '/dashboard/overview?projectId=' + id;
    return { id, base, dashboard, url: base + '/leadership', set };
  }

  it('only shows an offer to the parties and scopes decline and cancellation history', async () => {
    const { id, url, base, dashboard } = await workspace();
    const initial = { ownerId: owner.id, revision: 0, pending: null, history: [], actions: ['offer'] };
    expect(await checked(get(owner, url))).toEqual(initial);
    const sent = await checked(post(owner, url, offer(recipient)), 201);
    const pair = { from: owner.id, to: recipient.id };
    const first = { ...pair, revision: 1, action: 'offer', actor: owner.id, at: expect.any(String) };
    expect(sent).toEqual({
      ownerId: owner.id, revision: 1, actions: ['cancel'],
      pending: { ...pair, expiresAt: expect.any(String) }, history: [first],
    });
    expect(Date.parse(sent.pending.expiresAt) - Date.parse(sent.history[0].at)).toBe(7 * day);
    const inbox = await checked(get(recipient, url));
    expect(inbox.actions.sort()).toEqual(['accept', 'decline']);
    expect(inbox.pending).toEqual(sent.pending);
    for (const bystander of [peer, faculty]) {
      expect(await checked(get(bystander, url))).toEqual({ ...initial, revision: 1, actions: [] });
    }
    // Inspect generic project views while the confidential offer is live.
    const list = await get(peer, api + '/projects').expect(200);
    const publicViews = [list.body.projects.find(p => p._id === id)];
    for (const path of [base, dashboard]) {
      publicViews.push((await get(owner, path).expect(200)).body.project);
    }
    await get(owner, base + '/faculty-workspace').expect(403);
    publicViews.push((await get(faculty, base + '/faculty-workspace').expect(200)).body.project);
    for (const project of publicViews) {
      expect(project._id).toBe(id);
      expect(Object.keys(project).join(' ')).not.toMatch(/leadership|transfer|leaderMembership|pending|history/i);
      expect(JSON.stringify(project)).not.toContain(recipient.id);
    }
    await checked(post(peer, url, command('accept', 1)), 403);
    await checked(post(owner, url, command('accept', 1)), 403);
    await checked(post(recipient, url, command('cancel', 1)), 403);
    const declined = await checked(post(recipient, url, command('decline', 1)), 201);
    expect(declined.pending).toBeNull();
    expect(declined.ownerId).toBe(owner.id);
    await checked(post(owner, url, offer(peer, 2)), 201);
    expect(await checked(get(recipient, url))).toEqual({ ...declined, revision: 3 });
    const cancelled = await checked(post(owner, url, command('cancel', 3)), 201);
    expect(cancelled.history.map(e => e.action)).toEqual(['cancel', 'offer', 'decline', 'offer']);
    expect(cancelled.pending).toBeNull();
    expect((await checked(get(peer, url))).history).toEqual(cancelled.history.slice(0, 2));
    await checked(post(peer, url, command('accept', 3)), 409);
  });

  it('requires cancellation before reactivating a recipient who left', async () => {
    const { url, base, set } = await workspace();
    await checked(post(owner, url, offer(recipient)), 201);
    await set(recipient, { status: 'left' });
    const { email } = await User.findById(recipient.id).lean();
    const add = () => post(owner, base + '/members', { email });
    await checked(add(), 409);
    await checked(post(recipient, url, command('accept', 1)), 403);
    await checked(post(owner, url, command('cancel', 1)), 201);
    await checked(add());
    await checked(post(recipient, url, command('accept', 1)), 409);
  });

  it('allocates distinct task references across concurrent writes and deletion', async () => {
    const { base } = await workspace();
    const add = () => checked(post(owner, base + '/tasks', { title: 'Audit assigned changes' }), 201);
    const rows = await Promise.all([add(), add(), add()]);
    expect(rows.map(r => r.task.taskIdStr).sort()).toEqual(['CC-1', 'CC-2', 'CC-3']);
    for (const { task } of rows.filter(row => row.task.taskIdStr !== 'CC-1')) {
      await request(app).delete(base + '/tasks/' + task._id).set('Cookie', owner.cookie).expect(200);
    }
    expect((await add()).task.taskIdStr).toBe('CC-4');
    expect((await checked(get(owner, base))).project).not.toHaveProperty('taskCounter');
  });

  it('admits one racing acceptance and removes stale authority from every project projection', async () => {
    const { id, base, dashboard, url } = await workspace();
    await checked(post(owner, url, offer(recipient)), 201);
    await patch(recipient, base).expect(403);
    const accept = () => post(recipient, url, command('accept', 1));
    const pair = await Promise.all([accept(), accept()]);
    expect(pair.map(r => r.status).sort()).toEqual([201, 409]);
    const result = pair.find(r => r.status === 201).body;
    expect(result).toEqual({
      ownerId: recipient.id, revision: 2, actions: ['offer'], pending: null,
      history: ['accept', 'offer'].map((action, index) => ({
        action, revision: 2 - index, actor: index ? owner.id : recipient.id,
        from: owner.id, to: recipient.id, at: expect.any(String),
      })),
    });
    await checked(accept(), 409);
    expect(await checked(get(owner, url))).toEqual({ ...result, actions: [] });
    await checked(post(owner, url, offer(peer, 2)), 403);
    await patch(owner, base).expect(403);
    await patch(recipient, base).expect(200);
    await get(owner, base + '/faculty-workspace').expect(403);
    await get(recipient, base + '/faculty-workspace').expect(403);
    await get(faculty, base + '/faculty-workspace').expect(200);
    const { members } = (await get(peer, base + '/members').expect(200)).body;
    for (const [user, role] of [[owner, 'member'], [recipient, 'owner'], [faculty, 'faculty_reviewer']]) {
      expect(members.find(m => m.user._id === user.id).role).toBe(role);
      const overview = (await get(user, dashboard).expect(200)).body;
      expect(overview.currentMemberRole).toBe(role);
      expect(overview.project.owner._id).toBe(recipient.id);
      expect(overview.project).not.toHaveProperty('leaderMembership');
      expect(overview.project).not.toHaveProperty('leadership');
      const passport = await checked(get(user, api + '/passport/me'));
      expect(passport.projects.items.find(p => p.projectId === id).role).toBe(role);
    }
  });

  it('rechecks DNA and issue rights and never lets a former leader confirm their own issue', async () => {
    const { id, base, url } = await workspace();
    const approval = {
      reviewed: true, parentId: null, reason: 'Review objectives',
      content: {
        domain: 'Design', problem: 'Form usability', objectives: 'Reduce confusion',
        approach: 'Field review', deliverables: 'Prototype', responsibilities: 'Team',
        requirements: [{ id: 'R-1', text: 'Label fields', acceptance: 'Each field has a label' }],
      },
    };
    const dna = base + '/dna';
    const parentId = (await checked(post(owner, dna, approval), 201)).revision.id;
    const chain = async user => {
      const source = await Evidence.create({
        project: id, contributor: user.id, title: 'Form labels', evidenceIdStr: 'EV-' + user.id,
        description: 'Checked form labels',
      });
      return base + '/attributions/' + source._id;
    };
    const own = await chain(owner);
    const incoming = await chain(recipient);
    const past = await Evidence.create({
      project: id, contributor: recipient.id, title: 'Early draft', evidenceIdStr: 'EV-PAST', description: 'Internal',
    });
    const settled = base + '/attributions/' + past._id;
    const other = await chain(peer);
    const issue = dnaId => ({
      action: 'issue', expectedSequence: 0, note: 'Reviewed form',
      details: {
        dnaId, requirementId: 'R-1', unplannedReason: '', workDate: '2024-05-02',
        role: 'Designer', description: 'Reviewed labels',
      },
    });
    await checked(post(owner, own, issue(parentId)), 201);
    await checked(post(owner, incoming, issue(parentId)), 201);
    await checked(post(owner, settled, issue(parentId)), 201);
    await checked(post(recipient, settled, { action: 'confirm', expectedSequence: 1, note: 'Personal notes' }), 201);
    await checked(post(owner, url, offer(recipient)), 201);
    await checked(post(recipient, url, command('accept', 1)), 201);
    expect((await checked(get(owner, dna))).canApprove).toBe(false);
    expect((await checked(get(recipient, dna))).canApprove).toBe(true);
    await checked(post(owner, dna, { ...approval, parentId }), 403);
    const revision = (await checked(post(recipient, dna, { ...approval, parentId }), 201)).revision;
    await checked(post(owner, other, issue(revision.id)), 403);
    await checked(post(recipient, other, issue(revision.id)), 201);
    const confirm = { action: 'confirm', expectedSequence: 1, note: 'Checked' };
    await checked(post(owner, own, confirm), 403);
    expect((await checked(get(owner, own))).actions).not.toContain('confirm');
    const requests = api + '/passport/me/requests';
    expect((await checked(get(owner, requests))).items).toEqual([]);
    expect((await checked(get(peer, requests))).items.map(item => item.projectId)).toContain(id);
    expect((await checked(post(peer, other, confirm), 201)).state).toBe('confirmed');
    await checked(get(faculty, settled), 403);
    await checked(post(recipient, incoming, confirm), 403);
    for (const [url, actor] of [[own, owner], [incoming, recipient]]) {
      const attest = { ...confirm, action: 'attest', conflictFree: true };
      expect((await checked(post(faculty, url, attest), 201)).state).toBe('confirmed');
      const page = await checked(get(actor, api + '/passport/me/contributions'));
      expect(page.items.find(row => url.endsWith(row.evidenceId))?.confirmation).toBe('independent');
    }
  });

  it('denies invalid commands, ineligible targets, stale roles and inactive access without mutation', async () => {
    const { url, base, set } = await workspace();
    await checked(request(app).get(url), 401);
    await checked(request(app).post(url).send(offer(recipient)), 401);
    await checked(get(outsider, url), 403);
    await checked(get(owner, url + '?userId=' + peer.id), 400);
    await checked(get(owner, url).send({ actor: peer.id }), 400);
    for (const patch of [
      { action: 'force' }, { expectedRevision: -1 }, { expectedRevision: '0' },
      { recipientId: 'invalid' }, { recipientId: undefined }, { ownerId: recipient.id }, { action: 'accept' },
    ]) await checked(post(owner, url, { ...offer(recipient), ...patch }), 400);
    for (const target of [owner, outsider, faculty]) await checked(post(owner, url, offer(target)), 403);
    await set(peer, { role: 'owner' });
    await patch(peer, base).expect(403);
    await checked(post(peer, url, offer(recipient)), 403);
    await set(recipient, { status: 'invited' });
    await checked(post(owner, url, offer(recipient)), 403);
    expect((await checked(get(owner, url))).revision).toBe(0);
    await set(owner, { status: 'left' });
    await get(owner, base).expect(403);
    await patch(owner, base).expect(403);
    await checked(get(owner, url), 403);
  });

  it('validates recipient membership again before acceptance', async () => {
    const { id, url, set } = await workspace();
    await checked(post(owner, url, offer(recipient)), 201);
    await set(recipient, { status: 'left' });
    await checked(post(recipient, url, command('accept', 1)), 403);
    // A new active membership for the same account cannot redeem a previous offer.
    await set(recipient, { user: outsider.id });
    await Membership.create({ project: id, user: recipient.id, role: 'member' });
    expect(await checked(get(recipient, url))).toMatchObject({ actions: [], pending: null });
    await checked(post(recipient, url, command('accept', 1)), 403);
    expect(await checked(get(owner, url))).toMatchObject({ revision: 1, ownerId: owner.id });
  });

  it('limits the visible history to the newest 20 decisions per reader', async () => {
    const { url } = await workspace();
    for (let i = 0; i < 22; i += 2) {
      await checked(post(owner, url, offer(i === 0 ? peer : recipient, i)), 201);
      await checked(post(owner, url, command('cancel', i + 1)), 201);
    }
    const recent = await checked(get(owner, url));
    expect(recent.history.map(e => e.revision)).toEqual(Array.from({ length: 20 }, (_, i) => 22 - i));
    const involved = await checked(get(peer, url));
    expect(involved.history.map(e => e.revision)).toEqual([2, 1]);
  });

  it('requires explicit cancellation of an expired offer', async () => {
    const { url } = await workspace();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() - 8 * day);
      await checked(post(owner, url, offer(recipient)), 201);
    } finally {
      vi.useRealTimers();
    }
    await checked(post(recipient, url, command('accept', 1)), 409);
    const expired = await checked(get(recipient, url));
    expect(expired.actions).toEqual([]);
    const cancelled = await checked(post(owner, url, command('cancel', 1)), 201);
    expect(cancelled.ownerId).toBe(owner.id);
    expect(cancelled.pending).toBeNull();
  });
});
