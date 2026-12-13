import { Attribution, issueDetails, issuableStates } from '../models/Attribution.js';
import { ProjectDNA } from '../models/ProjectDNA.js';
import { projectAccess, effectiveRole } from './authority.js';
import { validateSource } from './sourceSuggestion.js';
import { Evidence } from '../models/Evidence.js';
import { User } from '../models/User.js';
import { Membership } from '../models/Membership.js';

const nextState = {
  request: 'requested', issue: 'pending', decline: 'declined',
  dispute: 'disputed', reply: 'responded', appeal: 'appealed', recuse: 'appealed',
  mediate: 'mediated', withdraw: 'correction',
  correct: 'correction', confirm: 'confirmed', attest: 'confirmed',
};

function permitted({ leader, subject, independent, ownerWork }, state) {
  const actions = [];
  if (subject && !leader && ['none', 'declined'].includes(state)) actions.push('request');
  if (leader && issuableStates.includes(state)) actions.push('issue');
  if (leader && state === 'requested') actions.push('decline');
  if (subject && ['pending', 'confirmed'].includes(state)) actions.push('correct');
  if (state === 'pending') {
    if (subject && !leader && !ownerWork) actions.push('confirm');
    if (independent) actions.push('attest');
  }
  if (subject && !leader && ['requested', 'declined', 'correction', 'pending', 'confirmed'].includes(state)) {
    actions.push('dispute');
  }
  if (leader && !subject && state === 'disputed') actions.push('reply');
  if (subject && ['disputed', 'responded'].includes(state)) actions.push('appeal');
  if (subject && ['disputed', 'responded', 'appealed', 'mediated'].includes(state)) actions.push('withdraw');
  return actions;
}

function view(rows, rights) {
  const state = rows[0]?.state ?? 'none';
  const sequence = rows[0]?.sequence ?? 0;
  return {
    state, sequence,
    actions: permitted(rights, state),
    events: rows.slice(0, 50).map(row => ({
      sequence: row.sequence, action: row.action, actorId: String(row.actor),
      at: row.at, note: row.note, ...(row.retain === true ? { retain: true } : {}),
      details: row.action === 'issue' ? issueDetails.parse(row.details) : null,
    })),
  };
}

const denied = { status: 403, body: { error: 'Attribution access denied' } };
const conflict = { status: 409, body: { error: 'Review the current attribution before continuing' } };

