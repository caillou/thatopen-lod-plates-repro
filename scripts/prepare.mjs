// Copies the runtime files into public/: web-ifc's wasm, the stock Fragments worker, and the worker with
// patches/worker-lod-plates.patch applied. Runs before `dev` and `build`.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const root = join(dirname(new URL(import.meta.url).pathname), '..');
const worker = require.resolve('@thatopen/fragments/worker');
const wasm = join(dirname(require.resolve('web-ifc')), 'web-ifc.wasm');

// Applies a unified diff in plain JavaScript, so no `patch` binary is needed (StackBlitz has none). Each hunk's old
// lines must occur exactly once in the file.
const applyPatch = (source, diff) => {
  const hunks = diff.split(/^@@.*@@.*\n/m).slice(1);
  return hunks.reduce((text, hunk) => {
    const lines = hunk.replace(/\n$/, '').split('\n');
    const before = lines.filter(line => !line.startsWith('+')).map(line => line.slice(1)).join('\n');
    const after = lines.filter(line => !line.startsWith('-')).map(line => line.slice(1)).join('\n');
    const at = text.indexOf(before);
    if (at < 0 || text.indexOf(before, at + 1) >= 0) throw new Error(`patch hunk does not match exactly once:\n${before}`);
    return text.slice(0, at) + after + text.slice(at + before.length);
  }, source);
};

mkdirSync(join(root, 'public/worker'), { recursive: true });
mkdirSync(join(root, 'public/web-ifc'), { recursive: true });
copyFileSync(wasm, join(root, 'public/web-ifc/web-ifc.wasm'));
copyFileSync(worker, join(root, 'public/worker/stock.mjs'));
const patched = applyPatch(readFileSync(worker, 'utf8'), readFileSync(join(root, 'patches/worker-lod-plates.patch'), 'utf8'));
writeFileSync(join(root, 'public/worker/patched.mjs'), patched);
console.log('public/worker/{stock,patched}.mjs and public/web-ifc/web-ifc.wasm ready');
