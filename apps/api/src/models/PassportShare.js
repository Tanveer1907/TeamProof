import mongoose, { Schema } from 'mongoose';

const id = { type: Schema.Types.ObjectId, required: true };
const permission = {
  subject: id, leader: id, recipient: id,
  confirmation: id, binding: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  revision: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  status: { type: String, required: true, enum: ['pending', 'approved', 'withdrawn'] },
  requestedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  approvedAt: Date, withdrawnAt: Date, withdrawnBy: Schema.Types.ObjectId,
};
const prior = new Schema(permission, { _id: false, strict: 'throw' });
const schema = new Schema({
  project: id, evidence: id, ...permission,
  prior: { type: [prior], select: false, default: undefined },
}, { strict: 'throw', versionKey: false, collection: 'passport_shares' });

// One replaceable permission per contribution. No copied narrative, profile,
// evidence, evaluation or token that could grant bearer access.
schema.index({ project: 1, evidence: 1 }, { unique: true });

export const PassportShare = mongoose.model('PassportShare', schema);
