// PDFreader bridge for PDF.js 6.5.438. Upstream integration stays in this file.
import { PDFViewerApplication as app, PDFViewerApplicationOptions as options } from './viewer.mjs';
import { AnnotationEditorParamsType, AnnotationEditorType } from '../build/pdf.mjs';
import { expandLigatures, normalizeSelectionText } from './selection-text.mjs';
import { ExportState } from './export-state.mjs';
import { hasCommentDraft, commitCommentDraft } from './comment-tools.mjs';
import { copySelectionText, createSelectionMenu, hasTextSelection } from './selection-menu.mjs';
import { createPreciseSelection } from './precise-selection.mjs';
import { readCitationMetadata } from './citation-metadata.mjs';
import { createLinkPreview } from './link-preview.mjs';
import { createAnnotationWorkspace } from './annotation-workspace.mjs';

options.set('enableScripting', false);
await app.initializedPromise;

let documentId = '', activeDocument = null, selection = '', selectionRaw = '', selectionRects = [], selectionAnchor = '';
let zoomSelection = null, outline = [], outlineVersion = 0, sentOutlineVersion = -1, destinations = [], pageHasText = null;
let ledger = new ExportState(), queue = Promise.resolve(), scanSequence = 0, exporting = false, pendingEdit = false;
let hostToolbar = false, showSelectionToolbar = true, findResult = null, citationMetadata = null;
let nativeLayoutRequested = false, linkPreviewActive = false, firstPageRendered = false, pageRaster = null;
let highlightColor = '#FDE047', inkStyle = { color: '#23262b', width: 2, opacity: 1 }, thumbnailQueue = Promise.resolve();
let publishQueued = false, observeScheduled = false, scrollPending = false, scanDrag = null;
const snapshots = new Map();
const viewer = document.getElementById('viewer');
const post = data => parent.postMessage({ channel: 'pdfreader', documentId, ...data }, location.origin);
const editorManager = () => app.pdfViewer._layerProperties.annotationEditorUIManager;
const isActivePdf = () => Boolean(activeDocument && activeDocument === app.pdfDocument);
const storageHash = () => activeDocument?.annotationStorage.serializable.hash || '';
const editorParam = (type, value) => app.eventBus.dispatch('switchannotationeditorparams', { source: app, type, value });
const isEditableTarget = el => el instanceof Element && Boolean(el.closest('input, textarea, [contenteditable=true]'));

const controls = {
  highlight: 'editorHighlightButton', text: 'editorFreeTextButton', ink: 'editorInkButton',
  'first-page': 'firstPage', 'last-page': 'lastPage', 'rotate-left': 'pageRotateCcw',
  'cursor-select': 'cursorSelectTool', 'cursor-hand': 'cursorHandTool',
  'scroll-page': 'scrollPage', 'scroll-vertical': 'scrollVertical', 'scroll-horizontal': 'scrollHorizontal', 'scroll-wrapped': 'scrollWrapped',
  'spread-none': 'spreadNone', 'spread-odd': 'spreadOdd', 'spread-even': 'spreadEven', 'document-properties': 'documentProperties',
};
const selectionModes = [AnnotationEditorType.DISABLE, AnnotationEditorType.NONE, AnnotationEditorType.HIGHLIGHT, AnnotationEditorType.POPUP, AnnotationEditorType.COMMENT];
const findStatuses = ['found', 'not-found', 'wrapped', 'pending'];

const annotations = createAnnotationWorkspace(app, post, () => activeDocument, () => { pendingEdit = false; scheduleObserve(); });
app.eventBus.on('pdfreadercomment', ({ editor, edit }) => annotations.openComment(editor, edit));

const precise = createPreciseSelection(viewer, {
  enabled: () => hostToolbar && activeDocument && (app.pdfCursorTools?.activeTool ?? 0) === 0 && selectionModes.includes(app.pdfViewer.annotationEditorMode),
  requestNativeLayout: page => nativeLayoutRequested ? (post({ type: 'native-layout-request', page }), true) : false,
  onChange: () => updateSelection(),
  onFinish: (selected, point) => {
    if (app.pdfViewer.annotationEditorMode !== AnnotationEditorType.HIGHLIGHT) { selectionMenu.finish(selected, point); return; }
    try { addMarkup('highlight', 'pdfreader_drag', selected); }
    catch (error) { post({ type: 'error', message: error.message }); }
  },
});

const selectionMenu = createSelectionMenu(viewer, {
  run: (action, selected) => { void runSelectionAction(action, selected).catch(error => post({ type: 'error', message: error.message })); },
  autoShow: () => hostToolbar && showSelectionToolbar && isActivePdf() && app.pdfViewer.annotationEditorMode !== AnnotationEditorType.HIGHLIGHT,
  onDismissHostMenus: () => { if (activeDocument) post({ type: 'dismiss-menus' }); },
  preciseSelection: () => precise.current,
  preciseRects: selected => precise.clientRects(selected),
});

