import mongoose, { Schema } from 'mongoose';
import { z } from 'zod';

export const kinds = {
  Research: ['Notebook', 'Methodology', 'Dataset', 'Manuscript', 'Literature review'],
  Design: ['Prototype', 'Wireframe', 'Design system', 'Usability study', 'Accessibility'],
};
const text = limit => z.string().trim().min(1).max(limit);
export const claimFields = z.object({
  requirementId: z.string().regex(/^R-[1-9][0-9]{0,3}$/),
  kind: z.enum([...kinds.Research, ...kinds.Design]),
  locator: text(120).refine(value => !/(?:[a-z][a-z0-9+.-]*:\S|https?:|www\.|[\p{L}\d-]+\.\p{L}{2,}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|[\\/@\u0000-\u001f])/iu.test(value.normalize('NFKC'))),
  workDate: z.string().date().refine(value => value >= '0001-01-01' && value <= new Date().toISOString().slice(0, 10)),
  role: text(100),
  change: text(800),
  basis: text(600),
  limitation: text(400),
  availability: z.enum(['described', 'unavailable', 'unsupported']),
}).strict();

export const revisionCommand = claimFields.extend({
  expectedRevision: z.number().int().nonnegative().safe(),
  dnaId: z.string().regex(/^[a-f0-9]{24}$/),
});

const ref = model => ({ type: Schema.Types.ObjectId, ref: model, required: true });
const schema = new Schema({
  project: ref('Project'), evidence: ref('Evidence'), contributor: ref('User'), dnaId: ref('ProjectDNA'),
  revision: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  recordedAt: { type: Date, default: Date.now, required: true },
  claim: { type: Schema.Types.Mixed, required: true, validate: value => claimFields.safeParse(value).success },
}, { strict: 'throw', versionKey: false, collection: 'artifact_revisions' });

schema.index({ project: 1, evidence: 1, revision: -1 }, { unique: true });
function immutable() { throw new Error('Artifact revisions are append-only'); }
schema.pre('save', function () { if (!this.isNew) immutable(); });
schema.pre(['updateOne', 'updateMany', 'replaceOne', 'findOneAndUpdate',
  'findOneAndReplace', 'findOneAndDelete', 'deleteMany', 'bulkWrite'], immutable);
schema.pre('deleteOne', { document: true, query: true }, immutable);

export const ArtifactRevision = mongoose.model('ArtifactRevision', schema);
