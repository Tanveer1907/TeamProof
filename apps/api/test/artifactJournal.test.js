import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';
import { ArtifactRevision } from '../src/models/ArtifactRevision.js';
import { Membership } from '../src/models/Membership.js';

const api = '/api/v1';
const get = (user, url) => request(app).get(url).set('Cookie', user.cookie);
const post = (user, url, body) => request(app).post(url).set('Cookie', user.cookie).send(body);
const baseline = { id: 'R-1', text: 'Document the split', acceptance: 'Identify the training subset' };
const draft = (dna, expectedRevision = 0, overrides) => ({
  expectedRevision, dnaId: dna.id, requirementId: dna.requirements[0].id,
  kind: 'Notebook', locator: 'Notebook A · cell 8', role: 'Analyst', workDate: '2024-02-29',
  change: 'Recorded the split', basis: 'The note lists the split ratio',
  limitation: 'No independent reproduction', availability: 'unavailable', ...overrides,
});

async function checked(req, status = 200) {
  const res = await req.expect(status);
  expect(res.headers['cache-control']).toBe('private, no-store');
  if (status >= 400) expect(res.body).toEqual({ error: expect.any(String) });
  return res.body;
}

async function register(name) {
  const email = randomUUID() + '@example.invalid';
  const res = await request(app).post(api + '/auth/register')
    .send({ name, email, password: randomUUID() }).expect(201);
  return { id: res.body.user._id, email, cookie: res.headers['set-cookie'][0].split(';')[0] };
}

