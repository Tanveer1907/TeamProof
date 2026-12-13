import mongoose, { Schema } from 'mongoose';
import { z } from 'zod';

const text = limit => z.string().trim().min(1).max(limit);
const requirement = z.object({
  id: z.string().regex(/^R-[1-9][0-9]{0,3}$/),
  text: text(500),
  acceptance: text(500),
}).strict();

export const dnaContent = z.object({
  domain: z.enum(['Software', 'Research', 'Design']),
  problem: text(2000),
  objectives: text(2000),
  requirements: z.array(requirement).min(1).max(30)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
  approach: text(2000),
  deliverables: text(2000),
  responsibilities: text(2000),
  decisions: z.string().trim().max(2000).default(''),
}).strict();

const schema = new Schema({
  project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  version: { type: Number, min: 1, validate: Number.isSafeInteger, required: true },
  parentId: { type: Schema.Types.ObjectId, ref: 'ProjectDNA', default: null },
  title: { type: String, required: true },
  content: {
    type: Schema.Types.Mixed, required: true,
    validate: value => dnaContent.safeParse(value).success,
  },
  reason: { type: String, required: true, maxlength: 300 },
  approvedAt: { type: Date, required: true },
  approvedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
}, { strict: 'throw', versionKey: false, collection: 'project_dna' });

// Single insert reserves the successor slot even when approvals race on standalone Mongo.
schema.index({ project: 1, version: -1 }, { unique: true });

function immutable() { throw new Error('Approved DNA is append-only'); }
schema.pre('save', function () { if (!this.isNew) immutable(); });
schema.pre(['updateOne', 'updateMany', 'replaceOne', 'findOneAndUpdate',
  'findOneAndReplace', 'findOneAndDelete', 'deleteMany', 'bulkWrite'], immutable);
schema.pre('deleteOne', { document: true, query: true }, immutable);

export const ProjectDNA = mongoose.model('ProjectDNA', schema);
