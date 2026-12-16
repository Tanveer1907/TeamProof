import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const root = fileURLToPath(new URL('../../../../', import.meta.url)).slice(0, -1);
const externalRuntime = fileURLToPath(new URL('../../../../../TeamProof-2.0-Local', import.meta.url)).slice(0, -1);
const runtime = existsSync(externalRuntime) ? externalRuntime : root + '/.local/v2-runtime';
const envFile = existsSync(root + '/.env.v2') ? root + '/.env.v2' : root + '/.env';
const fixed = {
  MONGODB_URI: 'mongodb://127.0.0.1:27292/teamproof_v2_dev',
  MONGODB_TEST_URI: 'mongodb://127.0.0.1:27292/teamproof_v2_test',
  PORT: '5092',
  CLIENT_URL: 'http://127.0.0.1:5192',
};
const privateKeys = ['GITHUB_WEBHOOK_SECRET', 'FIXTURE_PASSWORD'];
const liveGitHubKeys = ['GITHUB_APP_ID', 'GITHUB_APP_SLUG', 'GITHUB_PRIVATE_KEY', 'GITHUB_CLIENT_ID', 'GITHUB_CALLBACK_URL'];
const stop = () => { throw new Error('Unsafe V2 environment. Check local isolation settings.'); };

export function validateEnvironment(config, ambient) {
  for (const [key, value] of Object.entries(fixed)) {
    if (key === 'MONGODB_URI' && config.MONGODB_URI === undefined) continue;
    if (config[key] !== value) stop();
  }
  const mode = config.GITHUB_MODE;
  if (mode !== 'fixture' && mode !== 'live') stop();
  if (!/^[a-f0-9]{64}$/.test(config.FIXTURE_PASSWORD ?? '')) stop();
  if (mode === 'fixture') {
    if (!/^[a-f0-9]{64}$/.test(config.GITHUB_WEBHOOK_SECRET ?? '')) stop();
    if (liveGitHubKeys.some(key => Object.hasOwn(config, key))) stop();
  } else {
    if (!/^\d{1,20}$/.test(config.GITHUB_APP_ID ?? '')) stop();
    if (!/^[a-z0-9-]+$/i.test(config.GITHUB_APP_SLUG ?? '')) stop();
    if (typeof config.GITHUB_PRIVATE_KEY !== 'string' || !config.GITHUB_PRIVATE_KEY.trim()) stop();
    if (typeof config.GITHUB_WEBHOOK_SECRET !== 'string' || config.GITHUB_WEBHOOK_SECRET.trim().length < 16) stop();
    if (config.GITHUB_CALLBACK_URL) {
      try { new URL(config.GITHUB_CALLBACK_URL); } catch { stop(); }
    }
  }
  if (config.FIXTURE_PASSWORD === config.GITHUB_WEBHOOK_SECRET) stop();
  for (const key of Object.keys(config)) {
    if (!Object.hasOwn(fixed, key) && key !== 'GITHUB_MODE' && !privateKeys.includes(key) && !liveGitHubKeys.includes(key)) stop();
  }
  for (const key of Object.keys(ambient)) {
    if (/^(MONGODB_|GITHUB_APP_|GITHUB_PRIVATE_KEY|GITHUB_WEBHOOK_|SESSION_SECRET)/.test(key)
      || Object.hasOwn(fixed, key) || key === 'GITHUB_MODE' || privateKeys.includes(key)) {
      if (!Object.hasOwn(config, key) || ambient[key] !== config[key]) stop();
    }
  }
  if (!['development', 'production', 'test', undefined].includes(ambient.NODE_ENV)) stop();
  if ((ambient.NODE_ENV === 'test') !== (ambient.VITEST === 'true')) stop();
}

const validRoot = root.endsWith('/TeamProof-2.0') || root.endsWith('/TeamProof');
export const productionEnv = process.env.NODE_ENV === 'production';
export const academic = productionEnv && process.env.DEPLOYMENT_PROFILE === 'academic';
if (productionEnv && !['full', 'academic'].includes(process.env.DEPLOYMENT_PROFILE ?? 'full')) stop();
let config;
if (productionEnv) {
  config = {
    PORT: process.env.PORT || '5092',
    CLIENT_URL: process.env.CLIENT_URL || '',
    GITHUB_MODE: process.env.GITHUB_MODE || 'fixture',
    GITHUB_APP_ID: process.env.GITHUB_APP_ID || '',
    GITHUB_APP_SLUG: process.env.GITHUB_APP_SLUG || '',
    GITHUB_PRIVATE_KEY: process.env.GITHUB_PRIVATE_KEY || '',
    GITHUB_WEBHOOK_SECRET: process.env.GITHUB_WEBHOOK_SECRET || '',
    GITHUB_CLIENT_ID: process.env.GITHUB_CLIENT_ID || '',
    GITHUB_CALLBACK_URL: process.env.GITHUB_CALLBACK_URL || '',
  };
  if (process.env.VITEST || process.env.MONGODB_TEST_URI || process.env.FIXTURE_PASSWORD ||
      !/^\d{1,5}$/.test(process.env.PORT ?? '') || +config.PORT < 1 || +config.PORT > 65535 ||
      !/^https:\/\//.test(config.CLIENT_URL) ||
      (!(academic && config.GITHUB_MODE === 'disabled') && (config.GITHUB_MODE !== 'live' ||
      !/^[1-9]\d*$/.test(config.GITHUB_APP_ID) || !/^[a-z0-9-]+$/.test(config.GITHUB_APP_SLUG) ||
      !config.GITHUB_PRIVATE_KEY || config.GITHUB_WEBHOOK_SECRET.trim().length < 16 ||
      !/^[a-f0-9]{24}$/.test(process.env.GITHUB_PROJECT_ID ?? '') ||
      ![process.env.GITHUB_INSTALLATION_ID, process.env.GITHUB_REPOSITORY_ID].every(
        value => Number.isSafeInteger(Number(value)) && Number(value) > 0))) ||
      (!academic && (!process.env.RESEND_FROM || !process.env.RESEND_API_KEY || !process.env.RESEND_DOMAIN))) stop();
  try { if (new URL(config.CLIENT_URL).origin !== config.CLIENT_URL) stop(); } catch { stop(); }
} else {
  if (!validRoot || !lstatSync(envFile).isFile()
    || (lstatSync(envFile).mode & 0o077)) stop();
  config = dotenv.parse(readFileSync(envFile));
  validateEnvironment(config, process.env);
}
export const testing = process.env.NODE_ENV === 'test';
export const dataPath = runtime + '/data';
export const uploadPath = productionEnv ? '/run/teamproof/uploads' : runtime + (testing ? '/test-uploads' : '/uploads');
for (const path of productionEnv ? [] : [dataPath, uploadPath]) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (realpathSync(path) !== path || !lstatSync(path).isDirectory()) stop();
}
// The compiled browser harness has a separate fixed loopback origin and its
// own cookie. The dev server and ordinary API tests keep the original URL.
export const origin = testing && process.env.TEAMPROOF_BROWSER_TEST === '1'
  ? 'http://127.0.0.1:5193' : (config.CLIENT_URL || fixed.CLIENT_URL);
