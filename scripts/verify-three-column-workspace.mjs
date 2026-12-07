import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';
import { createServer } from 'vite';

const pdfPath = 'C:/fixtures/paper.pdf';
const markdownPath = 'C:/fixtures/notes.md';
const textPath = 'C:/fixtures/notes.txt';
const { version: appVersion } = JSON.parse(await readFile('package.json', 'utf8'));
const [major, minor, patch] = appVersion.split('-')[0].split('.').map(Number);
const nextVersion = `${major}.${minor}.${patch + 1}`;
const pdf = (await readFile('docs/assets/research-notes.pdf')).toString('base64');
const otherPdf = (await readFile('docs/assets/reading-workflow.pdf')).toString('base64');
const movedPdfPath = 'C:/fixtures/relocated.pdf';
const otherPdfPath = 'C:/fixtures/different.pdf';
const folderOtherPdfPath = 'C:/other-dir/second.pdf';
const folderOtherMdPath = 'C:/other-dir/second-notes.md';
const folderSubMdPath = 'C:/fixtures/sub/nested.md';
const shiftedPath = 'C:/fixtures/shifted.txt';
const ambiguousPath = 'C:/fixtures/ambiguous.txt';
const server = await createServer({ cacheDir: 'node_modules/.vite/three-column', server: { port: 0 } });
await server.listen();
const browser = await chromium.launch(process.env.PDFREADER_CHROMIUM
  ? { executablePath: process.env.PDFREADER_CHROMIUM } : { channel: 'msedge' });

