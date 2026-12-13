// Analyze plain text only. No repository access, execution or persistence.
function category(path) {
  if (/(?:^|\/)(?:vendor|dist|build|node_modules|generated|coverage|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)(?:\/|$)|\.(?:min|generated)\./i.test(path)) return 'Generated or dependency files';
  if (/(?:^|\/)(?:__tests__|tests?|specs?)\/|\.(?:spec|test)\./i.test(path)) return 'Tests';
  if (/\.(?:md|mdx|txt|rst)$/i.test(path)) return 'Documentation';
  if (/\.(?:css|scss|svg)$/i.test(path)) return 'Presentation';
  return 'Other source';
}

export function reviewPatch(patch) {
  const invalid = () => { throw new Error('Use a complete text git diff with file headers and hunks, up to 64 KiB.'); };
  if (typeof patch !== 'string' || patch.length > 65536 || new TextEncoder().encode(patch).length > 65536 || patch.includes('\0')) invalid();
  const files = [];
  const seen = new Set();
  let file, old = 0, next = 0;
  for (const row of patch.replace(/\r\n?/g, '\n').split('\n')) {
    if (row === '\\ No newline at end of file') continue;
    if (old || next) {
      if (row.startsWith('-')) { old--; file.removed.push(row.slice(1)); }
      else if (row.startsWith('+')) { next--; file.added.push(row.slice(1)); }
      else if (row.startsWith(' ')) { old--; next--; }
      else invalid();
      if (old < 0 || next < 0) invalid();
      continue;
    }
    if (row.startsWith('diff --git ')) {
      if (files.length >= 48 || seen.has(row)) invalid();
      seen.add(row);
      file = { added: [], removed: [] };
      files.push(file);
    } else if (row.startsWith('--- a/') && file) {
      file.before = row.slice(6);
    } else if (row === '--- /dev/null' && file) {
      file.before = null;
    } else if (row.startsWith('+++ ') && file && file.before !== undefined) {
      const path = row === '+++ /dev/null' ? file.before : row.startsWith('+++ b/') && row.slice(6);
      if (!path || file.kind) invalid();
      file.kind = category(path);
    } else if (row.startsWith('@@ ') && file?.kind) {
      const match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(row);
      if (!match) invalid();
      old = Number(match[1] ?? 1);
      next = Number(match[2] ?? 1);
    } else if (row && !(file && !file.kind && /^(index |new file mode |deleted file mode |old mode |new mode |similarity index |rename (from|to) )/.test(row))) invalid();
  }
  if (old || next || !files.length || files.some(f => !f.kind || !(f.added.length + f.removed.length))) invalid();
  const normalize = lines => lines.join('\n').replace(/\s/g, '');
  const substantive = files.filter(f => normalize(f.added) !== normalize(f.removed));
  const source = substantive.filter(f => f.kind === 'Other source');
  const questions = [];
  if (files.length !== substantive.length) questions.push('Some changes differ only in whitespace. Check indentation, strings and syntax before discounting them.');
  if (files.some(f => f.kind.startsWith('Generated'))) questions.push('Identify generator inputs and check dependencies separately from authored work.');
  if (source.some(f => [...f.added,...f.removed].some(line => /auth|session|token|password|permission|member|access/i.test(line)))) {
    questions.push('Access-related terms changed. Which allowed and denied cases did the reviewer reproduce?');
  }
  if (source.some(f => f.added.length + f.removed.length <= 4)) questions.push('A small change may affect important behavior. Show the earlier failure and the new result.');
  if (source.length) questions.push(substantive.some(f => f.kind === 'Tests')
    ? 'Test code changed. Which result demonstrates the requirement and what remains untested?'
    : 'No changed test was identified. Which existing checks cover the behavior?');
  if (substantive.some(f => f.kind === 'Documentation')) questions.push('Can another person reproduce the documented steps?');
  questions.push('Compare against the approved DNA and confirm authorship with the people involved.');
  return { categories: [...new Set(files.map(f => f.kind))], questions };
}