describe('Private evidence revision journals', () => {
  let owner, author, peer, outsider;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    owner = await register('Project leader');
    author = await register('Evidence contributor');
    peer = await register('Peer reader');
    outsider = await register('Other student');
  });
  afterAll(closeDB);

  async function workspace(category = 'Research and Planning') {
    const result = await post(owner, api + '/projects', {
      title: 'Private observations', description: 'Synthetic team',
    }).expect(201);
    const project = result.body.project._id;
    const base = api + '/projects/' + project;
    await Membership.insertMany([author, peer].map(actor => ({ project, user: actor.id })));
    const submit = async (user, category) => {
      const res = await post(user, base + '/evidence', {
        category, title: 'Submission', description: 'Original private evidence',
      }).expect(201);
      return res.body.evidence._id;
    };
    const approve = async (domain = 'Research', parentId = null, requirement = baseline) => {
      const { revision } = await checked(post(owner, base + '/dna', {
        reviewed: true, parentId, reason: 'Approved scope',
        content: {
          domain, requirements: [requirement], problem: 'Missing context', objectives: 'Trace changes',
          approach: 'Manual review', deliverables: 'Notes', responsibilities: 'Team',
        },
      }), 201);
      return { id: revision.id, version: revision.version, requirements: [requirement] };
    };
    const id = await submit(author, category);
    const journal = evidence => base + '/evidence/' + evidence + '/journal';
    return { base, project, id, url: journal(id), journal, submit, approve };
  }

  it('keeps each research citation tied to its original approval without changing evidence or the Passport', async () => {
    const { base, id, url, approve } = await workspace();
    const empty = { domain: 'Research', dna: null, canAppend: false, latest: 0, entries: [], older: null };
    expect(await checked(get(author, url))).toEqual(empty);
    const dna = await approve();
    expect(await checked(get(author, url))).toEqual({ ...empty, dna, canAppend: true });
    const snapshot = async () => ({
      evidence: (await get(author, base + '/evidence/' + id).expect(200)).body,
      passport: await checked(get(author, api + '/passport/me')),
      attribution: await checked(get(author, base + '/attributions/' + id)),
    });
    const before = await snapshot();
    expect(before.passport.legacyEvidence.items.some(item => item.evidenceId === id)).toBe(true);
    expect(before.attribution.state).toBe('none');
    const { expectedRevision, ...fields } = draft(dna);
    const response = await checked(post(author, url, {
      expectedRevision, ...fields, role: '  Analyst ', locator: ' Notebook A · cell 8 ',
    }), 201);
    const { entry } = response;
    expect(response).toEqual({ entry: {
      ...fields, revision: 1, recordedAt: new Date(entry.recordedAt).toISOString(),
      dnaVersion: 1, requirementText: baseline.text, acceptance: baseline.acceptance,
      findings: expect.any(Array), questions: expect.any(Array),
    } });
    for (const items of [entry.findings, entry.questions]) {
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) expect(item).toMatch(/\S/);
    }
    expect(entry.findings.join(' ')).toMatch(/authorship is unverified/i);
    expect(entry.findings.join(' ')).toMatch(/unavailable/i);
    expect(entry.questions.join(' ')).toMatch(/method|reproduce/i);
    expect(JSON.stringify(entry)).not.toContain(author.email);
    expect(JSON.stringify(entry)).not.toContain(author.id);

    // Reuse the requirement code to detect a read that silently substitutes the latest text.
    const revised = { id: 'R-1', text: 'Remove duplicates', acceptance: 'Report unique rows' };
    const next = await approve('Research', dna.id, revised);
    await checked(post(author, url, draft(dna, 1)), 409);
    await checked(post(author, url, draft(next, 1, { requirementId: 'R-2' })), 409);
    const second = await checked(post(author, url, draft(next, 1, {
      kind: 'Dataset', locator: 'Dataset B · table 2', availability: 'unsupported',
      change: 'Excluded repeated rows before splitting',
    })), 201);
    expect(second.entry).toMatchObject({
      revision: 2, dnaId: next.id, dnaVersion: 2, requirementText: revised.text, acceptance: revised.acceptance,
    });
    expect(second.entry.findings.join(' ')).toMatch(/unsupported/i);
    expect(second.entry.findings.join(' ')).toMatch(/DNA version/);
    const history = { ...empty, latest: 2, entries: [second.entry, entry] };
    for (const reader of [owner, peer]) expect(await checked(get(reader, url))).toEqual({ ...history, dna: next });
    await approve('Design', next.id);
    expect(await checked(get(author, url))).toEqual(history);
    await checked(post(author, url, draft(next, 2)), 409);
    expect(await snapshot()).toEqual(before);
  });

  it('pages design revisions newest first with exclusive boundaries and a stable latest revision', async () => {
    const { url, approve } = await workspace('UI/UX Design');
    const dna = await approve('Design', null, {
      id: 'R-3', text: 'Manage modal focus', acceptance: 'Return to the trigger on close',
    });
    const kinds = ['Prototype', 'Wireframe', 'Design system', 'Usability study', 'Accessibility'];
    const entries = [];
    for (let i = 0; i < 11; i++) {
      const input = draft(dna, i, {
        kind: kinds[i % kinds.length], locator: 'Screen ' + (i + 1), role: 'Designer',
        basis: 'Recorded the close interaction', change: 'Updated focus return',
        availability: 'described', limitation: 'No keyboard walkthrough yet',
      });
      const { entry } = await checked(post(author, url, input), 201);
      expect(entry).toMatchObject({ revision: i + 1, locator: input.locator, kind: input.kind, requirementId: 'R-3' });
      entries.unshift(entry);
      if (i === 4) expect((await checked(get(author, url))).older).toBeNull();
    }
    const page = { domain: 'Design', canAppend: true, dna, latest: 11 };
    expect(entries[0].questions.join(' ')).toMatch(/usability|accessibility/i);
    for (const [path, index, older] of [['', 0, 7], ['/before/7', 5, 2], ['/before/2', 10, null], ['/before/1', 11, null]]) {
      expect(await checked(get(author, url + path))).toEqual({ ...page, entries: entries.slice(index, index + 5), older });
    }
    await checked(post(author, url, draft(dna, 11)), 400);
    expect((await checked(get(peer, url + '/before/2'))).entries).toEqual([entries.at(-1)]);
  });

  it('enforces membership and exact project, contributor, evidence and approval scope on every request', async () => {
    const a = await workspace();
    const b = await workspace();
    const foreign = await b.approve();
    await checked(post(author, a.url, draft(foreign)), 409);
    const dna = await a.approve();
    const input = draft(dna);
    await checked(request(app).get(a.url), 401);
    await checked(request(app).post(a.url).send(input), 401);
    await checked(get(outsider, a.journal(b.id)), 403);
    for (const user of [owner, peer, outsider]) await checked(post(user, a.url, input), 403);
    for (const id of [b.id, '0'.repeat(24)]) {
      await checked(get(author, a.journal(id)), 404);
      await checked(post(author, a.journal(id), input), 404);
    }
    await checked(post(author, a.url, draft(foreign)), 409);
    const unsupported = a.journal(await a.submit(author, 'Code Development'));
    await checked(get(author, unsupported), 400);
    await checked(post(author, unsupported, input), 400);
    const other = a.journal(await a.submit(peer, 'Research and Planning'));
    await checked(post(author, other, input), 403);
    await checked(post(author, a.url, input), 201);
    expect((await checked(get(peer, other))).entries).toEqual([]);
    expect((await checked(get(author, b.url))).entries).toEqual([]);
    await Membership.updateOne({ project: a.project, user: author.id }, { $set: { status: 'left' } });
    for (const user of [author, outsider]) {
      await checked(get(user, a.url), 403);
      await checked(get(user, a.url + '/before/2'), 403);
      await checked(post(user, a.url, draft(dna, 1)), 403);
    }
  });

  it('accepts exactly one concurrent append and preserves the winner on stale retries', async () => {
    const { url, approve } = await workspace();
    const dna = await approve();
    const inputs = ['Methodology', 'Literature review'].map(kind => draft(dna, 0, { kind }));
    const responses = await Promise.all(inputs.map(input => post(author, url, input)));
    expect(responses.map(res => res.status).sort()).toEqual([201, 409]);
    for (const res of responses) expect(res.headers['cache-control']).toBe('private, no-store');
    const winningIndex = responses.findIndex(res => res.status === 201);
    const winner = responses[winningIndex].body.entry;
    expect(winner).toMatchObject({ revision: 1, kind: inputs[winningIndex].kind });
    expect(responses.find(res => res.status === 409).body).toEqual({ error: expect.any(String) });
    for (const input of inputs) await checked(post(author, url, input), 409);
    expect(await checked(get(author, url))).toMatchObject({ latest: 1, entries: [winner], older: null });
    await checked(post(author, url, { ...inputs[1 - winningIndex], expectedRevision: 1 }), 201);
    await checked(post(author, url, draft(dna, 2, { kind: 'Manuscript' })), 201);
    expect((await checked(get(author, url))).entries.map(entry => entry.revision)).toEqual([3, 2, 1]);
  });

  it('refuses a foreign historical citation without substituting the current approval', async () => {
    const a = await workspace();
    const b = await workspace();
    await a.approve();
    const dna = await b.approve();
    const { expectedRevision, dnaId, ...claim } = draft(dna, 0, { locator: 'Notebook A: cell 8' });
    const row = await ArtifactRevision.create({
      project: a.project, evidence: a.id, contributor: author.id, dnaId, revision: expectedRevision + 1, claim,
    });
    await expect(ArtifactRevision.updateOne({ _id: row._id }, { $set: { revision: 2 } })).rejects.toThrow('append-only');
    await checked(get(peer, a.url), 409);
    expect((await checked(get(author, b.url))).entries).toEqual([]);
  });

  it('rejects malformed reads, links, unsafe dates and extra fields without consuming a revision', async () => {
    const { url, approve } = await workspace();
    const dna = await approve();
    const input = draft(dna);
    for (const suffix of ['?userId=' + peer.id, '/before/0', '/before/01', '/before/-1', '/before/1.5',
      '/before/9007199254740992', '/before/2?limit=2']) await checked(get(author, url + suffix), 400);
    for (const suffix of ['', '/before/2']) await checked(get(author, url + suffix).send({ actor: peer.id }), 400);
    await checked(post(author, url + '?revision=1', input), 400);
    await checked(request(app).post(url).set('Cookie', author.cookie).type('form').send(input), 400);
    const limits = { locator: 120, role: 100, change: 800, basis: 600, limitation: 400 };
    const invalid = [
      { expectedRevision: -1 }, { expectedRevision: '0' }, { expectedRevision: 0.5 },
      { dnaId: 'bad' }, { requirementId: undefined }, { kind: 'Prototype' }, { availability: 'verified' },
      { contributor: peer.id }, { fileUrl: '/uploads/private.pdf' }, { revision: 1 }, { findings: [] },
      { locator: '127.0.0.1' }, { locator: '/private/file' }, { locator: 'javascript:alert(1)' },
      { locator: 'https://example.invalid/file' }, { locator: '//example.invalid/file' }, { locator: 'www.example.invalid' },
      { workDate: '2025-02-29' }, { workDate: '2025-2-1' }, { workDate: '9999-12-31' },
    ];
    const maximum = { workDate: new Date().toISOString().slice(0, 10) };
    for (const [field, limit] of Object.entries(limits)) {
      invalid.push({ [field]: '   ' }, { [field]: 'x'.repeat(limit + 1) });
      maximum[field] = 'x'.repeat(limit);
    }
    for (const patch of invalid) await checked(post(author, url, { ...input, ...patch }), 400);
    expect(await checked(get(author, url))).toMatchObject({ latest: 0, entries: [] });
    const { entry } = await checked(post(author, url, { ...input, ...maximum }), 201);
    expect(entry).toMatchObject({ ...maximum, revision: 1 });
  });
});
