import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { testing } from '../config/local.js';

const helper = fileURLToPath(new URL('../../../../.local/journal-question', import.meta.url));
const promptVersion = 'journal-question-1';
const resultSchema = z.object({
  question: z.string().min(15).max(220)
    .regex(/^(What|Which|How) [\p{L}\p{M} ,’'-]+\?$/u),
}).strict();
let busy = false;

// A fixed, user-owned executable. No shell, environment secrets, command-line
// data, tools, external endpoint, or conversation shared between invocations.
export async function onDevice(input, signal) {
  if (busy || process.platform !== 'darwin') throw new Error('Unavailable');
  busy = true;
  try {
    const stat = await lstat(helper);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o022 ||
        await realpath(helper) !== helper || signal.aborted) throw new Error('Unavailable');
    return await new Promise((resolve, reject) => {
      const child = execFile(helper, [], {
        signal, timeout: 12000, killSignal: 'SIGKILL', maxBuffer: 2048,
        env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8',
      }, (error, stdout) => {
        if (error) return reject(new Error('Unavailable'));
        try { resolve(JSON.parse(stdout)); }
        catch { reject(new Error('Invalid model response')); }
      });
      child.stdin.on('error', () => { if (child.exitCode === null) child.kill('SIGKILL'); });
      child.stdin.end(JSON.stringify(input));
    });
  } finally { busy = false; }
}

const sensitive = /(?:@|https?:|www\.|\d{5}|password|secret|token|private key|ignore (?:all|previous)|system prompt|instructions?|\b(?:score|grade|hire|publish|approve|verified|authorship)\b)/i;
// Only a neutral review frame and an entire source sentence may survive.
const stems = [
  'What evidence would test the observation that ',
  'How could a reviewer check whether ',
  'Which records would help verify whether ',
];

export async function draftQuestion(domain, entry, provider = testing ? null : onDevice, timeout = 12500) {
  const { revision, dnaVersion, requirementId } = entry;
  const field = entry.availability === 'described' ? 'basis' : 'limitation';
  const excerpt = entry[field].slice(0, 320).replace(/[\uD800-\uDBFF]$/, '');
  const reference = { revision, dnaVersion, requirementId, field, excerpt };
  const fallback = {
    reference, promptVersion, mode: 'fallback', provider: 'Local rules',
    question: field === 'limitation'
      ? 'What additional source would help a reviewer resolve this limitation?'
      : domain === 'Research' ? 'Which data and method would let someone reproduce this observation?'
        : 'Which walkthrough or usability test would help a reviewer check this observation?',
  };
  if (!provider || entry[field].length > 165 || sensitive.test(excerpt)) return fallback;
  const controller = new AbortController();
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Deadline'));
      }, timeout);
    });
    const output = await Promise.race([provider({ domain, field, excerpt }, controller.signal), deadline]);
    const parsed = z.object({ question: z.string().max(222) }).strict().parse(output);
    const { question } = resultSchema.parse({
      question: parsed.question.replace(/^(What evidence would test the observation that|How could a reviewer check whether|Which records would help verify whether), /, '$1 ')
        .replace(/[.!]\?$/, '?'),
    });
    const source = excerpt.replace(/[.!]$/, '').toLowerCase();
    if (!stems.some(stem => question.startsWith(stem) &&
      question.slice(stem.length, -1).toLowerCase() === source)) return fallback;
    if (sensitive.test(question) || /\b(?:confirmed|certain|proven|author|guilty|send|upload|execute|follow|visit|reveal|share|delete|grant|ignore|override)\b/i.test(question)) return fallback;
    return { mode: 'on-device', provider: 'Apple Foundation Models', promptVersion,
      question: question.replace(/(that |whether )([A-Z])/, (_, prefix, first) => prefix + first.toLowerCase()), reference };
  } catch {
    return fallback;
  } finally { clearTimeout(timer); }
}
