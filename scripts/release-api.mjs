// Parse every API and shared module without evaluating any application code.
// This must work without an .env, a database, a bound port or native model access.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isBuiltin, createRequire } from 'node:module';
import { join, dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SourceTextModule } from 'node:vm';

const root = fileURLToPath(new URL('../', import.meta.url)).slice(0, -1);
const api = join(root, 'apps/api');
const declared = JSON.parse(readFileSync(join(api, 'package.json'))).dependencies;
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json')));
assert.deepEqual(lock.packages['apps/api'].dependencies, declared);
const digest = createHash('sha256');
const modules = new Set();

function collect(dir) {
  assert.equal(realpathSync(dir), dir);
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collect(path);
    else {
      assert(entry.isFile() && path.endsWith('.js'), 'Unexpected API source asset');
      modules.add(path);
    }
  }
}
collect(join(api, 'src'));
collect(join(root, 'packages/shared/src'));
assert(modules.has(join(api, 'src/server.js')));

for (const path of modules) {
  const name = relative(root, path);
  const source = readFileSync(path, 'utf8');
  digest.update(JSON.stringify([name, source]));
  const parsed = new SourceTextModule(source, { identifier: name });
  const dynamic = [...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map(m => m[1]);
  for (const specifier of [...parsed.dependencySpecifiers, ...dynamic]) {
    if (isBuiltin(specifier)) continue;
    if (specifier.startsWith('.')) {
      assert(modules.has(resolve(dirname(path), specifier)), 'Missing local import in ' + name);
      continue;
    }
    assert(Object.hasOwn(declared, specifier), 'Undeclared runtime dependency in ' + name);
    const resolved = createRequire(path).resolve(specifier);
    assert(realpathSync(resolved).startsWith(root + sep), 'Dependency outside the V2 checkout');
  }
}
console.log(JSON.stringify({ apiAndSharedModules: modules.size, sourceSha256: digest.digest('hex'),
  lockSha256: createHash('sha256').update(readFileSync(join(root, 'package-lock.json'))).digest('hex') }));
