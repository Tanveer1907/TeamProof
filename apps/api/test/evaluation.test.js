import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';
import { Evaluation } from '../src/models/Evaluation.js';
import { Evidence } from '../src/models/Evidence.js';
import { Membership } from '../src/models/Membership.js';
import { User } from '../src/models/User.js';

const api = '/api/v1';
const get = (actor, url) => request(app).get(url).set('Cookie', actor.cookie);
const post = (actor, url, data) => request(app).post(url).set('Cookie', actor.cookie).send(data);
const empty = { latest: 0, review: null };
const pending = { category: 'Documentation', status: 'unassessed', score: null, comment: '', evidenceId: null };
const na = { ...pending, category: 'UI/UX', status: 'na', comment: 'No interface deliverable', weight: 100 };
const scored = (category, score, evidenceId, extra) => ({
  category, status: 'scored', score, evidenceId, comment: 'Human observation', ...extra,
});
const command = (expectedRevision, criteria, state = 'draft', reason = 'Private evaluator notes') =>
  ({ expectedRevision, criteria, state, reason });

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

describe('Private human evaluation revisions', () => {
  let owner, student, peer, evaluator, second, outsider;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    owner = await register('Project leader');
    student = await register('Individual participant');
    peer = await register('Another participant');
    evaluator = await register('Faculty evaluator', true);
    second = await register('Second evaluator', true);
    outsider = await register('Unassigned faculty', true);
  });
  afterAll(closeDB);

  async function workspace() {
    const { project } = await checked(post(owner, api + '/projects', {
      title: 'Private reviews', description: 'Synthetic assessment workspace',
    }), 201);
    const base = api + '/projects/' + project._id;
    await Membership.insertMany([
      { project: project._id, user: student.id }, { project: project._id, user: peer.id },
      ...[evaluator, second].map(actor => ({ project: project._id, user: actor.id, role: 'faculty_reviewer' })),
    ]);
    const submit = async actor => (await checked(post(actor, base + '/evidence', {
      title: 'Reference notes', category: 'Documentation', description: 'Synthetic project evidence',
    }), 201)).evidence._id;
    const change = (actor, fields) => Membership.updateOne({ project: project._id, user: actor.id }, { $set: fields });
    const url = target => base + '/evaluations/' + target;
    return {
      base, project: project._id, url, change, submit, team: url('team'), individual: url(student.id),
      own: await submit(student), other: await submit(peer),
    };
  }

  it('computes separate weighted team and individual totals while keeping pending and NA distinct', async () => {
    const f = await workspace();
    const test = scored('Testing', 8, f.own, { comment: '  Reviewed tests  ' });
    const draft = await checked(post(evaluator, f.team, command(0, [test, pending, na], 'draft', '  First pass  ')), 201);
    expect(draft).toEqual({
      latest: 1, review: {
        revision: 1, state: 'draft', recordedAt: new Date(draft.review.recordedAt).toISOString(), reason: 'First pass',
        criteria: [{ ...test, weight: 1, comment: 'Reviewed tests' }, { ...pending, weight: 1 }, na],
        total: { numerator: 8, denominator: 2, value: null },
      },
    });
    await checked(post(evaluator, f.team, command(1, [test, pending], 'final')), 400);
    await checked(post(evaluator, f.team, command(1, [na], 'final')), 400);
    const excluded = await checked(post(evaluator, f.team, command(1, [na])), 201);
    expect(excluded.review.total).toEqual({ numerator: 0, denominator: 0, value: null });
    const docs = scored('Documentation', 6, f.other);
    const team = await checked(post(evaluator, f.team, command(2, [test, docs, na], 'final')), 201);
    expect(team.review.total).toEqual({ numerator: 14, denominator: 2, value: 7 });
    const person = await checked(post(evaluator, f.individual, command(0, [
      scored('Research methodology', 7, f.own, { weight: 2 }), test,
    ], 'final')), 201);
    expect(person.review.total).toEqual({ numerator: 22, denominator: 3, value: 7.33 });
    expect(await checked(get(evaluator, f.team))).toEqual(team);
    expect(await checked(get(evaluator, f.individual))).toEqual(person);
    expect(await checked(get(evaluator, f.url(peer.id)))).toEqual(empty);
  });

  it('seals previous finals and requires a new draft, fresh revision and explicit reason for changes', async () => {
    const f = await workspace();
    const rows = [scored('Testing', 8, f.own), scored('Documentation', 6, f.other)];
    const final = await checked(post(evaluator, f.team, command(0, rows, 'final', 'Initial review')), 201);
    const revised = [{ ...rows[0], weight: 3 }, rows[1]];
    await checked(post(evaluator, f.team, command(1, revised, 'final')), 409);
    await checked(post(evaluator, f.team, command(0, revised)), 409);
    await checked(post(evaluator, f.team, command(1, revised, 'draft', '   ')), 400);
    expect(await checked(get(evaluator, f.team))).toEqual(final);
    const draft = await checked(post(evaluator, f.team, command(1, revised, 'draft', 'Review weights')), 201);
    const latest = await checked(post(evaluator, f.team, command(2, revised, 'final', 'Approved weights')), 201);
    expect(latest).toMatchObject({
      latest: 3, review: { revision: 3, state: 'final', total: { numerator: 30, denominator: 4, value: 7.5 } },
    });
    await expect(Evaluation.updateOne(
      { project: f.project, evaluator: evaluator.id, target: 'team', revision: 1 },
      { $set: { reason: 'Rewrite the original' } },
    ).exec()).rejects.toThrow(/append-only/);
    for (const item of [final, draft, latest]) {
      expect(await checked(get(evaluator, f.team + '/history/' + item.latest))).toEqual({ ...item, latest: 3 });
    }
    await checked(get(evaluator, f.team + '/history/4'), 404);
    expect(await checked(get(evaluator, f.team))).toEqual(latest);
  });

  it('keeps evaluators independent and excludes their private entries from other project and Passport views', async () => {
    const a = await workspace();
    const b = await workspace();
    const snapshot = async () => Promise.all([
      checked(get(student, api + '/passport/me')), checked(get(student, api + '/passport/me/retained')),
      checked(get(evaluator, api + '/passport/me')), checked(get(evaluator, a.base + '/faculty-workspace')),
      checked(get(student, a.base + '/evidence/' + a.own)),
    ]);
    const before = await snapshot();
    const first = await checked(post(evaluator, a.individual, command(0, [
      scored('Presentation', 1, a.own),
    ], 'final', 'First confidential decision')), 201);
    expect(first.review.total).toEqual({ numerator: 1, denominator: 1, value: 1 });
    expect(await checked(get(second, a.individual))).toEqual(empty);
    await checked(get(second, a.individual + '/history/1'), 404);
    const other = await checked(post(second, a.individual, command(0, [
      scored('Presentation', 10, a.own),
    ], 'final', 'Other confidential decision')), 201);
    expect(other.review.total).toEqual({ numerator: 10, denominator: 1, value: 10 });
    expect(await checked(get(evaluator, a.individual + '/history/1'))).toEqual(first);
    expect(await checked(get(second, a.individual + '/history/1'))).toEqual(other);
    expect(await checked(get(evaluator, b.individual))).toEqual(empty);
    expect(await checked(get(evaluator, a.team))).toEqual(empty);
    expect(await snapshot()).toEqual(before);
  });

  it('gates active accounts, assignments and targets on current and historical reads and writes', async () => {
    const f = await workspace();
    const draft = command(0, [pending]);
    await checked(request(app).get(f.team), 401);
    await checked(request(app).post(f.team).send(draft), 401);
    const deny = async (actor, url, status) => {
      await checked(get(actor, url), status);
      await checked(get(actor, url + '/history/1'), status);
      await checked(post(actor, url, draft), status);
    };
    for (const actor of [owner, student, outsider]) await deny(actor, f.team, 403);
    expect(await checked(get(evaluator, f.url(owner.id)))).toEqual(empty);
    await checked(post(evaluator, f.url(owner.id), draft), 201);
    await deny(evaluator, f.url(evaluator.id), 403);
    await deny(evaluator, f.url(second.id), 403);
    await deny(evaluator, f.url('0'.repeat(24)), 404);
    const foreign = await register('Foreign student');
    const other = await workspace();
    await Membership.create({ project: other.project, user: foreign.id });
    await deny(evaluator, f.url(foreign.id), 404);
    await f.change(peer, { role: 'faculty_reviewer' });
    await deny(peer, f.team, 403);
    await f.change(second, { role: 'member' });
    await deny(second, f.team, 403);
    await deny(evaluator, f.url(second.id), 403);
    const saved = await checked(post(evaluator, f.individual, draft), 201);
    for (const status of ['invited', 'left']) {
      await f.change(student, { status });
      await deny(evaluator, f.individual, 404);
    }
    await f.change(student, { status: 'active' });
    expect(await checked(get(evaluator, f.individual))).toEqual(saved);
    await f.change(evaluator, { status: 'left' });
    await deny(evaluator, f.individual, 403);
    const temporary = await register('Temporary reviewer', true);
    await Membership.create({ project: f.project, user: temporary.id, role: 'faculty_reviewer' });
    await checked(post(temporary, f.team, draft), 201);
    await User.updateOne({ _id: temporary.id }, { $set: { role: 'student' } });
    await deny(temporary, f.team, 403);
  });

  it('rejects absent, foreign and wrong-contributor support without consuming a revision', async () => {
    const a = await workspace();
    const b = await workspace();
    const evaluatorEvidence = await a.submit(evaluator);
    for (const evidenceId of [b.own, '0'.repeat(24), evaluatorEvidence]) {
      await checked(post(evaluator, a.team, command(0, [scored('Testing', 8, evidenceId)])), 409);
    }
    for (const row of [scored('Testing', 8, a.other), { ...na, evidenceId: a.other }, { ...pending, evidenceId: a.other }]) {
      await checked(post(evaluator, a.individual, command(0, [row])), 409);
    }
    expect(await checked(get(evaluator, a.individual))).toEqual(empty);
    expect(await checked(get(evaluator, a.team))).toEqual(empty);
    await checked(post(evaluator, a.individual, command(0, [scored('Testing', 8, a.own)])), 201);
    // Simulate a changed reference without editing any evaluation revision.
    await Evidence.updateOne({ project: a.project, _id: a.own }, { $set: { contributor: peer.id } });
    await checked(get(evaluator, a.individual), 409);
    await checked(get(evaluator, a.individual + '/history/1'), 409);
  });

  it('commits exactly one competing draft at the same ordinal', async () => {
    const f = await workspace();
    const inputs = ['Reviewer edit A', 'Reviewer edit B'].map(reason => command(0, [pending], 'draft', reason));
    const results = await Promise.all(inputs.map(data => post(evaluator, f.team, data)));
    expect(results.map(res => res.status).sort()).toEqual([201, 409]);
    for (const res of results) expect(res.headers['cache-control']).toBe('private, no-store');
    const winner = results.findIndex(res => res.status === 201);
    expect(results[winner].body).toMatchObject({ latest: 1, review: { revision: 1, reason: inputs[winner].reason } });
    expect(await checked(get(evaluator, f.team))).toEqual(results[winner].body);
    await checked(get(evaluator, f.team + '/history/2'), 404);
  });

  it('rejects invalid request shapes, model or total overrides, duplicate categories and out-of-range marks', async () => {
    const f = await workspace();
    const base = command(0, [pending]);
    for (const url of [f.team, f.team + '/history/1']) {
      await checked(get(evaluator, url + '?evaluator=' + second.id), 400);
      await checked(get(evaluator, url).send({ target: peer.id }), 400);
    }
    for (const revision of ['-1', '0', '01', '2.5', '9007199254740992']) {
      await checked(get(evaluator, f.team + '/history/' + revision), 400);
    }
    await checked(get(evaluator, f.url('invalid')), 400);
    await checked(post(evaluator, f.team + '?target=team', base), 400);
    await checked(request(app).post(f.team).set('Cookie', evaluator.cookie).type('form').send({ reason: 'Form' }), 400);
    for (const patch of [
      { expectedRevision: -1 }, { expectedRevision: '0' }, { expectedRevision: 1.2 }, { expectedRevision: undefined },
      { state: 'published' }, { reason: undefined }, { reason: 'x'.repeat(401) }, { criteria: [] },
      { criteria: [pending, { ...pending, weight: 2 }] }, { evaluator: second.id }, { aiScore: 9 }, { total: 9 },
    ]) await checked(post(evaluator, f.team, { ...base, ...patch }), 400);
    const score = scored('Testing', 5, f.own);
    for (const patch of [
      { weight: 0 }, { weight: 101 }, { weight: 1.5 }, { weight: '1' },
      { score: 0 }, { score: 11 }, { score: 2.5 }, { score: '6' }, { score: null },
      { category: 'Ranking' }, { status: 'reviewed' }, { comment: '  ' }, { comment: 'x'.repeat(501) },
      { evidenceId: null }, { evidenceId: 'invalid' }, { total: 10 },
    ]) await checked(post(evaluator, f.team, command(0, [{ ...score, ...patch }])), 400);
    for (const row of [
      { ...na, comment: ' ' }, { ...na, score: 2 }, { ...pending, score: 5 },
      { ...pending, comment: undefined }, { ...pending, score: undefined }, { ...pending, evidenceId: undefined },
    ]) {
      await checked(post(evaluator, f.team, command(0, [row])), 400);
    }
    expect(await checked(get(evaluator, f.team))).toEqual(empty);
    const categories = ['Code quality', 'Implementation', 'Architecture', 'Documentation', 'Testing', 'Reliability',
      'UI/UX', 'Design quality', 'Research methodology', 'Individual contribution', 'Collaboration', 'Presentation'];
    const rows = categories.map(category => scored(category, 10, f.own, { weight: 100, comment: 'x'.repeat(500) }));
    await checked(post(evaluator, f.team, command(0, [...rows, pending])), 400);
    const full = await checked(post(evaluator, f.team, command(0, rows, 'final', 'x'.repeat(400))), 201);
    expect(full.review.total).toEqual({ numerator: 12000, denominator: 1200, value: 10 });
  });
});
