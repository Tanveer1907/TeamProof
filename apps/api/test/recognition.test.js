import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { testUri } from '../src/config/local.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { User } from '../src/models/User.js';
import { Membership } from '../src/models/Membership.js';
import { Project } from '../src/models/Project.js';
import { ProjectDNA } from '../src/models/ProjectDNA.js';
import { Evidence } from '../src/models/Evidence.js';
import { Attribution } from '../src/models/Attribution.js';

const me = '/api/v1/passport/me';
const empty = { items: [], next: null };
const get = (user, suffix = '') => request(app).get(me + suffix).set('Cookie', user.cookie);
async function checked(req, status = 200) {
  const res = await req.expect(status);
  expect(res.headers['cache-control']).toBe('private, no-store');
  return res.body;
}

async function register() {
  const res = await request(app).post('/api/v1/auth/register').send({
    name: 'Synthetic reader', email: randomUUID() + '@example.invalid', password: randomUUID(),
  }).expect(201);
  return { id: res.body.user._id, cookie: res.headers['set-cookie'][0].split(';')[0] };
}

async function workspace(owner, member, status = 'active') {
  const project = await Project.create({
    owner: owner.id, title: 'Reading group', description: 'Confidential project notes', status,
  });
  await Membership.insertMany([
    { project: project._id, user: owner.id, role: 'owner' },
    { project: project._id, user: member.id, role: 'member' },
  ]);
  const approve = parent => ProjectDNA.create({
    project: project._id, title: project.title, version: parent ? 2 : 1, parentId: parent?._id,
    approvedAt: new Date(), approvedBy: owner.id, reason: 'Project review',
    content: {
      domain: 'Research', problem: 'Traceability', objectives: 'Review sources',
      approach: 'Citation review', deliverables: 'Bibliography', responsibilities: 'Reviewers',
      requirements: [{ id: parent ? 'R-2' : 'R-1', text: 'Cite work', acceptance: 'References resolve' }],
    },
  });
  const dna = await approve();
  const details = {
    dnaId: String(dna._id), requirementId: 'R-1', unplannedReason: '',
    role: 'Researcher', description: 'Reviewed citations', workDate: '2024-05-21',
  };
  const submission = (id, actor = member) => new Evidence({
    project: project._id, contributor: actor.id, evidenceIdStr: 'EV-' + id, title: 'Reference ' + id,
    status: 'Verified', description: 'Private notes', fileUrl: '/uploads/private.pdf',
  });
  const events = source => {
    const common = {
      project: project._id, evidence: source._id, subject: source.contributor, note: 'Confidential feedback',
    };
    return [
      { ...common, sequence: 1, action: 'issue', state: 'pending', actor: owner.id, details },
      { ...common, sequence: 2, action: 'confirm', state: 'confirmed', actor: source.contributor },
    ];
  };
  return { project, submission, events, details, advance: () => approve(dna) };
}

function item(source, context, confirmation, sequence) {
  const { role, description, workDate, requirementId } = context.details;
  return {
    projectId: String(context.project._id), projectTitle: context.project.title,
    evidenceId: String(source._id), evidenceIdStr: source.evidenceIdStr, title: source.title,
    role, description, workDate, requirementId, dnaVersion: 1, confirmation, sequence,
  };
}

async function expectSections(actor, contributions = [], requests = []) {
  const page = { items: contributions, next: null };
  const passport = await checked(get(actor));
  expect(passport.officialContributions).toEqual({ availability: 'available', ...page });
  expect(await checked(get(actor, '/contributions'))).toEqual(page);
  expect(await checked(get(actor, '/requests'))).toEqual({ items: requests, next: null });
}

