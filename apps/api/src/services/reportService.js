import { createHmac } from 'node:crypto';
import { Attribution, issueDetails } from '../models/Attribution.js';
import { Evidence } from '../models/Evidence.js';
import { GitHubActivity } from '../models/GitHubActivity.js';
import { Membership } from '../models/Membership.js';
import { Milestone } from '../models/Milestone.js';
import { Project } from '../models/Project.js';
import { ProjectDNA } from '../models/ProjectDNA.js';
import { Session } from '../models/Session.js';
import { Task } from '../models/Task.js';
import { User } from '../models/User.js';
import { evaluation } from './evaluationService.js';
import { validateSource } from './sourceSuggestion.js';

const denied = { status: 403, body: { error: 'Report unavailable' } };
const stale = { status: 409, body: { error: 'Report changed. Check the latest information.' } };
const evidenceStates = ['Submitted', 'Verified', 'Needs Changes'];
const active = (project, user) => Membership.findOne({ project, user, status: 'active' })
  .select('role updatedAt').lean();

// A recipient grant is never an export permission. Read only the requesting
// contributor's current decision pair, even if the caller also has a project role.
async function contribution(actor, { projectId: project, evidenceId: evidence, sequence }) {
  const [source, [head, issue]] = await Promise.all([
    Evidence.findOne({ _id: evidence, project, contributor: actor }).select('status updatedAt').lean(),
    Attribution.find({ project, evidence }).sort({ sequence: -1 }).limit(2)
      .select('sequence subject actor action state leaderSubject conflictFree details').lean(),
  ]);
  if (!source || !evidenceStates.includes(source.status) || !issue ||
      !head.subject.equals(actor) || !issue.subject.equals(actor)) return denied;
  if (head.sequence !== sequence || issue.sequence !== sequence - 1 ||
      head.state !== 'confirmed' || issue.state !== 'pending' || issue.action !== 'issue') return stale;

  // The historical issuer can be different from today's leader after succession.
  const member = head.action === 'confirm' && head.actor.equals(actor) && !issue.actor.equals(actor) &&
    !issue.leaderSubject && !head.leaderSubject;
  const independent = head.action === 'attest' && head.conflictFree === true &&
    !head.actor.equals(actor) && !head.actor.equals(issue.actor) && (issue.actor.equals(actor) || head.leaderSubject);
  if (!member && !independent) return denied;

  const parsed = issueDetails.safeParse(issue.details);
  if (!parsed.success || parsed.data.workDate.startsWith('0000')) return denied;
  const { dnaId, requirementId, workDate, source: link } = parsed.data;
  const dna = await ProjectDNA.findOne({ _id: dnaId, project, approvedAt: { $type: 'date' } })
    .select('content.domain content.requirements.id').lean();
  const domain = dna?.content?.domain;
  if (!['Research', 'Design', 'Software'].includes(domain) ||
      (requirementId && !dna.content.requirements?.some(item => item.id === requirementId))) return denied;
  let activity;
  if (link) {
    if (domain !== 'Software' || !await validateSource(project, evidence, link)) return denied;
    activity = await GitHubActivity.findOne({
      _id: link.id, project, relatedEvidence: evidence, revisionDigest: link.revisionDigest,
    }).select('updatedAt').lean();
    if (!activity?.updatedAt) return denied;
  }
  return {
    fields: {
      domain, year: workDate.slice(0, 4), confirmation: member ? 'member' : 'independent',
      reference: 'Source 1', status: source.status,
    },
    binding: [head._id, issue._id, dna._id, source, activity],
  };
}

