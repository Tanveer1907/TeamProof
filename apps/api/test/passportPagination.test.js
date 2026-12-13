import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { testUri } from '../src/config/local.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { Evidence } from '../src/models/Evidence.js';
import { Membership } from '../src/models/Membership.js';
import { Project } from '../src/models/Project.js';
import { Session } from '../src/models/Session.js';

const me = '/api/v1/passport/me';
const sections = [
  { path: 'projects', key: 'projects', id: 'projectId', model: Membership, other: Evidence },
  { path: 'evidence', key: 'legacyEvidence', id: 'evidenceId', model: Evidence, other: Membership },
];

async function register() {
  const result = await request(app).post('/api/v1/auth/register')
    .send({ name: 'Page Reader', email: randomUUID() + '@example.invalid', password: randomUUID() })
    .expect(201);
  return { id: result.body.user._id, cookie: result.headers['set-cookie'][0].split(';')[0] };
}

const get = (actor, path) => request(app).get(path).set('Cookie', actor.cookie);
async function checked(req, status = 200) {
  const res = await req.expect(status);
  expect(res.headers['cache-control']).toBe('private, no-store');
  return res.body;
}

// Give each test its own readers. IDs decrease by rank, independent of insertion
// time, with gaps for hidden records and entirely absent cursor values.
async function fixture(projectCount, evidenceCount) {
  const actor = await register();
  const peer = await register();
  const prefix = randomBytes(10).toString('hex');
  const id = (base, rank) => prefix + (base - rank * 4).toString(16);
  const project = rank => ({
    _id: id(0x8000, rank), title: 'Team ' + rank, description: 'Private project',
    owner: peer.id, status: ['completed', 'archived', 'active'][rank % 3],
  });
  const visible = Array.from({ length: projectCount }, (_, i) => project(i));
  const hidden = { ...project(0), _id: id(0x8000, 19.5), title: 'Former team' };
  await Project.insertMany([...visible, hidden]);
  await Membership.insertMany([
    ...visible.map(p => ({ user: actor.id, project: p._id, role: 'member' })),
    ...visible.map(p => ({ user: peer.id, project: p._id, role: 'owner' })),
    { user: actor.id, project: hidden._id, status: 'left' },
    { user: peer.id, project: hidden._id, role: 'owner' },
  ]);

  const submission = (rank, p, author) => ({
    _id: id(0xc000, rank), project: p._id, contributor: author.id,
    evidenceIdStr: 'EV-' + rank, title: 'Work ' + rank, description: 'Private note',
    status: ['Verified', 'Submitted', 'Needs Changes'][rank % 3] ?? 'Submitted',
    submittedAt: new Date(Date.UTC(2026, 0, 1) + rank * 60000),
    fileUrl: '/uploads/private.pdf',
  });
  const own = Array.from({ length: evidenceCount }, (_, i) => submission(i, visible[i % projectCount], actor));
  const foreign = submission(19.5, hidden, peer);
  const excluded = [submission(9.5, hidden, actor), foreign];
  if (visible.length) excluded.push(submission(0.5, visible[0], peer));
  await Evidence.insertMany([...own, ...excluded]);

  const projects = visible.map(p => ({ projectId: p._id, title: p.title, status: p.status, role: 'member' }));
  const evidence = own.map((e, i) => ({
    source: 'evidence', evidenceId: e._id, projectId: e.project, projectTitle: visible[i % projectCount].title,
    evidenceIdStr: e.evidenceIdStr, title: e.title, submittedAt: e.submittedAt.toISOString(), reviewStatus: e.status,
  }));
  return { actor, peer, projects, evidence, hidden, foreign, id };
}