const linkPreview = createLinkPreview(viewer, app, {
  getDocument: () => isActivePdf() ? activeDocument : null,
  enabled: () => linkPreviewActive && !precise.tracking && !selection && (app.pdfCursorTools?.activeTool ?? 0) === 0 &&
    !app.pdfViewer.isInPresentationMode && [AnnotationEditorType.NONE, AnnotationEditorType.DISABLE].includes(app.pdfViewer.annotationEditorMode),
});

const textSize = document.getElementById('editorFreeTextFontSize');
const updateTextSize = () => { document.getElementById('pdfreader-text-size').value = textSize.value; };
textSize.addEventListener('input', updateTextSize);

const textBoxStyle = () => hostToolbar && editorManager()?.getMode() === AnnotationEditorType.FREETEXT ? editorManager().pdfreaderTextBoxStyle() : null;
function finishTextBox() {
  editorManager()?.pdfreaderFinishTextBox();
  app.eventBus.dispatch('switchannotationeditormode', { source: app, mode: AnnotationEditorType.NONE });
  scheduleObserve();
}

app.eventBus.on('annotationeditorparamschanged', () => { updateTextSize(); if (textBoxStyle()) { publish(); scheduleObserve(); } });
app.eventBus.on('annotationeditormodechanged', ({ mode }) => { if (mode !== AnnotationEditorType.FREETEXT && editorManager()) editorManager().pdfreaderTextPlacement = false; publish(); });
app.eventBus.on('pdfreadertextdismiss', finishTextBox);
for (const ev of ['cursortoolchanged', 'scrollmodechanged', 'spreadmodechanged', 'scalechanging']) app.eventBus.on(ev, publish);

function addMarkup(action, source, selected = precise.current) {
  const manager = editorManager();
  if (action === 'highlight') { manager?.unselectAll(); editorParam(AnnotationEditorParamsType.HIGHLIGHT_COLOR, highlightColor); }
  if (!manager?.addSelectionMarkup(action === 'highlight' ? undefined : action, source, selected?.groups)) {
    throw Error('无法标记这段文字，请重新选择已加载的 PDF 文字。');
  }
  if (selected) precise.clear();
  scheduleObserve();
}

function commentSelection(source, selected = precise.current) {
  const manager = hostToolbar ? annotations.prepare() : editorManager();
  if (!manager?.hasCommentManager()) throw Error('当前文档的注释工具尚未准备好');
  if (!selected && !hasTextSelection(window.getSelection(), viewer)) throw Error('请先在 PDF 中选中要注释的文字');
  const group = selected && { ...selected.groups[0], text: selected.text };
  if (!manager.commentSelection(source, group)) throw Error('无法在该选区添加注释，请先定位到选区所在页面。');
  if (selected) precise.clear();
}

async function runSelectionAction(action, selected = precise.current) {
  if (!isActivePdf()) return;
  if (action === 'copy') {
    await copySelectionText(selected ? expandLigatures(selected.text) : window.getSelection().toString());
    post({ type: 'selection-copied' });
  } else if (action === 'translate' || action === 'ask') {
    updateSelection(selected);
    if (selection) post({ type: `${action}-selection` });
  } else if (action === 'citation') post({ type: 'cite-document' });
  else if (action === 'comment') commentSelection('pdfreader_selection_toolbar', selected);
  else addMarkup(action, 'pdfreader_selection_toolbar', selected);
}

function state(includeOutline = true) {
  const mode = app.pdfViewer.annotationEditorMode;
  const annotationMode = mode === AnnotationEditorType.HIGHLIGHT ? 'highlight' : mode === AnnotationEditorType.FREETEXT ? 'text' : mode === AnnotationEditorType.INK ? 'ink' : null;
  const page = app.pdfViewer.currentPageNumber;
  const payload = {
    documentId, page, pages: activeDocument.numPages,
    selection, selectionRaw, selectionRects, selectionAnchor, pageHasText,
    zoom: String(app.pdfViewer.currentScaleValue || 'auto'), zoomPercent: Math.round(app.pdfViewer.currentScale * 100),
    outlineIndex: outline.reduce((cur, item) => item.page && item.page <= page && item.page >= (cur?.page ?? 0) ? item : cur, null)?.index,
    find: findResult, textBox: textBoxStyle(), annotationMode, highlightColor, inkStyle,
    cursor: app.pdfCursorTools?.activeTool === 1 ? 'hand' : 'select',
    scrollMode: app.pdfViewer.scrollMode, spreadMode: app.pdfViewer.spreadMode,
    annotationHistory: editorManager()?.pdfreaderHistory?.(),
    dirty: ledger.dirty || pendingEdit || hasCommentDraft(document), revision: ledger.revision,
  };
  if (includeOutline) payload.outline = outline;
  return payload;
}

