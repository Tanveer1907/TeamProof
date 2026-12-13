import { Router } from 'express';
import { requireAuth, authenticatedCommand } from '../middleware/auth.js';
import { evaluationInput } from '../models/Evaluation.js';
import { evaluation } from '../services/evaluationService.js';

export const evaluationRouter = Router({ mergeParams: true });
const id = /^[a-f0-9]{24}$/;
async function handle(req, res, next) {
  const { projectId: project, target, revision } = req.params;
  const write = req.method === 'POST';
  const parsed = write ? evaluationInput.safeParse(req.body) : null;
  if (!id.test(project) || !(target === 'team' || id.test(target)) || req.originalUrl.includes('?') ||
      (revision !== undefined && (!/^[1-9][0-9]*$/.test(revision) || !Number.isSafeInteger(Number(revision)))) ||
      (write ? !req.is('application/json') || !parsed.success :
        req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0)) {
    return res.status(400).json({ error: 'Invalid evaluation request' });
  }
  try {
    const run = () => evaluation({ project, evaluator: req.user._id, target },
      parsed?.data, revision ? Number(revision) : undefined);
    const result = await (write ? authenticatedCommand(req, run) : run());
    res.status(result.status).json(result.body);
  } catch (error) { next(error); }
}

evaluationRouter.route('/:target').get(requireAuth, handle).post(requireAuth, handle);
evaluationRouter.get('/:target/history/:revision', requireAuth, handle);
