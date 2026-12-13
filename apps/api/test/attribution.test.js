import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { testUri } from '../src/config/local.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { User } from '../src/models/User.js';
import { Evidence } from '../src/models/Evidence.js';
import { Membership } from '../src/models/Membership.js';
import { Attribution } from '../src/models/Attribution.js';

const api = '/api/v1';
const get = (user, url) => request(app).get(url).set('Cookie', user.cookie);
const post = (user, url, data) => request(app).post(url).set('Cookie', user.cookie).send(data);
const command = (action, expectedSequence, extra) => ({
  action, expectedSequence, note: 'Reviewed ' + action, ...extra,
});
const issue = (sequence, details) => command('issue', sequence, { details });
const attest = sequence => command('attest', sequence, { conflictFree: true });

async function checked(req, status) {
  const res = await req.expect(status);
  expect(res.headers['cache-control']).toBe('private, no-store');
  if (status >= 400) expect(res.body).toEqual({ error: expect.any(String) });
  return res.body;
}

async function register(name) {
  const res = await request(app).post(api + '/auth/register').send({
    name, email: randomUUID() + '@example.invalid', password: randomUUID(),
  }).expect(201);
  return { id: res.body.user._id, cookie: res.headers['set-cookie'][0].split(';')[0] };
}