try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 875 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(({ pdf, pdfPath, otherPdf, otherPdfPath, markdownPath, textPath, shiftedPath, ambiguousPath, folderOtherPdfPath, folderOtherMdPath, folderSubMdPath, appVersion, nextVersion }) => {
    if (window !== window.top) return;
    const callbacks = new Map();
    let lastCallback = 1;
    const files = {
      [markdownPath]: { name: 'notes.md', path: markdownPath, revision: '1', encoding: 'UTF-8', bom: false, content: '# Notes', assetsDir: 'notes.assets' },
      [textPath]: { name: 'notes.txt', path: textPath, revision: '1', encoding: 'UTF-8', bom: true, content: 'original\r\nsecond', assetsDir: 'notes.assets' },
      [shiftedPath]: { name: 'shifted.txt', path: shiftedPath, revision: '2'.repeat(64), encoding: 'UTF-8', bom: false, content: 'added\r\nlines\r\nneedle from last week\r\nend', assetsDir: 'shifted.assets' },
      [ambiguousPath]: { name: 'ambiguous.txt', path: ambiguousPath, revision: '3'.repeat(64), encoding: 'UTF-8', bom: false, content: 'needle from last week\r\nneedle from last week', assetsDir: 'ambiguous.assets' },
      [folderOtherMdPath]: { name: 'second-notes.md', path: folderOtherMdPath, revision: '4', encoding: 'UTF-8', bom: false, content: '# Second Dir Notes', assetsDir: 'second-notes.assets' },
      [folderSubMdPath]: { name: 'nested.md', path: folderSubMdPath, revision: '5', encoding: 'UTF-8', bom: false, content: '# Nested Note', assetsDir: 'nested.assets' },
    };
    let folderSessionSeq = 0;
    let lastFolderRequestId = 0;
    let activeFolderSession = null;
    const folderTrees = {
      'C:/': { name: 'C:', dirs: { '': [] } },
      'C:/fixtures': {
        name: 'fixtures',
        dirs: {
          '': [
            { name: 'sub', relativePath: 'sub', kind: 'directory', capability: 'none', documentKind: null, size: null },
            { name: 'archive.zip', relativePath: 'archive.zip', kind: 'file', capability: 'unsupported', documentKind: null, size: 120 },
            { name: 'linked-dir', relativePath: 'linked-dir', kind: 'link', capability: 'none', documentKind: null, size: null },
            { name: 'notes.md', relativePath: 'notes.md', kind: 'file', capability: 'document', documentKind: 'markdown', size: 12 },
            { name: 'notes.txt', relativePath: 'notes.txt', kind: 'file', capability: 'document', documentKind: 'txt', size: 16 },
            { name: 'paper.pdf', relativePath: 'paper.pdf', kind: 'file', capability: 'document', documentKind: 'pdf', size: 500 },
            { name: 'README', relativePath: 'README', kind: 'file', capability: 'textPreview', documentKind: null, size: 20 },
          ],
          sub: [
            { name: 'empty', relativePath: 'sub/empty', kind: 'directory', capability: 'none', documentKind: null, size: null },
            { name: 'nested.md', relativePath: 'sub/nested.md', kind: 'file', capability: 'document', documentKind: 'markdown', size: 14 },
          ],
        },
      },
      'C:/other-dir': {
        name: 'other-dir',
        dirs: {
          '': [
            { name: 'second-notes.md', relativePath: 'second-notes.md', kind: 'file', capability: 'document', documentKind: 'markdown', size: 18 },
            { name: 'second.pdf', relativePath: 'second.pdf', kind: 'file', capability: 'document', documentKind: 'pdf', size: 420 },
          ],
        },
      },
    };
    folderTrees['C:/fixtures/sub'] = { name: 'sub', dirs: {
      '': folderTrees['C:/fixtures'].dirs.sub.map(entry => ({ ...entry, relativePath: entry.name })),
    } };
    const reserveFolderRequest = requestId => {
      if (requestId < lastFolderRequestId) throw { code: 'stale_request', message: '目录切换请求已过时。' };
      lastFolderRequestId = requestId;
    };
    const switchFolder = (root, requestId, reuse = false) => {
      reserveFolderRequest(requestId);
      const tree = folderTrees[root];
      if (!tree) throw { code: 'not_found', message: '所选文件夹不存在。' };
      if (reuse && activeFolderSession?.canonicalPath === root) return { ...activeFolderSession, reusedRoot: true };
      activeFolderSession = { sessionId: `folder-${++folderSessionSeq}`, name: tree.name, path: root, canonicalPath: root,
        hasParent: root !== 'C:/', reusedRoot: false };
      return { ...activeFolderSession };
    };
    window.qa = { open: [pdfPath], requests: [], cancels: [], writes: [], translations: [],
      folderPick: null, folderParentCalls: [], folderListCalls: [], folderCloseCalls: [], holdDocumentFolder: null };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.qa.clipboard = text; } } });
    window.qa.translationTests = [];
    window.qa.translationLinks = [];
    window.qa.fullTranslations = [];
    const translationKeys = new Set(['bailian-stream']);
    const translationConfig = () => JSON.parse(localStorage.getItem('test-translation-config') ?? 'null') ?? {
      version: 1, activeId: 'demo', profiles: [
        { id: 'demo', provider: 'custom', model: 'mock', name: 'Mock', auth: 'none', baseUrl: 'http://127.0.0.1' },
        { id: 'legacy-qwen', provider: 'custom', model: 'qwen-mt', name: '旧 Qwen-MT', auth: 'api-key', baseUrl: 'https://example.com/v1' },
        { id: 'bailian-stream', provider: 'custom', model: 'qwen3.5-27b', name: '百炼流式模型', auth: 'bearer', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
      ],
      streaming: true, targetLanguage: '中文', prompt: 'test', glossary: '', timeoutSeconds: 20, maxTokens: 512, answerStyle: 'concise',
    };
    window.qa.chatgpt = { activeId: null, accounts: [], signingIn: false };
    window.qa.chatApiProfiles = [];
    window.qa.updateInstalls = 0;
    const update = { currentVersion: appVersion, available: null, downloaded: false, busy: false, downloading: false };
    const apiKeys = new Set();
    const routeError = '此 API 配置的地址或鉴权方式已变更。请确认后重新发送。';
    const chatState = () => {
      const saved = localStorage.getItem('test-chat-v2');
      if (saved) return JSON.parse(saved);
      const legacy = JSON.parse(localStorage.getItem('test-chat') ?? 'null')?.data;
      const migrated = { preferences: legacy?.preferences ?? null, conversations: legacy?.conversations ?? [] };
      localStorage.setItem('test-chat-v2', JSON.stringify(migrated));
      return migrated;
    };
    const apiProfile = (id, route) => {
      const profile = window.qa.chatApiProfiles.find(item => item.id === id && item.route === route);
      if (!profile) throw Error(routeError);
      return profile;
    };
    window.isTauri = true;
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' } },
      transformCallback(fn) { const id = lastCallback++; callbacks.set(id, fn); return id; },
      unregisterCallback(id) { callbacks.delete(id); },
      async invoke(command, args) {
        switch (command) {
          case 'plugin:event|listen': return args.handler;
          case 'plugin:window|is_maximized': return false;
          case 'update_status': return structuredClone(update);
          case 'update_check': {
            update.available = args.includePrerelease ? { version: nextVersion, prerelease: true, size: 12_000_000 } : null;
            return structuredClone(update);
          }
          case 'update_download': {
            const send = callbacks.get(args.onProgress.id);
            send({ index: 0, message: { downloaded: 6_000_000, total: 12_000_000 } });
            send({ index: 1, end: true });
            update.downloaded = true;
            return structuredClone(update);
          }
          case 'update_install': window.qa.updateInstalls++; return;
          case 'startup_pdfs': return { paths: [], errors: [] };
          case 'text_draft_list': return { drafts: [], unreadable: 0 };
          case 'pdf_draft_list': return { drafts: [], unreadable: 0 };
          case 'text_draft_write':
          case 'text_draft_remove': return;
          case 'choose_documents': return window.qa.open;
          case 'choose_pdf': return window.qa.open[0] ?? null;
          case 'reopen_pdf':
          case 'reopen_chat_source':
            if (args.path === pdfPath && localStorage.getItem('test-pdf-moved')) throw Error('原文已移动或无法读取，请重新选择文件。');
            window.qa.reopened = [...(window.qa.reopened ?? []), args.path];
            return args.path;
          case 'reopen_workspace_document': return args.path;
          case 'resolve_pdf_meta': return { name: args.path.split('/').at(-1), path: args.path };
          case 'read_pdf_bytes': return Uint8Array.from(atob(args.path === otherPdfPath ? otherPdf : pdf), char => char.charCodeAt(0)).buffer;
          case 'native_page_layout': return null;
          case 'read_text': return files[args.path];
          case 'local_read': return JSON.parse(localStorage.getItem('test-' + args.kind)) ?? { version: 1, revision: 0, data: null };
          case 'local_write': {
            const record = { version: 1, revision: args.revision + 1, data: args.data };
            localStorage.setItem('test-' + args.kind, JSON.stringify(record));
            return record;
          }
          case 'chat_history_preferences': return chatState().preferences;
          case 'chat_history_save_preferences': {
            localStorage.setItem('test-chat-v2', JSON.stringify({ ...chatState(), preferences: args.preferences })); return;
          }
          case 'chat_history_read': return chatState().conversations.find(item => item.id === args.id) ?? null;
          case 'chat_history_list': return { entries: chatState().conversations.map(item => ({ id: item.id, updated: item.updated,
            title: item.turns[0]?.prompt.trim().replace(/\s+/g, ' ').slice(0, 55) || 'AI 对话' })), unreadable: 0 };
          case 'chat_history_save': {
            if (window.qa.failHistorySave) throw Error('fixture storage unavailable');
            const chat = chatState();
            chat.conversations = [args.conversation, ...chat.conversations.filter(item => item.id !== args.conversation.id)];
            localStorage.setItem('test-chat-v2', JSON.stringify(chat)); return;
          }
          case 'chat_history_delete': {
            const chat = chatState();
            chat.conversations = args.ids ? chat.conversations.filter(item => !args.ids.includes(item.id)) : [];
            localStorage.setItem('test-chat-v2', JSON.stringify(chat)); return;
          }
          case 'chat_history_release_sources': return;
          case 'save_text': {
            const request = args.request;
            window.qa.writes.push(request);
            return { ...files[request.path], revision: '2', urls: [] };
          }
          case 'api_load': return translationConfig();
          case 'api_save':
            if (window.qa.failTranslationSave) throw Error('模拟安全保存失败');
            if (args.credential) translationKeys.add(args.credential.profileId);
            localStorage.setItem('test-translation-config', JSON.stringify(args.config)); return null;
          case 'api_test_profile': {
            const response = { requestId: args.requestId, documentId: '', model: args.profile.model, elapsedMs: 20, usage: null,
              text: args.kind === 'models' ? '' : '天空是蓝色的。', models: args.kind === 'models' ? ['qwen3:4b'] : [] };
            if (args.kind === 'test' || args.kind === 'math-test') {
              const protocol = args.profile.specialized?.protocol;
              response.responseMode = args.profile.id === 'bailian-stream' || translationConfig().streaming !== false && (!protocol || protocol === 'anthropic') ? 'stream' : 'full';
            }
            if (args.profile.specialized?.protocol === 'libretranslate') {
              if (args.kind === 'languages') {
                response.text = '';
                response.languages = [{ code: 'en', name: 'English', targets: ['zh', 'zt'] },
                  { code: 'zh', name: '简体中文', targets: ['en'] }, { code: 'zt', name: '繁体中文', targets: ['en'] }];
              } else {
                response.text = '## 原樣譯文\n<x>字</x> $x$';
                response.outputFormat = 'plain';
                response.detectedLanguage = 'en';
              }
            }
            if (args.profile.specialized?.protocol === 'qwen-mt') {
              response.text = '## 天空是蓝色的。 $x$';
              response.outputFormat = 'plain';
            }
            window.qa.translationTests.push(args);
            if (window.qa.holdTranslationTest) return new Promise(resolve => {
              window.qa.finishTranslationTest = () => resolve(response);
            });
            return response;
          }
          case 'open_translation_link':
            window.qa.translationLinks.push({ ...args, clipboard: window.qa.clipboard }); return;
          case 'api_secret_status': return translationKeys.has(args.profileId) ? { mode: 'session', available: true } : { mode: 'missing', available: false };
          case 'api_request': return new Promise((resolve, reject) => {
            const { request, expectedProfile } = args;
            window.qa.fullTranslations.push({ request, expectedProfile, finish: text => resolve({
              requestId: request.requestId, documentId: request.documentId, text, model: expectedProfile.model,
              outputFormat: 'plain', responseMode: 'full', elapsedMs: 30, usage: null, models: [],
            }), fail: () => reject(Error('输出被截断，未得到完整译文。')) });
          });
          case 'api_stream_request': return new Promise(resolve => {
            const { request, onChunk } = args;
            const send = callbacks.get(onChunk.id);
            const identity = { requestId: request.requestId, documentId: request.documentId };
            window.qa.translations.push({ ...request, finish: () => {
              send({ index: 1, end: true });
              resolve({ ...identity, text: '**Translated source**', reasoning: 'Fixture reasoning', model: '', usage: { prompt_tokens: 4 }, elapsedMs: 30, models: [] });
            } });
            send({ index: 0, message: { ...identity, seq: 1, content: 'Translating source', reasoning: '' } });
          });
          case 'api_cancel': window.qa.cancels.push(args.requestId); return;
          case 'chat_secret_status': return { mode: 'missing', available: false };
          case 'chat_ollama_models': return args.port === 11435 ? ['qwen3:4b'] : [];
          case 'chat_api_profiles': return structuredClone(window.qa.chatApiProfiles);
          case 'chat_api_save_profile': {
            const before = args.expectedRoute ? apiProfile(args.profile.id, args.expectedRoute) : null;
            const { id, baseUrl, auth } = args.profile;
            const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode([id, baseUrl, auth].join('\0')));
            const route = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
            const profile = { ...args.profile, route };
            if (before) {
              window.qa.chatApiProfiles = window.qa.chatApiProfiles.map(item => item.id === id ? profile : item);
              if (before.route !== route) apiKeys.delete(before.route);
            } else window.qa.chatApiProfiles.push(profile);
            return { profile, warning: null };
          }
          case 'chat_api_secret_status': {
            const { route } = apiProfile(args.id, args.route);
            return { mode: apiKeys.has(route) ? 'session' : 'missing', available: apiKeys.has(route) };
          }
          case 'chat_api_secret_save': {
            const { route } = apiProfile(args.id, args.route);
            if (args.key !== 'dummy-chat-api-key') throw Error('Expected the fixture key');
            apiKeys.add(route);
            return { mode: 'session', available: true };
          }
          case 'chat_api_models': {
            const profile = apiProfile(args.id, args.route);
            if (profile.auth !== 'none' && !apiKeys.has(profile.route)) throw Error('Missing fixture key');
            return ['fixture-chat', 'fixture-reasoning'];
          }
          case 'chatgpt_status': return structuredClone(window.qa.chatgpt);
          case 'chatgpt_sign_in': {
            const id = args.accountId ?? 'oaiapp_browser_test';
            window.qa.chatgpt = { activeId: id, signingIn: false, accounts: [{
              id, email: 'reader@example.test', connected: true, planEnabled: true,
            }] };
            return { status: structuredClone(window.qa.chatgpt), firstPlanUse: !args.accountId };
          }
          case 'chatgpt_models': {
            if (args.accountId !== window.qa.chatgpt.activeId || !window.qa.chatgpt.accounts[0]?.planEnabled) throw Error('Not authorized');
            return { accountId: args.accountId, models: [{ slug: 'gpt-test', name: 'GPT 测试' }, { slug: 'gpt-test-fast', name: 'GPT 快速测试' }] };
          }
          case 'chatgpt_open_usage': window.qa.openedUsage = true; return;
          case 'chatgpt_sign_out': {
            window.qa.chatgpt.accounts[0].connected = false;
            window.qa.chatgpt.accounts[0].planEnabled = false;
            return { status: structuredClone(window.qa.chatgpt), revoked: true };
          }
          case 'chat_request': {
            const { request, onChunk } = args;
            if (request.provider === 'compatible') {
              const profile = apiProfile(request.apiProfileId, request.apiProfileRoute);
              if (profile.auth !== 'none' && !apiKeys.has(profile.route)) throw Error('Missing fixture key');
              if (!profile.streaming) {
                window.qa.requests.push(request);
                return { model: request.model, text: 'Non-streaming answer', usage: { input_tokens: 4, output_tokens: 2 } };
              }
            }
            return new Promise(resolve => {
              const send = callbacks.get(onChunk.id);
              window.qa.requests.push({ ...request, finish: () => {
                send({ index: 2, message: { requestId: request.requestId, sessionId: request.sessionId, sequence: 3, text: 'late' } });
                send({ index: 3, end: true });
                resolve({ model: request.model, text: 'Answer ' + (request.messages.at(-1).text.match(/\[\[M[a-f0-9]+\]\]/)?.[0] ?? ''), usage: { input_tokens: 10, output_tokens: 2 } });
              } });
              send({ index: 0, message: { requestId: request.requestId, sessionId: 'different-session', sequence: 1, text: 'wrong session' } });
              send({ index: 1, message: { requestId: request.requestId, sessionId: request.sessionId, sequence: 2, text: 'Partial answer' } });
            });
          }
          case 'choose_workspace_folder': {
            const root = window.qa.folderPick;
            return root ? switchFolder(root, args.requestId) : null;
          }
          case 'open_document_parent_folder': {
            window.qa.folderParentCalls.push(args);
            reserveFolderRequest(args.requestId);
            if (window.qa.holdDocumentFolder === args.path) {
              await new Promise(resolve => { window.qa.releaseDocumentFolder = resolve; });
            }
            const slash = args.path.lastIndexOf('/');
            const root = args.path.slice(0, slash);
            const name = args.path.slice(slash + 1);
            return { session: switchFolder(root, args.requestId, true), targetRelativePath: name, targetPath: args.path };
          }
          case 'open_workspace_parent_folder': {
            if (!activeFolderSession || activeFolderSession.sessionId !== args.sessionId) {
              throw { code: 'stale_session', message: '当前文件夹会话已过期，请重新打开文件夹。' };
            }
            const root = activeFolderSession.canonicalPath;
            return switchFolder(root.slice(0, Math.max(3, root.lastIndexOf('/'))), args.requestId);
          }
          case 'list_workspace_folder': {
            window.qa.folderListCalls.push(args);
            if (!activeFolderSession || activeFolderSession.sessionId !== args.sessionId) {
              throw { code: 'stale_session', message: '当前文件夹会话已过期，请重新打开文件夹。' };
            }
            const rel = args.relativePath ?? '';
            const entries = folderTrees[activeFolderSession.canonicalPath]?.dirs[rel] ?? [];
            const paginated = rel === 'sub' || (rel === '' && activeFolderSession.canonicalPath === 'C:/fixtures/sub');
            const hasMore = paginated && !args.cursor;
            const page = paginated ? (hasMore ? entries.slice(0, 1) : entries.slice(1)) : entries;
            return { sessionId: args.sessionId, relativePath: rel, entries: structuredClone(page), total: entries.length,
              nextCursor: hasMore ? 'sub-page-2' : null, hasMore };
          }
          case 'open_workspace_file': {
            if (!activeFolderSession || activeFolderSession.sessionId !== args.sessionId) {
              throw { code: 'stale_session', message: '当前文件夹会话已过期，请重新打开文件夹。' };
            }
            const rel = args.relativePath;
            const slash = rel.lastIndexOf('/');
            const dir = slash < 0 ? '' : rel.slice(0, slash);
            const entries = folderTrees[activeFolderSession.canonicalPath]?.dirs[dir] ?? [];
            const entry = entries.find(item => item.relativePath === rel);
            if (!entry) throw { code: 'not_found', message: '文件已移动或删除。' };
            const fullPath = entry.capability === 'document' ? `${activeFolderSession.canonicalPath}/${rel}` : null;
            return { capability: entry.capability, documentKind: entry.documentKind, name: entry.name, relativePath: rel, path: fullPath, displayPath: fullPath, size: entry.size ?? 0 };
          }
          case 'close_workspace_folder': {
            window.qa.folderCloseCalls.push(args);
            reserveFolderRequest(args.requestId);
            if (!args.sessionId || activeFolderSession?.sessionId === args.sessionId) {
              activeFolderSession = null;
              return true;
            }
            return false;
          }
          default: throw Error('Unexpected IPC ' + command);
        }
      },
    };
  }, { pdf, pdfPath, otherPdf, otherPdfPath, markdownPath, textPath, shiftedPath, ambiguousPath, folderOtherPdfPath, folderOtherMdPath, folderSubMdPath, appVersion, nextVersion });

  await page.goto(server.resolvedUrls.local[0]);
  const button = (name, locator = page) => locator.getByRole('button', { name, exact: true });
  const openIn = async (column, path) => {
    await page.evaluate(path => { window.qa.open = [path]; }, path);
    await button(column ? column + '新建或打开文档' : '新建或打开文档').click();
    await button('打开文档', page.locator('.new-document-menu:popover-open')).click();
  };
  const expectAddMenuWithin = async column => {
    const pane = page.locator(`.workspace-column[data-column="${column}"]`);
    await pane.locator('.new-document > button').click();
    const menu = pane.locator('.new-document-menu');
    await expect(menu).toBeVisible();
    const bounds = await pane.boundingBox();
    const popup = await menu.boundingBox();
    assert.ok(popup.x >= bounds.x && popup.x + popup.width <= bounds.x + bounds.width);
    await expect.poll(() => menu.evaluate(element => [...element.querySelectorAll('button')].every(button => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  };
  const showColumn = async column => {
    await button('布局').click();
    await button('显示' + column).click();
  };
  const expectPdfTools = async () => {
    const trigger = button('更多 PDF 工具');
    await trigger.press('ArrowDown');
    await expect(page.getByRole('combobox', { name: '缩放', exact: true })).toBeVisible();
    const more = button('更多页面选项');
    await more.press('Enter');
    await expect(button('首页')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    await expect(button('首页')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
  };
  const sizes = selectors => page.evaluate(selectors => selectors.map(selector => {
    const element = document.querySelector(selector);
    const { width, height } = element.getBoundingClientRect();
    const { fontSize, lineHeight, fontFamily } = getComputedStyle(element);
    return { width, height, fontSize, lineHeight, fontFamily };
  }), selectors);
  const changeTheme = async theme => {
    await page.keyboard.press('Control+,');
    await page.getByLabel('界面主题', { exact: true }).selectOption(theme);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await button('关闭设置').click();
  };
  const tab = name => page.getByRole('tab', { name, exact: true });
  const pane = column => page.locator('.workspace-column[data-column="' + column + '"]');
  const txt = page.getByRole('textbox', { name: 'TXT 编辑器' });
  const layout = button('布局');
  await expect(layout).toBeEnabled();
  await layout.press('ArrowDown');
  await expect(button('单栏阅读')).toBeFocused();
  await expect(button('收起上栏')).toBeDisabled();
  await page.keyboard.press('End');
  await expect(button('滚动条显示')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(layout).toBeFocused();
  await expect(layout).toHaveAttribute('aria-expanded', 'false');
  await openIn('', pdfPath);
  const frame = page.frameLocator('iframe[title="PDF · paper.pdf"]');
  await expect(frame.locator('.textLayer span').first()).toBeVisible({ timeout: 45000 });
  await expect(page.locator('.workspace > footer')).toHaveCount(0);
  const tabsBackground = await pane('upper').locator('.document-tab.selected').evaluate(element => getComputedStyle(element).backgroundColor);
  await expect(pane('upper').locator('.document-toolbar')).toHaveCSS('background-color', tabsBackground);
  await frame.locator('body').evaluate(() => { window.workspaceIdentity = 22; });
  await showColumn('下栏');
  await openIn('下栏', markdownPath);
  await showColumn('右栏');
  await expectAddMenuWithin('right');
  await openIn('右栏', textPath);
  await expect(txt).toBeVisible();
  for (const [key, column] of [['Control+1', 'upper'], ['Control+2', 'lower'], ['Control+3', 'right'],
    ['Control+9', 'right'], ['Control+Tab', 'upper'], ['Control+Shift+Tab', 'right'], ['F6', 'upper'], ['Shift+F6', 'right']]) {
    await page.keyboard.press(key);
    await expect(pane(column)).toHaveAttribute('data-focused', 'true');
  }
  await txt.focus();
  const composingShortcut = await txt.evaluate(element => element.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'w', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true,
  })));
  assert.equal(composingShortcut, true);
  await expect(tab('notes.txt')).toBeVisible();
  const windowOpen = button('打开', page.locator('.workspace-title-bar'));
  const differentTab = tab('different.pdf');
  await txt.focus();
  await page.evaluate(() => { window.qa.open = []; });
  await windowOpen.click();
  await expect(txt).toBeFocused();
  await button('新建或打开文档', pane('upper')).click();
  await button('打开文档', page.locator('.new-document-menu:popover-open')).click();
  await expect(pane('right')).toHaveAttribute('data-focused', 'true');
  await expect(tab('notes.txt')).toHaveAttribute('aria-selected', 'true');
  await page.evaluate(path => { window.qa.open = [path]; }, otherPdfPath);
  await windowOpen.click();
  await expect(pane('right').getByRole('tab', { name: 'different.pdf' })).toBeVisible();
  const clippedTab = pane('right').locator('.document-tab').filter({ has: differentTab });
  const clippedClose = button('关闭 different.pdf', clippedTab);
  const hover = await clippedTab.evaluate(element => {
    const strip = element.parentElement;
    const bounds = element.getBoundingClientRect();
    strip.style.maxWidth = `${bounds.left - strip.getBoundingClientRect().left + 56}px`;
    const visible = strip.getBoundingClientRect().right - bounds.left;
    if (visible < 30 || visible >= bounds.width) throw new Error('Expected a partially visible tab');
    return { x: bounds.left + 8, y: bounds.top + bounds.height / 2 };
  });
  await page.mouse.move(hover.x, hover.y);
  await expect(clippedClose).toHaveCSS('pointer-events', 'auto');
  const closeBounds = await clippedClose.boundingBox();
  assert.ok(closeBounds);
  await page.mouse.click(closeBounds.x + closeBounds.width / 2, closeBounds.y + closeBounds.height / 2);
  await expect(differentTab).toHaveCount(0);
  await pane('right').getByRole('tablist').evaluate(element => { element.style.maxWidth = ''; });
  await tab('notes.md').press('Control+o');
  await expect(pane('lower').getByRole('tab', { name: 'different.pdf' })).toBeVisible();
  await pane('lower').locator('.document-tab').filter({ has: differentTab }).dragTo(pane('right').locator('.column-tabs'));
  await expect(pane('right').getByRole('tab', { name: 'different.pdf' })).toBeVisible();
  await differentTab.click();
  await differentTab.press('Control+w');
  await expect(differentTab).toHaveCount(0);

  const nav = page.locator('#activity-outline');
  const annotationNav = page.locator('#activity-annotations');
  await nav.click();
  await expect(nav).toHaveAttribute('aria-pressed', 'true');
  await nav.click();
  await expect(nav).toBeFocused();
  await nav.click();
  await tab('paper.pdf').click();
  await annotationNav.click();
  const annotations = page.getByRole('complementary', { name: '批注管理' });
  await expect(annotations).toBeVisible();
  await annotationNav.click();
  await annotationNav.click();
  await expect(annotations).toBeVisible();
  await button('返回文档导航', annotations).click();
  await expect(nav).toHaveAttribute('aria-pressed', 'true');

  const verifyRows = async (height, toolbarHeight) => {
    const geometry = await page.locator('.column-tabs, .document-toolbar, #left-panel .navigation-title').evaluateAll(elements =>
      elements.map(element => ({ row: element.classList.contains('document-toolbar') ? 'toolbar' : 'tabs',
        wide: element.matches('.pdf-toolbar[data-wide="true"]'),
        top: element.getBoundingClientRect().top, height: element.getBoundingClientRect().height,
        column: element.closest('.workspace-column')?.dataset.column ?? 'navigation' })));
    const upper = geometry.find(item => item.row === 'tabs' && item.column === 'upper');
    assert.ok(geometry.every(item => item.height === (item.row === 'tabs' ? height : item.wide ? 62 : toolbarHeight)),
      JSON.stringify(geometry));
    assert.ok(geometry.filter(item => item.row === 'tabs' && item.column !== 'lower').every(item => item.top === upper.top));
    assert.deepEqual(await page.locator('.workspace-slot:not([hidden])').evaluateAll(slots => slots.map(slot =>
      slot.getBoundingClientRect().top - document.querySelector('#workspace-column-' + slot.dataset.column + ' .workspace-column-head').getBoundingClientRect().bottom)),
    [0, 0, 0]);
  };
  await expect(page.locator('.workspace-title-bar')).toHaveCSS('height', '34px');
  await verifyRows(34, 38);
  const surface = page.locator('.workspace-title-bar');
  const pdfBody = frame.locator('body');
  const pdfPixel = () => frame.locator('.pdfViewer .page canvas').first().evaluate(canvas =>
    Array.from(canvas.getContext('2d').getImageData(0, 0, 1, 1).data));
  await expect.poll(pdfPixel).toEqual([255, 255, 255, 255]);
  const paletteCases = [
    ['中性灰', 'neutral', ['243, 245, 248', '255, 255, 255', '232, 236, 241'], ['24, 26, 31', '34, 38, 45', '18, 21, 26']],
    ['暖纸', 'paper', ['239, 233, 221', '255, 252, 245', '230, 221, 208'], ['37, 33, 29', '48, 41, 35', '28, 25, 22']],
    ['冷雾蓝', 'mist', ['237, 242, 247', '248, 250, 253', '229, 237, 245'], ['25, 35, 47', '34, 47, 62', '19, 28, 38']],
  ];
  const luminance = color => color.map(channel => channel / 255)
    .map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
    .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
  const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
  const rgb = css => css.match(/\d+/g).map(Number);
  await button('设置').click();
  const theme = page.getByLabel('界面主题', { exact: true });
  await page.getByRole('radio', { name: '始终显示', exact: true }).check();
  await expect(frame.locator('html')).toHaveAttribute('data-scrollbar-mode', 'always');
  await page.getByRole('radio', { name: '完全隐藏', exact: true }).check();
  await expect(frame.locator('html')).toHaveAttribute('data-scrollbar-mode', 'hidden');
  await page.getByRole('radio', { name: '自动隐藏（推荐）', exact: true }).check();
  await expect(frame.locator('html')).toHaveAttribute('data-scrollbar-mode', 'auto-hide');
  for (const [label, value, light, dark] of paletteCases) {
    await page.getByRole('radio', { name: label, exact: true }).check();
    for (const [mode, [chrome, content, backing]] of [['light', light], ['dark', dark]]) {
      await theme.selectOption(mode);
      await expect(surface).toHaveCSS('background-color', 'rgb(' + chrome + ')');
      await expect(page.locator('.settings-dialog')).toHaveCSS('background-color', 'rgb(' + content + ')');
      await expect(pdfBody).toHaveCSS('background-color', 'rgb(' + backing + ')');
      await expect(frame.locator('html')).toHaveAttribute('data-palette', value);
      await expect.poll(pdfPixel).toEqual([255, 255, 255, 255]);
      const foreground = rgb(await page.locator('.settings-dialog').evaluate(element => getComputedStyle(element).color));
      const muted = rgb(await page.locator('.settings-dialog').evaluate(element => { const swatch = document.createElement('span'); swatch.style.color = 'var(--muted)'; element.append(swatch); const color = getComputedStyle(swatch).color; swatch.remove(); return color; }));
      const border = rgb(await pane('upper').getByRole('textbox', { name: '页码' }).evaluate(element => getComputedStyle(element).borderTopColor));
      const accents = await page.locator('.accent-swatch').evaluateAll(elements => elements.map(element =>
        getComputedStyle(element).backgroundColor));
      for (const background of [rgb(chrome), rgb(content), rgb(backing)]) {
        assert.ok(contrast(foreground, background) >= 4.5 && contrast(muted, background) >= 4.5);
        assert.ok(contrast(border, background) >= 3);
        for (const css of accents) {
          const accent = rgb(css);
          const selected = background.map((channel, index) => channel * 0.86 + accent[index] * 0.14);
          const hover = background.map((channel, index) => channel * 0.92 + foreground[index] * 0.08);
          assert.ok(contrast(accent, background) >= 4.5 && contrast(accent, selected) >= 4.5 && contrast(accent, hover) >= 4.5,
            label + ' ' + mode + ' ' + css + ' on ' + background);
        }
      }
    }
  }
  assert.equal(await pdfBody.evaluate(() => window.workspaceIdentity), 22);
  await page.getByRole('radio', { name: '青绿', exact: true }).check();
  await page.getByRole('radio', { name: '紧凑', exact: true }).check();
  await expect(frame.locator('html')).toHaveAttribute('data-density', 'compact');
  await expect(surface).toHaveCSS('height', '32px');
  await expect(frame.locator('html')).toHaveAttribute('data-accent', 'teal');
  await verifyRows(30, 34);
  await page.emulateMedia({ colorScheme: 'light' });
  await theme.selectOption('system');
  await expect(frame.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce', forcedColors: 'active' });
  await expect(frame.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('.document-tab.selected').first()).toHaveCSS('transition-duration', '0s');
  await page.emulateMedia({ colorScheme: null, reducedMotion: null, forcedColors: null });
  await button('关闭设置').click();
  await nav.click();

  await button('右栏标签操作').click();
  await button('单栏显示右栏').click();
  await expect(page.locator('.workspace-column')).toHaveCount(1);
  await layout.click();
  await button('恢复默认比例').click();
  await expect(page.locator('.workspace-column')).toHaveCount(1);
  await layout.click();
  await button('退出单栏', page.getByRole('group', { name: '布局' })).click();
  await expect(page.locator('.workspace-column')).toHaveCount(3);
  await button('收起右栏', pane('right')).click();
  await expect(page.locator('.workspace-column')).toHaveCount(2);
  await expect(tab('paper.pdf')).toBeFocused();
  await showColumn('右栏');
  await expect(tab('notes.txt')).toHaveAttribute('aria-selected', 'true');

  await expectAddMenuWithin('right');
  await page.setViewportSize({ width: 720, height: 500 });
  await changeTheme('dark');
  const narrowNavigation = button('文档导航');
  await narrowNavigation.click();
  await expect(page.locator('#left-panel')).toBeVisible();
  await expect(pane('right')).toBeHidden();
  assert.ok(await page.locator('.document-toolbar').evaluateAll(rows => rows.every(row => row.scrollWidth <= row.clientWidth)));
  await narrowNavigation.click();
  await page.setViewportSize({ width: 1200, height: 875 });
  await layout.click();
  await expect(layout).toHaveAttribute('aria-expanded', 'true');
  await tab('paper.pdf').click();
  await expect(layout).toHaveAttribute('aria-expanded', 'false');
  const separator = page.getByRole('separator', { name: '调整右栏宽度' });
  const horizontal = page.getByRole('separator', { name: '调整下栏高度' });
  const verticalBounds = await separator.boundingBox();
  const horizontalBounds = await horizontal.boundingBox();
  const rightPane = await pane('right').boundingBox();
  assert.equal(verticalBounds.width, 9);
  assert.equal(horizontalBounds.height, 9);
  assert.equal(rightPane.y, verticalBounds.y);
  assert.equal(rightPane.height, verticalBounds.height);
  const start = { x: verticalBounds.x + 4, y: verticalBounds.y + 75 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x - 35, start.y, { steps: 4 });
  await page.mouse.up();
  await expect(separator).toBeFocused();
  await expect.poll(async () => (await pane('right').boundingBox()).width).toBeGreaterThan(rightPane.width + 30);
  await expect(page.locator('html')).not.toHaveClass(/resizing-panels/);
  await horizontal.press('ArrowUp');
  await expect(horizontal).toBeFocused();
  await horizontal.dblclick();
  await separator.press('Shift+ArrowRight');
  await separator.press('Shift+ArrowRight');
  await expectAddMenuWithin('right');
  const rightSlot = page.locator('.workspace-slot[data-column="right"]:not([hidden])');
  const textTools = button('更多文本操作', rightSlot);
  const triggerBounds = await textTools.boundingBox();
  const statusBounds = await rightSlot.locator('.text-status').boundingBox();
  assert.ok(triggerBounds && statusBounds && triggerBounds.y + triggerBounds.height <= statusBounds.y + 1, '浮动按钮不应遮挡底部状态栏');
  await textTools.click();
  const textPopup = rightSlot.getByRole('group', { name: '更多文本操作' });
  await expect(textPopup).toBeVisible();
  const textBounds = await textPopup.boundingBox();
  assert.ok(textBounds.x >= 0 && textBounds.x + textBounds.width <= 1200 && textBounds.y + textBounds.height <= 875);
  await expect(button('自动换行', textPopup)).toBeVisible();
  await button('滚动条显示', textPopup).click();
  await expect(button('自动隐藏')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(button('自动隐藏')).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(textPopup).toBeHidden();
  await separator.dblclick();
  await page.setViewportSize({ width: 1200, height: 875 });
  await expect(tab('paper.pdf')).toHaveAttribute('aria-selected', 'true');
  await expect(tab('notes.md')).toHaveAttribute('aria-selected', 'true');
  const geometry = ['.workspace-title-bar', '.window-command', '.workspace-column[data-column=upper] .document-toolbar',
    '.zoom-group select', '.page-control input', '.workspace-column[data-column=upper] .document-tab',
    '.workspace-column[data-column=lower] .column-tabs', '.workspace-column[data-column=right] .column-tabs',
    '.workspace-column[data-column=right] .document-tab', '.workspace-slot[data-column=right]:not([hidden]) .floating-dock-trigger'];
  for (const viewport of [{ width: 1200, height: 875 }, { width: 980, height: 720 }]) {
    await page.setViewportSize(viewport);
    await changeTheme('light');
    const light = await sizes(geometry);
    await changeTheme('dark');
    assert.deepEqual(await sizes(geometry), light);
  }
  await page.setViewportSize({ width: 1200, height: 875 });
  await changeTheme('light');
  await txt.fill('kept unsaved');
  await button('右栏标签操作').click();
  await button('移到下栏').click();
  await expect(page.getByRole('tablist', { name: '下栏标签' }).getByRole('tab', { name: 'notes.txt' })).toBeVisible();
  await expect(txt).toHaveText('kept unsaved');
  await txt.press('Control+z');
  await expect(txt).toContainText('original');
  await txt.press('Control+y');
  await expect(txt).toHaveText('kept unsaved');
  await txt.press('Control+s');
  await expect.poll(() => page.evaluate(() => window.qa.writes.length)).toBe(1);
  assert.deepEqual(await page.evaluate(() => window.qa.writes.map(({ path, encoding, bom }) => ({ path, encoding, bom }))),
    [{ path: textPath, encoding: 'UTF-8', bom: true }]);
  await button('上栏标签操作').click();
  await button('移到右栏').click();
  assert.equal(await frame.locator('body').evaluate(() => window.workspaceIdentity), 22);
  await expect(tab('paper.pdf')).toHaveAttribute('aria-selected', 'true');
  await expectPdfTools();
  await page.keyboard.press('Shift+F6');
  await expect(page.locator('.workspace-slot:not([hidden]) .text-status').first()).toContainText('UTF-8');

  await button('新建或打开文档').click();
  await button('新建译文').click();
  await button('译文来源 · 跟随右栏').click();
  await button('固定当前 PDF').click();
  await expect(button('译文来源 · 固定来源')).toBeVisible();
  await expect(page.locator('.workspace-column[data-column=upper] .document-toolbar')).toHaveCount(0);
  await expect(page.getByRole('complementary', { name: '翻译面板' })).toContainText('paper.pdf');
  const selection = async (index, target = frame) => {
    return target.locator('.textLayer span[dir]').nth(index).evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      return selection.toString();
    });
  };
  const selectedText = await selection(0);
  await button('网页翻译').click();
  await button('复制选区并打开Google 翻译').click();
  await expect.poll(() => page.evaluate(() => window.qa.translationLinks[0])).toEqual({ id: 'google-web', clipboard: selectedText.trim() });
  await button('网页翻译').click();
  await button('复制选区并打开必应翻译').click();
  await expect.poll(() => page.evaluate(() => window.qa.translationLinks[1])).toEqual({ id: 'bing-web', clipboard: selectedText.trim() });
  await button('更多 PDF 工具').click();
  await button('离线识别当前页').click();
  const ocrEditor = page.getByRole('dialog', { name: '离线识别当前页' });
  await ocrEditor.getByLabel('校对识别结果').fill('  Corrected OCR sample.  ');
  await button('网页翻译', ocrEditor).click();
  await button('复制选区并打开必应翻译', ocrEditor).click();
  await expect.poll(() => page.evaluate(() => window.qa.translationLinks[2])).toEqual({ id: 'bing-web', clipboard: 'Corrected OCR sample.' });
  assert.equal(await page.evaluate(() => window.qa.translations.length), 0);
  await button('关闭', ocrEditor).click();
  await tab('paper.pdf').click();
  await selection(0);
  await page.keyboard.press('Control+Shift+Enter');
  await expect(page.getByRole('complementary', { name: '翻译面板' })).toContainText('Translating source');
  await expect(button('复制当前文本（未完成）')).toBeVisible();
  await expect(button('保存为笔记')).toHaveCount(0);
  await selection(1);
  await tab('notes.txt').click();
  await button('下栏新建或打开文档').click();
  await button('新建译文').click();
  const conflict = page.getByRole('dialog', { name: '译文已在上栏打开' });
  await expect(conflict).toBeVisible();
  await expect(conflict.getByRole('heading')).toHaveCSS('font-size', '14px');
  await expect(button('取消', conflict)).toHaveCSS('font-size', '12px');
  await button('取消', conflict).click();
  await expect(tab('译文')).toHaveCount(1);
  await button('下栏新建或打开文档').click();
  await button('新建译文').click();
  await button('移到下栏', conflict).click();
  await expect(page.getByRole('tablist', { name: '下栏标签' }).getByRole('tab', { name: '译文' })).toBeVisible();
  await expect(button('译文来源 · 固定来源')).toBeVisible();
  await expect(page.getByRole('complementary', { name: '翻译面板' })).toContainText('Translating source');
  await page.evaluate(() => window.qa.translations[0].finish());
  await expect(page.getByRole('complementary', { name: '翻译面板' })).toContainText('Translated source');
  assert.equal((await page.evaluate(() => window.qa.translations[0].text)).trim(), selectedText.trim());
  const output = page.getByRole('region', { name: '翻译结果' });
  const original = button('原文', output);
  const sourceCode = output.getByRole('textbox', { name: '译文 Markdown 与 LaTeX 源码' });
  const moreTranslation = button('更多译文操作', output);
  await original.click();
  await expect(original).toHaveAttribute('aria-expanded', 'true');
  assert.equal(await output.locator('.result-original-body').textContent(), await page.evaluate(() => window.qa.translations[0].text));
  await expect(output.getByText('原始提取文本', { exact: true })).toHaveCount(0);
  await expect(output.getByText('第 1 页', { exact: true })).toBeVisible();
  await output.getByText('思考', { exact: true }).click();
  await expect(output.getByText('Fixture reasoning', { exact: true })).toBeVisible();
  await output.getByText('详情', { exact: true }).click();
  await expect(output.getByText('Mock · 0.0 秒 · 输入 4 tokens', { exact: true })).toBeVisible();
  await button('复制纯文本', output).click();
  assert.equal(await page.evaluate(() => window.qa.clipboard), 'Translated source');
  await moreTranslation.click();
  await button('复制 Markdown / LaTeX', output).click();
  assert.equal(await page.evaluate(() => window.qa.clipboard), '**Translated source**');
  await moreTranslation.press('ArrowDown');
  await expect(button('复制 Markdown / LaTeX', output)).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(button('查看源码', output)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(sourceCode).toBeVisible();
  await expect(sourceCode).toHaveValue('**Translated source**');
  await button('保存为笔记', output).click();
  await expect(page.getByText('笔记已保存', { exact: true })).toBeVisible();
  await tab('notes.txt').click();
  await tab('译文').click();
  await expect(original).toHaveAttribute('aria-expanded', 'true');
  await expect(sourceCode).toBeVisible();
  await button('译文来源 · 固定来源').click();
  await button('跟随右栏').click();
  await openIn('右栏', otherPdfPath);
  const otherFrame = page.frameLocator('iframe[title="PDF · different.pdf"]');
  await expect(otherFrame.locator('.textLayer span').first()).toBeVisible();
  await expect(output).toHaveCount(0);
  await selection(0, otherFrame);
  await button('翻译选区').click();
  await expect(original).toHaveAttribute('aria-expanded', 'false');
  await expect(sourceCode).toBeHidden();
  await button('停止').click();
  await expect(output.getByText('已取消 · 内容未完成', { exact: true })).toBeVisible();
  await page.evaluate(() => window.qa.translations[1].finish());
  await expect(output.getByText('已取消 · 内容未完成', { exact: true })).toBeVisible();
  await button('关闭 different.pdf').click();
  await expect(original).toHaveAttribute('aria-expanded', 'true');
  await expect(sourceCode).toHaveValue('**Translated source**');
  await button('译文来源 · 跟随右栏').click();
  await button('固定当前 PDF').click();
  const translationBody = page.getByRole('complementary', { name: '翻译面板' }).locator('.markdown-body');
  await expect(translationBody).toHaveCSS('font-size', '14px');
  await button('设置').click();
  await page.getByLabel('界面字号', { exact: true }).selectOption('16');
  await expect(button('关闭设置')).toHaveCSS('font-size', '16px');
  await expect.poll(() => frame.locator('html').evaluate(element => element.style.getPropertyValue('--ui-font-size'))).toBe('16px');
  await expect(translationBody).toHaveCSS('font-size', '14px');
  await page.getByLabel('译文字号', { exact: true }).selectOption('20');
  await expect(translationBody).toHaveCSS('font-size', '20px');
  await expect(button('关闭设置')).toHaveCSS('font-size', '16px');
  await button('关闭设置').click();
  await expect(tab('译文')).toHaveCSS('font-size', '16px');
  await button('关闭 译文').click();

  await button('新建或打开文档').click();
  await button('新建 AI 对话').click();
  const chat = page.getByRole('textbox', { name: '对话输入' });
  await button('选择模型').click();
  await button('配置模型服务').click();
  const chatSettings = page.getByRole('dialog', { name: '设置' });
  await page.getByLabel('发送快捷键', { exact: true }).selectOption('ctrl-enter');
  await button('模型服务').click();
  await page.getByLabel('配置服务', { exact: true }).selectOption('ollama');
  await expect(chatSettings.getByLabel('API 密钥', { exact: true })).toHaveCount(0);
  await page.getByLabel('本机端口', { exact: true }).fill('11435');
  await button('检测本地模型').click();
  await page.getByLabel('已下载的模型', { exact: true }).selectOption('qwen3:4b');
  await page.getByRole('checkbox', { name: '设为默认模型服务' }).check();
  await button('快捷命令', page.getByRole('navigation', { name: '对话设置分类' })).click();
  await button('添加命令').click();
  await page.getByLabel('命令名称', { exact: true }).last().fill('提炼');
  await page.getByLabel('命令提示词', { exact: true }).last().fill('提炼文章中的三项主张。');
  await button('保存对话设置').click();
  await expect(chatSettings.getByRole('status')).toContainText('已保存对话设置');
  await button('关闭设置').click();
  await expect(button('选择模型')).toContainText('qwen3:4b');
  const sources = page.getByRole('group', { name: '资料选择' });
  await button('添加资料').click();
  await button('添加资料').press('ArrowDown');
  await expect(sources.locator('button').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sources).toBeHidden();
  await expect(button('添加资料')).toBeFocused();
  await button('添加资料').click();
  await button('notes.md', sources).click();
  await button('加入全文').click();
  await expect(page.locator('.chat-materials')).toContainText('notes.md');
  await page.locator('.chat-materials summary').press('Enter');
  await expect(page.locator('.chat-materials .selection')).toBeVisible();
  await button('移除资料 notes.md').click();
  await chat.fill('@pap');
  await button('paper.pdf', sources).click();
  await button('加入当前页').click();
  await expect(page.locator('.chat-materials')).toContainText('paper.pdf');
  await chat.fill('/提');
  await button('/提炼', page.getByRole('group', { name: '可用快捷命令' })).click();
  await chat.fill('What is this article about?');
  await chat.press('Enter');
  assert.equal(await page.evaluate(() => window.qa.requests.length), 0);
  await chat.press('Control+Enter');
  await expect(page.getByRole('log')).toContainText('Partial answer');
  await expect(page.getByRole('log')).not.toContainText('wrong session');
  await button('上栏标签操作').click();
  await button('移到下栏').click();
  await expect(page.getByRole('log')).toContainText('Partial answer');
  await button('停止生成').click();
  await expect(page.getByRole('log')).toContainText('已停止');
  await page.evaluate(() => window.qa.requests[0].finish());
  await expect(page.getByRole('log')).not.toContainText('late');
  await button('重试').click();
  await expect.poll(() => page.evaluate(() => window.qa.requests.length)).toBe(2);
  const requests = await page.evaluate(() => window.qa.requests.map(({ sessionId, requestId, messages, provider, model, ollamaPort }) =>
    ({ sessionId, requestId, messages, provider, model, ollamaPort })));
  assert.equal(requests[0].sessionId, requests[1].sessionId);
  assert.notEqual(requests[0].requestId, requests[1].requestId);
  assert.deepEqual(requests[0].messages, requests[1].messages);
  assert.ok(requests.every(request => request.provider === 'ollama' && request.model === 'qwen3:4b' && request.ollamaPort === 11435));
  assert.match(requests[0].messages[0].text, /^提炼文章中的三项主张。/);
  assert.match(requests[0].messages[0].text, /\[\[M[a-f0-9]{32}\]\]/);
  assert.ok(!requests[0].messages[0].text.includes(pdfPath));
  await page.evaluate(() => window.qa.requests[1].finish());
  await expect(page.getByRole('log')).toContainText('Answer');
  await expect(page.getByRole('log').locator('.markdown-body')).toContainText('[1]');
  await expect(page.getByRole('log').locator('.markdown-body')).not.toContainText('[[M');
  await button('定位原文 · paper.pdf · 第 1 页').click();
  await expectPdfTools();

  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('test-state'))?.data.workspace?.resources.length)).toBe(4);
  await expect.poll(() => page.evaluate(() => {
    const workspace = JSON.parse(localStorage.getItem('test-state'))?.data.workspace;
    const savedChat = workspace?.resources.find(resource => resource.kind === 'chat');
    return !!savedChat && workspace.order.lower.includes(savedChat.id);
  })).toBe(true);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('test-chat-v2'))?.conversations[0]?.turns[0]?.state)).toBe('complete');
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('test-chat-v2'))?.conversations[0]?.turns[0]?.materials[0]?.source?.path)).toBe(pdfPath);
  await expect.poll(() => page.evaluate(() => {
    const appearance = JSON.parse(localStorage.getItem('test-state')).data.layout;
    return [appearance.theme, appearance.palette, appearance.accent, appearance.density];
  })).toEqual(['light', 'mist', 'teal', 'compact']);
  await page.reload();
  await expect(page.getByRole('tablist', { name: '右栏标签' }).getByRole('tab', { name: 'paper.pdf' })).toBeVisible();
  await expect(page.getByRole('tablist', { name: '下栏标签' }).getByRole('tab', { name: 'AI 对话' })).toBeVisible();
  await tab('AI 对话').click();
  await expect(page.getByRole('log')).toContainText('Answer');
  await button('设置').click();
  await expect(page.getByLabel('界面字号', { exact: true })).toHaveValue('16');
  await expect(page.getByLabel('译文字号', { exact: true })).toHaveValue('20');
  for (const name of ['冷雾蓝', '青绿', '紧凑']) await expect(page.getByRole('radio', { name, exact: true })).toBeChecked();
  await button('关闭设置').click();
  await button('选择模型').click();
  await page.getByLabel('模型服务', { exact: true }).selectOption('chatgpt');
  await button('配置模型服务').click();
  await expect(chatSettings.getByLabel('配置服务', { exact: true })).toHaveValue('chatgpt');
  await expect(chatSettings.getByLabel('API 密钥', { exact: true })).toHaveCount(0);
  await button('使用 ChatGPT 登录', chatSettings).click();
  const welcome = page.getByRole('dialog', { name: 'ChatGPT 订阅已连接' });
  await expect(welcome).toBeVisible();
  await button('知道了', welcome).click();
  await expect(chatSettings.getByLabel('ChatGPT 账户', { exact: true })).toContainText('reader@example.test');
  await chatSettings.getByLabel('ChatGPT 模型', { exact: true }).selectOption('gpt-test-fast');
  await chatSettings.getByRole('checkbox', { name: '设为默认模型服务' }).check();
  await button('保存对话设置', chatSettings).click();
  await expect(chatSettings.getByText('已保存对话设置。', { exact: true })).toBeVisible();
  await button('关闭设置').click();
  await button('新对话').click();
  await expect(button('选择模型')).toContainText('GPT 快速测试');
  await expect(page.getByText('正在使用 ChatGPT 订阅', { exact: true }).filter({ visible: true })).toBeVisible();
  await button('管理 ChatGPT 用量').click();
  assert.equal(await page.evaluate(() => window.qa.openedUsage), true);
  await chat.fill('使用订阅回答');
  await button('发送').click();
  await expect(page.getByRole('log')).toContainText('Partial answer');
  const planRequest = await page.evaluate(() => {
    const { provider, model, chatgptAccount } = window.qa.requests[0];
    return { provider, model, chatgptAccount };
  });
  assert.deepEqual(planRequest, { provider: 'chatgpt', model: 'gpt-test-fast', chatgptAccount: 'oaiapp_browser_test' });
  await page.evaluate(() => window.qa.requests[0].finish());
  await expect(page.getByRole('log')).toContainText('Answer');
  await button('选择模型').click();
  await button('配置模型服务').click();
  await button('退出账户', chatSettings).click();
  await expect(button('使用 ChatGPT 登录', chatSettings)).toBeEnabled();
  await button('关闭设置').click();
  await expect(page.getByText('请在「AI设置」中登录 ChatGPT。', { exact: true }).filter({ visible: true })).toBeVisible();
  await chat.fill('退出后不得发送');
  await expect(button('发送')).toBeDisabled();

  await button('设置').click();
  await button('翻译', chatSettings).click();
  await button('服务配置', chatSettings).click();
  await expect(chatSettings.getByRole('heading', { name: '翻译配置' })).toBeVisible();
  const translationSettings = chatSettings.locator('.translation-settings');
  const configured = translationSettings.getByRole('list', { name: '已配置服务' });
  const serviceRow = name => configured.getByRole('button', { name: new RegExp('^' + name) });
  await expect(serviceRow('Mock')).toContainText('当前');
  await button('添加服务', translationSettings).click();
  const search = translationSettings.getByRole('searchbox', { name: '搜索服务' });
  const kind = translationSettings.getByLabel('服务类型', { exact: true });
  await search.fill('Google 翻译');
  await button('收藏 Google 翻译', translationSettings).click();
  await kind.selectOption('favorites');
  await expect(button('收藏 Google 翻译', translationSettings)).toHaveAttribute('aria-pressed', 'true');
  await button('打开官网', translationSettings).click();
  await expect.poll(() => page.evaluate(() => window.qa.translationLinks.at(-1).id)).toBe('google-web');
  assert.equal(await page.evaluate(() => window.qa.translationTests.length), 0);
  await kind.selectOption('local');
  await search.fill('ollama');
  await button('选用预设', translationSettings).click();
  await expect(serviceRow('Mock')).toContainText('当前');
  await button('读取模型列表', translationSettings).click();
  await translationSettings.getByLabel('模型', { exact: true }).selectOption('qwen3:4b');
  await page.evaluate(() => { window.qa.holdTranslationTest = true; });
  const testConnection = button('测试连接（发送固定短句）', translationSettings);
  await testConnection.click();
  await button('取消测试', translationSettings).click();
  await expect(translationSettings.getByRole('status')).toContainText('已取消请求。');
  await page.evaluate(() => {
    window.qa.holdTranslationTest = false;
    window.qa.finishTranslationTest();
  });
  await expect(translationSettings.getByRole('region', { name: '翻译结果' })).toHaveCount(0);
  await button('关闭设置', chatSettings).click();
  await expect(button('继续编辑', chatSettings)).toBeVisible();
  await button('继续编辑', chatSettings).click();
  await testConnection.click();
  await expect(translationSettings.getByRole('region', { name: '翻译结果' })).toContainText('天空是蓝色的。');
  const calls = await page.evaluate(() => window.qa.translationTests);
  assert.deepEqual(calls.map(call => call.kind), ['models', 'test', 'test']);
  assert.ok(calls.every(call => call.profile.presetId === 'ollama-local' && !('text' in call) && !('documentId' in call)));
  assert.ok((await page.evaluate(() => window.qa.cancels)).includes(calls[1].requestId));
  await button('保存配置', translationSettings).click();
  await expect(serviceRow('Ollama 本地')).toContainText('流式测试通过');
  await expect(serviceRow('Mock')).toContainText('当前');
  await button('设为当前服务', translationSettings).click();
  await expect(serviceRow('Ollama 本地')).toContainText('当前');
  await serviceRow('Mock').click();
  await button('设为当前服务', translationSettings).click();
  await expect(serviceRow('Mock')).toContainText('当前');
  await serviceRow('Ollama 本地').click();
  await button('删除服务配置', translationSettings).click();
  await button('确认删除服务', translationSettings).click();
  await expect(serviceRow('Ollama 本地')).toHaveCount(0);
  await expect(serviceRow('Mock')).toContainText('当前');
  await button('添加服务', translationSettings).click();
  await search.fill('MyMemory');
  await expect(translationSettings.getByText(/暂未启用/)).toBeVisible();
  await expect(button('选用预设', translationSettings)).toHaveCount(0);
  await search.fill('LibreTranslate');
  await button('选用预设', translationSettings).click();
  await expect(translationSettings.getByLabel('模型', { exact: true })).toHaveCount(0);
  await expect(button('读取模型列表', translationSettings)).toHaveCount(0);
  await expect(button('测试公式（固定样例）', translationSettings)).toHaveCount(0);
  await button('读取语言列表', translationSettings).click();
  await expect(translationSettings.getByRole('status')).toContainText('已读取 3 种实例语言。');
  await expect(translationSettings.locator('datalist option[value=zt]')).toHaveAttribute('label', '繁体中文');
  await translationSettings.getByLabel('目标语言', { exact: true }).fill('zt');
  await testConnection.click();
  const machineSample = translationSettings.getByRole('region', { name: '翻译结果' });
  await expect(machineSample.locator('.translation-plain-text')).toHaveText('## 原樣譯文 <x>字</x> $x$');
  await expect(machineSample.locator('h1,h2,h3,.katex')).toHaveCount(0);
  await button('复制纯文本', machineSample).click();
  await expect.poll(() => page.evaluate(() => window.qa.clipboard)).toBe('## 原樣譯文\n<x>字</x> $x$');
  const dedicatedCalls = await page.evaluate(() => window.qa.translationTests.slice(-2));
  assert.deepEqual(dedicatedCalls.map(call => call.kind), ['languages', 'test']);
  assert.ok(dedicatedCalls.every(call => !('text' in call) && !('documentId' in call)));
  await button('保存配置', translationSettings).click();
  await button('设为当前服务', translationSettings).click();
  await expect(serviceRow('LibreTranslate')).toContainText('当前');
  await button('翻译偏好', chatSettings).click();
  await expect(translationSettings.getByRole('checkbox', { name: '流式输出' })).toHaveCount(0);
  await expect(translationSettings.getByText('提示词与术语')).toHaveCount(0);
  await button('服务配置', chatSettings).click();
  await button('添加服务', translationSettings).click();
  await search.fill('百炼 Qwen-MT');
  await button('选用预设', translationSettings).click();
  const qwenModel = translationSettings.getByLabel('模型', { exact: true });
  const qwenTarget = translationSettings.getByLabel('目标语言', { exact: true });
  await expect(qwenModel).toHaveValue('qwen-mt-plus');
  await expect(translationSettings.getByLabel('鉴权', { exact: true })).toHaveValue('Authorization: Bearer');
  await expect(translationSettings.getByLabel('Base URL', { exact: true })).toHaveValue('https://dashscope.aliyuncs.com/compatible-mode/v1');
  await expect(qwenTarget).toHaveValue('zh');
  await expect(qwenTarget.locator('option')).toHaveCount(92);
  await qwenModel.selectOption('qwen-mt-lite');
  await expect(qwenTarget.locator('option')).toHaveCount(31);
  await expect(button('读取模型列表', translationSettings)).toHaveCount(0);
  await translationSettings.getByLabel('输入新密钥', { exact: true }).fill('dummy-qwen-key');
  await translationSettings.getByRole('checkbox', { name: '仅本次会话' }).check();
  await testConnection.click();
  await expect(machineSample.locator('.translation-plain-text')).toHaveText('## 天空是蓝色的。 $x$');
  await expect(translationSettings.getByText('完整响应测试通过。', { exact: true })).toBeVisible();
  const qwenTest = await page.evaluate(() => window.qa.translationTests.at(-1));
  assert.equal(qwenTest.kind, 'test');
  assert.equal(qwenTest.profile.model, 'qwen-mt-lite');
  assert.equal(qwenTest.profile.auth, 'bearer');
  assert.deepEqual(qwenTest.profile.specialized, { protocol: 'qwen-mt', sourceLanguage: 'auto', targetLanguage: 'zh' });
  await button('保存配置', translationSettings).click();
  await button('设为当前服务', translationSettings).click();
  await expect(serviceRow('百炼 Qwen-MT')).toContainText('完整响应测试通过 · 当前');
  await button('翻译偏好', chatSettings).click();
  await expect(translationSettings.getByRole('checkbox', { name: '流式输出' })).toHaveCount(0);
  await expect(translationSettings.getByText('提示词与术语')).toHaveCount(0);
  await button('服务配置', chatSettings).click();
  await serviceRow('旧 Qwen-MT').click();
  await expect(serviceRow('旧 Qwen-MT')).toContainText('待填写服务地址');
  await expect(testConnection).toBeDisabled();
  await expect(button('读取模型列表', translationSettings)).toBeDisabled();
  await button('切换到 Qwen-MT 专用协议', translationSettings).click();
  const migrationAddress = translationSettings.getByLabel('Base URL', { exact: true });
  await expect(migrationAddress).toHaveValue('https://dashscope.aliyuncs.com/compatible-mode/v1');
  await button('放弃服务更改', translationSettings).click();
  const regionalAddress = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1';
  await migrationAddress.fill(regionalAddress);
  await button('切换到 Qwen-MT 专用协议', translationSettings).click();
  await expect(migrationAddress).toHaveValue(regionalAddress);
  await expect(qwenModel).toHaveValue('qwen-mt-plus');
  await expect(qwenTarget).toHaveValue('zh');
  await expect(translationSettings.getByLabel('鉴权', { exact: true })).toHaveValue('Authorization: Bearer');
  const confirmMigration = button('确认迁移', translationSettings);
  await expect(confirmMigration).toBeDisabled();
  const migratedKey = translationSettings.getByLabel('输入新密钥', { exact: true });
  await expect(migratedKey).toHaveValue('');
  await migratedKey.fill('dummy-migration-key');
  await page.evaluate(() => { window.qa.failTranslationSave = true; });
  await confirmMigration.click();
  await expect(translationSettings.getByRole('alert')).toContainText('模拟安全保存失败');
  await expect(serviceRow('旧 Qwen-MT')).toContainText('待填写服务地址');
  const persistedMigration = () => page.evaluate(() => JSON.parse(localStorage.getItem('test-translation-config')).profiles.find(item => item.id === 'legacy-qwen'));
  assert.equal((await persistedMigration()).baseUrl, 'https://example.com/v1');
  await page.evaluate(() => { window.qa.failTranslationSave = false; });
  await confirmMigration.click();
  await expect.poll(async () => (await persistedMigration()).specialized?.protocol).toBe('qwen-mt');
  assert.equal((await persistedMigration()).auth, 'bearer');
  assert.equal((await persistedMigration()).baseUrl, regionalAddress);
  await button('设为当前服务', translationSettings).click();
  await expect(serviceRow('旧 Qwen-MT')).toContainText('当前');
  await button('关闭设置', chatSettings).click();
  await tab('paper.pdf').click();
  await button('译文', pane('right')).click();
  const qwenSelection = await selection(0);
  const qwenPane = page.getByRole('complementary', { name: '翻译面板' });
  const translateQwen = button('翻译选区', qwenPane);
  const streamsBeforeQwen = await page.evaluate(() => window.qa.translations.length);
  await translateQwen.click();
  await expect.poll(() => page.evaluate(() => window.qa.fullTranslations.length)).toBe(1);
  const fullRequest = await page.evaluate(() => window.qa.fullTranslations[0].request);
  assert.equal(fullRequest.profileId, 'legacy-qwen');
  assert.equal(fullRequest.text.trim(), qwenSelection.trim());
  await button('停止', qwenPane).click();
  await expect.poll(() => page.evaluate(id => window.qa.cancels.includes(id), fullRequest.requestId)).toBe(true);
  await page.evaluate(() => window.qa.fullTranslations[0].finish('过时的完整响应'));

  await translateQwen.click();
  await expect.poll(() => page.evaluate(() => window.qa.fullTranslations.length)).toBe(2);
  await page.evaluate(() => window.qa.fullTranslations[1].fail());
  await expect(qwenPane.getByRole('alert')).toContainText('输出被截断');
  await expect(qwenPane.locator('.translation-plain-text')).toHaveCount(0);
  await translateQwen.click();
  await expect.poll(() => page.evaluate(() => window.qa.fullTranslations.length)).toBe(3);
  const qwenText = '## 专用翻译结果 <b>原样</b> $x$';
  await page.evaluate(text => window.qa.fullTranslations[2].finish(text), qwenText);
  await expect(qwenPane.locator('.translation-plain-text')).toHaveText(qwenText);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('test-cache') ?? 'null')?.data.entries
    .filter(entry => entry.response.model === 'qwen-mt-plus').map(entry => entry.response.text))).toEqual([qwenText]);
  assert.equal(await page.evaluate(() => window.qa.translations.length), streamsBeforeQwen);
  await button('关闭 译文').click();
  await button('设置').click();
  await button('翻译', chatSettings).click();
  await button('服务配置', chatSettings).click();
  await serviceRow('Mock').click();
  await button('设为当前服务', translationSettings).click();
  await button('翻译偏好', chatSettings).click();
  const prompts = chatSettings.locator('summary').filter({ hasText: '提示词与术语' });
  await prompts.press('Enter');
  await expect(prompts.locator('..')).toHaveAttribute('open', '');
  const streaming = translationSettings.getByRole('checkbox', { name: '流式输出' });
  await streaming.uncheck();
  await button('保存设置', translationSettings).click();
  await button('服务配置', chatSettings).click();
  await testConnection.click();
  await expect(serviceRow('Mock')).toContainText('完整响应测试通过');
  await serviceRow('百炼流式模型').click();
  await expect(translationSettings.getByText('此百炼模型使用流式响应。')).toBeVisible();
  await testConnection.click();
  await expect(serviceRow('百炼流式模型')).toContainText('流式测试通过');
  await button('设为当前服务', translationSettings).click();
  await expect(serviceRow('百炼流式模型')).toContainText('当前');
  await button('翻译偏好', chatSettings).click();
  await expect(translationSettings.getByText('当前百炼模型使用流式响应。')).toBeVisible();
  await expect(streaming).toHaveCount(0);
  await button('服务配置', chatSettings).click();
  await serviceRow('Mock').click();
  await button('设为当前服务', translationSettings).click();
  await expect(serviceRow('Mock')).toContainText('当前');
  await button('翻译偏好', chatSettings).click();
  await streaming.check();
  await button('保存设置', translationSettings).click();
  await button('服务配置', chatSettings).click();
  await expect(serviceRow('Mock')).toContainText('已配置');
  await button('AI 问答', chatSettings).click();
  await button('模型服务', chatSettings).click();
  await chatSettings.getByLabel('配置服务', { exact: true }).selectOption('compatible');
  const apiSettings = chatSettings.locator('.chat-api-settings');
  await button('添加 API 配置', apiSettings).click();
  await expect(apiSettings.getByLabel('API 地址', { exact: true })).toHaveValue('https://api.deepseek.com');
  await button('保存 API 配置', apiSettings).click();
  await apiSettings.getByLabel('API 密钥', { exact: true }).fill('dummy-chat-api-key');
  await apiSettings.getByRole('checkbox', { name: '仅本次会话' }).check();
  await button('保存密钥', apiSettings).click();
  await expect(apiSettings.getByLabel('API 密钥', { exact: true })).toHaveValue('');
  await button('读取模型列表', apiSettings).click();
  await expect(apiSettings.getByRole('status')).toContainText('已读取 2 个模型');
  await apiSettings.getByLabel('模型名称', { exact: true }).fill('fixture-chat');
  await button('保存 API 配置', apiSettings).click();
  await expect(apiSettings.getByRole('status')).toContainText('已保存 API 配置');
  await apiSettings.getByLabel('服务模板', { exact: true }).selectOption({ label: '自定义' });
  await button('添加 API 配置', apiSettings).click();
  await apiSettings.getByLabel('配置名称', { exact: true }).fill('本机兼容 API');
  await apiSettings.getByLabel('API 地址', { exact: true }).fill('http://127.0.0.1:4001/v1');
  await apiSettings.getByLabel('鉴权方式', { exact: true }).selectOption('none');
  await apiSettings.getByLabel('模型名称', { exact: true }).fill('fixture-local');
  await apiSettings.getByRole('checkbox', { name: '流式输出' }).uncheck();
  await button('保存 API 配置', apiSettings).click();
  await expect(apiSettings.getByRole('status')).toContainText('已保存 API 配置');
  await chatSettings.getByRole('checkbox', { name: '设为默认模型服务' }).check();
  await button('保存对话设置', chatSettings).click();
  await expect(chatSettings.getByText('已保存对话设置。', { exact: true })).toBeVisible();
  await button('关闭设置').click();
  await button('新对话').click();
  await expect(button('选择模型')).toContainText('fixture-chat');
  await chat.fill('兼容 API 问答');
  await button('发送').click();
  await expect(page.getByRole('log')).toContainText('Partial answer');
  const firstApi = await page.evaluate(() => {
    const request = window.qa.requests.at(-1);
    const profile = window.qa.chatApiProfiles.find(item => item.name === 'DeepSeek');
    return { exactProfile: request.apiProfileId === profile.id && request.apiProfileRoute === profile.route,
      provider: request.provider, model: request.model, request: JSON.stringify(request) };
  });
  assert.equal(firstApi.exactProfile, true);
  assert.equal(firstApi.provider, 'compatible');
  assert.equal(firstApi.model, 'fixture-chat');
  assert.ok(!firstApi.request.includes('dummy-chat-api-key') && !firstApi.request.includes('api.deepseek.com'));
  await button('停止生成').click();
  await button('选择模型').click();
  await button('配置模型服务').click();
  await apiSettings.getByLabel('API 地址', { exact: true }).fill('https://changed.example/v1');
  await button('保存 API 配置', apiSettings).click();
  await expect(apiSettings.getByRole('status')).toContainText('已保存 API 配置');
  await button('关闭设置').click();
  await button('重试').click();
  await expect(page.getByRole('log').getByRole('alert')).toContainText('地址或鉴权方式已变更');

  await button('选择模型').click();
  await page.getByLabel('API 配置', { exact: true }).selectOption({ label: '本机兼容 API' });
  await page.keyboard.press('Escape');
  await chat.fill('使用第二个 API 配置');
  await button('发送').click();
  await expect(page.getByRole('log')).toContainText('Non-streaming answer');
  await expect(page.getByRole('log')).toContainText('本机兼容 API · fixture-local');

  await tab('notes.txt').click();
  await txt.fill('通过更新前的未保存内容');
  await button('设置').click();
  await button('关于与更新', chatSettings).click();
  await expect(chatSettings.getByText(`当前版本 ${appVersion}`, { exact: true })).toBeVisible();
  const includePrerelease = chatSettings.getByRole('checkbox', { name: '包括预发行版' });
  await includePrerelease.uncheck();
  await button('检查更新', chatSettings).click();
  await expect(chatSettings.getByRole('status')).toContainText('没有可用的正式版更新');
  await includePrerelease.check();
  await button('检查更新', chatSettings).click();
  await expect(chatSettings.getByText(nextVersion, { exact: true })).toBeVisible();
  await button('下载更新', chatSettings).click();
  await expect(chatSettings.getByText(/安装包已通过 SHA-256 校验/)).toBeVisible();
  await button('退出并安装', chatSettings).click();
  const pendingDocument = page.getByRole('dialog', { name: '有尚未保存的修改' });
  await expect(pendingDocument).toBeVisible();
  await button('取消', pendingDocument).click();
  await expect(button('退出并安装', chatSettings)).toBeEnabled();
  assert.equal(await page.evaluate(() => window.qa.updateInstalls), 0);
  assert.equal(await txt.innerText(), '通过更新前的未保存内容');
  await button('退出并安装', chatSettings).click();
  await button('放弃修改', pendingDocument).click();
  await expect.poll(() => page.evaluate(() => window.qa.updateInstalls)).toBe(1);

  const chatId = '11111111-1111-4111-8111-111111111111';
  const pdfMaterial = { id: '22222222-2222-4222-8222-222222222222', documentId: 'closed-pdf', name: 'paper.pdf', text: '保存时的 PDF 片段', page: 1,
    fingerprint: createHash('sha256').update(Buffer.from(pdf, 'base64')).digest('hex'), source: { kind: 'pdf', path: pdfPath } };
  const shiftedMaterial = { id: '33333333-3333-4333-8333-333333333333', documentId: 'closed-text', name: 'shifted.txt', text: 'needle from last week', line: 1,
    source: { kind: 'txt', path: shiftedPath, revision: '1'.repeat(64), encoding: 'UTF-8', offset: 0 } };
  const legacyMaterial = { id: '44444444-4444-4444-8444-444444444444', documentId: 'legacy-text', name: 'notes.txt', text: 'needle from last week', line: 1 };
  const markdownMaterial = { id: '55555555-5555-4555-8555-555555555555', documentId: 'closed-markdown', name: 'notes.md', text: 'Notes', line: 1,
    source: { kind: 'markdown', path: markdownPath, encoding: 'UTF-8' } };
  await page.evaluate(async ({ chatId, materials }) => {
    const { defaultChat } = await import('/src/chat/model.ts');
    const links = materials.map(material => `[[M${material.id.replaceAll('-', '')}]]`).join(' ');
    const chat = { ...defaultChat(), conversations: [{ id: chatId, updated: '2026-01-01', turns: [{ id: 'fixture-turn', prompt: '历史对话', materials,
      provider: 'openai', model: 'fixture', text: links, state: 'complete' }] }] };
    localStorage.setItem('test-chat', JSON.stringify({ version: 1, revision: 1, data: chat }));
    localStorage.removeItem('test-chat-v2');
    const state = JSON.parse(localStorage.getItem('test-state'));
    state.data.recents = [];
    state.data.workspace = { version: 1, focus: 'right', order: { upper: [], lower: [], right: [chatId] }, selected: { upper: '', lower: '', right: chatId },
      collapsed: { upper: false, lower: false, right: false }, lowerShare: 0.5, rightShare: 0.4, resources: [{ id: chatId, kind: 'chat', name: 'AI 对话' }] };
    localStorage.setItem('test-state', JSON.stringify(state));
  }, { chatId, materials: [pdfMaterial, shiftedMaterial, legacyMaterial, markdownMaterial] });
  await page.reload();
  await expect(tab('paper.pdf')).toHaveCount(0);
  const pdfCitation = button('定位原文 · paper.pdf · 第 1 页');
  await pdfCitation.click();
  await expect(tab('paper.pdf')).toBeVisible();
  const pdfPage = name => page.frameLocator(`iframe[title="PDF · ${name}"]`).locator('#viewer');
  await expect(pdfPage('paper.pdf').locator('.textLayer span').first()).toBeVisible();

  await button('关闭 paper.pdf').click();
  await page.evaluate(() => localStorage.setItem('test-pdf-moved', 'yes'));
  await pdfCitation.click();
  const sourceDialog = page.getByRole('dialog', { name: '引用原文暂不可定位' });
  const chooseSource = button('重新选择原文', sourceDialog);
  await expect(sourceDialog.getByLabel('发送时的原文片段')).toHaveValue(pdfMaterial.text);
  await page.evaluate(path => { window.qa.open = [path]; }, otherPdfPath);
  await chooseSource.click();
  await expect(sourceDialog.getByRole('status')).toContainText('内容不匹配');
  await expect(tab('different.pdf')).toHaveCount(0);
  await page.evaluate(path => { window.qa.open = [path]; }, movedPdfPath);
  await chooseSource.click();
  await expect(sourceDialog).toBeHidden();
  await expect(pdfPage('relocated.pdf').locator('.textLayer span').first()).toBeVisible();
  const linkedPath = id => page.evaluate(id => JSON.parse(localStorage.getItem('test-chat-v2'))?.conversations[0]?.turns[0]?.materials.find(material => material.id === id)?.source?.path, id);
  await expect.poll(() => linkedPath(pdfMaterial.id)).toBe(movedPdfPath);

  await button('定位原文 · shifted.txt · 第 1 行').click();
  await expect(tab('shifted.txt')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.getSelection().toString())).toBe(shiftedMaterial.text);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('test-chat-v2'))?.conversations[0]?.turns[0]?.materials[1]?.source?.offset)).toBe('added\nlines\n'.length);
  await button('关闭 shifted.txt').click();
  await button('定位原文 · notes.txt · 第 1 行').click();
  await expect(sourceDialog.getByLabel('发送时的原文片段')).toHaveValue(legacyMaterial.text);
  await page.evaluate(path => { window.qa.open = [path]; }, ambiguousPath);
  await chooseSource.click();
  await expect(sourceDialog.getByRole('status')).toContainText('找不到唯一匹配');
  await expect(tab('ambiguous.txt')).toHaveCount(0);
  await page.evaluate(path => { window.qa.open = [path]; }, shiftedPath);
  await chooseSource.click();
  await expect(sourceDialog).toBeHidden();
  await expect.poll(() => linkedPath(legacyMaterial.id)).toBe(shiftedPath);

  await button('定位原文 · notes.md · 第 1 行').click();
  await expect(page.getByRole('textbox', { name: 'Markdown 编辑器' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.getSelection().toString())).toBe(markdownMaterial.text);
  for (const name of ['notes.md', 'relocated.pdf', 'shifted.txt']) {
    await tab(name).hover();
    await button('关闭 ' + name).click();
  }
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('test-state'))?.data.workspace?.resources.some(item => item.path))).toBe(false);
  await page.reload();
  await pdfCitation.click();
  await expect(tab('relocated.pdf')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.qa.reopened)).toContain(movedPdfPath);

  await page.evaluate(() => {
    const data = JSON.parse(localStorage.getItem('test-chat-v2'));
    data.conversations[0].turns = Array.from({ length: 105 }, (_, index) => ({ id: `long-${index}`, prompt: index === 102 ? 'foreign route question' : `Question ${index}`,
      text: `Reply ${index}`, materials: [], provider: index === 102 ? 'anthropic' : 'openai', model: 'fixture', state: 'complete' }));
    localStorage.setItem('test-chat-v2', JSON.stringify(data));
  });
  await page.reload();
  await tab('AI 对话').click();
  await expect(page.getByRole('log')).toContainText('Reply 104');
  const share = page.getByRole('checkbox', { name: '本次也允许发送这些历史中的问题、回复和附加片段' });
  await expect(share).toBeVisible();
  await expect(share).not.toBeChecked();
  await page.evaluate(() => { window.qa.failHistorySave = true; });
  await chat.fill('Continue this long chat');
  await button('发送').click();
  await expect.poll(() => page.evaluate(() => window.qa.requests.length)).toBe(1);
  const sentContext = await page.evaluate(() => window.qa.requests[0].messages);
  assert.equal(sentContext.length, 161);
  assert.equal(sentContext.at(-1).text, 'Continue this long chat');
  assert.ok(!sentContext.some(item => item.text === 'foreign route question'));
  await page.evaluate(() => window.qa.requests[0].finish());
  await expect(page.getByRole('log')).toContainText('1 轮来自其他服务，留在本机');
  await expect(page.getByRole('alert').filter({ hasText: '对话保存失败' })).toBeVisible();
  await page.evaluate(() => { window.qa.failHistorySave = false; });
  await button('重试保存对话').click();
  await expect(page.getByRole('alert').filter({ hasText: '对话保存失败' })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('test-chat-v2')).conversations[0].turns.length)).toBe(106);
  await share.check();
  await chat.fill('Include the approved history');
  await button('发送').click();
  await expect.poll(() => page.evaluate(() => window.qa.requests.length)).toBe(2);
  assert.ok(await page.evaluate(() => window.qa.requests[1].messages.some(item => item.text === 'foreign route question')));
  await page.evaluate(() => window.qa.requests[1].finish());
  await expect(page.getByRole('log')).toContainText('其中 1 轮来自其他服务');
  await expect(share).not.toBeChecked();

  // 批次 4 · 右侧功能栏、文件夹面板、树操作、文档打开去重与自动跟随偏好回归
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.evaluate(() => {
    localStorage.removeItem('test-state');
    window.qa.folderParentCalls = [];
    window.qa.folderListCalls = [];
    window.qa.folderCloseCalls = [];
    window.qa.folderPick = null;
    window.qa.holdDocumentFolder = null;
  });
  await page.reload();
  await expect(page.locator('#activity-folder')).toBeVisible();
  await expect(page.locator('#folder-panel')).toHaveCount(0);

  // 空态点击右侧文件夹图标显示空状态与「打开文件夹…」
  await page.locator('#activity-folder').click();
  const folderPanel = page.locator('#folder-panel');
  await expect(folderPanel).toBeVisible();
  await expect(folderPanel).toContainText('打开文件夹后，可在这里浏览和新建文件');
  await button('收起文件夹面板', folderPanel).click();
  await expect(folderPanel).toHaveCount(0);

  // 打开单个磁盘 PDF 后，面板默认保持收起；点击文件夹图标直接定位其父目录并高亮该文件
  await openIn('', pdfPath);
  await expect(tab('paper.pdf')).toBeVisible();
  await expect(folderPanel).toHaveCount(0);
  await page.locator('#activity-folder').click();
  await expect(folderPanel).toBeVisible();
  const tree = folderPanel.getByRole('tree', { name: 'fixtures' });
  await expect(tree).toBeVisible();
  const paperTreeItem = tree.locator('[data-tree-id="paper.pdf"]');
  await expect(paperTreeItem).toHaveAttribute('aria-current', 'true');

  // 展开子目录并用树打开嵌套 Markdown，验证去重与非支持/链接反馈
  const subDirItem = tree.locator('[data-tree-id="sub"]');
  await subDirItem.focus();
  await page.keyboard.press('ArrowRight');
  await tree.getByRole('treeitem', { name: /加载更多/ }).click();
  const nestedMdItem = tree.locator('[data-tree-id="sub/nested.md"]');
  await expect(nestedMdItem).toBeVisible();
  await nestedMdItem.press('Enter');
  await expect(tab('nested.md')).toBeVisible();
  await expect(nestedMdItem).toHaveAttribute('aria-current', 'true');

  // 重复点击已打开的 paper.pdf 激活原标签，不产生重复标签
  await paperTreeItem.click();
  await expect(tab('paper.pdf')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: 'paper.pdf' })).toHaveCount(1);

  // 右键菜单 / Shift+F10 与 Esc 分层关闭、链接与不支持类型提示、刷新
  await subDirItem.focus();
  await page.keyboard.press('Shift+F10');
  await expect(folderPanel.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(folderPanel.getByRole('menu')).toHaveCount(0);
  await expect(folderPanel).toBeVisible();
  await tree.locator('[data-tree-id="linked-dir"]').click();
  await expect(folderPanel).toContainText('符号链接或目录联接');
  await tree.locator('[data-tree-id="archive.zip"]').click();
  await expect(folderPanel).toContainText('暂不支持打开此文件类型');
  const listCountBeforeRefresh = await page.evaluate(() => window.qa.folderListCalls.length);
  await button('刷新文件夹', folderPanel).click();
  await expect.poll(() => page.evaluate(() => window.qa.folderListCalls.length)).toBeGreaterThan(listCountBeforeRefresh);
  assert.equal(await page.evaluate(() => window.qa.folderListCalls.at(-1).refresh), true);

  // 顶栏「文件 → 打开文件夹…」取消时保留原目录
  await button('文件').click();
  await button('打开文件夹…').click();
  await expect(folderPanel.getByRole('tree', { name: 'fixtures' })).toBeVisible();

  // 验证文件夹图标在左侧功能竖条、右侧无新增功能栏、文件夹面板位于阅读区左侧，且与文档目录互斥切换不丢树会话
  await expect(page.locator('.right-activity-rail')).toHaveCount(0);
  await expect(page.locator('nav[aria-label="工作区功能"] #activity-folder')).toBeVisible();
  const leftFolderBox = await folderPanel.boundingBox();
  const readerGridBox = await page.locator('section.reader.workspace-grid').boundingBox();
  assert.ok(leftFolderBox && readerGridBox && leftFolderBox.x < readerGridBox.x, 'folder panel must render on the left side');
  await page.locator('#activity-outline').click();
  await expect(page.locator('#left-panel')).toBeVisible();
  await expect(folderPanel).toHaveCount(0);
  await page.locator('#activity-folder').click();
  await expect(folderPanel.getByRole('tree', { name: 'fixtures' })).toBeVisible();
  await expect(page.locator('#left-panel')).toHaveCount(0);
  await button('收起文件夹面板', folderPanel).click();
  await expect(folderPanel).toHaveCount(0);

  // 开启「设置 → 外观与阅读 → 工作区：文件夹面板跟随当前文档」并验证跨重启保存与跟随规则
  await button('设置').click();
  const followCheckbox = page.getByRole('checkbox', { name: '文件夹面板跟随当前文档' });
  await expect(followCheckbox).toBeVisible();
  await expect(followCheckbox).not.toBeChecked();
  await followCheckbox.check();
  await button('关闭设置').click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('test-state'))?.data.preferences?.folderFollowActiveDocument)).toBe(true);

  // 跟随进入子目录并读取下一页。上一级保留在父目录，当前文档保持打开。
  await page.locator('#activity-folder').click();
  await expect(tree).toBeVisible();
  await tab('nested.md').click();
  const subTree = folderPanel.getByRole('tree', { name: 'sub' });
  await expect(subTree.locator('[data-tree-id="nested.md"]')).toHaveAttribute('aria-current', 'true');
  const upFolder = button('上一级', folderPanel);
  await upFolder.click();
  await expect(subDirItem).toHaveAttribute('aria-selected', 'true');
  await expect(tab('nested.md')).toHaveAttribute('aria-selected', 'true');
  await button('收起文件夹面板', folderPanel).click();
  await page.locator('#activity-folder').click();
  await expect(tree).toBeVisible();
  await upFolder.click();
  await expect(folderPanel.getByRole('tree', { name: 'C:' })).toBeVisible();
  await expect(upFolder).toBeDisabled();

  // 最窄侧栏仍可打开紧凑菜单，并手动跳回当前文档目录。
  const folderActions = button('更多文件夹操作', folderPanel);
  const folderMenu = folderPanel.getByRole('group', { name: '更多文件夹操作' });
  const openActiveFolder = button('当前文档目录', folderMenu);
  const folderResize = folderPanel.getByRole('separator', { name: '调整文件夹面板宽度' });
  await folderResize.press('Home');
  await folderResize.press('Shift+ArrowLeft');
  await folderResize.press('Shift+ArrowLeft');
  await expect(folderResize).toHaveAttribute('aria-valuenow', await folderResize.getAttribute('aria-valuemin'));
  await folderActions.click();
  await expect(openActiveFolder).toBeInViewport({ ratio: 1 });
  assert.equal(await openActiveFolder.evaluate(item => {
    const range = document.createRange();
    range.selectNodeContents(item);
    return range.getClientRects().length;
  }), 1, 'folder menu label must fit on one line');
  assert.ok((await folderMenu.boundingBox()).height <= 108, 'folder menu should fit four compact rows');
  await openActiveFolder.click();
  await expect(subTree).toBeVisible();

  // 跟随到不同目录，同目录切换仅定位。
  await openIn('', folderOtherPdfPath);
  await expect(folderPanel.getByRole('tree', { name: 'other-dir' })).toBeVisible();
  await expect(folderPanel.locator('[data-tree-id="second.pdf"]')).toHaveAttribute('aria-current', 'true');

  // 同目录切换（second.pdf -> second-notes.md）只更新高亮，不触发额外的 open_document_parent_folder
  await openIn('', folderOtherMdPath);
  await expect(tab('second-notes.md')).toBeVisible();
  const parentCallsBeforeSameDir = await page.evaluate(() => window.qa.folderParentCalls.length);
  await tab('second.pdf').click();
  await expect(folderPanel.locator('[data-tree-id="second.pdf"]')).toHaveAttribute('aria-current', 'true');
  assert.equal(await page.evaluate(() => window.qa.folderParentCalls.length), parentCallsBeforeSameDir);

  // 选择其他目录优先。收起时暂停跟随，重开后跟随最新文档，较早请求无法覆盖结果。
  await page.evaluate(() => { window.qa.folderPick = 'C:/fixtures'; });
  await folderActions.click();
  await button('切换文件夹…', folderMenu).click();
  await expect(tree).toBeVisible();
  await button('收起文件夹面板', folderPanel).click();
  await expect(folderPanel).toHaveCount(0);
  const parentCallsWhileHidden = await page.evaluate(() => window.qa.folderParentCalls.length);
  await tab('nested.md').click();
  await expect(tab('nested.md')).toHaveAttribute('aria-selected', 'true');
  assert.equal(await page.evaluate(() => window.qa.folderParentCalls.length), parentCallsWhileHidden);
  await page.evaluate(path => { window.qa.holdDocumentFolder = path; }, folderSubMdPath);
  await page.locator('#activity-folder').click();
  await expect.poll(() => page.evaluate(() => typeof window.qa.releaseDocumentFolder)).toBe('function');
  await tab('paper.pdf').click();
  await expect(paperTreeItem).toHaveAttribute('aria-selected', 'true');
  await page.evaluate(() => { window.qa.holdDocumentFolder = null; window.qa.releaseDocumentFolder(); });
  await expect(tree).toBeVisible();

  // 窄窗下切换为覆盖式抽屉，菜单可用且打开树中文档后自动收起抽屉。
  await page.setViewportSize({ width: 900, height: 700 });
  await expect(folderPanel).toHaveClass(/folder-drawer/);
  await folderActions.click();
  await expect(openActiveFolder).toBeInViewport();
  await page.keyboard.press('Escape');
  await folderPanel.locator('[data-tree-id="notes.md"]').click();
  await expect(tab('notes.md')).toBeVisible();
  await expect(folderPanel).toHaveCount(0);

  // 批次 6 · 联合验收：树打开 PDF -> 完成选区翻译 -> 切根期间保护已开文档与译文会话 -> 多尺寸/主题/密度与重启恢复
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.evaluate(() => {
    localStorage.removeItem('test-state');
    localStorage.removeItem('test-cache');
    localStorage.removeItem('test-translation-config');
  });
  await page.reload();
  await page.evaluate(() => {
    window.qa.translations = [];
    window.qa.fullTranslations = [];
    window.qa.folderPick = 'C:/fixtures';
  });

  // 通过目录树打开 fixtures 中的 paper.pdf
  await page.locator('#activity-folder').click();
  await expect(folderPanel).toBeVisible();
  await button('打开文件夹…', folderPanel).click();
  await expect(folderPanel.getByRole('tree', { name: 'fixtures' })).toBeVisible();
  await folderPanel.locator('[data-tree-id="paper.pdf"]').click();
  await expect(tab('paper.pdf')).toBeVisible();
  const jointFrame = page.frameLocator('iframe[title="PDF · paper.pdf"]');
  await expect(jointFrame.locator('.textLayer span[dir]').first()).toBeVisible();

  // 选区翻译（真实 PDF.js 选区 -> 打开译文栏并确认选区同步后按快捷键触发流式翻译并完成）
  await button('译文').click();
  await selection(0, jointFrame);
  await expect(button('翻译选区')).toBeEnabled();
  await page.keyboard.press('Control+Shift+Enter');
  await expect.poll(() => page.evaluate(() => window.qa.translations.length)).toBe(1);
  await page.evaluate(() => window.qa.translations[0].finish());
  await expect(page.getByRole('complementary', { name: '翻译面板' })).toContainText('Translated source');

  // 切换根目录到 C:/other-dir，验证已打开的 paper.pdf 与译文会话保持完好
  await page.evaluate(() => { window.qa.folderPick = 'C:/other-dir'; });
  await button('文件').click();
  await button('打开文件夹…').click();
  await expect(folderPanel.getByRole('tree', { name: 'other-dir' })).toBeVisible();
  await expect(tab('paper.pdf')).toBeVisible();
  await expect(page.getByRole('complementary', { name: '翻译面板' })).toContainText('Translated source');

  // 覆盖 1600 / 1280 / 900 / 720 宽度、浅色/深色与标准/紧凑密度下的文件夹面板与无水平溢出
  for (const [width, height, expectDrawer] of [
    [1600, 900, false],
    [1280, 860, false],
    [900, 700, true],
    [720, 520, true],
  ]) {
    await page.setViewportSize({ width, height });
    await expect(folderPanel).toBeVisible();
    if (expectDrawer) await expect(folderPanel).toHaveClass(/folder-drawer/);
    else await expect(folderPanel).not.toHaveClass(/folder-drawer/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, `horizontal overflow at ${width}x${height}`);
  }
  await page.setViewportSize({ width: 1280, height: 860 });
  await changeTheme('dark');
  await page.keyboard.press('Control+,');
  await page.getByRole('radio', { name: '紧凑', exact: true }).check();
  await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
  await button('关闭设置').click();
  await expect(folderPanel).toBeVisible();
  await changeTheme('light');
  await page.keyboard.press('Control+,');
  await page.getByRole('radio', { name: '标准', exact: true }).check();
  await expect(page.locator('html')).toHaveAttribute('data-density', 'standard');
  await button('关闭设置').click();

  // 刷新重启后，通过树打开的普通文档 paper.pdf 按工作区持久化正常恢复
  await expect.poll(() => page.evaluate(() =>
    (JSON.parse(localStorage.getItem('test-state'))?.data.workspace?.resources ?? []).some(item => item.path === 'C:/fixtures/paper.pdf'),
  )).toBe(true);
  await page.reload();
  await expect(tab('paper.pdf')).toBeVisible();

  assert.deepEqual(errors, []);
  console.log('Three-column workspace, AI, folder explorer, and joint Batch 6 browser regressions passed.');
} finally {
  await browser.close();
  await server.close();
}
