import {test} from 'node:test';import assert from 'node:assert/strict';
import {adjacentTabId,shortcutTabId} from '../src/reader/tabs.ts';
import {displayPath} from '../src/ui/display-path.ts';
import {defaultWorkspace,documentsToRestore,move,readWorkspace,singleTranslation} from '../src/workspace/layout.ts';
import {documentKind,isDocumentKind} from '../src/workspace/document-kind.ts';
import {build} from 'esbuild';import {pathToFileURL} from 'node:url';import {resolve} from 'node:path';
await build({entryPoints:['src/local/repository.ts'],outfile:'.local/workspace-repository.mjs',bundle:true,platform:'node',format:'esm',packages:'external'});
const {LocalRepository,DEFAULT_READER_PREFERENCES,validate}=await import(pathToFileURL(resolve('.local/workspace-repository.mjs')));
await build({entryPoints:['src/chat/context.ts'],outfile:'.local/workspace-chat-context.mjs',bundle:true,platform:'node',format:'esm',packages:'external'});
const {planChatContext}=await import(pathToFileURL(resolve('.local/workspace-chat-context.mjs')));
await build({entryPoints:['src/chat/model.ts'],outfile:'.local/workspace-chat-model.mjs',bundle:true,platform:'node',format:'esm',packages:'external'});
const {validateConversation}=await import(pathToFileURL(resolve('.local/workspace-chat-model.mjs')));
await build({entryPoints:['src/ai/presets.ts'],outfile:'.local/workspace-ai-presets.mjs',bundle:true,platform:'node',format:'esm',packages:'external'});
const {suggestV1BaseUrl}=await import(pathToFileURL(resolve('.local/workspace-ai-presets.mjs')));
await build({entryPoints:['src/chat/reasoning.ts'],outfile:'.local/workspace-chat-reasoning.mjs',bundle:true,platform:'node',format:'esm',packages:'external'});
const {availableReasoningEfforts,supportsReasoningEffort}=await import(pathToFileURL(resolve('.local/workspace-chat-reasoning.mjs')));
test('closing a background document keeps the active tab and closing active chooses the right then left neighbor',()=>{assert.equal(adjacentTabId(['a','b','c'],'a','c'),'c');assert.equal(adjacentTabId(['a','b','c'],'b','b'),'c');assert.equal(adjacentTabId(['a','b','c'],'c','c'),'b');assert.equal(adjacentTabId(['a'],'a','a'),'');});
test('browser-style tab shortcuts wrap in both directions and number shortcuts select the expected document', () => {
  const tabs = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  assert.equal(shortcutTabId(tabs, 'ten', 'Tab'), 'one');
  assert.equal(shortcutTabId(tabs, 'one', 'Tab', true), 'ten');
  for (const [index, tab] of tabs.slice(0, 8).entries()) {
    assert.equal(shortcutTabId(tabs, 'ten', String(index + 1)), tab);
  }
  assert.equal(shortcutTabId(tabs, 'one', '9'), 'ten');
  assert.equal(shortcutTabId(tabs.slice(0, 2), 'one', '8'), 'one');
  assert.equal(shortcutTabId([], '', 'Tab'), '');
});
test('old version-one reading state remains readable and preference writes do not overwrite recents/layout',async()=>{const layout={left:true,right:false,reading:false,floating:false,leftWidth:220,rightWidth:340,theme:'light'};let record={version:1,revision:5,data:{version:1,layout,recents:[{fingerprint:'a'.repeat(64),name:'a.pdf',path:'a.pdf',page:2,zoom:'auto',time:'now'}]}};const repo=new LocalRepository({read:async kind=>kind==='state'?structuredClone(record):{version:1,revision:0,data:null},write:async(kind,document,revision,data)=>{assert.equal(revision,record.revision);record={version:1,revision:revision+1,data};return structuredClone(record);},recover:async()=>''});await repo.init();const preferences={...DEFAULT_READER_PREFERENCES,defaultZoom:'page-width',showMetadata:true};await repo.savePreferences(preferences);assert.deepEqual(record.data.layout,{...layout,accent:'blue',palette:'neutral',density:'standard'});assert.equal(record.data.recents[0].page,2);assert.deepEqual(record.data.preferences,preferences);assert.throws(()=>validate('state',{...record.data,preferences:{...preferences,defaultZoom:'invalid'}}));});

