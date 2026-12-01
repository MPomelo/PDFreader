import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile, copyFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { chromium, expect } from '@playwright/test';

const [executable, profile] = process.argv.slice(2);
const ci = !executable && !profile && process.env.GITHUB_ACTIONS === 'true';
if (process.platform !== 'win32' || !ci && (!executable || !profile || basename(profile) !== 'local.pomelo.pdfreader.upgrade-qa')) {
  throw Error('Use a fresh Windows Actions runner or provide the isolated upgrade QA build and profile.');
}
const exe = resolve(executable ?? 'src-tauri/target/release/pdfreader.exe');
const data = resolve(profile ?? join(process.env.APPDATA, 'local.pomelo.pdfreader'));
const policyPort = ci ? Number(process.env.PDFREADER_TEST_CDP_PORT || 0) : 0;
if (!ci) {
  assert.equal(data.toLowerCase(), resolve(process.env.APPDATA, 'local.pomelo.pdfreader.upgrade-qa').toLowerCase());
  const product = execFileSync('powershell.exe', ['-NoProfile', '-Command',
    '[Diagnostics.FileVersionInfo]::GetVersionInfo($env:PDFREADER_QA_BINARY).ProductName'],
  { windowsHide: true, encoding: 'utf8', env: { ...process.env, PDFREADER_QA_BINARY: exe } }).trim();
  assert.equal(product, 'PDFreader Upgrade QA');
}
const local = join(data, 'local-v1');
await mkdir('test-results', { recursive: true });
const scratch = await mkdtemp(resolve('test-results/integrated-workspace-'));
const scans = join(scratch, 'ocr-scans.pdf');
const note = join(scratch, 'integration.md');
const paper = join(scratch, 'integration-paper.pdf');
const recovered = join(scratch, 'recovered.pdf');
const initialNote = '# Original note\n';
const reviewed = 'Reviewed OCR text from the first scan.';
const oldPdf = await readFile('docs/assets/research-notes.pdf');
execFileSync('python', ['scripts/pdf-ocr-fixture.py', scans]);
await copyFile('docs/assets/research-notes.pdf', paper);
await writeFile(note, initialNote);

let app, page, browser, launch = 0, owned = false;
let translationRequest, chatRequest;
const errors = [];
const model = 'pdfreader-qa:latest';
const server = createServer(async (request, response) => {
  response.setHeader('content-type', 'application/json');
  if (request.url === '/api/tags') { response.end(JSON.stringify({ models: [{ name: model }] })); return; }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const payload = JSON.parse(Buffer.concat(chunks).toString());
  if (request.url === '/api/chat') {
    chatRequest = payload;
    const marker = payload.messages.at(-1).content.match(/\[\[M[a-f0-9]+\]\]/)?.[0] ?? '';
    response.setHeader('content-type', 'application/x-ndjson');
    response.end(JSON.stringify({ message: { role: 'assistant', content: 'Read offline OCR source ' + marker }, done: true }) + '\n');
  } else if (request.url === '/v1/chat/completions') {
    translationRequest = payload;
    response.end(JSON.stringify({ model, choices: [{ finish_reason: 'stop', message: { content: 'Translated the reviewed OCR text.' } }] }));
  } else { response.statusCode = 404; response.end('{}'); }
});

const button = (name, root = page) => root.getByRole('button', { name, exact: true });
const tab = path => page.getByRole('tab', { name: basename(path), exact: true });
const frame = name => page.frameLocator(`iframe[title="PDF · ${basename(name)}"]`);
const editor = () => page.getByRole('textbox', { name: 'Markdown 编辑器' });
const invoke = (command, args = {}) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
const readDrafts = path => readdir(path).catch(error => { if (error.code === 'ENOENT') return []; throw error; });

async function start(args = []) {
  const run = ++launch;
  const port = policyPort || 14890 + run;
  app = spawn(exe, args, { windowsHide: true, env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: join(scratch, `webview-${run}`),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  } });
  let endpoint;
  await expect.poll(async () => {
    if (app.exitCode !== null) throw Error(`PDFreader exited with ${app.exitCode}`);
    endpoint = await fetch(`http://127.0.0.1:${port}/json/version`).then(result => result.json()).catch(() => null);
    return endpoint?.webSocketDebuggerUrl;
  }, { timeout: 20000 }).toBeTruthy();
  browser = await chromium.connectOverCDP(endpoint.webSocketDebuggerUrl);
  const context = browser.contexts()[0];
  page = context.pages()[0] ?? await context.waitForEvent('page');
  page.on('pageerror', error => errors.push(error.message));
  await expect(tab(paper)).toBeVisible({ timeout: 15000 });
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

