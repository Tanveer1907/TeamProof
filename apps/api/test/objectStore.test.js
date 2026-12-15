import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createStore } from '../src/services/objectStore.js';

it('reads signed evidence after client restart and rejects tampering and oversize data', async () => {
  const env = {
    R2_ACCOUNT_ID: '0'.repeat(32), R2_BUCKET: 'fixture',
    R2_ACCESS_KEY_ID: 'fixture', R2_SECRET_ACCESS_KEY: 'fixture',
  };
  let stored;
  const transport = async request => {
    expect(request.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 /);
    if (request.method === 'PUT') {
      expect(request.headers.get('if-none-match')).toBe('*');
      stored = Buffer.from(await request.arrayBuffer());
      return new Response();
    }
    return new Response(stored, { headers: { 'content-length': String(stored.length) } });
  };
  const bytes = Buffer.alloc(10 * 1024 * 1024, 42);
  const hash = createHash('sha256').update(bytes).digest('hex');
  await createStore(env, transport).put('123.pdf', bytes);
  const reader = createStore(env, transport);
  expect((await reader.get('123.pdf', hash)).equals(bytes)).toBe(true);
  stored[0]++;
  await expect(reader.get('123.pdf', hash)).rejects.toThrow();
  stored = Buffer.alloc(bytes.length + 1);
  await expect(reader.get('123.pdf', hash)).rejects.toThrow();
});
