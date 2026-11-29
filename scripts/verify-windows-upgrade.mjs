import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';

const previousVersion = '2.2.4';
const previousSha256 = '69962f5c23e46bec33542a5cff32af044ec7265047efe0893bf8d49e71fb4b46';
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const [previousInput, candidateInput] = process.argv.slice(2);
const isolated = !!previousInput && !!candidateInput;
if (process.platform !== 'win32' || !isolated && (previousInput || candidateInput || process.env.GITHUB_ACTIONS !== 'true')) {
  throw Error('Use a clean GitHub Actions runner or pass both isolated QA installers.');
}
const product = isolated ? 'PDFreader Upgrade QA' : 'PDFreader';
const identifier = isolated ? 'local.pomelo.pdfreader.upgrade-qa' : 'local.pomelo.pdfreader';
const policyPort = isolated ? 0 : Number(process.env.PDFREADER_TEST_CDP_PORT || 0);
const setupName = value => `${product}_${value}_x64-setup.exe`;
const exists = path => stat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
const powerShell = (command, env = {}) => execFileSync('powershell.exe', ['-NoProfile', '-Command', command],
  { windowsHide: true, encoding: 'utf8', env: { ...process.env, ...env } }).trim();
const productInfo = file => powerShell(
  `$v = [Diagnostics.FileVersionInfo]::GetVersionInfo($env:PDFREADER_UPGRADE_QA_FILE); ConvertTo-Json @($v.ProductName, $v.ProductVersion) -Compress`,
  { PDFREADER_UPGRADE_QA_FILE: file });
const hash = async file => createHash('sha256').update(await readFile(file)).digest('hex');
const roaming = powerShell("[Environment]::GetFolderPath('ApplicationData')");
assert.ok(roaming, 'Windows Roaming AppData directory unavailable');
const dataRoot = resolve(roaming, identifier);
assert.equal(basename(dataRoot), identifier);
assert.ok(!await exists(dataRoot), `A fresh application data directory is required: ${dataRoot}`);

await mkdir('test-results', { recursive: true });
const scratch = await mkdtemp(resolve('test-results/windows-upgrade-'));
const oldSetup = isolated ? resolve(previousInput) : join(scratch, setupName(previousVersion));
const nextSetup = isolated ? resolve(candidateInput) : resolve('src-tauri/target/release/bundle/nsis', setupName(version));
const destination = join(scratch, 'installed');
const exe = join(destination, 'pdfreader.exe');
const uninstall = join(destination, 'uninstall.exe');
const stateDir = join(dataRoot, 'local-v1');
const file = join(scratch, 'upgrade-note.md');
const pdf = join(scratch, 'upgrade-reading.pdf');
const note = '# Note saved before upgrade\n\nThis local document must survive.\n';
const savedPath = file => '\\\\?\\' + file;
const chatId = randomUUID(), textId = randomUUID(), pdfId = randomUUID();
const turns = [{ id: randomUUID(), prompt: 'Question before upgrade', provider: 'openai', model: 'upgrade-fixture', text: 'Answer saved before upgrade', state: 'complete', materials: [] }];
const preferences = { provider: 'openai', models: { openai: 'upgrade-fixture', anthropic: '', ollama: '', chatgpt: '', compatible: '' },
  prompt: 'Settings saved before upgrade', ollamaPort: 11434, sendShortcut: 'enter', commands: [], apiProfileId: '' };
const legacy = { version: 1, revision: 5, data: { version: 1, preferences, conversations: [{ id: chatId, updated: '2026-01-01T00:00:00Z', turns }] } };
let app, launch = 0, dataCreated = false;

async function run(file, args) {
  const child = spawn(file, args, { windowsHide: true, windowsVerbatimArguments: true });
  let code;
  try { [code] = await once(child, 'exit', { signal: AbortSignal.timeout(90000) }); }
  finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
  assert.equal(code, 0, `${basename(file)} exited with ${code}`);
}

async function start() {
  const run = ++launch;
  const port = policyPort || 14880 + run;
  app = spawn(exe, [], { windowsHide: true, env: { ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: join(scratch, `webview-${run}`), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  } });
  let endpoint;
  for (let count = 0; count < 250 && !endpoint; count++) {
    if (app.exitCode !== null) throw Error(`PDFreader exited with ${app.exitCode}`);
    endpoint = await fetch(`http://127.0.0.1:${port}/json/version`).then(res => res.json()).catch(() => null);
    if (!endpoint) await delay(80);
  }
  assert.ok(endpoint?.webSocketDebuggerUrl, 'WebView2 debugging endpoint unavailable');
  const browser = await chromium.connectOverCDP(endpoint.webSocketDebuggerUrl);
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? await context.waitForEvent('page');
  await expect(page.getByRole('log')).toContainText(turns[0].text, { timeout: 15000 });
  await expect(page.getByRole('tab', { name: basename(file), exact: true })).toBeVisible();
  await expect(page.getByRole('article', { name: 'Markdown 预览' })).toContainText('This local document must survive.');
  const viewer = page.frameLocator(`iframe[title="PDF · ${basename(pdf)}"]`).locator('body');
  await expect.poll(() => viewer.evaluate(() => window.PDFViewerApplication?.pdfViewer?.currentPageNumber), { timeout: 15000 }).toBe(2);
  const invoke = (command, args = {}) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
  return invoke;
}

