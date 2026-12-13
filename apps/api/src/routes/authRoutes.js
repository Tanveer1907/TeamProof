import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { register, login, logout, me, updateProfile, changePassword, requestRecovery, resetPassword } from '../controllers/authController.js';
import { requireAuth } from '../middleware/auth.js';

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: { error: 'Too many authentication attempts, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const throttle = (limit, keyGenerator) => rateLimit({
  windowMs: 15 * 60 * 1000, limit, ...(keyGenerator ? { keyGenerator } : {}),
  message: { error: 'Too many attempts. Please try again later.' },
  standardHeaders: false, legacyHeaders: false,
});

const account = req => typeof req.body?.email === 'string'
  ? req.body.email.slice(0, 254).trim().toLowerCase() : 'invalid';

export const authRouter = Router();

authRouter.post('/register', authLimiter, register);
authRouter.post('/login', authLimiter, throttle(15, account), login);
authRouter.post('/forgot-password', throttle(30), throttle(5, account), requestRecovery);
authRouter.post('/reset-password', throttle(30), resetPassword);
authRouter.post('/logout', requireAuth, logout);
authRouter.get('/me', requireAuth, me);
authRouter.patch('/profile', requireAuth, updateProfile);
authRouter.post('/change-password', requireAuth, throttle(10, req => String(req.user._id)), changePassword);
