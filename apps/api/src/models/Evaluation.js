import mongoose, { Schema } from 'mongoose';
import { z } from 'zod';

const criterion = z.object({
  category: z.enum(['Code quality', 'Implementation', 'Architecture', 'Documentation', 'Testing',
    'Reliability', 'UI/UX', 'Design quality', 'Research methodology', 'Individual contribution',
    'Collaboration', 'Presentation']),
  weight: z.number().int().min(1).max(100).default(1),
  status: z.enum(['unassessed', 'na', 'scored']),
  score: z.number().int().min(1).max(10).nullable(),
  comment: z.string().trim().max(500),
  evidenceId: z.string().regex(/^[a-f0-9]{24}$/).nullable(),
}).strict().refine(row => {
  if (row.status === 'scored') return row.score !== null && row.comment && row.evidenceId;
  return row.score === null && (row.status !== 'na' || row.comment.length > 0);
});

const criteria = z.array(criterion).min(1).max(12)
  .refine(rows => new Set(rows.map(row => row.category)).size === rows.length);

// Derive totals from human entries only. An incomplete or inapplicable
// rubric cannot accidentally produce a zero or a final grade.
export function calculate(rows) {
  let numerator = 0;
  let denominator = 0;
  let pending = false;
  for (const row of rows) {
    if (row.status === 'na') continue;
    denominator += row.weight;
    if (row.status === 'unassessed') pending = true;
    else numerator += row.weight * row.score;
  }
  const value = pending || !denominator ? null : Math.round(numerator * 100 / denominator) / 100;
  return { numerator, denominator, value };
}

export const evaluationInput = z.object({
  expectedRevision: z.number().int().nonnegative().safe(),
  state: z.enum(['draft', 'final']),
  reason: z.string().trim().min(1).max(400),
  criteria,
}).strict().refine(input => input.state !== 'final' || calculate(input.criteria).value !== null);

const schema = new Schema({
  project: { type: Schema.Types.ObjectId, required: true, ref: 'Project' },
  evaluator: { type: Schema.Types.ObjectId, required: true, ref: 'User' },
  target: { type: String, required: true, match: /^(team|[a-f0-9]{24})$/ },
  revision: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  recordedAt: { type: Date, required: true, default: Date.now },
  state: { type: String, required: true, enum: ['draft', 'final'] },
  reason: { type: String, trim: true, required: true, maxlength: 400 },
  criteria: { type: Schema.Types.Mixed, required: true, validate: rows => criteria.safeParse(rows).success },
}, { strict: 'throw', versionKey: false, collection: 'evaluation_revisions' });
schema.index({ project: 1, evaluator: 1, target: 1, revision: -1 }, { unique: true });

function immutable() { throw new Error('Evaluation revisions are append-only'); }
schema.pre('save', function () { if (!this.isNew) immutable(); });
schema.pre(['updateOne', 'updateMany', 'replaceOne', 'findOneAndUpdate',
  'findOneAndReplace', 'findOneAndDelete', 'deleteMany', 'bulkWrite'], immutable);
schema.pre('deleteOne', { document: true, query: true }, immutable);

export const Evaluation = mongoose.model('Evaluation', schema);