test('unknown appearance fields fall back individually while reading and workspace state survive', () => {
  const workspace = { ...defaultWorkspace(), rightShare: 0.42 };
  const layout = { left: true, reading: false, leftWidth: 230, rightWidth: 340, theme: 'dark', accent: 'teal', palette: 'removed', density: 'compact' };
  const book = validate('state', { version: 1, layout, recents: [], workspace });
  assert.deepEqual(book.layout, { ...layout, palette: 'neutral' });
  assert.deepEqual(book.workspace, workspace);
  const changed = validate('state', { ...book, layout: { ...layout, theme: 2, accent: null, palette: 'mist', density: 'future' } });
  assert.deepEqual(changed.layout, { ...layout, theme: 'system', accent: 'blue', palette: 'mist', density: 'standard' });
});

test('older layouts keep the focused translation and fill the vacated tab selection', () => {
  const resources = [
    { id: 'old', kind: 'translation', name: '译文', source: 'upper' },
    { id: 'note', kind: 'markdown', name: '笔记.md', path: '笔记.md' },
    { id: 'focused', kind: 'translation', name: '译文', source: 'lower' },
  ];
  let layout = move(defaultWorkspace(), 'note', 'lower');
  layout = move(layout, 'old', 'lower');
  layout = move(layout, 'focused', 'right');
  const restored = singleTranslation({ ...layout, version: 1, resources });
  assert.deepEqual(restored.resources, resources.slice(1));
  assert.deepEqual(restored.order.lower, ['note']);
  assert.equal(restored.selected.lower, 'note');
  assert.equal(restored.selected.right, 'focused');
  assert.equal(restored.focus, 'right');
});

test('older preferences gain the default interface size and scrolling mode and preserve their translation size', () => {
  const { uiFontSize, scrollbarMode, ...older } = DEFAULT_READER_PREFERENCES;
  const layout = { left: false, right: false, reading: false, floating: false, leftWidth: 220, rightWidth: 340, theme: 'light' };
  const migrated = validate('state', { version: 1, layout, recents: [], preferences: { ...older, translationFontSize: 18 } });
  assert.equal(migrated.preferences.uiFontSize, uiFontSize);
  assert.equal(migrated.preferences.scrollbarMode, scrollbarMode);
  assert.equal(migrated.preferences.translationFontSize, 18);
  assert.equal(validate('state', { ...migrated, preferences: { ...migrated.preferences, scrollbarMode: 'hidden' } }).preferences.scrollbarMode, 'hidden');
});

test('session restore reads the focused visible file first without rearranging tabs', () => {
  const resources = [
    { id: 'hidden', kind: 'pdf', name: 'large.pdf', path: 'large.pdf' },
    { id: 'upper', kind: 'pdf', name: 'paper.pdf', path: 'paper.pdf' },
    { id: 'right', kind: 'markdown', name: 'notes.md', path: 'notes.md' },
    { id: 'chat', kind: 'chat', name: 'AI' },
  ];
  let workspace = move(defaultWorkspace(), 'hidden', 'upper');
  workspace = move(workspace, 'upper', 'upper');
  workspace = move(workspace, 'right', 'right');
  workspace = move(workspace, 'chat', 'lower');
  const saved = { ...workspace, version: 1, focus: 'right', resources };
  const { visible, background } = documentsToRestore(saved);
  assert.deepEqual(visible.map(file => file.id), ['right', 'upper']);
  assert.deepEqual(background.map(file => file.id), ['hidden']);
  assert.deepEqual(saved.order.upper, ['hidden', 'upper']);
});

