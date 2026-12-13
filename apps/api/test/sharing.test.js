import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { closeDB, connectDB } from '../src/config/db.js';
import { testUri } from '../src/config/local.js';
import { Evidence } from '../src/models/Evidence.js';
import { Membership } from '../src/models/Membership.js';
import { Notification } from '../src/models/Notification.js';
import { PassportShare } from '../src/models/PassportShare.js';
import { User } from '../src/models/User.js';
import { projectCommand } from '../src/services/authority.js';

const api = '/api/v1';
const get = (user, url) => request(app).get(url).set('Cookie', user.cookie);
const post = (user, url, body) => request(app).post(url).set('Cookie', user.cookie).send(body);
const summary = { domain: 'Research', year: '2024', confirmation: 'member', status: 'Verified' };
const day = 24 * 60 * 60 * 1000;

async function checked(req, status = 200) {
  const res = await req.expect(status);
  expect(res.headers['cache-control']).toBe('private, no-store');
  if (status >= 400) expect(res.body).toEqual({ error: expect.any(String) });
  return res.body;
}

async function register(name, faculty = false) {
  const email = randomUUID() + '@example.invalid';
  const res = await request(app).post(api + '/auth/register')
    .send({ name, email, password: randomUUID() }).expect(201);
  const id = res.body.user._id;
  if (faculty) await User.updateOne({ _id: id }, { $set: { role: 'faculty' } });
  return { id, name, email, cookie: res.headers['set-cookie'][0].split(';')[0] };
}

