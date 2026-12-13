import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { approvedUri, cookieName, testUri } from '../src/config/local.js';
import { connectDB, closeDB } from '../src/config/db.js';
import { Task } from '../src/models/Task.js';
import { Evidence } from '../src/models/Evidence.js';
import { Notification } from '../src/models/Notification.js';

const sample = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

describe('Local isolation', () => {
  for (const [label, uri] of Object.entries({
    protectedPort: testUri.replace('27292', '27182'),
    development: testUri.replace('_test', '_dev'),
    otherDatabase: testUri + '_copy',
    remote: testUri.replace('127.0.0.1', 'example.invalid'),
    options: testUri + '?directConnection=false',
  })) {
    it('rejects ' + label + ' before any connection', () => {
      expect(() => approvedUri(uri)).toThrow('Unsafe V2');
    });
  }
  it('blocks an ambient fallback even for an approved URI', () => {
    process.env.MONGODB_LOCAL_URI = testUri;
    try {
      expect(() => approvedUri(testUri)).toThrow('Unsafe V2');
    } finally {
      delete process.env.MONGODB_LOCAL_URI;
    }
  });
  it('refuses the original browser origin', async () => {
    await request(app).get('/api/health').set('Origin', 'http://localhost:5173').expect(403);
  });
  it('disables the installation callback', async () => {
    await request(app).get('/api/v1/github/callback').expect(503);
  });
});

