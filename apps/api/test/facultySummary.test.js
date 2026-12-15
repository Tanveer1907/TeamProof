import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';
import { Activity } from '../src/models/Activity.js';
import { Evidence } from '../src/models/Evidence.js';
import { Membership } from '../src/models/Membership.js';
import { Milestone } from '../src/models/Milestone.js';
import { User } from '../src/models/User.js';

const api = '/api/v1';
const get = (user, url) => request(app).get(url).set('Cookie', user.cookie);
const post = (user, url, body) => request(app).post(url).set('Cookie', user.cookie).send(body);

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

function expectSummary(body, distribution, verified, pending, needsChanges) {
  expect(Object.keys(body).sort()).toEqual(['aiSummary', 'evidence', 'project', 'students', 'tasks', 'teamName']);
  expect(body.evidence).toHaveLength(verified + pending + needsChanges);
  expect(body.aiSummary).toEqual({
    title: 'Evidence summary',
    disclaimer: 'These are submission review statuses. They do not establish authorship, contribution credit or grades.',
    distribution,
    verificationProgress: { total: body.evidence.length, verified, pending, needsChanges },
    highlights: [
      'Verified submissions · ' + verified,
      'Awaiting review · ' + pending,
      'Changes requested · ' + needsChanges,
    ],
  });
  expect(JSON.stringify(body)).not.toMatch(/"email"|"passwordHash"|"externalUrl"|https?:\/\//);
}

describe('Factual faculty workspace', () => {
  let owner, student, faculty, outsider;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    owner = await register('Project leader');
    student = await register('Team member');
    faculty = await register('Assigned reviewer', true);
    outsider = await register('Other reviewer', true);
  });
  afterAll(closeDB);

  async function workspace(title = 'Evidence review') {
    const result = await checked(post(owner, api + '/projects', { title, description: 'Private scope' }), 201);
    const project = result.project._id;
    await Membership.insertMany([
      { project, user: student.id }, { project, user: faculty.id, role: 'faculty_reviewer' },
    ]);
    const base = api + '/projects/' + project;
    const url = base + '/faculty-workspace';
    const dashboard = user => checked(get(user, api + '/dashboard/overview?projectId=' + project));
    const change = (user, fields) => Membership.updateOne({ project, user: user.id }, { $set: fields });
    const task = async title => (await checked(post(owner, base + '/tasks', {
      title, assignee: student.id, dueDate: '2025-04-12T08:30:00.000Z',
    }), 201)).task;
    return { project, base, url, dashboard, change, task };
  }

  it('returns explicit zeroes and only the active team when a project has no submissions', async () => {
    const f = await workspace();
    await Membership.create({ project: f.project, user: outsider.id, status: 'left' });
    await checked(get(owner, f.url), 403);
    await checked(get(student, f.url), 403);
    await checked(get(outsider, f.url), 403);
    const empty = await checked(get(faculty, f.url));
    expectSummary(empty, {}, 0, 0, 0);
    expect(empty.teamName).toBe('Evidence review');
    expect(empty.project).toMatchObject({ _id: f.project, title: empty.teamName, owner: { _id: owner.id } });
    expect(empty.students.map(user => user._id).sort()).toEqual([owner.id, student.id].sort());
    expect(empty.tasks).toEqual([]);
  });

  it('counts actual statuses by category and scopes source rows and nested references to the selected project', async () => {
    const a = await workspace('Design records');
    const b = await workspace('Separate records');
    const otherTask = await b.task('Foreign task title');
    const foreign = await Evidence.create({
      project: b.project, contributor: student.id, evidenceIdStr: 'EV-01', title: 'Foreign submission',
      description: 'Separate project evidence', category: 'Documentation', status: 'Verified',
    });
    const rows = await Evidence.insertMany([
      ['Research and Planning', 'Submitted'], ['Research and Planning', 'Needs Changes'],
      ['UI/UX Design', 'Submitted'], ['Code Development', 'Verified'],
      ['Documentation', 'Needs Changes'], ['Documentation', 'Submitted'],
    ].map(([category, status], i) => ({
      category, status, project: a.project, contributor: student.id, evidenceIdStr: 'EV-0' + (i + 1),
      title: 'Review item ' + i, description: 'User-entered observations', submittedAt: new Date(Date.UTC(2025, 2, i + 1)),
      ...(i === 0 ? { task: otherTask._id, fileUrl: '/uploads/private.pdf', externalUrl: 'https://example.invalid/item' } : {}),
    })));
    const activity = await Activity.create({
      project: a.project, user: student.id, action: 'review', description: 'Legacy reference',
      relatedTask: otherTask._id, relatedEvidence: foreign.id,
    });
    const body = await checked(get(faculty, a.url));
    expectSummary(body, {
      'Research and Planning': 2, 'UI/UX Design': 1, 'Code Development': 1, Documentation: 2,
    }, 1, 3, 2);
    expect(body.tasks).toEqual([]);
    expect(body.evidence.map(row => [row._id, row.evidenceIdStr, row.status, row.submittedAt])).toEqual(
      rows.toReversed().map(row => [row.id, row.evidenceIdStr, row.status, row.submittedAt.toISOString()]),
    );
    expect(body.evidence.at(-1)).toMatchObject({ task: null, fileUrl: '/uploads/private.pdf' });
    expect(JSON.stringify(body)).not.toContain('Foreign');
    const dashboard = await a.dashboard(student);
    expect(dashboard.awaitingReviewCount).toBe(3);
    expect(dashboard.recentActivity.find(row => row._id === activity.id)).toMatchObject({
      relatedTask: null, relatedEvidence: null,
    });
    const other = await checked(get(faculty, b.url));
    expectSummary(other, { Documentation: 1 }, 1, 0, 0);
    expect(other.evidence[0]._id).toBe(foreign.id);
    expect(other.tasks.map(row => row._id)).toEqual([otherTask._id]);
    expect(await checked(get(faculty, a.url))).toEqual(body);
  });

  it('rechecks workspace authority and the displayed evidence version under the command guard', async () => {
    const f = await workspace();
    const { evidence } = await checked(post(student, f.base + '/evidence', {
      title: 'Study notes', description: 'Identified missing steps', category: 'Documentation',
    }), 201);
    const url = f.base + '/evidence/' + evidence._id;
    const payload = { decision: 'Needs Changes', comment: 'Add the missing steps.', workspaceUpdatedAt: evidence.updatedAt };
    await f.change(faculty, { role: 'member' });
    await checked(post(faculty, url + '/reviews', payload), 403);
    await f.change(faculty, { role: 'faculty_reviewer' });
    // Student owner and student member are blocked from faculty-workspace reviews
    await checked(post(owner, url + '/reviews', payload), 403);
    await checked(post(student, url + '/reviews', payload), 403);
    // Faculty user without faculty_reviewer membership is denied
    await checked(post(outsider, url + '/reviews', payload), 403);
    await checked(get(outsider, f.url), 403);
    // Genuine faculty reviewer succeeds and review history is preserved
    await checked(post(faculty, url + '/reviews', payload), 201);
    const latest = await checked(get(faculty, url));
    expect(latest.reviews).toHaveLength(1);
    expect(latest.reviews[0].reviewer.role).toBe('faculty');
    const staleVerdict = { ...payload, workspaceUpdatedAt: evidence.updatedAt };
    await checked(post(faculty, url + '/reviews', staleVerdict), 409);
    const nextVerdict = { decision: 'Verified', comment: 'Follow-up verified.', workspaceUpdatedAt: latest.evidence.updatedAt };
    await checked(post(faculty, url + '/reviews', nextVerdict), 201);
    expect((await checked(get(faculty, url))).reviews).toHaveLength(2);
  });

  it('reflects real review comments and task transitions without counting repeat decisions as submissions', async () => {
    const f = await workspace();
    const task = await f.task('Check labels');
    const { evidence } = await checked(post(student, f.base + '/evidence', {
      taskId: task._id, title: 'Accessibility notes', description: 'Checked the input labels', category: 'UI/UX Design',
    }), 201);
    const url = f.base + '/evidence/' + evidence._id;
    const review = (actor, decision, comment, status = 201) => checked(post(actor, url + '/reviews', { decision, comment }), status);
    const counts = { 'UI/UX Design': 1 };
    await review(student, 'Verified', 'My own submission', 403);
    await review(outsider, 'Verified', 'Outside decision', 403);
    expectSummary(await checked(get(faculty, f.url)), counts, 0, 1, 0);
    await review(faculty, 'Needs Changes', 'Include keyboard observations');
    const changes = await checked(get(faculty, f.url));
    expectSummary(changes, counts, 0, 0, 1);
    expect(changes.tasks[0].status).toBe('In Progress');
    await review(faculty, 'Verified', 'Keyboard notes reviewed');
    await checked(get(owner, f.url), 403);
    const final = await checked(get(faculty, f.url));
    expectSummary(final, counts, 1, 0, 0);
    expect(final.evidence[0]).toMatchObject({
      _id: evidence._id, status: 'Verified', contributor: { _id: student.id },
      task: { _id: task._id, taskIdStr: task.taskIdStr, status: 'Verified' },
    });
    expect(final.tasks[0]).toMatchObject({ _id: task._id, dueDate: task.dueDate, status: 'Verified' });
    const { reviews } = await checked(get(student, url));
    expect(reviews.map(row => row.comment).sort()).toEqual(['Include keyboard observations', 'Keyboard notes reviewed']);
  });

  it('rechecks faculty account, active assignment and effective leadership on an existing session', async () => {
    const f = await workspace();
    await checked(request(app).get(f.url), 401);
    for (const user of [student, outsider]) await checked(get(user, f.url), 403);
    await f.change(student, { role: 'faculty_reviewer' });
    await checked(get(student, f.url), 403);
    await f.change(student, { role: 'member' });
    await checked(get(faculty, f.url));
    for (const status of ['left', 'invited']) {
      await f.change(faculty, { status });
      await checked(get(faculty, f.url), 403);
    }
    await f.change(faculty, { status: 'active', role: 'member' });
    await checked(get(faculty, f.url), 403);
    const local = await register('Temporary reviewer', true);
    await Membership.create({ project: f.project, user: local.id, role: 'faculty_reviewer' });
    await checked(get(local, f.url));
    await User.updateOne({ _id: local.id }, { $set: { role: 'student' } });
    await checked(get(local, f.url), 403);
    const leadership = f.base + '/leadership';
    await checked(post(owner, leadership, { action: 'offer', recipientId: student.id, expectedRevision: 0 }), 201);
    await checked(post(student, leadership, { action: 'accept', expectedRevision: 1 }), 201);
    await checked(get(owner, f.url), 403);
    await checked(get(student, f.url), 403);
  });

  it('returns only recorded open milestone dates, including an undated row without inventing a deadline', async () => {
    const a = await workspace();
    const b = await workspace();
    const next = async () => (await a.dashboard(student)).nextMilestone;
    await Milestone.create({ project: b.project, title: 'Foreign review', dueDate: new Date('2024-01-01') });
    expect(await next()).toBeNull();
    await Milestone.create({ project: a.project, title: 'Completed review', status: 'completed', dueDate: new Date('2024-02-10') });
    expect(await next()).toBeNull();
    const undated = await Milestone.create({ project: a.project, title: 'Undated review' });
    const actual = await next();
    expect(actual._id).toBe(undated.id);
    expect(actual).not.toHaveProperty('dueDate');
    await Milestone.updateOne({ _id: undated.id }, { $set: { status: 'completed' } });
    const dueDate = '2025-06-03T13:45:00.000Z';
    await Milestone.create({ project: a.project, title: 'Later review', dueDate: new Date('2025-07-01') });
    const first = await Milestone.create({ project: a.project, title: 'Ongoing review', status: 'in_progress', dueDate });
    expect(await next()).toMatchObject({ _id: first.id, title: first.title, status: first.status, dueDate });
  });
});