function publishNow() {
  publishQueued = false;
  if (!isActivePdf()) return;
  const includeOutline = sentOutlineVersion !== outlineVersion;
  sentOutlineVersion = outlineVersion;
  post({ type: 'state', state: state(includeOutline) });
}
function publish() { if (isActivePdf() && !publishQueued) { publishQueued = true; queueMicrotask(publishNow); } }
function observe() {
  if (!isActivePdf()) return;
  const prev = ledger.revision;
  ledger.observe(storageHash());
  if (prev !== ledger.revision) publish();
}
function flush() {
  commitCommentDraft(document);
  editorManager()?.endCurrentEditing();
  pendingEdit = false;
  observe(); publish();
  return state();
}
function scheduleObserve() {
  if (observeScheduled) return;
  observeScheduled = true;
  setTimeout(() => {
    observeScheduled = false; observe();
    if (pendingEdit && !document.querySelector('.annotationEditorLayer [contenteditable="true"], .annotationLayer :is(input, textarea):focus')) pendingEdit = false;
    publish(); annotations.schedule();
  }, 0);
}

async function readPageText() {
  const sequence = ++scanSequence, pdf = activeDocument, id = documentId;
  if (!pdf) return;
  pageHasText = null; publish();
  try {
    const content = await (await pdf.getPage(app.pdfViewer.currentPageNumber)).getTextContent();
    if (sequence !== scanSequence || id !== documentId || pdf !== activeDocument) return;
    pageHasText = content.items.some(item => typeof item.str === 'string' && item.str.trim());
    publish();
  } catch {}
}

app.eventBus.on('pagechanging', ({ pageNumber }) => { precise.prepareNearby(pageNumber); publish(); void readPageText(); });
app.eventBus.on('pagerendered', ({ pageNumber, cssTransform, error }) => {
  if (!firstPageRendered && isActivePdf() && !cssTransform && !error && pageNumber === app.pdfViewer.currentPageNumber) {
    firstPageRendered = true; post({ type: 'first-page-rendered' });
  }
});
app.eventBus.on('pdfreaderbeforescalechange', () => {
  if (!isActivePdf()) return;
  selectionMenu.close();
  const current = document.getSelection();
  if (!hasTextSelection(current, viewer)) return;
  const start = nativeTextBoundary(current.anchorNode, current.anchorOffset);
  const end = nativeTextBoundary(current.focusNode, current.focusOffset);
  zoomSelection = start && end ? [start, end] : null;
});
app.eventBus.on('textlayerrendered', ({ pageNumber, error }) => {
  if (error) return;
  precise.pageRendered(pageNumber);
  if (zoomSelection?.some(([page]) => page === pageNumber)) restoreZoomSelection();
});
function updateFind({ source, state: findState, previous, matchesCount }) {
  if (!findResult || source.state?.findId !== findResult.requestId || !matchesCount) return;
  const status = findStatuses[findState] || findResult.status, { current, total } = matchesCount, backwards = previous ?? findResult.previous;
  if (status === findResult.status && current === findResult.current && total === findResult.total && backwards === findResult.previous) return;
  findResult = { ...findResult, status, current, total, previous: backwards };
  publish();
}
app.eventBus.on('updatefindcontrolstate', updateFind);
app.eventBus.on('updatefindmatchescount', updateFind);
app.eventBus.on('editingstateschanged', scheduleObserve);
document.getElementById('viewerContainer')?.addEventListener('scroll', () => {
  if (scrollPending || !selection) return;
  scrollPending = true; requestAnimationFrame(() => { scrollPending = false; publish(); });
});

const initializeStorage = app._initializeAnnotationStorageCallbacks.bind(app);
app._initializeAnnotationStorageCallbacks = pdf => {
  initializeStorage(pdf);
  const storage = pdf.annotationStorage, modified = storage.onSetModified, reset = storage.onResetModified;
  storage.onSetModified = () => { modified?.(); scheduleObserve(); };
  storage.onResetModified = () => { reset?.(); scheduleObserve(); };
};
app._hasChanges = () => ledger.dirty || pendingEdit || hasCommentDraft(document);
for (const ev of ['input', 'change', 'pointerup', 'keyup', 'close']) document.addEventListener(ev, scheduleObserve, true);
document.addEventListener('input', e => {
  if (e.target instanceof Element && e.target.closest('.annotationEditorLayer, .annotationLayer')) { pendingEdit = true; publish(); }
}, true);
for (const method of ['save', 'download', 'downloadOrSave']) {
  app[method] = async () => { if (activeDocument && !exporting) post({ type: 'export-requested' }); };
}

