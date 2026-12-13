import mongoose from 'mongoose';
import { readContributions } from './recognitionService.js';
import { Membership } from '../models/Membership.js';
import { Project } from '../models/Project.js';
import { Evidence } from '../models/Evidence.js';

const PAGE_LIMIT = 20;
const ELIGIBLE_PROJECT_STATUSES = ['active', 'completed', 'archived'];

function sanitizeAvatarInitials(avatar) {
  if (typeof avatar !== 'string') return '';
  return /^[A-Za-z]{1,2}$/.test(avatar) ? avatar : '';
}

// A cursor is an exclusive sort boundary, never a resource lookup.
function boundary(field, after) {
  return after ? { [field]: { $lt: new mongoose.Types.ObjectId(after) } } : {};
}

function page(rows, idKey, toItem) {
  const items = rows.slice(0, PAGE_LIMIT).map(toItem);
  return { items, next: rows.length > PAGE_LIMIT ? items.at(-1)[idKey] : null };
}

export async function readProjects(user, after) {
  const rows = await Membership.aggregate([
    { $match: { user: user._id, status: 'active', ...boundary('project', after) } },
    {
      $lookup: {
        from: Project.collection.name,
        localField: 'project',
        foreignField: '_id',
        as: 'projectDoc',
      },
    },
    { $unwind: '$projectDoc' },
    { $match: { 'projectDoc.status': { $in: ELIGIBLE_PROJECT_STATUSES } } },
    { $sort: { 'projectDoc._id': -1 } },
    { $limit: PAGE_LIMIT + 1 },
    {
      $project: {
        _id: 0,
        projectId: '$projectDoc._id',
        title: '$projectDoc.title',
        status: '$projectDoc.status',
        role: { $cond: [
          { $and: [
            { $eq: ['$projectDoc.owner', '$user'] },
            { $ne: ['$role', 'faculty_reviewer'] },
            { $cond: [
              { $ifNull: ['$projectDoc.leaderMembership', false] },
              { $eq: ['$projectDoc.leaderMembership', '$_id'] },
              { $eq: ['$role', 'owner'] },
            ] },
          ] },
          'owner', { $cond: [{ $eq: ['$role', 'owner'] }, 'member', '$role'] },
        ] },
      },
    },
  ]);
  return page(rows, 'projectId', row => ({
    projectId: String(row.projectId),
    title: row.title,
    status: row.status,
    role: row.role,
  }));
}

export async function readEvidence(user, after) {
  const rows = await Evidence.aggregate([
    { $match: { contributor: user._id, ...boundary('_id', after) } },
    {
      $lookup: {
        from: Membership.collection.name,
        let: { projectId: '$project' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$project', '$$projectId'] },
                  { $eq: ['$user', user._id] },
                  { $eq: ['$status', 'active'] },
                ],
              },
            },
          },
          { $limit: 1 },
        ],
        as: 'membershipDoc',
      },
    },
    { $unwind: '$membershipDoc' },
    {
      $lookup: {
        from: Project.collection.name,
        localField: 'project',
        foreignField: '_id',
        as: 'projectDoc',
      },
    },
    { $unwind: '$projectDoc' },
    { $match: { 'projectDoc.status': { $in: ELIGIBLE_PROJECT_STATUSES } } },
    { $sort: { _id: -1 } },
    { $limit: PAGE_LIMIT + 1 },
    {
      $project: {
        _id: 0,
        evidenceId: '$_id',
        projectId: '$projectDoc._id',
        projectTitle: '$projectDoc.title',
        evidenceIdStr: '$evidenceIdStr',
        title: '$title',
        submittedAt: '$submittedAt',
        reviewStatus: '$status',
      },
    },
  ]);
  return page(rows, 'evidenceId', row => ({
    source: 'evidence',
    evidenceId: String(row.evidenceId),
    projectId: String(row.projectId),
    projectTitle: row.projectTitle,
    evidenceIdStr: row.evidenceIdStr,
    title: row.title,
    submittedAt: row.submittedAt ? new Date(row.submittedAt).toISOString() : null,
    reviewStatus: row.reviewStatus,
  }));
}

export async function readMyPassport(user) {
  const [projects, legacyEvidence, contributions] = await Promise.all([
    readProjects(user), readEvidence(user), readContributions(user),
  ]);
  return {
    profile: {
      name: typeof user.name === 'string' ? user.name : '',
      avatar: sanitizeAvatarInitials(user.avatar),
      bio: typeof user.bio === 'string' ? user.bio : '',
      visibility: 'private',
    },
    projects,
    legacyEvidence,
    officialContributions: {
      availability: 'available',
      ...contributions,
    },
  };
}