describe('Private evidence-linked attribution', () => {
  let owner, subject, peer, reviewer, outsider;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    owner = await register('Project Leader');
    subject = await register('Project Member');
    peer = await register('Other Member');
    reviewer = await register('Faculty Reviewer');
    outsider = await register('Nonmember');
    // Synthetic administrative provisioning. Registration alone never grants faculty status.
    await User.updateOne({ _id: reviewer.id }, { $set: { role: 'faculty' } });
  });
  afterAll(closeDB);

  async function workspace(contributor = subject) {
    const res = await post(owner, api + '/projects', {
      title: 'Review workspace', description: 'Private project context',
    }).expect(201);
    const project = res.body.project._id;
    const base = api + '/projects/' + project;
    await Membership.insertMany([
      { project, user: subject.id }, { project, user: peer.id },
      { project, user: reviewer.id, role: 'faculty_reviewer' },
    ]);
    const evidence = await Evidence.create({
      project, contributor: contributor.id, evidenceIdStr: 'EV-01', title: 'Test notes',
      description: 'Private work log', fileUrl: '/uploads/private.pdf', status: 'Verified',
    });
    const approve = async (parentId = null) => {
      const response = await post(owner, base + '/dna', {
        parentId, reviewed: true, reason: 'Review scope',
        content: {
          domain: 'Software', problem: 'Insufficient coverage', objectives: 'Improve coverage',
          requirements: [{ id: 'R-1', text: 'Check inputs', acceptance: 'Invalid data rejected' }],
          approach: 'Test cases', deliverables: 'Test report', responsibilities: 'Team review',
        },
      }).expect(201);
      return response.body.revision.id;
    };
    const details = {
      dnaId: await approve(), requirementId: 'R-1', unplannedReason: '',
      role: 'Tester', description: 'Checked input limits', workDate: '2024-02-29',
    };
    const url = base + '/attributions/' + evidence._id;
    const change = (user, fields) => Membership.updateOne({ project, user: user.id }, { $set: fields });
    const rows = () => Attribution.find({ project, evidence: evidence._id }).sort({ sequence: 1 }).lean();
    return { base, url, evidence, approve, details, rows, change };
  }

  it('discards private history when a transfer completes during the read', async () => {
    const { base, url } = await workspace();
    await post(subject, url, command('request', 0)).expect(201);
    await post(subject, url, command('dispute', 1)).expect(201);
    await post(owner, base + '/leadership', {
      action: 'offer', expectedRevision: 0, recipientId: peer.id,
    }).expect(201);
    const find = Attribution.findOne.bind(Attribution);
    const spy = vi.spyOn(Attribution, 'findOne').mockImplementationOnce((...args) => {
      const query = find(...args);
      query.pre(async function () {
        await post(peer, base + '/leadership', { action: 'accept', expectedRevision: 1 }).expect(201);
      });
      return query;
    });
    try {
      await checked(get(owner, url + '/history/2'), 403);
    } finally { spy.mockRestore(); }
    expect((await checked(get(peer, url), 200)).state).toBe('disputed');
  });

  it('excludes an earlier issuer who becomes faculty after a disputed transfer', async () => {
    const { url, base, change, details } = await workspace();
    await post(owner, url, issue(0, details)).expect(201);
    await post(subject, url, command('dispute', 1)).expect(201);
    await post(owner, url, command('reply', 2)).expect(201);
    await post(owner, base + '/leadership', {
      action: 'offer', expectedRevision: 0, recipientId: subject.id,
    }).expect(201);
    await post(subject, base + '/leadership', { action: 'accept', expectedRevision: 1 }).expect(201);
    await post(subject, url, issue(3, details)).expect(201);
    const { role } = await User.findById(owner.id).lean();
    try {
      await User.updateOne({ _id: owner.id }, { $set: { role: 'faculty' } });
      await change(owner, { role: 'faculty_reviewer' });
      await checked(get(owner, url), 403);
      await checked(post(owner, url, attest(4)), 403);
      const limited = await checked(get(reviewer, url), 200);
      expect(limited.limited).toBe(true);
      expect(limited.events.map(e => e.sequence)).toEqual([4]);
      const response = await checked(post(reviewer, url, attest(4)), 201);
      expect(response.events.map(e => e.sequence)).toEqual([5, 4]);
      await checked(get(reviewer, url + '/history/4'), 403);
    } finally { await User.updateOne({ _id: owner.id }, { $set: { role } }); }
  });

  it('records request, decline, re-request, issuance and renewed confirmation without rewriting history', async () => {
    const { url, evidence, details, rows } = await workspace();
    const original = await Evidence.findById(evidence._id).lean();
    expect(await checked(get(subject, url), 200)).toEqual({
      state: 'none', sequence: 0, actions: ['request'], events: [],
    });
    const events = [];
    const step = async (actor, data, state) => {
      const body = await checked(post(actor, url, data), 201);
      const { at } = body.events[0];
      expect(new Date(at).toISOString()).toBe(at);
      events.unshift({
        sequence: events.length + 1, action: data.action, actorId: actor.id, at,
        note: data.note.trim(), details: data.details ?? null,
      });
      expect(body).toEqual({ state, sequence: events.length, actions: expect.any(Array), events });
      return body;
    };
    await step(subject, command('request', 0, { note: '  Added boundary tests  ' }), 'requested');
    expect((await checked(get(owner, url), 200)).actions.sort()).toEqual(['decline', 'issue']);
    await step(owner, command('decline', 1), 'declined');
    await step(subject, command('request', 2), 'requested');
    await step(owner, issue(3, details), 'pending');
    expect((await checked(get(subject, url), 200)).actions.sort()).toEqual(['confirm', 'correct', 'dispute']);
    await step(subject, command('correct', 4), 'correction');
    const revised = { ...details, description: 'Reviewed and wrote boundary tests' };
    await step(owner, issue(5, revised), 'pending');
    await step(subject, command('confirm', 6), 'confirmed');
    await step(subject, command('correct', 7), 'correction');
    await checked(post(subject, url, command('confirm', 8)), 403);
    await step(owner, issue(8, revised), 'pending');
    await step(subject, command('confirm', 9), 'confirmed');
    const unplanned = { ...details, requirementId: null, unplannedReason: 'Unexpected defect' };
    await step(owner, issue(10, unplanned), 'pending');
    await checked(post(subject, url, command('confirm', 9)), 409);
    const final = await step(subject, command('confirm', 11), 'confirmed');
    expect(await checked(get(subject, url), 200)).toEqual(final);
    expect((await checked(get(owner, url), 200)).events).toEqual(events);
    expect(await rows()).toHaveLength(12);
    expect(await Evidence.findById(evidence._id).lean()).toEqual(original);
  });

  it('denies unrelated readers, member issuance, impersonation, foreign evidence and owner fallback', async () => {
    const { url, base, details, rows, change } = await workspace();
    const other = await workspace();
    const foreign = base + '/attributions/' + other.evidence._id;
    await checked(request(app).get(url), 401);
    await checked(request(app).post(url).send(issue(0, details)), 401);
    await checked(get(outsider, foreign), 403);
    await checked(get(owner, foreign), 404);
    await checked(post(owner, foreign, issue(0, details)), 404);
    for (const actor of [peer, outsider, reviewer]) {
      await checked(get(actor, url), 403);
      await checked(post(actor, url, command('request', 0)), 403);
    }
    await checked(post(subject, url, issue(0, details)), 403);
    await checked(post(owner, url, command('request', 0)), 403);
    await change(peer, { role: 'owner' });
    await checked(post(peer, url, issue(0, details)), 403);
    await change(owner, { role: 'member' });
    await checked(post(owner, url, issue(0, details)), 403);
    await change(owner, { role: 'owner', status: 'left' });
    await checked(get(owner, url), 403);
    await checked(get(subject, url), 403);
    await checked(post(owner, url, issue(0, details)), 403);
    expect(await rows()).toEqual([]);
    expect(await other.rows()).toEqual([]);
  });

  it('rechecks subject membership even when an owner or a previous session holds a valid sequence', async () => {
    const { url, details, rows, change } = await workspace();
    await checked(post(owner, url, issue(0, details)), 201);
    const before = await rows();
    await checked(post(owner, url, command('confirm', 1)), 403);
    await checked(post(reviewer, url, attest(1)), 403);
    await checked(get(reviewer, url), 403);
    await change(subject, { status: 'left' });
    await checked(get(subject, url), 403);
    await checked(post(subject, url, command('confirm', 1)), 403);
    await checked(get(owner, url), 403);
    expect(await rows()).toEqual(before);
  });

  it('requires independent faculty role, current review membership and a conflict declaration for leader work', async () => {
    const { url, details, rows, change } = await workspace(owner);
    await checked(get(reviewer, url), 403);
    await checked(post(owner, url, command('request', 0)), 403);
    const pending = await checked(post(owner, url, issue(0, details)), 201);
    expect(pending.state).toBe('pending');
    expect(pending.actions).not.toContain('confirm');
    await checked(post(owner, url, command('confirm', 1)), 403);
    await checked(post(owner, url, attest(1)), 403);
    await change(peer, { role: 'faculty_reviewer' });
    await checked(post(peer, url, attest(1)), 403);
    await change(reviewer, { role: 'member' });
    await checked(post(reviewer, url, attest(1)), 403);
    await change(reviewer, { role: 'faculty_reviewer', status: 'left' });
    await checked(post(reviewer, url, attest(1)), 403);
    await change(reviewer, { status: 'active' });
    expect((await checked(get(reviewer, url), 200)).actions).toEqual(['attest']);
    for (const conflictFree of [undefined, false, 'true']) {
      await checked(post(reviewer, url, command('attest', 1, { conflictFree })), 400);
    }
    expect(await rows()).toHaveLength(1);
    const result = await checked(post(reviewer, url, attest(1)), 201);
    expect(result.state).toBe('confirmed');
    expect(result.events[0]).toMatchObject({ sequence: 2, action: 'attest', actorId: reviewer.id });
    expect((await checked(get(owner, url), 200)).events).toEqual(result.events);
    const audit = await rows();
    expect(audit.map(event => event.conflictFree)).toEqual([false, true]);
    await expect(Attribution.updateOne({ _id: audit[1]._id }, { $set: { conflictFree: false } }).exec())
      .rejects.toThrow(/append-only/);
    expect(await rows()).toEqual(audit);
  });

  it('accepts a single append per sequence under competing requests and replies', async () => {
    const { url, details, rows } = await workspace();
    const race = async (actor, a, b) => {
      const responses = await Promise.all([post(actor, url, a), post(actor, url, b)]);
      expect(responses.map(r => r.status).sort()).toEqual([201, 409]);
      for (const res of responses) expect(res.headers['cache-control']).toBe('private, no-store');
      return responses.find(r => r.status === 201).body;
    };
    const submit = command('request', 0);
    await race(subject, submit, submit);
    await checked(post(subject, url, submit), 409);
    await checked(post(owner, url, issue(1, details)), 201);
    const result = await race(subject, command('confirm', 2), command('correct', 2));
    expect(result.sequence).toBe(3);
    expect(await checked(get(subject, url), 200)).toEqual(result);
    expect(await rows()).toHaveLength(3);
  });

  it('rejects unsupported fields, invalid dates, missing requirements and stale or foreign DNA without issuing', async () => {
    const { url, details, approve, rows } = await workspace();
    const other = await workspace();
    const bad = data => checked(post(owner, url, data), 400);
    for (const patch of [
      { actorId: peer.id }, { subject: outsider.id }, { conflictFree: true }, { sequence: 1 },
      { expectedSequence: -1 }, { expectedSequence: '0' }, { expectedSequence: 0.5 },
      { note: ' ' }, { note: 'x'.repeat(501) }, { details: undefined }, { action: 'publish' },
    ]) await bad({ ...issue(0, details), ...patch });
    for (const patch of [
      { dnaId: undefined }, { dnaId: other.details.dnaId }, { requirementId: 'R-2' },
      { requirementId: null }, { requirementId: null, unplannedReason: 'x'.repeat(301) },
      { unplannedReason: 'Already planned' }, { role: ' ' }, { role: 'x'.repeat(121) },
      { description: '' }, { description: 'x'.repeat(1001) }, { evidenceId: other.evidence._id },
      { workDate: '2025-02-29' }, { workDate: '2020-2-1' }, { workDate: '9999-12-31' },
    ]) await bad(issue(0, { ...details, ...patch }));
    await checked(post(subject, url, command('request', 0, { details })), 400);
    await checked(get(owner, url + '?actorId=' + peer.id), 400);
    await checked(get(owner, url).send({ subject: peer.id }), 400);
    await approve(details.dnaId);
    await bad(issue(0, details));
    expect(await rows()).toEqual([]);
  });

  it('pages long histories without losing the ability to reply or correct an attribution', async () => {
    const { url, rows, change } = await workspace();
    for (let i = 0; i < 50; i += 2) {
      await checked(post(subject, url, command('request', i)), 201);
      await checked(post(owner, url, command('decline', i + 1)), 201);
    }
    const chain = await checked(get(subject, url), 200);
    expect(chain.actions).toEqual(['request', 'dispute']);
    expect(chain.events.map(e => e.sequence)).toEqual(Array.from({ length: 50 }, (_, i) => 50 - i));
    const posted = await checked(post(subject, url, command('request', 50)), 201);
    expect(posted.events.map(e => e.sequence)).toEqual(Array.from({ length: 50 }, (_, i) => 51 - i));
    expect(await rows()).toHaveLength(51);
    const history = url + '/history/';
    expect(await checked(get(subject, history + '2'), 200)).toEqual({ events: [chain.events.at(-1)] });
    expect(await checked(get(owner, history + '51'), 200)).toEqual({ events: chain.events });
    expect(await checked(get(subject, history + '1'), 200)).toEqual({ events: [] });
    for (const cursor of ['0', '01', '-1', '1.25', '2?before=1', '9007199254740992']) {
      await checked(get(subject, history + cursor), 400);
    }
    await checked(get(subject, history + '2').send({ userId: peer.id }), 400);
    await checked(get(peer, history + '2'), 403);
    await checked(get(outsider, history + '2'), 403);
    await checked(request(app).get(history + '2'), 401);
    await change(subject, { status: 'left' });
    await checked(get(subject, history + '2'), 403);
    await checked(get(owner, history + '2'), 403);
  });
});
