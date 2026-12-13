import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Project } from '../models/Project.js';
import { GitHubActivity } from '../models/GitHubActivity.js';
import { GitHubReceipt } from '../models/GitHubReceipt.js';
import { testing } from '../config/local.js';
import { projectCommand } from './authority.js';
import { findMappedContributor } from './githubService.js';

const number = z.number().int().positive().safe();
const name = z.string().regex(/^[a-zA-Z0-9-]{1,39}\/[a-zA-Z0-9_.-]{1,100}$/);
export const binding = z.object({ installationId: number, repositoryId: number, fullName: name });
export const login = z.string().regex(/^[a-zA-Z0-9-]{1,39}$/);
const scope = z.object({
  installation: z.object({ id: number }),
  repository: z.object({ id: number, full_name: name }),
});
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const paths = z.array(z.string().trim().min(1).max(512)).max(100).optional();
function classify(path) {
  const file = path.toLowerCase().replaceAll('\\', '/');
  if (/(^|\/)(dist|build|node_modules|vendor|vendors|generated|coverage|third_party|\.next)(\/|$)/.test(file)
    || /\.(min|generated|bundle)\.|\.map$|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|cargo\.lock)$/.test(file)) return 'generated';
  if (/(^|\/)(__tests__|tests?|specs?|e2e)\/|\.(spec|test)\.|(^|\/)test_|_test\./.test(file)) return 'tests';
  if (/(^|\/)(docs?|readme|changelog)([./]|$)|\.(mdx?|rst|adoc)$/.test(file)) return 'documentation';
  if (/\.(jsx?|tsx?|mjs|cjs|vue|svelte|rb|php|py|rs|go|java|kt|swift|cpp|cs|c|h|css|scss|html|sql|sh)$/.test(file)) return 'source';
  return 'other';
}
const push = scope.extend({
  commits: z.array(z.object({
    id: sha, message: z.string().trim().min(1).max(8192), timestamp: instant,
    added: paths, modified: paths, removed: paths,
    author: z.object({ username: login.nullish() }).nullish(),
  })).min(1).max(100),
});
const ticket = z.object({
  number, title: z.string().trim().min(1).max(512), state: z.enum(['open', 'closed']),
  updated_at: instant.optional(), created_at: instant.optional(),
  user: z.object({ login: login.optional() }).nullish(),
  merged: z.boolean().optional(), head: z.object({ sha: sha.optional() }).nullish(),
}).refine(row => row.updated_at || row.created_at);
const schemas = {
  push, pull_request: scope.extend({ pull_request: ticket }), issues: scope.extend({ issue: ticket }),
};

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const bad = { status: 400, body: { error: 'Invalid fixture event' } };
const conflict = { status: 409, body: { error: 'Conflicting fixture identity' } };
const ignored = { status: 200, body: { ignored: true } };
const accepted = processedCount => ({ status: 200, body: { success: true, processedCount } });

function normalize(event, data) {
  if (event === 'push') return data.commits.map(commit => ({
    categories: [...new Set([...(commit.added ?? []), ...(commit.modified ?? []),
      ...(commit.removed ?? [])].map(classify))].sort(),
    activityType: 'commit', externalId: commit.id, refNumber: commit.id.slice(0, 7),
    title: commit.message.split(/\r?\n/, 1)[0].slice(0, 512), occurredAt: new Date(commit.timestamp),
    githubUsername: commit.author?.username?.toLowerCase(), revisionDigest: digest(JSON.stringify(commit)),
  }));
  const pr = event === 'pull_request';
  const row = pr ? data.pull_request : data.issue;
  return [{
    activityType: pr ? 'pull_request' : 'issue', externalId: String(row.number), refNumber: '#' + row.number,
    title: row.title, occurredAt: new Date(row.updated_at ?? row.created_at),
    githubUsername: row.user?.login?.toLowerCase(), revisionDigest: digest(JSON.stringify(row)),
    state: pr && row.merged ? 'merged' : row.state, headSha: pr ? row.head?.sha : undefined,
  }];
}

async function apply(project, scope, deliveryId, row) {
  const key = { ...scope, activityType: row.activityType, externalId: row.externalId };
  const previous = await GitHubActivity.findOne(key).select('occurredAt state revisionDigest').lean();
  if (previous && (row.activityType === 'commit' || previous.revisionDigest === row.revisionDigest ||
    previous.state === 'merged' || previous.occurredAt > row.occurredAt ||
    (+previous.occurredAt === +row.occurredAt && row.state !== 'merged'))) return 0;

  const candidate = await findMappedContributor(project, row.githubUsername);
  await GitHubActivity.findOneAndUpdate(key, {
    $set: {
      ...row, deliveryId, repository: project.githubConnection.fullName, isDemoData: true,
      candidate: candidate ?? null, githubUsername: row.githubUsername ?? null, headSha: row.headSha ?? null,
    },
  }, { upsert: true, runValidators: true });
  return 1;
}

export async function ingestFixture(event, deliveryId, body, rawBody) {
  if (!testing || !Object.hasOwn(schemas, event) || typeof deliveryId !== 'string'
    || !/^[a-zA-Z0-9_-]{1,100}$/.test(deliveryId)) return bad;
  const parsed = schemas[event].safeParse(body);
  if (!parsed.success) return bad;
  const { installation, repository } = parsed.data;
  const ids = { installationId: installation.id, repositoryId: repository.id };
  const projects = () => Project.find({
    'githubConnection.installationId': ids.installationId,
    'githubConnection.repositoryId': ids.repositoryId,
  }).select('githubConnection githubContributorMappings').limit(2).lean();
  const matches = await projects();
  if (!matches.length) return ignored;
  if (matches.length !== 1) return conflict;
  const project = matches[0]._id;
  return projectCommand(project, async () => {
    // Recheck after a queued disconnect. Never resolve authorization by name.
    const active = await projects();
    if (active.length > 1) return conflict;
    if (!active.length || !active[0]._id.equals(project)
      || active[0].githubConnection.fullName?.toLowerCase() !== repository.full_name.toLowerCase()) return ignored;

    const source = { project, ...ids };
    const rows = normalize(event, parsed.data);
    const key = { ...source, deliveryId };
    const hash = digest(rawBody);
    await Promise.all([GitHubReceipt.init(), GitHubActivity.init()]);
    const receipt = await GitHubReceipt.findOneAndUpdate(key, {
      $setOnInsert: {
        event, digest: hash, complete: false, createdAt: new Date(), updatedAt: new Date(),
        revisions: rows.map(({ activityType, externalId, revisionDigest, occurredAt }) =>
          ({ activityType, externalId, revisionDigest, occurredAt })),
      },
    }, { returnDocument: 'after', upsert: true, runValidators: true, timestamps: false });
    if (receipt.digest !== hash || receipt.event !== event) return conflict;
    if (receipt.complete) return accepted(0);
    // Never mark a partial batch complete under a different normalization contract.
    if (receipt.revisions.length !== rows.length || rows.some((row, i) => {
      const saved = receipt.revisions[i];
      return saved.activityType !== row.activityType || saved.externalId !== row.externalId
        || saved.revisionDigest !== row.revisionDigest || +saved.occurredAt !== +row.occurredAt;
    })) return conflict;

    // A retry can safely resume a partially applied batch. Each logical source
    // has a unique scoped key. Complete the receipt only after every row settles.
    let count = 0;
    for (const row of rows) count += await apply(active[0], source, deliveryId, row);
    await GitHubReceipt.updateOne({ _id: receipt._id }, { $set: { complete: true } });
    return accepted(count);
  });
}
