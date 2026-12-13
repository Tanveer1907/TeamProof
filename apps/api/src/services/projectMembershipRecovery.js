import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Project } from '../models/Project.js';
import { Activity } from '../models/Activity.js';
import { Membership } from '../models/Membership.js';
import { User } from '../models/User.js';
import { projectAccess } from './authority.js';
import { connectDB } from '../config/db.js';

const uuid = z.string().uuid();
const id = z.string().regex(/^[a-f0-9]{24}$/);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const conflict = { status: 409, error: 'Check the current workspace and previous request before trying again.' };
const claimSchema = z.discriminatedUnion('kind', [
  z.object({ nonce: uuid, kind: z.literal('create'), project: id, key: sha, digest: sha }).strict(),
  z.object({ nonce: uuid, kind: z.literal('join'), project: id, actor: id, holder: uuid,
    role: z.enum(['member', 'faculty_reviewer']) }).strict(),
]);
const blocked = () => { throw new Error('Membership recovery requires a matching, reconciled reservation.'); };

// Account deletion checks both the reservation and a monotonically increasing revision.
export async function reserveChange(user, input) {
  const claim = JSON.stringify(claimSchema.parse({ ...input, nonce: randomUUID() }));
  const result = await User.updateOne({
    _id: user._id, passwordHash: user.passwordHash, closedAt: { $exists: false },
    membershipWrite: { $exists: false },
  }, { $set: { membershipWrite: claim }, $inc: { membershipRevision: 1 } }, { timestamps: false });
  return result.modifiedCount === 1 ? claim : null;
}

export async function releaseChange(user, claim) {
  const result = await User.updateOne({ _id: user, membershipWrite: claim },
    { $unset: { membershipWrite: 1 } }, { timestamps: false });
  if (result.modifiedCount !== 1) blocked();
}

// The project identifier is also the unique audit-row identifier in its own
// collection. Grant access last, so all readable new projects already have an audit.
async function completeCreation(project, user) {
  const record = { _id: project._id, project: project._id, user: user._id, action: 'project_created' };
  await Activity.updateOne(record, { $setOnInsert: {
    description: user.name + ' created project ' + project.title + '.',
    createdAt: project.createdAt, updatedAt: project.createdAt,
  } }, { upsert: true, timestamps: false });
  const owner = { project: project._id, user: user._id, role: 'owner', status: 'active' };
  await Membership.updateOne(owner, { $setOnInsert: {
    joinedAt: project.createdAt, createdAt: project.createdAt, updatedAt: project.createdAt,
  } }, { upsert: true, timestamps: false });
}

export async function createWorkspace(user, data, suppliedKey) {
  if (suppliedKey !== undefined && !uuid.safeParse(suppliedKey).success) {
    return { status: 400, error: 'Use a UUID as the idempotency key.' };
  }
  const { title, description, category, startDate, endDate } = data;
  const creationKey = hash([user.id, suppliedKey?.toLowerCase() ?? randomUUID()]);
  const creationDigest = hash([title, description, category, startDate, endDate]);
  const project = new Project({ title, description, category, startDate: startDate || undefined,
    endDate: endDate || undefined, owner: user._id, creationKey, creationDigest });
  try { await project.validate(); }
  catch (error) {
    if (error.name !== 'ValidationError') throw error;
    return { status: 400, error: 'Check project fields and dates.' };
  }
  const claim = await reserveChange(user, {
    kind: 'create', project: project.id, key: creationKey, digest: creationDigest,
  });
  if (!claim) return conflict;

  // A successful retry requires both the same request and current authority.
  if (suppliedKey) {
    const previous = await Project.findOne({ creationKey }).select('_id creationDigest').lean();
    if (previous) {
      await releaseChange(user._id, claim);
      if (previous.creationDigest !== creationDigest ||
          (await projectAccess(previous._id, user._id))?.membership.role !== 'owner') return conflict;
      const current = await Project.findOne({ _id: previous._id, owner: user._id });
      return current ? { status: 200, project: current } : conflict;
    }
  }
  await project.save();
  await completeCreation(project, user);
  await releaseChange(user._id, claim);
  // Do not serialize the inserted document, which still contains hidden fields.
  const current = await Project.findOne({ _id: project._id, owner: user._id });
  return current ? { status: 201, project: current } : conflict;
}

const proofSchema = z.object({
  fingerprint: sha, snapshotSha256: sha, writersStopped: z.literal(true),
  holderCannotResume: z.literal(true), recordsReconciled: z.literal(true),
}).strict();

// Offline operator interface. The caller must separately prove writer death.
// Never re-grant a departed membership or release a different project command.
async function inspect(userId) {
  const user = id.parse(userId);
  const db = await connectDB();
  const account = await User.findOne({ _id: user, closedAt: { $exists: false } })
    .select('name membershipWrite membershipRevision updatedAt').lean();
  if (!account?.membershipWrite) blocked();
  const claim = claimSchema.parse(JSON.parse(account.membershipWrite));
  const [project, target, events] = await Promise.all([
    Project.findById(claim.project).select('+creationDigest +creationKey +commandHolder +commandStartedAt +leadership +leaderMembership').lean(),
    Membership.findOne({ project: claim.project, user }).lean(),
    Activity.find({ project: claim.project, action: 'project_created' }).limit(2).lean(),
  ]);
  let outcome;
  if (claim.kind === 'create') {
    if (!project) {
      if (target || events.length) blocked();
      outcome = 'no-project-write';
    } else {
      if (project.creationKey !== claim.key || project.creationDigest !== claim.digest ||
          !project.owner.equals(user) || project.commandHolder || project.leadership || project.leaderMembership ||
          events.length > 1 || events.some(row => !row._id.equals(project._id) || !row.user.equals(user)) ||
          (target && (target.role !== 'owner' || target.status !== 'active' || !events.length))) blocked();
      outcome = target ? 'created' : 'finish-creation';
    }
  } else {
    if (!project || !project.owner.equals(claim.actor) ||
        (project.commandHolder && project.commandHolder !== claim.holder) ||
        (target?.status === 'active' && target.role !== claim.role)) blocked();
    outcome = target?.status === 'active' ? 'joined' : 'no-activation';
  }
  const fingerprint = hash([db.connection.name, account, project, target, events]);
  return { account, claim, project, review: { outcome, fingerprint, projectId: claim.project } };
}

export async function inspectReservation(user) {
  return (await inspect(user)).review;
}

export async function reconcileReservation(user, evidence) {
  const proof = proofSchema.parse(evidence);
  const { account, claim, project, review } = await inspect(user);
  if (proof.fingerprint !== review.fingerprint) blocked();
  if (review.outcome === 'finish-creation') await completeCreation(project, account);
  if (claim.kind === 'join' && project.commandHolder) {
    const released = await Project.updateOne({
      _id: project._id, commandHolder: claim.holder, commandStartedAt: project.commandStartedAt,
      owner: claim.actor, updatedAt: project.updatedAt,
    }, { $unset: { commandHolder: 1, commandStartedAt: 1 } }, { timestamps: false });
    if (released.modifiedCount !== 1) blocked();
  }
  await releaseChange(account._id, account.membershipWrite);
  return { ...review, released: true, snapshotSha256: proof.snapshotSha256 };
}
