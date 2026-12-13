import { Types } from 'mongoose';
import { GitHubActivity } from '../models/GitHubActivity.js';
import { GitHubReceipt } from '../models/GitHubReceipt.js';
import { Project } from '../models/Project.js';
import { binding } from './githubFixtures.js';
import { projectAccess } from './authority.js';

export async function currentBinding(project) {
  const record = await Project.findById(project).select('githubConnection').lean();
  const parsed = binding.safeParse(record?.githubConnection);
  if (!parsed.success) return null;
  const { installationId, repositoryId, fullName } = parsed.data;
  const matches = await Project.find({
    'githubConnection.installationId': installationId,
    'githubConnection.repositoryId': repositoryId,
  }).select('_id').limit(2).lean();
  if (matches.length !== 1 || !matches[0]._id.equals(project)) return false;
  return { project: record._id, installationId, repositoryId, repository: fullName };
}

// Require the same logical revision within one completed signed receipt.
// Matching on delivery alone would also admit unfinished or unrelated rows.
export function signedRows(scope) {
  const { project, installationId, repositoryId } = scope;
  return [
    { $match: {
      project, installationId, repositoryId, isDemoData: true, revisionDigest: /^[0-9a-f]{64}$/,
      $expr: { $eq: [{ $toLower: '$repository' }, scope.repository.toLowerCase()] },
    } },
    { $lookup: {
      from: GitHubReceipt.collection.name, as: 'receipt',
      localField: 'deliveryId', foreignField: 'deliveryId',
      pipeline: [
        { $match: { project, installationId, repositoryId, complete: true, digest: /^[0-9a-f]{64}$/ } },
        { $project: { revisions: 1, event: 1 } },
      ],
    } },
    { $unwind: '$receipt' },
    { $match: { $or: [
      { activityType: 'commit', 'receipt.event': 'push' },
      { activityType: 'pull_request', 'receipt.event': 'pull_request' },
      { activityType: 'issue', 'receipt.event': 'issues' },
    ] } },
    { $match: { $expr: { $anyElementTrue: [{ $map: {
      input: '$receipt.revisions', as: 'r', in: { $and: [
        { $eq: ['$activityType', '$$r.activityType'] },
        { $eq: ['$externalId', '$$r.externalId'] },
        { $eq: ['$revisionDigest', '$$r.revisionDigest'] },
        { $eq: ['$occurredAt', '$$r.occurredAt'] },
      ] },
    } }] } } },
    { $unset: 'receipt' },
  ];
}

function summarize(row) {
  const categories = row.sources.find(source => source.type === 'commit')?.categories ?? [];
  const generated = categories.includes('generated');
  const signal = !categories.length ? 'unknown' : !generated ? 'review'
    : categories.length === 1 ? 'generated-only' : 'mixed';
  const observations = [];
  const questions = ['Who performed the work, and what evidence supports their individual role?'];
  if (row.count > 1) observations.push('The current pull request head matches the referenced commit exactly.');
  if (generated) observations.push('Paths resemble generated or vendored output. Inspect the original inputs before assigning credit.');
  if (!categories.length) observations.push('No changed file paths are available for classification.');
  if (categories.includes('tests')) observations.push('Test paths changed. No test result is established.');
  if (categories.includes('documentation')) questions.push('Which decision or user workflow does the documentation explain?');
  if (categories.includes('source')) questions.push('Which observable behavior changed, and how was it checked?');
  if (categories.includes('other')) observations.push('Some paths have no reliable category.');
  observations.push('Path labels describe the supplied metadata only. They cannot establish impact or authorship.');
  return {
    id: String(row.anchor), signal, categories, observations, questions, truncated: row.count > row.sources.length,
    sources: row.sources.map(({ categories: _omit, ...source }) => source),
  };
}

export async function reviewGroups(scope, after) {
  const rows = await GitHubActivity.aggregate([
    ...signedRows(scope),
    // When no commit matches, even two PRs naming the same head remain separate.
    { $set: {
      possible: { $switch: { branches: [
        { case: { $eq: ['$activityType', 'commit'] }, then: '$externalId' },
        { case: { $eq: ['$activityType', 'pull_request'] }, then: { $ifNull: ['$headSha', '$_id'] } },
      ], default: '$_id' } },
      commit: { $eq: ['$activityType', 'commit'] },
    } },
    { $setWindowFields: { partitionBy: '$possible', output: { matched: { $max: '$commit' } } } },
    { $sort: { commit: -1, _id: -1 } },
    { $group: {
      _id: { $cond: ['$matched', '$possible', '$_id'] },
      anchor: { $max: '$_id' }, count: { $sum: 1 },
      sources: { $firstN: { n: 20, input: {
        id: { $toString: '$_id' }, type: '$activityType', title: '$title', externalId: '$externalId',
        revisionDigest: '$revisionDigest', headSha: { $ifNull: ['$headSha', null] }, categories: '$categories',
      } } },
    } },
    ...(after ? [{ $match: { anchor: { $lt: new Types.ObjectId(after) } } }] : []),
    { $sort: { anchor: -1 } }, { $limit: 21 },
  ]).option({ maxTimeMS: 5000 });
  const groups = rows.slice(0, 20).map(summarize);
  return { groups, next: rows.length > 20 ? groups.at(-1).id : null };
}

export async function getSourceReview(req, res, next) {
  const project = req.params.projectId;
  const query = req.originalUrl.slice(req.originalUrl.indexOf('?') + 1);
  if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0 ||
    (req.originalUrl.includes('?') && !/^after=[a-f0-9]{24}$/.test(query))) {
    return res.status(400).json({ error: 'Invalid source review request' });
  }
  try {
    const scope = await currentBinding(project);
    if (scope === false) return res.status(409).json({ error: 'Ambiguous binding' });
    const page = scope ? await reviewGroups(scope, req.query.after) : { groups: [], next: null };
    const access = await projectAccess(project, req.user._id);
    if (!access) return res.status(403).json({ error: 'Access denied' });
    if (JSON.stringify(scope) !== JSON.stringify(await currentBinding(project))) {
      return res.status(409).json({ error: 'Binding changed during review' });
    }
    res.json({ ...page, canReview: access.membership.role === 'owner' });
  } catch (error) { next(error); }
}
