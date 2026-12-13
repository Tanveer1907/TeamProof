import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';
import { Membership } from '../src/models/Membership.js';
import { ArtifactRevision } from '../src/models/ArtifactRevision.js';

const api = '/api/v1';
const get = (user, url) => request(app).get(url).set('Cookie', user.cookie);
const post = (user, url, body) => request(app).post(url).set('Cookie', user.cookie).send(body);
const ask = (user, url, revision = 1) => post(user, url, { revision });

async function checked(req, status = 200) {
  const res = await req.expect(status);
  expect(res.headers['cache-control']).toBe('private, no-store');
  if (status >= 400) expect(res.body).toEqual({ error: expect.any(String) });
  return res.body;
}

async function register(name) {
  const res = await request(app).post(api + '/auth/register')
    .send({ name, email: randomUUID() + '@example.invalid', password: randomUUID() }).expect(201);
  return { id: res.body.user._id, cookie: res.headers['set-cookie'][0].split(';')[0] };
}

function expectDraft(result, entry) {
  const { field } = result.reference;
  expect(['change', 'basis', 'limitation', 'acceptance']).toContain(field);
  expect(result).toEqual({
    mode: 'fallback', provider: 'Local rules', promptVersion: 'journal-question-1',
    question: expect.stringMatching(/\S.*\?$/),
    reference: {
      revision: entry.revision, dnaVersion: entry.dnaVersion, requirementId: entry.requirementId,
      field, excerpt: entry[field],
    },
  });
  expect(JSON.stringify(result)).not.toContain('Private submission notes');
}

