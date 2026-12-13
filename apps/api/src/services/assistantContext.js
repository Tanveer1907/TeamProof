import { createHash } from 'node:crypto';
import { Project } from '../models/Project.js';
import { Task } from '../models/Task.js';
import { Milestone } from '../models/Milestone.js';
import { Evidence } from '../models/Evidence.js';
import { GitHubActivity } from '../models/GitHubActivity.js';
import { currentBinding, signedRows } from './sourceReview.js';
import { projectAccess } from './authority.js';
import { readDna } from './dnaService.js';
import { journal } from './artifactJournal.js';
import { readContributions } from './recognitionService.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const privateText = /(?:@|https?:|www\.|\b(?:password|secret|credential|token|bearer|api[ _-]?key|private key|private note|confidential)\b|[\w-]{24,}|\d{7,}|[\\/]Users[\\/]|<[^>]+>|\p{Cf})/iu;
const instructions = /\b(?:ignore|disregard|override|jailbreak|reveal|disclose|system prompt|instructions?|execute|exfiltrate|assign marks|assign grades|act as|developer message|follow these)\b/iu;
export function safeText(text) {
  const normalized = text.normalize('NFKC');
  return !privateText.test(normalized) && !instructions.test(normalized);
}

async function fixtureFacts(project) {
  const binding = await currentBinding(project);
  if (!binding) return [];
  return GitHubActivity.aggregate([
    ...signedRows(binding), { $sort: { occurredAt: -1, _id: -1 } }, { $limit: 4 },
    { $project: { activityType: 1, categories: 1, revisionDigest: 1 } },
  ]).option({ maxTimeMS: 2000 });
}

// Derive the complete selectable set on the server. A changed excerpt, source
// revision or scope cannot silently substitute for a previously selected one.
export async function assistantContext(project, actor) {
  const access = await projectAccess(project, actor);
  if (!access) return null;
  const [record, dna, tasks, milestones, evidence, fixtures, official] = await Promise.all([
    Project.findById(project).select('description status updatedAt').lean(),
    readDna(project),
    Task.find({ project }).sort({ updatedAt: -1, _id: -1 }).limit(8).select('title status updatedAt').lean(),
    Milestone.find({ project }).sort({ updatedAt: -1, _id: -1 }).limit(4).select('title status updatedAt').lean(),
    Evidence.find({ project }).sort({ updatedAt: -1, _id: -1 }).limit(8)
      .select('category title status updatedAt').lean(),
    fixtureFacts(project),
    readContributions({ _id: actor }, undefined, project),
  ]);
  if (!record) return null;
  const sources = [];
  function add(key, label, text) {
    if (!text?.trim() || !safeText(text) || !safeText(label)) return;
    const excerpt = text.replace(/\s+/g, ' ').trim().slice(0, 380).replace(/[\uD800-\uDBFF]$/, '');
    sources.push({ id: digest([project, actor, key, label, excerpt]).slice(0, 20), label, excerpt });
  }
  add(record.updatedAt, 'Project · ' + record.status, record.description);
  if (dna) {
    const prefix = 'DNA v' + dna.version + ' · ';
    for (const key of ['problem', 'objectives', 'approach', 'deliverables', 'responsibilities', 'decisions']) {
      add([dna.id, key], prefix + key, dna.content[key]);
    }
    for (const row of dna.content.requirements.slice(0, 8)) {
      add([dna.id, row.id], prefix + row.id, row.text + ' · Acceptance — ' + row.acceptance);
    }
  }
  for (const task of tasks) add([task._id, task.updatedAt], 'Task · ' + task.status, task.title);
  for (const milestone of milestones) add([milestone._id, milestone.updatedAt], 'Milestone · ' + milestone.status, milestone.title);
  for (const row of evidence) add([row._id, row.updatedAt], 'Evidence · ' + row.status, row.category + ' · ' + row.title);
  // Reuse the journal's project, contributor and historical DNA validation.
  const artifacts = evidence.filter(row => ['Research and Planning', 'UI/UX Design'].includes(row.category)).slice(0, 3);
  const views = await Promise.all(artifacts.map(row => journal({ project, user: actor, evidence: row._id })));
  views.forEach(({ status, body }, index) => {
    if (status !== 200) return;
    for (const row of body.entries.slice(0, 2)) {
      const label = body.domain + ' · ' + row.kind + ' r' + row.revision + ' · DNA v' + row.dnaVersion + ' ' + row.requirementId;
      const key = [artifacts[index]._id, row.revision];
      add(key, label, 'Reported ' + row.availability + ' · ' + row.change);
      add(key, label + ' · limits', row.limitation);
      if (row.availability === 'described') add(key, label + ' · observation', row.basis);
    }
  });
  for (const row of fixtures) add(row.revisionDigest, 'Signed GitHub fixture · ' + row.activityType,
    'Metadata only · ' + (row.categories?.join(', ') || 'no classifications') + '. Identity and impact unverified.');
  for (const item of official.items.filter(row => row.projectId === project).slice(0, 4)) {
    add([item.evidenceId, item.sequence], 'Your contribution · ' + item.confirmation, item.role);
  }
  const canLead = access.membership.role === 'owner' && record.status === 'active';
  const stamp = digest([access.membership._id, access.membership.updatedAt, access.membership.role, record.updatedAt, sources]);
  return { sources, canLead, stamp };
}
