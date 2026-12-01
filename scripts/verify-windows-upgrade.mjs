import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';

const previousSha256 = '69962f5c23e46bec33542a5cff32af044ec7265047efe0893bf8d49e71fb4b46';
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const [previousInput, candidateInput, mode, ...extra] = process.argv.slice(2);
const isolated = !!previousInput && !!candidateInput;
const from226 = mode === '--from-2.2.6';
const previousVersion = from226 ? '2.2.6' : '2.2.4';
if (process.platform !== 'win32' || !isolated && (previousInput || candidateInput || process.env.GITHUB_ACTIONS !== 'true') ||
    mode && (!isolated || !from226) || extra.length) {
  throw Error('Use a clean GitHub Actions runner or pass both isolated QA installers with optional --from-2.2.6.');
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
assert.equal(dirname(dataRoot).toLowerCase(), resolve(roaming).toLowerCase());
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
const draftText = '# Draft created in PDFreader 2.2.6\n\nRetain the unsaved Markdown.';
let app, browser, page, launch = 0, dataCreated = false;
let server, apiConfig, credentialTarget;
const fixtureKey = `dummy-upgrade-${randomUUID()}`;
const requests = [];

async function run(file, args) {
  const child = spawn(file, args, { windowsHide: true, windowsVerbatimArguments: true });
  let code;
  try { [code] = await once(child, 'exit', { signal: AbortSignal.timeout(90000) }); }
  finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
  assert.equal(code, 0, `${basename(file)} exited with ${code}`);
}

async function start(args = []) {
  const run = ++launch;
  const port = policyPort || 14880 + run;
  app = spawn(exe, args, { windowsHide: true, env: { ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: join(scratch, `webview-${run}`), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  } });
  let endpoint;
  for (let count = 0; count < 250 && !endpoint; count++) {
    if (app.exitCode !== null) throw Error(`PDFreader exited with ${app.exitCode}`);
    endpoint = await fetch(`http://127.0.0.1:${port}/json/version`).then(res => res.json()).catch(() => null);
    if (!endpoint) await delay(80);
  }
  assert.ok(endpoint?.webSocketDebuggerUrl, 'WebView2 debugging endpoint unavailable');
  browser = await chromium.connectOverCDP(endpoint.webSocketDebuggerUrl);
  const context = browser.contexts()[0];
  page = context.pages()[0] ?? await context.waitForEvent('page');
  await expect(page.getByRole('button', { name: '设置', exact: true })).toBeVisible({ timeout: 15000 });
  return (command, args = {}) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
}

const button = name => page.getByRole('button', { name, exact: true });
const tab = path => page.getByRole('tab', { name: basename(path), exact: true });
const viewer = () => page.frameLocator(`iframe[title="PDF · ${basename(pdf)}"]`).locator('body');
const pdfPage = () => viewer().evaluate(() => window.PDFViewerApplication?.pdfViewer?.currentPageNumber);

async function verifyLegacyWorkspace() {
  await expect(page.getByRole('log')).toContainText(turns[0].text, { timeout: 15000 });
  await expect(tab(file)).toBeVisible();
  await expect(page.getByRole('article', { name: 'Markdown 预览' })).toContainText('This local document must survive.');
  await expect.poll(pdfPage, { timeout: 15000 }).toBe(2);
}

async function stop() {
  if (!app || app.exitCode !== null || app.signalCode !== null) return;
  const closed = once(app, 'exit');
  app.kill();
  await closed;
  if (browser) await browser.close().catch(() => {});
  if (policyPort) {
    await expect.poll(() => fetch(`http://127.0.0.1:${policyPort}/json/version`).then(() => true, () => false),
      { timeout: 10000 }).toBe(false);
  }
}

async function create226Data(fingerprint) {
  server = createServer(async (request, response) => {
    const parts = [];
    for await (const chunk of request) parts.push(chunk);
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : null;
    requests.push({ auth: request.headers.authorization, body });
    if (request.url !== '/fixture/chat/completions' || request.method !== 'POST') { response.statusCode = 404; response.end(); return; }
    if (request.headers.authorization !== `Bearer ${fixtureKey}`) { response.statusCode = 401; response.end(); return; }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ model: 'upgrade-fixture', choices: [{ finish_reason: 'stop', message: { content: 'Translation across the overlay.' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const invoke = await start([pdf, file]);
  await expect(tab(pdf)).toBeVisible({ timeout: 15000 });
  await expect(tab(file)).toBeVisible({ timeout: 15000 });
  await tab(pdf).click();
  await expect.poll(pdfPage).toBe(1);
  const pageBox = page.getByRole('textbox', { name: '页码', exact: true });
  await pageBox.fill('2');
  await pageBox.press('Enter');
  await expect.poll(pdfPage).toBe(2);

  await button('设置').click();
  await page.getByLabel('界面主题', { exact: true }).selectOption('dark');
  await button('关闭设置').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await tab(file).click();
  const editor = page.getByRole('textbox', { name: 'Markdown 编辑器' });
  if (!await editor.isVisible()) await button('编辑').click();
  await editor.fill(draftText);
  await expect.poll(async () => (await readdir(join(dataRoot, 'text-drafts-v1')).catch(() => [])).length).toBeGreaterThan(0);
  await expect.poll(async () => {
    const { data } = await invoke('local_read', { kind: 'state', document: '' });
    return [data?.layout?.theme, data?.recents?.find(item => item.fingerprint === fingerprint)?.page];
  }).toEqual(['dark', 2]);

  apiConfig = await invoke('api_load');
  apiConfig.activeId = `upgrade-${randomUUID()}`;
  apiConfig.profiles = [{ id: apiConfig.activeId, name: '2.2.6 translation fixture', provider: 'custom',
    baseUrl: `http://127.0.0.1:${server.address().port}/fixture`, model: 'upgrade-fixture', auth: 'bearer' }];
  apiConfig.streaming = false;
  await invoke('api_save', { config: apiConfig });
  // Only this unique synthetic key is written to the real Windows store.
  credentialTarget = `PDFreader/v1/${apiConfig.activeId}|${apiConfig.profiles[0].baseUrl}|bearer`;
  const saved = await invoke('api_secret_save', { profileId: apiConfig.activeId, key: fixtureKey, sessionOnly: false });
  assert.deepEqual(saved, { mode: 'credential', available: true });
  await invoke('chat_history_save_preferences', { preferences });
  await invoke('chat_history_save', { conversation: { id: chatId, updated: '2026-01-01T00:00:00Z', turns } });
  await confirm226Translation(invoke);
  return readFile(join(dataRoot, 'api-settings-v1.json'));
}

async function confirm226Translation(invoke) {
  const sample = 'Synthetic selection from an upgrade test.';
  const result = await invoke('api_request', { request: {
    requestId: randomUUID(), documentId: 'upgrade-test', profileId: apiConfig.activeId, kind: 'translate', text: sample,
  } });
  assert.equal(result.text, 'Translation across the overlay.');
  assert.equal(requests.at(-1).body.messages.at(-1).content, sample);
  assert.equal(requests.at(-1).auth, `Bearer ${fixtureKey}`);
}

async function verify226Data(invoke, beforeBytes) {
  await expect(tab(pdf)).toBeVisible({ timeout: 15000 });
  await expect(tab(file)).toBeVisible({ timeout: 15000 });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await tab(pdf).click();
  await expect.poll(pdfPage, { timeout: 15000 }).toBe(2);
  await expect(button('查看恢复草稿')).toBeVisible();
  await button('查看恢复草稿').click();
  await expect(page.getByRole('textbox', { name: '草稿正文预览' })).toHaveValue(draftText);
  await button('恢复草稿').click();
  await expect(page.getByRole('textbox', { name: 'Markdown 编辑器' })).toContainText('Retain the unsaved Markdown.');
  const configFile = join(dataRoot, 'api-settings-v1.json');
  assert.deepEqual(await readFile(configFile), beforeBytes);
  assert.ok(!beforeBytes.includes(fixtureKey));
  assert.deepEqual(await invoke('api_load'), apiConfig);
  const secretStatus = () => invoke('api_secret_status', { profileId: apiConfig.activeId });
  assert.deepEqual(await secretStatus(), { mode: 'credential', available: true });
  assert.deepEqual(await invoke('chat_history_preferences'), preferences);
  assert.deepEqual((await invoke('chat_history_read', { id: chatId })).turns, turns);
  await confirm226Translation(invoke);
  apiConfig.profiles[0].name = 'Edited by candidate';
  await invoke('api_save', { config: apiConfig });
  assert.deepEqual(await invoke('api_load'), apiConfig);
  await confirm226Translation(invoke);
  apiConfig.profiles[0].baseUrl = apiConfig.profiles[0].baseUrl.replace(/\/fixture$/, '/changed');
  assert.equal(await invoke('api_save', { config: apiConfig }), null);
  assert.deepEqual(await secretStatus(), { mode: 'missing', available: false });
  await assert.rejects(invoke('api_request', { request: { requestId: randomUUID(), documentId: 'upgrade-test',
    profileId: apiConfig.activeId, kind: 'translate', text: 'Fixture for the changed endpoint.' } }), /密钥/);
  assert.equal(requests.length, 3);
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
  let beforeBytes;
  if (from226) {
    beforeBytes = await create226Data(fingerprint);
  } else {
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
    await verifyLegacyWorkspace();
    assert.equal((await before('local_read', { kind: 'chat', document: '' })).data.preferences.prompt, preferences.prompt);
  }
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
  if (from226) {
    await verify226Data(after, beforeBytes);
    assert.equal(await readFile(file, 'utf8'), note);
    assert.equal(await hash(pdf), fingerprint);
  } else {
    await verifyLegacyWorkspace();
    assert.equal((await after('local_read', { kind: 'state', document: '' })).data.layout.theme, 'light');
    assert.deepEqual(await after('chat_history_preferences'), preferences);
    assert.deepEqual((await after('chat_history_read', { id: chatId })).turns, turns);
    assert.deepEqual(JSON.parse(await readFile(join(stateDir, 'chat.json'), 'utf8')), legacy);
  }
} catch (error) {
  if (page && !page.isClosed()) await page.screenshot({ path: join(scratch, 'failure.png'), timeout: 2500 }).catch(() => {});
  throw error;
} finally {
  if (server?.listening) { server.closeAllConnections(); server.close(); }
  if (credentialTarget && /^PDFreader\/v1\/upgrade-[a-f0-9-]{36}\|http:\/\/127\.0\.0\.1:\d+\/fixture\|bearer$/.test(credentialTarget)) {
    // Covers an assertion failure before the candidate removed the old credential on route change.
    try { execFileSync('cmdkey.exe', [`/delete:${credentialTarget}`], { windowsHide: true, stdio: 'ignore' }); }
    catch { /* The fixture credential is normally already deleted by the candidate. */ }
  }
  try {
    await stop();
    if (await exists(uninstall)) {
      await run(uninstall, ['/S']);
      await expect.poll(() => exists(exe)).toBe(false);
    }
  } finally { if (dataCreated) await rm(dataRoot, { recursive: true, force: true }); }
}
const checks = from226 ? 'PDF page, theme, Markdown draft, original files, translation configuration, credential isolation and chat history written by 2.2.6'
  : 'PDF reading position, note, settings, and migrated legacy chat';
console.log(`Verified Windows NSIS overlay ${previousVersion} → ${version}, installed x64 binary, ${checks}.`);