test('legacy chat settings retain their model and history and acquire local settings and commands', () => {
  const preferences = { provider: 'anthropic', models: { openai: 'gpt', anthropic: 'claude' }, prompt: 'zh' };
  const conversations = [{ id: 'chat-1', updated: 'now', turns: [{
    id: 'turn-1', prompt: 'Short question', materials: [], provider: 'anthropic', model: 'claude', text: 'Reply', state: 'complete',
  }] }];
  const migrated = validate('chat', { version: 1, preferences, conversations });
  assert.equal(migrated.preferences.provider, preferences.provider);
  assert.equal(migrated.preferences.models.anthropic, preferences.models.anthropic);
  assert.equal(migrated.preferences.ollamaPort, 11434);
  assert.equal(migrated.preferences.sendShortcut, 'enter');
  assert.ok(migrated.preferences.commands.some(command => command.name === '总结'));
  assert.deepEqual(migrated.conversations, conversations);
});

test('long context preserves the current question and most recent complete turns', () => {
  const current = { provider: 'openai', prompt: 'latest question', materials: [], text: '' };
  const history = Array.from({ length: 105 }, (_, index) => ({ ...current, prompt: `question ${index}`, text: `reply ${index}`, state: 'complete' }));
  const context = planChatContext([...history, { ...current, state: 'stopped' }], current, false);
  assert.equal(context.messages.length, 161);
  assert.deepEqual(context.usage, { sent: 80, omittedForSize: 25, omittedForRoute: 0, sharedAcrossRoutes: 0 });
  assert.deepEqual(context.messages[0], { role: 'user', text: 'question 25' });
  assert.deepEqual(context.messages.at(-1), { role: 'user', text: current.prompt });
  const oversized = { ...current, text: '文'.repeat(64000), state: 'complete' };
  assert.deepEqual(planChatContext([history[0], oversized], current, false).messages, [{ role: 'user', text: current.prompt }]);
  assert.equal(planChatContext([], { ...current, prompt: '文'.repeat(64001) }, false), null);
});

test('a different service route does not receive historical excerpts unless explicitly included', () => {
  const material = { id: 'a'.repeat(36), text: 'private excerpt', name: 'private.md', source: { path: 'D:/private/private.md' } };
  const same = { provider: 'compatible', apiProfileId: 'p', apiProfileRoute: 'new', prompt: 'same', text: 'reply', state: 'complete', materials: [] };
  const other = { ...same, apiProfileRoute: 'old', prompt: 'foreign question', materials: [material] };
  const current = { ...same, prompt: 'latest', materials: [] };
  const excluded = planChatContext([same, other], current, false);
  assert.equal(excluded.usage.omittedForRoute, 1);
  assert.ok(!JSON.stringify(excluded.messages).includes(material.text));
  const allowed = planChatContext([same, other], current, true);
  assert.equal(allowed.usage.sharedAcrossRoutes, 1);
  assert.ok(JSON.stringify(allowed.messages).includes(material.text));
  assert.ok(!JSON.stringify(allowed.messages).includes(material.source.path));
});

test('displayPath strips Windows verbatim prefixes while preserving standard and UNC paths', () => {
  assert.equal(displayPath('\\\\?\\D:\\Papers\\note.md'), 'D:\\Papers\\note.md');
  assert.equal(displayPath('\\\\?\\UNC\\server\\share\\paper.pdf'), '\\\\server\\share\\paper.pdf');
  assert.equal(displayPath('D:\\Papers\\note.md'), 'D:\\Papers\\note.md');
  assert.equal(displayPath(''), '');
});

