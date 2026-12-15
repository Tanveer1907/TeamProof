import { createHash } from 'node:crypto';
import { constants, existsSync, lstatSync, readFileSync } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import dotenv from 'dotenv';
import { MongoClient } from 'mongodb';

const MAX_BYTES = 10 * 1024 * 1024;
const BASENAME_RE = /^[a-zA-Z0-9_-]+[.][a-zA-Z0-9]+$/;

function validPng(bytes) {
  if (bytes.length < 57 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return false;
  let image = false;
  for (let i = 8, n = 0; i + 12 <= bytes.length && n < 4096; n++) {
    const length = bytes.readUInt32BE(i);
    const end = i + 8 + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(i + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const chunk = bytes.toString('latin1', i + 4, i + 8);
    if (chunk === 'IDAT' && length) image = true;
    if (chunk === 'IEND') return image && !length && end + 4 === bytes.length;
    i = end + 4;
  }
  return false;
}

function validJpeg(b) {
  if (b.length < 24 || b.readUInt16BE() !== 0xffd8 || b.readUInt16BE(b.length - 2) !== 0xffd9) return false;
  let dimensions = false;
  for (let i = 2; i + 9 < b.length;) {
    if (b[i++] !== 255) return false;
    const marker = b[i++];
    const length = b.readUInt16BE(i);
    if (length < 2 || i + length >= b.length) return false;
    if ([192, 193, 194].includes(marker)) dimensions = true;
    if (marker === 218) return dimensions;
    i += length;
  }
  return false;
}

function validPdf(bytes) {
  const data = bytes.toString('latin1');
  if (!/^%PDF-(1\.[0-7]|2\.0)[\r\n]/.test(data) || !/startxref\s+\d+\s+%%EOF\s*$/.test(data.slice(-128))) return false;
  const names = data.replace(/#([a-f0-9]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  if (/\/(JavaScript|JS|Launch|OpenAction|AA|RichMedia|GoToR|GoToE|SubmitForm|ImportData)\b/i.test(names)) return false;
  return !/\/(EmbeddedFiles|Filespec|ObjStm|XFA)\b/i.test(names);
}

export async function validateAttachmentFile(fileUrl, sourceUploadDir) {
  const filename = String(fileUrl).replace(/^\/uploads\//, '');
  if (!BASENAME_RE.test(filename)) return { ok: false, reason: 'invalid_basename', filename };
  const srcPath = join(sourceUploadDir, filename);
  const st = await lstat(srcPath).catch(() => null);
  if (!st || !st.isFile() || st.isSymbolicLink()) return { ok: false, reason: 'missing_or_unsafe', filename };
  if (st.size <= 0 || st.size > MAX_BYTES) return { ok: false, reason: 'size_out_of_bounds', filename };

  const bytes = await readFile(srcPath);
  const ext = extname(filename).toLowerCase();
  const structuralOk =
    ext === '.png' ? validPng(bytes)
      : (ext === '.jpg' || ext === '.jpeg') ? validJpeg(bytes)
        : ext === '.pdf' ? validPdf(bytes)
          : false;
  if (!structuralOk) return { ok: false, reason: 'unsupported_or_failed_screening', filename };

  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { ok: true, filename, srcPath, bytes, size: st.size, sha256 };
}

async function copyVerifiedAttachment(plan, targetUploadDir) {
  await mkdir(targetUploadDir, { recursive: true, mode: 0o700 });
  const destPath = join(targetUploadDir, plan.filename);
  const existing = await lstat(destPath).catch(() => null);
  if (existing) {
    const existingHash = createHash('sha256').update(await readFile(destPath)).digest('hex');
    if (existingHash === plan.sha256) return { copied: false, destPath, sha256: existingHash };
    throw new Error(`Destination attachment collision on ${plan.filename}`);
  }
  const tmpPath = join(targetUploadDir, `.tmp-${process.pid}-${Date.now()}-${plan.filename}`);
  const fh = await open(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await fh.writeFile(plan.bytes);
  } finally {
    await fh.close();
  }
  const verifyHash = createHash('sha256').update(await readFile(tmpPath)).digest('hex');
  if (verifyHash !== plan.sha256) {
    await rm(tmpPath, { force: true });
    throw new Error(`SHA-256 verification failed after copying ${plan.filename}`);
  }
  await rename(tmpPath, destPath);
  return { copied: true, destPath, sha256: verifyHash };
}

function parseMaxTaskCounter(tasks) {
  let max = 0;
  for (const t of tasks) {
    const m = /^CC-(\d+)$/i.exec(t.taskIdStr || '');
    if (m) max = Math.max(max, Number(m[1]));
  }
  return Math.max(max, tasks.length);
}

export function loadSecureEnvUri(filePath, expectedDbName) {
  if (!existsSync(filePath)) {
    throw new Error(`Missing required environment file: ${filePath}`);
  }
  const st = lstatSync(filePath);
  if (!st.isFile() || (st.mode & 0o077)) {
    throw new Error(`Insecure permissions on ${filePath} (must be chmod 600).`);
  }
  const parsed = dotenv.parse(readFileSync(filePath));
  const uri = String(parsed.MONGODB_URI || '').trim();
  if (!uri) throw new Error(`MONGODB_URI is missing in ${filePath}`);
  const dbName = uri.split('?')[0].replace(/\/+$/, '').split('/').at(-1);
  if (dbName !== expectedDbName) {
    throw new Error(`Invalid database target in ${filePath}: expected "${expectedDbName}", got "${dbName || '(none)'}".`);
  }
  return uri;
}

export async function assertReadOnlyV1Roles(sourceClient) {
  const status = await sourceClient.db('admin').command({ connectionStatus: 1 });
  const roles = status?.authInfo?.authenticatedUserRoles || [];
  const hasWriteOrAdmin = roles.some(r =>
    r.role !== 'read' || (r.db !== 'teamproof')
  );
  if (roles.length === 0 || hasWriteOrAdmin) {
    throw new Error(`V1 connection is not strictly scoped read-only on "teamproof": ${JSON.stringify(roles)}`);
  }
}

/**
 * Controlled, idempotent V1 -> V2 migration.
 * Dry-run by default unless execute === true. Never writes to sourceDb.
 */
export async function runMigration({
  sourceDb,
  targetDb,
  targetClient = null,
  sourceUploadDir,
  targetUploadDir,
  execute = false,
  clearUnsupportedAttachments = false,
  beforeCommitHook = null,
}) {
  if (sourceDb.databaseName === targetDb.databaseName) {
    throw new Error('Source and target databases must be distinct.');
  }
  if (!['teamproof', 'teamproof_v1_rehearsal_src'].includes(sourceDb.databaseName)) {
    throw new Error(`Refusing migration from unapproved source DB "${sourceDb.databaseName}".`);
  }
  if (!['teamproof_v2', 'teamproof_v2_rehearsal'].includes(targetDb.databaseName)) {
    throw new Error(`Refusing migration to unapproved target DB "${targetDb.databaseName}".`);
  }

  const [users, projects, memberships, milestones, tasks, evidences, reviews, activities, notifications, ghActivities] =
    await Promise.all([
      sourceDb.collection('users').find({}).toArray(),
      sourceDb.collection('projects').find({}).toArray(),
      sourceDb.collection('memberships').find({}).toArray(),
      sourceDb.collection('milestones').find({}).toArray(),
      sourceDb.collection('tasks').find({}).toArray(),
      sourceDb.collection('evidences').find({}).toArray(),
      sourceDb.collection('evidencereviews').find({}).toArray(),
      sourceDb.collection('activities').find({}).toArray(),
      sourceDb.collection('notifications').find({}).toArray(),
      sourceDb.collection('githubactivities').find({}).toArray(),
    ]);

  // 1. Validate accounts & emails
  const seenEmails = new Set();
  const userIds = new Set();
  for (const u of users) {
    const email = String(u.email || '').trim().toLowerCase();
    if (!email || seenEmails.has(email)) throw new Error('Duplicate or invalid normalized email in source.');
    if (typeof u.passwordHash !== 'string' || !u.passwordHash.startsWith('$argon2')) {
      throw new Error(`Non-Argon2 password hash found for user ${u._id}`);
    }
    const existingByEmail = await targetDb.collection('users').findOne({ email });
    if (existingByEmail && String(existingByEmail._id) !== String(u._id)) {
      throw new Error(`Target DB already has a different account for normalized email (${u._id}).`);
    }
    seenEmails.add(email);
    userIds.add(String(u._id));
  }

  // 2. Validate relational integrity & unique keys
  const projectIds = new Set(projects.map(p => String(p._id)));
  const taskIds = new Set(tasks.map(t => String(t._id)));
  const evidenceIds = new Set(evidences.map(e => String(e._id)));
  for (const p of projects) {
    if (!userIds.has(String(p.owner))) throw new Error(`Orphan project owner on ${p._id}`);
  }
  for (const m of memberships) {
    if (!userIds.has(String(m.user)) || !projectIds.has(String(m.project))) {
      throw new Error(`Orphan membership ${m._id}`);
    }
    const dupMem = await targetDb.collection('memberships').findOne({ project: m.project, user: m.user });
    if (dupMem && String(dupMem._id) !== String(m._id)) {
      throw new Error(`Target DB membership conflict for project ${m.project}`);
    }
  }
  for (const t of tasks) {
    if (!projectIds.has(String(t.project))) throw new Error(`Orphan task ${t._id}`);
    if (t.assignee && !userIds.has(String(t.assignee))) throw new Error(`Orphan task assignee on ${t._id}`);
    const dupTask = await targetDb.collection('tasks').findOne({ project: t.project, taskIdStr: t.taskIdStr });
    if (dupTask && String(dupTask._id) !== String(t._id)) {
      throw new Error(`Target DB taskIdStr conflict (${t.taskIdStr}) on project ${t.project}`);
    }
  }
  for (const ev of evidences) {
    if (!projectIds.has(String(ev.project)) || !userIds.has(String(ev.contributor))) {
      throw new Error(`Orphan evidence ${ev._id}`);
    }
    if (ev.task && !taskIds.has(String(ev.task))) throw new Error(`Orphan evidence task on ${ev._id}`);
  }
  for (const r of reviews) {
    if (!evidenceIds.has(String(r.evidence)) || !userIds.has(String(r.reviewer))) {
      throw new Error(`Orphan review ${r._id}`);
    }
  }

  // 3. Validate attachments
  const attachmentPlans = [];
  const clearedAttachments = [];
  for (const ev of evidences) {
    if (!ev.fileUrl) continue;
    const check = await validateAttachmentFile(ev.fileUrl, sourceUploadDir);
    if (!check.ok) {
      if (!clearUnsupportedAttachments) {
        throw new Error(`Attachment validation failed for ${ev.evidenceIdStr || ev._id}: ${check.reason}`);
      }
      clearedAttachments.push({ evidenceId: String(ev._id), evidenceIdStr: ev.evidenceIdStr, reason: check.reason });
    } else {
      attachmentPlans.push({ evidenceId: String(ev._id), ...check });
    }
  }

  // 4. Prepare transformed records
  const clearedSet = new Set(clearedAttachments.map(c => c.evidenceId));
  const preparedUsers = users.map(u => ({
    _id: u._id,
    name: String(u.name).trim(),
    email: String(u.email).trim().toLowerCase(),
    passwordHash: u.passwordHash,
    sessionVersion: 0,
    avatar: u.avatar,
    role: u.role || 'student',
    bio: u.bio || '',
    createdAt: u.createdAt || new Date(),
    updatedAt: u.updatedAt || new Date(),
  }));

  const preparedProjects = projects.map(p => {
    const pTasks = tasks.filter(t => String(t.project) === String(p._id));
    const ownerMem = memberships.find(
      m => String(m.project) === String(p._id) && String(m.user) === String(p.owner) && m.role === 'owner'
    );
    const { githubConnection: _gc, ...rest } = p;
    return {
      ...rest,
      taskCounter: parseMaxTaskCounter(pTasks),
      ...(ownerMem ? { leaderMembership: ownerMem._id } : {}),
    };
  });

  const preparedEvidences = evidences.map(ev => {
    if (!clearedSet.has(String(ev._id))) return ev;
    const { fileUrl: _dropped, ...rest } = ev;
    return rest;
  });

  const summary = {
    mode: execute ? 'EXECUTE' : 'DRY_RUN',
    sourceDb: sourceDb.databaseName,
    targetDb: targetDb.databaseName,
    counts: {
      users: preparedUsers.length,
      projects: preparedProjects.length,
      memberships: memberships.length,
      milestones: milestones.length,
      tasks: tasks.length,
      evidences: preparedEvidences.length,
      evidencereviews: reviews.length,
      activities: activities.length,
      notifications: notifications.length,
      githubactivities: ghActivities.length,
      attachmentsValid: attachmentPlans.length,
      attachmentsCleared: clearedAttachments.length,
    },
    clearedAttachments,
    inserted: {},
    skippedExisting: {},
  };

  if (!execute) return summary;

  const collections = [
    ['users', preparedUsers],
    ['projects', preparedProjects],
    ['memberships', memberships],
    ['milestones', milestones],
    ['tasks', tasks],
    ['evidences', preparedEvidences],
    ['evidencereviews', reviews],
    ['activities', activities],
    ['notifications', notifications],
    ['githubactivities', ghActivities],
  ];

  // 5. Copy attachments first and track newly written files for failure cleanup
  const copiedFiles = [];
  try {
    for (const plan of attachmentPlans) {
      const res = await copyVerifiedAttachment(plan, targetUploadDir);
      if (res.copied) copiedFiles.push(res.destPath);
    }

    const applyWrites = async (session) => {
      const opts = session ? { session } : {};
      const inserted = {};
      const skippedExisting = {};
      const insertedIds = new Map();
      try {
        for (const [colName, docs] of collections) {
          let ins = 0;
          let skip = 0;
          const col = targetDb.collection(colName);
          const colInserted = [];
          for (const doc of docs) {
            const exists = await col.findOne({ _id: doc._id }, { projection: { _id: 1 }, ...opts });
            if (exists) {
              skip++;
            } else {
              await col.insertOne(doc, opts);
              colInserted.push(doc._id);
              ins++;
            }
          }
          if (colInserted.length) insertedIds.set(colName, colInserted);
          inserted[colName] = ins;
          skippedExisting[colName] = skip;
        }
        if (beforeCommitHook) await beforeCommitHook({ insertedIds, session });
        return { inserted, skippedExisting };
      } catch (err) {
        if (!session) {
          for (const [colName, ids] of insertedIds.entries()) {
            await targetDb.collection(colName).deleteMany({ _id: { $in: ids } });
          }
        }
        throw err;
      }
    };

    let writeStats;
    if (targetClient) {
      const session = targetClient.startSession();
      try {
        await session.withTransaction(async () => {
          writeStats = await applyWrites(session);
        });
      } catch (err) {
        const msg = String(err?.message || '');
        if (err?.code === 20 || /Transaction numbers are only allowed on a replica set/i.test(msg)) {
          writeStats = await applyWrites(null);
        } else {
          throw err;
        }
      } finally {
        await session.endSession();
      }
    } else {
      writeStats = await applyWrites(null);
    }

    summary.inserted = writeStats.inserted;
    summary.skippedExisting = writeStats.skippedExisting;
    return summary;
  } catch (err) {
    for (const file of copiedFiles) {
      await rm(file, { force: true }).catch(() => {});
    }
    throw err;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const execute = args.has('--execute');
  const clearUnsupportedAttachments = args.has('--clear-unsupported-attachments');
  const v1Uri = loadSecureEnvUri('.env.v1.readonly', 'teamproof');
  const v2Uri = loadSecureEnvUri('.env.v2.atlas', 'teamproof_v2');
  const sourceClient = new MongoClient(v1Uri, { serverSelectionTimeoutMS: 15000 });
  const targetClient = new MongoClient(v2Uri, { serverSelectionTimeoutMS: 15000 });
  try {
    await sourceClient.connect();
    await assertReadOnlyV1Roles(sourceClient);
    await targetClient.connect();
    const res = await runMigration({
      sourceDb: sourceClient.db('teamproof'),
      targetDb: targetClient.db('teamproof_v2'),
      targetClient,
      sourceUploadDir: 'apps/api/uploads',
      targetUploadDir: '.local/v2-runtime/uploads',
      execute,
      clearUnsupportedAttachments,
    });
    console.log(JSON.stringify(res, null, 2));
  } finally {
    await sourceClient.close();
    await targetClient.close();
  }
}
