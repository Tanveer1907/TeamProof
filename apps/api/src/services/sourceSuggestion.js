import { Types } from 'mongoose';
import { GitHubActivity } from '../models/GitHubActivity.js';
import { ProjectDNA } from '../models/ProjectDNA.js';
import { Project } from '../models/Project.js';
import { Attribution, issuableStates } from '../models/Attribution.js';
import { Evidence } from '../models/Evidence.js';
import { User } from '../models/User.js';
import { Membership } from '../models/Membership.js';
import { currentBinding, signedRows } from './sourceReview.js';
import { projectAccess } from './authority.js';
import { readDna } from './dnaService.js';

const conflict = { status: 409 };
const missing = { status: 404 };

// The fixture signature establishes provenance only. Require a project-local
// mapping and separately linked evidence with the same active contributor.
async function resolve(project, id) {
  const scope = await currentBinding(project);
  if (!scope) return conflict;
  const [row] = await GitHubActivity.aggregate([
    { $match: { _id: new Types.ObjectId(id), activityType: 'commit' } },
    ...signedRows(scope),
    { $project: {
      externalId: 1, revisionDigest: 1, title: 1, relatedEvidence: 1,
      candidate: 1, githubUsername: 1, categories: 1,
    } },
  ]).option({ maxTimeMS: 3000 });
  if (!row) return missing;
  if (!row.relatedEvidence || !row.candidate || !row.githubUsername ||
    !row.categories?.some(label => ['source', 'documentation', 'tests'].includes(label))) return conflict;
  const [evidence, active, mapped, prior] = await Promise.all([
    Evidence.findOne({ project, _id: row.relatedEvidence, contributor: row.candidate })
      .select('title evidenceIdStr status contributor').lean(),
    Membership.exists({ project, user: row.candidate, status: 'active' }),
    Project.exists({ _id: project, githubContributorMappings: {
      $elemMatch: { githubUsername: row.githubUsername, user: row.candidate },
    } }),
    Attribution.exists({ project, 'details.source.id': id, evidence: { $ne: row.relatedEvidence } }),
  ]);
  if (!evidence || !active || !mapped || prior) return conflict;
  return { row, evidence, scope };
}

export async function validateSource(project, evidenceId, reference) {
  const match = await resolve(project, reference.id);
  return !match.status && match.evidence._id.equals(evidenceId)
    && match.row.revisionDigest === reference.revisionDigest;
}

const stop = new Set(['with', 'from', 'that', 'this', 'and', 'the', 'for', 'are', 'into', 'has']);
const terms = text => new Set((text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
  .filter(term => !stop.has(term)));

export async function getSourceSuggestion(req, res, next) {
  const { projectId: project, activityId: id } = req.params;
  if (!/^[a-f0-9]{24}$/.test(id) || req.originalUrl.includes('?') ||
    req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
    return res.status(400).json({ error: 'Invalid source request' });
  }
  const unavailable = (status = 409) => res.status(status).json({ error: 'Suggestion unavailable' });
  try {
    const match = await resolve(project, id);
    if (match.status) return unavailable(match.status);
    const { row, evidence } = match;
    const [dna, person, latest] = await Promise.all([
      readDna(project),
      User.findById(evidence.contributor).select('name').lean(),
      Attribution.findOne({ project, evidence: evidence._id }).sort({ sequence: -1 }).select('sequence state subject').lean(),
    ]);
    if (!person || dna?.content.domain !== 'Software' ||
      (latest && (!latest.subject.equals(evidence.contributor) ||
        !issuableStates.includes(latest.state)))) return unavailable();

    const vocabulary = terms(row.title + ' ' + evidence.title);
    const requirements = dna.content.requirements.map(({ id, text, acceptance }) => ({
      id, text, acceptance,
      matches: [...terms(text + ' ' + acceptance)].filter(word => vocabulary.has(word)).slice(0, 8),
    }));
    // Read-only endpoint. Discard a draft assembled across changing revisions.
    // The issue command independently authorizes and checks again under its write guard.
    const [fresh, newerDna, newerEvent] = await Promise.all([
      resolve(project, id),
      ProjectDNA.exists({ project, version: { $gt: dna.version } }),
      Attribution.exists({ project, evidence: evidence._id, sequence: { $gt: latest?.sequence ?? 0 } }),
    ]);
    const access = await projectAccess(project, req.user._id);
    if (access?.membership.role !== 'owner') return unavailable(403);
    if (newerDna || newerEvent || JSON.stringify(fresh) !== JSON.stringify(match)) return unavailable();
    res.json({
      source: { id, externalId: row.externalId, revisionDigest: row.revisionDigest, title: row.title },
      evidence: {
        id: String(evidence._id), title: evidence.title, reference: evidence.evidenceIdStr,
        contributorName: person.name, reviewStatus: evidence.status,
      },
      dna: { id: dna.id, version: dna.version, requirements },
      sequence: latest?.sequence ?? 0, reopensConfirmed: latest?.state === 'confirmed',
      observations: [
        'The linked submission belongs to the proposed member. GitHub account ownership remains unverified.',
        'The signed fixture contains these path categories — ' + row.categories.join(', ') + '.',
        ...(row.categories.includes('generated') ? ['Separate generated output from authored changes.'] : []),
        ...(row.categories.includes('tests') ? ['Changed test files do not establish a passing test run.'] : []),
      ],
      questions: [
        'Which part did this contributor personally complete?',
        'What demonstrates that the chosen acceptance criteria were met?',
      ],
    });
  } catch (error) { next(error); }
}