describe('One confirmed Passport entry for one faculty recipient', () => {
  let owner, member, peer, reviewer, alternate, outsider, nominal;
  beforeAll(async () => {
    const db = await connectDB(testUri);
    expect(db.connection.name).toBe('teamproof_v2_test');
    owner = await register('Current leader');
    member = await register('Private contributor');
    peer = await register('Other participant');
    reviewer = await register('First reviewer', true);
    alternate = await register('Second reviewer', true);
    outsider = await register('Outside faculty', true);
    nominal = await register('Student account');
  });
  afterAll(closeDB);

  async function fixture({ subject = member, confirmed = true, recipient = reviewer } = {}) {
    const result = await checked(post(owner, api + '/projects', {
      title: 'Confidential project', description: 'Private workspace',
    }), 201);
    const project = result.project._id;
    const base = api + '/projects/' + project;
    await Membership.insertMany([
      { project, user: member.id }, { project, user: peer.id },
      ...[recipient, alternate, nominal].map(actor => ({ project, user: actor.id, role: 'faculty_reviewer' })),
    ]);
    const { revision } = await checked(post(owner, base + '/dna', {
      parentId: null, reviewed: true, reason: 'Private approval',
      content: {
        domain: 'Research', problem: 'Traceability', objectives: 'Document the method',
        approach: 'Controlled review', deliverables: 'Report', responsibilities: 'Team',
        requirements: [{ id: 'R-1', text: 'Identify samples', acceptance: 'List sample sources' }],
      },
    }), 201);
    const evidence = await Evidence.create({
      project, contributor: subject.id, evidenceIdStr: 'EV-01', title: 'Private source',
      description: 'Sensitive observations', status: 'Verified', category: 'Research and Planning',
      fileUrl: '/uploads/private.pdf', externalUrl: 'https://example.invalid/restricted',
    });
    const details = {
      dnaId: revision.id, requirementId: 'R-1', unplannedReason: '', role: 'Confidential role',
      description: 'Private contribution', workDate: '2024-02-29',
    };
    const chain = base + '/attributions/' + evidence.id;
    const act = (actor, action, expectedSequence) => checked(post(actor, chain, {
      action, expectedSequence, note: 'Private ' + action,
      ...(action === 'issue' ? { details } : {}), ...(action === 'attest' ? { conflictFree: true } : {}),
    }), 201);
    if (confirmed) {
      await act(owner, 'issue', 0);
      await act(subject, 'confirm', 1);
    }
    const url = base + '/passport-shares/' + evidence.id;
    const read = (actor, status = 200) => checked(get(actor, url), status);
    const write = (actor, data, status = 200) => checked(post(actor, url, data), status);
    const propose = async (to = recipient) => write(subject, {
      action: 'request', recipient: to.id, version: (await read(subject)).version,
    });
    const decide = async (actor, action) => write(actor, { action, version: (await read(actor)).version });
    const approve = async () => {
      await propose();
      return decide(owner, 'approve');
    };
    const change = (actor, fields) => Membership.updateOne({ project, user: actor.id }, { $set: fields });
    const key = { project, evidence: evidence.id };
    return { base, project, key, url, chain, read, write, act, propose, approve, decide, change };
  }

  it('requires two distinct decisions, discloses only the preview and expiry, and keeps other access unchanged', async () => {
    const f = await fixture();
    const before = async () => Promise.all([
      checked(get(member, api + '/passport/me')), checked(get(reviewer, api + '/passport/me')),
      checked(get(member, f.chain)), Notification.countDocuments({ relatedProject: f.project }),
    ]);
    const original = await before();
    const reviewers = [reviewer, alternate].map(({ id, name }) => ({ id, name }));
    for (const [actor, mode] of [[member, 'subject'], [owner, 'leader']]) {
      const view = await f.read(actor);
      expect(view.reviewers).toHaveLength(2);
      expect(view).toEqual({
        mode, summary, reviewers: expect.arrayContaining(reviewers), grant: null,
        version: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    }
    for (const actor of [reviewer, alternate, nominal, outsider, peer]) await f.read(actor, 403);
    expect(await PassportShare.countDocuments(f.key)).toBe(0);
    const start = Date.now();
    const pending = await f.propose();
    const { expiresAt } = pending.grant;
    expect(pending.grant).toEqual({ state: 'pending', recipient: reviewer.id, expiresAt });
    expect(new Date(expiresAt).toISOString()).toBe(expiresAt);
    expect(Date.parse(expiresAt)).toBeGreaterThanOrEqual(start + day);
    expect(Date.parse(expiresAt)).toBeLessThanOrEqual(Date.now() + day);
    await f.read(reviewer, 403);
    await f.write(member, { action: 'approve', version: pending.version }, 403);
    const approved = await f.decide(owner, 'approve');
    expect(approved.grant).toEqual({ ...pending.grant, state: 'approved' });
    expect((await f.read(member)).grant).toEqual(approved.grant);
    expect(await f.read(reviewer)).toEqual({ mode: 'recipient', summary, expiresAt });
    for (const actor of [alternate, peer, nominal, outsider]) await f.read(actor, 403);
    await checked(get(reviewer, f.chain), 403);
    expect(await before()).toEqual(original);
  });

  it('denies malformed requests, invalid recipients, wrong actors and foreign evidence without writing', async () => {
    const a = await fixture();
    const b = await fixture();
    const { version } = await a.read(member);
    const valid = { action: 'request', version, recipient: reviewer.id };
    await checked(request(app).get(a.url), 401);
    await checked(request(app).post(a.url).send(valid), 401);
    const foreign = a.base + '/passport-shares/' + b.key.evidence;
    await checked(get(member, foreign), 403);
    await checked(post(member, foreign, valid), 403);
    await checked(get(member, a.url.replace(a.key.evidence, 'invalid')), 400);
    await checked(get(member, a.url.replace(a.project, 'invalid')), 400);
    await checked(get(member, a.url + '?recipient=' + reviewer.id), 400);
    await checked(get(member, a.url).send({}), 400);
    await checked(post(member, a.url + '?version=' + version, valid), 400);
    await checked(request(app).post(a.url).set('Cookie', member.cookie).type('form').send(valid), 400);
    for (const patch of [
      { action: 'publish' }, { action: 'approve' }, { action: 'withdraw' }, { recipient: undefined },
      { recipient: 'invalid' }, { version: undefined }, { version: 'A'.repeat(64) }, { version: '0'.repeat(63) },
      { subject: member.id }, { expiresAt: new Date().toISOString() }, { summary }, { public: true },
    ]) await a.write(member, { ...valid, ...patch }, 400);
    for (const recipient of [owner.id, member.id, peer.id, nominal.id, outsider.id, '0'.repeat(24)]) {
      await a.write(member, { ...valid, recipient }, 403);
    }
    for (const unauthorized of [owner, reviewer, peer]) await a.write(unauthorized, valid, 403);
    await a.write(member, { ...valid, version: '0'.repeat(64) }, 409);
    await a.write(owner, { action: 'approve', version: (await a.read(owner)).version }, 409);
    await projectCommand(a.project, () => a.write(member, valid, 503));
    expect(await PassportShare.countDocuments(a.key)).toBe(0);
  });

  it('makes pending and approved withdrawals final and rejects stale approvals across requests', async () => {
    const f = await fixture();
    const first = await f.propose();
    const old = await f.read(owner);
    await f.write(member, { action: 'request', version: first.version, recipient: alternate.id }, 409);
    expect((await f.decide(owner, 'withdraw')).grant).toBeNull();
    await f.write(owner, { action: 'approve', version: old.version }, 409);
    await f.read(reviewer, 403);
    await f.propose(alternate);
    await f.write(owner, { action: 'approve', version: old.version }, 409);
    await f.decide(owner, 'approve');
    await f.read(alternate);
    await f.read(reviewer, 403);
    expect((await f.decide(member, 'withdraw')).grant).toBeNull();
    await f.read(alternate, 403);
    expect((await PassportShare.findOne(f.key).lean()).status).toBe('withdrawn');
    await f.approve();
    await f.decide(owner, 'withdraw');
    await f.read(reviewer, 403);
    expect(await PassportShare.countDocuments(f.key)).toBe(1);
    expect(await PassportShare.findOne(f.key).lean()).not.toHaveProperty('prior');
    const history = (await PassportShare.findOne(f.key).select('+prior').lean()).prior;
    expect(history.map(row => [row.status, String(row.recipient), String(row.withdrawnBy)])).toEqual([
      ['withdrawn', reviewer.id, owner.id], ['withdrawn', alternate.id, member.id],
    ]);
    expect(history[0].approvedAt).toBeUndefined();
    expect(history[1].approvedAt).toBeInstanceOf(Date);
  });

  it('never presents an expired grant or allows a late approval to extend its lifetime', async () => {
    const f = await fixture();
    const expire = async status => {
      // Preserve the entire 24-hour window so expiry alone invalidates the grant.
      const end = Date.now() - 1000;
      const dates = { expiresAt: new Date(end), requestedAt: new Date(end - day) };
      if (status === 'approved') dates.approvedAt = new Date(end - day / 2);
      const changed = await PassportShare.updateOne({ ...f.key, status }, { $set: dates });
      expect(changed.modifiedCount).toBe(1);
    };
    await f.propose();
    const stale = await f.read(owner);
    await expire('pending');
    await f.write(owner, { action: 'approve', version: stale.version }, 409);
    expect((await f.read(member)).grant).toBeNull();
    await f.approve();
    await f.read(reviewer);
    await expire('approved');
    await f.read(reviewer, 403);
    expect((await f.read(owner)).grant).toBeNull();
  });

  it('requires new decisions after rejoining, restored reviewer eligibility and faculty account changes', async () => {
    const recipient = await register('Temporary faculty', true);
    const f = await fixture({ recipient });
    for (const [actor, role] of [[member, 'member'], [recipient, 'faculty_reviewer']]) {
      await f.approve();
      await f.read(recipient);
      await f.change(actor, { status: 'left' });
      await f.read(recipient, 403);
      await checked(post(owner, f.base + '/members', { email: actor.email, role }));
      await f.read(recipient, 403);
      expect((await f.read(member)).grant).toBeNull();
    }
    await f.approve();
    await f.change(recipient, { role: 'member' });
    await f.read(recipient, 403);
    await f.change(recipient, { role: 'faculty_reviewer' });
    await f.read(recipient, 403);
    await f.approve();
    await User.updateOne({ _id: recipient.id }, { $set: { role: 'student' } });
    await f.read(recipient, 403);
    await User.updateOne({ _id: recipient.id }, { $set: { role: 'faculty' } });
    await f.read(recipient, 403);
  });

  it('invalidates permission when a project reopens or the original leader regains authority', async () => {
    const f = await fixture();
    const status = value => checked(request(app).patch(f.base).set('Cookie', owner.cookie).send({ status: value }));
    for (const closed of ['completed', 'archived']) {
      await f.approve();
      await status(closed);
      await f.read(member, 403);
      await f.read(reviewer, 403);
      await status('active');
      await f.read(reviewer, 403);
      expect((await f.read(owner)).grant).toBeNull();
    }
    const transfer = async (from, to, expectedRevision) => {
      const url = f.base + '/leadership';
      await checked(post(from, url, { action: 'offer', recipientId: to.id, expectedRevision }), 201);
      await checked(post(to, url, { action: 'accept', expectedRevision: expectedRevision + 1 }), 201);
    };
    await f.approve();
    await transfer(owner, peer, 0);
    for (const actor of [owner, peer, member, reviewer]) await f.read(actor, 403);
    await transfer(peer, owner, 2);
    await f.read(reviewer, 403);
    expect((await f.read(owner)).grant).toBeNull();
  });

  it('binds both decisions to the evidence revision even if a verdict is repeated or restored', async () => {
    const f = await fixture();
    const review = decision => checked(post(owner, f.base + '/evidence/' + f.key.evidence + '/reviews', {
      decision, comment: 'Updated source review',
    }), 201);
    await f.propose();
    const pending = await f.read(owner);
    await review('Needs Changes');
    await f.write(owner, { action: 'approve', version: pending.version }, 409);
    const refreshed = await f.read(member);
    expect(refreshed.grant).toBeNull();
    expect(refreshed.summary.status).toBe('Needs Changes');
    await f.approve();
    await review('Verified');
    await review('Needs Changes');
    await f.read(reviewer, 403);
    expect((await f.read(owner)).grant).toBeNull();
    await f.approve();
    await review('Needs Changes');
    await f.read(reviewer, 403);
  });

  it('excludes unconfirmed and leader work and never carries a grant across changed attribution heads', async () => {
    const leader = await fixture({ subject: owner, confirmed: false });
    await leader.act(owner, 'issue', 0);
    await leader.act(reviewer, 'attest', 1);
    await leader.read(owner, 403);
    for (const action of ['correct', 'dispute', 'issue']) {
      const f = await fixture({ confirmed: false });
      await f.read(member, 403);
      await f.act(owner, 'issue', 0);
      await f.read(member, 403);
      await f.act(member, 'confirm', 1);
      await f.approve();
      await f.act(action === 'issue' ? owner : member, action, 2);
      await f.read(reviewer, 403);
      await f.read(member, 403);
      if (action === 'issue') {
        await f.act(member, 'confirm', 3);
        expect((await f.read(member)).grant).toBeNull();
        await f.read(reviewer, 403);
      }
    }
  });

  it('admits a single concurrent recipient request and a single decision per version', async () => {
    const f = await fixture();
    const { version } = await f.read(member);
    const race = async (actor, commands) => {
      const responses = await Promise.all(commands.map(data => post(actor, f.url, data)));
      expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
      for (const res of responses) expect(res.headers['cache-control']).toBe('private, no-store');
      return responses.find(r => r.status === 200).body;
    };
    const options = [reviewer, alternate];
    const pending = await race(member, options.map(actor => ({ action: 'request', recipient: actor.id, version })));
    const current = await f.read(owner);
    expect(current.grant).toEqual(pending.grant);
    const winner = await race(owner, ['approve', 'withdraw'].map(action => ({ action, version: current.version })));
    expect((await f.read(member)).grant).toEqual(winner.grant);
    for (const actor of options) await f.read(actor, winner.grant?.recipient === actor.id ? 200 : 403);
    expect(await PassportShare.countDocuments(f.key)).toBe(1);
  });
});
