import { mkdir, realpath, lstat, writeFile, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { dataPath, testing } from '../config/local.js';

// A test sink has no HTTP representation. Tests never touch a user's development mailbox.
const messages = new Map();
export function testRecoveryMessage(email) {
  if (!testing) throw new Error('Test transport unavailable');
  return messages.get(email);
}

export async function deliverRecovery(message) {
  const { email, expiresAt } = message;
  const lifetime = Math.max(0, expiresAt.getTime() - Date.now());
  if (testing) {
    messages.set(email, message);
    setTimeout(() => {
      if (messages.get(email) === message) messages.delete(email);
    }, lifetime).unref();
    return;
  }

  if (process.env.NODE_ENV === 'production') {
    const { User } = await import('../models/User.js');
    const user = await User.findOne({ email, closedAt: { $exists: false } }).select('_id').lean();
    if (!user) throw new Error('Account unavailable');
    const mailer = await createAccountMailer({
      apiKey: process.env.RESEND_API_KEY, sender: process.env.RESEND_FROM,
      verifiedDomain: process.env.RESEND_DOMAIN,
    }, {
      transport: fetch,
      reserveAttempt: async () => {
        const budget = User.db.collection('mailbudgets');
        const day = new Date().toISOString().slice(0, 10);
        const result = await budget.updateOne({ _id: day, count: { $not: { $gte: 100 } } },
          { $inc: { count: 1 } }, { upsert: true });
        return result.modifiedCount + result.upsertedCount === 1;
      },
    });
    return mailer({ ...message, userId: String(user._id), kind: 'recovery' });
  }

  // Strictly a single-user local transport. Keep the outbox outside Vite's
  // workspace, uploads and the repository. Never log mail contents or addresses.
  const outbox = join(dirname(dataPath), 'recovery-outbox');
  await mkdir(outbox, { mode: 0o700, recursive: true });
  const dir = await lstat(outbox);
  if (!dir.isDirectory() || await realpath(outbox) !== outbox || (dir.mode & 0o077) ||
      dir.uid !== process.getuid()) throw new Error('Local mailbox unavailable');
  const file = join(outbox, randomUUID() + '.json');
  await writeFile(file, JSON.stringify(message), { mode: 0o600, flag: 'wx' });
  // Restarting the development server may leave expired messages on disk.
  // The atomic reset predicate enforces expiry independently of this timer.
  setTimeout(() => unlink(file).catch(() => {}), lifetime).unref();
}

// A separately approved mail worker can inject the scoped sender, transport
// and atomic attempt budget. Development and Vitest retain the local sinks.
export async function createAccountMailer(config, { transport, reserveAttempt }) {
  const { createTransactionalMailer } = await import('./transactionalMail.js');
  const { User } = await import('../models/User.js');
  return createTransactionalMailer(config, {
    transport, reserveAttempt,
    currentRecipient: async binding => Boolean(await User.exists({
      _id: binding.userId, email: binding.email, closedAt: { $exists: false },
      ...(binding.kind === 'recovery' ? {
        recoveryDigest: binding.recoveryDigest, recoveryExpires: new Date(binding.recoveryExpires),
      } : { sessionVersion: binding.sessionVersion }),
    }).maxTimeMS(1500)),
  });
}
