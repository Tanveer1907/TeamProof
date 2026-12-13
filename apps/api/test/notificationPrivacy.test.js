import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';
import { Project } from '../src/models/Project.js';
import { Membership } from '../src/models/Membership.js';
import { Task } from '../src/models/Task.js';
import { Evidence } from '../src/models/Evidence.js';
import { Notification } from '../src/models/Notification.js';

const path = '/api/v1/notifications';
const list = user => request(app).get(path).set('Cookie', user.cookie);
const read = (user, id) => request(app).patch(path + '/' + id + '/read').set('Cookie', user.cookie);
const readAll = (user, method) => request(app)[method](path + '/read-all').set('Cookie', user.cookie);
const snapshot = rows => Notification.find({ _id: { $in: rows.map(row => row._id) } }).sort({ _id: 1 }).lean();

async function checked(req, status = 200) {
  const res = await req.expect(status);
  expect(res.headers['cache-control']).toBe('private, no-store');
  if (status >= 400) expect(res.body).toEqual({ error: expect.any(String) });
  return res.body;
}

async function register(name) {
  const res = await request(app).post('/api/v1/auth/register')
    .send({ name, email: randomUUID() + '@example.invalid', password: randomUUID() }).expect(201);
  return { id: res.body.user._id, cookie: res.headers['set-cookie'][0].split(';')[0] };
}