async function requestFile(file) {
  const id = documentId, bytes = new Uint8Array(await file.arrayBuffer());
  parent.postMessage({ channel: 'pdfreader', type: 'file-open-requested', documentId: id, filename: file.name, bytes }, location.origin, [bytes.buffer]);
}
window.addEventListener('drop', e => {
  const files = [...(e.dataTransfer?.files || [])];
  if (!files.length) return;
  e.preventDefault(); e.stopImmediatePropagation();
  void (async () => { for (const f of files) await requestFile(f); })().catch(err => post({ type: 'error', message: String(err) }));
}, true);
document.addEventListener('change', e => {
  if (e.target?.id !== 'fileInput') return;
  const file = e.target.files[0];
  e.stopImmediatePropagation();
  if (file) void requestFile(file).catch(err => post({ type: 'error', message: String(err) }));
}, true);

function nativeTextBoundary(node, offset) {
  const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  const page = Number(el?.closest('.textLayer')?.closest('.page')?.dataset.pageNumber);
  if (!page) return null;
  const textDivs = app.pdfViewer.getPageView(page - 1).textLayer?.highlighter?.textDivs;
  const index = textDivs?.findIndex(div => div.contains(node)) ?? -1;
  if (index === -1) return null;
  const prefix = document.createRange();
  prefix.selectNodeContents(textDivs[index]); prefix.setEnd(node, offset);
  return [page, index, prefix.toString().length];
}

function restoreZoomSelection() {
  const layers = zoomSelection.map(([page]) => app.pdfViewer.getPageView(page - 1).textLayer);
  if (layers.some(l => !l?.div.isConnected || l.div.hidden)) return;
  const points = zoomSelection.map(([, index, offset], i) => {
    const div = layers[i].highlighter?.textDivs?.[index];
    if (!div?.isConnected) return null;
    const walker = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (offset <= node.length) return [node, offset];
      offset -= node.length;
    }
    return null;
  });
  zoomSelection = null;
  if (points.every(Boolean)) document.getSelection().setBaseAndExtent(...points.flat());
  updateSelection();
}

function updateSelection(selected = precise.current) {
  const current = window.getSelection();
  selectionRaw = ''; selection = ''; selectionRects = []; selectionAnchor = '';
  if (selected) {
    selectionRaw = selected.text; selection = normalizeSelectionText(selectionRaw); selectionAnchor = selected.anchor;
    selectionRects = selected.groups.flatMap(g => g.boxes.map(box => ({ page: g.page, ...box })));
  } else if (current?.anchorNode && viewer.contains(current.anchorNode) && !current.isCollapsed) {
    selectionRaw = current.toString(); selection = normalizeSelectionText(selectionRaw);
    if (current.rangeCount === 1) {
      const r = current.getRangeAt(0);
      const start = nativeTextBoundary(r.startContainer, r.startOffset), end = nativeTextBoundary(r.endContainer, r.endOffset);
      if (start && end) selectionAnchor = JSON.stringify([start, end]);
    }
    const pages = [...viewer.querySelectorAll('.page')].map(el => ({ page: Number(el.dataset.pageNumber), box: el.getBoundingClientRect() }));
    for (let i = 0; i < current.rangeCount; i++) {
      for (const rect of current.getRangeAt(i).getClientRects()) {
        if (!rect.width || !rect.height) continue;
        for (const { page, box } of pages) {
          const left = Math.max(rect.left, box.left), top = Math.max(rect.top, box.top);
          const right = Math.min(rect.right, box.right), bottom = Math.min(rect.bottom, box.bottom);
          if (right > left && bottom > top) {
            selectionRects.push({ page, x: (left - box.left) / box.width, y: (top - box.top) / box.height, width: (right - left) / box.width, height: (bottom - top) / box.height });
          }
        }
      }
    }
  }
  if (!selection) selectionMenu.close();
  publish();
}

document.addEventListener('selectionchange', () => {
  if (precise.tracking) return;
  const hasSel = hasTextSelection(document.getSelection(), viewer);
  if (zoomSelection && !hasSel) return;
  zoomSelection = null;
  if (precise.current && hasSel) precise.clear(); else updateSelection();
});
viewer?.addEventListener('pointerdown', () => { if (zoomSelection) { zoomSelection = null; updateSelection(); } }, true);

function setZoom(value) {
  if (typeof value !== 'string' || !(['auto', 'page-fit', 'page-width', 'page-actual'].includes(value) || (/^\d+(\.\d+)?$/.test(value) && Number(value) > 0))) return false;
  app.pdfViewer.currentScaleValue = value;
  return true;
}

window.addEventListener('copy', e => {
  if (!precise.current || !e.clipboardData || isEditableTarget(e.target)) return;
  e.clipboardData.setData('text/plain', expandLigatures(precise.current.text));
  e.preventDefault(); e.stopPropagation();
}, true);