export const port = Number(config.PORT || fixed.PORT);
export const cookieName = testing ? 'teamproof_v2_test_session' : 'teamproof_v2_session';
export const fixturePassword = config.FIXTURE_PASSWORD;
export const webhookSecret = config.GITHUB_WEBHOOK_SECRET;
export const testUri = fixed.MONGODB_TEST_URI;
export const githubMode = testing ? 'fixture' : config.GITHUB_MODE;
// Only a separate, explicit production opt-in can allow live deliveries.
export const githubWebhookEnabled = productionEnv && process.env.GITHUB_WEBHOOK_ENABLED === 'true';
export const githubLive = !testing && config.GITHUB_MODE === 'live';
export const githubConfig = githubLive
  ? Object.freeze({
      appId: config.GITHUB_APP_ID,
      appSlug: config.GITHUB_APP_SLUG,
      privateKey: config.GITHUB_PRIVATE_KEY,
      clientId: config.GITHUB_CLIENT_ID || '',
      callbackUrl: config.GITHUB_CALLBACK_URL || '',
    })
  : Object.freeze({});

export function approvedUri(uri) {
  validateEnvironment(config, process.env);
  if (!testing || testing !== (process.env.NODE_ENV === 'test')) stop();
  if (uri !== undefined && uri !== testUri) stop();
  return testUri;
}

const atlasStop = (reason) => { throw new Error(`Unsafe V2 Atlas target: ${reason}`); };

export function validateAtlasV2Uri(uri) {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    atlasStop('Atlas connections are disabled during tests.');
  }
  if (typeof uri !== 'string' || !uri.trim()) atlasStop('MONGODB_URI missing.');
  const trimmed = uri.trim();
  const hasTls = trimmed.startsWith('mongodb+srv://') || /[?&](tls|ssl)=true(?:&|$)/i.test(trimmed);
  if (!hasTls) atlasStop('TLS is required for Atlas V2.');
  const dbName = trimmed.split('?')[0].replace(/\/+$/, '').split('/').at(-1);
  if (dbName !== 'teamproof_v2') {
    atlasStop(`Database must strictly be "teamproof_v2", got "${dbName || '(none)'}".`);
  }
  return trimmed;
}

export function resolveAtlasV2Uri() {
  if (productionEnv) {
    const uri = validateAtlasV2Uri(process.env.MONGODB_URI);
    const target = new URL(uri);
    if (academic && (target.hostname !== 'teamproof-cluster.hwyixda.mongodb.net' ||
        target.username !== 'kartikya_teamproof')) stop();
    if (!/^[a-z0-9.-]+\.mongodb\.net$/i.test(process.env.ATLAS_HOST ?? '') ||
        target.protocol !== 'mongodb+srv:' || target.hostname !== process.env.ATLAS_HOST ||
        target.pathname !== '/teamproof_v2' || target.port || target.hash ||
        !target.username || !target.password) stop();
    const options = new Set(['retryWrites', 'w', 'appName', 'authSource', 'readPreference']);
    for (const name of target.searchParams.keys()) if (!options.has(name)) stop();
    return uri;
  }
  const atlasFile = root + '/.env.v2.atlas';
  if (existsSync(atlasFile)) {
    if (!lstatSync(atlasFile).isFile() || (lstatSync(atlasFile).mode & 0o077)) {
      atlasStop('Insecure .env.v2.atlas (must be mode 0600).');
    }
    const atlasConfig = dotenv.parse(readFileSync(atlasFile));
    return validateAtlasV2Uri(atlasConfig.MONGODB_URI);
  }
  if (process.env.MONGODB_URI) {
    return validateAtlasV2Uri(process.env.MONGODB_URI);
  }
  atlasStop('Missing .env.v2.atlas or MONGODB_URI for Atlas teamproof_v2.');
}
