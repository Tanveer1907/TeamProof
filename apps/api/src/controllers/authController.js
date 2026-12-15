import { cookieName } from '../config/local.js';
import crypto from 'crypto';
import argon2 from 'argon2';
import { User } from '../models/User.js';
import { Session, sessionIsCurrent } from '../models/Session.js';
import { z } from 'zod';
import { setTimeout as pause } from 'node:timers/promises';
import { deliverRecovery } from '../services/recoveryDelivery.js';
import { registerSchema, loginSchema, updateProfileSchema, changePasswordSchema, emailSchema, newPasswordSchema } from '../validators/schemas.js';

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export async function register(req, res) {
  try {
    const parse = registerSchema.safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({ error: parse.error.issues[0].message });
      return;
    }

    const { name, email, password } = parse.data;

    const existing = await User.findOne({ email });
    if (existing) {
      res.status(409).json({ error: 'An account with this email address already exists.' });
      return;
    }

    const passwordHash = await argon2.hash(password);
    // Public registrations are strictly created as 'student' to prevent privilege escalation
    const user = await User.create({
      name,
      email,
      passwordHash,
      role: 'student',
      avatar: name.split(' ').map(n => n[0]).join('').substring(0, 2).toUpperCase(),
    });

    const sessionId = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

    await Session.create({
      sessionId,
      user: user._id,
      sessionVersion: user.sessionVersion ?? 0,
      expiresAt,
    });

    res.cookie(cookieName, sessionId, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      expires: expiresAt,
      path: '/',
    });

    res.status(201).json({
      message: 'Account registered successfully',
      user: {
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        avatar: user.avatar,
        bio: user.bio,
      },
    });
  } catch (err) {
    console.error('Register error:');
    res.status(500).json({ error: 'Failed to create user account' });
  }
}

export async function login(req, res) {
  try {
    const parse = loginSchema.safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({ error: parse.error.issues[0].message });
      return;
    }

    const { email, password } = parse.data;

    const user = await User.findOne({ email, closedAt: { $exists: false } }).select('+sessionVersion');
    // Spend a password hash on an unknown account too.
    const validPassword = user ? await argon2.verify(user.passwordHash, password)
      : await argon2.hash(password).then(() => false);
    if (!validPassword) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    const sessionId = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

    await Session.create({
      sessionId,
      user: user._id,
      sessionVersion: user.sessionVersion ?? 0,
      expiresAt,
    });
    if (!await sessionIsCurrent(sessionId, user._id)) {
      await Session.deleteOne({ sessionId });
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    res.cookie(cookieName, sessionId, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      expires: expiresAt,
      path: '/',
    });

    res.json({
      message: 'Login successful',
      user: {
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        avatar: user.avatar,
        bio: user.bio,
      },
    });
  } catch (err) {
    console.error('Login error:');
    res.status(500).json({ error: 'Failed to authenticate user' });
  }
}

export async function logout(req, res) {
  try {
    const sessionId = req.cookies?.[cookieName];
    if (sessionId) {
      await Session.deleteOne({ sessionId });
    }
    res.clearCookie(cookieName, { path: '/' });
    res.json({ message: 'Logged out successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to log out' });
  }
}

export async function me(req, res) {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  res.json({
    user: {
      _id: req.user._id,
      name: req.user.name,
      email: req.user.email,
      role: req.user.role,
      avatar: req.user.avatar,
      bio: req.user.bio || '',
      createdAt: req.user.createdAt,
    },
  });
}

export async function updateProfile(req, res) {
  try {
    if (!req.user) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }

    const parse = updateProfileSchema.safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({ error: parse.error.issues[0].message });
      return;
    }

    const { name, bio } = parse.data;
    const avatar = name.split(' ').map(n => n[0]).join('').substring(0, 2).toUpperCase();
    const user = await User.findOneAndUpdate({
      _id: req.user._id, closedAt: { $exists: false }, passwordHash: req.user.passwordHash,
    }, { $set: { name, avatar, ...(bio !== undefined ? { bio } : {}) } }, { returnDocument: 'after', runValidators: true });
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    res.json({
      message: 'Profile updated successfully',
      user: {
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        avatar: user.avatar,
        bio: user.bio,
      },
    });
  } catch (err) {
    console.error('updateProfile error:');
    res.status(500).json({ error: 'Failed to update profile' });
  }
}

