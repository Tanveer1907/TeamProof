import { Router } from 'express';
import { authenticatedCommand, requireAuth } from '../middleware/auth.js';
import { revisionCommand } from '../models/ArtifactRevision.js';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { draftQuestion } from '../services/journalQuestion.js';
import { sessionIsCurrent } from '../models/Session.js';
import { journal, questionSource } from '../services/artifactJournal.js';

export const artifactRouter = Router({ mergeParams: true });
const id = /^[a-f0-9]{24}$/;
async function handle(req, res, next) {
  const { projectId: project, evidenceId: evidence, before: cursor } = req.params;
  const write = req.method === 'POST';
  const parsed = write ? revisionCommand.safeParse(req.body) : null;
  if (!id.test(project) || !id.test(evidence) || req.originalUrl.includes('?') ||
    (cursor !== undefined && (!/^[1-9][0-9]*$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) ||
    (write ? !req.is('application/json') || !parsed.success
      : req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0)) {
    return res.status(400).json({ error: 'Invalid revision journal request' });
  }
  try {
    const run = () => journal({ project, evidence, user: req.user._id,
      before: cursor ? Number(cursor) : undefined, input: parsed?.data });
    const result = await (write ? authenticatedCommand(req, run) : run());
    res.status(result.status).json(result.body);
  } catch (error) { next(error); }
}

artifactRouter.route('/').get(requireAuth, handle).post(requireAuth, handle);
artifactRouter.get('/before/:before', requireAuth, handle);

const limitQuestions = rateLimit({
  windowMs: 60000, limit: 10, keyGenerator: req => String(req.user._id),
  message: { error: 'Too many questions. Try again in a minute.' },
});
const questionInput = z.object({ revision: z.number().int().positive().safe() }).strict();

artifactRouter.post('/question', requireAuth, limitQuestions, async (req, res, next) => {
  const { projectId: project, evidenceId: evidence } = req.params;
  const parsed = questionInput.safeParse(req.body);
  if (!id.test(project) || !id.test(evidence) || req.originalUrl.includes('?') ||
    !req.is('application/json') || !parsed.success) {
    return res.status(400).json({ error: 'Invalid journal question' });
  }
  const user = req.user._id;
  const resolve = () => questionSource(project, evidence, user, parsed.data.revision);
  try {
    const source = await resolve();
    if (source.status) return res.status(source.status).json(source.body);
    const result = await draftQuestion(source.domain, source.entry);
    const current = await resolve();
    if (current.status) return res.status(current.status).json(current.body);
    if (JSON.stringify(current) !== JSON.stringify(source)) {
      return res.status(409).json({ error: 'Source changed. Refresh the journal.' });
    }
    if (!await sessionIsCurrent(req.sessionId, user)) {
      return res.status(401).json({ error: 'Session no longer available' });
    }
    res.json(result);
  } catch (error) { next(error); }
});
