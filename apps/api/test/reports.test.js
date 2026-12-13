import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, it, expect } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';
import { Evidence } from '../src/models/Evidence.js';
import { Membership } from '../src/models/Membership.js';
import { Milestone } from '../src/models/Milestone.js';
import { Session } from '../src/models/Session.js';
import { Task } from '../src/models/Task.js';
import { User } from '../src/models/User.js';

const api = '/api/v1';
const route = '/reports';
const post = (who, path, data) => request(app).post(api + path).set('Cookie', who.cookie).send(data);
const create = async (who, path, data) => (await post(who, path, data).expect(201)).body;
const get = (who, path) => request(app).get(api + path).set('Cookie', who.cookie);
async function read(who, selection, status = 200) {
  const res = await post(who, route, selection).expect(status);
  expect(res.headers['cache-control']).toBe('private, no-store');
  if (status !== 200) expect(res.body).toEqual({ error: expect.any(String) });
  else {
    const { version, report } = res.body;
    expect(res.body).toEqual({ version: expect.stringMatching(/^[a-f0-9]{64}$/), report });
    expect(report.generatedAt).toBe(new Date(report.generatedAt).toISOString());
    expect(JSON.stringify(report)).not.toMatch(/private\.pdf|Secret evidence|example\.invalid|[a-f0-9]{24}/i);
  }
  return res.body;
}

let owner, student, faculty, other, outsider;
async function register(name, reviewer = false) {
  const res = await request(app).post(api + '/auth/register').send({
    name, email: randomUUID() + '@example.invalid', password: randomUUID(),
  }).expect(201);
  const id = res.body.user._id;
  if (reviewer) await User.updateOne({ _id: id }, { $set: { role: 'faculty' } });
  return { id, cookie: res.headers['set-cookie'][0].split(';')[0] };
}
beforeAll(async () => {
  const db = await connectDB(testUri);
  expect(db.connection.name).toBe('teamproof_v2_test');
  owner = await register('Report leader');
  student = await register('Report participant');
  faculty = await register('First evaluator', true);
  other = await register('Second evaluator', true);
  outsider = await register('Someone else');
});
afterAll(closeDB);

async function fixture(subject = student) {
  const { project } = await create(owner, '/projects', { title: 'Private notes', description: 'Synthetic records' });
  const projectId = project._id;
  const base = '/projects/' + projectId;
  await Membership.insertMany([
    { project: projectId, user: student.id },
    ...[faculty, other].map(who => ({ project: projectId, user: who.id, role: 'faculty_reviewer' })),
  ]);
  const source = await Evidence.create({
    project: projectId, contributor: subject.id, evidenceIdStr: 'EV-01', title: 'Secret evidence',
    description: 'Withheld narrative', fileUrl: '/uploads/private.pdf',
    externalUrl: 'https://example.invalid', status: 'Needs Changes',
  });
  const evidenceId = source.id;
  const chain = base + '/attributions/' + evidenceId;
  const act = (who, action, expectedSequence, properties = {}) => create(who, chain, {
    action, expectedSequence, note: 'Confidential history', ...properties,
  });
  async function confirm() {
    const { revision } = await create(owner, base + '/dna', {
      parentId: null, reason: 'Baseline', reviewed: true,
      content: {
        domain: 'Design', objectives: 'Keyboard controls', problem: 'Navigation',
        approach: 'Walkthrough', responsibilities: 'Testing', deliverables: 'Prototype',
        requirements: [{ id: 'R-1', text: 'Keyboard access', acceptance: 'Walkthrough' }],
      },
    });
    await act(owner, 'issue', 0, { details: {
      role: 'Designer', description: 'Withheld work', workDate: '2025-04-01',
      dnaId: revision.id, requirementId: 'R-1', unplannedReason: '',
    } });
    if (subject === owner) await act(faculty, 'attest', 1, { conflictFree: true });
    else await act(subject, 'confirm', 1);
  }
  const assess = (target, expectedRevision = 0, state = 'final') =>
    create(faculty, base + '/evaluations/' + target, {
      expectedRevision, state, reason: 'Confidential reasoning',
      criteria: [
        { category: 'Design quality', status: 'scored', score: 8, comment: 'Observed', weight: 3, evidenceId },
        { category: 'Testing', status: 'scored', score: 6, comment: 'Reviewed', evidenceId },
        { category: 'UI/UX', status: 'na', score: null, comment: 'Outside scope', evidenceId: null },
      ],
    });
  const memberStatus = (who, status) =>
    Membership.updateOne({ project: projectId, user: who.id }, { $set: { status } });
  return {
    act, confirm, assess, memberStatus, projectId, evidenceId,
    share: base + '/passport-shares/' + evidenceId,
    personal: { kind: 'contribution', projectId, evidenceId, sequence: 2 },
    grading: { kind: 'faculty', projectId, target: student.id, revision: 1 },
    progress: { kind: 'progress', projectId },
  };
}

