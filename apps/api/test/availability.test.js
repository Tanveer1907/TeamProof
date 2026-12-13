import { it, expect, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { connectDB, closeDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';

afterAll(closeDB);
it('fails readiness during a DB client disconnect, stays live, then verifies the target again', async () => {
  const ready = () => request(app).get('/api/ready');
  expect((await connectDB(testUri)).connection.name).toBe('teamproof_v2_test');
  await ready().expect(200, { ready: true });
  await closeDB();
  await ready().expect(503, { ready: false });
  await request(app).get('/api/health').expect(200);
  expect((await connectDB(testUri)).connection.name).toBe('teamproof_v2_test');
  await ready().expect(200, { ready: true });
});
