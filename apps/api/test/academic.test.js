import { expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { app } from '../src/server.js';
import { receiveFile, persistAttachment } from '../src/services/attachment.js';

vi.mock('../src/config/local.js', async original => ({ ...await original(), academic: true }));

const probe = express();
probe.post('/', receiveFile, (req, res) => res.json(req.body));

it('accepts multipart written evidence and links', async () => {
  const data = { text: 'Synthetic work', link: 'https://example.org/work' };
  await request(probe).post('/').field(data).expect(200, data);
});
it('rejects binaries before scanning or persistence', async () => {
  await request(probe).post('/').attach('file', Buffer.from('test'), 'sample.pdf').expect(503);
  await expect(persistAttachment({})).rejects.toMatchObject({ status: 503 });
});
it.each(['forgot-password', 'reset-password'])('disables %s', async path => {
  await request(app).post('/api/v1/auth/' + path).expect(503, /recovery/);
});
it('keeps liveness separate from database readiness and blocks writes', async () => {
  await request(app).get('/api/health').expect(200);
  await request(app).get('/api/ready').expect(503, { ready: false });
  await request(app).post('/api/v1/auth/register').expect(503, /verification/);
  await request(app).post('/api/v1/github/webhook').expect(503, /GitHub/);
});