async function stop() {
  if (!app || app.exitCode !== null || app.signalCode !== null) return;
  const closed = once(app, 'exit');
  app.kill();
  await closed;
  if (policyPort) {
    await expect.poll(() => fetch(`http://127.0.0.1:${policyPort}/json/version`).then(() => true, () => false),
      { timeout: 10000 }).toBe(false);
  }
}

try {
  if (!isolated) {
    const url = `https://github.com/MPomelo/PDFreader/releases/download/v${previousVersion}/${basename(oldSetup)}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw Error(`Previous installer download failed (${response.status})`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(createHash('sha256').update(bytes).digest('hex'), previousSha256);
    await writeFile(oldSetup, bytes);
  } else {
    for (const [setup, value] of [[oldSetup, previousVersion], [nextSetup, version]]) {
      assert.equal(basename(setup), setupName(value));
      assert.equal(JSON.parse(productInfo(setup))[0], product, 'Local installer must be the isolated QA product');
    }
  }
  assert.notEqual(await hash(oldSetup), await hash(nextSetup));
  await mkdir(dataRoot);
  dataCreated = true;
  await run(oldSetup, ['/S', `/D=${destination}`]);
  const oldHash = await hash(exe);
  assert.ok([previousVersion, previousVersion + '.0'].includes(JSON.parse(productInfo(exe))[1]), 'Unexpected previous executable version');

  await mkdir(stateDir, { recursive: true });
  await writeFile(file, note);
  await copyFile('public/pdfjs/web/compressed.tracemonkey-pldi-09.pdf', pdf);
  const fingerprint = await hash(pdf);
  await writeFile(join(stateDir, 'chat.json'), JSON.stringify(legacy));
  await writeFile(join(stateDir, 'state.json'), JSON.stringify({ version: 1, revision: 3, data: { version: 1,
    recents: [{ fingerprint, name: basename(pdf), path: savedPath(pdf), page: 2, zoom: 'auto', time: '2026-01-01T00:00:00Z' }],
    layout: { left: false, right: false, reading: false, floating: false, theme: 'light', leftWidth: 220, rightWidth: 340 },
    workspace: { version: 1, focus: 'right', lowerShare: 0.5, rightShare: 0.4, order: { upper: [pdfId], lower: [textId], right: [chatId] },
      selected: { upper: pdfId, lower: textId, right: chatId }, collapsed: { upper: false, lower: false, right: false }, resources: [
        { id: pdfId, kind: 'pdf', path: savedPath(pdf), name: basename(pdf), fingerprint },
        { id: textId, kind: 'markdown', path: savedPath(file), name: basename(file) },
        { id: chatId, kind: 'chat', name: 'AI 对话' },
      ] },
  } }));
  const before = await start();
  assert.equal((await before('local_read', { kind: 'chat', document: '' })).data.preferences.prompt, preferences.prompt);
  await stop();

  await run(nextSetup, ['/S', `/D=${destination}`]);
  assert.notEqual(await hash(exe), oldHash);
  assert.ok([version, version + '.0'].includes(JSON.parse(productInfo(exe))[1]), 'Unexpected installed executable version');
  const installed = await readFile(exe);
  const pe = installed.readUInt32LE(0x3c);
  assert.equal(installed.readUInt32LE(pe), 0x4550);
  assert.equal(installed.readUInt16LE(pe + 4), 0x8664);
  assert.equal(await readFile(file, 'utf8'), note);
  assert.equal(await hash(pdf), fingerprint);
  const after = await start();
  assert.equal((await after('update_status')).currentVersion, version);
  assert.equal((await after('local_read', { kind: 'state', document: '' })).data.layout.theme, 'light');
  assert.deepEqual(await after('chat_history_preferences'), preferences);
  assert.deepEqual((await after('chat_history_read', { id: chatId })).turns, turns);
  assert.deepEqual(JSON.parse(await readFile(join(stateDir, 'chat.json'), 'utf8')), legacy);
} finally {
  try {
    await stop();
    if (await exists(uninstall)) {
      await run(uninstall, ['/S']);
      await expect.poll(() => exists(exe)).toBe(false);
    }
  } finally { if (dataCreated) await rm(dataRoot, { recursive: true, force: true }); }
}
console.log(`Verified Windows NSIS upgrade ${previousVersion} → ${version}, installed x64 binary, PDF reading position, note, settings and migrated chat.`);