async function faculty(actor, { projectId: project, target, revision }, record) {
  const result = await evaluation({ evaluator: actor, project, target });
  if (result.status !== 200) return result.status === 409 ? stale : denied;
  const review = result.body.review;
  if (!review) return denied;
  if (review.revision !== revision || review.state !== 'final' || review.total.value === null) return stale;
  const team = target === 'team';
  const ids = [...new Set(review.criteria.map(row => row.evidenceId).filter(Boolean))];
  const [person, membership, rows] = await Promise.all([
    team ? null : User.findById(target).select('name role updatedAt').lean(),
    team ? null : active(project, target),
    Evidence.find({ project, _id: { $in: ids }, contributor: team ? { $ne: actor } : target })
      .select('status contributor updatedAt').sort({ _id: 1 }).lean(),
  ]);
  if (!team && (!person || person.role === 'faculty' || !membership || membership.role === 'faculty_reviewer')) return denied;
  if (ids.length !== rows.length || rows.some(row => !row.contributor || !evidenceStates.includes(row.status))) return stale;
  // Local references are stable within this report. Never serialize resource
  // IDs, populate private attachments or expose a route to the original.
  const sources = new Map(rows.map(row => [String(row._id), {
    reference: 'Source ' + (ids.indexOf(String(row._id)) + 1), status: row.status,
  }]));
  const criteria = review.criteria.map(({ category, weight, status, score, comment, evidenceId }) =>
    ({ category, weight, status, score, comment, source: evidenceId ? sources.get(evidenceId) : null }));
  return {
    fields: {
      projectTitle: record.title, scope: team ? 'team' : 'individual', subject: team ? 'Project' : person.name,
      revision, recordedAt: review.recordedAt, reason: review.reason, criteria, total: review.total,
    },
    binding: [target, person, membership, rows],
  };
}

// Group in MongoDB to bound memory and avoid reading project narratives.
async function counts(Model, project, states) {
  const groups = await Model.aggregate([
    { $match: { project, status: { $in: states } } },
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]).option({ maxTimeMS: 3000 });
  return Object.fromEntries(states.map(state => [state, groups.find(row => row._id === state)?.count ?? 0]));
}

async function progress(record) {
  const [tasks, milestones, evidence] = await Promise.all([
    counts(Task, record._id, ['To Do', 'In Progress', 'In Review', 'Verified']),
    counts(Milestone, record._id, ['upcoming', 'in_progress', 'completed']),
    counts(Evidence, record._id, evidenceStates),
  ]);
  return { fields: { projectTitle: record.title, status: record.status, tasks, milestones, evidence } };
}

async function snapshot(actor, sessionId, selection) {
  const { kind, projectId } = selection;
  const [member, account, record] = await Promise.all([
    active(projectId, actor),
    User.findById(actor).select('role updatedAt').lean(),
    Project.findOne({ _id: projectId, status: { $in: ['active', 'completed', 'archived'] } })
      .select('title status owner updatedAt').lean(),
  ]);
  if (!account || !member || !record || !member.updatedAt || !account.updatedAt) return denied;
  const result = kind === 'contribution' ? await contribution(actor, selection)
    : kind === 'faculty' ? await faculty(actor, selection, record) : await progress(record);
  if (!result.fields) return result;
  // An opaque session-bound change detector, never an authorization token.
  // Exclude the rendering timestamp so print can revalidate the preview.
  const version = createHmac('sha256', sessionId)
    .update(JSON.stringify([kind, account, member, record, result.binding, result.fields])).digest('hex');
  return { version, fields: result.fields, account, member };
}

export async function privateReport(actor, sessionId, selection) {
  const first = await snapshot(actor, sessionId, selection);
  if (first.status) return first;
  // Rebuild instead of serving stored data. This detects concurrent changes
  // during assembly without modifying the project or the evaluated record.
  const current = await snapshot(actor, sessionId, selection);
  if (current.status) return current;
  if (current.version !== first.version || (selection.version && selection.version !== current.version)) return stale;
  const [session, account, member] = await Promise.all([
    Session.findOne({ sessionId, user: actor }).select('expiresAt sessionVersion').lean(),
    User.findById(actor).select('+sessionVersion role updatedAt').lean(),
    active(selection.projectId, actor),
  ]);
  if (!session || !account || session.expiresAt <= new Date() ||
      session.sessionVersion !== (account.sessionVersion ?? 0)) {
    return { status: 401, body: { error: 'Session unavailable' } };
  }
  if (!member || !member._id.equals(current.member._id) || member.role !== current.member.role ||
      member.updatedAt?.getTime() !== current.member.updatedAt.getTime() ||
      account.updatedAt?.getTime() !== current.account.updatedAt.getTime() || account.role !== current.account.role) return denied;
  return { status: 200, body: {
    version: current.version, report: { kind: selection.kind, generatedAt: new Date(), ...current.fields },
  } };
}
