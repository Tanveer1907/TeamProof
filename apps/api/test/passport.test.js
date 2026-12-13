import { createHash, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { cookieName, testUri } from '../src/config/local.js';
import { connectDB, closeDB } from '../src/config/db.js';
import { User } from '../src/models/User.js';
import { Session } from '../src/models/Session.js';
import { Project } from '../src/models/Project.js';
import { Membership } from '../src/models/Membership.js';
import { Evidence } from '../src/models/Evidence.js';
import { GitHubActivity } from '../src/models/GitHubActivity.js';

const HEX_24 = /^[0-9a-f]{24}$/;

describe('Private Passport GET /api/v1/passport/me', () => {
  const api = '/api/v1';
  const password = randomUUID();
  let aliceCookie;
  let bobCookie;
  let aliceUser;
  let bobUser;

  const as = (cookie, method, url) => request(app)[method](url).set('Cookie', cookie);
  const noStore = response => expect(response.headers['cache-control']).toBe('private, no-store');

  const registerUser = async (name) => {
    const email = `${randomUUID()}@example.invalid`;
    const res = await request(app)
      .post(`${api}/auth/register`)
      .send({ name, email, password })
      .expect(201);
    return {
      cookie: res.headers['set-cookie'][0].split(';')[0],
      user: res.body.user,
    };
  };

  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');

    const alice = await registerUser('Alice Reader');
    const bob = await registerUser('Bobby Collaborator');
    aliceCookie = alice.cookie;
    aliceUser = alice.user;
    bobCookie = bob.cookie;
    bobUser = bob.user;
  });

  afterAll(closeDB);

  it('rejects anonymous, expired and legacy-cookie requests, rejects query/body overrides, and enforces no-store', async () => {
    const anon = await request(app).get(`${api}/passport/me`).expect(401);
    expect(anon.headers['cache-control']).toBe('private, no-store');

    for (const legacy of ['teamproof_session', 'teamproof_v2_session']) {
      noStore(await as(aliceCookie.replace(cookieName, legacy), 'get', `${api}/passport/me`).expect(401));
    }

    const expUser = await registerUser('Expired User');
    const expSessionId = expUser.cookie.split('=')[1];
    await Session.updateOne({ sessionId: expSessionId }, { $set: { expiresAt: new Date(Date.now() - 60_000) } });
    noStore(await as(expUser.cookie, 'get', `${api}/passport/me`).expect(401));

    const queryErr = await as(aliceCookie, 'get', `${api}/passport/me?userId=${bobUser._id}`).expect(400);
    expect(queryErr.headers['cache-control']).toBe('private, no-store');
    expect(queryErr.body).toEqual({ error: 'Invalid passport request' });

    const bodyErr = await as(aliceCookie, 'get', `${api}/passport/me`)
      .send({ userId: bobUser._id })
      .expect(400);
    expect(bodyErr.body).toEqual({ error: 'Invalid passport request' });
    noStore(bodyErr);
    const cursorErr = await as(aliceCookie, 'get', api + '/passport/me')
      .query({ after: bobUser._id }).expect(400);
    noStore(cursorErr);
    expect(cursorErr.body).toEqual({ error: 'Invalid passport request' });

    await as(aliceCookie, 'get', `${api}/passport/${bobUser._id}`).expect(404);
    const first = await as(aliceCookie, 'get', `${api}/passport/me`).expect(200);
    const projects = await as(aliceCookie, 'get', `${api}/passport/me/projects`).expect(200);
    noStore(projects);
    expect(projects.body).toEqual(first.body.projects);
  });

  it('keeps early errors private without changing origin checks or unrelated routes', async () => {
    const path = api + '/passport/me';
    const get = () => as(aliceCookie, 'get', path);
    noStore(await get().set('Content-Length', '0').expect(200));
    noStore(await request(app).get(path + '/missing').expect(404));
    const health = await request(app).get('/api/health').expect(200);
    expect(health.headers['cache-control']).toBeUndefined();

    const projects = vi.spyOn(Membership, 'aggregate');
    const evidence = vi.spyOn(Evidence, 'aggregate');
    try {
      const malformed = await get().type('json').send('{').expect(400);
      noStore(malformed);
      expect(malformed.body).toEqual({ error: 'Request rejected' });
      const denied = await get().set('Origin', 'https://example.invalid').expect(403);
      noStore(denied);
      expect(denied.text).toBe('Forbidden');
      expect(denied.headers['access-control-allow-origin']).toBeUndefined();
      for (const invalid of [
        get().type('text').send('nonempty'),
        get().type('application/octet-stream').send(Buffer.from('bytes')),
        get().type('form').send('name=unwanted'),
        get().type('json').send({}),
        get().query({ userId: 'other' }),
      ]) {
        const result = await invalid.expect(400);
        noStore(result);
        expect(result.body).toEqual({ error: 'Invalid passport request' });
      }
      expect(projects).not.toHaveBeenCalled();
      expect(evidence).not.toHaveBeenCalled();
    } finally {
      projects.mockRestore();
      evidence.mockRestore();
    }
  });

  it('returns empty private passport for a new user, sanitizes non-initial avatar, and reflects profile edits', async () => {
    const fresh = await registerUser('New Person');
    await User.updateOne({ _id: fresh.user._id }, { $unset: { avatar: 1, bio: 1 } });

    const emptyRes = await as(fresh.cookie, 'get', `${api}/passport/me`).expect(200);
    expect(emptyRes.headers['cache-control']).toBe('private, no-store');
    expect(Object.keys(emptyRes.body).sort()).toEqual([
      'legacyEvidence',
      'officialContributions',
      'profile',
      'projects',
    ]);
    expect(emptyRes.body).toEqual({
      profile: {
        name: 'New Person',
        avatar: '',
        bio: '',
        visibility: 'private',
      },
      projects: { items: [], next: null },
      legacyEvidence: { items: [], next: null },
      officialContributions: { availability: 'available', items: [], next: null },
    });
    expect(emptyRes.body.profile).not.toHaveProperty('_id');
    expect(emptyRes.body.profile).not.toHaveProperty('email');
    expect(emptyRes.body.profile).not.toHaveProperty('role');
    expect(emptyRes.body.profile).not.toHaveProperty('passwordHash');

    await User.updateOne({ _id: fresh.user._id }, { $set: { avatar: 'https://example.invalid/pic.png' } });
    const urlAvatarRes = await as(fresh.cookie, 'get', `${api}/passport/me`).expect(200);
    expect(urlAvatarRes.body.profile.avatar).toBe('');

    await User.updateOne({ _id: fresh.user._id }, { $set: { avatar: 'NP' } });
    await as(fresh.cookie, 'patch', `${api}/auth/profile`)
      .send({ name: 'Updated Person', bio: 'Systems researcher' })
      .expect(200);

    const editedRes = await as(fresh.cookie, 'get', `${api}/passport/me`).expect(200);
    expect(editedRes.body.profile).toEqual({
      name: 'Updated Person',
      avatar: 'UP',
      bio: 'Systems researcher',
      visibility: 'private',
    });
  });

  it('scopes projects and evidence to active memberships and actor, preserves provenance, and hides data when membership ends', async () => {
    const pActive = await Project.create({
      title: 'Active Project',
      description: 'Active',
      owner: aliceUser._id,
      status: 'active',
    });
    const pCompleted = await Project.create({
      title: 'Completed Project',
      description: 'Completed',
      owner: bobUser._id,
      status: 'completed',
    });
    const pArchived = await Project.create({
      title: 'Archived Project',
      description: 'Archived',
      owner: bobUser._id,
      status: 'archived',
    });
    const pOwnerOnly = await Project.create({
      title: 'Owner Only Without Membership',
      description: 'No membership row',
      owner: aliceUser._id,
      status: 'active',
    });
    const pInvited = await Project.create({
      title: 'Invited Project',
      description: 'Invited',
      owner: bobUser._id,
      status: 'active',
    });
    const pLeft = await Project.create({
      title: 'Left Project',
      description: 'Left',
      owner: bobUser._id,
      status: 'active',
    });
    const pUnrelated = await Project.create({
      title: 'Bob Only Project',
      description: 'Unrelated',
      owner: bobUser._id,
      status: 'active',
    });

    const orphan = new mongoose.Types.ObjectId();
    await Membership.create([
      { project: pActive._id, user: aliceUser._id, role: 'owner', status: 'active' },
      { project: pCompleted._id, user: aliceUser._id, role: 'member', status: 'active' },
      { project: pArchived._id, user: aliceUser._id, role: 'faculty_reviewer', status: 'active' },
      { project: pInvited._id, user: aliceUser._id, role: 'member', status: 'invited' },
      { project: pLeft._id, user: aliceUser._id, role: 'member', status: 'left' },
      { project: orphan, user: aliceUser._id, role: 'member', status: 'active' },
      { project: pActive._id, user: bobUser._id, role: 'member', status: 'active' },
      { project: pCompleted._id, user: bobUser._id, role: 'owner', status: 'active' },
      { project: pUnrelated._id, user: bobUser._id, role: 'owner', status: 'active' },
    ]);

    const t1 = new Date('2026-01-10T10:00:00.000Z');
    const t2 = new Date('2026-01-11T12:30:00.000Z');

    const [evSubmitted, evVerified, evNeedsChanges, evLeftProj, evBobShared] = await Evidence.create([
      {
        project: pActive._id,
        contributor: aliceUser._id,
        evidenceIdStr: 'EV-01',
        title: 'API Schema',
        description: 'Submitted work',
        fileUrl: '/uploads/secret.pdf',
        externalUrl: 'https://example.invalid/doc',
        requestedReviewer: bobUser._id,
        status: 'Submitted',
        submittedAt: t1,
      },
      {
        project: pCompleted._id,
        contributor: aliceUser._id,
        evidenceIdStr: 'EV-02',
        title: 'Integration Suite',
        description: 'Verified work',
        status: 'Verified',
        submittedAt: t2,
      },
      {
        project: pArchived._id,
        contributor: aliceUser._id,
        evidenceIdStr: 'EV-03',
        title: 'Design Notes',
        description: 'Needs changes',
        status: 'Needs Changes',
        submittedAt: null,
      },
      {
        project: pLeft._id,
        contributor: aliceUser._id,
        evidenceIdStr: 'EV-04',
        title: 'Old Left Work',
        description: 'Should stay hidden',
        status: 'Verified',
        submittedAt: t2,
      },
      {
        project: pActive._id,
        contributor: bobUser._id,
        evidenceIdStr: 'EV-05',
        title: 'Bob Shared Work',
        description: 'Other member evidence',
        status: 'Verified',
        submittedAt: t2,
      },
    ]);

    await GitHubActivity.create({
      project: pActive._id,
      contributor: aliceUser._id,
      activityType: 'commit',
      repository: 'example/repo',
      githubUsername: 'alice-gh',
      title: 'Commit should not appear in passport',
      externalUrl: 'https://example.invalid/commit/1',
    });

    await Evidence.create([orphan, pOwnerOnly._id, pInvited._id].map(project => ({
      project, contributor: aliceUser._id, evidenceIdStr: 'EV-PRIVATE',
      title: 'Ineligible evidence', description: 'Excluded from both views', status: 'Verified',
    })));

    // Compare the actual scoped rows, including private fields, without logging their contents.
    const actors = [aliceUser._id, bobUser._id];
    const snapshot = async () => {
      const rows = await Promise.all([
        User.find({ _id: { $in: actors } }).sort({ _id: 1 }).lean(),
        Project.find({ owner: { $in: actors } }).sort({ _id: 1 }).lean(),
        Membership.find({ user: { $in: actors } }).sort({ _id: 1 }).lean(),
        Evidence.find({ contributor: { $in: actors } }).sort({ _id: 1 }).lean(),
        GitHubActivity.find({ contributor: { $in: actors } }).sort({ _id: 1 }).lean(),
      ]);
      return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    };
    const beforeRead = await snapshot();
    const beforeEvidenceCount = await Evidence.countDocuments({});
    const beforeProjectCount = await Project.countDocuments({});

    const aliceRes = await as(aliceCookie, 'get', `${api}/passport/me`).expect(200);
    const bobRes = await as(bobCookie, 'get', `${api}/passport/me`).expect(200);
    expect(await snapshot()).toBe(beforeRead);
    noStore(aliceRes);
    noStore(bobRes);
    expect(bobRes.body.projects.items.map(p => p.projectId)).toEqual([
      String(pUnrelated._id), String(pCompleted._id), String(pActive._id),
    ]);
    expect(aliceRes.body.projects.items.map(p => [p.status, p.role])).toEqual([
      ['archived', 'faculty_reviewer'], ['completed', 'member'], ['active', 'owner'],
    ]);
    expect(aliceRes.body.profile.name).toBe('Alice Reader');
    expect(bobRes.body.profile.name).toBe('Bobby Collaborator');

    expect(aliceRes.body.projects.items.map(p => p.projectId)).toEqual([
      String(pArchived._id),
      String(pCompleted._id),
      String(pActive._id),
    ]);
    for (const item of aliceRes.body.projects.items) {
      expect(Object.keys(item).sort()).toEqual(['projectId', 'role', 'status', 'title']);
      expect(item.projectId).toMatch(HEX_24);
    }
    expect(aliceRes.body.projects.items.map(p => p.projectId)).not.toContain(String(pOwnerOnly._id));
    expect(aliceRes.body.projects.items.map(p => p.projectId)).not.toContain(String(pInvited._id));
    expect(aliceRes.body.projects.items.map(p => p.projectId)).not.toContain(String(pLeft._id));
    expect(aliceRes.body.projects.items.map(p => p.projectId)).not.toContain(String(pUnrelated._id));

    expect(aliceRes.body.legacyEvidence.items).toEqual([
      {
        source: 'evidence',
        evidenceId: String(evNeedsChanges._id),
        projectId: String(pArchived._id),
        projectTitle: 'Archived Project',
        evidenceIdStr: 'EV-03',
        title: 'Design Notes',
        submittedAt: null,
        reviewStatus: 'Needs Changes',
      },
      {
        source: 'evidence',
        evidenceId: String(evVerified._id),
        projectId: String(pCompleted._id),
        projectTitle: 'Completed Project',
        evidenceIdStr: 'EV-02',
        title: 'Integration Suite',
        submittedAt: t2.toISOString(),
        reviewStatus: 'Verified',
      },
      {
        source: 'evidence',
        evidenceId: String(evSubmitted._id),
        projectId: String(pActive._id),
        projectTitle: 'Active Project',
        evidenceIdStr: 'EV-01',
        title: 'API Schema',
        submittedAt: t1.toISOString(),
        reviewStatus: 'Submitted',
      },
    ]);

    const serializedAlice = JSON.stringify(aliceRes.body);
    expect(serializedAlice).not.toContain('secret.pdf');
    expect(serializedAlice).not.toContain('Commit should not appear');
    expect(serializedAlice).not.toContain(String(evBobShared._id));
    expect(serializedAlice).not.toContain(String(evLeftProj._id));
    expect(aliceRes.body.officialContributions).toEqual({ availability: 'available', items: [], next: null });

    expect(bobRes.body.legacyEvidence.items.map(e => e.evidenceId)).toEqual([String(evBobShared._id)]);
    expect(await Evidence.countDocuments({})).toBe(beforeEvidenceCount);
    expect(await Project.countDocuments({})).toBe(beforeProjectCount);

    // End Alice's active owner membership on pActive: both pActive and evSubmitted must disappear
    await Membership.updateOne({ project: pActive._id, user: aliceUser._id }, { $set: { status: 'left' } });
    const afterLeave = await as(aliceCookie, 'get', `${api}/passport/me`).expect(200);
    noStore(afterLeave);
    expect((await as(bobCookie, 'get', api + '/passport/me').expect(200)).body).toEqual(bobRes.body);
    expect(afterLeave.body.projects.items.map(p => p.projectId)).toEqual([
      String(pArchived._id),
      String(pCompleted._id),
    ]);
    expect(afterLeave.body.legacyEvidence.items.map(e => e.evidenceId)).toEqual([
      String(evNeedsChanges._id),
      String(evVerified._id),
    ]);
    expect((await Evidence.findById(evSubmitted._id)).status).toBe('Submitted');
    const collections = await mongoose.connection.db.listCollections().toArray();
    expect(collections.map(c => c.name)).not.toContain('passports');
  });

  it('paginates at 20/21 eligible rows with interleaved ineligible rows and returns generic 500 on read failure', async () => {
    const pagedUser = await registerUser('Paged User');
    const otherUser = await registerUser('Other User');

    const eligibleProjects = [];
    for (let i = 0; i < 20; i++) {
      const proj = await Project.create({
        title: `Paged Project ${i + 1}`,
        description: 'Paged',
        owner: pagedUser.user._id,
        status: 'active',
      });
      await Membership.create({ project: proj._id, user: pagedUser.user._id, role: 'member', status: 'active' });
      eligibleProjects.push(proj);
    }

    const leftProj = await Project.create({
      title: 'Interleaved Left Project',
      description: 'Left',
      owner: otherUser.user._id,
      status: 'active',
    });
    await Membership.create({ project: leftProj._id, user: pagedUser.user._id, role: 'member', status: 'left' });

    const targetProj = eligibleProjects[0];
    const eligibleEvidence = [];
    for (let i = 0; i < 20; i++) {
      const ev = await Evidence.create({
        project: targetProj._id,
        contributor: pagedUser.user._id,
        evidenceIdStr: `EV-P-${i + 1}`,
        title: `Paged Evidence ${i + 1}`,
        description: 'Paged evidence',
        status: 'Submitted',
      });
      eligibleEvidence.push(ev);
    }
    await Evidence.create({
      project: leftProj._id,
      contributor: pagedUser.user._id,
      evidenceIdStr: 'EV-INELIGIBLE',
      title: 'Ineligible Left Evidence',
      description: 'Should not count',
      status: 'Verified',
    });

    const at20 = await as(pagedUser.cookie, 'get', `${api}/passport/me`).expect(200);
    const ids = records => records.map(row => String(row._id)).sort().reverse().slice(0, 20);
    expect(at20.body.projects.items.map(p => p.projectId)).toEqual(ids(eligibleProjects));
    expect(at20.body.legacyEvidence.items.map(e => e.evidenceId)).toEqual(ids(eligibleEvidence));
    expect(at20.body.projects.items).toHaveLength(20);
    expect(at20.body.projects.next).toBeNull();
    expect(at20.body.legacyEvidence.items).toHaveLength(20);
    expect(at20.body.legacyEvidence.next).toBeNull();

    const proj21 = await Project.create({
      title: 'Paged Project 21',
      description: '21st',
      owner: pagedUser.user._id,
      status: 'completed',
    });
    await Membership.create({ project: proj21._id, user: pagedUser.user._id, role: 'owner', status: 'active' });
    const projectsOnly = await as(pagedUser.cookie, 'get', api + '/passport/me').expect(200);
    expect(projectsOnly.body.projects.items.map(p => p.projectId)).toEqual(ids([...eligibleProjects, proj21]));
    expect(projectsOnly.body.projects.next).toBe(ids([...eligibleProjects, proj21]).at(-1));
    expect(projectsOnly.body.legacyEvidence).toEqual(at20.body.legacyEvidence);
    const ev21 = await Evidence.create({
      project: targetProj._id,
      contributor: pagedUser.user._id,
      evidenceIdStr: 'EV-P-21',
      title: 'Paged Evidence 21',
      description: '21st evidence',
      status: 'Verified',
    });

    const at21 = await as(pagedUser.cookie, 'get', `${api}/passport/me`).expect(200);
    expect(at21.body.projects).toEqual(projectsOnly.body.projects);
    expect(at21.body.legacyEvidence.items.map(e => e.evidenceId)).toEqual(ids([...eligibleEvidence, ev21]));
    expect((await as(pagedUser.cookie, 'get', api + '/passport/me').expect(200)).body).toEqual(at21.body);
    expect(at21.body.projects.items).toHaveLength(20);
    expect(at21.body.projects.items[0].projectId).toBe(String(proj21._id));
    expect(at21.body.projects.next).toBe(at21.body.projects.items[19].projectId);
    expect(at21.body.projects.next).toMatch(HEX_24);

    expect(at21.body.legacyEvidence.items).toHaveLength(20);
    expect(at21.body.legacyEvidence.items[0].evidenceId).toBe(String(ev21._id));
    expect(at21.body.legacyEvidence.next).toBe(at21.body.legacyEvidence.items[19].evidenceId);
    expect(at21.body.legacyEvidence.next).toMatch(HEX_24);

    const spy = vi.spyOn(Membership, 'aggregate').mockRejectedValueOnce(new Error('sensitive internal detail'));
    try {
      const errRes = await as(pagedUser.cookie, 'get', `${api}/passport/me`).expect(500);
      noStore(errRes);
      expect(errRes.body).toEqual({ error: 'Unable to load passport' });
      expect(JSON.stringify(errRes.body)).not.toContain('sensitive internal detail');
    } finally {
      spy.mockRestore();
    }
  });

  it('returns no partial passport or internal details when evidence fails', async () => {
    const spy = vi.spyOn(Evidence, 'aggregate').mockRejectedValueOnce(new Error('private fixture detail'));
    try {
      const res = await as(bobCookie, 'get', api + '/passport/me').expect(500);
      noStore(res);
      expect(res.body).toEqual({ error: 'Unable to load passport' });
    } finally {
      spy.mockRestore();
    }
  });
});
