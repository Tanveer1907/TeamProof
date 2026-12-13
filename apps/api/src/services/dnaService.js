import { projectAccess } from './authority.js';
import { ProjectDNA, dnaContent } from '../models/ProjectDNA.js';

export async function dnaAccess(project, user) {
  const access = await projectAccess(project, user);
  if (!access) return null;
  return {
    project: access.project._id, title: access.project.title, user, canApprove: access.membership.role === 'owner',
  };
}

function snapshot(doc) {
  return {
    id: String(doc._id),
    version: doc.version,
    parentId: doc.parentId ? String(doc.parentId) : null,
    title: doc.title,
    content: dnaContent.parse(doc.content),
    reason: doc.reason,
    approvedAt: doc.approvedAt,
    approvedBy: String(doc.approvedBy),
  };
}

export async function readDna(project, version) {
  const filter = version === undefined ? { project } : { project, version };
  const doc = await ProjectDNA.findOne(filter).sort({ version: -1 }).lean();
  return doc ? snapshot(doc) : null;
}

export async function approveDna(access, { content, reason, parentId }) {
  if (!access.canApprove) throw new Error('Approval requires an active leader');
  await ProjectDNA.init();
  const current = await readDna(access.project);
  if ((current?.id ?? null) !== parentId) return null;
  try {
    const doc = await ProjectDNA.create({
      project: access.project,
      version: (current?.version ?? 0) + 1,
      parentId,
      title: access.title,
      content,
      reason,
      approvedBy: access.user,
      approvedAt: new Date(),
    });
    return snapshot(doc);
  } catch (error) {
    if (error.code === 11000) return null;
    throw error;
  }
}