describe('Project notification privacy', () => {
  let owner;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    owner = await register('Project leader');
  });
  afterAll(closeDB);

  async function scenario() {
    const user = await register('Notification recipient');
    const project = async status => {
      const created = await Project.create({ owner: owner.id, title: 'Private work', description: 'Synthetic project' });
      await Membership.create({ project: created.id, user: owner.id, role: 'owner' });
      if (status) await Membership.create({ project: created.id, user: user.id, status });
      return created.id;
    };
    const active = await project('active');
    const left = await project('left');
    const invited = await project('invited');
    const outside = await project();
    // Model a removed project with a dangling active membership without deleting a project.
    const missing = new Types.ObjectId();
    await Membership.create({ project: missing, user: user.id });
    const leave = () => Membership.updateOne({ project: active, user: user.id }, { $set: { status: 'left' } });
    const notices = rows => Notification.insertMany(rows.map(row => ({
      recipient: user.id, title: 'Update ' + randomUUID(), description: 'Private details', type: 'project_update', ...row,
    })));
    const task = (project, extra) => Task.create({
      project, title: 'Team task', taskIdStr: randomUUID(), assignee: user.id, createdBy: owner.id, ...extra,
    });
    const hidden = async () => {
      const wrongTask = await task(outside);
      const wrongEvidence = await Evidence.create({
        project: outside, contributor: owner.id, evidenceIdStr: 'EV-01', title: 'Outside evidence',
        description: 'Unrelated project details',
      });
      return notices([
        { relatedProject: left }, { relatedProject: invited }, { relatedProject: outside }, { relatedProject: missing },
        { relatedTask: wrongTask.id, type: 'task_assigned' },
        { relatedProject: null, relatedEvidence: wrongEvidence.id, type: 'review_request' },
        { relatedProject: active, relatedTask: wrongTask.id, type: 'task_assigned' },
        { relatedProject: active, relatedEvidence: wrongEvidence.id, type: 'review_request' },
        { relatedProject: active, relatedTask: new Types.ObjectId(), type: 'task_assigned' },
        { relatedProject: active, relatedEvidence: new Types.ObjectId(), type: 'review_request' },
        { recipient: owner.id, relatedProject: active }, { recipient: owner.id },
      ]);
    };
    return { user, active, left, invited, outside, missing, leave, notices, task, hidden };
  }

  it('withdraws task and evidence notices from the same session after departure without erasing them', async () => {
    const f = await scenario();
    const task = await f.task(f.active);
    const evidence = await Evidence.create({
      project: f.active, contributor: owner.id, evidenceIdStr: 'EV-01', title: 'Private evidence',
      description: 'Synthetic observation',
    });
    const [personal, assigned, review] = await f.notices([
      {}, { relatedProject: f.active, relatedTask: task.id, type: 'task_assigned' },
      { relatedProject: f.active, relatedEvidence: evidence.id, type: 'review_request' },
    ]);
    const hidden = await f.hidden();
    const retained = [assigned, review, ...hidden];
    const original = await snapshot(retained);
    const initial = await checked(list(f.user));
    expect(initial.unreadCount).toBe(3);
    expect(initial.notifications.map(n => n._id).sort()).toEqual([personal.id, assigned.id, review.id].sort());
    await checked(read(owner, assigned.id), 404);
    for (const row of hidden) await checked(read(f.user, row.id), 404);
    await f.leave();
    const remaining = await checked(list(f.user));
    expect(remaining).toEqual({ notifications: [initial.notifications.find(n => n._id === personal.id)], unreadCount: 1 });
    const absent = await checked(read(f.user, new Types.ObjectId()), 404);
    for (const id of ['invalid', '123456789012', ...retained.map(row => row.id)]) {
      expect(await checked(read(f.user, id), 404)).toEqual(absent);
    }
    await checked(readAll(f.user, 'patch'));
    expect(await snapshot(retained)).toEqual(original);
    expect((await checked(list(f.user))).unreadCount).toBe(0);
  });

  it.each(['patch', 'post'])('scopes repeated reads and %s read-all across the entire visible inbox', async method => {
    const f = await scenario();
    const task = await f.task(f.active);
    const evidence = await Evidence.create({
      project: f.active, contributor: owner.id, evidenceIdStr: 'EV-01', title: 'Current evidence',
      description: 'In scope for review',
    });
    const now = Date.now();
    // Leave 101 unread after two single acknowledgements to exercise both bulk batches.
    const visible = await f.notices(Array.from({ length: 104 }, (_, index) => ({
      relatedProject: index === 0 ? undefined : f.active, createdAt: new Date(now - 1000 * (index + 1)),
      ...(index === 1 ? { relatedTask: task.id, type: 'task_assigned' } : {}),
      ...(index === 3 ? { relatedEvidence: evidence.id, type: 'review_request' } : {}),
      read: index === 2,
    })));
    // Newer private rows must be excluded before applying the 50-item limit.
    const hidden = await f.hidden();
    const before = await snapshot(hidden);
    const first = await checked(list(f.user));
    expect(first.notifications.map(n => n._id)).toEqual(visible.slice(0, 50).map(row => row.id));
    expect(first.unreadCount).toBe(103);
    for (const row of [visible[0], visible[1]]) {
      for (let i = 0; i < 2; i++) {
        const { notification } = await checked(read(f.user, row.id));
        expect(notification).toMatchObject({ _id: row.id, recipient: f.user.id, read: true });
      }
    }
    expect((await checked(list(f.user))).unreadCount).toBe(101);
    for (let i = 0; i < 2; i++) {
      await checked(readAll(f.user, method));
      const result = await checked(list(f.user));
      expect(result.unreadCount).toBe(0);
      expect(result.notifications.every(row => row.read)).toBe(true);
    }
    expect((await snapshot(visible)).map(row => row.read)).toEqual(Array(104).fill(true));
    expect(await snapshot(hidden)).toEqual(before);
  });

  it('only generates deadline alerts for assigned open tasks with a live project and active membership', async () => {
    const f = await scenario();
    const overdue = { dueDate: new Date(Date.now() - 86400000) };
    const late = await f.task(f.active, overdue);
    const soon = await f.task(f.active, { dueDate: new Date(Date.now() + 86400000) });
    await f.task(f.active, { ...overdue, status: 'Verified' });
    await f.task(f.active, { ...overdue, assignee: owner.id });
    for (const project of [f.left, f.invited, f.outside, f.missing]) await f.task(project, overdue);
    const first = await checked(list(f.user));
    expect(first.unreadCount).toBe(2);
    expect(first.notifications.map(n => [n.type, n.relatedTask, n.relatedProject]).sort()).toEqual([
      ['task_due_soon', soon.id, f.active], ['task_overdue', late.id, f.active],
    ]);
    const alerts = () => Notification.find({ recipient: f.user.id }).sort({ _id: 1 }).lean();
    const persisted = await alerts();
    expect(persisted).toHaveLength(2);
    expect((await checked(list(f.user))).unreadCount).toBe(2);
    await f.leave();
    await f.task(f.active, overdue);
    expect(await checked(list(f.user))).toEqual({ notifications: [], unreadCount: 0 });
    expect(await alerts()).toEqual(persisted);
  });

  it('denies anonymous and external-origin reads and acknowledgements without changing the inbox', async () => {
    const f = await scenario();
    const rows = await f.notices([{ relatedProject: f.active }]);
    const before = await snapshot(rows);
    for (const [method, suffix] of [['get', ''], ['patch', '/' + rows[0].id + '/read'],
      ['patch', '/read-all'], ['post', '/read-all']]) {
      await checked(request(app)[method](path + suffix), 401);
      await request(app)[method](path + suffix).set('Cookie', f.user.cookie)
        .set('Origin', 'https://outside.example.invalid').expect(403);
    }
    expect(await snapshot(rows)).toEqual(before);
  });
});
