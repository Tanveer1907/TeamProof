import { createHash } from 'node:crypto';
import mongoose, { Schema } from 'mongoose';
import { z } from 'zod';
import { scopeSchema } from './githubReadOnly.js';

const id = z.string().regex(/^[0-9a-f]{24}$/);
const positive = z.number().int().positive().safe();
const instant = z.string().max(40).datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const leaseType = z.object({ projectId: id, generation: positive, ...scopeSchema.shape }).strict();
const linkType = z.object({
  userId: id, githubUserId: positive, verifiedAt: instant, installationId: positive, repositoryId: positive,
}).strict();
const uniqueRows = (shape, key, max) => z.array(shape.strict()).max(max)
  .refine(rows => new Set(rows.map(row => row[key])).size === rows.length);
const reviews = uniqueRows(z.object({
  id: positive, at: instant, currentHead: z.boolean(),
  state: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED']),
}), 'id', 60);
const snapshotType = z.object({
  key: hash, revision: positive,
  commits: uniqueRows(z.object({ sha, at: instant, patchHash: hash.nullable() }), 'sha', 120),
  pulls: uniqueRows(z.object({
    number: positive, at: instant, head: sha, state: z.enum(['open', 'closed', 'merged']), reviews: reviews.optional(),
  }), 'number', 120),
}).strict();
const fail = code => { throw Object.assign(new Error('GitHub storage unavailable'), { code }); };
const parse = (schema, value) => {
  const result = schema.safeParse(value);
  if (!result.success) fail('invalid');
  return result.data;
};
// The parser fixes field order to the same order as the worker lease.
const digest = lease => createHash('sha256').update(JSON.stringify(lease)).digest('hex');

const linkSchema = new Schema({ userId: String, githubUserId: Number, verifiedAt: String }, { _id: false });
const schema = new Schema({
  _id: String, key: String, generation: Number, active: Boolean, installationId: Number, repositoryId: Number,
  revision: Number, linked: [linkSchema], removals: [String], validFrom: Number, snapshot: Schema.Types.Mixed,
}, { versionKey: false, strict: 'throw', bufferCommands: false });
// Multikey indexes enforce cross-document uniqueness. Within a document the
// write filter below checks each ID because a unique index alone cannot.
for (const name of ['installationId', 'repositoryId', 'linked.userId', 'linked.githubUserId']) {
  schema.index({ [name]: 1 }, { unique: true, partialFilterExpression: { [name]: { $exists: true } } });
}

async function write(query) {
  try { return (await query).modifiedCount === 1; }
  catch (error) {
    if (error?.code === 11000) return false;
    fail('unavailable');
  }
}

// Trusted server-only capability, opened after the V2 connector has verified
// the local database. No automatic activation or route registration.
export async function openGitHubStore(input, { authorize, now = Date.now }) {
  const lease = Object.freeze(parse(leaseType, input));
  if (typeof authorize !== 'function' || mongoose.connection.readyState !== 1 ||
      !['teamproof_v2_dev', 'teamproof_v2_test'].includes(mongoose.connection.name)) fail('invalid');
  const Model = mongoose.models.GitHubSyncLease || mongoose.model('GitHubSyncLease', schema);
  await Model.init();
  const key = digest(lease);
  const { projectId: _id, generation, installationId, repositoryId } = lease;
  const active = { _id, key, generation, active: true };
  const permitted = async userId => await authorize(lease, userId) === true;
  const valid = async candidate => digest(parse(leaseType, candidate)) === key &&
    await permitted() && !!await Model.exists(active);

  async function activate() {
    if (!await permitted()) return false;
    try {
      // _id prevents upsert from replacing a different active lease or replaying
      // a revoked generation. New generations always start with empty data.
      await Model.updateOne({ _id, active: false, generation: { $lt: generation } }, {
        $set: { key, generation, installationId, repositoryId, active: true, revision: 0,
          linked: [], removals: [], validFrom: now() },
      }, { upsert: true });
    } catch (error) {
      if (error?.code !== 11000) fail('unavailable');
    }
    return valid(lease);
  }

  async function read(requestedKey) {
    if (requestedKey !== key || !await permitted()) fail('revoked');
    const row = await Model.findOne(active).select('snapshot revision -_id').lean();
    if (!row) fail('revoked');
    if (!row.revision) return null;
    const snapshot = parse(snapshotType, row.snapshot);
    if (snapshot.key !== key || snapshot.revision !== row.revision) fail('invalid');
    return snapshot;
  }

  async function compareAndSwap(candidate, prior, next, current) {
    const snapshot = parse(snapshotType, next);
    if (digest(parse(leaseType, candidate)) !== key || snapshot.key !== key ||
        !Number.isSafeInteger(prior) || prior + 1 !== snapshot.revision ||
        !await permitted() || await current() !== true) return false;
    return write(Model.updateOne({ ...active, revision: prior }, { $set: { revision: snapshot.revision, snapshot } }));
  }

  async function link(candidate, startedAt) {
    const verified = parse(linkType, candidate);
    const { userId, githubUserId, verifiedAt } = verified;
    const time = Date.parse(verifiedAt);
    if (startedAt !== undefined && (!Number.isSafeInteger(startedAt) || startedAt > time)) return false;
    if (verified.installationId !== installationId || verified.repositoryId !== repositoryId ||
        !await permitted(userId) || time > now() || now() - time > 300000) return false;
    const pair = { userId, githubUserId, verifiedAt };
    const created = await write(Model.updateOne({
      ...active, validFrom: { $lte: startedAt ?? time }, 'linked.99': { $exists: false },
      'linked.userId': { $ne: userId }, 'linked.githubUserId': { $ne: githubUserId },
    }, { $push: { linked: pair } }));
    return created || !!await Model.exists({ ...active, linked: { $elemMatch: pair } });
  }

  // Trusted removal commands also work after the policy callback denies access.
  // A delayed removal must target the exact verification it was issued against.
  async function unlink(candidate) {
    const { userId, githubUserId, verifiedAt, ...scope } = parse(linkType, candidate);
    if (scope.installationId !== installationId || scope.repositoryId !== repositoryId) return false;
    const pair = { userId, githubUserId, verifiedAt };
    return write(Model.updateOne({ ...active, linked: { $elemMatch: pair } },
      { $pull: { linked: pair }, $max: { validFrom: now() + 1 } }));
  }

  async function projection(user) {
    const userId = parse(id, user);
    if (!await permitted(userId)) return null;
    const row = await Model.findOne(active, {
      _id: 0, revision: 1, linked: { $elemMatch: { userId } },
    }).lean();
    if (!row) return null;
    return { revision: row.revision, linked: !!row.linked?.length, verifiedAt: row.linked?.[0]?.verifiedAt ?? null };
  }

  // Only after authenticating an account-revocation delivery. Also close
  // in-progress authorization flows that have not yet created a link.
  function revokeAccount(account, receipt) {
    const githubUserId = parse(positive, account);
    const fingerprint = parse(hash, receipt);
    return write(Model.updateOne({ ...active, removals: { $ne: fingerprint } }, {
      $pull: { linked: { githubUserId } },
      $max: { validFrom: now() + 1 },
      $push: { removals: { $each: [fingerprint], $slice: -100 } },
    }));
  }

  function revoke() {
    return write(Model.updateOne(active, {
      $set: { active: false },
      $unset: { installationId: 1, repositoryId: 1, key: 1, linked: 1, removals: 1, snapshot: 1, revision: 1, validFrom: 1 },
    }));
  }

  return Object.freeze({ activate, authorize: valid, read, compareAndSwap, link, unlink, projection, revokeAccount, revoke });
}
