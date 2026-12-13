import { createHash } from 'node:crypto';
import { Attribution, issueDetails } from '../models/Attribution.js';
import { Evidence } from '../models/Evidence.js';
import { Membership } from '../models/Membership.js';
import { PassportShare } from '../models/PassportShare.js';
import { Project } from '../models/Project.js';
import { ProjectDNA } from '../models/ProjectDNA.js';
import { sessionIsCurrent } from '../models/Session.js';
import { User } from '../models/User.js';
import { GitHubActivity } from '../models/GitHubActivity.js';
import { validateSource } from './sourceSuggestion.js';
import { effectiveRole } from './authority.js';

const denied = { status: 403, body: { error: 'Sharing unavailable' } };
const conflict = { status: 409, body: { error: 'Refresh before changing sharing' } };
const day = 24 * 60 * 60 * 1000;
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

// No profile, note, title, identifier or artifact text may enter the summary.
// Use the approved version cited by the issue, never the latest project DNA.
async function confirmed(key) {
  const { project, evidence } = key;
  const [record, source, [head, issue]] = await Promise.all([
    Project.findOne({ _id: project, status: 'active' })
      .select('owner leaderMembership leadership.revision updatedAt').lean(),
    Evidence.findOne({ _id: evidence, project }).select('contributor status updatedAt').lean(),
    Attribution.find(key).sort({ sequence: -1 }).limit(2)
      .select('actor subject sequence state action details leaderSubject').lean(),
  ]);
  if (!record || !source || !issue || head.state !== 'confirmed' || head.action !== 'confirm' ||
      head.leaderSubject || issue.leaderSubject || issue.state !== 'pending' || issue.action !== 'issue' ||
      head.sequence !== issue.sequence + 1 || !head.actor.equals(source.contributor) ||
      !head.subject.equals(source.contributor) || !issue.subject.equals(source.contributor) ||
      !issue.actor.equals(record.owner) || record.owner.equals(source.contributor) ||
      !['Verified', 'Submitted', 'Needs Changes'].includes(source.status)) return null;
  const parsed = issueDetails.safeParse(issue.details);
  if (!parsed.success || parsed.data.workDate.startsWith('0000')) return null;
  const { dnaId, requirementId, workDate } = parsed.data;
  const dna = await ProjectDNA.findOne({ _id: dnaId, project, approvedAt: { $type: 'date' } })
    .select('content.domain content.requirements.id').lean();
  const domain = dna?.content?.domain;
  if (!['Software', 'Research', 'Design'].includes(domain) ||
      (requirementId && !dna.content.requirements?.some(row => row.id === requirementId))) return null;
  let activityStamp = null;
  if (parsed.data.source) {
    if (domain !== 'Software' || !await validateSource(project, evidence, parsed.data.source)) return null;
    const activity = await GitHubActivity.findOne({
      _id: parsed.data.source.id, project, relatedEvidence: evidence, revisionDigest: parsed.data.source.revisionDigest,
    }).select('updatedAt').lean();
    if (!(activity?.updatedAt instanceof Date)) return null;
    activityStamp = activity.updatedAt;
  }
  const summary = { domain, year: workDate.slice(0, 4), confirmation: 'member', status: source.status };
  return { record, source, head, issue, summary, activityStamp };
}

async function scope(key, actor) {
  if (!await Membership.exists({ project: key.project, user: actor, status: 'active' })) return null;
  const data = await confirmed(key);
  if (!data) return null;
  const { record, source, head, issue, summary } = data;
  const leader = record.owner;
  const subject = source.contributor;
  const members = await Membership.find({ project: key.project, status: 'active',
    $or: [{ user: { $in: [subject, leader] } }, { role: 'faculty_reviewer' }],
  }).sort({ user: 1 }).select('user role status updatedAt').lean();
  const users = await User.find({ _id: { $in: members.map(m => m.user) } }).select('name role updatedAt').lean();
  const accounts = new Map(users.map(user => [String(user._id), user]));
  const owner = members.find(m => m.user.equals(leader));
  const author = members.find(m => m.user.equals(subject));
  if (effectiveRole(record, owner) !== 'owner' || effectiveRole(record, author) !== 'member' ||
      !accounts.has(String(leader)) || !['student', 'project_owner'].includes(accounts.get(String(subject))?.role)) return null;
  const faculty = members.filter(m => m.role === 'faculty_reviewer' &&
    accounts.get(String(m.user))?.role === 'faculty' && !m.user.equals(leader) && !m.user.equals(subject));
  const mode = actor.equals(subject) ? 'subject' : actor.equals(leader) ? 'leader' : 'recipient';
  if (mode === 'recipient' && !faculty.some(m => m.user.equals(actor))) return null;

  // Membership IDs can be reused after departure. Bind versions as well as identities.
  // A roster change affects an open editor but never changes who received consent.
  if (![record, source, owner, author, ...faculty, ...users].every(row =>
    row.updatedAt instanceof Date && Number.isFinite(row.updatedAt.getTime()))) return null;
  const stamp = m => [m._id, m.user, m.updatedAt, accounts.get(String(m.user)).updatedAt];
  const base = digest([key.project, record.updatedAt, record.leadership?.revision ?? 0,
    key.evidence, source.updatedAt, data.activityStamp, head._id, issue._id, summary, stamp(author), stamp(owner)]);
  const reviewers = faculty.map(m => ({ id: String(m.user), name: accounts.get(String(m.user)).name }));
  const bindings = new Map(faculty.map(m => [String(m.user), digest([base, stamp(m)])]));
  return { mode, subject, leader, confirmation: head._id, summary, reviewers, bindings,
    stamp: digest([base, ...bindings]) };
}

