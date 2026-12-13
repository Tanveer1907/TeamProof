import { Types } from 'mongoose';
import { z } from 'zod';
import { Attribution } from '../models/Attribution.js';
import { ProjectDNA } from '../models/ProjectDNA.js';
import { Evidence } from '../models/Evidence.js';
import { Project } from '../models/Project.js';
import { Membership } from '../models/Membership.js';

const limit = 20;
const id = z.string().regex(/^[a-f0-9]{24}$/);
const item = z.object({
  evidenceId: id, projectId: id, projectTitle: z.string(), title: z.string(), evidenceIdStr: z.string(),
  role: z.string().min(1).max(120), description: z.string().min(1).max(1000), workDate: z.string().date(),
  requirementId: z.string().regex(/^R-[1-9][0-9]{0,3}$/).nullable(),
  sequence: z.number().int().positive(), dnaVersion: z.number().int().positive(),
  confirmation: z.enum(['member', 'independent', 'pending']),
}).strict();

function join(model, localField, as, fields, match = {}) {
  return [
    { $lookup: {
      from: model.collection.name, localField, foreignField: '_id',
      pipeline: [{ $match: match }, { $project: fields }], as,
    } },
    { $unwind: '$' + as },
  ];
}

function activeMember(user, as, owner = false) {
  return [
    { $lookup: {
      from: Membership.collection.name, localField: 'head.project', foreignField: 'project',
      let: { account: user, binding: '$project.leaderMembership' },
      pipeline: [
        { $match: {
          status: 'active',
          $expr: { $and: [
            { $eq: ['$user', '$$account'] },
            ...(owner ? [
              { $ne: ['$role', 'faculty_reviewer'] },
              { $cond: [
                { $ifNull: ['$$binding', false] },
                { $eq: ['$_id', '$$binding'] },
                { $eq: ['$role', 'owner'] },
              ] },
            ] : []),
          ] },
        } },
        { $project: { _id: 1 } },
      ], as,
    } },
    { $unwind: '$' + as },
  ];
}

const memberReply = { $and: [
  { $eq: ['$head.action', 'confirm'] },
  { $eq: ['$head.actor', '$head.subject'] },
  { $ne: ['$issue.actor', '$head.subject'] },
] };
const independentReply = { $and: [
  { $eq: ['$head.action', 'attest'] },
  { $or: [
    { $eq: ['$issue.actor', '$head.subject'] },
    { $eq: ['$head.leaderSubject', true] },
  ] },
  { $ne: ['$head.actor', '$issue.actor'] },
  { $ne: ['$head.actor', '$head.subject'] },
  { $eq: ['$head.conflictFree', true] },
] };

// Historical authority is checked when commands are accepted. Current subject
// access is checked again on every read, including every continuation.
async function read(user, after, pending, project) {
  const rows = await Attribution.aggregate([
    { $match: {
      subject: user._id,
      ...(project ? { project: new Types.ObjectId(project) } : {}),
      ...(after ? { evidence: { $lt: new Types.ObjectId(after) } } : {}),
    } },
    { $sort: { evidence: -1, sequence: -1 } },
    { $project: {
      evidence: 1, project: 1, subject: 1, actor: 1, action: 1, state: 1, sequence: 1,
      conflictFree: 1, leaderSubject: 1, details: 1,
    } },
    // A correction or reissue suppresses every earlier confirmation. The
    // response must immediately follow the exact issue it acknowledges.
    { $group: {
      _id: '$evidence', events: { $firstN: { input: '$$ROOT', n: pending ? 1 : 2 } },
    } },
    { $set: {
      head: { $first: '$events' }, issue: { $arrayElemAt: ['$events', pending ? 0 : 1] },
    } },
    { $match: {
      'head.state': pending ? 'pending' : 'confirmed', 'issue.action': 'issue', 'issue.state': 'pending',
      $expr: { $and: [
        { $eq: ['$issue.project', '$head.project'] },
        { $eq: ['$issue.sequence', { $subtract: ['$head.sequence', pending ? 0 : 1] }] },
        pending ? { $ne: ['$issue.actor', '$head.subject'] } : { $or: [memberReply, independentReply] },
      ] },
    } },
    ...activeMember(user._id, 'member'),
    ...join(Project, 'head.project', 'project', { title: 1, owner: 1, leaderMembership: 1 },
      { status: { $in: ['active', 'completed', 'archived'] } }),
    ...(pending ? [
      { $match: { 'project.owner': { $ne: user._id } } },
      ...activeMember('$project.owner', 'leader', true),
    ] : []),
    ...join(Evidence, '_id', 'source', { project: 1, title: 1, evidenceIdStr: 1 }, { contributor: user._id }),
    { $set: { versionId: { $convert: {
      input: '$issue.details.dnaId', to: 'objectId', onError: null, onNull: null,
    } } } },
    ...join(ProjectDNA, 'versionId', 'dna', { project: 1, version: 1, 'content.requirements.id': 1 }),
    { $match: { $expr: { $and: [
      { $eq: ['$source.project', '$head.project'] },
      { $eq: ['$dna.project', '$head.project'] },
      { $or: [
        { $eq: ['$issue.details.requirementId', null] },
        { $in: ['$issue.details.requirementId', '$dna.content.requirements.id'] },
      ] },
    ] } } },
    { $sort: { _id: -1 } },
    { $limit: limit + 1 },
    { $project: {
      _id: 0, evidenceId: { $toString: '$_id' }, projectId: { $toString: '$head.project' },
      projectTitle: '$project.title', title: '$source.title', evidenceIdStr: '$source.evidenceIdStr',
      role: '$issue.details.role', description: '$issue.details.description', workDate: '$issue.details.workDate',
      requirementId: '$issue.details.requirementId', sequence: '$head.sequence', dnaVersion: '$dna.version',
      confirmation: pending ? { $literal: 'pending' } : { $cond: [memberReply, 'member', 'independent'] },
    } },
  ]).option({ maxTimeMS: 5000 });
  const items = rows.slice(0, limit).map(row => item.parse(row));
  return { items, next: rows.length > limit ? items.at(-1).evidenceId : null };
}

