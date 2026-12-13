import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';
import { Attribution } from '../src/models/Attribution.js';
import { Evidence } from '../src/models/Evidence.js';
import { Membership } from '../src/models/Membership.js';
import { User } from '../src/models/User.js';

const api = '/api/v1';
const get = (actor, url) => request(app).get(url).set('Cookie', actor.cookie);
const post = (actor, url, data) => request(app).post(url).set('Cookie', actor.cookie).send(data);
const recorded = { recorded: true };

async function checked(req, status = 200) {
  const res = await req.expect(status);
  expect(res.headers['cache-control']).toBe('private, no-store');
  if (status >= 400) expect(res.body).toEqual({ error: expect.any(String) });
  return res.body;
}

async function register(name, faculty = false) {
  const res = await request(app).post(api + '/auth/register')
    .send({ name, email: randomUUID() + '@example.invalid', password: randomUUID() }).expect(201);
  const id = res.body.user._id;
  if (faculty) await User.updateOne({ _id: id }, { $set: { role: 'faculty' } });
  return { id, cookie: res.headers['set-cookie'][0].split(';')[0] };
}

describe('Attribution disputes and limited faculty mediation', () => {
  let leader, subject, peer, reviewer, alternate, outsider;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    leader = await register('Project leader');
    subject = await register('Evidence author');
    peer = await register('Other participant');
    reviewer = await register('Faculty reviewer', true);
    alternate = await register('Second reviewer', true);
    outsider = await register('External faculty', true);
  });
  afterAll(closeDB);

  async function workspace(owner = leader) {
    const project = (await post(owner, api + '/projects', {
      title: 'Review workspace', description: 'Private attribution history',
    }).expect(201)).body.project._id;
    const base = api + '/projects/' + project;
    await Membership.insertMany([
      { project, user: subject.id }, { project, user: peer.id },
      ...[reviewer, alternate].map(actor => ({ project, user: actor.id, role: 'faculty_reviewer' })),
    ]);
    const { revision } = await checked(post(owner, base + '/dna', {
      parentId: null, reviewed: true, reason: 'Reviewed scope',
      content: {
        domain: 'Design', problem: 'Keyboard navigation', objectives: 'Restore focus',
        approach: 'Manual review', deliverables: 'Prototype', responsibilities: 'Team',
        requirements: [{ id: 'R-1', text: 'Manage focus', acceptance: 'Trigger regains focus' }],
      },
    }), 201);
    const details = {
      dnaId: revision.id, requirementId: 'R-1', unplannedReason: '',
      role: 'Designer', description: 'Reviewed keyboard navigation', workDate: '2024-05-02',
    };
    const change = (actor, fields) => Membership.updateOne({ project, user: actor.id }, { $set: fields });
    const transfer = async (from, to, expectedRevision = 0) => {
      const url = base + '/leadership';
      await checked(post(from, url, { action: 'offer', recipientId: to.id, expectedRevision }), 201);
      await checked(post(to, url, { action: 'accept', expectedRevision: expectedRevision + 1 }), 201);
    };
    const chain = async (contributor = subject) => {
      const evidence = await Evidence.create({
        project, contributor: contributor.id, evidenceIdStr: randomUUID(), title: 'Design evidence',
        description: 'Private submission notes', status: 'Verified',
      });
      const url = base + '/attributions/' + evidence.id;
      const submit = (actor, action, expectedSequence, extra) => post(actor, url, {
        action, expectedSequence, note: 'Private ' + action + ' ' + expectedSequence,
        ...(action === 'issue' ? { details } : {}),
        ...(['mediate', 'attest'].includes(action) ? { conflictFree: true } : {}), ...extra,
      });
      const act = (actor, action, sequence, status = 201, extra) =>
        checked(submit(actor, action, sequence, extra), status);
      const read = (actor, status = 200) => checked(get(actor, url), status);
      const rows = () => Attribution.find({ project, evidence: evidence.id }).sort({ sequence: 1 }).lean();
      return { url, id: evidence.id, submit, act, read, rows };
    };
    return { chain, change, transfer, details, base };
  }

  async function recognition(id, expected) {
    const me = api + '/passport/me';
    const result = await checked(get(subject, me));
    const item = result.officialContributions.items.find(row => row.evidenceId === id);
    const page = await checked(get(subject, me + '/contributions'));
    expect(page.items.find(row => row.evidenceId === id)).toEqual(item);
    if (expected) expect(item).toMatchObject(expected);
    else expect(item).toBeUndefined();
  }

  it('suspends credit through dispute, reply and withdrawal and requires renewed confirmation', async () => {
    const f = await workspace();
    const c = await f.chain();
    await c.act(subject, 'dispute', 0, 403);
    await c.act(leader, 'issue', 0);
    await c.act(subject, 'confirm', 1);
    await recognition(c.id, { role: 'Designer', sequence: 2 });
    const original = await c.rows();
    expect((await c.act(subject, 'dispute', 2)).state).toBe('disputed');
    await recognition(c.id);
    await c.act(leader, 'issue', 3, 403);
    await c.act(subject, 'confirm', 3, 403);
    await c.act(subject, 'reply', 3, 403);
    expect((await c.act(leader, 'reply', 3)).state).toBe('responded');
    await c.act(leader, 'reply', 4, 403);
    await c.act(leader, 'withdraw', 4, 403);
    expect((await c.act(subject, 'withdraw', 4)).state).toBe('correction');
    await recognition(c.id);
    await c.act(subject, 'dispute', 5);
    await c.act(leader, 'reply', 6);
    const details = { ...f.details, role: 'Accessibility reviewer' };
    expect((await c.act(leader, 'issue', 7, 201, { details })).state).toBe('pending');
    await recognition(c.id);
    await c.act(subject, 'confirm', 1, 409);
    await c.act(subject, 'confirm', 8);
    await recognition(c.id, { role: details.role, sequence: 9, confirmation: 'member' });
    expect((await c.rows()).slice(0, 2)).toEqual(original);
  });

  it('limits mediation to the appeal, records recusal and keeps a recommendation separate from recognition', async () => {
    const f = await workspace();
    const c = await f.chain();
    await c.act(subject, 'request', 0);
    await c.act(leader, 'decline', 1);
    await c.act(subject, 'dispute', 2);
    await c.act(leader, 'reply', 3);
    await c.read(reviewer, 403);
    const { events: [appeal] } = await c.act(subject, 'appeal', 4);
    expect(appeal).toEqual({
      action: 'appeal', actorId: subject.id, details: null, at: expect.any(String), sequence: 5, note: 'Private appeal 4',
    });
    const limited = async (actor, sequence) => {
      const result = await c.read(actor);
      expect({ ...result, actions: result.actions.sort() }).toEqual({
        state: 'appealed', sequence, actions: ['mediate', 'recuse'], limited: true, events: [appeal],
      });
      await checked(get(actor, c.url + '/history/99'), 403);
    };
    await limited(reviewer, 5);
    await c.act(leader, 'reply', 3, 409);
    await c.act(leader, 'issue', 5, 403);
    await c.act(reviewer, 'attest', 5, 403);
    expect(await c.act(reviewer, 'recuse', 5)).toEqual(recorded);
    await c.read(reviewer, 403);
    await c.act(reviewer, 'mediate', 6, 403);
    await limited(alternate, 6);
    await c.act(alternate, 'mediate', 5, 409);
    expect(await c.act(alternate, 'mediate', 6)).toEqual(recorded);
    await c.read(alternate, 403);
    const decision = await c.read(subject);
    expect(decision.state).toBe('mediated');
    expect(decision.events.map(e => e.action)).toEqual(['mediate', 'recuse', 'appeal', 'reply', 'dispute', 'decline', 'request']);
    const rows = await c.rows();
    expect(rows[6].conflictFree).toBe(true);
    expect(rows[5].conflictFree).toBe(false);
    for (const [i, event] of decision.events.toReversed().entries()) {
      expect(event).toMatchObject({
        sequence: i + 1, actorId: String(rows[i].actor), note: rows[i].note, at: rows[i].at.toISOString(),
      });
    }
    await c.act(subject, 'confirm', 7, 403);
    await recognition(c.id);
    await c.act(leader, 'issue', 7);
    await recognition(c.id);
    await c.act(subject, 'confirm', 8);
    await recognition(c.id, { sequence: 9, confirmation: 'member' });
  });

  it('lets an ignored request proceed directly to appeal and keeps unanswered or withdrawn disputes uncredited', async () => {
    const c = await (await workspace()).chain();
    await c.act(subject, 'request', 0);
    await c.act(subject, 'dispute', 1);
    await c.act(subject, 'withdraw', 2);
    await c.act(subject, 'dispute', 3);
    await c.act(subject, 'appeal', 4);
    await c.act(reviewer, 'recuse', 5);
    await c.act(alternate, 'recuse', 6);
    expect(await c.read(subject)).toMatchObject({ state: 'appealed', sequence: 7, actions: ['withdraw'] });
    await c.act(subject, 'withdraw', 7);
    await c.act(subject, 'dispute', 8);
    await c.act(subject, 'appeal', 9);
    expect(await c.act(reviewer, 'mediate', 10)).toEqual(recorded);
    expect((await c.act(subject, 'withdraw', 11)).state).toBe('correction');
    await recognition(c.id);
  });

  it('requires strict commands, an independent faculty account, current reviewer assignment and active parties', async () => {
    const f = await workspace();
    const c = await f.chain();
    await c.act(leader, 'issue', 0);
    await c.act(leader, 'dispute', 1, 403);
    await c.act(subject, 'dispute', 1);
    await c.act(leader, 'appeal', 2, 403);
    await c.act(subject, 'appeal', 2);
    const before = await c.rows();
    await checked(request(app).get(c.url), 401);
    await checked(request(app).post(c.url).send({ action: 'recuse', expectedSequence: 3, note: 'Recusal' }), 401);
    const other = await workspace();
    const foreign = other.base + '/attributions/' + c.id;
    await checked(get(reviewer, foreign), 404);
    await checked(post(reviewer, foreign, { action: 'mediate', expectedSequence: 3, note: 'Review', conflictFree: true }), 404);
    for (const conflictFree of [undefined, false, 'true']) {
      await c.act(reviewer, 'mediate', 3, 400, { conflictFree });
    }
    for (const action of ['recuse', 'dispute', 'appeal', 'withdraw', 'reply']) {
      await c.act(subject, action, 3, 400, { conflictFree: true });
    }
    for (const extra of [{ note: ' ' }, { note: 'a'.repeat(501) }, { actorId: alternate.id }, { details: f.details }]) {
      await c.act(reviewer, 'mediate', 3, 400, extra);
    }
    await f.change(peer, { role: 'faculty_reviewer' });
    await f.change(alternate, { role: 'member' });
    for (const actor of [subject, leader, peer, alternate, outsider]) {
      await c.act(actor, 'mediate', 3, 403);
      await c.act(actor, 'recuse', 3, 403);
    }
    for (const actor of [peer, alternate, outsider]) await c.read(actor, 403);
    for (const actor of [reviewer, subject, leader]) {
      await f.change(actor, { status: 'left' });
      await c.read(reviewer, 403);
      await c.act(reviewer, 'mediate', 3, 403);
      await f.change(actor, { status: 'active' });
    }
    expect(await c.rows()).toEqual(before);
  });

  it('admits only one competing recommendation and preserves the winning actor and note', async () => {
    const c = await (await workspace()).chain();
    await c.act(subject, 'request', 0);
    await c.act(subject, 'dispute', 1);
    await c.act(subject, 'appeal', 2);
    const actors = [reviewer, alternate];
    const results = await Promise.all(actors.map((actor, i) => c.submit(actor, 'mediate', 3, { note: 'Opinion ' + i })));
    const winner = results.findIndex(res => res.status === 201);
    expect(winner).toBeGreaterThanOrEqual(0);
    expect(results[winner].body).toEqual(recorded);
    expect([403, 409]).toContain(results[1 - winner].status);
    const rows = await c.rows();
    expect(rows).toHaveLength(4);
    expect(String(rows[3].actor)).toBe(actors[winner].id);
    expect(rows[3]).toMatchObject({ note: 'Opinion ' + winner, action: 'mediate', sequence: 4, state: 'mediated' });
  });

  it('excludes prior issuers, decliners and respondents even after they become faculty reviewers', async () => {
    const previous = await register('Former leader', true);
    const f = await workspace(previous);
    const claims = [];
    for (const action of ['issue', 'decline', 'reply']) {
      const c = await f.chain();
      await c.act(subject, 'request', 0);
      if (action === 'reply') {
        await c.act(subject, 'dispute', 1);
        await c.act(previous, 'reply', 2);
      } else {
        await c.act(previous, action, 1);
        await c.act(subject, 'dispute', 2);
      }
      // The first issuer remains conflicted even beyond the latest 50 events.
      let sequence = 3;
      if (action === 'issue') {
        for (let i = 0; i < 25; i++) {
          await c.act(subject, 'withdraw', sequence++);
          await c.act(subject, 'dispute', sequence++);
        }
      }
      await c.act(subject, 'appeal', sequence);
      claims.push({ c, sequence: sequence + 1 });
    }
    await f.transfer(previous, peer);
    await f.change(previous, { role: 'faculty_reviewer' });
    for (const { c, sequence } of claims) {
      await c.read(previous, 403);
      await c.act(previous, 'mediate', sequence, 403);
      expect((await c.read(reviewer)).limited).toBe(true);
    }
  }, 15000);

  it('does not expose a past dispute at independent attestation or let an attester mediate later', async () => {
    const f = await workspace();
    const c = await f.chain();
    await c.act(subject, 'request', 0);
    await c.act(subject, 'dispute', 1);
    await c.act(subject, 'appeal', 2);
    await c.act(alternate, 'mediate', 3);
    await c.act(leader, 'issue', 4);
    await f.transfer(leader, subject);
    for (const action of ['confirm', 'attest', 'dispute']) await c.act(subject, action, 5, 403);
    await c.act(alternate, 'attest', 5, 403);
    const independent = await c.read(reviewer);
    expect(independent.limited).toBe(true);
    expect(independent.actions).toContain('attest');
    expect(independent.events.map(e => e.action)).toEqual(['issue']);
    await checked(get(reviewer, c.url + '/history/6'), 403);
    const result = await c.act(reviewer, 'attest', 5);
    expect(result.events.map(e => e.action)).toEqual(['attest', 'issue']);
    expect(JSON.stringify(result)).not.toContain('Private appeal');
    expect(JSON.stringify(result)).not.toContain(alternate.id);
    await f.transfer(subject, leader, 2);
    await c.act(subject, 'dispute', 6);
    await c.act(subject, 'appeal', 7);
    await c.read(reviewer, 403);
    await c.act(reviewer, 'mediate', 8, 403);
  });
});
