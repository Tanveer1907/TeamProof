import { Project } from '../models/Project.js';
import { Membership } from '../models/Membership.js';
import { Evidence } from '../models/Evidence.js';
import { Task } from '../models/Task.js';
import { User } from '../models/User.js';
import { projectAccess } from '../services/authority.js';

// Preserve the legacy response key for clients. Every count describes
// submission status in the returned evidence list. No assessment is inferred.
function summarize(evidence) {
  const distribution = Object.create(null);
  const progress = { total: evidence.length, verified: 0, pending: 0, needsChanges: 0 };
  for (const row of evidence) {
    distribution[row.category] = (distribution[row.category] ?? 0) + 1;
    if (row.status === 'Verified') progress.verified++;
    if (row.status === 'Submitted') progress.pending++;
    if (row.status === 'Needs Changes') progress.needsChanges++;
  }
  return {
    title: 'Evidence summary',
    disclaimer: 'These are submission review statuses. They do not establish authorship, contribution credit or grades.',
    highlights: [
      'Verified submissions · ' + progress.verified,
      'Awaiting review · ' + progress.pending,
      'Changes requested · ' + progress.needsChanges,
    ],
    verificationProgress: progress,
    distribution,
  };
}

export async function getFacultyWorkspace(req, res, next) {
  const { projectId } = req.params;
  const actor = req.user._id;
  const initial = req.projectMembership;
  const denied = () => res.status(403).json({ error: 'Project review access denied' });
  if (initial.role !== 'owner' && !(initial.role === 'faculty_reviewer' && req.user.role === 'faculty')) {
    return denied();
  }
  try {
    const [project, memberships, evidence, tasks] = await Promise.all([
      Project.findById(projectId).select('title owner status').populate('owner', 'name avatar'),
      Membership.find({ project: projectId, status: 'active', role: { $ne: 'faculty_reviewer' } })
        .populate('user', 'name avatar role'),
      Evidence.find({ project: projectId }).select('-externalUrl')
        .populate('contributor', 'name avatar role')
        .populate({ path: 'task', match: { project: projectId }, select: 'taskIdStr title status' })
        .sort({ submittedAt: -1, _id: -1 }),
      Task.find({ project: projectId }).populate('assignee', 'name avatar'),
    ]);
    const current = await projectAccess(projectId, actor);
    if (!project || !current || !current.membership._id.equals(initial._id) ||
      current.membership.role !== initial.role || !current.project.owner.equals(req.projectAuthority.owner) ||
      (initial.role === 'faculty_reviewer' && !await User.exists({ _id: actor, role: 'faculty' }))) return denied();
    res.json({
      project, teamName: project.title,
      students: memberships.map(m => m.user).filter(Boolean),
      evidence, tasks, aiSummary: summarize(evidence),
    });
  } catch (error) { next(error); }
}
