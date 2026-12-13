import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { testUri, webhookSecret } from '../src/config/local.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { User } from '../src/models/User.js';
import { Project } from '../src/models/Project.js';
import { Membership } from '../src/models/Membership.js';
import { Evidence } from '../src/models/Evidence.js';
import { Attribution } from '../src/models/Attribution.js';
import { GitHubActivity } from '../src/models/GitHubActivity.js';
import { GitHubReceipt } from '../src/models/GitHubReceipt.js';

const api = '/api/v1';
const get = (actor, url) => request(app).get(url).set('Cookie', actor.cookie);
const post = (actor, url, data) => request(app).post(url).set('Cookie', actor.cookie).send(data);
const requirement = { id: 'R-1', text: 'Validate registration fields', acceptance: 'Reject invalid registration fields' };
const confirm = { action: 'confirm', expectedSequence: 1, note: 'Confirmed my role' };
const attest = { action: 'attest', expectedSequence: 1, note: 'Independent review', conflictFree: true };

async function checked(req, status = 200) {
  const response = await req.expect(status);
  expect(response.headers['cache-control']).toBe('private, no-store');
  if (status >= 400) expect(response.body).toEqual({ error: expect.any(String) });
  return response.body;
}

async function register(name) {
  const email = randomUUID() + '@example.invalid';
  const response = await request(app).post(api + '/auth/register')
    .send({ name, email, password: randomUUID() }).expect(201);
  return { name, email, id: response.body.user._id, cookie: response.headers['set-cookie'][0].split(';')[0] };
}

