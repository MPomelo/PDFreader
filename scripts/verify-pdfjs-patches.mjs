import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const version = '6.5.438';
const archiveName = `pdfjs-${version}-dist.zip`;
const sha256 = 'fcbe9ba21d9911843e3502adc178a7f549a524a4055f887bedc942e5490c6ba1';
const patches = ['notes', 'text-markup', 'annotation-workspace', 'textbox-toolbar', 'zoom'].map(name => resolve(`scripts/patch-pdfjs-${name}.mjs`));
const expected = ['build/pdf.mjs', 'build/pdf.worker.mjs', 'web/viewer.mjs'];
const localArchive = process.argv[2];

await mkdir('test-results', { recursive: true });
const root = await mkdtemp(resolve('test-results/pdfjs-replay-'));
try {
  const target = join(root, archiveName);
  let zip;
  if (localArchive) zip = await readFile(localArchive);
  else {
    const upstream = await fetch(`https://github.com/mozilla/pdf.js/releases/download/v${version}/${archiveName}`,
      { signal: AbortSignal.timeout(60000) });
    if (!upstream.ok) throw Error(`PDF.js archive download failed (${upstream.status})`);
    zip = Buffer.from(await upstream.arrayBuffer());
  }
  assert.equal(createHash('sha256').update(zip).digest('hex'), sha256, 'Unexpected official PDF.js archive hash');
  await writeFile(target, zip);
  const vendor = join(root, 'public', 'pdfjs');
  await mkdir(vendor, { recursive: true });
  execFileSync('tar', ['-xf', target, '-C', vendor, ...expected], { stdio: 'inherit' });
  function replay() {
    for (const patch of patches) execFileSync(process.execPath, [patch], { cwd: root, stdio: 'inherit' });
  }
  async function verify() {
    for (const file of expected) {
      const rebuilt = await readFile(join(vendor, file));
      const committed = await readFile(join('public/pdfjs', file));
      assert.ok(rebuilt.equals(committed), `Replayed PDF.js module differs from the working tree: ${file}`);
    }
  }
  replay();
  await verify();
  replay();
  await verify();
  console.log(`Verified the PDF.js ${version} archive, all ${patches.length} local patches and idempotent replay.`);
} finally { await rm(root, { recursive: true, force: true }); }
