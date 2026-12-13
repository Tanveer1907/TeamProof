import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';
import { Attribution } from '../src/models/Attribution.js';
import { Evidence } from '../src/models/Evidence.js';
import { Membership } from '../src/models/Membership.js';
import { Project } from '../src/models/Project.js';
import { User } from '../src/models/User.js';

const api = '/api/v1';
const me = api + '/passport/me';
const retained = me + '/retained';
const optIn = { retain: true };
const get = (actor, url) => request(app).get(url).set('Cookie', actor.cookie);
const post = (actor, url, data) => request(app).post(url).set('Cookie', actor.cookie).send(data);
const group = (domain, year, count = 1, confirmation = 'member') => ({ domain, year, confirmation, count });
const terms = (dnaId, year) => ({
  dnaId, requirementId: 'R-1', unplannedReason: '', role: 'Confidential role',
  description: 'Private contribution description', workDate: year + '-04-02',
});

async function checked(req, status = 200) {
  const res = await req.expect(status);
  expect(res.headers['cache-control']).toBe('private, no-store');
  if (status >= 400) expect(res.body).toEqual({ error: expect.any(String) });
  return res.body;
}

async function expectRetained(user, items = []) {
  expect(await checked(get(user, retained))).toEqual({ items });
}

async function register(name = 'Private contributor') {
  const res = await request(app).post(api + '/auth/register')
    .send({ name, email: randomUUID() + '@example.invalid', password: randomUUID() }).expect(201);
  return { id: res.body.user._id, cookie: res.headers['set-cookie'][0].split(';')[0] };
}