describe('Leader review of a software source suggestion', () => {
  let owner, member, faculty, outsider;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    owner = await register('Project Leader');
    member = await register('Student Contributor');
    faculty = await register('Independent Reviewer');
    outsider = await register('Nonmember');
    await User.updateOne({ _id: faculty.id }, { $set: { role: 'faculty' } });
  });
  afterAll(closeDB);

  async function fixture({
    subject = member, mapped = true, linked = true, paths = ['src/register.js'], domain = 'Software',
  } = {}) {
    const result = await post(owner, api + '/projects', {
      title: 'Registration flow', description: 'Private workspace',
    }).expect(201);
    const project = result.body.project._id;
    const base = api + '/projects/' + project;
    await Membership.insertMany([
      { project, user: member.id }, { project, user: faculty.id, role: 'faculty_reviewer' },
    ]);
    const { revision } = await checked(post(owner, base + '/dna', {
      reviewed: true, parentId: null, reason: 'Approved design',
      content: {
        domain, requirements: [requirement], problem: 'Input errors', objectives: 'Reliable forms',
        approach: 'Component tests', deliverables: 'Registration form', responsibilities: 'Team',
      },
    }), 201);
    const evidence = await Evidence.create({
      project, contributor: subject.id, evidenceIdStr: 'EV-01', title: 'Registration field review',
      description: 'Private review notes', fileUrl: '/uploads/private.pdf', status: 'Submitted',
    });
    const binding = {
      fullName: 'fixture-lab/review-' + randomUUID(),
      installationId: randomInt(10000, 1000000000), repositoryId: randomInt(10000, 1000000000),
    };
    const github = base + '/github';
    await post(owner, github + '/connect', binding).expect(200);
    const githubUsername = 'fixture-contributor';
    const map = actor => post(owner, github + '/map-contributor', { githubUsername, userId: actor.id }).expect(200);
    if (mapped) await map(subject);
    const deliveryId = randomUUID();
    const bytes = JSON.stringify({
      installation: { id: binding.installationId },
      repository: { id: binding.repositoryId, full_name: binding.fullName },
      commits: [{
        id: randomBytes(20).toString('hex'), message: 'Validate registration inputs',
        timestamp: '2025-01-02T00:00:00.000Z', author: { username: githubUsername, email: subject.email },
        modified: paths,
      }],
    });
    const signature = createHmac('sha256', webhookSecret).update(bytes).digest('hex');
    await request(app).post(api + '/github/webhook').type('json')
      .set('x-github-event', 'push').set('x-github-delivery', deliveryId)
      .set('x-hub-signature-256', 'sha256=' + signature).send(bytes).expect(200);
    const review = await checked(get(owner, base + '/source-review'));
    const { id, revisionDigest, externalId, title } = review.groups[0].sources[0];
    const link = target => post(owner, github + '/activities/' + id + '/link', { evidenceId: target });
    if (linked) await link(String(evidence._id)).expect(200);
    const source = { id, revisionDigest, reviewed: true };
    const issue = {
      action: 'issue', expectedSequence: 0, note: 'Reviewed the evidence and role',
      details: {
        role: 'Developer', description: 'Reviewed registration validation', workDate: '2025-01-02',
        dnaId: revision.id, requirementId: requirement.id, unplannedReason: '', source,
      },
    };
    const chain = base + '/attributions/' + evidence._id;
    return {
      base, project, issue, evidence, deliveryId, chain, link, map, revision,
      source: { id, revisionDigest, externalId, title },
      url: base + '/source-review/' + id + '/suggestion',
      disconnect: () => post(owner, github + '/disconnect').expect(200),
      rows: () => Attribution.find({ project }).sort({ sequence: 1 }).lean(),
    };
  }

  it('returns only cited facts to the leader, without changing evidence or issuing credit on a read', async () => {
    const f = await fixture({ paths: ['src/register.js', 'dist/generated.js'] });
    const snapshot = async () => Promise.all([
      f.rows(), Evidence.findById(f.evidence._id).lean(), GitHubActivity.findById(f.source.id).lean(),
    ]);
    const before = await snapshot();
    const result = await checked(get(owner, f.url));
    expect(result).toEqual({
      source: f.source,
      evidence: {
        id: String(f.evidence._id), title: f.evidence.title, reference: 'EV-01',
        contributorName: member.name, reviewStatus: 'Submitted',
      },
      dna: {
        id: f.revision.id, version: 1,
        requirements: [{ ...requirement, matches: expect.arrayContaining(['registration']) }],
      },
      sequence: 0, reopensConfirmed: false, observations: expect.any(Array), questions: expect.any(Array),
    });
    expect(await checked(get(owner, f.url))).toEqual(result);
    expect(result.observations.join(' ')).toMatch(/unverified/i);
    expect(await snapshot()).toEqual(before);
    expect(await f.rows()).toEqual([]);
    const pending = await checked(post(owner, f.chain, f.issue), 201);
    expect(pending.state).toBe('pending');
    expect(pending.events[0].details).toEqual(f.issue.details);
    await checked(get(owner, f.url), 409);
    const approved = await checked(post(member, f.chain, confirm), 201);
    expect(approved.state).toBe('confirmed');
    const passport = await checked(get(member, api + '/passport/me'));
    const item = passport.officialContributions.items.find(i => i.projectId === f.project);
    expect(item.confirmation).toBe('member');
    expect(item).not.toHaveProperty('source');
    expect(JSON.stringify(passport)).not.toContain(f.source.revisionDigest);
    expect(JSON.stringify(passport)).not.toContain(f.source.externalId);
    expect((await checked(get(owner, f.url))).reopensConfirmed).toBe(true);
    await checked(post(owner, f.chain, { ...f.issue, expectedSequence: 2,
      details: { ...f.issue.details, description: 'Reviewed revised registration cases' } }), 201);
    const revised = await checked(get(member, api + '/passport/me'));
    expect(revised.officialContributions.items.some(i => i.projectId === f.project)).toBe(false);
  });

  it('enforces active leadership, project and evidence scope, strict reads and explicit planned review', async () => {
    const a = await fixture();
    const b = await fixture();
    await checked(request(app).get(a.url), 401);
    for (const actor of [member, faculty, outsider]) await checked(get(actor, a.url), 403);
    await checked(get(owner, a.url + '?userId=' + member.id), 400);
    await checked(get(owner, a.url).send({ actor: member.id }), 400);
    await checked(get(owner, a.base + '/source-review/' + b.source.id + '/suggestion'), 404);
    await a.link(String(b.evidence._id)).expect(400);
    const details = a.issue.details;
    const submit = patch => post(owner, a.chain, { ...a.issue, details: { ...details, ...patch } });
    for (const patch of [{ reviewed: false }, { reviewed: undefined }, { url: 'private' }, { revisionDigest: 'bad' }]) {
      await checked(submit({ source: { ...details.source, ...patch } }), 400);
    }
    await checked(submit({ requirementId: null, unplannedReason: 'Not linked' }), 400);
    await checked(submit({ source: { ...details.source, revisionDigest: '0'.repeat(64) } }), 409);
    await checked(submit({ source: b.issue.details.source }), 409);
    await checked(submit({ dnaId: b.revision.id }), 409);
    await a.disconnect();
    await checked(get(owner, a.url), 409);
    await checked(submit({}), 409);
    await Membership.updateOne({ project: a.project, user: owner.id }, { $set: { status: 'left' } });
    await checked(get(owner, a.url), 403);
    expect(await a.rows()).toEqual([]);
    expect(await b.rows()).toEqual([]);
  });

  it('requires explicit matching membership and evidence even when the email matches', async () => {
    const f = await fixture({ mapped: false, linked: false });
    await f.link(String(f.evidence._id)).expect(200);
    await checked(get(owner, f.url), 409);
    await checked(post(owner, f.chain, f.issue), 409);
    await f.map(member);
    await checked(get(owner, f.url));
    // Simulate an interrupted remap where the cached candidate is still the evidence author.
    await Project.updateOne({ _id: f.project }, { $set: { githubContributorMappings: [] } });
    await checked(post(owner, f.chain, f.issue), 409);
    await f.map(owner);
    await checked(get(owner, f.url), 409);
    await checked(post(owner, f.chain, f.issue), 409);
    await f.map(member);
    await f.link(null).expect(200);
    await checked(get(owner, f.url), 409);
    await checked(post(owner, f.chain, f.issue), 409);
    await f.link(String(f.evidence._id)).expect(200);
    await Membership.updateOne({ project: f.project, user: member.id }, { $set: { status: 'left' } });
    await checked(get(owner, f.url), 409);
    await checked(post(owner, f.chain, f.issue), 403);
    expect(await f.rows()).toEqual([]);
  });

  it('excludes unknown, generated-only and non-software contexts at read and issue', async () => {
    for (const config of [{ paths: [] }, { paths: ['vendor/lib/index.js'] }, { domain: 'Design' }]) {
      const f = await fixture(config);
      await checked(get(owner, f.url), 409);
      await checked(post(owner, f.chain, f.issue), 409);
      expect(await f.rows()).toEqual([]);
    }
  });

  it('revalidates receipt, mapping and binding at confirmation and leaves failed replies pending', async () => {
    const f = await fixture();
    const receipt = { deliveryId: f.deliveryId, project: f.project };
    await GitHubReceipt.updateOne(receipt, { $set: { complete: false } });
    // Incomplete receipts are absent from the signed source set.
    await checked(get(owner, f.url), 404);
    await checked(post(owner, f.chain, f.issue), 409);
    await GitHubReceipt.updateOne(receipt, { $set: { complete: true } });
    await checked(post(owner, f.chain, f.issue), 201);
    const before = await f.rows();
    await Project.updateOne({ _id: f.project }, { $set: { githubContributorMappings: [] } });
    await checked(post(member, f.chain, confirm), 409);
    await f.map(owner);
    await checked(post(member, f.chain, confirm), 409);
    await f.map(member);
    await GitHubReceipt.updateOne(receipt, { $set: { complete: false } });
    await checked(post(member, f.chain, confirm), 409);
    await GitHubReceipt.updateOne(receipt, { $set: { complete: true } });
    await f.disconnect();
    await checked(post(member, f.chain, confirm), 409);
    expect(await f.rows()).toEqual(before);
    expect((await checked(get(member, f.chain))).state).toBe('pending');
  });

  it('rechecks signed source eligibility for private sharing after confirmation', async () => {
    const f = await fixture();
    await checked(post(owner, f.chain, f.issue), 201);
    await checked(post(member, f.chain, confirm), 201);
    const share = f.base + '/passport-shares/' + f.evidence._id;
    const before = await checked(get(member, share));
    expect(before.summary.domain).toBe('Software');
    await GitHubActivity.updateOne({ _id: f.source.id }, { $unset: { relatedEvidence: 1 } });
    await checked(get(member, share), 403);
    await f.link(String(f.evidence._id)).expect(200);
    expect((await checked(get(member, share))).version).not.toBe(before.version);
    await f.disconnect();
    await checked(get(member, share), 403);
  });

  it('does not duplicate the same signed source across evidence chains', async () => {
    const f = await fixture();
    await checked(post(owner, f.chain, f.issue), 201);
    const other = await Evidence.create({
      project: f.project, contributor: member.id, evidenceIdStr: 'EV-02',
      title: 'Registration test cases', description: 'A different submission',
    });
    await f.link(String(other._id)).expect(200);
    await checked(post(owner, f.base + '/attributions/' + other._id, f.issue), 409);
    await checked(post(member, f.chain, confirm), 409);
    expect(await f.rows()).toHaveLength(1);
  });

  it('requires independent attestation for leader work and checks the source again at attestation', async () => {
    const f = await fixture({ subject: owner });
    await checked(post(owner, f.chain, f.issue), 201);
    await checked(post(owner, f.chain, confirm), 403);
    await checked(post(owner, f.chain, attest), 403);
    await f.map(member);
    await checked(post(faculty, f.chain, attest), 409);
    await f.map(owner);
    const accepted = await checked(post(faculty, f.chain, attest), 201);
    expect(accepted.state).toBe('confirmed');
    expect(accepted.events[0].actorId).toBe(faculty.id);
  });
});
