import { it, expect, vi } from 'vitest';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { createTransactionalMailer } from '../src/services/transactionalMail.js';
import { createAccountMailer } from '../src/services/recoveryDelivery.js';
import { User } from '../src/models/User.js';

const fixed = Date.UTC(2026, 11, 13, 12);
const config = {
  apiKey: 're_' + randomBytes(24).toString('hex'),
  verifiedDomain: 'sender.invalid', sender: 'accounts@sender.invalid',
};
const account = { userId: randomBytes(12).toString('hex'), email: 'recipient@example.invalid' };
const recovery = () => ({ ...account, kind: 'recovery', token: randomBytes(32).toString('base64url'),
  expiresAt: new Date(fixed + 900000) });
const notification = { ...account, kind: 'password-changed', sessionVersion: 1, changedAt: new Date(fixed) };
const success = () => Response.json({ id: randomUUID() });
const problem = (status, seconds) => new Response('private failure', { status,
  headers: seconds === undefined ? {} : { 'retry-after': String(seconds) } });
function fixture(overrides = {}) {
  const deps = { transport: vi.fn(success), currentRecipient: vi.fn(() => true),
    reserveAttempt: vi.fn(() => true), pause: vi.fn(), now: () => fixed, ...overrides };
  return { ...deps, send: createTransactionalMailer(config, deps) };
}

it('uses one verified sender, one recipient and a provider idempotency key independent of retries', async () => {
  const { send, transport, currentRecipient } = fixture();
  const msg = recovery();
  await expect(send(msg)).resolves.toEqual({ accepted: true });
  const [url, first] = transport.mock.calls[0];
  expect(url).toBe('https://api.resend.com/emails');
  expect(first.method).toBe('POST');
  expect(first.redirect).toBe('error');
  expect(first.headers.Authorization === 'Bearer ' + config.apiKey).toBe(true);
  expect(first.headers['Idempotency-Key']).toMatch(/^teamproof\/[0-9a-f]{64}$/);
  expect(currentRecipient.mock.calls[0][0].recoveryDigest).toBe(createHash('sha256').update(msg.token).digest('hex'));
  const payload = JSON.parse(first.body);
  expect(payload.to).toEqual([account.email]);
  expect(payload.from).toBe(config.sender);
  expect(payload.text.includes(msg.token)).toBe(true);
  expect(payload.text).toContain(msg.expiresAt.toISOString());
  expect(payload.html).toBeUndefined();
  await send(msg);
  await send(recovery());
  const keys = transport.mock.calls.map(([, req]) => req.headers['Idempotency-Key']);
  expect(keys[0]).toBe(keys[1]);
  expect(keys[2]).not.toBe(keys[0]);
});

it('binds the exact open account to recovery and password-change deliveries', async () => {
  const exists = vi.spyOn(User, 'exists').mockImplementation(() => ({ maxTimeMS: async () => ({ _id: account.userId }) }));
  const transport = vi.fn(success);
  try {
    const send = await createAccountMailer(config, { transport, reserveAttempt: () => true });
    const msg = { ...recovery(), expiresAt: new Date(Date.now() + 60000) };
    await send(msg);
    expect(exists.mock.calls[0][0]).toEqual({
      _id: account.userId, email: account.email, closedAt: { $exists: false },
      recoveryDigest: createHash('sha256').update(msg.token).digest('hex'), recoveryExpires: msg.expiresAt,
    });
    const change = { ...notification, changedAt: new Date() };
    await send(change);
    expect(exists.mock.calls[1][0].sessionVersion).toBe(1);
    expect(JSON.parse(transport.mock.calls[1][1].body).text).toContain('previous sessions');
    expect(transport.mock.calls[1][1].body.includes(msg.token)).toBe(false);
    exists.mockReturnValueOnce({ maxTimeMS: async () => null });
    await expect(send(change)).rejects.toThrow('Account mail unavailable');
    expect(transport).toHaveBeenCalledTimes(2);
  } finally { exists.mockRestore(); }
});

it('declines invalid addresses, recipient overrides, unknown expiration and untrusted settings', async () => {
  const { send, transport } = fixture();
  for (const msg of [{ ...recovery(), email: 'bad@example.invalid\r\nBcc: x@example.invalid' },
    { ...recovery(), to: account.email }, { ...recovery(), expiresAt: new Date(fixed) },
    { ...recovery(), expiresAt: new Date(fixed + 900001) }, { ...notification, token: recovery().token }]) {
    await expect(send(msg)).rejects.toThrow('Account mail unavailable');
  }
  expect(transport).not.toHaveBeenCalled();
  const deps = { currentRecipient: () => true, reserveAttempt: () => true, transport };
  expect(() => createTransactionalMailer({ ...config, sender: 'sender@example.invalid' }, deps)).toThrow();
  expect(() => createTransactionalMailer({ ...config, endpoint: 'https://example.invalid/' }, deps)).toThrow();
  expect(() => createTransactionalMailer(config)).toThrow();
});

it('charges each attempt, honors Retry-After and preserves both body and key', async () => {
  const { send, transport, pause, reserveAttempt } = fixture();
  transport.mockReturnValueOnce(problem(429, 2));
  await send(recovery());
  expect(pause).toHaveBeenCalledWith(2000);
  expect(reserveAttempt).toHaveBeenCalledTimes(2);
  const [first, second] = transport.mock.calls.map(([, req]) => req);
  expect(first.body === second.body && first.headers === second.headers).toBe(true);
});

it('rechecks replacement, expiry and shared budgets before a transient retry', async () => {
  for (const stop of ['issuer', 'budget', 'expiry']) {
    let active = true;
    const { send, transport } = fixture({
      currentRecipient: () => stop !== 'issuer' || active,
      reserveAttempt: () => stop !== 'budget' || active,
      now: () => stop === 'expiry' && !active ? fixed + 900000 : fixed,
      pause: () => { active = false; },
    });
    transport.mockReturnValueOnce(problem(503));
    await expect(send(recovery())).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
  }
});

it('fails closed on quota, permanent rejection, redirect and malformed receipts', async () => {
  for (const response of [problem(403), problem(409), problem(429), problem(429, 60), problem(302),
    Response.json({}), Response.json({ id: randomUUID(), data: 'x'.repeat(4096) })]) {
    const { send, transport } = fixture();
    transport.mockReturnValueOnce(response);
    await expect(send(recovery())).rejects.toThrow('Account mail unavailable');
    expect(transport).toHaveBeenCalledTimes(1);
  }
});

it('caps network retries and hides transport exception text', async () => {
  const { send, transport } = fixture();
  transport.mockRejectedValue(new Error('private failure'));
  await expect(send(notification)).rejects.toThrow(/^Account mail unavailable$/);
  expect(transport).toHaveBeenCalledTimes(2);
});

it('terminates even when the injected transport ignores the abort signal', async () => {
  vi.useFakeTimers();
  try {
    const { send, transport } = fixture();
    transport.mockImplementation(() => new Promise(() => {}));
    const pending = expect(send(notification)).rejects.toThrow('Account mail unavailable');
    await vi.advanceTimersByTimeAsync(8100);
    await pending;
    expect(transport.mock.calls.every(([, req]) => req.signal.aborted)).toBe(true);
  } finally { vi.useRealTimers(); }
});
