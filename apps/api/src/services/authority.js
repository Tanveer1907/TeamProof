import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { Project } from '../models/Project.js';
import { Membership } from '../models/Membership.js';

// The Project document is the only switch for leadership. Legacy projects must
// also have an active owner row. A transfer binds the accepted membership ID.
export function effectiveRole(project, member) {
  if (!project || member?.status !== 'active') return null;
  const account = member.user?._id ?? member.user;
  const matches = project.owner?.equals(account) &&
    (project.leaderMembership ? project.leaderMembership.equals(member._id) : member.role === 'owner');
  if (matches && member.role !== 'faculty_reviewer') return 'owner';
  return member.role === 'faculty_reviewer' ? 'faculty_reviewer' : 'member';
}

export async function projectAccess(projectId, user) {
  const membership = await Membership.findOne({ project: projectId, user, status: 'active' }).lean();
  if (!membership) return null;
  const project = await Project.findById(projectId).select('owner title leaderMembership').lean();
  if (!project) return null;
  return { project, membership: { ...membership, role: effectiveRole(project, membership) } };
}

// A durable, non-expiring claim on the existing project. Never steal a timed-out
// claim. A paused writer could otherwise resume after leadership had changed.
const reject = status => Object.assign(new Error('Project command unavailable'), { status });
async function exclusive(key, operation) {
  const token = randomUUID();
  for (let attempt = 0; attempt <= 25; attempt++) {
    const result = await Project.updateOne(
      { _id: key, commandHolder: { $exists: false } },
      { $set: { commandHolder: token, commandStartedAt: new Date() } },
      { timestamps: false },
    );
    if (result.modifiedCount === 1) {
      try { return await operation(); }
      finally {
        const release = await Project.updateOne(
          { _id: key, commandHolder: token },
          { $unset: { commandHolder: 1, commandStartedAt: 1 } },
          { timestamps: false },
        );
        if (release.modifiedCount !== 1) throw reject(503);
      }
    }
    if (!attempt && !await Project.exists({ _id: key })) throw reject(403);
    if (attempt < 25) await pause(10);
  }
  throw reject(503);
}

// No local queue. Every contender has its own finite retry budget.
export async function projectCommand(project, operation, actor) {
  const key = String(project).toLowerCase();
  if (!/^[a-f0-9]{24}$/.test(key)) throw reject(400);
  if (actor && !await Membership.exists({ project: key, user: actor, status: 'active' })) throw reject(403);
  return exclusive(key, operation);
}
