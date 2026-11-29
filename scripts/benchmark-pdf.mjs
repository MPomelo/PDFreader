import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, open, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';
import { chromium, expect } from '@playwright/test';

const [binary, dataPath, runCount = '3'] = process.argv.slice(2);
if (process.platform !== 'win32' || !binary || !dataPath || !/^local\.pomelo\.pdfreader\..+-qa$/.test(basename(resolve(dataPath))) || !/^[1-9]$/.test(runCount)) {
  throw Error('Use an isolated Windows QA build: npm run bench:pdf -- <exe> <QA app-data directory> [runs 1–9]');
}
const exe = resolve(binary);
const statePath = join(resolve(dataPath), 'local-v1', 'state.json');
await mkdir('test-results/pdf-benchmark', { recursive: true });
const output = await mkdtemp(resolve('test-results/pdf-benchmark/run-'));
await mkdir(join(resolve(dataPath), 'local-v1'), { recursive: true });
const previous = await readFile(statePath).catch(error => { if (error.code === 'ENOENT') return null; throw error; });

async function makeScan(file) {
  // Pre-generate pixels, then write valid image streams rather than padding the PDF.
  const width = 2400, height = 1800, pages = 20;
  const pixels = Buffer.alloc(width * height);
  let seed = 983;
  for (let i = 0; i < pixels.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    pixels[i] = seed >>> 24;
  }
  const image = deflateSync(pixels);
  const handle = await open(file, 'wx');
  let bytes = 0;
  const offsets = [0];
  const write = async value => {
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value);
    for (let offset = 0; offset < buffer.length;) {
      const count = (await handle.write(buffer, offset, buffer.length - offset)).bytesWritten;
      assert.ok(count > 0); offset += count; bytes += count;
    }
  };
  const object = async (...parts) => {
    const id = offsets.length;
    offsets.push(bytes);
    await write(`${id} 0 obj\n`);
    for (const part of parts) await write(part);
    await write('\nendobj\n');
  };
  try {
    await write('%PDF-1.7\n');
    await object('<< /Type /Catalog /Pages 2 0 R >>');
    await object(`<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, page) => `${3 + page * 3} 0 R`).join(' ')}] >>`);
    for (let page = 0; page < pages; page++) {
      const id = 3 + page * 3;
      const contents = 'q 576 0 0 432 18 180 cm /Scan Do Q';
      await object(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${id + 1} 0 R /Resources << /XObject << /Scan ${id + 2} 0 R >> >> >>`);
      await object(`<< /Length ${contents.length} >>\nstream\n${contents}\nendstream`);
      await object(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.length} >>\nstream\n`, image, '\nendstream');
    }
    const xref = bytes;
    await write(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Root 1 0 R /Size ${offsets.length} >>\nstartxref\n${xref}\n%%EOF\n`);
  } finally { await handle.close(); }
}

let app, trial = 0;
async function stop() {
  if (!app || app.exitCode !== null || app.signalCode !== null) return;
  const closed = once(app, 'exit');
  app.kill();
  await closed;
}

const savedPath = path => '\\\\?\\' + resolve(path);
async function measure(files, restored) {
  const run = ++trial;
  const port = 14810 + run;
  const resources = files.map(file => ({ id: randomUUID(), kind: 'pdf', name: basename(file), path: savedPath(file) }));
  // Put the visible file after the two background files in the saved resource order.
  const logicalOrder = resources.map(item => item.id);
  const active = logicalOrder.at(-1);
  const workspace = restored ? { version: 1, resources, focus: 'upper', order: { upper: logicalOrder, lower: [], right: [] },
    selected: { upper: active, lower: '', right: '' }, collapsed: { upper: false, lower: false, right: false }, lowerShare: 0.5, rightShare: 0.4 } : undefined;
  await writeFile(statePath, JSON.stringify({ version: 1, revision: 1, data: { version: 1, workspace, recents: [],
    layout: { left: false, reading: false, leftWidth: 220, rightWidth: 340, theme: 'system' } } }));
  const started = performance.now();
  app = spawn(exe, restored ? [] : files, { windowsHide: true, env: { ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: join(output, `webview-${run}`),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  } });
  let endpoint;
  for (let i = 0; i < 400 && !endpoint; i++) {
    if (app.exitCode !== null) throw Error(`Benchmark app exited with ${app.exitCode}`);
    endpoint = await fetch(`http://127.0.0.1:${port}/json/version`).then(response => response.json()).catch(() => null);
    if (!endpoint) await delay(50);
  }
  assert.ok(endpoint?.webSocketDebuggerUrl, 'WebView2 debugging endpoint unavailable');
  const browser = await chromium.connectOverCDP(endpoint.webSocketDebuggerUrl);
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? await context.waitForEvent('page');
  const firstPage = name => page.waitForFunction(title => {
    const frame = Array.from(document.querySelectorAll('.document-pane[data-active="true"] iframe')).find(frame => frame.title === title);
    const view = frame?.contentWindow?.PDFViewerApplication?.pdfViewer?.getPageView(0);
    // PDF.js 6.5.438 RenderingStates.FINISHED.
    return view?.renderingState === 3 && Boolean(view.canvas?.getClientRects().length);
  }, `PDF · ${name}`, { timeout: 60000 });
  await firstPage(basename(files.at(-1)));
  const firstPageMs = Math.round(performance.now() - started);
  const viewersAtFirstPage = await page.locator('.document-pane iframe').count();
  for (const item of resources) await expect(page.getByRole('tab', { name: item.name, exact: true })).toBeVisible();
  const tabsReadyMs = Math.round(performance.now() - started);
  await delay(1000);
  const viewers = await page.locator('.document-pane iframe').count();
  const cdp = await browser.newBrowserCDPSession();
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
  const pids = [...new Set([app.pid, ...processInfo.map(process => process.id)])].filter(id => Number.isSafeInteger(id) && id > 0);
  const processMemory = Number(execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `(Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Measure-Object -Property WorkingSet64 -Sum).Sum`],
  { windowsHide: true, encoding: 'utf8' }).trim());
  assert.ok(processMemory > 0, 'Could not measure app and WebView2 working set');
  let switchMs;
  if (restored) {
    const switching = performance.now();
    await page.getByRole('tab', { name: basename(files[0]), exact: true }).click();
    await firstPage(basename(files[0]));
    switchMs = Math.round(performance.now() - switching);
  }
  await stop();
  return { firstPageMs, viewersAtFirstPage, tabsReadyMs, workingSetMiB: Math.round(processMemory / 1024 ** 2), viewers, switchMs };
}

try {
  const normal = resolve('docs/assets/research-notes.pdf');
  const scan = join(output, 'benchmark-scan.pdf');
  const otherScan = join(output, 'benchmark-scan-copy.pdf');
  await makeScan(scan);
  // The content fingerprint may match, but PDFreader still keeps separate tabs for these two paths.
  await copyFile(scan, otherScan);
  const report = { binarySha256: createHash('sha256').update(await readFile(exe)).digest('hex'),
    files: { paperBytes: (await stat(normal)).size, scanBytes: (await stat(scan)).size }, normal: [], scan: [], restored: [] };
  for (let run = 0; run < Number(runCount); run++) {
    report.normal.push(await measure([normal], false));
    report.scan.push(await measure([scan], false));
    report.restored.push(await measure([scan, otherScan, normal], true));
  }
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ output, ...report }, null, 2));
} finally {
  await stop();
  if (previous) await writeFile(statePath, previous);
  else await rm(statePath, { force: true });
}
