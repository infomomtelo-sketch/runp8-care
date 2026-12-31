// node tests/asset-version.test.mjs         check
// node tests/asset-version.test.mjs --write update the versions after editing a script
// title22.app tells browsers to keep .js files for hours, so a phone could run a
// new page with an old script. Every page loads its own scripts with ?v=<hash of
// the file>: a changed file gets a new address.
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
const root = new URL('../', import.meta.url);
const hash = f => createHash('sha256').update(readFileSync(new URL(f, root))).digest('hex').slice(0, 10);
const write = process.argv.includes('--write');
let fails = 0, seen = 0;
for (const page of readdirSync(root).filter(f => f.endsWith('.html'))) {
  const html = readFileSync(new URL(page, root), 'utf8');
  const out = html.replace(/(<script[^>]*?\ssrc=")\/([A-Za-z0-9._-]+\.js)(\?v=[0-9a-f]*)?(")/g, (all, a, file, v, z) => {
    seen++;
    const want = '?v=' + hash(file);
    if (v !== want && !write) { fails++; console.log(`FAIL ${page}: ${file} should load as /${file}${want}`); }
    return a + '/' + file + want + z;
  });
  if (write && out !== html) writeFileSync(new URL(page, root), out);
}
if (!seen) { fails++; console.log('FAIL no script tags found'); }
console.log(fails ? `\n${fails} FAILED (run with --write)` : `all passed (${seen} script tags)`);
process.exit(fails ? 1 : 0);
