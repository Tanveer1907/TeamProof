import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { testUri } from '../src/config/local.js';
import { connectDB, closeDB } from '../src/config/db.js';
import { Session } from '../src/models/Session.js';
import { User } from '../src/models/User.js';
import { Project } from '../src/models/Project.js';
import { Membership } from '../src/models/Membership.js';
import { createGitHubPilot } from '../src/services/githubPilot.js';

beforeAll(async () => {
  const db = await connectDB(testUri);
  expect(db.connection.name).toBe('teamproof_v2_test');
});
afterAll(closeDB);

const numeric = () => randomInt(1000000, 100000000000);
async function user() {
  const account = await User.create({ email: randomUUID() + '@example.invalid', name: 'Pilot', passwordHash: randomUUID() });
  const sessionId = randomBytes(32).toString('hex');
  await Session.create({ sessionId, user: account._id, expiresAt: new Date(Date.now() + 300000) });
  return { key: sessionId, id: account._id };
}

async function setup() {
  const [owner, member, outsider] = await Promise.all([user(), user(), user()]);
  const project = await Project.create({ owner: owner.id, title: 'Pilot', description: 'Synthetic' });
  await Membership.create([{ project: project._id, user: owner.id, role: 'owner' },
    { project: project._id, user: member.id, role: 'member' }]);
  const appId = numeric();
  const sender = { id: numeric(), type: 'User' };
  const installation = { id: numeric(), app_id: appId };
  const repo = { id: numeric(), full_name: 'Sandbox/Local' };
  const lease = { projectId: String(project._id), generation: 1, installationId: installation.id,
    repositoryId: repo.id, fullName: repo.full_name };
  const webhookSecret = randomBytes(32);
  const transport = vi.fn(async url => {
    const path = new URL(url).pathname;
    if (path === '/app/installations/' + installation.id + '/access_tokens') return Response.json({
      token: 'mock', expires_at: new Date(Date.now() + 3600000).toISOString(),
      permissions: { contents: 'read', pull_requests: 'read' }, repositories: [repo],
    }, { status: 201 });
    if (path === '/repos/' + repo.full_name) return Response.json(repo);
    if (path.endsWith('/pulls') || path.endsWith('/commits')) return Response.json([]);
    if (path === '/login/oauth/access_token') return Response.json({ access_token: 'ghu_mock', token_type: 'bearer' });
    if (path === '/user') return Response.json(sender);
    if (path === '/user/installations/' + installation.id + '/repositories') {
      return Response.json({ total_count: 1, repositories: [repo] });
    }
    throw new Error('Unexpected transport');
  });
  const pilot = await createGitHubPilot(lease, {
    appId, webhookSecret, approved: () => true, appJwt: () => 'mock', transport,
    clientId: 'synthetic', clientSecret: () => 'mock', callback: 'https://sandbox.invalid/callback',
  });
  const signed = (event = 'installation', fields = { action: 'suspend', installation }) => {
    const bytes = Buffer.from(JSON.stringify({ sender, ...fields }));
    return { event, delivery: randomUUID(), bytes,
      signature: 'sha256=' + createHmac('sha256', webhookSecret).update(bytes).digest('hex') };
  };
  return { owner, member, outsider, pilot, project, signed, installation, repo, transport };
}
const response = flow => ({ state: new URL(flow.url).searchParams.get('state'), code: 'mock' });

it('permits only the current leader to activate and sync and denies former or signed-out members', async () => {
  const { pilot, owner, member, outsider, project, transport, signed } = await setup();
  await expect(pilot.activate(member.key)).rejects.toThrow();
  expect(await pilot.activate(owner.key)).toBe(true);
  await expect(pilot.status(outsider.key)).rejects.toThrow();
  await expect(pilot.sync(member.key)).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
  expect(await pilot.sync(owner.key)).toMatchObject({ revision: 1, changed: true });
  const flow = await pilot.beginLink(member.key);
  await Membership.updateOne({ project: project._id, user: member.id }, { $set: { status: 'left' } });
  await expect(flow.finish(member.key, response(flow))).rejects.toThrow();
  await expect(pilot.status(member.key)).rejects.toThrow();
  await Session.deleteOne({ user: owner.id });
  await expect(pilot.sync(owner.key)).rejects.toThrow();
  expect(await pilot.receive(signed())).toBe(true);
});

it('consumes a verified link, isolates the actor and handles duplicate account revocations', async () => {
  const { pilot, owner, member, signed } = await setup();
  await pilot.activate(owner.key);
  const flow = await pilot.beginLink(member.key);
  expect(await flow.finish(member.key, response(flow))).toBe(true);
  expect(await pilot.status(member.key)).toMatchObject({ linked: true });
  expect(await pilot.status(owner.key)).toMatchObject({ linked: false });
  const pending = await pilot.beginLink(member.key);
  const removal = signed('github_app_authorization', { action: 'revoked' });
  expect(await pilot.receive(removal)).toBe(true);
  expect(await pilot.receive(removal)).toBe(false);
  expect(await pending.finish(member.key, response(pending))).toBe(false);
  expect(await pilot.status(member.key)).toMatchObject({ linked: false });
  expect(await pilot.receive(signed())).toBe(true);
});

it('authenticates exact webhook bytes and matches app, installation and removed repository before revocation', async () => {
  const { pilot, owner, signed, installation, repo, transport } = await setup();
  await pilot.activate(owner.key);
  const event = signed();
  await expect(pilot.receive({ ...event, bytes: Buffer.concat([event.bytes, Buffer.from(' ')]) })).rejects.toThrow();
  expect(await pilot.receive(signed('installation', { action: 'deleted',
    installation: { ...installation, app_id: numeric() } }))).toBe(false);
  const removed = repository => signed('installation_repositories', {
    action: 'removed', installation, repositories_removed: [repository],
  });
  expect(await pilot.receive(removed({ id: numeric() }))).toBe(false);
  const command = removed(repo);
  expect(await pilot.receive(command)).toBe(true);
  expect(await pilot.receive(command)).toBe(false);
  expect(await pilot.activate(owner.key)).toBe(false);
  await expect(pilot.sync(owner.key)).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
});