describe('Private recognition after departure', () => {
  let owner, reviewer;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    owner = await register('Project leader');
    reviewer = await register('Faculty reviewer');
    await User.updateOne({ _id: reviewer.id }, { $set: { role: 'faculty' } });
  });
  afterAll(closeDB);

  async function workspace(subject, domain = 'Research', status = 'active') {
    const project = await Project.create({
      title: 'Confidential project', description: 'Private workspace', owner: owner.id, status,
    });
    const base = api + '/projects/' + project.id;
    await Membership.insertMany([
      { project: project.id, user: owner.id, role: 'owner' },
      { project: project.id, user: subject.id },
      { project: project.id, user: reviewer.id, role: 'faculty_reviewer' },
    ]);
    const approve = async (domain, parentId = null) => {
      const { revision } = await checked(post(owner, base + '/dna', {
        parentId, reviewed: true, reason: 'Private approval',
        content: {
          domain, problem: 'Traceability', objectives: 'Review sources', approach: 'Manual review',
          deliverables: 'Source log', responsibilities: 'Project team',
          requirements: [{ id: 'R-1', text: 'Document sources', acceptance: 'References resolve' }],
        },
      }), 201);
      return revision.id;
    };
    const dnaId = await approve(domain);
    const membership = status => Membership.updateOne({ project: project.id, user: subject.id }, { $set: { status } });
    const transfer = async (from, to, expectedRevision) => {
      const url = base + '/leadership';
      await checked(post(from, url, { action: 'offer', recipientId: to.id, expectedRevision }), 201);
      await checked(post(to, url, { action: 'accept', expectedRevision: expectedRevision + 1 }), 201);
    };
    const chain = async (year = '2024') => {
      const evidence = await Evidence.create({
        project: project.id, contributor: subject.id, evidenceIdStr: randomUUID(), title: 'Private evidence',
        description: 'Sensitive notes', fileUrl: '/uploads/private.pdf', status: 'Verified',
      });
      const url = base + '/attributions/' + evidence.id;
      const details = terms(dnaId, year);
      const act = (actor, action, expectedSequence, extra = {}, status = 201) => checked(post(actor, url, {
        action, expectedSequence, note: 'Confidential ' + action,
        ...(action === 'issue' ? { details } : {}),
        ...(['attest', 'mediate'].includes(action) ? { conflictFree: true } : {}), ...extra,
      }), status);
      const pair = async () => {
        await act(owner, 'issue', 0, optIn);
        await act(subject, 'confirm', 1, optIn);
      };
      const rows = () => Attribution.find({ project: project.id, evidence: evidence.id }).sort({ sequence: 1 }).lean();
      return { url, id: evidence.id, act, pair, rows, details };
    };
    return { base, chain, membership, transfer, approve, dnaId };
  }

  it('keeps the retained read session-only and rejects selectors, cursors and bodies', async () => {
    const user = await register();
    await checked(request(app).get(retained), 401);
    await expectRetained(user);
    for (const query of ['?userId=' + owner.id, '?after=' + user.id, '?domain=Design', '?view[all]=1']) {
      await checked(get(user, retained + query), 400);
    }
    await checked(get(user, retained).send({}), 400);
    await checked(get(user, retained).send({ userId: owner.id }), 400);
  });

  it('preserves ordinary credit on omission and never infers a second authorization', async () => {
    const subject = await register();
    const f = await workspace(subject);
    const prior = await f.chain();
    await prior.act(owner, 'issue', 0);
    await prior.act(subject, 'confirm', 1, optIn, 409);
    const ordinary = await prior.act(subject, 'confirm', 1);
    for (const event of [...ordinary.events, ...await prior.rows()]) {
      expect(event).not.toHaveProperty('retain');
      expect(event).not.toHaveProperty('retainedDomain');
    }
    const partial = await f.chain();
    await partial.act(owner, 'issue', 0, optIn);
    await partial.act(subject, 'confirm', 1);
    const { events } = await checked(get(subject, partial.url));
    expect(events[0]).not.toHaveProperty('retain');
    expect(events[1]).toEqual({
      action: 'issue', actorId: owner.id, sequence: 1, note: 'Confidential issue',
      at: expect.any(String), details: partial.details, retain: true,
    });
    const active = await checked(get(subject, me + '/contributions'));
    expect(active.items.map(item => item.evidenceId).sort()).toEqual([prior.id, partial.id].sort());
    await f.membership('left');
    await expectRetained(subject);
  });

  it('groups only opted-in work by historical year, domain and confirmation without reopening private resources', async () => {
    const subject = await register();
    const archived = await workspace(subject, 'Software', 'archived');
    const original = await archived.chain();
    await original.pair();
    const before = await original.rows();
    expect(before[0]).toMatchObject({ retain: true, retainedDomain: 'Software' });
    expect(before[1].retain).toBe(true);
    expect(before[1]).not.toHaveProperty('retainedDomain');
    const history = await checked(get(subject, original.url + '/history/3'));
    expect(history.events.map(e => e.retain)).toEqual([true, true]);
    expect(JSON.stringify(history)).not.toContain('retainedDomain');
    await archived.approve('Design', archived.dnaId);
    const completed = await workspace(subject, 'Software', 'completed');
    await (await completed.chain()).pair();
    const research = await workspace(subject, 'Research');
    await (await research.chain('2025')).pair();
    const design = await workspace(subject, 'Design');
    await (await design.chain('2025')).pair();
    const self = await design.chain('2025');
    await design.transfer(owner, subject, 0);
    await self.act(subject, 'issue', 0, optIn);
    await self.act(subject, 'confirm', 1, optIn, 403);
    await self.act(subject, 'attest', 1, optIn, 403);
    await self.act(reviewer, 'attest', 1, optIn);
    await design.transfer(subject, owner, 2);
    await expectRetained(subject);
    for (const f of [archived, completed, research, design]) await f.membership('left');
    const groups = [
      group('Design', '2025', 1, 'independent'), group('Design', '2025'),
      group('Research', '2025'), group('Software', '2024', 2),
    ];
    await expectRetained(subject, groups);
    await expectRetained(owner);
    await expectRetained(reviewer);
    const passport = await checked(get(subject, me));
    for (const section of ['projects', 'legacyEvidence', 'officialContributions']) expect(passport[section].items).toEqual([]);
    for (const url of [archived.base, archived.base + '/dna', archived.base + '/evidence/' + original.id, original.url]) {
      await checked(get(subject, url), 403);
    }
    await archived.membership('active');
    await expectRetained(subject, [...groups.slice(0, 3), group('Software', '2024')]);
    expect((await checked(get(subject, me + '/contributions'))).items.map(item => item.evidenceId)).toEqual([original.id]);
    expect(await original.rows()).toEqual(before);
  });

  it('suppresses a prior pair on correction, dispute, pending reissue or renewed credit without fresh opt-in', async () => {
    const subject = await register();
    const f = await workspace(subject);
    const chains = [];
    for (let i = 0; i < 4; i++) {
      const c = await f.chain();
      await c.pair();
      chains.push(c);
    }
    await f.membership('left');
    await expectRetained(subject, [group('Research', '2024', 4)]);
    await f.membership('active');
    await chains[0].act(subject, 'correct', 2);
    await chains[1].act(subject, 'dispute', 2);
    await chains[2].act(owner, 'issue', 2, optIn);
    await chains[3].act(owner, 'issue', 2);
    await chains[3].act(subject, 'confirm', 3, optIn, 409);
    await chains[3].act(subject, 'confirm', 3);
    await f.membership('left');
    await expectRetained(subject);
    await chains[2].act(subject, 'confirm', 3, optIn, 403);
    await f.membership('active');
    await chains[2].act(subject, 'confirm', 3, optIn);
    await f.membership('left');
    await expectRetained(subject, [group('Research', '2024')]);
  });

  it('requires the promoted subject to self-issue before independent retention can be authorized', async () => {
    const subject = await register();
    const f = await workspace(subject);
    const c = await f.chain();
    await c.act(owner, 'issue', 0, optIn);
    await f.transfer(owner, subject, 0);
    await c.act(reviewer, 'attest', 1, optIn, 409);
    await c.act(reviewer, 'attest', 1);
    await c.act(subject, 'issue', 2, optIn);
    await c.act(reviewer, 'attest', 3, { retain: true, conflictFree: false }, 400);
    await c.act(reviewer, 'attest', 3, optIn);
    const omitted = await f.chain();
    await omitted.act(subject, 'issue', 0);
    await omitted.act(reviewer, 'attest', 1, optIn, 409);
    await omitted.act(reviewer, 'attest', 1);
    const declined = await f.chain();
    await declined.act(subject, 'issue', 0, optIn);
    await declined.act(reviewer, 'attest', 1);
    await f.transfer(subject, owner, 2);
    await f.membership('left');
    await expectRetained(subject, [group('Research', '2024', 1, 'independent')]);
  });

  it('rejects invalid flags, client-supplied domains and opt-in on unrelated actions without appending', async () => {
    const subject = await register();
    const f = await workspace(subject);
    const c = await f.chain();
    for (const action of ['request', 'decline', 'correct', 'dispute', 'reply', 'appeal', 'withdraw', 'recuse', 'mediate']) {
      await c.act(subject, action, 0, optIn, 400);
    }
    for (const retain of [false, 'true', 1, null]) {
      await c.act(owner, 'issue', 0, { retain }, 400);
      await c.act(subject, 'confirm', 0, { retain }, 400);
      await c.act(reviewer, 'attest', 0, { retain }, 400);
    }
    await c.act(owner, 'issue', 0, { details: { ...c.details, retain: true } }, 400);
    await c.act(owner, 'issue', 0, { retain: true, details: { ...c.details, workDate: '0000-01-01' } }, 400);
    await c.act(owner, 'issue', 0, { retain: true, retainedDomain: 'Design' }, 400);
    expect(await c.rows()).toEqual([]);
  });

  it('uses only complete historical pairs when no live project, DNA or evidence document remains', async () => {
    const subject = await register();
    const project = new Types.ObjectId();
    await Membership.create({ project, user: subject.id, status: 'left' });
    const pair = (issue = {}, reply = {}) => {
      const common = { project, evidence: new Types.ObjectId(), subject: subject.id, note: 'Private history', retain: true };
      return [
        { ...common, actor: owner.id, action: 'issue', state: 'pending', sequence: 1,
          retainedDomain: 'Research', details: terms(String(new Types.ObjectId()), '2023'), ...issue },
        { ...common, actor: subject.id, action: 'confirm', state: 'confirmed', sequence: 2, ...reply },
      ];
    };
    await Attribution.insertMany([
      ...pair(), ...pair({ retain: undefined, retainedDomain: undefined }, { retain: undefined }),
      ...pair({ retainedDomain: undefined }), ...pair({}, { retain: undefined }),
      ...pair({}, { sequence: 3 }), ...pair({}, { project: new Types.ObjectId() }),
      ...pair({}, { actor: owner.id }), ...pair({ actor: subject.id, leaderSubject: true }),
      ...pair({}, { action: 'attest', actor: reviewer.id, conflictFree: true, leaderSubject: true }),
      ...pair({ actor: subject.id, leaderSubject: true }, { action: 'attest', actor: reviewer.id, conflictFree: false }),
    ]);
    await expectRetained(subject, [group('Research', '2023')]);
    expect((await checked(get(subject, me + '/contributions'))).items).toEqual([]);
  });
});