// Derive the subject from the submission and recheck the effective leader.
export async function attribution({ user, project, evidence, input, before }) {
  const access = await projectAccess(project, user._id);
  if (!access) return denied;
  const { membership: member, project: record } = access;
  const source = await Evidence.findOne({ _id: evidence, project }).select('contributor').lean();
  if (!source) return { status: 404, body: { error: 'Evidence unavailable' } };
  const actor = user._id;
  const subject = source.contributor;
  const faculty = member.role === 'faculty_reviewer' && user.role === 'faculty';
  if (member.role !== 'owner' && !subject.equals(actor) && !faculty) return denied;
  if (!await Membership.exists({ project, user: subject, status: 'active' })) return denied;
  const owner = await Membership.findOne({ project, user: record.owner, status: 'active' }).lean();
  if (effectiveRole(record, owner) !== 'owner') return denied;

  const rows = await Attribution.find({ project, evidence }).sort({ sequence: -1 }).limit(50).lean();
  if (rows.some(row => !row.subject.equals(subject))) return denied;
  const issue = rows.find(row => row.action === 'issue');
  // No transfer can turn self-issuance into ordinary member confirmation.
  const ownerWork = record.owner.equals(subject) || Boolean(issue?.actor.equals(subject));
  // A promotion alone cannot expose an already settled member history.
  const independentReview = issue?.actor.equals(subject) ||
    (record.owner.equals(subject) && rows[0]?.state === 'pending') ||
    (rows[0]?.action === 'attest' && rows[0]?.leaderSubject);
  const rights = {
    leader: member.role === 'owner', subject: subject.equals(actor), ownerWork,
    independent: Boolean(independentReview && issue && faculty && !subject.equals(actor) && !issue.actor.equals(actor)),
  };
  const reviewer = !rights.leader && !rights.subject && faculty;
  const mediating = reviewer && rows[0]?.state === 'appealed';
  let limitedReview = false;
  let appeal;
  if (mediating) {
    if (before !== undefined) return denied;
    // A large number of recusals may put the appeal outside the current page.
    appeal = await Attribution.findOne({ project, evidence, subject, action: 'appeal',
      sequence: { $lte: rows[0].sequence } }).sort({ sequence: -1 }).lean();
    if (!appeal || !appeal.actor.equals(subject) || await Attribution.exists({
      project, evidence, actor, $or: [
        { action: { $in: ['issue', 'decline', 'reply', 'attest'] } },
        { action: 'recuse', sequence: { $gt: appeal.sequence } },
      ],
    })) return denied;
  } else if (reviewer) {
    if (!rights.independent) return denied;
    limitedReview = Boolean(await Attribution.exists({ project, evidence, action: 'dispute' }));
    if (limitedReview && (before !== undefined ||
      !['pending', 'confirmed'].includes(rows[0].state) ||
      await Attribution.exists({ project, evidence, actor, action: { $in: ['mediate', 'recuse', 'reply', 'decline', 'issue'] } }))) {
      return denied;
    }
  } else if (!rights.leader && !rights.subject) return denied;
  // GETs never take a write claim. Discard an assembled page if the head,
  // effective owner, account or membership changed during the read.
  async function checkedRead(body) {
    const [latest, activeSubject, currentFaculty, activeOwner, sameSource] = await Promise.all([
      Attribution.findOne({ project, evidence }).sort({ sequence: -1 }).select('_id').lean(),
      Membership.exists({ project, user: subject, status: 'active' }),
      reviewer ? User.exists({ _id: actor, role: 'faculty' }) : true,
      Membership.findOne({ project, user: record.owner, status: 'active' }).lean(),
      Evidence.exists({ _id: evidence, project, contributor: subject }),
    ]);
    const fresh = await projectAccess(project, actor);
    if (!activeSubject || !currentFaculty || !sameSource || !fresh ||
        !fresh.project.owner.equals(record.owner) || effectiveRole(fresh.project, activeOwner) !== 'owner' ||
        !fresh.membership._id.equals(member._id) || fresh.membership.role !== member.role) return denied;
    if (String(latest?._id) !== String(rows[0]?._id)) return conflict;
    return { status: 200, body };
  }
  if (before !== undefined) {
    // Never include a new event appended after the authorization decision.
    const previous = await Attribution.find({
      project, evidence, sequence: { $lt: before, $lte: rows[0]?.sequence ?? 0 },
    })
      .sort({ sequence: -1 }).limit(50).lean();
    if (previous.some(row => !row.subject.equals(subject))) return denied;
    return checkedRead({ events: view(previous, rights).events });
  }
  const current = view(rows, rights);
  if (mediating) {
    current.limited = true;
    current.events = view([appeal], rights).events;
    current.actions = ['recuse', 'mediate'];
  } else if (limitedReview) {
    current.limited = true;
    current.events = current.events.filter(event => event.sequence >= issue.sequence &&
      ['issue', 'attest'].includes(event.action));
  }
  if (!input) return checkedRead(current);

  if (current.sequence !== input.expectedSequence || current.sequence >= Number.MAX_SAFE_INTEGER) return conflict;
  if (!current.actions.includes(input.action)) return denied;
  if (input.action === 'confirm' && issue?.actor.equals(actor)) return denied;

  const reference = input.action === 'issue' ? input.details.source
    : ['confirm', 'attest'].includes(input.action) ? issue?.details?.source : null;
  if (reference && !await validateSource(project, evidence, reference)) return conflict;

  // Consent must be attached to this exact issue and the response. A promoted
  // subject cannot be bypassed by a predecessor and a third-party reviewer.
  let retainedDomain;
  if (input.retain && input.action !== 'issue' &&
      (issue?.retain !== true || !issue.retainedDomain || (!issue.actor.equals(subject) && !actor.equals(subject)))) {
    return conflict;
  }

  if (input.action === 'issue') {
    const dna = await ProjectDNA.findOne({ project }).sort({ version: -1 }).select('content.requirements.id content.domain').lean();
    const { dnaId, requirementId, workDate } = input.details;
    if (input.retain) {
      if (!['Research', 'Software', 'Design'].includes(dna?.content.domain)) return conflict;
      retainedDomain = dna.content.domain;
    }
    if (reference && (dna?.content.domain !== 'Software' || String(dna._id) !== dnaId)) return conflict;
    if (!dna || String(dna._id) !== dnaId || workDate < '0001-01-01' || workDate > new Date().toISOString().slice(0, 10)
      || (requirementId && !dna.content.requirements.some(item => item.id === requirementId))) {
      return { status: 400, body: { error: 'Check the approved version, requirement and work date' } };
    }
  }

  await Attribution.init();
  try {
    const row = await Attribution.create({
      project, evidence, actor, subject, sequence: current.sequence + 1,
      state: nextState[input.action], action: input.action, note: input.note,
      details: input.details ?? null, conflictFree: input.conflictFree === true,
      leaderSubject: record.owner.equals(subject),
      ...(input.retain ? { retain: true, retainedDomain } : {}),
    });
    if (mediating) return { status: 201, body: { recorded: true } };
    const updated = view([row, ...rows], rights);
    if (limitedReview) {
      updated.limited = true;
      updated.events = updated.events.filter(event => event.sequence >= issue.sequence &&
        ['issue', 'attest'].includes(event.action));
    }
    return { status: 201, body: updated };
  } catch (error) {
    if (error.code === 11000) return conflict;
    throw error;
  }
}