const immediateHandlers = {
  hello: () => post({ type: 'ready' }),
  theme: m => {
    if (!['light', 'dark'].includes(m.theme)) return;
    const ds = document.documentElement.dataset;
    ds.theme = m.theme; ds.accent = m.accent;
    ds.palette = ['neutral', 'paper', 'mist'].includes(m.palette) ? m.palette : 'neutral';
    ds.density = m.density === 'compact' ? 'compact' : 'standard';
    ds.scrollbarMode = ['auto-hide', 'always', 'hidden'].includes(m.scrollbarMode) ? m.scrollbarMode : 'auto-hide';
    if (Number.isInteger(m.uiFontSize) && m.uiFontSize >= 12 && m.uiFontSize <= 16) {
      document.documentElement.style.setProperty('--ui-font-size', m.uiFontSize + 'px');
    }
  },
  'selection-toolbar': m => { showSelectionToolbar = m.enabled === true; if (!showSelectionToolbar) selectionMenu.close(); },
  'link-preview-active': m => { linkPreviewActive = m.enabled === true; if (!linkPreviewActive) linkPreview.close(); },
  'host-ui': m => {
    hostToolbar = m.enabled === true;
    app.secondaryToolbar?.close();
    if (hostToolbar) app.findBar?.close();
    document.documentElement.classList.toggle('pdfreader-host-toolbar', hostToolbar);
    window.dispatchEvent(new Event('resize'));
  },
};

const docImmediateHandlers = {
  'cancel-page-raster': m => { if (pageRaster?.id === m.ocrId) { pageRaster.cancelled = true; pageRaster.render?.cancel(); } },
  'native-layout': m => precise.setNativeLayout(m.page, m.layout),
  'dismiss-link-preview': () => linkPreview.close(),
  'dismiss-selection-menu': () => { selectionMenu.close(); linkPreview.close(); },
  thumbnail: m => {
    const pdf = activeDocument;
    const respond = result => post({ type: 'reply', documentId: m.documentId, requestId: m.requestId, result });
    thumbnailQueue = thumbnailQueue.catch(() => {}).then(async () => {
      if (!pdf || pdf !== activeDocument || documentId !== m.documentId) { respond(null); return; }
      const page = await pdf.getPage(m.page);
      const orig = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 144 / Math.max(orig.width, orig.height) });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
      await page.render({ canvas, viewport, annotationMode: 0, background: '#ffffff' }).promise;
      const result = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      canvas.width = canvas.height = 0;
      respond(result);
    }).catch(() => respond(null));
  },
  'close-find': () => {
    if (!hostToolbar || !isActivePdf() || !findResult) return;
    findResult = null; app.eventBus.dispatch('findbarclose', { source: app }); publish();
  },
  find: m => {
    if (!hostToolbar || !isActivePdf()) return;
    const { findId, query, options: opts } = m;
    if (typeof findId !== 'string' || typeof query !== 'string' || !opts) return;
    findResult = { requestId: findId, status: 'pending', current: 0, total: 0, previous: false };
    app.eventBus.dispatch('find', {
      source: app, findId, query, type: m.again ? 'again' : '', findPrevious: m.previous === true,
      highlightAll: opts.highlightAll === true, caseSensitive: opts.caseSensitive === true,
      entireWord: opts.entireWord === true, matchDiacritics: opts.matchDiacritics === true,
    });
  },
};

function handleAction(action) {
  const direct = {
    previous: () => { app.pdfViewer.currentPageNumber = Math.max(1, app.pdfViewer.currentPageNumber - 1); },
    next: () => { app.pdfViewer.currentPageNumber = Math.min(activeDocument.numPages, app.pdfViewer.currentPageNumber + 1); },
    'zoom-in': () => app.zoomIn(), 'zoom-out': () => app.zoomOut(), 'zoom-reset': () => app.zoomReset(),
    rotate: () => app.rotatePages(90), print: () => app.triggerPrinting(),
    select: finishTextBox, 'finish-text-box': finishTextBox,
    thumbnails: () => app.viewsManager?.switchView(1, true), 'hide-navigation': () => app.viewsManager?.close(),
    'toggle-highlight': () => {
      const enabled = app.pdfViewer.annotationEditorMode !== AnnotationEditorType.HIGHLIGHT;
      finishTextBox();
      if (enabled) {
        document.getElementById(controls['cursor-select'])?.click();
        editorManager()?.unselectAll();
        editorParam(AnnotationEditorParamsType.HIGHLIGHT_COLOR, highlightColor);
        app.eventBus.dispatch('switchannotationeditormode', { source: app, mode: AnnotationEditorType.HIGHLIGHT });
      }
    },
  };
  if (direct[action]) { direct[action](); return; }
  if (hostToolbar && action === 'text') {
    const manager = editorManager();
    if (!manager) throw Error('当前文档的文本框工具尚未准备好。');
    manager.pdfreaderFinishTextBox(); manager.unselectAll(); manager.pdfreaderTextPlacement = true;
    selectionMenu.close();
    app.eventBus.dispatch('switchannotationeditormode', { source: app, mode: AnnotationEditorType.FREETEXT });
  } else if (action === 'undo' || action === 'redo') {
    editorManager()?.[action](); scheduleObserve();
  } else if (action === 'underline' || action === 'strikeout' || (action === 'highlight' && (precise.current || hasTextSelection(window.getSelection(), viewer)))) {
    addMarkup(action, 'pdfreader_toolbar');
  } else {
    const control = document.getElementById(controls[action]);
    if (!control) throw Error('此工具暂不可用');
    control.click();
  }
}