export async function changePassword(req, res) {
  try {
    if (!req.user) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }

    const parse = changePasswordSchema.strict().safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({ error: parse.error.issues[0].message });
      return;
    }

    const { currentPassword, newPassword } = parse.data;
    const user = req.user;
    const validCurrent = await argon2.verify(user.passwordHash, currentPassword);
    if (!validCurrent) {
      res.status(400).json({ error: 'Incorrect current password' });
      return;
    }

    if (newPassword === currentPassword) return res.status(400).json({ error: 'Choose a different password.' });
    const changed = await replacePassword({ _id: user._id, passwordHash: user.passwordHash }, newPassword);
    if (!changed) return res.status(409).json({ error: 'Sign in again before changing your password.' });
    res.clearCookie(cookieName, { path: '/' });

    res.json({ message: 'Password changed successfully' });
  } catch (err) {
    console.error('changePassword error:');
    res.status(500).json({ error: 'Failed to change password' });
  }
}

const forgotSchema = z.object({ email: emailSchema }).strict();
const resetSchema = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), newPassword: newPasswordSchema,
}).strict();
const digest = token => crypto.createHash('sha256').update(token).digest('hex');
const invalidCode = { error: 'The recovery code is invalid or expired. Request a new code.' };

// The same single-document write changes the password, consumes any recovery
// credential, and fences all older sessions, including a login already in flight.
async function replacePassword(condition, password) {
  const passwordHash = await argon2.hash(password);
  const changed = await User.findOneAndUpdate({
    ...condition, closedAt: { $exists: false }, ...(condition.recoveryDigest ? { recoveryExpires: { $gt: new Date() } } : {}),
  }, {
    $set: { passwordHash },
    $unset: { recoveryDigest: 1, recoveryExpires: 1 },
    $inc: { sessionVersion: 1 },
  }, { returnDocument: 'after' }).select('_id sessionVersion');
  if (!changed) return false;
  // Only clear prior versions. A login after the transition must survive.
  await Session.deleteMany({ user: changed._id, $or: [
    { sessionVersion: { $exists: false } }, { sessionVersion: { $lt: changed.sessionVersion } },
  ] }).catch(() => console.error('Expired session cleanup unavailable'));
  return true;
}

export async function requestRecovery(req, res, next) {
  const parsed = forgotSchema.safeParse(req.body);
  if (!req.is('application/json') || req.originalUrl.includes('?') || !parsed.success) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }
  const { email } = parsed.data;
  const token = crypto.randomBytes(32).toString('base64url');
  const recoveryDigest = digest(token);
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
  const started = Date.now();
  try {
    const issued = await User.updateOne({ email, closedAt: { $exists: false } }, {
      $set: { recoveryDigest, recoveryExpires: expiresAt },
    }, { timestamps: false });
    const hosted = process.env.NODE_ENV === 'production';
    const respond = async () => {
      await pause(Math.max(0, 180 - (Date.now() - started)));
      res.status(202).json({ message: hosted ? 'If the account exists, check your email.'
        : 'If the account exists, check the local recovery outbox.' });
    };
    // Provider latency must not reveal whether an account exists.
    if (hosted) await respond();
    if (issued.matchedCount) {
      try {
        await deliverRecovery({ email, token, expiresAt });
      } catch {
        await User.updateOne({ email, recoveryDigest }, {
          $unset: { recoveryDigest: 1, recoveryExpires: 1 },
        }, { timestamps: false });
        console.error('Recovery delivery unavailable');
      }
    }
    // Same public response and minimum latency even if the account is absent.
    if (!hosted) await respond();
  } catch (error) { next(error); }
}

export async function resetPassword(req, res, next) {
  const parsed = resetSchema.safeParse(req.body);
  if (!req.is('application/json') || req.originalUrl.includes('?') || !parsed.success) {
    return res.status(400).json({ error: 'Use a valid code and a password of 15 to 256 characters.' });
  }
  try {
    const { token, newPassword } = parsed.data;
    const recoveryDigest = digest(token);
    const account = await User.findOne({ recoveryDigest, recoveryExpires: { $gt: new Date() } })
      .select('_id passwordHash').lean();
    if (!account) return res.status(400).json(invalidCode);
    if (await argon2.verify(account.passwordHash, newPassword)) {
      return res.status(400).json({ error: 'Choose a different password.' });
    }
    if (!await replacePassword({ _id: account._id, recoveryDigest }, newPassword)) {
      return res.status(400).json(invalidCode);
    }
    res.json({ message: 'Password reset. Sign in again on each device.' });
  } catch (error) { next(error); }
}
