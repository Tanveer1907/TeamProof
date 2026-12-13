import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDB, connectDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';
import { Membership } from '../src/models/Membership.js';
import { Project } from '../src/models/Project.js';
import { User } from '../src/models/User.js';
import { projectAccess, projectCommand } from '../src/services/authority.js';
import { leadership } from '../src/services/leadershipService.js';
import { inspectAcceptance, releaseAcceptance } from '../src/services/commandRecovery.js';

const childFile = new URL('./fixtures/interruptedAcceptance.mjs', import.meta.url);
const metadata = id => Project.findById(id)
  .select('owner leaderMembership leadership commandHolder commandStartedAt updatedAt').lean();

async function workspace() {
  const [previous, next] = await User.insertMany(['First', 'Second'].map(name => ({
    name, email: randomUUID() + '@example.invalid', passwordHash: 'synthetic-disabled',
  })));
  const from = previous.id;
  const to = next.id;
  const { id: project } = await Project.create({
    owner: from, title: 'Recovery rehearsal', description: 'Local synthetic project',
  });
  await Membership.insertMany([{ project, user: from, role: 'owner' }, { project, user: to }]);
  const offer = await projectCommand(project, () =>
    leadership(project, from, { action: 'offer', expectedRevision: 0, recipientId: to }), from);
  expect(offer.status).toBe(201);
  return { project, from, to, offerRevision: 1 };
}

async function interrupt({ project, to }, stage) {
  const worker = fork(childFile, [project, to, stage], { execArgv: [] });
  const done = once(worker, 'exit');
  try {
    const [result] = await Promise.race([once(worker, 'message'), done]);
    expect(result).toBe('ready');
    expect(worker.kill('SIGKILL')).toBe(true);
    expect(await done).toEqual([null, 'SIGKILL']);
  } finally {
    if (worker.connected) worker.send('release');
    await done;
  }
}

async function reconcile(input) {
  const saved = await metadata(input.project);
  const members = await Membership.find({ project: input.project }).sort({ _id: 1 }).lean();
  const snapshotSha256 = createHash('sha256').update(JSON.stringify([saved, members])).digest('hex');
  const review = await inspectAcceptance(input);
  expect(Object.keys(review).sort()).toEqual(['fingerprint', 'outcome']);
  return { saved, proof: {
    ...review, writersStopped: true, holderCannotResume: true,
    acceptanceIdentified: true, recordsReconciled: true, snapshotSha256,
  } };
}

describe('Manual project recovery in the disposable V2 database', () => {
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    await Membership.init();
  });
  afterAll(closeDB);

  it.each(['pending', 'accepted'])('reconciles a killed writer with the transfer %s exactly once', async stage => {
    const input = await workspace();
    const { project, from, to } = input;
    await interrupt(input, stage);
    await expect(projectCommand(project, () => 'unexpected')).rejects.toMatchObject({ status: 503 });
    const { saved, proof } = await reconcile(input);
    expect(proof.outcome).toBe(stage);
    for (const invalid of [
      { holderCannotResume: false }, { writersStopped: false }, { recordsReconciled: false },
      { snapshotSha256: '' }, { outcome: stage === 'accepted' ? 'pending' : 'accepted' },
    ]) {
      await expect(releaseAcceptance(input, { ...proof, ...invalid })).rejects.toThrow();
    }
    expect((await metadata(project)).commandHolder).toBe(saved.commandHolder);
    const attempts = await Promise.allSettled([releaseAcceptance(input, proof), releaseAcceptance(input, proof)]);
    expect(attempts.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    await expect(releaseAcceptance(input, proof)).rejects.toThrow();
    const fresh = await metadata(project);
    expect(fresh).not.toHaveProperty('commandHolder');
    expect(fresh).not.toHaveProperty('commandStartedAt');
    expect(fresh.updatedAt).toEqual(saved.updatedAt);
    expect(fresh.leadership).toEqual(saved.leadership);
    expect((await projectAccess(project, from)).membership.role).toBe(stage === 'accepted' ? 'member' : 'owner');
    expect((await projectAccess(project, to)).membership.role).toBe(stage === 'accepted' ? 'owner' : 'member');
    const repeated = await projectCommand(project, () =>
      leadership(project, to, { action: 'accept', expectedRevision: 1 }), to);
    expect(repeated.status).toBe(stage === 'accepted' ? 409 : 201);
    expect((await metadata(project)).leadership.history.map(e => e.action)).toEqual(['offer', 'accept']);
  }, 15000);

  it('blocks stale inspection after token rotation or changes to membership', async () => {
    const input = await workspace();
    const { project, to } = input;
    await interrupt(input, 'pending');
    const { saved, proof } = await reconcile(input);
    const replacement = randomUUID();
    await Project.updateOne({ _id: project, commandHolder: saved.commandHolder },
      { $set: { commandHolder: replacement, commandStartedAt: new Date(0) } }, { timestamps: false });
    await expect(releaseAcceptance(input, proof)).rejects.toThrow();
    const current = await reconcile(input);
    await Membership.updateOne({ project, user: to }, { $set: { status: 'left' } });
    await expect(releaseAcceptance(input, current.proof)).rejects.toThrow();
    expect((await metadata(project)).commandHolder).toBe(replacement);
    await Membership.updateOne({ project, user: to }, { $set: { status: 'active' } });
    await releaseAcceptance(input, (await reconcile(input)).proof);
  }, 15000);

  it('measures project and membership query plans for a synthetic cohort', async () => {
    const { project, to } = await workspace();
    const users = await User.insertMany(Array.from({ length: 198 }, (_, i) => ({
      name: 'Synthetic ' + i, email: randomUUID() + '@example.invalid', passwordHash: 'synthetic-disabled',
    })));
    await Membership.insertMany(users.map(user => ({ project, user: user._id })));
    const lookup = { project, user: to, status: 'active' };
    const [membership, owner] = await Promise.all([
      Membership.findOne(lookup).lean().explain('executionStats'),
      Project.findById(project).select('owner leaderMembership').lean().explain('executionStats'),
    ]);
    const stats = [membership, owner].map(plan => {
      const { nReturned, totalKeysExamined, totalDocsExamined } = plan.executionStats;
      expect(nReturned).toBe(1);
      expect(totalDocsExamined).toBe(1);
      expect(totalKeysExamined).toBe(1);
      expect(JSON.stringify(plan.queryPlanner.winningPlan)).not.toContain('COLLSCAN');
      return { totalKeysExamined, totalDocsExamined };
    });
    const times = [];
    for (let i = 0; i < 55; i++) {
      const start = performance.now();
      const access = await projectAccess(project, to);
      const ms = performance.now() - start;
      expect(access.membership.role).toBe('member');
      if (i >= 5) times.push(ms);
    }
    times.sort((a, b) => a - b);
    console.info('V2 projectAccess benchmark', JSON.stringify({
      cohort: 200, warmup: 5, serialReads: 50, p50ms: +times[24].toFixed(3), p95ms: +times[47].toFixed(3), stats,
    }));
  }, 15000);
});
