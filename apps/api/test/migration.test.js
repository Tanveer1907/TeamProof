import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import argon2 from 'argon2';
import { MongoClient, ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testUri, validateAtlasV2Uri } from '../src/config/local.js';
import { assertReadOnlyV1Roles, loadSecureEnvUri, runMigration } from '../../../scripts/migrate-v1-to-v2.mjs';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

describe('V1 to V2 Synthetic Migration Rehearsal & Atlas Guard', () => {
  const baseUri = testUri.replace(/\/[^/]+$/, '');
  const sourceDbName = 'teamproof_v1_rehearsal_src';
  const targetDbName = 'teamproof_v2_rehearsal';
  const tempRoot = join('/tmp', 'tp_migration_rehearsal_' + randomUUID().slice(0, 8));
  const srcUploads = join(tempRoot, 'v1_uploads');
  const dstUploads = join(tempRoot, 'v2_uploads');

  let client;
  let srcDb;
  let dstDb;

  beforeAll(async () => {
    await mkdir(srcUploads, { recursive: true });
    await mkdir(dstUploads, { recursive: true });
    client = new MongoClient(baseUri, { directConnection: true, serverSelectionTimeoutMS: 5000 });
    await client.connect();
    srcDb = client.db(sourceDbName);
    dstDb = client.db(targetDbName);
    await srcDb.dropDatabase();
    await dstDb.dropDatabase();

    const pwHash = await argon2.hash('SyntheticRehearsal!2026');
    const uIds = [new ObjectId(), new ObjectId(), new ObjectId(), new ObjectId()];
    await srcDb.collection('users').insertMany(uIds.map((_id, i) => ({
      _id,
      name: `Synthetic Student ${i + 1}`,
      email: `Student.${i + 1}@Example.Invalid`,
      passwordHash: pwHash,
      role: 'student',
      avatar: `S${i + 1}`,
      bio: '',
    })));

    const projId = new ObjectId();
    await srcDb.collection('projects').insertOne({
      _id: projId,
      title: 'Synthetic V1 Project',
      description: 'Rehearsal project',
      owner: uIds[0],
      status: 'active',
    });

    const memIds = uIds.map(() => new ObjectId());
    await srcDb.collection('memberships').insertMany(uIds.map((u, i) => ({
      _id: memIds[i],
      project: projId,
      user: u,
      role: i === 0 ? 'owner' : 'member',
      status: 'active',
    })));

    const taskId = new ObjectId();
    await srcDb.collection('tasks').insertOne({
      _id: taskId,
      project: projId,
      taskIdStr: 'CC-4',
      title: 'Synthetic Task',
      assignee: uIds[1],
      status: 'In Review',
      createdBy: uIds[0],
    });

    await writeFile(join(srcUploads, 'valid_chart.png'), PNG_1X1);
    const evId = new ObjectId();
    await srcDb.collection('evidences').insertOne({
      _id: evId,
      project: projId,
      task: taskId,
      contributor: uIds[1],
      evidenceIdStr: 'EV-01',
      title: 'Valid PNG Evidence',
      description: 'Synthetic PNG attachment',
      category: 'Code Development',
      fileUrl: '/uploads/valid_chart.png',
      status: 'Verified',
    });

    await srcDb.collection('evidencereviews').insertOne({
      _id: new ObjectId(),
      evidence: evId,
      reviewer: uIds[0],
      decision: 'Verified',
      comment: 'Looks good',
    });
  });

  afterAll(async () => {
    if (srcDb) await srcDb.dropDatabase();
    if (dstDb) await dstDb.dropDatabase();
    if (client) await client.close();
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('rejects V1 or non-TLS Atlas URIs and enforces chmod 600 + read-only V1 roles', async () => {
    expect(() => validateAtlasV2Uri('mongodb+srv://user:pass@cluster.example/teamproof')).toThrow('Unsafe V2 Atlas');
    expect(() => validateAtlasV2Uri('mongodb://user:pass@host:27017/teamproof_v2')).toThrow('Unsafe V2 Atlas');

    const badEnv = join(tempRoot, '.env.bad');
    await writeFile(badEnv, 'MONGODB_URI=mongodb+srv://u:p@c.example/teamproof\n');
    await chmod(badEnv, 0o644);
    expect(() => loadSecureEnvUri(badEnv, 'teamproof')).toThrow('chmod 600');
    await chmod(badEnv, 0o600);
    expect(() => loadSecureEnvUri(badEnv, 'teamproof_v2')).toThrow('expected "teamproof_v2"');

    const mockClient = (roles) => ({ db: () => ({ command: async () => ({ authInfo: { authenticatedUserRoles: roles } }) }) });
    await expect(assertReadOnlyV1Roles(mockClient([{ role: 'atlasAdmin', db: 'admin' }]))).rejects.toThrow('read-only');
    await expect(assertReadOnlyV1Roles(mockClient([{ role: 'readWrite', db: 'teamproof' }]))).rejects.toThrow('read-only');
    await expect(assertReadOnlyV1Roles(mockClient([{ role: 'read', db: 'teamproof' }]))).resolves.toBeUndefined();
  });

  it('enforces source/destination DB isolation', async () => {
    await expect(runMigration({
      sourceDb: srcDb, targetDb: srcDb, sourceUploadDir: srcUploads, targetUploadDir: dstUploads,
    })).rejects.toThrow('distinct');
    await expect(runMigration({
      sourceDb: srcDb, targetDb: client.db('teamproof'), sourceUploadDir: srcUploads, targetUploadDir: dstUploads,
    })).rejects.toThrow('unapproved target DB');
  });

  it('rolls back inserted records and cleans up copied attachments on mid-migration failure without touching pre-existing data', async () => {
    const preExistingId = new ObjectId();
    await dstDb.collection('users').insertOne({
      _id: preExistingId, name: 'Existing V2 User', email: 'existing.v2@example.invalid',
      passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$fake$hash', sessionVersion: 0, role: 'student',
    });

    await expect(runMigration({
      sourceDb: srcDb,
      targetDb: dstDb,
      targetClient: client,
      sourceUploadDir: srcUploads,
      targetUploadDir: dstUploads,
      execute: true,
      beforeCommitHook: async () => { throw new Error('Simulated mid-migration crash'); },
    })).rejects.toThrow('Simulated mid-migration crash');

    expect(await dstDb.collection('users').countDocuments()).toBe(1);
    expect(await dstDb.collection('users').findOne({ _id: preExistingId })).toBeTruthy();
    expect(await dstDb.collection('projects').countDocuments()).toBe(0);
    expect(existsSync(join(dstUploads, 'valid_chart.png'))).toBe(false);

    await dstDb.collection('users').deleteOne({ _id: preExistingId });
  });

  it('performs dry-run without writing to target or source', async () => {
    const dry = await runMigration({
      sourceDb: srcDb, targetDb: dstDb, sourceUploadDir: srcUploads, targetUploadDir: dstUploads, execute: false,
    });
    expect(dry.mode).toBe('DRY_RUN');
    expect(dry.counts.users).toBe(4);
    expect(dry.counts.attachmentsValid).toBe(1);
    expect(await dstDb.collection('users').countDocuments()).toBe(0);
  });

  it('executes idempotently, preserves Argon2 passwords, backfills project fields, and copies attachments', async () => {
    const first = await runMigration({
      sourceDb: srcDb, targetDb: dstDb, targetClient: client,
      sourceUploadDir: srcUploads, targetUploadDir: dstUploads, execute: true,
    });
    expect(first.inserted.users).toBe(4);
    expect(first.inserted.projects).toBe(1);
    expect(first.inserted.evidences).toBe(1);

    const migratedUser = await dstDb.collection('users').findOne({ email: 'student.1@example.invalid' });
    expect(migratedUser.sessionVersion).toBe(0);
    expect(await argon2.verify(migratedUser.passwordHash, 'SyntheticRehearsal!2026')).toBe(true);

    const migratedProj = await dstDb.collection('projects').findOne({});
    expect(migratedProj.taskCounter).toBe(4);
    expect(migratedProj.leaderMembership).toBeTruthy();
    expect(existsSync(join(dstUploads, 'valid_chart.png'))).toBe(true);

    const second = await runMigration({
      sourceDb: srcDb, targetDb: dstDb, targetClient: client,
      sourceUploadDir: srcUploads, targetUploadDir: dstUploads, execute: true,
    });
    expect(second.inserted.users).toBe(0);
    expect(second.skippedExisting.users).toBe(4);
  });

  it('detects unique-index taskIdStr conflicts and aborts on missing attachments unless cleared', async () => {
    const proj = await dstDb.collection('projects').findOne({});
    const user = await dstDb.collection('users').findOne({});
    const srcProj = await srcDb.collection('projects').findOne({});

    // Simulate taskIdStr conflict in target with different _id
    const conflictTaskId = new ObjectId();
    await dstDb.collection('tasks').insertOne({
      _id: conflictTaskId, project: proj._id, taskIdStr: 'CC-99', title: 'Existing CC-99', createdBy: user._id,
    });
    const srcConflictTaskId = new ObjectId();
    await srcDb.collection('tasks').insertOne({
      _id: srcConflictTaskId, project: srcProj._id, taskIdStr: 'CC-99', title: 'Conflicting CC-99', createdBy: user._id,
    });
    await expect(runMigration({
      sourceDb: srcDb, targetDb: dstDb, sourceUploadDir: srcUploads, targetUploadDir: dstUploads, execute: true,
    })).rejects.toThrow('taskIdStr conflict');
    await dstDb.collection('tasks').deleteOne({ _id: conflictTaskId });
    await srcDb.collection('tasks').deleteOne({ _id: srcConflictTaskId });

    const badEvId = new ObjectId();
    const revId = new ObjectId();
    const reviewer = await srcDb.collection('users').findOne({ _id: { $ne: user._id } });
    await srcDb.collection('evidences').insertOne({
      _id: badEvId, project: srcProj._id, contributor: user._id, evidenceIdStr: 'EV-BAD',
      title: 'Missing Attachment', description: 'Missing file', category: 'Documentation',
      fileUrl: '/uploads/does_not_exist.pdf', status: 'Submitted',
    });
    await srcDb.collection('evidencereviews').insertOne({
      _id: revId, evidence: badEvId, reviewer: reviewer._id,
      decision: 'Verified', comment: 'Verified without attachment',
    });

    await expect(runMigration({
      sourceDb: srcDb, targetDb: dstDb, sourceUploadDir: srcUploads, targetUploadDir: dstUploads, execute: true,
    })).rejects.toThrow('EV-BAD');

    const cleared = await runMigration({
      sourceDb: srcDb, targetDb: dstDb, targetClient: client,
      sourceUploadDir: srcUploads, targetUploadDir: dstUploads,
      execute: true, clearUnsupportedAttachments: true,
    });
    expect(cleared.counts.attachmentsCleared).toBe(1);
    const savedBad = await dstDb.collection('evidences').findOne({ _id: badEvId });
    expect(savedBad.fileUrl).toBeUndefined();
    expect(savedBad.title).toBe('Missing Attachment');
    expect(savedBad.description).toBe('Missing file');
    const savedRev = await dstDb.collection('evidencereviews').findOne({ _id: revId });
    expect(savedRev.decision).toBe('Verified');
  });
});