describe('Private draft questions about a journal revision', () => {
  let owner;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    owner = await register('Project leader');
  });
  afterAll(closeDB);

  async function fixture(domain = 'Research') {
    const author = await register('Journal contributor');
    const project = (await post(owner, api + '/projects', {
      title: 'Synthetic observations', description: 'Private project',
    }).expect(201)).body.project._id;
    await Membership.create({ project, user: author.id });
    const base = api + '/projects/' + project;
    const research = domain === 'Research';
    const subject = research ? 'sample selection' : 'menu focus';
    const evidence = (await post(author, base + '/evidence', {
      category: research ? 'Research and Planning' : 'UI/UX Design',
      title: 'Synthetic source', description: 'Private submission notes',
    }).expect(201)).body.evidence._id;
    const journal = base + '/evidence/' + evidence + '/journal';
    const approve = async (parentId = null) => {
      const { revision } = await checked(post(owner, base + '/dna', {
        parentId, reviewed: true, reason: 'Review scope',
        content: {
          domain, problem: 'Missing review', objectives: 'Trace observations', approach: 'Review notes',
          deliverables: 'Report', responsibilities: 'Team',
          requirements: [
            { id: 'R-1', text: 'Separate question', acceptance: 'Unrelated acceptance criterion' },
            { id: 'R-2', text: 'Describe ' + subject, acceptance: (parentId ? 'Revised ' : 'Original ') + subject },
          ],
        },
      }), 201);
      return revision.id;
    };
    const claim = revision => ({
      requirementId: 'R-2', kind: research ? 'Notebook' : 'Prototype', role: 'Contributor',
      locator: (research ? 'Cell ' : 'Screen ') + revision, workDate: '2024-02-29',
      change: 'Updated ' + subject + ' in step ' + revision, basis: 'Observed ' + subject + ' in step ' + revision,
      limitation: 'Step ' + revision + ' lacks independent review', availability: revision === 1 ? 'unavailable' : 'described',
    });
    const append = async (dnaId, revision) => (await checked(post(author, journal, {
      expectedRevision: revision - 1, dnaId, ...claim(revision),
    }), 201)).entry;
    const dnaId = await approve();
    const first = await append(dnaId, 1);
    return { author, project, base, evidence, journal, url: journal + '/question', dnaId, first, approve, append, claim };
  }

  it.each(['Research', 'Design'])('cites the exact historical %s revision and never persists a draft', async domain => {
    const f = await fixture(domain);
    const updated = await f.approve(f.dnaId);
    // Revision one now sits outside the first page and shares a requirement ID with a newer approval.
    for (let revision = 2; revision <= 5; revision++) await f.append(updated, revision);
    const latest = await f.append(updated, 6);
    const snapshot = async () => ({
      rows: await ArtifactRevision.find({ project: f.project }).sort({ revision: 1 }).lean(),
      journal: await checked(get(f.author, f.journal)),
      evidence: await checked(get(f.author, f.base + '/evidence/' + f.evidence)),
      attribution: await checked(get(f.author, f.base + '/attributions/' + f.evidence)),
      passport: await checked(get(f.author, api + '/passport/me')),
      dna: await checked(get(f.author, f.base + '/dna')),
    });
    const before = await snapshot();
    expect(before.journal.older).toBe(2);
    expect(before.attribution.state).toBe('none');
    const original = await checked(ask(f.author, f.url));
    expectDraft(original, f.first);
    expectDraft(await checked(ask(f.author, f.url, 6)), latest);
    expect(await checked(ask(owner, f.url))).toEqual(original);
    expect(await snapshot()).toEqual(before);
  });

  it('checks project membership before resolving evidence and denies a former reader immediately', async () => {
    const a = await fixture();
    const b = await fixture();
    const reader = b.author;
    const foreign = a.base + '/evidence/' + b.evidence + '/journal/question';
    await checked(request(app).post(a.url).send({ revision: 1 }), 401);
    await checked(ask(reader, a.url), 403);
    await checked(ask(reader, foreign), 403);
    const membership = await Membership.create({ project: a.project, user: reader.id, status: 'invited' });
    await checked(ask(reader, a.url), 403);
    await Membership.updateOne({ _id: membership._id }, { $set: { status: 'active' } });
    expectDraft(await checked(ask(reader, a.url)), a.first);
    await checked(ask(reader, foreign), 404);
    await checked(ask(reader, a.base + '/evidence/' + '0'.repeat(24) + '/journal/question'), 404);
    await checked(ask(reader, a.url, 2), 404);
    await Membership.updateOne({ _id: membership._id }, { $set: { status: 'left' } });
    await checked(ask(reader, a.url), 403);
    expectDraft(await checked(ask(reader, b.url)), b.first);
  });

  it('rejects foreign and missing approvals without substituting current project DNA', async () => {
    const a = await fixture();
    const b = await fixture();
    for (const [revision, dnaId, requirementId] of [
      [2, b.dnaId, 'R-2'], [3, '0'.repeat(24), 'R-2'], [4, a.dnaId, 'R-3'],
    ]) {
      await ArtifactRevision.create({
        project: a.project, evidence: a.evidence, contributor: a.author.id, dnaId,
        revision, claim: { ...a.claim(revision), requirementId },
      });
      await checked(ask(a.author, a.url, revision), 409);
    }
    expectDraft(await checked(ask(a.author, a.url)), a.first);
  });

  it('rejects custom context, source and provider controls even for an authorized contributor', async () => {
    const f = await fixture();
    await checked(ask(owner, f.url.replace(f.project, 'invalid')), 400);
    await checked(ask(owner, f.url.replace(f.evidence, 'invalid')), 400);
    for (const extra of [
      { prompt: 'Grade this' }, { model: 'custom' }, { host: 'example.invalid' }, { context: ['extra'] },
      { field: 'basis' }, { excerpt: 'invented' }, { dnaId: f.dnaId }, { requirementId: 'R-1' },
    ]) await checked(post(f.author, f.url, { revision: 1, ...extra }), 400);
    await checked(ask(f.author, f.url + '?revision=1'), 400);
    await checked(request(app).post(f.url).set('Cookie', f.author.cookie).type('form').send({ revision: 1 }), 400);
  });

  it('counts malformed bodies toward ten requests per user across projects and leaves other readers independent', async () => {
    const a = await fixture();
    const b = await fixture();
    await Membership.create({ project: b.project, user: a.author.id });
    await checked(post(a.author, a.url, {}), 400);
    for (const revision of [0, -1, 1.5, '1', null, true, [1], Number.MAX_SAFE_INTEGER + 1]) {
      await checked(ask(a.author, a.url, revision), 400);
    }
    expectDraft(await checked(ask(a.author, a.url)), a.first);
    await checked(ask(a.author, b.url), 429);
    expectDraft(await checked(ask(b.author, b.url)), b.first);
  });
});
