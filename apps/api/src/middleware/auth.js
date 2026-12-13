import { cookieName } from '../config/local.js';
import { Session } from '../models/Session.js';
import { User } from '../models/User.js';
import { projectAccess, projectCommand } from '../services/authority.js';

/**
 * Enforces authentication strictly based on secure HTTP-only cookies.
 * Removed legacy header fallback to eliminate token theft vectors.
 */
export async function requireAuth(req, res, next) {
  try {
    const sessionId = req.cookies?.[cookieName];
    if (typeof sessionId !== 'string' || !/^[a-f0-9]{64}$/.test(sessionId)) {
      res.status(401).json({ error: 'Authentication required. Please log in.' });
      return;
    }

    const session = await Session.findOne({ sessionId });
    if (!session || session.expiresAt <= new Date()) {
      if (session) await Session.deleteOne({ _id: session._id });
      res.clearCookie(cookieName, { path: '/' });
      res.status(401).json({ error: 'Session expired or invalid. Please log in again.' });
      return;
    }

    const user = await User.findOne({ _id: session.user, closedAt: { $exists: false } }).select('+sessionVersion');
    if (!user || session.sessionVersion !== (user.sessionVersion ?? 0)) {
      res.status(401).json({ error: 'Session expired or invalid. Please log in again.' });
      return;
    }

    req.user = user;
    req.sessionId = sessionId;
    next();
  } catch (err) {
    console.error('requireAuth error:');
    res.status(500).json({ error: 'Internal authentication error' });
  }
}

/**
 * Enforces project-level authorization based on active project memberships and permitted roles.
 */
async function authorize(req, res, roles, proceed) {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  const { projectId } = req.params;
  if (!/^[a-f0-9]{24}$/i.test(projectId)) return res.status(400).json({ error: 'Invalid project ID' });
  const access = await projectAccess(projectId, req.user._id);
  if (!access) return res.status(403).json({ error: 'You are not an authorized member of this project.' });
  if (roles?.length && !roles.includes(access.membership.role)) {
    return res.status(403).json({ error: `Permission denied. Requires one of: ${roles.join(', ')}` });
  }
  req.projectMembership = access.membership;
  req.projectAuthority = access.project;
  return proceed();
}

export function requireProjectMember(allowedRoles) {
  return (req, res, next) => authorize(req, res, allowedRoles, next).catch(next);
}

// Admission may predate contention, a logout, a role change or an upload.
// Refresh both the session and actor before each command's authorization.
export function authenticatedCommand(req, operation) {
  const actor = req.user._id;
  return projectCommand(req.params.projectId, async () => {
    const [valid, current] = await Promise.all([
      Session.findOne({ sessionId: req.sessionId, user: actor, expiresAt: { $gt: new Date() } }),
      User.findOne({ _id: actor, closedAt: { $exists: false } }).select('+sessionVersion'),
    ]);
    if (!valid || !current || valid.sessionVersion !== (current.sessionVersion ?? 0) || req.aborted || req.socket.destroyed) {
      throw Object.assign(new Error('Session unavailable'), { status: 401 });
    }
    req.user = current;
    return operation();
  }, actor);
}

export function memberCommand(controller, roles) {
  return (req, res, next) => authenticatedCommand(req, () =>
    authorize(req, res, roles, () => controller(req, res, next))).catch(next);
}

export const ownerCommand = controller => memberCommand(controller, ['owner']);
