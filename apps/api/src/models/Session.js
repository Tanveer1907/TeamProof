import { createHash } from 'node:crypto';
import mongoose, { Schema } from 'mongoose';
import { User } from './User.js';

const SessionSchema = new Schema(
  {
    // Transform both newly issued credentials and equality lookups. The
    // prefixed stored digest is never accepted as an incoming session cookie.
    sessionId: { type: String, required: true, unique: true, index: true, select: false,
      set: raw => 'sha256:' + createHash('sha256').update(raw).digest('hex') },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    sessionVersion: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true, index: { expires: '0s' } },
  },
  { timestamps: true }
);

SessionSchema.index({ user: 1, sessionVersion: 1 });

export const Session = mongoose.model('Session', SessionSchema);

// Recheck at the delivery boundary after potentially long reads or model calls.
export async function sessionIsCurrent(sessionId, user) {
  const [session, account] = await Promise.all([
    Session.findOne({ sessionId, user }).select('expiresAt sessionVersion').lean(),
    User.findOne({ _id: user, closedAt: { $exists: false } }).select('_id sessionVersion').lean(),
  ]);
  return Boolean(account && session && session.expiresAt > new Date() &&
    (session.sessionVersion ?? 0) === (account.sessionVersion ?? 0));
}
