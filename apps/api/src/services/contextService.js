import { z } from 'zod';

const fields = {
  problem: 'Problem statement', objectives: 'Objectives', approach: 'Approach',
  deliverables: 'Deliverables', responsibilities: 'Responsibilities', decisions: 'Decisions',
};
const maxItems = 8;
const selection = z.object({
  revisionId: z.string(),
  version: z.number().int().positive(),
  selectors: z.array(z.string().max(60)).max(maxItems),
}).strict();

function sourcesFor(content) {
  const sources = [];
  const add = (source, label, text) => {
    if (text) sources.push({ source, label, text });
  };
  for (const [key, label] of Object.entries(fields)) add(key, label, content[key]);
  for (const row of content.requirements) {
    add('requirements.' + row.id + '.text', row.id + ' requirement', row.text);
    add('requirements.' + row.id + '.acceptance', row.id + ' acceptance', row.acceptance);
  }
  return sources;
}

const terms = text => new Set(text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}-]*/gu) || []);

// Rank exact terms by inverse document frequency within this revision only.
// No instructions from the source or from the question are executed.
function rank(sources, question) {
  if (!question) return sources.slice(0, maxItems);
  const words = terms(question);
  const records = sources.map(item => ({ item, tokens: terms(item.label + ' ' + item.text), score: 0 }));
  for (const word of words) {
    const matches = records.filter(row => row.tokens.has(word));
    const weight = Math.log((1 + records.length) / (1 + matches.length)) + 1;
    for (const row of matches) row.score += weight;
  }
  return records.filter(row => row.score > 0).sort((a, b) => b.score - a.score)
    .slice(0, maxItems).map(row => row.item);
}

const localSearch = {
  async analyze({ revisionId, version, sources }) {
    return { revisionId, version, selectors: sources.map(item => item.source) };
  },
};

function excerpt(item, question) {
  if (item.text.length <= 500) return item;
  const words = terms(question || '');
  const match = [...item.text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}\p{M}-]*/gu)]
    .find(m => words.has(m[0].toLowerCase()));
  const start = Math.max(0, (match?.index ?? 0) - 120);
  // Preserve supplementary characters at both excerpt boundaries.
  const text = item.text.slice(start, start + 500).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
  return { ...item, text };
}

export async function composeBrief(revision, input, provider = localSearch) {
  const { id: revisionId, version, content } = revision;
  const sources = rank(sourcesFor(content), input.question).map(row => excerpt(row, input.question));
  const permitted = new Map(sources.map(item => [item.source, item]));
  const controller = new AbortController();
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Context deadline exceeded'));
      }, 800);
    });
    const result = await Promise.race([timeout, provider.analyze({
      revisionId, version, purpose: input.purpose, question: input.question,
      sources: structuredClone(sources), signal: controller.signal,
    })]);
    const selected = selection.parse(result);
    const ids = selected.selectors;
    if (selected.revisionId !== revisionId || selected.version !== version
      || new Set(ids).size !== ids.length || ids.some(id => !permitted.has(id))
      || (sources.length && !ids.length)) throw new Error('Invalid source selection');

    // Only server-resolved extracts reach the caller. No generated prose is accepted.
    return { revisionId, version, mode: 'local', items: ids.map(id => permitted.get(id)) };
  } catch {
    return { revisionId, version, mode: 'fallback', items: sources };
  } finally {
    clearTimeout(timer);
  }
}