test('documentKind classifies all six document categories case-insensitively', () => {
  assert.equal(documentKind('paper.PDF'), 'pdf');
  assert.equal(documentKind('notes.md'), 'markdown');
  assert.equal(documentKind('notes.MARKDOWN'), 'markdown');
  assert.equal(documentKind('readme.txt'), 'txt');
  for (const name of ['a.png', 'b.JPG', 'c.jpeg', 'd.webp', 'e.gif', 'f.bmp', 'g.ico', 'h.svg', 'i.avif', 'j.tif', 'k.TIFF', 'l.heic', 'm.heif']) {
    assert.equal(documentKind(name), 'image', name);
  }
  for (const name of ['a.xlsx', 'b.xlsm', 'c.xls', 'd.ods', 'e.CSV', 'f.tsv']) {
    assert.equal(documentKind(name), 'sheet', name);
  }
  for (const name of ['a.docx', 'b.DOC', 'c.rtf', 'd.odt']) {
    assert.equal(documentKind(name), 'word', name);
  }
  assert.equal(documentKind('archive.zip'), undefined);
  assert.equal(isDocumentKind('image'), true);
  assert.equal(isDocumentKind('sheet'), true);
  assert.equal(isDocumentKind('word'), true);
  assert.equal(isDocumentKind('unknown'), false);
});

test('readWorkspace accepts image, sheet and word resources across all three columns', () => {
  const idImg = '11111111-1111-1111-1111-111111111111';
  const idSheet = '22222222-2222-2222-2222-222222222222';
  const idWord = '33333333-3333-3333-3333-333333333333';
  let layout = move(defaultWorkspace(), idImg, 'upper');
  layout = move(layout, idSheet, 'lower');
  layout = move(layout, idWord, 'right');
  const saved = {
    ...layout,
    version: 1,
    resources: [
      { id: idImg, kind: 'image', name: 'fig.png', path: 'D:/fig.png' },
      { id: idSheet, kind: 'sheet', name: 'data.xlsx', path: 'D:/data.xlsx' },
      { id: idWord, kind: 'word', name: 'paper.docx', path: 'D:/paper.docx' },
    ],
  };
  const restored = readWorkspace(saved);
  assert.ok(restored);
  assert.deepEqual(restored.resources.map(r => r.kind), ['image', 'sheet', 'word']);
});

test('chat conversation validation stays backwards compatible and isolates unified aiProviderId routes', () => {
  const legacyTurn = {
    id: 'turn-legacy',
    prompt: 'old question',
    materials: [],
    provider: 'compatible',
    model: 'deepseek-chat',
    text: 'old answer',
    state: 'complete',
    apiProfileId: 'legacy-1',
    apiProfileName: 'DeepSeek',
  };
  const unifiedTurn = {
    id: 'turn-unified',
    prompt: 'new question',
    materials: [],
    provider: 'compatible',
    aiProviderId: 'provider-a',
    apiProfileName: '中转站 A',
    model: 'deepseek-reasoner',
    text: 'formal answer',
    reasoning: 'step by step thinking',
    state: 'complete',
  };
  const validated = validateConversation({
    id: 'conv-1',
    updated: '2026-12-05T00:00:00Z',
    turns: [legacyTurn, unifiedTurn],
  });
  assert.equal(validated.turns.length, 2);
  assert.equal(validated.turns[1].reasoning, 'step by step thinking');

  const otherProviderTurn = { ...unifiedTurn, id: 'turn-b', aiProviderId: 'provider-b', prompt: 'ask B' };
  const plan = planChatContext([unifiedTurn], otherProviderTurn, false);
  assert.equal(plan.usage.omittedForRoute, 1);
  assert.equal(plan.usage.sent, 0);
});