describe('Two unrelated projects', () => {
  const api = '/api/v1';
  const password = randomUUID();
  const email = randomUUID() + '@example.invalid';
  const project = { title: 'Test team', description: 'Isolated project' };
  const payload = { title: 'Evidence', category: 'Documentation', description: 'Synthetic attachment' };
  let a, b, alice, bob, aliceUser, person, task, item;
  const as = (cookie, method, url) => request(app)[method](url).set('Cookie', cookie);
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    const register = (name, email) => request(app).post(api + '/auth/register')
      .send({ name, email, password }).expect(201);
    const first = await register('Alice', email);
    const second = await register('Bobby', randomUUID() + '@example.invalid');
    alice = first.headers['set-cookie'][0].split(';')[0];
    bob = second.headers['set-cookie'][0].split(';')[0];
    aliceUser = first.body.user;
    person = second.body.user;
    const create = async cookie => api + '/projects/' +
      (await as(cookie, 'post', api + '/projects').send(project).expect(201)).body.project._id;
    a = await create(alice);
    b = await create(bob);
    task = (await as(bob, 'post', b + '/tasks').send({ title: 'Report' }).expect(201)).body.task;
    item = (await as(bob, 'post', b + '/evidence').field(payload)
      .attach('file', sample, 'sample.png').expect(201)).body.evidence;
  });
  afterAll(closeDB);

  it('rejects legacy and development cookie names, accepts login and revokes logout', async () => {
    for (const other of ['teamproof_session', 'teamproof_v2_session']) {
      await as(alice.replace(cookieName, other), 'get', api + '/auth/me').expect(401);
    }
    const result = await request(app).post(api + '/auth/login').send({ email, password }).expect(200);
    const session = result.headers['set-cookie'][0];
    expect(session.includes('HttpOnly')).toBe(true);
    await as(session, 'get', api + '/auth/me').expect(200);
    await as(session, 'post', api + '/auth/logout').expect(200);
    await as(session, 'get', api + '/auth/me').expect(401);
  });
  it('limits files to active members', async () => {
    await request(app).get(item.fileUrl).expect(401);
    await as(alice, 'get', item.fileUrl).expect(404);
    const file = await as(bob, 'get', item.fileUrl).expect(200);
    expect(file.body.equals(sample)).toBe(true);
    expect(file.headers['content-disposition']).toMatch(/^attachment/);
    expect(file.headers['cache-control']).toContain('no-store');
  });
  it('rejects disguised, damaged, active and unsupported attachments without saving evidence', async () => {
    for (const [name, data] of [
      ['wrong.pdf', sample], ['broken.png', sample.subarray(0, 42)], ['bad.zip', sample],
      ['bad.jpg', Buffer.from('fixture')], ['unsafe.pdf', Buffer.from('%PDF-1.5\n/Type /Page /JavaScript\nstartxref\n12\n%%EOF')],
      ['long.png', Buffer.alloc(10 * 1024 * 1024 + 1)],
    ]) {
      await as(bob, 'post', b + '/evidence').field(payload).attach('file', data, name).expect(400);
    }
    expect((await as(bob, 'get', b + '/evidence').expect(200)).body.evidence).toHaveLength(1);
  });
  it('rejects foreign task reads, edits and removal', async () => {
    const url = a + '/tasks/' + task._id;
    await as(alice, 'get', url).expect(404);
    await as(alice, 'patch', url).send({ title: 'Other' }).expect(404);
    await as(alice, 'delete', url).expect(404);
    expect((await Task.findById(task._id)).title).toBe('Report');
  });
  it('rejects foreign evidence and review without changing status', async () => {
    const url = a + '/evidence/' + item._id;
    await as(alice, 'get', url).expect(404);
    await as(alice, 'post', url + '/reviews').send({ decision: 'Verified', comment: 'Reviewed' }).expect(404);
    expect((await Evidence.findById(item._id)).status).toBe('Submitted');
  });
  it('prevents cross-project links and initial verification', async () => {
    for (const fields of [{ assignee: person._id }, { status: 'Verified' }]) {
      await as(alice, 'post', a + '/tasks').send({ title: 'Check', ...fields }).expect(400);
    }
    for (const fields of [{ taskId: task._id }, { requestedReviewerId: person._id }]) {
      await as(alice, 'post', a + '/evidence').send({ ...payload, ...fields }).expect(400);
    }
    expect((await Task.findById(task._id)).status).toBe('To Do');
  });
  it('rejects unauthorized roles and supports ordinary membership', async () => {
    for (const [role, status] of [['owner', 400], ['faculty_reviewer', 403], ['member', 201]]) {
      await as(alice, 'post', a + '/members').send({ email: person.email, role }).expect(status);
    }
    await as(bob, 'get', a + '/faculty-workspace').expect(403);
    await as(bob, 'get', a + '/members').expect(200);
  });
  it('creates a milestone and loads the active project dashboard', async () => {
    await as(alice, 'post', a + '/milestones').send({ title: 'Alpha' }).expect(201);
    await as(alice, 'get', a + '/milestones').expect(200);
    await as(alice, 'get', api + '/dashboard/overview').expect(200);
  });

  it('rejects anonymous notification reads and scopes list and unreadCount to recipient', async () => {
    await request(app).get(api + '/notifications').expect(401);
    const [nAlice, nBob] = await Notification.create([
      {
        recipient: aliceUser._id,
        title: `Update ${randomUUID()}`,
        description: 'Synthetic update for Alice',
        type: 'project_update',
      },
      {
        recipient: person._id,
        title: `Update ${randomUUID()}`,
        description: 'Synthetic update for Bobby',
        type: 'project_update',
      },
    ]);

    const aliceRes = await as(alice, 'get', api + '/notifications').expect(200);
    const aliceIds = aliceRes.body.notifications.map(n => String(n._id));
    expect(aliceIds).toContain(String(nAlice._id));
    expect(aliceIds).not.toContain(String(nBob._id));
    expect(aliceRes.body.unreadCount).toBe(
      await Notification.countDocuments({ recipient: aliceUser._id, read: false })
    );

    const bobRes = await as(bob, 'get', api + '/notifications').expect(200);
    const bobIds = bobRes.body.notifications.map(n => String(n._id));
    expect(bobIds).toContain(String(nBob._id));
    expect(bobIds).not.toContain(String(nAlice._id));
    expect(bobRes.body.unreadCount).toBe(
      await Notification.countDocuments({ recipient: person._id, read: false })
    );

    // Change only one inbox so equal initial totals cannot hide a swapped count.
    const extra = await Notification.create({
      recipient: person._id,
      title: 'Additional update',
      description: 'Synthetic update for Bobby only',
      type: 'project_update',
    });
    const aliceAgain = await as(alice, 'get', api + '/notifications').expect(200);
    const bobAgain = await as(bob, 'get', api + '/notifications').expect(200);
    expect(aliceAgain.body.unreadCount).toBe(aliceRes.body.unreadCount);
    expect(bobAgain.body.unreadCount).toBe(bobRes.body.unreadCount + 1);
    expect(aliceAgain.body.notifications.every(n => n.recipient === aliceUser._id)).toBe(true);
    expect(bobAgain.body.notifications.every(n => n.recipient === person._id)).toBe(true);
    expect(bobAgain.body.notifications.map(n => n._id)).toContain(String(extra._id));
  });

  it('prevents cross-account notification read acknowledgement and keeps single-read idempotent', async () => {
    const [nAlice, nBob] = await Notification.create([
      {
        recipient: aliceUser._id,
        title: `Single read ${randomUUID()}`,
        description: 'Synthetic single-read record for Alice',
        type: 'project_update',
      },
      {
        recipient: person._id,
        title: `Single read ${randomUUID()}`,
        description: 'Synthetic single-read record for Bobby',
        type: 'project_update',
      },
    ]);

    const aliceBefore = await as(alice, 'get', api + '/notifications').expect(200);
    const bobBefore = await as(bob, 'get', api + '/notifications').expect(200);

    await as(alice, 'patch', `${api}/notifications/${nBob._id}/read`).expect(404);
    expect((await Notification.findById(nBob._id)).read).toBe(false);
    const bobAfterCross = await as(bob, 'get', api + '/notifications').expect(200);
    expect(bobAfterCross.body.unreadCount).toBe(bobBefore.body.unreadCount);

    const firstRead = await as(alice, 'patch', `${api}/notifications/${nAlice._id}/read`).expect(200);
    expect(firstRead.body.notification.read).toBe(true);
    expect(firstRead.body.notification._id).toBe(String(nAlice._id));
    expect((await Notification.findById(nAlice._id)).read).toBe(true);
    const aliceAfterFirst = await as(alice, 'get', api + '/notifications').expect(200);
    expect(aliceAfterFirst.body.unreadCount).toBe(aliceBefore.body.unreadCount - 1);

    const repeatRead = await as(alice, 'patch', `${api}/notifications/${nAlice._id}/read`).expect(200);
    expect(repeatRead.body.notification.read).toBe(true);
    expect(repeatRead.body.notification._id).toBe(String(nAlice._id));
    expect((await Notification.findById(nAlice._id)).read).toBe(true);
    expect((await Notification.findById(nBob._id)).read).toBe(false);
    const aliceAfterRepeat = await as(alice, 'get', api + '/notifications').expect(200);
    expect(aliceAfterRepeat.body.unreadCount).toBe(aliceBefore.body.unreadCount - 1);
  });

  it('scopes mark-all-read to the authenticated recipient without altering other accounts', async () => {
    const [a1, a2, b1, b2] = await Notification.create([
      {
        recipient: aliceUser._id,
        title: `Batch A1 ${randomUUID()}`,
        description: 'Synthetic batch notification A1',
        type: 'project_update',
      },
      {
        recipient: aliceUser._id,
        title: `Batch A2 ${randomUUID()}`,
        description: 'Synthetic batch notification A2',
        type: 'project_update',
      },
      {
        recipient: person._id,
        title: `Batch B1 ${randomUUID()}`,
        description: 'Synthetic batch notification B1',
        type: 'project_update',
      },
      {
        recipient: person._id,
        title: `Batch B2 ${randomUUID()}`,
        description: 'Synthetic batch notification B2',
        type: 'project_update',
      },
    ]);

    const bobBefore = await as(bob, 'get', api + '/notifications').expect(200);
    const bobRows = () => Notification.find({ recipient: person._id })
      .select('_id read').sort({ _id: 1 }).lean();
    const beforeRows = await bobRows();
    await as(alice, 'patch', api + '/notifications/read-all').expect(200);

    const aliceList = await as(alice, 'get', api + '/notifications').expect(200);
    expect(aliceList.body.unreadCount).toBe(0);
    expect(await Notification.countDocuments({ recipient: aliceUser._id, read: false })).toBe(0);
    expect(aliceList.body.notifications.every(n => n.read === true)).toBe(true);
    expect((await Notification.findById(a1._id)).read).toBe(true);
    expect((await Notification.findById(a2._id)).read).toBe(true);

    const bobList = await as(bob, 'get', api + '/notifications').expect(200);
    const bobById = new Map(bobList.body.notifications.map(n => [String(n._id), n]));
    expect(bobById.get(String(b1._id))?.read).toBe(false);
    expect(bobById.get(String(b2._id))?.read).toBe(false);
    expect(bobList.body.unreadCount).toBeGreaterThanOrEqual(2);
    expect(bobList.body.unreadCount).toBe(bobBefore.body.unreadCount);
    expect(await bobRows()).toEqual(beforeRows);
    expect((await Notification.findById(b1._id)).read).toBe(false);
    expect((await Notification.findById(b2._id)).read).toBe(false);
  });
});
