import mongoose, { Schema } from 'mongoose';

const UserSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    membershipWrite: { type: String, select: false },
    membershipRevision: { type: Number, select: false },
    closedAt: { type: Date, select: false },
    sessionVersion: { type: Number, select: false, default: 0 },
    recoveryDigest: { type: String, select: false },
    recoveryExpires: { type: Date, select: false },
    avatar: { type: String },
    role: { type: String, enum: ['student', 'project_owner', 'faculty'], default: 'student' },
    bio: { type: String, default: '', trim: true, maxlength: 500 },
    emailVerified: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// Never put a TTL index on a user document. Expiration is a condition on reset.
UserSchema.index({ recoveryDigest: 1 }, { unique: true, sparse: true });

// Also fence authenticated devices when an operator reprovisions an account.
UserSchema.pre('save', function () {
  if (!this.isNew && this.isModified('passwordHash')) {
    this.$inc('sessionVersion', 1);
    this.recoveryDigest = undefined;
    this.recoveryExpires = undefined;
  }
});

export const User = mongoose.model('User', UserSchema);
