import { Router } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { composeBrief } from '../services/contextService.js';
import { requireAuth, authenticatedCommand } from '../middleware/auth.js';
import { dnaContent } from '../models/ProjectDNA.js';
import { dnaAccess, readDna, approveDna } from '../services/dnaService.js';

const objectId = z.string().regex(/^[0-9a-f]{24}$/);
const approval = z.object({
  parentId: objectId.nullable(),
  reason: z.string().trim().min(1).max(300),
  content: dnaContent,
  reviewed: z.literal(true),
}).strict();
const invalid = res => res.status(400).json({ error: 'Invalid Project DNA request' });
const denied = res => res.status(403).json({ error: 'Project DNA access denied' });

export const dnaRouter = Router({ mergeParams: true });

dnaRouter.use(requireAuth, async (req, res, next) => {
  if (!objectId.safeParse(req.params.projectId).success || req.originalUrl.includes('?')) return invalid(res);
  if (['GET', 'HEAD'].includes(req.method) &&
    (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0)) return invalid(res);
  try {
    const access = await dnaAccess(req.params.projectId, req.user._id);
    if (!access) return denied(res);
    res.locals.dna = access;
    next();
  } catch (error) { next(error); }
});

dnaRouter.get('/', async (_req, res, next) => {
  try {
    const { project, canApprove } = res.locals.dna;
    res.json({ canApprove, current: await readDna(project) });
  } catch (error) { next(error); }
});

dnaRouter.post('/', async (req, res, next) => {
  if (!res.locals.dna.canApprove) return denied(res);
  const input = approval.safeParse(req.body);
  if (!req.is('application/json') || !input.success) return invalid(res);
  try {
    const revision = await authenticatedCommand(req, async () => {
      const current = await dnaAccess(req.params.projectId, req.user._id);
      if (!current?.canApprove) return false;
      return approveDna(current, input.data);
    });
    if (revision === false) return denied(res);
    if (!revision) return res.status(409).json({ error: 'Review the latest version before approving.' });
    res.status(201).json({ revision });
  } catch (error) { next(error); }
});

dnaRouter.get('/:version', async (req, res, next) => {
  const { version } = req.params;
  if (!/^[1-9][0-9]*$/.test(version) || !Number.isSafeInteger(Number(version))) return invalid(res);
  try {
    const revision = await readDna(res.locals.dna.project, Number(version));
    if (!revision) return res.status(404).json({ error: 'Version unavailable' });
    res.json({ revision });
  } catch (error) { next(error); }
});

const briefInput = z.discriminatedUnion('purpose', [
  z.object({ revisionId: objectId, purpose: z.literal('brief') }).strict(),
  z.object({ revisionId: objectId, purpose: z.literal('question'), question: z.string().trim().min(1).max(240) }).strict(),
]);
const limitBrief = rateLimit({
  windowMs: 60_000, limit: 30,
  keyGenerator: req => String(req.user._id),
  message: { error: 'Too many requests. Try again in a minute.' },
});

dnaRouter.post('/:version/brief', limitBrief, async (req, res, next) => {
  const { version } = req.params;
  const input = briefInput.safeParse(req.body);
  if (!req.is('application/json') || !input.success || !/^[1-9][0-9]*$/.test(version)
    || !Number.isSafeInteger(Number(version))) return invalid(res);
  try {
    const { project, user } = res.locals.dna;
    const revision = await readDna(project, Number(version));
    if (!revision || revision.id !== input.data.revisionId) {
      return res.status(404).json({ error: 'Version unavailable' });
    }
    const result = await composeBrief(revision, input.data);
    if (!await dnaAccess(project, user)) return denied(res);
    res.json(result);
  } catch (error) { next(error); }
});