it('redacts a personal selection and rejects foreign, stale and disputed versions', async () => {
  const f = await fixture();
  const foreign = await fixture();
  await read(student, f.personal, 403);
  await f.confirm();
  const { version, report } = await read(student, f.personal);
  expect(report).toEqual({
    generatedAt: expect.any(String), kind: 'contribution', reference: 'Source 1',
    confirmation: 'member', domain: 'Design', year: '2025', status: 'Needs Changes',
  });
  const print = { ...f.personal, version };
  expect((await read(student, print)).version).toBe(version);
  await read(student, { ...print, projectId: foreign.projectId }, 403);
  for (const actor of [owner, faculty, outsider]) await read(actor, print, 403);
  await read(student, { ...print, sequence: 1 }, 409);
  await Evidence.updateOne({ _id: f.evidenceId }, { $set: { status: 'Verified' } });
  await read(student, print, 409);
  expect((await read(student, f.personal)).report.status).toBe('Verified');
  await f.act(student, 'dispute', 2);
  await read(student, print, 409);
  await read(student, { ...f.personal, sequence: 3 }, 409);
});

it('reports independent confirmation of owner work and invalidates an old preview after rejoining', async () => {
  const f = await fixture(owner);
  await f.confirm();
  const result = await read(owner, f.personal);
  expect(result.report.confirmation).toBe('independent');
  const print = { ...f.personal, version: result.version };
  await f.memberStatus(owner, 'left');
  await read(owner, print, 403);
  await f.memberStatus(owner, 'active');
  await read(owner, print, 409);
  await read(owner, f.personal);
});

it('never exports a shared entry to its recipient, before or after withdrawal', async () => {
  const f = await fixture();
  await f.confirm();
  const change = async (who, action, fields = {}) => {
    const { version } = (await get(who, f.share).expect(200)).body;
    await post(who, f.share, { action, version, ...fields }).expect(200);
  };
  await change(student, 'request', { recipient: faculty.id });
  await change(owner, 'approve');
  await get(faculty, f.share).expect(200);
  await read(faculty, f.personal, 403);
  await change(owner, 'withdraw');
  await get(faculty, f.share).expect(403);
  await read(faculty, f.personal, 403);
  await read(student, f.personal);
});

