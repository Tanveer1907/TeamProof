import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { privateReport } from '../services/reportService.js';

const id = z.string().regex(/^[a-f0-9]{24}$/);
const ordinal = z.number().int().positive().safe();
const common = { projectId: id, version: z.string().regex(/^[a-f0-9]{64}$/).optional() };
const selection = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('contribution'), evidenceId: id, sequence: ordinal }).strict(),
  z.object({ ...common, kind: z.literal('faculty'), target: z.union([id, z.literal('team')]), revision: ordinal }).strict(),
  z.object({ ...common, kind: z.literal('progress') }).strict(),
]);

export const reportRouter = Router();

// Keep target identifiers and assessment context out of URLs and access logs.
reportRouter.post('/', requireAuth, async (req, res, next) => {
  const parsed = selection.safeParse(req.body);
  // Every permitted value is a scalar without colons. Extra separators imply
  // duplicate keys silently collapsed by JSON.parse or a nested structure.
  if (!req.is('application/json') || req.originalUrl.includes('?') || !parsed.success ||
      !req.rawBody || req.rawBody.length > 1024 ||
      req.rawBody.toString('utf8').split(':').length !== Object.keys(parsed.data).length + 1) {
    return res.status(400).json({ error: 'Invalid report request' });
  }
  try {
    const result = await privateReport(req.user._id, req.sessionId, parsed.data);
    res.status(result.status).json(result.body);
  } catch (error) { next(error); }
});
