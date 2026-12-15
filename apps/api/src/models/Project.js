import mongoose, { Schema } from 'mongoose';

const identifier = { type: Schema.Types.ObjectId, required: true };
const offer = new Schema({
  from: identifier, to: identifier, membership: identifier, expiresAt: { type: Date, required: true },
}, { _id: false });
const decision = new Schema({
  from: identifier, to: identifier, actor: identifier,
  action: { type: String, required: true, enum: ['offer', 'cancel', 'accept', 'decline'] },
  revision: { type: Number, required: true }, at: { type: Date, required: true },
}, { _id: false });
const succession = new Schema({
  revision: { type: Number, required: true }, pending: offer, history: [decision],
}, { _id: false });

const ProjectSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    description: { type: String, required: true },
    category: { type: String, default: 'Academic Engineering' },
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    // Optional for legacy projects. Never return either digest to the caller.
    creationKey: { type: String, immutable: true, select: false, unique: true, sparse: true },
    creationDigest: { type: String, immutable: true, select: false },
    // Only the succession service may write these. Generic project reads omit both.
    commandHolder: { type: String, select: false },
    commandStartedAt: { type: Date, select: false },
    taskCounter: { type: Number, select: false },
    leaderMembership: { type: Schema.Types.ObjectId, select: false },
    leadership: { type: succession, select: false },
    startDate: { type: Date },
    endDate: { type: Date },
    status: { type: String, enum: ['active', 'completed', 'archived'], default: 'active' },
    githubConnection: {
      installationId: { type: Number },
      repositoryId: { type: Number },
      owner: { type: String },
      name: { type: String },
      fullName: { type: String },
      htmlUrl: { type: String },
      defaultBranch: { type: String },
      connectedBy: { type: Schema.Types.ObjectId, ref: 'User' },
      connectedAt: { type: Date },
      lastSyncedAt: { type: Date },
    },
    githubContributorMappings: { select: false, type: [
      {
        githubUsername: { type: String, required: true, lowercase: true, trim: true },
        user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
      },
    ] },
  },
  { timestamps: true }
);

// Ambiguous legacy bindings must be detectable without scanning all projects.
ProjectSchema.index({ 'githubConnection.installationId': 1, 'githubConnection.repositoryId': 1 }, {
  partialFilterExpression: {
    'githubConnection.installationId': { $type: 'number' },
    'githubConnection.repositoryId': { $type: 'number' },
  },
});

export const Project = mongoose.model('Project', ProjectSchema);