test('suggestV1BaseUrl flags bare third-party relays while skipping official non-v1 endpoints', () => {
  assert.equal(suggestV1BaseUrl('https://relay.custom.test', 'openai-compatible'), 'https://relay.custom.test/v1');
  assert.equal(suggestV1BaseUrl('https://relay.custom.test/v1', 'openai-compatible'), null);
  assert.equal(suggestV1BaseUrl('https://api.deepseek.com', 'openai-compatible'), null);
  assert.equal(suggestV1BaseUrl('https://open.bigmodel.cn/api/paas/v4', 'openai-compatible'), null);
  assert.equal(suggestV1BaseUrl('https://ark.cn-beijing.volces.com/api/v3', 'openai-compatible'), null);
  assert.equal(suggestV1BaseUrl('https://relay.custom.test', 'anthropic'), null);
});

test('supportsReasoningEffort enforces strict official whitelist and Turn validates reasoningEffort', () => {
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' }, 'gpt-5-mini'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' }, 'gpt-5.1'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' }, 'gpt-5.3-codex'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' }, 'gpt-5.4-mini'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' }, 'gpt-5.4.1'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' }, 'gpt-6.2-sol'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' }, 'o3-mini'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' }, 'gpt-5-chat-latest'), false);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' }, 'gpt-5.2-chat-latest'), false);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' }, 'o3-deep-research'), false);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' }, 'o1-mini'), false);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', auth: 'bearer' }, 'gemini-2.5-pro'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', auth: 'bearer' }, 'gemini-2-5-pro'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', auth: 'bearer' }, 'gemini-3.1-pro-preview'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', auth: 'bearer' }, 'gemini-2.5-flash-native-audio-dialog'), false);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', auth: 'bearer' }, 'openai/gpt-5'), false);
  assert.equal(supportsReasoningEffort({ protocol: 'openai-compatible', baseUrl: 'https://api.deepseek.com', auth: 'bearer' }, 'deepseek-reasoner'), false);
  assert.equal(supportsReasoningEffort({ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', auth: 'anthropic' }, 'claude-sonnet-4-6'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', auth: 'anthropic' }, 'claude-4.6-sonnet-20260301'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', auth: 'anthropic' }, 'claude-sonnet-4-5-20250929'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', auth: 'anthropic' }, 'claude-3.7-sonnet-latest'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', auth: 'bearer' }, 'claude-sonnet-4-6'), false);
  assert.equal(supportsReasoningEffort({ protocol: 'ollama', baseUrl: 'http://127.0.0.1:11434', auth: 'none' }, 'gpt-oss:20b'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'ollama', baseUrl: 'http://127.0.0.1:11434', auth: 'none' }, 'gpt-oss.20b:latest'), true);
  assert.equal(supportsReasoningEffort({ protocol: 'ollama', baseUrl: 'http://127.0.0.1:11434', auth: 'none' }, 'qwen3:8b'), false);
  assert.deepEqual(
    availableReasoningEfforts({ protocol: 'chatgpt-oauth', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' }, 'gpt-5.4'),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    availableReasoningEfforts({ protocol: 'chatgpt-oauth', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' }, 'codex-custom-slug', ['medium', 'high']),
    ['medium', 'high'],
  );
  assert.deepEqual(
    availableReasoningEfforts({ protocol: 'chatgpt-oauth', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' }, 'gpt-5.4', []),
    [],
  );

  const ok = validateConversation({
    id: 'conv-effort',
    updated: '2026-12-06T00:00:00Z',
    turns: [{
      id: 'turn-e1',
      prompt: 'test',
      materials: [],
      provider: 'openai',
      model: 'gpt-5-mini',
      text: 'answer',
      reasoningEffort: 'high',
      state: 'complete',
    }],
  });
  assert.equal(ok.turns[0].reasoningEffort, 'high');
  assert.throws(() => validateConversation({
    id: 'conv-effort-bad',
    updated: '2026-12-06T00:00:00Z',
    turns: [{
      id: 'turn-e2',
      prompt: 'test',
      materials: [],
      provider: 'openai',
      model: 'gpt-5-mini',
      text: 'answer',
      reasoningEffort: 'off',
      state: 'complete',
    }],
  }));
});