const queuedHandlers = {
  open: async (m, reply) => {
    delete app._annotationStorageModified;
    await app.open(typeof m.url === 'string' && m.url
      ? { url: m.url, filename: m.filename, rangeChunkSize: 262144, disableAutoFetch: true, disableStream: false }
      : { data: m.bytes, filename: m.filename });
    if (m.documentId !== documentId) return;
    activeDocument = app.pdfDocument;
    precise.setDocument(activeDocument);
    ledger = new ExportState(storageHash());
    const entries = await activeDocument.getOutline();
    if (m.documentId !== documentId) return;
    const flatten = (items, level = 0) => {
      for (const item of items || []) {
        const index = destinations.length;
        destinations.push(item.dest); outline.push({ title: item.title, index, level });
        flatten(item.items, level + 1);
      }
    };
    flatten(entries); outlineVersion++; publishNow(); reply(state(true)); void readPageText();
    const pdf = activeDocument, resolved = outline;
    void Promise.all(resolved.map(async item => {
      try {
        const src = destinations[item.index], dest = typeof src === 'string' ? await pdf.getDestination(src) : src, ref = dest?.[0];
        if (Number.isInteger(ref)) item.page = ref + 1;
        else if (ref && typeof ref === 'object') item.page = await pdf.getPageIndex(ref) + 1;
      } catch {}
    })).then(() => { if (activeDocument === pdf) { outlineVersion++; publish(); } });
  },
  outline: m => { const dest = destinations[m.index]; if (dest) void app.pdfLinkService.goToDestination(dest); },
  'page-text': async (m, reply) => {
    const text = await (await activeDocument.getPage(m.page)).getTextContent();
    reply(text.items.map(i => typeof i.str === 'string' ? i.str + (i.hasEOL ? '\n' : ' ') : '').join('').trim());
  },
  'page-raster': async (m, reply) => {
    const job = pageRaster = { id: m.ocrId, render: null, cancelled: false };
    try {
      const page = await activeDocument.getPage(m.page);
      if (job.cancelled || documentId !== m.documentId) throw Error('识别已取消');
      const orig = page.getViewport({ scale: 1, rotation: app.pdfViewer.pagesRotation + page.rotate });
      const dim = Math.min(2800, Number(m.maxDimension));
      if (!Number.isSafeInteger(dim) || dim < 100) throw Error('OCR 图像尺寸无效');
      const viewport = page.getViewport({ scale: dim / Math.max(orig.width, orig.height), rotation: orig.rotation });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width)); canvas.height = Math.max(1, Math.floor(viewport.height));
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      job.render = page.render({ canvas, canvasContext: ctx, viewport, annotationMode: 0, background: '#ffffff' });
      await job.render.promise;
      const { width, height } = canvas, rgba = ctx.getImageData(0, 0, width, height).data;
      canvas.width = canvas.height = 0;
      const pixels = new Uint8Array(width * height);
      for (let i = 0, o = 0; i < pixels.length; i++, o += 4) pixels[i] = (rgba[o] * 77 + rgba[o + 1] * 150 + rgba[o + 2] * 29) >> 8;
      if (!job.cancelled && m.documentId === documentId) reply({ pixels, width, height }, [pixels.buffer]);
      else throw Error('识别已取消');
    } finally { pageRaster = null; }
  },
  'locate-source': (m, reply) => {
    const { page, position } = m, view = app.pdfViewer.getPageView(page - 1);
    if (!view) throw Error('此来源页已不可用。');
    const pinpoint = position && [position.x, position.y].every(v => Number.isFinite(v) && v >= 0 && v <= 1);
    if (pinpoint) {
      const { viewport } = view, [x, y] = viewport.convertToPdfPoint(position.x * viewport.width, position.y * viewport.height);
      app.pdfViewer.scrollPageIntoView({ pageNumber: page, destArray: [null, { name: 'XYZ' }, x, y, null], ignoreDestinationZoom: true });
    } else app.pdfViewer.scrollPageIntoView({ pageNumber: page });
    const marker = document.createElement('div');
    marker.className = pinpoint ? 'pdfreader-annotation-location pdfreader-source-point' : 'pdfreader-annotation-location pdfreader-source-page';
    if (pinpoint) { marker.style.left = position.x * 100 + '%'; marker.style.top = position.y * 100 + '%'; }
    view.div.append(marker); setTimeout(() => marker.remove(), 1400);
    reply();
  },
  'citation-metadata': async (m, reply) => {
    citationMetadata ??= readCitationMetadata(activeDocument).catch(err => { if (m.documentId === documentId) citationMetadata = null; throw err; });
    const metadata = await citationMetadata;
    if (m.documentId === documentId) reply(metadata);
  },
  action: (m, reply) => { handleAction(m.action); publish(); reply(state()); },
  zoom: (m, reply) => {
    if (m.step === 1 || m.step === -1) app.pdfViewer.currentScaleValue = (Math.round(app.pdfViewer.currentScale * 100) + m.step) / 100;
    else if (!setZoom(m.value)) throw Error('缩放比例无效');
    publish(); reply(state());
  },
  restore: async (m, reply) => {
    await app.pdfViewer.firstPagePromise;
    if (!app.isInitialViewSet) await new Promise((resolve, reject) => {
      const done = () => { clearTimeout(timer); app.eventBus.off('documentinit', done); resolve(); };
      const timer = setTimeout(() => { app.eventBus.off('documentinit', done); reject(Error('阅读器初始视图尚未就绪')); }, 10000);
      app.eventBus.on('documentinit', done);
    });
    if (m.documentId !== documentId) return;
    const page = Number(m.page);
    if (!Number.isSafeInteger(page) || page < 1 || page > activeDocument.numPages) throw Error('恢复页码无效');
    setZoom(m.zoom); app.pdfViewer.currentPageNumber = page; publish(); reply(state());
  },
  'comment-selection': (_m, reply) => { commentSelection('pdfreader_toolbar'); reply(true); },
  'show-comments': (m, reply) => { annotations.show(m.reveal !== false); reply(true); },
  'highlight-color': (m, reply) => {
    if (typeof m.color === 'string' && /^#[0-9a-f]{6}$/i.test(m.color)) {
      highlightColor = m.color; editorManager()?.unselectAll();
      editorParam(AnnotationEditorParamsType.HIGHLIGHT_COLOR, highlightColor); publish();
    }
    reply();
  },
  'ink-style': (m, reply) => {
    const { color, width, opacity } = m.style ?? {};
    if (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) && Number.isInteger(width) && width >= 1 && width <= 12 && Number.isFinite(opacity) && opacity >= .2 && opacity <= 1) {
      inkStyle = { color, width, opacity };
      editorParam(AnnotationEditorParamsType.INK_COLOR_AND_OPACITY, { color, opacity });
      editorParam(AnnotationEditorParamsType.INK_THICKNESS, width); scheduleObserve();
    }
    reply();
  },
  'text-box-style': (m, reply) => {
    const { target, property, value } = m;
    const valid = (property === 'size' && Number.isInteger(value) && value >= 5 && value <= 100) ||
      (property === 'color' && typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)) ||
      (property === 'background' && typeof value === 'boolean');
    if (valid && textBoxStyle()) editorManager().pdfreaderSetTextBoxStyle(target, property, value);
    scheduleObserve(); reply(true);
  },
  'annotation-action': async (m, reply) => reply(await annotations.act(m.action, m.id, m.value)),
  'annotation-note': async (m, reply) => reply(await annotations.finishNote(m.id, m.value)),
  flush: (_m, reply) => reply(flush()),
  'pdf-draft': async (m, reply) => {
    observe();
    if (!ledger.dirty) { reply(null); return; }
    const pdf = activeDocument;
    if ((await pdf.getDownloadInfo()).length > 128 * 1024 * 1024) throw Error('批注快照超过 128 MiB');
    const bytes = await pdf.saveDocument();
    if (m.documentId === documentId && pdf === activeDocument) reply(bytes, [bytes.buffer]);
  },
  export: async (m, reply) => {
    exporting = true;
    try {
      flush();
      const snap = { ...ledger.snapshot(), annotations: annotations.snapshot() }, pdf = activeDocument;
      const bytes = await (pdf.annotationStorage.size ? pdf.saveDocument() : pdf.getData());
      if (m.documentId !== documentId || pdf !== activeDocument) return;
      snapshots.clear(); snapshots.set(m.requestId, snap);
      observe(); publish(); reply({ bytes, token: m.requestId }, [bytes.buffer]);
    } finally { exporting = false; }
  },
  exported: (m, reply) => {
    const snap = snapshots.get(m.token);
    if (!snap) throw Error('导出确认已过期');
    flush(); ledger.acknowledge(snap); annotations.acknowledge(snap.annotations); snapshots.delete(m.token);
    publish(); reply(state());
  },
};