it('confines the human assessment to the current evaluator and the exact latest final subject', async () => {
  const f = await fixture();
  await f.assess(student.id);
  await f.assess('team');
  const { version, report } = await read(faculty, f.grading);
  const source = { reference: 'Source 1', status: 'Needs Changes' };
  expect(report).toEqual({
    kind: 'faculty', projectTitle: 'Private notes', subject: 'Report participant', scope: 'individual',
    generatedAt: expect.any(String), recordedAt: expect.any(String), revision: 1, reason: 'Confidential reasoning',
    criteria: [
      { category: 'Design quality', status: 'scored', score: 8, comment: 'Observed', weight: 3, source },
      { category: 'Testing', status: 'scored', score: 6, comment: 'Reviewed', weight: 1, source },
      { category: 'UI/UX', status: 'na', score: null, comment: 'Outside scope', weight: 1, source: null },
    ], total: { numerator: 30, denominator: 4, value: 7.5 },
  });
  const print = { ...f.grading, version };
  await read(faculty, print);
  for (const who of [owner, student, other, outsider]) await read(who, print, 403);
  await read(faculty, { ...print, target: 'team' }, 409);
  const team = await read(faculty, { ...f.grading, target: 'team' });
  expect(team.report).toMatchObject({ scope: 'team', subject: 'Project' });
  await f.assess(student.id, 1, 'draft');
  await read(faculty, print, 409);
  await read(faculty, { ...f.grading, revision: 2 }, 409);
  await f.memberStatus(faculty, 'left');
  await read(faculty, { ...f.grading, target: 'team', version: team.version }, 403);
});

it('blocks print when the target loses access or a cited source changes', async () => {
  const f = await fixture();
  await f.assess(student.id);
  const { version } = await read(faculty, f.grading);
  const print = { ...f.grading, version };
  await f.memberStatus(student, 'left');
  await read(faculty, print, 403);
  await f.memberStatus(student, 'active');
  await read(faculty, print, 409);
  await Evidence.updateOne({ _id: f.evidenceId }, { $set: { contributor: owner.id } });
  await read(faculty, f.grading, 409);
});

it('aggregates current project progress without exposing private evaluations, names or narrative', async () => {
  const f = await fixture();
  await f.assess(student.id);
  const { version, report } = await read(student, f.progress);
  expect(report).toEqual({
    kind: 'progress', projectTitle: 'Private notes', status: 'active', generatedAt: expect.any(String),
    tasks: { 'To Do': 0, 'In Progress': 0, 'In Review': 0, Verified: 0 },
    milestones: { upcoming: 0, in_progress: 0, completed: 0 },
    evidence: { Submitted: 0, Verified: 0, 'Needs Changes': 1 },
  });
  await fixture();
  expect((await read(student, f.progress)).version).toBe(version);
  await Task.create({ project: f.projectId, createdBy: owner.id, title: 'Private', taskIdStr: 'CC-1', status: 'In Review' });
  await Milestone.create({ project: f.projectId, title: 'Private', status: 'completed' });
  await read(student, { ...f.progress, version }, 409);
  expect((await read(student, f.progress)).report).toMatchObject({
    tasks: { 'In Review': 1 }, milestones: { completed: 1 },
  });
  await read(outsider, f.progress, 403);
  await read(faculty, { ...f.progress, version }, 409);
});

it('rejects unknown, ambiguous or malformed selectors and ignores no duplicate JSON fields', async () => {
  const f = await fixture();
  for (const selection of [
    {}, { ...f.progress, kind: 'public' }, { ...f.progress, target: 'team' },
    { ...f.progress, projectId: { $ne: null } }, { ...f.grading, revision: 0 },
    { ...f.personal, sequence: '2' }, { ...f.personal, version: 'bad' }, { ...f.personal, print: true },
  ]) await read(student, selection, 400);
  await post(student, route + '?version=old', f.progress).expect(400);
  await request(app).post(api + route).set('Cookie', student.cookie).type('form').send(f.progress).expect(400);
  await request(app).post(api + route).set('Cookie', student.cookie).type('json')
    .send('{"kind":"progress","projectId":"' + f.projectId + '","kind":"progress"}').expect(400);
  await request(app).post(api + route).send(f.progress).expect(401);
});

it('expires printed report permissions with the session', async () => {
  const f = await fixture();
  const temporary = await register('Temporary reader');
  await Membership.create({ project: f.projectId, user: temporary.id });
  const { version } = await read(temporary, f.progress);
  await Session.updateOne({ user: temporary.id }, { $set: { expiresAt: new Date(0) } });
  await read(temporary, { ...f.progress, version }, 401);
});
