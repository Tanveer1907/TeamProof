import { createHash, randomBytes, sign, timingSafeEqual, KeyObject } from 'node:crypto';
import { boundedBody, scopeSchema } from './githubReadOnly.js';

const rejected = () => new Error('GitHub identity unavailable');
const hash = value => createHash('sha256').update(value).digest();
const client = value => typeof value === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(value);
const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url');

// Receive a server-owned V2 KeyObject. Never search the environment or filesystem.
export function createAppSigner({ clientId, key, now = Date.now }) {
  if (!client(clientId) || !(key instanceof KeyObject) || key.type !== 'private' ||
      key.asymmetricKeyType !== 'rsa' || !(key.asymmetricKeyDetails?.modulusLength >= 2048)) throw rejected();
  return () => {
    const seconds = Math.floor(now() / 1000);
    const message = encode({ alg: 'RS256', typ: 'JWT' }) + '.' +
      encode({ iat: seconds - 60, exp: seconds + 480, iss: clientId });
    return message + '.' + sign('RSA-SHA256', Buffer.from(message), key).toString('base64url');
  };
}

// One flow per signed-in actor, session and membership version. The trusted
// caller must set these from server state on both sides of the redirect.
function stamp({ userId, sessionId, membershipVersion }) {
  if (![userId, sessionId, membershipVersion].every(value => typeof value === 'string' &&
      value.length > 0 && value.length <= 256)) throw rejected();
  return hash(JSON.stringify([userId, sessionId, membershipVersion]));
}

export function startAssociation(binding, session, {
  clientId, callback, clientSecret, authorize, transport, now = Date.now,
}) {
  const scope = Object.freeze(scopeSchema.parse(binding));
  const redirect = new URL(callback);
  if (!client(clientId) || redirect.protocol !== 'https:' || redirect.search || redirect.hash ||
      redirect.username || redirect.password || ![clientSecret, authorize, transport].every(f => typeof f === 'function')) {
    throw rejected();
  }
  const actor = stamp(session);
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const expires = now() + 300000;
  const request = new URL('https://github.com/login/oauth/authorize');
  request.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirect.href, state, code_challenge_method: 'S256',
    code_challenge: hash(verifier).toString('base64url'),
  });
  let consumed = false;
  async function finish(current, response) {
    if (consumed) throw rejected();
    consumed = true;
    try {
      if (typeof response.state !== 'string' || response.state.length !== state.length ||
          !timingSafeEqual(hash(response.state), hash(state)) || !timingSafeEqual(actor, stamp(current)) ||
          typeof response.code !== 'string' || !/^[a-zA-Z0-9._-]{1,256}$/.test(response.code)) throw rejected();
      const signal = AbortSignal.timeout(15000);
      const check = async () => {
        if (now() >= expires || await authorize(scope, current) !== true || now() >= expires) throw rejected();
        signal.throwIfAborted();
      };
      async function read(url, init) {
        await check();
        const res = await transport(url, { ...init, signal, redirect: 'error' });
        if (res.redirected || res.status !== 200) {
          await res.body?.cancel();
          throw rejected();
        }
        return JSON.parse(await boundedBody(res, 1024 * 1024));
      }
      await check();
      const secret = await clientSecret();
      if (typeof secret !== 'string' || !secret) throw rejected();
      const grant = await read('https://github.com/login/oauth/access_token', {
        method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId, client_secret: secret, code: response.code,
          code_verifier: verifier, redirect_uri: redirect.href,
        }).toString(),
      });
      if (typeof grant.access_token !== 'string' || !/^ghu_[a-zA-Z0-9_.-]{1,1024}$/.test(grant.access_token) ||
          grant.token_type?.toLowerCase() !== 'bearer') throw rejected();
      const init = { method: 'GET', headers: {
        Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + grant.access_token,
        'X-GitHub-Api-Version': '2026-03-10', 'User-Agent': 'TeamProof-V2',
      } };
      const person = await read('https://api.github.com/user', init);
      if (person.type !== 'User' || !Number.isSafeInteger(person.id) || person.id <= 0) throw rejected();
      const access = await read('https://api.github.com/user/installations/' +
        scope.installationId + '/repositories?per_page=10', init);
      // Dedicated pilot installation must be limited to this one repository.
      const repo = access.repositories?.[0];
      if (access.total_count !== 1 || access.repositories?.length !== 1 ||
          repo?.id !== scope.repositoryId || repo.full_name.toLowerCase() !== scope.fullName.toLowerCase()) throw rejected();
      await check();
      return { userId: current.userId, githubUserId: person.id, installationId: scope.installationId,
        repositoryId: scope.repositoryId, verifiedAt: new Date(now()).toISOString() };
    } catch { throw rejected(); }
  }
  return Object.freeze({ url: request.href, finish });
}
