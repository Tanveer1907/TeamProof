import { Project } from '../models/Project.js';
import { Membership } from '../models/Membership.js';
import { effectiveRole } from './authority.js';

const denied = { status: 403, body: { error: 'Leadership access denied' } };
const stale = { status: 409, body: { error: 'Review the current leadership decision' } };
const week = 7 * 24 * 60 * 60 * 1000;

function view(record, actor, now, member) {
  const { revision = 0, pending, history = [] } = record.leadership ?? {};
  const leader = record.owner.equals(actor);
  const recipient = pending?.to.equals(actor) && pending.membership.equals(member._id)
    && effectiveRole(record, member) === 'member';
  const actions = leader ? [pending ? 'cancel' : 'offer']
    : recipient && pending.expiresAt > now ? ['accept', 'decline'] : [];
  return {
    ownerId: record.owner, revision, actions,
    pending: pending && (leader || recipient)
      ? { from: pending.from, to: pending.to, expiresAt: pending.expiresAt } : null,
    history: history.filter(e => leader || e.from.equals(actor) || e.to.equals(actor))
      .slice(-20).reverse().map(({ revision, action, actor, at, from, to }) => ({
        revision, action, actor, at, from, to,
      })),
  };
}

export async function leadership(project, actor, input) {
  const active = user => Membership.findOne({ project, user, status: 'active' }).lean();
  const member = await active(actor);
  if (!member) return denied;
  const fields = 'owner leaderMembership leadership';
  const record = await Project.findById(project).select(fields).lean();
  if (!record || effectiveRole(record, await active(record.owner)) !== 'owner') return denied;
  const { revision = 0, pending } = record.leadership ?? {};
  const now = new Date();
  const current = view(record, actor, now, member);
  if (!input) return { status: 200, body: current };
  const { expectedRevision, action, recipientId } = input;
  if (expectedRevision !== revision) return stale;
  if (pending?.to.equals(actor) && pending.expiresAt <= now) return stale;
  if (!current.actions.includes(action)) return denied;

  const to = action === 'offer' ? recipientId : pending.to;
  const target = action === 'cancel' ? null : await active(to);
  if (action !== 'cancel' && (effectiveRole(record, target) !== 'member'
    || record.owner.equals(to) || (pending && !pending.membership.equals(target._id)))) return denied;
  const next = revision + 1;
  const from = record.owner;
  const update = {
    $set: { 'leadership.revision': next },
    $push: { 'leadership.history': { from, to, actor, action, at: now, revision: next } },
  };
  if (action === 'offer') {
    update.$set['leadership.pending'] = {
      from, to, membership: target._id, expiresAt: new Date(now.getTime() + week),
    };
  } else {
    update.$unset = { 'leadership.pending': 1 };
    if (action === 'accept') {
      update.$set.owner = actor;
      update.$set.leaderMembership = target._id;
    }
  }
  // A single compare-and-set records acceptance, switches authority and closes
  // the offer. The previous owner's membership remains ordinary project access.
  const changed = await Project.findOneAndUpdate({
    _id: project, owner: from,
    'leadership.revision': revision || { $exists: false },
    ...(pending ? { 'leadership.pending.from': from, 'leadership.pending.to': pending.to }
      : { 'leadership.pending': { $exists: false } }),
    ...(['accept', 'decline'].includes(action) ? { 'leadership.pending.expiresAt': { $gt: new Date() } } : {}),
  }, update, { returnDocument: 'after', runValidators: true }).select(fields).lean();
  return changed ? { status: 201, body: view(changed, actor, now, member) } : stale;
}
