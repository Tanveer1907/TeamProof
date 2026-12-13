import mongoose, { Schema } from 'mongoose';
import { z } from 'zod';

const ref = model => ({ type: Schema.Types.ObjectId, ref: model, required: true });
export const issuableStates = Object.freeze(['none', 'requested', 'correction', 'confirmed', 'responded', 'mediated']);
const actions = ['request', 'decline', 'issue', 'correct', 'confirm', 'attest',
  'dispute', 'reply', 'appeal', 'recuse', 'mediate', 'withdraw'];
const id = z.string().regex(/^[a-f0-9]{24}$/);
const text = max => z.string().trim().min(1).max(max);

export const issueDetails = z.object({
  dnaId: id,
  source: z.object({
    id, revisionDigest: z.string().regex(/^[a-f0-9]{64}$/), reviewed: z.literal(true),
  }).strict().optional(),
  requirementId: z.string().regex(/^R-[1-9][0-9]{0,3}$/).nullable(),
  unplannedReason: z.string().trim().max(300),
  role: text(120),
  description: text(1000),
  workDate: z.string().date(),
}).strict().refine(d => d.requirementId ? !d.unplannedReason : !d.source && Boolean(d.unplannedReason));

const common = { expectedSequence: z.number().int().min(0).safe(), note: text(500) };
export const command = z.discriminatedUnion('action', actions.map(action =>
  z.object({
    ...common, action: z.literal(action),
    ...(['issue', 'confirm', 'attest'].includes(action) ? { retain: z.literal(true).optional() } : {}),
    ...(action === 'issue' ? { details: issueDetails } : {}),
    ...(['attest', 'mediate'].includes(action) ? { conflictFree: z.literal(true) } : {}),
  }).strict()
));

const schema = new Schema({
  project: ref('Project'),
  evidence: ref('Evidence'),
  subject: ref('User'),
  actor: ref('User'),
  at: { type: Date, default: Date.now },
  sequence: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  action: { type: String, enum: actions, required: true },
  state: {
    type: String, required: true,
    enum: ['requested', 'declined', 'pending', 'correction', 'confirmed',
      'disputed', 'responded', 'appealed', 'mediated'],
  },
  details: { type: Schema.Types.Mixed, default: null },
  note: { type: String, required: true, maxlength: 500 },
  conflictFree: { type: Boolean, default: false },
  leaderSubject: { type: Boolean, default: false },
  retain: { type: Boolean },
  retainedDomain: { type: String, enum: ['Research', 'Software', 'Design'] },
}, { versionKey: false, strict: 'throw' });

schema.index({ project: 1, evidence: 1, sequence: -1 }, { unique: true });
schema.index({ project: 1, 'details.source.id': 1, evidence: 1 }, {
  partialFilterExpression: { 'details.source.id': { $type: 'string' } },
});
schema.index({ subject: 1, evidence: -1, sequence: -1 });

function immutable() { throw new Error('Attribution history is append-only'); }
schema.pre('save', function () { if (!this.isNew) immutable(); });
schema.pre(['updateOne', 'updateMany', 'replaceOne', 'findOneAndUpdate',
  'findOneAndReplace', 'findOneAndDelete', 'deleteMany', 'bulkWrite'], immutable);
schema.pre('deleteOne', { document: true, query: true }, immutable);

export const Attribution = mongoose.model('Attribution', schema);