describe('Private Passport recognition and confirmation inbox', () => {
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
  });
  afterAll(closeDB);

  it('projects only the latest decision and keeps the exact historical DNA reference', async () => {
    const owner = await register();
    const member = await register();
    const team = await workspace(owner, member);
    const source = await team.submission(1).save();
    const url = '/api/v1/projects/' + team.project._id + '/attributions/' + source._id;
    const act = (user, action, expectedSequence, details) => checked(
      request(app).post(url).set('Cookie', user.cookie)
        .send({ action, expectedSequence, note: 'Confidential discussion', details }), 201
    );
    // Legacy Verified status and a request for recognition confer no official recognition.
    await expectSections(member);
    await act(member, 'request', 0);
    await expectSections(member);
    await act(owner, 'issue', 1, team.details);
    await expectSections(member, [], [item(source, team, 'pending', 2)]);
    await expectSections(owner);
    await act(member, 'confirm', 2);
    await expectSections(member, [item(source, team, 'member', 3)]);
    await act(member, 'correct', 3);
    await expectSections(member);
    const details = { ...team.details, role: 'Editor', requirementId: null, unplannedReason: 'New material' };
    await act(owner, 'issue', 4, details);
    await expectSections(member, [], [item(source, { ...team, details }, 'pending', 5)]);
    await act(member, 'confirm', 5);
    await act(owner, 'issue', 6, team.details);
    await expectSections(member, [], [item(source, team, 'pending', 7)]);
    await act(member, 'confirm', 7);
    await team.advance();
    await expectSections(member, [item(source, team, 'member', 8)]);
    await expectSections(owner);
    expect((await Evidence.findById(source._id)).status).toBe('Verified');
  });

  it('excludes self-issued pending work and accepts a separate faculty attestation', async () => {
    const owner = await register();
    const reviewer = await register();
    const team = await workspace(owner, reviewer);
    await User.updateOne({ _id: reviewer.id }, { $set: { role: 'faculty' } });
    await Membership.updateOne({ project: team.project._id, user: reviewer.id }, { $set: { role: 'faculty_reviewer' } });
    const source = await team.submission(1, owner).save();
    const url = '/api/v1/projects/' + team.project._id + '/attributions/' + source._id;
    await checked(request(app).post(url).set('Cookie', owner.cookie).send({
      action: 'issue', expectedSequence: 0, note: 'Issuer is subject', details: team.details,
    }), 201);
    await expectSections(owner);
    await expectSections(reviewer);
    await checked(request(app).post(url).set('Cookie', reviewer.cookie).send({
      action: 'attest', expectedSequence: 1, conflictFree: true, note: 'Independent review',
    }), 201);
    await expectSections(owner, [item(source, team, 'independent', 2)]);
    await expectSections(reviewer);
  });

  it('omits invalid references and broken chains instead of crediting a nearby event', async () => {
    const owner = await register();
    const member = await register();
    const team = await workspace(owner, member);
    const other = await workspace(owner, member);
    // Build inconsistent synthetic histories to test the reader independently of command validation.
    const sources = Array.from({ length: 8 }, (_, i) => team.submission(i));
    sources[0].project = other.project._id;
    sources[1].contributor = owner.id;
    await Evidence.insertMany(sources);
    const pairs = sources.map(team.events);
    for (const event of pairs[1]) event.subject = member.id;
    pairs[2][0].details = other.details;
    pairs[3][1].actor = owner.id;
    pairs[4][1].sequence = 3;
    pairs[5].shift();
    pairs[6][0].details = { ...team.details, requirementId: 'R-99' };
    pairs[7][0].details = other.details;
    pairs[7].pop();
    await Attribution.insertMany(pairs.flat());
    await expectSections(member);
  });

  it('hides requests the subject can no longer answer', async () => {
    const owner = await register();
    const member = await register();
    const team = await workspace(owner, member);
    const actionable = await team.submission(1).save();
    const full = await team.submission(2).save();
    const [issue] = team.events(full);
    const history = Array.from({ length: 49 }, (_, i) => ({
      ...issue, sequence: i + 1, action: i % 2 ? 'decline' : 'request',
      state: i % 2 ? 'declined' : 'requested', actor: i % 2 ? owner.id : member.id, details: null,
    }));
    await Attribution.insertMany([...history, { ...issue, sequence: 50 }, team.events(actionable)[0]]);
    await expectSections(member, [], [item(full, team, 'pending', 50), item(actionable, team, 'pending', 1)]);
    const url = '/api/v1/projects/' + team.project._id + '/attributions/' + full._id;
    await checked(request(app).post(url).set('Cookie', member.cookie).send({
      action: 'confirm', expectedSequence: 50, note: 'I agree with this role.',
    }), 201);
    await expectSections(member, [item(full, team, 'member', 51)], [item(actionable, team, 'pending', 1)]);
    await checked(request(app).post(url).set('Cookie', member.cookie).send({
      action: 'correct', expectedSequence: 51, note: 'Please correct my work date.',
    }), 201);
    await Membership.updateOne({ project: team.project._id, user: owner.id }, { $set: { status: 'left' } });
    await expectSections(member);
  });

  it('paginates independent sections across projects and rechecks revocation after page one', async () => {
    const owner = await register();
    const member = await register();
    const completed = await workspace(owner, member, 'completed');
    const archived = await workspace(owner, member, 'archived');
    const sources = [], events = [];
    const expected = { contributions: [], requests: [] };
    for (let i = 0; i < 81; i++) {
      const team = i % 4 < 2 ? completed : archived;
      const source = team.submission(i);
      const pending = i % 2 === 1;
      const chain = team.events(source);
      sources.push(source);
      events.push(...(pending ? chain.slice(0, 1) : chain));
      const bucket = pending ? expected.requests : expected.contributions;
      bucket.unshift(item(source, team, pending ? 'pending' : 'member', pending ? 1 : 2));
    }
    await Evidence.insertMany(sources);
    await Attribution.init();
    await Attribution.insertMany(events.reverse());
    // Inspect the real MongoDB planner on interleaved synthetic histories.
    const pagePlan = await Attribution.find({ subject: member.id }).sort({ evidence: -1, sequence: -1 })
      .limit(21).explain('executionStats');
    expect(JSON.stringify(pagePlan.queryPlanner.winningPlan)).toContain('subject_1_evidence_-1_sequence_-1');
    expect(pagePlan.executionStats.nReturned).toBe(21);
    const chainPlan = await Attribution.find({ project: sources[0].project, evidence: sources[0]._id })
      .sort({ sequence: -1 }).limit(50).explain('executionStats');
    expect(JSON.stringify(chainPlan.queryPlanner.winningPlan)).toContain('project_1_evidence_1_sequence_-1');
    expect(chainPlan.executionStats.nReturned).toBe(2);
    const passport = await checked(get(member));
    for (const [path, rows] of Object.entries(expected)) {
      let suffix = '';
      for (let offset = 0; offset < rows.length; offset += 20) {
        const page = await checked(get(member, '/' + path + suffix));
        const items = rows.slice(offset, offset + 20);
        const next = offset + 20 < rows.length ? items.at(-1).evidenceId : null;
        expect(page).toEqual({ items, next });
        if (offset === 0 && path === 'contributions') {
          expect(passport.officialContributions).toEqual({ availability: 'available', ...page });
        }
        suffix = '?after=' + items.at(-1).evidenceId;
      }
      expect(await checked(get(member, '/' + path + suffix))).toEqual(empty);
      expect(await checked(get(owner, '/' + path + '?after=' + rows[19].evidenceId))).toEqual(empty);
    }
    await Membership.updateOne({ project: archived.project._id, user: member.id }, { $set: { status: 'left' } });
    for (const [path, rows] of Object.entries(expected)) {
      const items = rows.slice(20).filter(row => row.projectId === String(completed.project._id));
      expect(await checked(get(member, '/' + path + '?after=' + rows[19].evidenceId))).toEqual({ items, next: null });
    }
  });

  it('rejects anonymous access, body and query overrides and malformed cursors privately', async () => {
    const actor = await register();
    for (const path of ['/contributions', '/requests']) {
      await checked(request(app).get(me + path), 401);
      for (const query of [
        'userId=' + actor.id, 'after=', 'after=bad', 'after=' + 'A'.repeat(24),
        'after=' + actor.id + '&after=' + actor.id, 'after%5B%5D=' + actor.id,
      ]) {
        expect(await checked(get(actor, path + '?' + query), 400)).toEqual({ error: 'Invalid passport request' });
      }
      expect(await checked(get(actor, path).send({ userId: actor.id }), 400))
        .toEqual({ error: 'Invalid passport request' });
    }
  });
});