async function openOcr(lang) {
  const toolbar = page.getByRole('toolbar', { name: '文档工具栏' });
  const action = button('离线识别当前页', toolbar);
  if (!await action.isVisible()) await button('更多 PDF 工具', toolbar).click();
  await action.click();
  const dialog = page.getByRole('dialog', { name: '离线识别当前页' });
  await dialog.getByLabel('识别语言').selectOption(lang);
  return dialog;
}

async function ocr(lang, split = false) {
  const dialog = await openOcr(lang);
  if (split) await dialog.getByLabel('双栏（先左后右）').check();
  await button('开始识别', dialog).click();
  await expect(dialog.getByRole('status')).toContainText('识别完成', { timeout: 25000 });
  return dialog;
}

async function selectPage(number) {
  const numberBox = page.getByRole('textbox', { name: '页码', exact: true });
  await numberBox.fill(String(number));
  await numberBox.press('Enter');
  await expect.poll(() => frame(scans).locator('body').evaluate(() => window.PDFViewerApplication?.pdfViewer.currentPageNumber)).toBe(number);
}

try {
  await mkdir(data);
  owned = true;
  await mkdir(local);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await writeFile(join(data, 'api-settings-v1.json'), JSON.stringify({ version: 1, activeId: 'local-qa',
    profiles: [{ id: 'local-qa', name: 'Local QA', provider: 'custom', model, auth: 'none', baseUrl: `http://127.0.0.1:${port}/v1` }],
    prompt: 'translate', glossary: '', timeoutSeconds: 15, maxTokens: 512, targetLanguage: '中文', streaming: false, answerStyle: 'concise' }));
  await writeFile(join(local, 'chat.json'), JSON.stringify({ version: 1, revision: 1, data: { version: 1, conversations: [],
    preferences: { provider: 'ollama', models: { openai: '', anthropic: '', ollama: model, chatgpt: '', compatible: '' },
      prompt: '', ollamaPort: port, sendShortcut: 'enter', commands: [], apiProfileId: '' } } }));

  await start([paper, note, scans]);
  await tab(scans).click();
  const { languages } = await invoke('ocr_languages');
  const english = languages.find(([tag]) => /^en[-_]/i.test(tag));
  if (english) {
    const cancelled = await openOcr(english[0]);
    await frame(scans).locator('body').evaluate(() => {
      const pdf = window.PDFViewerApplication.pdfDocument;
      const readPage = pdf.getPage;
      pdf.getPage = async function (number) {
        pdf.getPage = readPage;
        await new Promise(resolve => setTimeout(resolve, 800));
        return readPage.call(this, number);
      };
    });
    await button('开始识别', cancelled).click();
    await button('取消识别', cancelled).click();
    await expect(cancelled.getByRole('status')).toHaveText('已取消。');
    await expect(cancelled.getByRole('textbox')).toHaveValue('');
    await button('关闭', cancelled).click();
    let dialog = await ocr(english[0]);
    await expect(dialog.getByRole('textbox')).toHaveValue(/Offline optical recognition/i);
    await button('关闭', dialog).click();
    await selectPage(2);
    dialog = await ocr(english[0], true);
    assert.match(await dialog.getByRole('textbox').inputValue(), /Left column[\s\S]+Right column/i);
    await button('关闭', dialog).click();
    const chinese = languages.find(([tag]) => /^zh[-_]/i.test(tag));
    if (chinese && await page.getByRole('toolbar', { name: '文档工具栏' }).locator('.page-control').innerText().then(text => text.includes('3'))) {
      await selectPage(3);
      dialog = await ocr(chinese[0]);
      assert.match((await dialog.getByRole('textbox').inputValue()).replace(/\s/g, ''), /离线识别科研文档/);
      await button('关闭', dialog).click();
      console.log('Verified Chinese OCR on a raster-only PDF page.');
    }
    await selectPage(1);
    dialog = await ocr(english[0]);
    await dialog.getByRole('textbox').fill(reviewed);
    await button('翻译', dialog).click();
    const result = page.getByRole('region', { name: '翻译结果' });
    await expect(result).toContainText('Translated the reviewed OCR text.', { timeout: 15000 });
    await button('更多译文操作', result).click();
    await button('查看源码', result).click();
    await expect(page.getByLabel('译文 Markdown 与 LaTeX 源码')).toHaveValue('Translated the reviewed OCR text.', { timeout: 15000 });
    assert.equal(translationRequest.messages.at(-1).content, reviewed);
    dialog = await ocr(english[0]);
    await dialog.getByRole('textbox').fill(reviewed);
    await button('加入问答', dialog).click();
    await page.getByRole('textbox', { name: '对话输入' }).fill('Where is the source?');
    await button('发送').click();
    await expect(page.getByRole('log')).toContainText('Read offline OCR source');
    assert.match(chatRequest.messages.at(-1).content, /Reviewed OCR text/);
    assert.ok(!JSON.stringify(chatRequest).includes(basename(scans)));
    await expect.poll(async () => (await readDrafts(join(local, 'chat-v2'))).filter(name => /^session-.+\.json$/.test(name)).length).toBe(1);
  } else {
    if (!ci) throw Error('The local acceptance run requires an English Windows OCR pack.');
    console.log('Skipped OCR samples because this Actions runner has no English OCR pack.');
  }

  await tab(note).click();
  if (!await editor().isVisible()) await button('左右分栏').click();
  await editor().fill('# Recovered integration note');
  await expect.poll(async () => (await readDrafts(join(data, 'text-drafts-v1'))).length).toBeGreaterThan(0);

  await tab(paper).click();
  const paperFrame = frame(paper);
  const span = paperFrame.locator('.page[data-page-number="1"] .textLayer span[dir]').first();
  await expect(span).toBeVisible();
  await span.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await span.click({ button: 'right' });
  const selectionToolbar = paperFrame.getByRole('toolbar', { name: '选区操作' });
  await button('更多', selectionToolbar).click();
  await button('下划线', selectionToolbar).click();
  await expect.poll(async () => (await readDrafts(join(local, 'pdf-drafts-v1'))).filter(name => name.endsWith('.draft')).length).toBe(1);
  assert.deepEqual(await readFile(paper), oldPdf);
  await stop();

  await start();
  await expect(button('查看恢复草稿')).toBeVisible();
  await button('查看恢复草稿').click();
  await expect(page.getByRole('textbox', { name: '草稿正文预览' })).toHaveValue('# Recovered integration note');
  await button('恢复草稿').click();
  await expect(editor()).toHaveText('# Recovered integration note');
  assert.equal(await readFile(note, 'utf8'), initialNote);
  const snapshotDirectory = join(local, 'pdf-drafts-v1');
  const pending = await readDrafts(snapshotDirectory);
  assert.equal(pending.length, 1);
  const snapshotPath = join(snapshotDirectory, pending[0]);
  const validSnapshot = await readFile(snapshotPath);
  await button('查看批注恢复').click();
  const recovery = page.getByRole('dialog', { name: '恢复 PDF 批注' });
  await writeFile(snapshotPath, validSnapshot.subarray(0, validSnapshot.indexOf(10) + 1));
  await button('导出并打开副本', recovery).click();
  await expect(recovery.getByRole('alert')).toContainText('批注快照不完整');
  assert.deepEqual(await readDrafts(snapshotDirectory), pending);
  await writeFile(snapshotPath, validSnapshot);
  await Promise.all([
    button('导出并打开副本', recovery).click(),
    promisify(execFile)('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolve('scripts/save-stage05-dialog.ps1'),
      '-AppProcessId', String(app.pid), '-TargetPath', recovered], { windowsHide: true, timeout: 20000 }),
  ]);
  await expect.poll(() => stat(recovered).then(item => item.size).catch(() => 0), { timeout: 15000 }).toBeGreaterThan(oldPdf.length);
  await expect(tab(recovered)).toBeVisible();
  await expect.poll(() => frame(recovered).locator('body').evaluate(async () => {
    const pdf = window.PDFViewerApplication?.pdfDocument;
    return pdf ? (await pdf.getPage(1).then(page => page.getAnnotations())).some(annotation => annotation.subtype === 'Underline') : false;
  })).toBe(true);
  assert.deepEqual(await readFile(paper), oldPdf);
  assert.deepEqual(await readDrafts(snapshotDirectory), []);

  if (english) {
    const citation = button('定位原文 · ocr-scans.pdf · 第 1 页');
    await expect(citation).toBeVisible({ timeout: 15000 });
    await citation.click();
    await expect(tab(scans)).toHaveAttribute('aria-selected', 'true');
  }
  assert.deepEqual(errors, []);
  console.log(`Verified native PDF and text crash recovery, original bytes, annotation rendering, and available OCR integrations in ${scratch}.`);
} catch (error) {
  if (page && !page.isClosed()) {
    try {
      await page.screenshot({ path: join(scratch, 'failure.png'), timeout: 3000 });
      const alerts = await page.getByRole('alert').allTextContents();
      if (alerts.length) console.error(alerts.join('\n'));
    } catch { /* Preserve the original test failure. */ }
  }
  throw error;
} finally {
  await stop();
  if (server.listening) { server.closeAllConnections(); server.close(); }
  if (owned) await rm(data, { recursive: true, force: true });
}
