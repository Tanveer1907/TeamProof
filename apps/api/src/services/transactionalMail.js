import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

// Construct only from trusted server dependencies. The local application never
// constructs a network transport or discovers provider credentials.
const mailbox = z.string().max(254).email().regex(/^[a-z0-9_.+%-]+@[a-z0-9.-]+$/);
const settings = z.object({
  sender: mailbox,
  verifiedDomain: z.string().min(3).max(253),
  apiKey: z.string().regex(/^re_[a-zA-Z0-9_-]{16,256}$/),
}).strict().refine(value => value.sender.split('@')[1] === value.verifiedDomain);
const identity = { userId: z.string().regex(/^[a-f0-9]{24}$/), email: mailbox };
const event = z.discriminatedUnion('kind', [
  z.object({ ...identity, kind: z.literal('recovery'),
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expiresAt: z.date() }).strict(),
  z.object({ ...identity, kind: z.literal('password-changed'),
    sessionVersion: z.number().int().safe().positive(), changedAt: z.date() }).strict(),
]);
const digest = value => createHash('sha256').update(value).digest('hex');
const receipt = z.object({ id: z.string().uuid() });
const unavailable = () => new Error('Account mail unavailable');
const maxLifetime = 15 * 60 * 1000;

async function responseAccepted(response) {
  if (response.redirected || !response.body) return false;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 4096) return false;
    chunks.push(chunk);
  }
  try { return receipt.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).success; }
  catch { return false; }
}

async function attempt(transport, request, duration) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve(500); }, duration);
  });
  const send = async () => {
    const response = await transport('https://api.resend.com/emails', { ...request, signal: controller.signal });
    if (response.status === 200) return await responseAccepted(response) ? 0 : null;
    await response.body?.cancel();
    if (response.redirected || ![429, 500, 502, 503, 504].includes(response.status)) return null;
    const seconds = response.headers.get('retry-after');
    // Never shorten a provider pause. An unqualified 429 can be a quota stop.
    if (seconds === null) return response.status === 429 ? null : 500;
    return /^[0-5]$/.test(seconds) ? Math.max(500, Number(seconds) * 1000) : null;
  };
  try { return await Promise.race([send().catch(() => 500), timeout]); }
  finally { clearTimeout(timer); }
}

export function createTransactionalMailer(config, { transport, currentRecipient, reserveAttempt,
  now = Date.now, pause = delay } = {}) {
  const parsed = settings.safeParse(config);
  if (!parsed.success || ![transport, currentRecipient, reserveAttempt, now, pause].every(fn => typeof fn === 'function')) {
    throw unavailable();
  }
  const { apiKey, sender } = parsed.data;
  return async input => {
    try {
      const msg = event.parse(input);
      const reset = msg.kind === 'recovery';
      const expires = reset ? msg.expiresAt.getTime() : msg.changedAt.getTime() + maxLifetime;
      if (expires > now() + maxLifetime) throw unavailable();
      const binding = Object.freeze({ userId: msg.userId, email: msg.email, kind: msg.kind,
        ...(reset ? { recoveryDigest: digest(msg.token), recoveryExpires: expires } :
          { sessionVersion: msg.sessionVersion }) });
      const key = 'teamproof/' + digest(JSON.stringify(binding));
      const body = JSON.stringify({
        from: sender, to: [msg.email],
        subject: reset ? 'TeamProof password recovery' : 'Your TeamProof password changed',
        text: reset ? [
          'Enter this code on the TeamProof account recovery page.', msg.token,
          'It expires at ' + msg.expiresAt.toISOString() + '. Never share it.',
          'If you did not request this code, ignore this message.',
        ].join('\n\n') : [
          'Your TeamProof password changed and previous sessions were invalidated.',
          'If you did not make this change, use account recovery and contact your administrator.',
        ].join('\n\n'),
      });
      const request = { method: 'POST', redirect: 'error', body, headers: Object.freeze({
        Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', 'Idempotency-Key': key,
      }) };
      for (let i = 0; i < 2; i++) {
        if (expires <= now() || await reserveAttempt(msg.userId, msg.kind) !== true ||
            await currentRecipient(binding) !== true) throw unavailable();
        const remaining = expires - now();
        if (remaining <= 0) throw unavailable();
        const retry = await attempt(transport, request, Math.min(remaining, 4000));
        if (retry === 0) return { accepted: true };
        if (i || retry === null || now() + retry >= expires) throw unavailable();
        await pause(retry);
      }
    } catch { throw unavailable(); }
  };
}
