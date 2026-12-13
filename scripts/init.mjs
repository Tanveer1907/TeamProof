import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const template = readFileSync('.env.example', 'utf8');
const config = template.replace(/^(GITHUB_WEBHOOK_SECRET|FIXTURE_PASSWORD)=$/gm,
  (_, key) => key + '=' + randomBytes(32).toString('hex'));
writeFileSync('.env', config, { flag: 'wx', mode: 0o600 });
