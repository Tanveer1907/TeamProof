import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, authenticatedCommand } from '../middleware/auth.js';
import { leadership } from '../services/leadershipService.js';

export const leadershipRouter = Router({ mergeParams: true });
const id = z.string().regex(/^[0-9a-f]{24}$/);
const expectedRevision = z.number().int().nonnegative().safe();
const command = z.union([
  z.object({ action: z.literal('offer'), expectedRevision, recipientId: id }).strict(),
  z.object({ action: z.enum(['accept', 'decline', 'cancel']), expectedRevision }).strict(),
]);
const invalid = res => res.status(400).json({ error: 'Invalid leadership request' });

async function handle(req, res, next) {
  const { projectId } = req.params;
  if (!id.safeParse(projectId).success || req.originalUrl.includes('?')) return invalid(res);
  const write = req.method === 'POST';
  const parsed = write ? command.safeParse(req.body) : null;
  if (write ? !req.is('application/json') || !parsed.success
    : req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) return invalid(res);
  const operation = () => leadership(projectId, req.user._id, parsed?.data);
  try {
    const result = await (write ? authenticatedCommand(req, operation) : operation());
    res.status(result.status).json(result.body);
  } catch (error) { next(error); }
}

leadershipRouter.route('/').get(requireAuth, handle).post(requireAuth, handle);
