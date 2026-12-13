import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';
import { Project } from '../src/models/Project.js';
import { Membership } from '../src/models/Membership.js';
import { projectCommand } from '../src/services/authority.js';

const workerFile = new URL('./fixtures/authorityWorker.mjs', import.meta.url);
const base = id => '/api/v1/projects/' + id;
const metadata = id => Project.findById(id).select('+commandHolder +commandStartedAt').lean();
const rename = (user, id) => request(app).patch(base(id)).set('Cookie', user.cookie)
  .send({ title: 'Changed by leader' });

async function register(name) {
  const res = await request(app).post('/api/v1/auth/register').send({
    name, email: randomUUID() + '@example.invalid', password: randomUUID(),
  }).expect(201);
  return { id: res.body.user._id, cookie: res.headers['set-cookie'][0].split(';')[0] };
}

// A second module graph and Mongo client exclude accidental reliance on a local queue.
// Keep the worker inside its callback until all assertions at the barrier have settled.
async function whileHeld(projectId, check, recipientId) {
  const worker = fork(workerFile, [projectId, recipientId ?? ''], { execArgv: [] });
  const done = once(worker, 'exit');
  let command = 'release';
  try {
    const [status] = await Promise.race([once(worker, 'message'), done]);
    expect(status).toBe('held');
    await check();
    if (recipientId) command = 'accept';
  } finally {
    if (worker.connected) worker.send(command);
    await expect(done).resolves.toEqual([0, null]);
  }
}

describe('Project command ownership across independent workers', () => {
  let owner, recipient;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    owner = await register('Original leader');
    recipient = await register('Next leader');
  });
  afterAll(closeDB);

  async function workspace() {
    const project = await Project.create({
      title: 'Original title', description: 'Synthetic workspace', owner: owner.id,
    });
    await Membership.create({ project: project.id, user: owner.id, role: 'owner' });
    return project.id;
  }

  it('excludes the same project, keeps the holder private and lets another project progress', async () => {
    const id = await workspace();
    const other = await workspace();
    const { updatedAt } = await Project.findById(id).lean();
    await whileHeld(id, async () => {
      const held = await metadata(id);
      expect(held.updatedAt).toEqual(updatedAt);
      expect(held.commandHolder).toMatch(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
      expect(held.commandStartedAt).toBeInstanceOf(Date);
      const { body } = await request(app).get(base(id)).set('Cookie', owner.cookie).expect(200);
      expect(body.project._id).toBe(id);
      expect(body.project).not.toHaveProperty('commandHolder');
      expect(body.project).not.toHaveProperty('commandStartedAt');
      await expect(projectCommand(other, () => 'completed')).resolves.toBe('completed');
      const blocked = vi.fn();
      await expect(projectCommand(id.toUpperCase(), blocked)).rejects.toMatchObject({ status: 503 });
      expect(blocked).not.toHaveBeenCalled();
      expect((await metadata(id)).commandHolder).toBe(held.commandHolder);
    });
    await expect(projectCommand(id, () => 'released')).resolves.toBe('released');
    expect((await Project.findById(id).lean()).updatedAt).toEqual(updatedAt);
  }, 15000);

  it('rejects the former leader after the other worker accepts a real offer', async () => {
    const id = await workspace();
    await Membership.create({ project: id, user: recipient.id });
    await request(app).post(base(id) + '/leadership').set('Cookie', owner.cookie)
      .send({ action: 'offer', expectedRevision: 0, recipientId: recipient.id }).expect(201);
    await whileHeld(id, async () => {
      await rename(owner, id).expect(503);
    }, recipient.id);
    await rename(owner, id).expect(403);
    const current = await Project.findById(id).lean();
    expect(String(current.owner)).toBe(recipient.id);
    expect(current.title).toBe('Original title');
    await rename(recipient, id).expect(200);
  }, 15000);

  it('rechecks an already waiting request after acceptance in another process', async () => {
    const id = await workspace();
    await Membership.create({ project: id, user: recipient.id });
    await request(app).post(base(id) + '/leadership').set('Cookie', owner.cookie)
      .send({ action: 'offer', expectedRevision: 0, recipientId: recipient.id }).expect(201);

    const original = Project.updateOne.bind(Project);
    let pending;
    await whileHeld(id, async () => {
      // Observe real contention. The child accepts only once the parent's
      // HTTP request has attempted its first (unsuccessful) acquisition.
      let wake;
      const attempted = new Promise(resolve => { wake = resolve; });
      const spy = vi.spyOn(Project, 'updateOne').mockImplementationOnce(async (...args) => {
        const result = await original(...args);
        wake(result.modifiedCount);
        return result;
      });
      try {
        pending = rename(owner, id).then(res => res.status);
        expect(await Promise.race([attempted, pending])).toBe(0);
      } finally { spy.mockRestore(); }
    }, recipient.id);
    expect(await pending).toBe(403);
    expect((await Project.findById(id)).title).toBe('Original title');
  }, 15000);

  it('leaves an interrupted child claim closed until offline reconciliation', async () => {
    const id = await workspace();
    const child = fork(workerFile, [id, ''], { execArgv: [] });
    const done = once(child, 'exit');
    const [status] = await Promise.race([once(child, 'message'), done]);
    expect(status).toBe('held');
    const held = await metadata(id);
    child.send('interrupt');
    expect(await done).toEqual([27, null]);
    try {
      await rename(owner, id).expect(503);
      expect((await metadata(id)).commandHolder).toBe(held.commandHolder);
    } finally {
      // The isolated test project has no other writer and the child exited
      // before performing a business mutation.
      await Project.updateOne({ _id: id, commandHolder: held.commandHolder },
        { $unset: { commandHolder: 1, commandStartedAt: 1 } }, { timestamps: false });
    }
    await rename(owner, id).expect(200);
  }, 15000);

  it('propagates callback failure and releases both fields for the next command', async () => {
    const id = await workspace();
    const failure = new Error('Synthetic command failure');
    await expect(projectCommand(id, async () => { throw failure; })).rejects.toBe(failure);
    const released = await metadata(id);
    expect(released).not.toHaveProperty('commandHolder');
    expect(released).not.toHaveProperty('commandStartedAt');
    await expect(projectCommand(id, () => 42)).resolves.toBe(42);
  });

  it('does not clear a replacement holder when the original callback exits', async () => {
    const id = await workspace();
    const replacement = { commandHolder: randomUUID(), commandStartedAt: new Date(0) };
    try {
      await expect(projectCommand(id, async () => {
        const { commandHolder } = await metadata(id);
        expect(commandHolder).toBeTruthy();
        const result = await Project.updateOne({ _id: id, commandHolder }, { $set: replacement }, { timestamps: false });
        expect(result.modifiedCount).toBe(1);
      })).rejects.toMatchObject({ status: 503 });
      // Age alone never authorizes takeover of a different token.
      const blocked = vi.fn();
      await expect(projectCommand(id, blocked)).rejects.toMatchObject({ status: 503 });
      expect(blocked).not.toHaveBeenCalled();
      expect(await metadata(id)).toMatchObject(replacement);
    } finally {
      await Project.updateOne({ _id: id, commandHolder: replacement.commandHolder }, {
        $unset: { commandHolder: 1, commandStartedAt: 1 },
      }, { timestamps: false });
    }
  });
});