window.addEventListener('message', event => {
  if (event.source !== parent || event.origin !== location.origin || event.data?.channel !== 'pdfreader') return;
  const message = event.data;
  if (immediateHandlers[message.type]) { immediateHandlers[message.type](message); return; }
  if (message.type === 'open') {
    linkPreview.reset(); selectionMenu.close(); precise.setDocument(null);
    documentId = message.documentId; firstPageRendered = false; nativeLayoutRequested = message.nativeLayout === true;
    activeDocument = null; selection = ''; selectionRaw = ''; selectionRects = []; selectionAnchor = ''; zoomSelection = null;
    outline = []; outlineVersion++; sentOutlineVersion = -1; destinations = []; pageHasText = null; findResult = null; citationMetadata = null; ++scanSequence;
    snapshots.clear(); ledger = new ExportState(); pendingEdit = false; annotations.reset();
  } else if (message.documentId !== documentId) return;
  if (docImmediateHandlers[message.type]) { docImmediateHandlers[message.type](message); return; }
  const handler = queuedHandlers[message.type];
  if (!handler) return;
  queue = queue.catch(() => {}).then(async () => {
    if (message.documentId !== documentId) return;
    const reply = (result, transfer = []) => parent.postMessage({ channel: 'pdfreader', documentId: message.documentId, type: 'reply', requestId: message.requestId, result }, location.origin, transfer);
    try {
      if (message.type !== 'open' && message.type !== 'outline' && !isActivePdf()) throw Error('没有可操作的文档');
      await handler(message, reply);
    } catch (error) {
      if (message.documentId === documentId) {
        parent.postMessage({ channel: 'pdfreader', documentId: message.documentId, type: 'reply', requestId: message.requestId, error: `阅读器操作失败：${error.message}` }, location.origin);
      }
    }
  });
});