describe('Private Passport continuations', () => {
  let reader;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    reader = await register();
  });
  afterAll(closeDB);

  it.each([[0, 0], [1, 41], [20, 40], [21, 21], [40, 20], [41, 1]])(
    'returns every eligible row once for %i projects and %i submissions',
    async (projectCount, evidenceCount) => {
      const data = await fixture(projectCount, evidenceCount);
      const passport = await checked(get(data.actor, me));
      for (const { path, key, id } of sections) {
        const rows = data[path];
        let url = me + '/' + path;
        for (let start = 0; start < Math.max(1, rows.length); start += 20) {
          const page = await checked(get(data.actor, url));
          const items = rows.slice(start, start + 20);
          const next = start + 20 < rows.length ? items.at(-1)[id] : null;
          expect(page).toEqual({ items, next });
          if (start === 0) expect(page).toEqual(passport[key]);
          url = me + '/' + path + '?after=' + page.next;
        }
        if (rows.length) {
          const end = me + '/' + path + '?after=' + rows.at(-1)[id];
          expect(await checked(get(data.actor, end))).toEqual({ items: [], next: null });
        }
      }
    }
  );

  it('rechecks both sections when the boundary and an unseen membership become inaccessible', async () => {
    const data = await fixture(41, 41);
    const first = await checked(get(data.actor, me));
    const revoked = [data.projects[19].projectId, data.projects[21].projectId];
    const change = await Membership.updateMany(
      { user: data.actor.id, project: { $in: revoked } }, { $set: { status: 'left' } }
    );
    expect(change.modifiedCount).toBe(2);

    for (const { path, key } of sections) {
      const cursor = first[key].next;
      const read = (actor, after) => checked(get(actor, me + '/' + path + '?after=' + after));
      const items = data[path].slice(20).filter(item => !revoked.includes(item.projectId));
      expect(items).toHaveLength(20);
      const foreign = path === 'projects' ? data.hidden._id : data.foreign._id;
      const absent = data.id(path === 'projects' ? 0x8000 : 0xc000, 19.75);
      for (const after of [cursor, foreign, absent]) {
        expect(await read(data.actor, after)).toEqual({ items, next: null });
      }
      const peerPage = await read(data.peer, cursor);
      if (path === 'projects') {
        const ids = peerPage.items.map(item => item.projectId);
        expect(ids).toEqual([data.hidden._id, ...data.projects.slice(20, 39).map(p => p.projectId)]);
        expect(peerPage.items.every(item => item.role === 'owner')).toBe(true);
        expect(peerPage.next).toBe(ids.at(-1));
      } else {
        expect(peerPage.items).toHaveLength(1);
        expect(peerPage.items[0].projectId).toBe(data.hidden._id);
        expect(peerPage.items[0].evidenceId).toBe(data.foreign._id);
        expect(peerPage.next).toBeNull();
      }
    }
  });

  for (const { path, model, other } of sections) {
    const route = me + '/' + path;
    it(path + ' enforces session, scalar cursor and body rules before aggregation', async () => {
      const expired = await register();
      await Session.updateOne({ user: expired.id }, { $set: { expiresAt: new Date(0) } });
      const spy = vi.spyOn(model, 'aggregate');
      try {
        await checked(request(app).get(route), 401);
        await checked(get(expired, route), 401);
        const valid = 'abcdef0123456789abcdef01';
        for (const query of [
          'after', 'after=', '?after=' + valid, 'after=abc', 'after=' + valid.toUpperCase(), 'after=' + valid + '%20',
          'after=%20' + valid, 'after=' + valid + '&after=' + valid,
          'after%5B%5D=' + valid, 'after%5Bx%5D=' + valid,
          'after=' + valid + '&limit=2', 'userId=' + expired.id, 'projectId=' + valid,
        ]) {
          expect(await checked(get(reader, route + '?' + query), 400)).toEqual({ error: 'Invalid passport request' });
        }
        for (const req of [
          get(reader, route).send({ userId: expired.id }),
          get(reader, route).type('text').send('body'),
          get(reader, me + '?after=' + valid),
        ]) {
          expect(await checked(req, 400)).toEqual({ error: 'Invalid passport request' });
        }
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it(path + ' queries only its own section and hides reader failures', async () => {
      const unrelated = vi.spyOn(other, 'aggregate');
      const selected = vi.spyOn(model, 'aggregate');
      try {
        const url = route + '?after=' + reader.id;
        expect(await checked(get(reader, url))).toEqual({ items: [], next: null });
        selected.mockRejectedValueOnce(new Error('private fixture detail'));
        expect(await checked(get(reader, url), 500)).toEqual({ error: 'Unable to load passport' });
        expect(unrelated).not.toHaveBeenCalled();
      } finally {
        selected.mockRestore();
        unrelated.mockRestore();
      }
    });
  }
});