export const readContributions = (user, after, project) => read(user, after, false, project);
export const readRequests = (user, after) => read(user, after, true);

const retained = z.object({
  domain: z.enum(['Software', 'Research', 'Design']),
  year: z.string().regex(/^[0-9]{4}$/),
  confirmation: z.enum(['member', 'independent']),
  count: z.number().int().positive().safe(),
}).strict();

// Q3b is separate from project access. The approved domain and two decisions
// belong to the event chain. Never open a former project's DNA, files, evidence
// or workspace to render it. Filter the latest pair *before* checking consent:
// an intervening correction, dispute or reissue must suppress the prior pair.
export async function readRetained(user) {
  const groups = await Attribution.aggregate([
    { $match: { subject: user._id } },
    { $sort: { evidence: -1, sequence: -1 } },
    { $project: {
      evidence: 1, project: 1, subject: 1, actor: 1, action: 1, state: 1, sequence: 1,
      conflictFree: 1, leaderSubject: 1, retain: 1, retainedDomain: 1, 'details.workDate': 1,
    } },
    { $group: { _id: '$evidence', pair: { $firstN: { input: '$$ROOT', n: 2 } } } },
    { $set: { head: { $first: '$pair' }, issue: { $arrayElemAt: ['$pair', 1] } } },
    { $match: {
      'head.state': 'confirmed', 'head.retain': true, 'issue.retain': true,
      'issue.state': 'pending', 'issue.action': 'issue',
      'issue.retainedDomain': { $in: ['Research', 'Design', 'Software'] },
      'issue.details.workDate': /^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}$/,
      'head.actor': { $type: 'objectId' }, 'issue.actor': { $type: 'objectId' },
      'head.project': { $type: 'objectId' }, _id: { $type: 'objectId' },
      $expr: { $and: [
        { $eq: ['$head.project', '$issue.project'] },
        { $eq: ['$head.sequence', { $add: ['$issue.sequence', 1] }] },
        { $or: [
          { $and: [memberReply, { $eq: ['$issue.leaderSubject', false] }, { $eq: ['$head.leaderSubject', false] }] },
          { $and: [independentReply, { $eq: ['$issue.actor', '$head.subject'] }, { $eq: ['$issue.leaderSubject', true] }] },
        ] },
      ] },
    } },
    { $lookup: {
      from: Membership.collection.name, localField: 'head.project', foreignField: 'project',
      pipeline: [{ $match: { user: user._id, status: 'active' } }, { $project: { _id: 1 } }],
      as: 'active',
    } },
    { $match: { 'active.0': { $exists: false } } },
    { $group: {
      _id: {
        domain: '$issue.retainedDomain', year: { $substrBytes: ['$issue.details.workDate', 0, 4] },
        confirmation: { $cond: [memberReply, 'member', 'independent'] },
      },
      count: { $sum: 1 },
    } },
    { $sort: { '_id.year': -1, '_id.domain': 1, '_id.confirmation': 1 } },
    { $project: {
      _id: 0, count: 1, domain: '$_id.domain', year: '$_id.year', confirmation: '$_id.confirmation',
    } },
  ]).option({ maxTimeMS: 5000 });
  return { items: groups.map(group => retained.parse(group)) };
}
