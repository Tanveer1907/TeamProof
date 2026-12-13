import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Session, sessionIsCurrent } from '../models/Session.js';
import { Project } from '../models/Project.js';
import { projectAccess, projectCommand } from './authority.js';
import { startAssociation } from './githubIdentity.js';
import { openGitHubStore } from './githubStore.js';
import { createGitHubSync } from './githubSync.js';

const denied = () => { throw Object.assign(new Error('GitHub pilot unavailable'), { code: 'denied' }); };
const numeric = value => Number.isSafeInteger(value) && value > 0;

// Server-only composition. The operator supplies the approved lease and one
// dedicated App secret per generation. There is no route or ambient transport.
export async function createGitHubPilot(input, {
  appId, webhookSecret, approved, appJwt, transport, clientId, clientSecret, callback,
}) {
  if (!numeric(appId) || !Buffer.isBuffer(webhookSecret) || webhookSecret.length < 32 ||
      ![approved, appJwt, transport].every(fn => typeof fn === 'function')) denied();
  const secret = Buffer.from(webhookSecret);
  const lease = Object.freeze({ ...input });
  const { projectId, generation, ...binding } = lease;
  const control = await openGitHubStore(lease, { authorize: () => false });
  let worker;

  async function actor(sessionId, leader) {
    if (typeof sessionId !== 'string' || !/^[a-f0-9]{64}$/.test(sessionId)) denied();
    const session = await Session.findOne({ sessionId }).select('user').lean();
    if (!session) denied();
    const userId = String(session.user);
    const [current, access, active, allowed] = await Promise.all([
      sessionIsCurrent(sessionId, userId), projectAccess(projectId, userId),
      Project.exists({ _id: projectId, status: 'active', 'githubConnection.installationId': { $exists: false } }),
      approved(lease),
    ]);
    const member = access?.membership;
    if (!current || !active || allowed !== true || !member ||
        !(leader ? member.role === 'owner' : ['owner', 'member'].includes(member.role))) denied();
    return Object.freeze({ sessionId, userId,
      membershipVersion: [member._id, +member.updatedAt, member.role].join('/') });
  }

  async function authority(sessionId, leader = false) {
    const initial = await actor(sessionId, leader);
    async function authorize(_, userId) {
      if (userId !== undefined && userId !== initial.userId) return false;
      const latest = await actor(sessionId, leader);
      return latest.userId === initial.userId && latest.membershipVersion === initial.membershipVersion;
    }
    const store = await openGitHubStore(lease, { authorize });
    const command = fn => projectCommand(projectId, fn, initial.userId);
    return { initial, store, command };
  }

  async function activate(sessionId) {
    const { store, command } = await authority(sessionId, true);
    return command(store.activate);
  }

  async function sync(sessionId, options) {
    const { initial, store, command } = await authority(sessionId, true);
    if (!await store.authorize(lease)) denied();
    // The worker and cooldown survive retries by the same authenticated actor.
    const stamp = createHash('sha256').update(JSON.stringify(initial)).digest('hex');
    if (!worker || worker.stamp !== stamp) {
      worker?.syncer.revoke();
      const syncer = createGitHubSync(binding, {
        projectId, generation, appJwt, transport, authorize: store.authorize,
        store: { read: store.read, compareAndSwap: (...args) => command(() => store.compareAndSwap(...args)) },
      });
      worker = { stamp, syncer };
    }
    return worker.syncer.sync(options);
  }

  async function beginLink(sessionId) {
    const { initial, store, command } = await authority(sessionId);
    if (!await store.authorize(lease)) denied();
    const startedAt = Date.now();
    const flow = startAssociation(binding, initial, {
      clientId, clientSecret, callback, transport, authorize: () => store.authorize(lease),
    });
    return Object.freeze({
      url: flow.url,
      async finish(returningSession, response) {
        const current = await actor(returningSession, false);
        const verified = await flow.finish(current, response);
        return command(() => store.link(verified, startedAt));
      },
    });
  }

  async function status(sessionId) {
    const { initial, store, command } = await authority(sessionId);
    return command(() => store.projection(initial.userId));
  }

  async function receive({ event, delivery, signature, bytes }) {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 1024 * 1024 ||
        typeof delivery !== 'string' || !/^[a-f0-9-]{36}$/i.test(delivery) ||
        typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/.test(signature)) denied();
    const mac = createHmac('sha256', secret).update(bytes).digest();
    if (!timingSafeEqual(mac, Buffer.from(signature.slice(7), 'hex'))) denied();
    let body;
    try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { denied(); }
    if (!numeric(body?.sender?.id)) denied();
    if (event === 'github_app_authorization' && body.action === 'revoked' &&
        !body.installation && !body.repository && body.sender.type === 'User') {
      const receipt = createHash('sha256').update(delivery).update(mac).digest('hex');
      return control.revokeAccount(body.sender.id, receipt);
    }
    if (body.installation?.id !== binding.installationId || body.installation.app_id !== appId) return false;
    const removed = event === 'installation_repositories' && body.action === 'removed' &&
      Array.isArray(body.repositories_removed) &&
      body.repositories_removed.some(repo => repo?.id === binding.repositoryId);
    const disabled = event === 'installation' && ['deleted', 'suspend'].includes(body.action);
    if (!removed && !disabled) return false;
    const changed = await control.revoke();
    worker?.syncer.revoke();
    return changed;
  }

  return Object.freeze({ activate, sync, status, beginLink, receive });
}
