import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';

const base = 'http://127.0.0.1:1432';
const server = spawn(process.execPath, [resolve('node_modules/vite/bin/vite.js'), 'preview', '--port', '1432', '--strictPort']);
server.stdout.pipe(process.stdout);
server.stderr.pipe(process.stderr);
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ai0AAAAASUVORK5CYII=';
const source = [
  '# 研究笔记', '', '价格 $10 和 $20。', '',
  String.raw`行内 \(\alpha_1 + \mathbf{v}\) 和 \\(\mathrm{e}^x\\)。`, '',
  String.raw`\[\begin{bmatrix}1 & 2\\3 & 4\end{bmatrix}\]`, '',
  String.raw`错误 \(\unknown{a}\)`, '', '未闭合 $x^2', '',
  '| 表格 | 测试 |', '| --- | --- |', '| a | b |', '',
  '- [x] 任务', '', '```js', '  const amount = "$20";' + ' '.repeat(240) + '// end', '```', '',
  '```unknown', '  raw $x$', '```', '', '![缺图](<例子.assets/不存在 的图片.png>)',
  '![远程](https://example.invalid/note.png)',
].join('\n');
let browser;

try {
  await expect.poll(async () => fetch(base).then(response => response.ok, () => false), { timeout: 15_000 }).toBe(true);
  browser = await chromium.launch(process.env.PDFREADER_CHROMIUM
    ? { executablePath: process.env.PDFREADER_CHROMIUM }
    : process.platform === 'win32' ? { channel: 'msedge' } : {});
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  let remoteLoads = 0;
  await context.route('https://example.invalid/note.png', route => {
    remoteLoads++;
    return route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64') });
  });
  await context.addInitScript(({ source, png }) => {
    const callbacks = new Map(), events = new Map(), disk = new Map(), images = new Map();
    const saved = [];
    const workspaceWrites = [];
    let next = 0;
    const markdown = 'C:/samples/例子.markdown';
    const legacy = 'C:/samples/旧文本.txt';
    const draftPath = 'C:/samples/恢复测试.txt';
    disk.set(markdown, { name: '例子.markdown', path: markdown, revision: 'source', encoding: 'UTF-8', bom: false, content: source, assetsDir: '例子.assets' });
    disk.set(draftPath, { name: '恢复测试.txt', path: draftPath, revision: sessionStorage.getItem('fixture-disk-revision') ?? 'original', encoding: 'UTF-8', bom: true,
      content: sessionStorage.getItem('fixture-disk-content') ?? '磁盘原稿\r\n第二行', assetsDir: '恢复测试.assets' });
    disk.set('C:/samples/existing.txt', { name: 'existing.txt', path: 'C:/samples/existing.txt', revision: 'keep-1', encoding: 'UTF-8', bom: false, content: '原有内容不可覆盖', assetsDir: 'existing.assets' });

    const explorerState = {
      sessionId: '',
      sessionSeq: 0,
      rootPath: 'C:/samples',
      dirs: new Map([
        ['', [
          { name: 'existing.txt', relativePath: 'existing.txt', kind: 'file', capability: 'document', documentKind: 'txt', size: 24 },
          { name: 'fake-png.log', relativePath: 'fake-png.log', kind: 'file', capability: 'textPreview', documentKind: null, size: 64 },
          { name: 'huge.log', relativePath: 'huge.log', kind: 'file', capability: 'textPreview', documentKind: null, size: 9 * 1024 * 1024 },
          { name: 'legacy.log', relativePath: 'legacy.log', kind: 'file', capability: 'textPreview', documentKind: null, size: 42 },
          { name: 'page.html', relativePath: 'page.html', kind: 'file', capability: 'textPreview', documentKind: null, size: 58 },
          { name: 'photo.png', relativePath: 'photo.png', kind: 'file', capability: 'unsupported', documentKind: null, size: 1024 },
        ]],
      ]),
    };
    const sortEntries = list => [...list].sort((a, b) => {
      if ((a.kind === 'directory') !== (b.kind === 'directory')) return a.kind === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' });
    });

    window.fixture = { disk, nextOpen: [markdown], nextSave: '', saved, workspaceWrites, explorerState, emit: (event, payload) => events.get(event)?.({ payload }) };
    window.isTauri = true;
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' } },
      transformCallback: fn => { callbacks.set(++next, fn); return next; },
      async invoke(command, args) {
        switch (command) {
          case 'plugin:event|listen': events.set(args.event, callbacks.get(args.handler)); return args.handler;
          case 'plugin:window|is_maximized': return false;
          case 'local_read': return { version: 1, revision: 0, data: null };
          case 'local_write':
            if (args.kind === 'workspace') workspaceWrites.push(args.data);
            return { version: 1, revision: 1, data: args.data };
          case 'startup_pdfs': return { paths: [], errors: [] };
          case 'choose_workspace_folder': {
            explorerState.sessionId = `exp-session-${++explorerState.sessionSeq}`;
            return {
              sessionId: explorerState.sessionId,
              name: 'samples',
              path: explorerState.rootPath,
              canonicalPath: explorerState.rootPath,
              reusedRoot: false,
            };
          }
          case 'close_workspace_folder': {
            explorerState.sessionId = '';
            return true;
          }
          case 'list_workspace_folder': {
            if (!explorerState.sessionId || args.sessionId !== explorerState.sessionId) {
              throw { code: 'stale_session', message: '目录会话已过期' };
            }
            const rel = args.relativePath ?? '';
            const entries = sortEntries(explorerState.dirs.get(rel) ?? []);
            return {
              sessionId: explorerState.sessionId,
              relativePath: rel,
              entries,
              total: entries.length,
              nextCursor: null,
              hasMore: false,
            };
          }
          case 'open_workspace_file': {
            if (!explorerState.sessionId || args.sessionId !== explorerState.sessionId) {
              throw { code: 'stale_session', message: '目录会话已过期' };
            }
            const rel = args.relativePath;
            const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
            const entry = (explorerState.dirs.get(parent) ?? []).find(item => item.relativePath === rel);
            if (!entry) throw { code: 'not_found', message: '文件不存在' };
            const fullPath = `${explorerState.rootPath}/${rel}`;
            return {
              capability: entry.capability,
              documentKind: entry.documentKind,
              name: entry.name,
              relativePath: rel,
              path: entry.capability === 'document' ? fullPath : null,
              displayPath: entry.capability === 'document' ? fullPath : null,
              size: entry.size ?? 0,
            };
          }
          case 'create_workspace_entry': {
            if (!explorerState.sessionId || args.sessionId !== explorerState.sessionId) {
              throw { code: 'stale_session', message: '目录会话已过期' };
            }
            const parent = args.parentRelativePath ?? '';
            const list = explorerState.dirs.get(parent) ?? [];
            let name = args.name;
            if (!name || !name.trim() || /[\\/:*?"<>|]/.test(name) || name.endsWith('.') || name.endsWith(' ')) {
              throw { code: 'invalid_path', message: '名称包含非法字符或格式无效。' };
            }
            if (args.kind === 'file') {
              const dot = name.lastIndexOf('.');
              if (dot <= 0) name = `${name}.txt`;
              const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
              if (!['txt', 'md', 'markdown'].includes(ext)) {
                throw { code: 'invalid_path', message: '新建文件仅支持 .txt、.md 和 .markdown 格式。' };
              }
            }
            if (list.some(item => item.name.toLowerCase() === name.toLowerCase())) {
              throw { code: 'already_exists', message: '同名文件或文件夹已存在，请改名后重试。' };
            }
            const relativePath = parent ? `${parent}/${name}` : name;
            if (args.kind === 'directory') {
              const entry = { name, relativePath, kind: 'directory', capability: 'none', documentKind: null, size: null };
              explorerState.dirs.set(parent, [...list, entry]);
              explorerState.dirs.set(relativePath, []);
              return { entry, path: null, displayPath: null };
            }
            const docKind = name.toLowerCase().endsWith('.txt') ? 'txt' : 'markdown';
            const entry = { name, relativePath, kind: 'file', capability: 'document', documentKind: docKind, size: 0 };
            explorerState.dirs.set(parent, [...list, entry]);
            const fullPath = `${explorerState.rootPath}/${relativePath}`;
            disk.set(fullPath, {
              name,
              path: fullPath,
              revision: `created-${++next}`,
              encoding: 'UTF-8',
              bom: false,
              content: '',
              assetsDir: name.replace(/\.[^.]+$/, '') + '.assets',
            });
            return { entry, path: fullPath, displayPath: fullPath };
          }
          case 'read_workspace_text_preview': {
            if (!explorerState.sessionId || args.sessionId !== explorerState.sessionId) {
              throw { code: 'stale_session', message: '当前目录会话已失效，请重新打开文件夹。' };
            }
            const rel = args.relativePath;
            if (rel === 'fake-png.log') {
              throw { code: 'binary_file', message: '文件内容包含二进制数据，无法以纯文本打开。' };
            }
            if (rel === 'huge.log') {
              throw { code: 'too_large', message: '文件超过 8 MiB 纯文本预览上限，暂无法打开。' };
            }
            if (rel === 'page.html') {
              return {
                name: 'page.html',
                relativePath: rel,
                encoding: args.encoding ?? 'UTF-8',
                bom: false,
                content: '<div class="raw"><script>alert(1)</script></div>\n第二行源码',
                size: 58,
              };
            }
            if (rel === 'legacy.log') {
              if (!args.encoding) {
                return { name: 'legacy.log', relativePath: rel, encoding: null, bom: false, content: null, size: 42 };
              }
              if (args.encoding === 'UTF-8') {
                throw { code: 'invalid_encoding', message: '无法用所选编码读取此文件，请选择其他编码。' };
              }
              if (args.encoding === 'Big5') {
                return { name: 'legacy.log', relativePath: rel, encoding: 'Big5', bom: false, content: 'Big5 重读内容\n第二行', size: 42 };
              }
              return { name: 'legacy.log', relativePath: rel, encoding: args.encoding, bom: false, content: '中文 GB18030 日志\r\n第二行', size: 42 };
            }
            throw { code: 'not_found', message: '文件不存在' };
          }
          case 'text_draft_list': return { drafts: Object.values(JSON.parse(sessionStorage.getItem('fixture-drafts') ?? '{}')).map(draft => draft.meta), unreadable: 0 };
          case 'pdf_draft_list': return { drafts: [], unreadable: 0 };
          case 'text_draft_read': return JSON.parse(sessionStorage.getItem('fixture-drafts'))[args.id];
          case 'text_draft_reopen': {
            const path = JSON.parse(sessionStorage.getItem('fixture-drafts'))[args.id].meta.path;
            return disk.has(path) ? path : null;
          }
          case 'text_draft_store_asset': sessionStorage.setItem(`fixture-asset-${args.id}-${args.assetId}`, args.data); return;
          case 'text_draft_read_asset': return Uint8Array.from(atob(sessionStorage.getItem(`fixture-asset-${args.id}-${args.assetId}`)), char => char.charCodeAt(0)).buffer;
          case 'text_draft_write':
          case 'text_draft_remove': {
            const drafts = JSON.parse(sessionStorage.getItem('fixture-drafts') ?? '{}');
            if (command === 'text_draft_write') drafts[args.draft.meta.id] = args.draft;
            else {
              for (const key of Object.keys(sessionStorage)) if (key.startsWith(`fixture-asset-${args.id}-`)) sessionStorage.removeItem(key);
              delete drafts[args.id];
            }
            sessionStorage.setItem('fixture-drafts', JSON.stringify(drafts));
            return;
          }
          case 'choose_documents': return window.fixture.nextOpen;
          case 'read_text':
            if (args.path === legacy) return {
              name: '旧文本.txt', path: legacy, revision: 'legacy', encoding: args.encoding ?? null, bom: false,
              content: args.encoding ? '旧文本\r\n第二行' : null, assetsDir: '旧文本.assets',
            };
            return disk.get(args.path);
          case 'choose_text_destination':
            return window.fixture.nextSave ? { path: window.fixture.nextSave, revision: disk.get(window.fixture.nextSave)?.revision ?? null } : null;
          case 'read_text_image': {
            const image = images.get(args.path + '|' + args.relative);
            if (image) return image;
            throw new Error('missing');
          }
          case 'read_dropped_image': return { name: '拖入 图片.png', mime: 'image/png', data: png };
          case 'store_text_image': {
            const folder = disk.get(args.path).assetsDir;
            images.set(args.path + '|' + folder + '/' + args.name, { mime: 'image/png', data: args.data });
            return args.name;
          }
          case 'save_text': {
            const { path, expectedRevision, sourcePath, parts, links, attachments, encoding, bom } = args.request;
            if ((disk.get(path)?.revision ?? null) !== expectedRevision) throw new Error('保存冲突');
            const name = path.split('/').at(-1), assetsDir = name.replace(/\.[^.]+$/, '') + '.assets';
            const urls = attachments.map(({ kind, name, data }, index) => {
              if (kind === 'copy') data = images.get(sourcePath + '|' + disk.get(sourcePath).assetsDir + '/' + name).data;
              const filename = index && attachments.slice(0, index).some(file => file.name === name)
                ? name.replace(/\.(\w+)$/, `-${index + 1}.$1`) : name;
              const relative = assetsDir + '/' + filename;
              images.set(path + '|' + relative, { mime: 'image/png', data });
              return '<' + relative + '>';
            });
            const content = parts.map((part, index) => index ? urls[links[index - 1]] + part : part).join('');
            const result = { name, path, assetsDir, revision: 'rev-' + ++next, urls };
            disk.set(path, { ...result, encoding, bom, content });
            saved.push(args.request);
            return result;
          }
          default: throw new Error('Unexpected IPC: ' + command);
        }
      },
    };
  }, { source, png });

  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  const button = name => page.getByRole('button', { name, exact: true });
  const tab = name => page.getByRole('tab', { name, exact: true });
  const editor = kind => page.getByRole('textbox', { name: kind + ' 编辑器', exact: true });
  const selectSave = path => page.evaluate(path => { window.fixture.nextSave = path; }, path);
  const newTab = async kind => {
    await button('新建或打开文档').click();
    await button('新建 ' + kind).click();
  };
  const activeSlot = () => page.locator('.workspace-slot:not([hidden])');
  const openFloatingDock = async (label = '更多文本操作') => {
    const dock = activeSlot().locator('.floating-action-dock');
    const trigger = dock.getByRole('button', { name: label, exact: true });
    await expect(trigger).toBeVisible();
    await trigger.click();
    const menu = dock.getByRole('group', { name: label, exact: true });
    await expect(menu).toBeVisible();
    return menu;
  };
  const clickSaveAs = async () => {
    await button('更多保存选项').click();
    await page.locator('.quick-split-popup:popover-open').getByRole('button', { name: /另存为/ }).click();
  };

  await page.locator('input[type=file]').setInputFiles(resolve('docs/assets/research-notes.pdf'));
  await expect(tab('research-notes.pdf')).toHaveAttribute('aria-selected', 'true');
  await newTab('TXT');
  await expect(page.locator('.text-toolbar')).toHaveCount(0);
  await expect(button('快速撤销')).toBeDisabled();
  await expect(button('快速重做')).toBeDisabled();
  const txt = editor('TXT');
  await txt.fill('# 原样 $20 `代码`\n找我');
  await expect(button('快速撤销')).toBeEnabled();
  await expect(page.locator('.workspace-slot:not([hidden]) .text-status')).toContainText('UTF-8');
  await txt.press('Control+f');
  await page.getByRole('textbox', { name: '查找', exact: true }).fill('找我');
  await page.getByRole('textbox', { name: '替换', exact: true }).fill('已替换');
  await button('全部替换').click();
  await button('关闭查找').click();
  await expect(txt).toContainText('已替换');
  await button('快速撤销').click();
  await expect(txt).toContainText('找我');
  await expect(button('快速重做')).toBeEnabled();
  await button('快速重做').click();
  await expect(txt).toContainText('已替换');
  await selectSave('C:/samples/原样.txt');
  await txt.press('Control+s');
  await expect(tab('原样.txt')).toBeVisible();
  assert.equal(await page.evaluate(() => window.fixture.disk.get('C:/samples/原样.txt').content), '# 原样 $20 `代码`\n已替换');
  await txt.press('End');
  await page.keyboard.insertText(' 草稿');
  await page.evaluate(() => { window.fixture.disk.get('C:/samples/原样.txt').revision = 'external'; });
  await txt.press('Control+s');
  await expect(page.getByRole('alert')).toContainText('保存冲突');
  await button('关闭 原样.txt').click();
  await expect(page.getByRole('dialog', { name: '有尚未保存的修改' })).toBeVisible();
  await button('取消').click();
  await expect(txt).toContainText('草稿');
  await selectSave('C:/copies/草稿.txt');
  await clickSaveAs();
  await expect(tab('草稿.txt')).toBeVisible();

  await page.evaluate(() => window.fixture.emit('pdfs-dropped', ['C:/samples/旧文本.txt']));
  await expect(page.getByRole('dialog', { name: '选择文件编码' })).toBeVisible();
  await button('打开').last().click();
  await expect(editor('TXT')).toContainText('旧文本');
  await expect(page.locator('.workspace-slot:not([hidden]) .text-status')).toContainText('GB18030 · CRLF');

  await button('打开').click();
  await expect(tab('例子.markdown')).toHaveAttribute('aria-selected', 'true');
  const preview = page.getByRole('article', { name: 'Markdown 预览' });
  await expect(preview.locator('.katex')).toHaveCount(3);
  await expect(preview).toContainText('价格 $10 和 $20。');
  await expect(preview).toContainText(String.raw`\(\unknown{a}\)`);
  await expect(preview).toContainText('未闭合 $x^2');
  await expect(preview.locator('table')).toBeVisible();
  await expect(preview.locator('code.language-js .hljs-keyword')).toHaveText('const');
  await expect(preview.locator('code.language-unknown')).toContainText('raw $x$');
  assert.equal(await preview.locator('pre').first().evaluate(node => node.scrollWidth > node.clientWidth), true);
  await preview.getByRole('button', { name: '复制代码' }).first().click();
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^  const amount = "\$20"; /);
  await expect(preview).toContainText('不存在 的图片.png');
  assert.equal(remoteLoads, 0);
  await button('加载网络图片 · 远程').click();
  const remoteImg = preview.getByRole('img', { name: '远程' });
  await expect(remoteImg).toBeVisible();
  assert.equal(remoteLoads, 1);
  // Stage 3 回归：Markdown 预览模式下双击图片弹出紧贴放大弹窗（无多余留白）
  await remoteImg.dblclick();
  const lightbox = page.getByRole('dialog', { name: '放大查看图片：远程' });
  await expect(lightbox).toBeVisible();
  const frameBox = await lightbox.locator('.image-lightbox-frame').boundingBox();
  const imgBox = await lightbox.locator('.image-lightbox-img').boundingBox();
  assert.ok(frameBox && imgBox, '放大弹窗与图片应具有有效尺寸');
  assert.ok(Math.abs(frameBox.width - imgBox.width) <= 2 && Math.abs(frameBox.height - imgBox.height) <= 2,
    `放大弹窗应紧贴图片无多余留白：frame=${JSON.stringify(frameBox)}, img=${JSON.stringify(imgBox)}`);
  await page.keyboard.press('Escape');
  await expect(lightbox).toHaveCount(0);
  // 验证悬停触发浮动按钮展开菜单并切换 Markdown 视图
  await activeSlot().locator('.floating-dock-trigger').hover();
  await expect(activeSlot().getByRole('group', { name: '更多文本操作', exact: true })).toBeVisible();
  await activeSlot().getByRole('button', { name: '编辑', exact: true }).click();
  const md = editor('Markdown');
  assert.equal(await md.locator('.cm-line').evaluateAll(lines => lines.map(line => line.textContent).join('\n')), source);
  await md.press('Control+Home');
  await page.keyboard.insertText('草稿 ');
  await (await openFloatingDock()).getByRole('button', { name: '左右分栏', exact: true }).click();
  await md.press('Control+z');
  assert.equal(await md.locator('.cm-line').evaluateAll(lines => lines.map(line => line.textContent).join('\n')), source);

  await newTab('Markdown');
  await (await openFloatingDock()).getByRole('button', { name: '左右分栏', exact: true }).click();
  for (let index = 0; index < 2; index++) {
    await md.evaluate((element, png) => {
      const data = new DataTransfer();
      data.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], '实验 结果.png', { type: 'image/png' }));
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, png);
    await expect(preview.getByRole('img', { name: '实验 结果' })).toHaveCount(index + 1);
  }
  await selectSave('C:/samples/论文 笔记.md');
  await md.press('Control+s');
  await expect(tab('论文 笔记.md')).toBeVisible();
  await expect(md).toContainText('论文 笔记.assets/实验 结果-2.png');
  await page.evaluate(() => window.fixture.emit('images-dropped', { paths: ['C:/samples/拖入 图片.png'], x: 0, y: 0 }));
  await expect(md).toContainText('论文 笔记.assets/拖入 图片.png');
  await selectSave('C:/copies/另存 笔记.markdown');
  await clickSaveAs();
  await expect(tab('另存 笔记.markdown')).toBeVisible();
  await expect(md).toContainText('另存 笔记.assets/实验 结果.png');
  await expect(preview.getByRole('img')).toHaveCount(3);
  assert.equal(await page.evaluate(() => window.fixture.saved.at(-1).attachments.length), 3);
  await tab('research-notes.pdf').click();
  await expect(page.getByRole('button', { name: '导出 PDF 副本', exact: true })).toBeVisible();

  const draftPath = 'C:/samples/恢复测试.txt';
  const pendingDrafts = () => page.evaluate(() => Object.values(JSON.parse(sessionStorage.getItem('fixture-drafts') ?? '{}')));
  const openDrafts = async () => {
    await button('查看恢复草稿').click();
    return page.getByRole('dialog', { name: '恢复文本草稿' });
  };
  await page.evaluate(path => { window.fixture.nextOpen = [path]; }, draftPath);
  await button('打开').click();
  await txt.press('Control+Home');
  await page.keyboard.insertText('未保存的 TXT\n');
  await expect.poll(async () => (await pendingDrafts()).find(draft => draft.meta.path === draftPath)?.source).toContain('未保存的 TXT');
  await page.reload();
  let recovery = await openDrafts();
  await expect(recovery.getByLabel('草稿正文预览')).toHaveValue('未保存的 TXT\n磁盘原稿\n第二行');
  await recovery.getByRole('button', { name: '恢复草稿', exact: true }).click();
  await expect(txt).toContainText('未保存的 TXT');
  assert.equal(await page.evaluate(path => window.fixture.disk.get(path).content, draftPath), '磁盘原稿\r\n第二行');
  await txt.press('Control+s');
  await expect.poll(async () => (await pendingDrafts()).length).toBe(0);
  assert.equal(await page.evaluate(() => window.fixture.saved.at(-1).bom), true);

  await txt.press('Control+Home');
  await page.keyboard.insertText('外部冲突草稿\n');
  await expect.poll(async () => (await pendingDrafts())[0]?.source).toContain('外部冲突草稿');
  await newTab('Markdown');
  await (await openFloatingDock()).getByRole('button', { name: '左右分栏', exact: true }).click();
  await md.evaluate((element, png) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], '恢复图片.png', { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, png);
  await expect.poll(async () => (await pendingDrafts()).find(draft => !draft.meta.path)?.meta.assets.length).toBe(1);
  await page.evaluate(() => {
    sessionStorage.setItem('fixture-disk-revision', 'external');
    sessionStorage.setItem('fixture-disk-content', '外部编辑');
  });
  await page.reload();
  recovery = await openDrafts();
  const originalDraft = (await pendingDrafts()).find(draft => draft.meta.path === draftPath);
  await recovery.getByLabel('选择草稿').selectOption(originalDraft.meta.id);
  await expect(recovery.getByLabel('草稿正文预览')).toHaveValue(/外部冲突草稿/);
  await recovery.getByRole('button', { name: '恢复草稿', exact: true }).click();
  await expect(tab('恢复测试（恢复）.txt')).toBeVisible();
  await selectSave(draftPath);
  await txt.press('Control+s');
  await expect(page.locator('.error').filter({ hasText: '选择其他路径' })).toBeVisible();
  assert.equal(await page.evaluate(path => window.fixture.disk.get(path).content, draftPath), '外部编辑');
  await selectSave('C:/copies/恢复测试.txt');
  await txt.press('Control+s');
  await expect.poll(async () => (await pendingDrafts()).length).toBe(1);
  await expect(tab('恢复测试.txt')).toBeVisible();

  recovery = await openDrafts();
  await expect(recovery.getByText('包含 1 张未保存的图片。')).toBeVisible();
  await recovery.getByRole('button', { name: '恢复草稿', exact: true }).click();
  await expect(preview.getByRole('img', { name: '恢复图片' })).toBeVisible();
  await selectSave('C:/copies/恢复笔记.md');
  await md.press('Control+s');
  await expect(md).toContainText('恢复笔记.assets/恢复图片.png');
  await expect.poll(async () => (await pendingDrafts()).length).toBe(0);

  // Batch 5 回归：顶栏合并打开菜单、文件夹面板行内新建与纯文本只读预览
  await page.setViewportSize({ width: 1360, height: 860 });
  await button('更多打开选项').click();
  const openPopup = page.locator('.quick-split-popup:popover-open');
  await expect(openPopup.getByRole('button', { name: /打开文档/ })).toBeVisible();
  await expect(openPopup.getByRole('button', { name: '打开文件夹…', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.locator('#activity-folder').click();
  const folderPanel = page.getByRole('complementary', { name: '文件夹面板' });
  await expect(folderPanel).toBeVisible();
  await folderPanel.getByRole('button', { name: '打开文件夹…', exact: true }).click();
  await expect(folderPanel.locator('[data-tree-id="existing.txt"]')).toBeVisible();

  // 1) 无扩展名行内新建 -> 实时预览 .txt 并直接以编辑模式打开
  await folderPanel.getByRole('button', { name: '新建文件', exact: true }).click();
  await expect(folderPanel.locator('.folder-create-location')).toContainText('位置：根目录');
  const createFileInput = folderPanel.getByRole('textbox', { name: '新建文件名称', exact: true });
  await createFileInput.fill('随手记');
  await expect(folderPanel.locator('.folder-create-preview')).toContainText('将创建为：随手记.txt');
  await createFileInput.press('Enter');
  await expect(folderPanel.locator('[data-tree-id="随手记.txt"]')).toBeVisible();
  await expect(tab('随手记.txt')).toHaveAttribute('aria-selected', 'true');
  await expect(editor('TXT')).toBeVisible();

  // 2) 新建单级文件夹，随后在其下新建 .md 并直接进入 Markdown 编辑模式
  await folderPanel.locator('[data-tree-id=""]').click();
  await folderPanel.locator('[data-tree-id=""]').click(); // 重新展开根目录并选中根
  await folderPanel.getByRole('button', { name: '新建文件夹', exact: true }).click();
  const createDirInput = folderPanel.getByRole('textbox', { name: '新建文件夹名称', exact: true });
  await createDirInput.fill('新目录');
  await createDirInput.press('Enter');
  await expect(folderPanel.locator('[data-tree-id="新目录"]')).toHaveAttribute('aria-selected', 'true');

  await folderPanel.getByRole('button', { name: '新建文件', exact: true }).click();
  await expect(folderPanel.locator('.folder-create-location')).toContainText('位置：新目录/');
  await folderPanel.getByRole('textbox', { name: '新建文件名称', exact: true }).fill('outline.md');
  await folderPanel.getByRole('textbox', { name: '新建文件名称', exact: true }).press('Enter');
  await expect(folderPanel.locator('[data-tree-id="新目录/outline.md"]')).toBeVisible();
  await expect(tab('outline.md')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.workspace-slot:not([hidden]) .text-pane')).toHaveAttribute('data-mode', 'edit');
  await expect(editor('Markdown')).toBeVisible();

  // 3) 重名不覆盖且原位保留输入，Esc 取消行内输入不收起面板
  await folderPanel.locator('[data-tree-id="existing.txt"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '在所在目录新建文件', exact: true }).click();
  const dupInput = folderPanel.getByRole('textbox', { name: '新建文件名称', exact: true });
  await dupInput.fill('existing');
  await dupInput.press('Enter');
  await expect(folderPanel.locator('.folder-create-error')).toContainText('已存在');
  await expect(dupInput).toHaveValue('existing');
  assert.equal(await page.evaluate(() => window.fixture.disk.get('C:/samples/existing.txt').content), '原有内容不可覆盖');
  await dupInput.press('Escape');
  await expect(folderPanel.locator('.folder-create-card')).toHaveCount(0);
  await expect(folderPanel).toBeVisible();

  // 4) 纯文本候选确认提示与只读预览保护（HTML 按源码展示、不可编辑、不触发保存与草稿）
  const savesBeforePreview = await page.evaluate(() => window.fixture.saved.length);
  await folderPanel.locator('[data-tree-id="page.html"]').click();
  await expect(folderPanel.locator('.folder-preview-prompt')).toContainText('此格式无法直接预览');
  await folderPanel.getByRole('button', { name: '以纯文本打开', exact: true }).click();
  await expect(tab('page.html')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.text-toolbar')).toHaveCount(0);
  await expect(button('保存')).toBeDisabled();
  await expect(button('更多保存选项')).toBeDisabled();
  await expect(button('快速撤销')).toBeDisabled();
  await expect(button('快速重做')).toBeDisabled();
  const readonlyDock = await openFloatingDock('纯文本只读操作');
  await expect(readonlyDock).toContainText('纯文本 · 只读');
  await expect(readonlyDock.getByRole('button', { name: '保存' })).toHaveCount(0);
  await expect(readonlyDock.getByRole('button', { name: '另存为' })).toHaveCount(0);
  const readonlyEditor = page.getByRole('textbox', { name: '纯文本只读预览', exact: true });
  await expect(readonlyEditor).toContainText('<div class="raw"><script>alert(1)</script></div>');
  await readonlyEditor.click();
  await page.keyboard.type('试图写入');
  await readonlyEditor.press('Control+s');
  await expect(readonlyEditor).not.toContainText('试图写入');
  assert.equal(await page.evaluate(() => window.fixture.saved.length), savesBeforePreview);
  await expect(page.locator('.workspace-slot:not([hidden]) .text-status')).toContainText('纯文本 · 只读');
  await (await openFloatingDock('纯文本只读操作')).getByRole('button', { name: /查找/ }).click();
  await expect(page.getByRole('textbox', { name: '查找', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '全部替换', exact: true })).toHaveCount(0);
  await button('关闭查找').click();

  // 5) 非 UTF-8 纯文本编码选择、取消保留状态、更换编码重试与刷新内容
  await folderPanel.locator('[data-tree-id="legacy.log"]').click();
  await folderPanel.getByRole('button', { name: '以纯文本打开', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '选择文件编码' })).toBeVisible();
  await page.getByRole('dialog', { name: '选择文件编码' }).getByRole('button', { name: '取消', exact: true }).click();
  await expect(tab('legacy.log')).toHaveCount(0);
  await expect(folderPanel.locator('.folder-preview-prompt')).toContainText('legacy.log');

  await folderPanel.getByRole('button', { name: '以纯文本打开', exact: true }).click();
  await page.getByRole('dialog', { name: '选择文件编码' }).getByRole('button', { name: '打开', exact: true }).click();
  await expect(tab('legacy.log')).toHaveAttribute('aria-selected', 'true');
  await expect(readonlyEditor).toContainText('中文 GB18030 日志');
  await expect(page.locator('.workspace-slot:not([hidden]) .text-status')).toContainText('GB18030 · CRLF');

  await (await openFloatingDock('纯文本只读操作')).getByRole('button', { name: /更换编码/ }).click();
  const encodingDialog = page.getByRole('dialog', { name: '选择文件编码' });
  await encodingDialog.getByLabel('文件编码').selectOption('UTF-8');
  await encodingDialog.getByRole('button', { name: '打开', exact: true }).click();
  await expect(encodingDialog.getByRole('alert')).toContainText('无法用所选编码读取此文件');
  await encodingDialog.getByLabel('文件编码').selectOption('Big5');
  await encodingDialog.getByRole('button', { name: '打开', exact: true }).click();
  await expect(readonlyEditor).toContainText('Big5 重读内容');
  await expect(page.locator('.workspace-slot:not([hidden]) .text-status')).toContainText('Big5 · LF');

  // 6) 伪装二进制、超 8 MiB 与不支持格式提示
  await folderPanel.locator('[data-tree-id="fake-png.log"]').click();
  await folderPanel.getByRole('button', { name: '以纯文本打开', exact: true }).click();
  await expect(folderPanel.locator('.folder-feedback-error')).toContainText('二进制');
  await expect(tab('fake-png.log')).toHaveCount(0);

  await folderPanel.locator('[data-tree-id="huge.log"]').click();
  await folderPanel.getByRole('button', { name: '以纯文本打开', exact: true }).click();
  await expect(folderPanel.locator('.folder-feedback-error')).toContainText('8 MiB');
  await expect(tab('huge.log')).toHaveCount(0);

  await folderPanel.locator('[data-tree-id="photo.png"]').click();
  await expect(folderPanel.locator('.folder-feedback-info')).toContainText('暂不支持打开此文件类型');

  // 7) 关闭文件夹保留已读取的纯文本快照，工作区持久化与草稿均不包含只读预览
  await folderPanel.getByRole('button', { name: '更多文件夹操作', exact: true }).click();
  await page.getByRole('button', { name: '关闭文件夹', exact: true }).click();
  await expect(folderPanel).toHaveCount(0);
  await expect(tab('legacy.log')).toBeVisible();
  await expect(readonlyEditor).toContainText('Big5 重读内容');

  // 8) 行数条背景与编辑区一致、选中行高亮贯穿行数区、保留细竖线，且支持在设置中隐藏/显示行数条
  const gutterMetrics = await page.locator('.workspace-slot:not([hidden]) .cm-editor').evaluate(el => {
    const gutter = el.querySelector('.cm-gutters');
    const activeLine = el.querySelector('.cm-activeLine');
    const activeGutter = el.querySelector('.cm-activeLineGutter');
    return {
      editorBg: getComputedStyle(el).backgroundColor,
      gutterBg: gutter ? getComputedStyle(gutter).backgroundColor : null,
      gutterBorderRight: gutter ? getComputedStyle(gutter).borderRightWidth : null,
      activeLineBg: activeLine ? getComputedStyle(activeLine).backgroundColor : null,
      activeGutterBg: activeGutter ? getComputedStyle(activeGutter).backgroundColor : null,
    };
  });
  assert.equal(gutterMetrics.gutterBg, gutterMetrics.editorBg);
  assert.equal(gutterMetrics.gutterBorderRight, '1px');
  assert.equal(gutterMetrics.activeGutterBg, gutterMetrics.activeLineBg);

  await page.keyboard.press('Control+,');
  const hideLineNumbers = page.getByRole('checkbox', { name: '隐藏编辑器行数条' });
  await expect(hideLineNumbers).not.toBeChecked();
  await hideLineNumbers.check();
  await button('关闭设置').click();
  await expect(page.locator('.workspace-slot:not([hidden]) .cm-gutters')).toHaveCount(0);
  await page.keyboard.press('Control+,');
  await hideLineNumbers.uncheck();
  await button('关闭设置').click();
  await expect(page.locator('.workspace-slot:not([hidden]) .cm-gutters')).toBeVisible();
  await page.waitForTimeout(700);
  const persistedNames = await page.evaluate(() => {
    const last = window.fixture.workspaceWrites.at(-1);
    return (last?.resources ?? []).map(item => item.name);
  });
  assert.ok(!persistedNames.includes('page.html'), 'readonly preview page.html must not persist in workspace');
  assert.ok(!persistedNames.includes('legacy.log'), 'readonly preview legacy.log must not persist in workspace');
  assert.equal((await pendingDrafts()).length, 0);

  // Stage 3 回归：独立图片只读查看器（PNG + 含脚本 SVG 安全隔离 + 浮动菜单 + 顶栏只读禁用）
  await page.locator('input[type=file]').first().setInputFiles([
    { name: 'sample.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') },
    {
      name: 'safe.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><script>window.__svgXss=1</script><rect width="80" height="40" fill="#7c3aed"/></svg>'),
    },
  ]);
  await expect(tab('safe.svg')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.document-tab[data-kind="image"]')).toHaveCount(2);
  await expect(activeSlot().locator('.image-stage-img')).toBeVisible();
  assert.equal(await page.evaluate(() => Boolean(window.__svgXss)), false, 'SVG 中脚本绝不可执行');
  await expect(button('保存')).toBeDisabled();
  await expect(button('更多保存选项')).toBeDisabled();
  await expect(button('快速撤销')).toBeDisabled();
  await expect(button('快速重做')).toBeDisabled();
  const imgDock = await openFloatingDock('图片查看操作');
  await expect(imgDock).toContainText('SVG');
  await imgDock.getByRole('button', { name: '右旋 90°', exact: true }).click();
  await expect(activeSlot().locator('.image-stage-img')).toHaveAttribute('style', /rotate\(90deg\)/);
  await page.keyboard.press('Escape');

  assert.deepEqual(errors, []);
  console.log('Text workspace browser checks passed (including Batch 5 inline create & readonly plain-text preview).');
} finally {
  await browser?.close();
  server.kill();
}
