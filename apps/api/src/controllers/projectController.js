import { createWorkspace, reserveChange, releaseChange } from '../services/projectMembershipRecovery.js';
import { sessionIsCurrent } from '../models/Session.js';
import { effectiveRole } from '../services/authority.js';
import { Project } from '../models/Project.js';
import { Membership } from '../models/Membership.js';
import { User } from '../models/User.js';
import { createProjectSchema, updateProjectSchema } from '../validators/schemas.js';

export async function listProjects(req, res) {
  try {
    const userId = req.user._id;
    // Find all memberships for this user
    const memberships = await Membership.find({ user: userId, status: 'active' }).populate('project');
    const projects = memberships
      .map(m => m.project)
      .filter(p => Boolean(p));

    res.json({ projects });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list user projects' });
  }
}

export async function createProject(req, res) {
  const parsed = createProjectSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
  try {
    const result = await createWorkspace(req.user, parsed.data, req.get('Idempotency-Key'));
    if (result.error) return res.status(result.status).json({ error: result.error });
    if (!await sessionIsCurrent(req.sessionId, req.user._id)) return res.sendStatus(401);
    return res.status(result.status).json({ project: result.project });
  } catch {
    return res.status(503).json({ error: 'Could not confirm project creation. Refresh your projects before retrying.' });
  }
}

export async function getProject(req, res) {
  try {
    const { projectId } = req.params;
    const project = await Project.findById(projectId).populate('owner', 'name email avatar role');
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }

    res.json({ project });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch project' });
  }
}

export async function updateProject(req, res) {
  try {
    const { projectId } = req.params;
    const parse = updateProjectSchema.safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({ error: parse.error.issues[0].message });
      return;
    }

    const updated = await Project.findByIdAndUpdate(projectId, parse.data, { returnDocument: 'after' });
    res.json({ project: updated });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update project' });
  }
}

export async function getProjectMembers(req, res) {
  try {
    const { projectId } = req.params;
    const members = await Membership.find({ project: projectId, status: 'active' })
      .populate('user', 'name email avatar role')
      .sort({ joinedAt: 1 });

    res.json({ members: members.map(row => ({
      ...row.toObject(), role: effectiveRole(req.projectAuthority, row),
    })) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get members' });
  }
}

export async function addProjectMember(req, res) {
  try {
    const { projectId } = req.params;
    const { email, role = 'member' } = req.body;

    if (typeof email !== 'string' || !['member', 'faculty_reviewer'].includes(role)) {
      return res.status(400).json({ error: 'Invalid member email or role' });
    }
    const targetUser = await User.findOne({ email, closedAt: { $exists: false } });
    if (!targetUser) {
      res.status(404).json({ error: `User with email ${email} not registered in TeamProof.` });
      return;
    }

    if (role === 'faculty_reviewer' && targetUser.role !== 'faculty') {
      return res.status(403).json({ error: 'Reviewer requires an authorized faculty account' });
    }
    const existing = await Membership.findOne({ project: projectId, user: targetUser._id });
    if (existing) {
      if (existing.status === 'active') {
        res.status(409).json({ error: 'User is already an active member of this project.' });
        return;
      }
      if (await Project.exists({ _id: projectId, 'leadership.pending.membership': existing._id })) {
        return res.status(409).json({ error: 'Cancel the outstanding leadership offer before reactivation.' });
      }
    }
    const command = await Project.findById(projectId).select('+commandHolder').lean();
    if (!command?.commandHolder) return res.sendStatus(409);
    const claim = await reserveChange(targetUser, {
      kind: 'join', project: projectId.toLowerCase(), actor: req.user.id, role, holder: command.commandHolder,
    });
    if (!claim) return res.sendStatus(409);
    // One membership write. Leave an uncertain result reserved for offline inspection.
    if (existing) {
      existing.status = 'active';
      existing.role = role;
      await existing.save();
      await releaseChange(targetUser._id, claim);
      return res.json({ message: 'User re-activated in project', membership: existing });
    }
    const membership = await Membership.create({ project: projectId, user: targetUser._id, role, status: 'active' });
    await releaseChange(targetUser._id, claim);
    res.status(201).json({ membership });
  } catch {
    res.status(503).json({ error: 'Could not confirm the membership change. Refresh the roster.' });
  }
}
