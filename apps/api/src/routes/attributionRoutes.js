import { Router } from 'express';
import { requireAuth, authenticatedCommand } from '../middleware/auth.js';
import { command } from '../models/Attribution.js';
import { attribution } from '../services/attributionService.js';

export const attributionRouter = Router({ mergeParams: true });
const validId = /^[a-f0-9]{24}$/;
const invalid = res => res.status(400).json({ error: 'Invalid attribution request' });

async function handle(req, res, next) {
  const { projectId: project, evidenceId: evidence } = req.params;
  if (!validId.test(project) || !validId.test(evidence) || req.originalUrl.includes('?')) return invalid(res);
  const cursor = req.params.before;
  if (cursor !== undefined && (!/^[1-9][0-9]*$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) {
    return invalid(res);
  }
  const before = cursor === undefined ? undefined : Number(cursor);
  let input;
  if (req.method === 'POST') {
    const parsed = command.safeParse(req.body);
    if (!req.is('application/json') || !parsed.success) return invalid(res);
    input = parsed.data;
  } else if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
    return invalid(res);
  }
  try {
    const run = () => attribution({ user: req.user, project, evidence, input, before });
    const result = await (input ? authenticatedCommand(req, run) : run());
    res.status(result.status).json(result.body);
  } catch (error) { next(error); }
}

attributionRouter.route('/:evidenceId').get(requireAuth, handle).post(requireAuth, handle);

attributionRouter.get('/:evidenceId/history/:before', requireAuth, handle);
