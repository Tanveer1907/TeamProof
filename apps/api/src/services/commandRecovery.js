import { createHash } from 'node:crypto';
import { z } from 'zod';
import { connectDB } from '../config/db.js';
import { Membership } from '../models/Membership.js';
import { Project } from '../models/Project.js';
import { effectiveRole } from './authority.js';

// Offline operator library only. No routes, timers, lock stealing or automatic
// replay. The command type must be established independently by the operator.
const id = z.string().regex(/^[a-f0-9]{24}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const incident = z.object({
  project: id, from: id, to: id, offerRevision: z.number().int().safe().positive(),
}).strict().refine(data => data.from !== data.to);
const approval = z.object({
  writersStopped: z.literal(true),
  holderCannotResume: z.literal(true),
  acceptanceIdentified: z.literal(true),
  recordsReconciled: z.literal(true),
  snapshotSha256: digest,
  outcome: z.enum(['pending', 'accepted']),
  fingerprint: digest,
}).strict();

function conflict() {
  throw new Error('Recovery blocked. Reconcile the current claim and leadership history offline.');
}

async function inspect(input) {
  const { project, from, to, offerRevision } = incident.parse(input);
  const db = await connectDB();
  const [record, before, after] = await Promise.all([
    Project.findById(project).select('owner leaderMembership leadership commandHolder commandStartedAt updatedAt').lean(),
    Membership.findOne({ project, user: from, status: 'active' }).lean(),
    Membership.findOne({ project, user: to, status: 'active' }).lean(),
  ]);
  if (!record?.commandHolder || !(record.commandStartedAt instanceof Date) ||
      !record.leadership || !before || !after) return conflict();
  const { history, revision, pending } = record.leadership;
  const offer = history?.[offerRevision - 1];
  const matchesPair = event => event?.from?.equals(from) && event.to?.equals(to);
  if (!matchesPair(offer) || offer.revision !== offerRevision || offer.action !== 'offer' ||
      !offer.actor?.equals(from) || history.length !== revision) return conflict();

  let outcome;
  if (revision === offerRevision && matchesPair(pending) && pending.membership?.equals(after._id) &&
      effectiveRole(record, before) === 'owner' && effectiveRole(record, after) === 'member') {
    outcome = 'pending';
  } else {
    const last = history.at(-1);
    if (revision !== offerRevision + 1 || pending || !matchesPair(last) ||
        last.action !== 'accept' || last.revision !== revision || !last.actor?.equals(to) ||
        !record.leaderMembership?.equals(after._id) ||
        effectiveRole(record, after) !== 'owner' || effectiveRole(record, before) !== 'member') return conflict();
    outcome = 'accepted';
  }

  // Bind the operator's observation to this database, exact hidden token,
  // leadership history and both memberships without printing those values.
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([db.connection.name, record, before, after])).digest('hex');
  return { record, review: { fingerprint, outcome } };
}

export async function inspectAcceptance(input) {
  return (await inspect(input)).review;
}

export async function releaseAcceptance(input, evidence) {
  const verified = approval.parse(evidence);
  const { record, review } = await inspect(input);
  if (verified.outcome !== review.outcome || verified.fingerprint !== review.fingerprint) return conflict();
  const result = await Project.updateOne({
    _id: record._id, owner: record.owner, updatedAt: record.updatedAt,
    commandHolder: record.commandHolder, commandStartedAt: record.commandStartedAt,
    'leadership.revision': record.leadership.revision,
    leaderMembership: record.leaderMembership ?? { $exists: false },
  }, {
    $unset: { commandHolder: 1, commandStartedAt: 1 },
  }, { timestamps: false });
  if (result.modifiedCount !== 1) return conflict();
  return { ...review, released: true, snapshotSha256: verified.snapshotSha256 };
}
