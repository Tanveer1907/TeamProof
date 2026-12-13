import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, authenticatedCommand } from '../middleware/auth.js';
import { sharing } from '../services/sharingService.js';

const id = z.string().regex(/^[a-f0-9]{24}$/);
const version = z.string().regex(/^[a-f0-9]{64}$/);
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('request'), recipient: id, version }).strict(),
  z.object({ action: z.literal('approve'), version }).strict(),
  z.object({ action: z.literal('withdraw'), version }).strict(),
]);

async function handle(req, res, next) {
  const { projectId: project, evidenceId: evidence } = req.params;
  const post = req.method === 'POST';
  const parsed = post ? command.safeParse(req.body) : null;
  if (!id.safeParse(project).success || !id.safeParse(evidence).success || req.originalUrl.includes('?') ||
      (post ? !req.is('application/json') || !parsed.success :
        req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0)) {
    return res.status(400).json({ error: 'Invalid sharing request' });
  }
  try {
    const run = () => sharing({ project, evidence }, req.user._id, req.sessionId, parsed?.data);
    const result = await (post ? authenticatedCommand(req, run) : run());
    res.status(result.status).json(result.body);
  } catch (error) { next(error); }
}

export const sharingRouter = Router({ mergeParams: true });
sharingRouter.route('/:evidenceId').get(requireAuth, handle).post(requireAuth, handle);
