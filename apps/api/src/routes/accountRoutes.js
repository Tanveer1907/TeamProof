import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import { requireAuth } from '../middleware/auth.js';
import { User } from '../models/User.js';
import { Session, sessionIsCurrent } from '../models/Session.js';
import { Membership } from '../models/Membership.js';
import { Project } from '../models/Project.js';
import { readRetained } from '../services/recognitionService.js';
import { cookieName } from '../config/local.js';

const password = z.string().min(1).max(256);
const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('export'), password }).strict(),
  z.object({ action: z.literal('delete'), password, confirm: z.literal('DELETE') }).strict(),
]);
export const accountRouter = Router();
accountRouter.post('/', requireAuth, rateLimit({
  windowMs: 900000, limit: 8, keyGenerator: req => String(req.user._id),
}), async (req, res, next) => {
  const parsed = input.safeParse(req.body);
  if (req.originalUrl.includes('?') || !req.is('application/json') || !parsed.success) {
    return res.status(400).json({ error: 'Invalid request' });
  }
  try {
    const user = req.user;
    const id = user._id;
    if (!await argon2.verify(user.passwordHash, parsed.data.password) ||
        !await sessionIsCurrent(req.sessionId, id)) return res.status(403).json({ error: 'Check your password.' });
    if (parsed.data.action === 'export') {
      // This is the user's own profile, never another party's workspace records.
      const { name, email, bio, createdAt, role } = user;
      const { items } = await readRetained(user);
      if (!await sessionIsCurrent(req.sessionId, id)) return res.sendStatus(401);
      return res.json({ generatedAt: new Date(), profile: { name, email, bio, createdAt, role }, retained: items });
    }
    const state = await User.findOne({ _id: id, membershipWrite: { $exists: false } })
      .select('+membershipRevision').lean();
    if (!state) return res.sendStatus(409);
    if (await Project.exists({ owner: id }) || await Membership.exists({ user: id, status: { $ne: 'left' } })) {
      return res.status(409).json({ error: 'Transfer leadership and end active project memberships before deleting your account.' });
    }
    // Erase profile and credentials in one conditional update. Preserve a
    // non-authenticating reference for historical decisions and disputes.
    const changed = await User.updateOne({ _id: id, membershipWrite: { $exists: false },
      membershipRevision: state.membershipRevision ?? { $exists: false }, passwordHash: user.passwordHash, closedAt: { $exists: false } }, {
      $set: { name: 'Deleted account', email: randomUUID() + '@deleted.invalid', bio: '', avatar: '',
        emailVerified: false, passwordHash: 'disabled', closedAt: new Date(), role: 'student' },
      $unset: { recoveryDigest: 1, recoveryExpires: 1 }, $inc: { sessionVersion: 1 },
    });
    if (!changed.modifiedCount) return res.sendStatus(409);
    await Session.deleteMany({ user: id }).catch(() => console.error('Closed session cleanup required'));
    res.clearCookie(cookieName, { path: '/' });
    res.sendStatus(204);
  } catch (err) { next(err); }
});
