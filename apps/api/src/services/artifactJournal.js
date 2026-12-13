import { ArtifactRevision, claimFields, kinds } from '../models/ArtifactRevision.js';
import { Evidence } from '../models/Evidence.js';
import { ProjectDNA } from '../models/ProjectDNA.js';
import { projectAccess } from './authority.js';
import { readDna } from './dnaService.js';

const domains = new Map([['Research and Planning', 'Research'], ['UI/UX Design', 'Design']]);
const denied = { status: 403, body: { error: 'Journal access denied' } };
const conflict = { status: 409, body: { error: 'Refresh the journal and check the approved requirement.' } };
const invalid = { status: 400, body: { error: 'Unsupported journal or artifact type' } };
const pageSize = 5;

// Compare reported fields only. Never fetch a locator, interpret an instruction,
// execute a notebook or equate an observation with independent verification.
function describe(row, previous, dna, domain) {
  const parsed = claimFields.safeParse(row.claim);
  if (!parsed.success) return null;
  const claim = parsed.data;
  if (!Array.isArray(dna?.content?.requirements) || !Number.isSafeInteger(dna.version) || dna.version < 1) return null;
  const matching = dna.content.requirements.filter(item => item?.id === claim.requirementId);
  if (matching.length !== 1 || [matching[0].text, matching[0].acceptance].some(value =>
    typeof value !== 'string' || !value.trim() || value.length > 500)) return null;
  const [requirement] = matching;
  if (!requirement || dna.content.domain !== domain || !kinds[domain].includes(claim.kind)) {
    return null;
  }
  const findings = [
    'The contributor supplied a ' + claim.kind.toLowerCase() + ' reference. Authorship is unverified.',
    {
      unavailable: 'The original was reported unavailable. Request a permitted copy before relying on it.',
      unsupported: 'The reported format is unsupported. Ask for a reviewable extract.',
      described: 'The contributor supplied a description. The original has not been inspected.',
    }[claim.availability],
  ];
  if (previous) {
    const changed = Object.keys(claim).filter(key => claim[key] !== previous.claim[key])
      .map(key => ({ requirementId: 'requirement', kind: 'type', locator: 'source reference',
        workDate: 'work date', basis: 'observation', limitation: 'limits' })[key] ?? key);
    if (!row.dnaId.equals(previous.dnaId)) changed.push('DNA version');
    findings.push(changed.length ? 'Reported fields changed since revision ' + previous.revision + ' — ' + changed.join(', ') + '.'
      : 'No reported fields changed since the preceding revision.');
  }
  const questions = domain === 'Research'
    ? ['Which method and source data support this observation?', 'Can a reviewer reproduce the reported result independently?']
    : ['Which design decision changed between iterations?', 'What usability or accessibility observations support the change?'];
  questions.push('What demonstrates that ' + requirement.id + ' met its acceptance criteria?');
  return {
    ...claim, revision: row.revision, recordedAt: row.recordedAt, dnaId: String(dna._id),
    dnaVersion: dna.version, requirementText: requirement.text, acceptance: requirement.acceptance,
    findings, questions,
  };
}

export async function journal({ project, evidence, user, input, before }) {
  if (!await projectAccess(project, user)) return denied;
  const source = await Evidence.findOne({ project, _id: evidence }).select('category contributor').lean();
  if (!source) return { status: 404, body: { error: 'Evidence unavailable' } };
  const domain = domains.get(source.category);
  if (!domain) return invalid;
  const owner = source.contributor.equals(user);
  if (input && !owner) return denied;
  const scope = { project, evidence, contributor: source.contributor };
  if (input) await ArtifactRevision.init();
  const [current, head] = await Promise.all([
    readDna(project),
    ArtifactRevision.findOne(scope).sort({ revision: -1 }).lean(),
  ]);
  const latest = head?.revision ?? 0;
  const dna = current?.content.domain === domain
    ? { id: current.id, version: current.version, requirements: current.content.requirements } : null;
  if (input) {
    const { expectedRevision, dnaId, ...claim } = input;
    if (!kinds[domain].includes(claim.kind)) return invalid;
    if (latest !== expectedRevision || dna?.id !== dnaId ||
        !dna.requirements.some(r => r.id === claim.requirementId)) return conflict;
    try {
      const entry = await ArtifactRevision.create({ ...scope, dnaId, revision: latest + 1, claim });
      return { status: 201, body: { entry: describe(entry, head,
        { _id: dnaId, version: current.version, content: current.content }, domain) } };
    } catch (error) {
      if (error.code === 11000) return conflict;
      throw error;
    }
  }

  // Fetch one extra predecessor for comparison at the page boundary. Resolve
  // citations only within this project, even for old or superseded DNA.
  const rows = await ArtifactRevision.find({ ...scope,
    revision: { $lte: latest, ...(before ? { $lt: before } : {}) },
  }).sort({ revision: -1 }).limit(pageSize + 1).lean();
  const page = rows.slice(0, pageSize);
  const approvals = await ProjectDNA.find({ project, _id: { $in: page.map(r => r.dnaId) } })
    .select('version content.domain content.requirements').lean();
  const entries = page.map((row, i) => describe(row, rows[i + 1],
    approvals.find(doc => doc._id.equals(row.dnaId)), domain));
  if (!await projectAccess(project, user)) return denied;
  if (entries.includes(null)) return { status: 409, body: { error: 'A historical revision or citation is unavailable.' } };
  return { status: 200, body: {
    domain, canAppend: owner && Boolean(dna), dna, latest, entries,
    older: rows.length > pageSize ? page.at(-1).revision : null,
  } };
}

// Fetch only the requested revision. Never send adjacent entries, the actor,
// account details, project identity or an arbitrary prompt to a provider.
export async function questionSource(project, evidence, user, revision) {
  if (!await projectAccess(project, user)) return denied;
  const missing = { status: 404, body: { error: 'Revision unavailable' } };
  const source = await Evidence.findOne({ _id: evidence, project }).select('contributor category').lean();
  if (!source) return missing;
  const domain = domains.get(source.category);
  if (!domain) return invalid;
  const row = await ArtifactRevision.findOne({ project, evidence, contributor: source.contributor, revision }).lean();
  if (!row) return missing;
  const dna = await ProjectDNA.findOne({ project, _id: row.dnaId })
    .select('version content.domain content.requirements').lean();
  const entry = describe(row, null, dna, domain);
  if (!entry) return conflict;
  return { domain, entry, contributor: source.contributor, id: row._id };
}
