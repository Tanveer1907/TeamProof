import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const root = fileURLToPath(new URL('../../../../', import.meta.url)).slice(0, -1);
const runtime = fileURLToPath(new URL('../../../../../TeamProof-2.0-Local', import.meta.url));
const envFile = root + '/.env';
const fixed = {
  MONGODB_URI: 'mongodb://127.0.0.1:27292/teamproof_v2_dev',
  MONGODB_TEST_URI: 'mongodb://127.0.0.1:27292/teamproof_v2_test',
  PORT: '5092',
  CLIENT_URL: 'http://127.0.0.1:5192',
  GITHUB_MODE: 'fixture',
};
const privateKeys = ['GITHUB_WEBHOOK_SECRET', 'FIXTURE_PASSWORD'];
const stop = () => { throw new Error('Unsafe V2 environment. Check local isolation settings.'); };

export function validateEnvironment(config, ambient) {
  for (const [key, value] of Object.entries(fixed)) {
    if (config[key] !== value) stop();
  }
  for (const key of privateKeys) {
    if (!/^[a-f0-9]{64}$/.test(config[key] ?? '')) stop();
  }
  if (config.FIXTURE_PASSWORD === config.GITHUB_WEBHOOK_SECRET) stop();
  for (const key of Object.keys(config)) {
    if (!Object.hasOwn(fixed, key) && !privateKeys.includes(key)) stop();
  }
  for (const key of Object.keys(ambient)) {
    if (/^(MONGODB_|GITHUB_APP_|GITHUB_PRIVATE_KEY|GITHUB_WEBHOOK_|SESSION_SECRET)/.test(key)
      || Object.hasOwn(fixed, key) || privateKeys.includes(key)) {
      if (!Object.hasOwn(config, key) || ambient[key] !== config[key]) stop();
    }
  }
  if (!['development', 'test', undefined].includes(ambient.NODE_ENV)) stop();
  if ((ambient.NODE_ENV === 'test') !== (ambient.VITEST === 'true')) stop();
}

if (!root.endsWith('/TeamProof-2.0') || !lstatSync(envFile).isFile()
  || (lstatSync(envFile).mode & 0o077)) stop();
const config = dotenv.parse(readFileSync(envFile));
validateEnvironment(config, process.env);
export const testing = process.env.NODE_ENV === 'test';
export const dataPath = runtime + '/data';
export const uploadPath = runtime + (testing ? '/test-uploads' : '/uploads');
for (const path of [dataPath, uploadPath]) {
  if (realpathSync(path) !== path || !lstatSync(path).isDirectory()) stop();
}
// The compiled browser harness has a separate fixed loopback origin and its
// own cookie. The dev server and ordinary API tests keep the original URL.
export const origin = testing && process.env.TEAMPROOF_BROWSER_TEST === '1'
  ? 'http://127.0.0.1:5193' : fixed.CLIENT_URL;
export const port = Number(fixed.PORT);
export const cookieName = testing ? 'teamproof_v2_test_session' : 'teamproof_v2_session';
export const fixturePassword = config.FIXTURE_PASSWORD;
export const webhookSecret = config.GITHUB_WEBHOOK_SECRET;
export const testUri = fixed.MONGODB_TEST_URI;

export function approvedUri(uri) {
  validateEnvironment(config, process.env);
  if (testing !== (process.env.NODE_ENV === 'test')) stop();
  const expected = testing ? testUri : fixed.MONGODB_URI;
  if (uri !== undefined && uri !== expected) stop();
  return expected;
}
