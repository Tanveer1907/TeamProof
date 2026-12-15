import { AwsClient } from 'aws4fetch';
import { createHash } from 'node:crypto';
import { maxAttachmentBytes } from './malwareScanner.js';

const unavailable = () => Object.assign(new Error('Evidence storage unavailable'), { status: 503 });

export function createStore(env, transport = fetch) {
  const { R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = env;
  if (!/^[a-f0-9]{32}$/.test(R2_ACCOUNT_ID ?? '') ||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(R2_BUCKET ?? '') ||
      !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) throw unavailable();
  const client = new AwsClient({
    accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY,
    service: 's3', region: 'auto',
  });
  const base = 'https://' + R2_ACCOUNT_ID + '.r2.cloudflarestorage.com/' + R2_BUCKET;
  async function request(method, name, body) {
    const path = name ? '/evidence/' + encodeURIComponent(name) : '';
    const headers = body ? { 'If-None-Match': '*' } : {};
    const signed = await client.sign(base + path, { method, headers, body });
    const response = await transport(signed, { redirect: 'error', signal: AbortSignal.timeout(12000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw unavailable();
    }
    return response;
  }
  return {
    async ready() { await request('HEAD'); },
    async put(name, bytes) {
      const response = await request('PUT', name, bytes);
      await response.body?.cancel();
    },
    async get(name, expectedHash) {
      const response = await request('GET', name);
      const length = Number(response.headers.get('content-length'));
      if (!Number.isInteger(length) || length < 1 || length > maxAttachmentBytes) {
        await response.body?.cancel();
        throw unavailable();
      }
      const buffer = Buffer.alloc(length);
      let offset = 0;
      for await (const chunk of response.body) {
        if (offset + chunk.length > length) throw unavailable();
        buffer.set(chunk, offset);
        offset += chunk.length;
      }
      if (offset !== length || createHash('sha256').update(buffer).digest('hex') !== expectedHash) {
        throw unavailable();
      }
      return buffer;
    },
  };
}

import { academic, productionEnv } from '../config/local.js';
export const storage = productionEnv && !academic ? createStore(process.env) : null;