for (const ev of ['pointerdown', 'focusin']) {
  document.addEventListener(ev, () => { if (hostToolbar && activeDocument) post({ type: 'focus' }); }, true);
}
viewer?.addEventListener('pointerdown', e => {
  if (hostToolbar && pageHasText === false && e.button === 0 && (app.pdfCursorTools?.activeTool ?? 0) === 0 &&
      app.pdfViewer.annotationEditorMode <= AnnotationEditorType.NONE && e.target instanceof Element && e.target.closest('.page')) {
    scanDrag = { id: e.pointerId, x: e.clientX, y: e.clientY };
  }
});
document.addEventListener('pointerup', e => {
  if (e.pointerId !== scanDrag?.id) return;
  if (pageHasText === false && Math.hypot(e.clientX - scanDrag.x, e.clientY - scanDrag.y) > 4) post({ type: 'scan-selection-attempt' });
  scanDrag = null;
});
document.addEventListener('pointercancel', () => { scanDrag = null; });
document.addEventListener('focusin', e => { if (e.target instanceof Element && e.target.closest('.pdfreader-text-box') && textBoxStyle()) publish(); });

window.addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) return;
  const key = e.key.toLowerCase(), ctrl = e.ctrlKey || e.metaKey;
  const stop = () => { e.preventDefault(); e.stopImmediatePropagation(); };
  const forward = () => { stop(); post({ type: 'shortcut', keys: { key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey } }); };

  if (hostToolbar && !app.overlayManager?.active && (key === 'f6' || (key === 'z' && e.altKey))) { forward(); return; }
  if (!e.altKey && !app.overlayManager?.active && (key === 'escape' || (key === 'enter' && !e.shiftKey && ctrl)) && textBoxStyle()) { stop(); finishTextBox(); return; }
  if (hostToolbar && key === 'delete' && !isEditableTarget(e.target)) {
    const manager = editorManager();
    if (manager?.getMode() === AnnotationEditorType.NONE && manager.hasSelection) { manager.delete(); scheduleObserve(); stop(); return; }
  }
  if (hostToolbar && !e.altKey && ctrl && ((key === 'f' && !e.shiftKey) || key === 'g')) { stop(); if (!app.overlayManager?.active) post({ type: 'shortcut', keys: { key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey } }); return; }
  if (hostToolbar && key === 'escape' && !selectionMenu.isOpen && !app.overlayManager?.active && !(e.target instanceof Element && e.target.closest('textarea, [contenteditable=true]'))) {
    if (linkPreview.isOpen) { linkPreview.close(); stop(); return; }
    if (!parent.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))) { stop(); return; }
  }
  if (ctrl && (['w', 'tab', 'o', 's', 'p', ','].includes(key) || /^[1-9]$/.test(e.key))) { forward(); return; }
  if (ctrl && e.shiftKey && e.key === 'Enter' && !isEditableTarget(e.target)) forward();
}, true);

post({ type: 'ready' });
