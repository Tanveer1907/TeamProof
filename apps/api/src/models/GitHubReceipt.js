import mongoose, { Schema } from 'mongoose';

// A receipt reserves a signed delivery. Only completion changes after insertion.
// Keep compact revision references, never the raw payload or its signature.
const revision = new Schema({
  activityType: String, externalId: String, revisionDigest: String, occurredAt: Date,
}, { _id: false });
const schema = new Schema({
  project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  installationId: { type: Number, required: true },
  repositoryId: { type: Number, required: true },
  deliveryId: { type: String, required: true },
  event: { type: String, required: true },
  digest: { type: String, required: true },
  revisions: [revision],
  complete: { type: Boolean, default: false },
}, { timestamps: true, strict: 'throw' });
schema.index({ project: 1, installationId: 1, repositoryId: 1, deliveryId: 1 }, { unique: true });
export const GitHubReceipt = mongoose.model('GitHubReceipt', schema);
