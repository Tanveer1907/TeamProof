import { Evaluation, calculate, evaluationInput } from '../models/Evaluation.js';
import { Evidence } from '../models/Evidence.js';
import { Membership } from '../models/Membership.js';
import { User } from '../models/User.js';
import { projectAccess } from './authority.js';

const denied = { status: 403, body: { error: 'Private evaluation access denied' } };
const missing = { status: 404, body: { error: 'Evaluation target or revision unavailable' } };
const conflict = { status: 409, body: { error: 'Check the current evaluation and evidence.' } };

async function authorize({ project, evaluator, target }) {
  const access = await projectAccess(project, evaluator);
  if (access?.membership.role !== 'faculty_reviewer' || access.project.owner.equals(evaluator) ||
      !await User.exists({ _id: evaluator, role: 'faculty' })) return denied;
  if (target === 'team') return null;
  if (String(evaluator) === target) return denied;
  const member = await Membership.findOne({ project, user: target, status: 'active' }).select('role').lean();
  if (!member) return missing;
  const account = await User.findById(target).select('role').lean();
  if (!account) return missing;
  return member.role === 'faculty_reviewer' || account.role === 'faculty' ? denied : null;
}

async function validSources({ project, evaluator, target }, criteria) {
  const ids = [...new Set(criteria.map(row => row.evidenceId).filter(Boolean))];
  if (!ids.length) return true;
  const count = await Evidence.countDocuments({
    _id: { $in: ids }, project, contributor: target === 'team' ? { $ne: evaluator } : target,
  });
  return count === ids.length;
}

function present(row) {
  const { revision, recordedAt } = row;
  const { reason, state, criteria } = evaluationInput.parse({
    expectedRevision: revision - 1, reason: row.reason, state: row.state, criteria: row.criteria,
  });
  return { revision, recordedAt, reason, state, criteria, total: calculate(criteria) };
}

export async function evaluation(scope, input, revision) {
  const refusal = await authorize(scope);
  if (refusal) return refusal;
  if (input) await Evaluation.init();
  const last = await Evaluation.findOne(scope).sort({ revision: -1 }).lean();
  const latest = last?.revision ?? 0;
  if (input) {
    const { expectedRevision, state, reason, criteria } = input;
    if (latest !== expectedRevision || latest >= Number.MAX_SAFE_INTEGER ||
        (last?.state === 'final' && state === 'final') || !await validSources(scope, criteria)) return conflict;
    try {
      const row = await Evaluation.create({ ...scope, revision: latest + 1, state, reason, criteria });
      return { status: 201, body: { latest: row.revision, review: present(row) } };
    } catch (error) {
      if (error.code === 11000) return conflict;
      throw error;
    }
  }
  const row = revision ? await Evaluation.findOne({ ...scope, revision }).lean() : last;
  if (revision && (!row || revision > latest)) return missing;
  const review = row ? present(row) : null;
  if (review && !await validSources(scope, review.criteria)) return conflict;
  return await authorize(scope) ?? { status: 200, body: { latest, review } };
}
