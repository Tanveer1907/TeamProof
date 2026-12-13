import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { sessionIsCurrent } from '../models/Session.js';
import { assistantContext, safeText } from '../services/assistantContext.js';
import { configured, runGemini } from '../services/assistantProvider.js';

const modes = {
  'Project questions': 'Which source answers the question and what remains uncertain?',
  'DNA drafting': 'Which problem, objective and testable acceptance condition belong in the draft?',
  Planning: 'What dependency, owner and acceptance check should be recorded next?',
  'Requirement analysis': 'What would demonstrate that the acceptance condition is met?',
  Progress: 'Which remaining tasks still need evidence of completion?',
  'Report drafting': 'Which dated evidence should the report cite and which outcomes still need verification?',
  Documentation: 'Which source supports the proposed documentation and how can a reader reproduce it?',
  'Software review': 'Which behavior changed, and which test result shows the effect?',
  'Research review': 'What method or comparison would allow someone to reproduce this observation?',
  'Design review': 'Which usability or accessibility observation supports the revision?',
  'Contribution suggestions': 'What specific work should the leader review, and who can independently confirm it?',
  'Evidence gaps': 'What is still missing from the submitted evidence?',
  'Evaluation preparation': 'What evidence should a human reviewer examine before drawing a conclusion?',
  'Viva preparation': 'How would you explain the decision, its trade-offs and supporting evidence?',
};
const request = z.object({
  mode: z.enum(Object.keys(modes)),
  question: z.string().trim().min(3).max(300).refine(safeText),
  provider: z.enum(['local', 'gemini']),
  sourceIds: z.array(z.string().regex(/^[a-f0-9]{20}$/)).min(1).max(6)
    .refine(ids => new Set(ids).size === ids.length).optional(),
  consent: z.literal(true).optional(),
}).strict().refine(row => row.provider === 'gemini' ? row.consent && row.sourceIds : !row.consent);

const terms = text => new Set(text.toLowerCase().match(/[\p{L}\d]{3,}/gu) ?? []);
function select(input, sources) {
  if (input.sourceIds) return input.sourceIds.map(id => sources.find(s => s.id === id));
  const words = terms(input.mode + ' ' + input.question);
  const rank = source => [...terms(source.label + ' ' + source.excerpt)].filter(word => words.has(word)).length;
  return sources.slice().sort((a, b) => rank(b) - rank(a)).slice(0, 6);
}

export const assistantRouter = Router({ mergeParams: true });
const limit = rateLimit({
  windowMs: 60_000, limit: 30, keyGenerator: req => String(req.user._id),
  message: { error: 'Too many requests. Try again in a minute.' },
});
async function handle(req, res, next) {
  const { projectId: project } = req.params;
  const actor = req.user._id;
  const write = req.method === 'POST';
  const parsed = write ? request.safeParse(req.body) : null;
  if (!/^[a-f0-9]{24}$/.test(project) || req.originalUrl.includes('?') ||
      (write ? !req.is('application/json') || !parsed.success || req.rawBody?.length > 4096 :
        req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0)) {
    return res.status(400).json({ error: 'Check the question, consent and selected sources.' });
  }
  const unavailable = () => res.status(403).json({ error: 'Assistant access denied' });
  const stale = () => res.status(409).json({ error: 'Sources changed. Refresh the project.' });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once('close', cancel);
  try {
    const read = () => assistantContext(project, actor);
    const active = () => sessionIsCurrent(req.sessionId, actor);
    const context = await read();
    if (!context) return unavailable();
    const geminiAvailable = configured(project);
    const canGenerate = context.canLead && geminiAvailable;
    const check = async () => {
      const fresh = await read();
      return fresh?.stamp === context.stamp && await active() && !controller.signal.aborted;
    };
    if (!write) {
      if (!await check()) return unavailable();
      return res.json({ geminiAvailable, canGenerate, sources: context.sources, modes: Object.keys(modes) });
    }
    const input = parsed.data;
    const sources = select(input, context.sources);
    if (sources.some(row => !row)) return stale();
    let result = {};
    if (input.provider === 'gemini') {
      if (!context.canLead) return unavailable();
      if (!await check()) return stale();
      result = await runGemini(project, String(actor),
        { mode: input.mode, question: input.question, sources }, controller.signal);
    }
    if (!await check()) return unavailable();
    const generated = Boolean(result.findings);
    const selected = sources.slice(0, 3);
    const findings = result.findings ?? selected.map(source => ({
      kind: 'Excerpt', text: source.excerpt, citations: [source.id],
    }));
    if (!generated && selected.length) findings.push({
      kind: 'Review question', text: modes[input.mode], citations: selected.map(source => source.id),
    });
    return res.json({ provider: generated ? 'Gemini' : 'Local rules', generated,
      reason: result.reason ?? null, findings, sources, usage: result.usage ?? null });
  } catch (error) { next(error); }
  finally { res.off('close', cancel); }
}

assistantRouter.route('/').get(requireAuth, limit, handle).post(requireAuth, limit, handle);