function snapshot(context, row) {
  const live = row && ['pending', 'approved'].includes(row.status) &&
    row.binding === context.bindings.get(String(row.recipient)) &&
    row.leader.equals(context.leader) && row.subject.equals(context.subject) &&
    row.confirmation.equals(context.confirmation) && row.expiresAt.getTime() > Date.now() &&
    row.expiresAt.getTime() === row.requestedAt.getTime() + day &&
    (row.status !== 'approved' || row.approvedAt instanceof Date);
  const grant = live ? { state: row.status, recipient: String(row.recipient), expiresAt: row.expiresAt } : null;
  const version = digest([context.stamp, row?._id, row?.revision, grant]);
  return { grant, version };
}

async function change(key, actor, input, context, row) {
  const { action, recipient } = input;
  const { mode, subject, leader, confirmation, bindings } = context;
  if (mode === 'recipient' || (action === 'approve' && mode !== 'leader') ||
      (action === 'request' && (mode !== 'subject' || !bindings.has(recipient)))) return denied;
  const { version, grant } = snapshot(context, row);
  if (version !== input.version || (action === 'request' ? grant : !grant) ||
      (action === 'approve' && grant.state !== 'pending')) return conflict;
  const now = new Date();
  const update = action === 'request'
    ? { ...key, subject, leader, confirmation, recipient, binding: bindings.get(recipient),
      requestedAt: now, expiresAt: new Date(now.getTime() + day), status: 'pending' }
    : action === 'approve' ? { status: 'approved', approvedAt: now }
      : { status: 'withdrawn', withdrawnAt: now, withdrawnBy: actor };
  if (!row) {
    try { await PassportShare.create({ ...update, revision: 1 }); }
    catch (err) { if (err.code === 11000) return conflict; throw err; }
  } else {
    // Archive the preceding authorization cycle in the same conditional write.
    // No previous cycle is eligible for disclosure, even after a withdrawal.
    const { _id, project, evidence, ...previous } = row;
    const result = await PassportShare.updateOne({
      _id, project, evidence, revision: row.revision,
      ...(action === 'request' ? {} : { expiresAt: { $gt: now } }),
    }, {
      $set: update, $inc: { revision: 1 },
      ...(action === 'request' ? {
        $push: { prior: previous },
        $unset: { approvedAt: 1, withdrawnAt: 1, withdrawnBy: 1 },
      } : {}),
    }, { runValidators: true });
    if (result.modifiedCount !== 1) return conflict;
  }
  return null;
}

export async function sharing(key, actor, sessionId, input) {
  const initial = await scope(key, actor);
  if (!initial) return denied;
  if (input) {
    await PassportShare.init();
    const failure = await change(key, actor, input, initial, await PassportShare.findOne(key).lean());
    if (failure) return failure;
  }

  const [current, session] = await Promise.all([
    scope(key, actor),
    sessionIsCurrent(sessionId, actor),
  ]);
  if (!current || initial.stamp !== current.stamp || !session) return denied;
  // Read the current grant last. A superseded grant cannot reappear.
  const { mode, summary, reviewers } = current;
  const { grant, version } = snapshot(current, await PassportShare.findOne(key).lean());
  if (mode === 'recipient') {
    if (grant?.state !== 'approved' || grant.recipient !== String(actor)) return denied;
    return { status: 200, body: { mode, summary, expiresAt: grant.expiresAt } };
  }
  return { status: 200, body: { mode, summary, reviewers, version, grant } };
}
