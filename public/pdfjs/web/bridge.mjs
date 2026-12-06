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
let zoomSelection = null;
let outline = [], outlineVersion = 0, sentOutlineVersion = -1, destinations = [], pageHasText = null, ledger = new ExportState();
let queue = Promise.resolve(), scanSequence = 0, exporting = false;
let pendingEdit = false;
let hostToolbar = false, showSelectionToolbar = true, findResult = null;
let citationMetadata = null;
let nativeLayoutRequested = false, linkPreviewActive = false;
let firstPageRendered = false;
let pageRaster = null;
let highlightColor = '#FDE047';
let inkStyle = { color: '#23262b', width: 2, opacity: 1 };
let thumbnailQueue = Promise.resolve();
const snapshots = new Map();
const post = data => parent.postMessage({ channel: 'pdfreader', documentId, ...data }, location.origin);
const viewer = document.getElementById('viewer');
const annotations = createAnnotationWorkspace(app, post, () => activeDocument, () => {
  pendingEdit = false;
  scheduleObserve();
});
app.eventBus.on('pdfreadercomment', ({ editor, edit }) => annotations.openComment(editor, edit));
const selectionModes = [AnnotationEditorType.DISABLE, AnnotationEditorType.NONE,
  AnnotationEditorType.HIGHLIGHT, AnnotationEditorType.POPUP, AnnotationEditorType.COMMENT];
const precise = createPreciseSelection(viewer, {
  enabled: () => hostToolbar && activeDocument && (app.pdfCursorTools?.activeTool ?? 0) === 0 &&
    selectionModes.includes(app.pdfViewer.annotationEditorMode),
  requestNativeLayout: page => {
    if (!nativeLayoutRequested) return false;
    post({ type: 'native-layout-request', page });
    return true;
  },
  onChange: () => updateSelection(),
  onFinish: (selected, point) => {
    if (app.pdfViewer.annotationEditorMode !== AnnotationEditorType.HIGHLIGHT) {
      selectionMenu.finish(selected, point);
      return;
    }
    try { addMarkup('highlight', 'pdfreader_drag', selected); }
    catch (error) { post({ type: 'error', message: error.message }); }
  },
});
const selectionMenu = createSelectionMenu(viewer, {
  run: (action, selected) => { void runSelectionAction(action, selected).catch(error => post({ type: 'error', message: error.message })); },
  autoShow: () => hostToolbar && showSelectionToolbar && activeDocument && activeDocument === app.pdfDocument &&
    app.pdfViewer.annotationEditorMode !== AnnotationEditorType.HIGHLIGHT,
  onDismissHostMenus: () => { if (activeDocument) post({ type: 'dismiss-menus' }); },
  preciseSelection: () => precise.current,
  preciseRects: selected => precise.clientRects(selected),
});
const linkPreview = createLinkPreview(viewer, app, {
  getDocument: () => activeDocument === app.pdfDocument ? activeDocument : null,
  enabled: () => linkPreviewActive && !precise.tracking && !selection &&
    (app.pdfCursorTools?.activeTool ?? 0) === 0 && !app.pdfViewer.isInPresentationMode &&
    [AnnotationEditorType.NONE, AnnotationEditorType.DISABLE].includes(app.pdfViewer.annotationEditorMode),
});
const controls = {
  highlight: 'editorHighlightButton', text: 'editorFreeTextButton', ink: 'editorInkButton',
  'first-page': 'firstPage', 'last-page': 'lastPage', 'rotate-left': 'pageRotateCcw',
  'cursor-select': 'cursorSelectTool', 'cursor-hand': 'cursorHandTool',
  'scroll-page': 'scrollPage', 'scroll-vertical': 'scrollVertical', 'scroll-horizontal': 'scrollHorizontal', 'scroll-wrapped': 'scrollWrapped',
  'spread-none': 'spreadNone', 'spread-odd': 'spreadOdd', 'spread-even': 'spreadEven',
  'document-properties': 'documentProperties',
};
const textSize = document.getElementById('editorFreeTextFontSize');
function updateTextSize() { document.getElementById('pdfreader-text-size').value = textSize.value; }
textSize.addEventListener('input', updateTextSize);
const editorManager = () => app.pdfViewer._layerProperties.annotationEditorUIManager;
function textBoxStyle() {
  return hostToolbar && editorManager()?.getMode() === AnnotationEditorType.FREETEXT
    ? editorManager().pdfreaderTextBoxStyle() : null;
}
function finishTextBox() {
  editorManager()?.pdfreaderFinishTextBox();
  app.eventBus.dispatch('switchannotationeditormode', { source: app, mode: AnnotationEditorType.NONE });
  scheduleObserve();
}
app.eventBus.on('annotationeditorparamschanged', () => {
  updateTextSize();
  if (textBoxStyle()) {
    publish();
    scheduleObserve();
  }
});
app.eventBus.on('annotationeditormodechanged', ({ mode }) => {
  if (mode !== AnnotationEditorType.FREETEXT && editorManager()) editorManager().pdfreaderTextPlacement = false;
  publish();
});
app.eventBus.on('pdfreadertextdismiss', finishTextBox);
for (const event of ['cursortoolchanged', 'scrollmodechanged', 'spreadmodechanged']) app.eventBus.on(event, publish);

function editorParam(type, value) {
  app.eventBus.dispatch('switchannotationeditorparams', { source: app, type, value });
}

function addMarkup(action, source, selected = precise.current) {
  const manager = app.pdfViewer._layerProperties.annotationEditorUIManager;
  if (action === 'highlight') {
    manager?.unselectAll();
    editorParam(AnnotationEditorParamsType.HIGHLIGHT_COLOR, highlightColor);
  }
  if (!manager?.addSelectionMarkup(action === 'highlight' ? undefined : action, source, selected?.groups)) {
    throw Error('无法标记这段文字，请重新选择已加载的 PDF 文字。');
  }
  if (selected) precise.clear();
  scheduleObserve();
}
function commentSelection(source, selected = precise.current) {
  const manager = hostToolbar ? annotations.prepare() : app.pdfViewer._layerProperties.annotationEditorUIManager;
  if (!manager?.hasCommentManager()) throw Error('当前文档的注释工具尚未准备好');
  if (!selected && !hasTextSelection(window.getSelection(), viewer)) throw Error('请先在 PDF 中选中要注释的文字');
  const group = selected && { ...selected.groups[0], text: selected.text };
  if (!manager.commentSelection(source, group)) throw Error('无法在该选区添加注释，请先定位到选区所在页面。');
  if (selected) precise.clear();
}
async function runSelectionAction(action, selected = precise.current) {
  if (!activeDocument || activeDocument !== app.pdfDocument) return;
  if (action === 'copy') {
    await copySelectionText(selected ? expandLigatures(selected.text) : window.getSelection().toString());
    post({ type: 'selection-copied' });
  } else if (action === 'translate') {
    updateSelection(selected);
    if (selection) post({ type: 'translate-selection' });
  } else if (action === 'ask') {
    updateSelection(selected);
    if (selection) post({ type: 'ask-selection' });
  } else if (action === 'citation') post({ type: 'cite-document' });
  else if (action === 'comment') commentSelection('pdfreader_selection_toolbar', selected);
  else addMarkup(action, 'pdfreader_selection_toolbar', selected);
}
const storageHash = () => activeDocument?.annotationStorage.serializable.hash || '';
function state(includeOutline = true) {
  const editorMode = app.pdfViewer.annotationEditorMode;
  const annotationMode = editorMode === AnnotationEditorType.HIGHLIGHT ? 'highlight' :
    editorMode === AnnotationEditorType.FREETEXT ? 'text' : editorMode === AnnotationEditorType.INK ? 'ink' : null;
  const page = app.pdfViewer.currentPageNumber;
  const payload = { documentId, page: app.pdfViewer.currentPageNumber, pages: activeDocument.numPages,
    selection, selectionRaw, selectionRects, selectionAnchor, pageHasText, zoom: String(app.pdfViewer.currentScaleValue || 'auto'),
    zoomPercent: Math.round(app.pdfViewer.currentScale * 100),
    outlineIndex: outline.reduce((current, item) => item.page && item.page <= page && item.page >= (current?.page ?? 0) ? item : current, null)?.index,
    find: findResult, textBox: textBoxStyle(), annotationMode, highlightColor, inkStyle,
    cursor: app.pdfCursorTools?.activeTool === 1 ? 'hand' : 'select', scrollMode: app.pdfViewer.scrollMode, spreadMode: app.pdfViewer.spreadMode,
    annotationHistory: app.pdfViewer._layerProperties.annotationEditorUIManager?.pdfreaderHistory?.(),
    dirty: ledger.dirty || pendingEdit || hasCommentDraft(document), revision: ledger.revision };
  if (includeOutline) payload.outline = outline;
  return payload;
}
let publishQueued = false;
function publishNow() {
  publishQueued = false;
  if (!activeDocument || activeDocument !== app.pdfDocument) return;
  const includeOutline = sentOutlineVersion !== outlineVersion;
  sentOutlineVersion = outlineVersion;
  post({ type: 'state', state: state(includeOutline) });
}
function publish() {
  if (!activeDocument || activeDocument !== app.pdfDocument || publishQueued) return;
  publishQueued = true;
  queueMicrotask(publishNow);
}
function observe() {
  if (!activeDocument || activeDocument !== app.pdfDocument) return;
  const revision = ledger.revision;
  ledger.observe(storageHash());
  if (revision !== ledger.revision) publish();
}
function flush() {
  commitCommentDraft(document);
  app.pdfViewer._layerProperties.annotationEditorUIManager?.endCurrentEditing();
  pendingEdit = false;
  observe();
  publish();
  return state();
}
let observeScheduled = false;
function scheduleObserve() {
  if (observeScheduled) return;
  observeScheduled = true;
  setTimeout(() => {
    observeScheduled = false;
    observe();
    if (pendingEdit && !document.querySelector('.annotationEditorLayer [contenteditable="true"], .annotationLayer :is(input, textarea):focus')) {
      pendingEdit = false;
    }
    publish();
    annotations.schedule();
  }, 0);
}
async function readPageText() {
  const sequence = ++scanSequence, pdf = activeDocument, id = documentId;
  if (!pdf) return;
  const page = app.pdfViewer.currentPageNumber;
  pageHasText = null; publish();
  try {
    const content = await (await pdf.getPage(page)).getTextContent();
    if (sequence !== scanSequence || id !== documentId || pdf !== activeDocument) return;
    pageHasText = content.items.some(item => typeof item.str === 'string' && item.str.trim());
    publish();
  } catch { /* Leave unknown, rather than claiming that a failed page is a scan. */ }
}
app.eventBus.on('pagechanging', ({ pageNumber }) => { precise.prepareNearby(pageNumber); publish(); void readPageText(); });
app.eventBus.on('pagerendered', ({ pageNumber, cssTransform, error }) => {
  if (!firstPageRendered && activeDocument && activeDocument === app.pdfDocument && !cssTransform && !error && pageNumber === app.pdfViewer.currentPageNumber) {
    firstPageRendered = true;
    post({ type: 'first-page-rendered' });
  }
});
app.eventBus.on('pdfreaderbeforescalechange', () => {
  if (!activeDocument || activeDocument !== app.pdfDocument) return;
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
app.eventBus.on('scalechanging', publish);
const findStatuses = ['found', 'not-found', 'wrapped', 'pending'];
function updateFind({ source, state, previous, matchesCount }) {
  if (!findResult || source.state?.findId !== findResult.requestId || !matchesCount) return;
  const status = findStatuses[state] || findResult.status;
  const { current, total } = matchesCount;
  const backwards = previous ?? findResult.previous;
  if (status === findResult.status && current === findResult.current && total === findResult.total && backwards === findResult.previous) return;
  findResult = { ...findResult, status, current, total, previous: backwards };
  publish();
}
app.eventBus.on('updatefindcontrolstate', updateFind);
app.eventBus.on('updatefindmatchescount', updateFind);
let scrollPending = false;
document.getElementById('viewerContainer')?.addEventListener('scroll', () => {
  if (scrollPending || !selection) return;
  scrollPending = true; requestAnimationFrame(() => { scrollPending = false; publish(); });
});
app.eventBus.on('editingstateschanged', scheduleObserve);
// Viewer initializes its callbacks after firstPagePromise, so wrap that point
// rather than installing callbacks too early and having them overwritten later.
const initializeStorage = app._initializeAnnotationStorageCallbacks.bind(app);
app._initializeAnnotationStorageCallbacks = pdf => {
  initializeStorage(pdf);
  const storage = pdf.annotationStorage;
  const modified = storage.onSetModified, reset = storage.onResetModified;
  storage.onSetModified = () => { modified?.(); scheduleObserve(); };
  storage.onResetModified = () => { reset?.(); scheduleObserve(); };
};
// Use the acknowledged export state for browser unload, too. Upstream regards
// non-empty storage as dirty forever, including after a successful disk export.
app._hasChanges = () => ledger.dirty || pendingEdit || hasCommentDraft(document);
for (const event of ['input', 'change', 'pointerup', 'keyup']) document.addEventListener(event, scheduleObserve, true);
document.addEventListener('close', scheduleObserve, true);
document.addEventListener('input', event => {
  if (event.target instanceof Element && event.target.closest('.annotationEditorLayer, .annotationLayer')) {
    pendingEdit = true; publish();
  }
}, true);
// Viewer save/download and Ctrl+S must use the host's durable export path. In
// particular, upstream save() falls back to original bytes after failure.
for (const method of ['save', 'download', 'downloadOrSave']) {
  app[method] = async () => { if (activeDocument && !exporting) post({ type: 'export-requested' }); };
}
// DOM drops inside an iframe do not bubble to React. Route them through the
// same unsaved-change guard as native drops and the host file picker.
async function requestFile(file) {
  const id = documentId;
  const bytes = new Uint8Array(await file.arrayBuffer());
  parent.postMessage({ channel: 'pdfreader', type: 'file-open-requested', documentId: id,
    filename: file.name, bytes }, location.origin, [bytes.buffer]);
}
window.addEventListener('drop', event => {
  const files = [...(event.dataTransfer?.files || [])];
  if (!files.length) return;
  event.preventDefault(); event.stopImmediatePropagation();
  void (async () => { for (const file of files) await requestFile(file); })().catch(error => post({ type: 'error', message: String(error) }));
}, true);
document.addEventListener('change', event => {
  if (event.target?.id !== 'fileInput') return;
  const file = event.target.files[0];
  event.stopImmediatePropagation();
  if (file) void requestFile(file).catch(error => post({ type: 'error', message: String(error) }));
}, true);

function nativeTextBoundary(node, offset) {
  const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  const page = Number(element?.closest('.textLayer')?.closest('.page')?.dataset.pageNumber);
  if (!page) return null;
  const textDivs = app.pdfViewer.getPageView(page - 1).textLayer?.highlighter?.textDivs;
  const index = textDivs?.findIndex(div => div.contains(node)) ?? -1;
  if (index === -1) return null;
  const prefix = document.createRange();
  prefix.selectNodeContents(textDivs[index]);
  prefix.setEnd(node, offset);
  return [page, index, prefix.toString().length];
}

function restoreZoomSelection() {
  const layers = zoomSelection.map(([page]) => app.pdfViewer.getPageView(page - 1).textLayer);
  if (layers.some(layer => !layer?.div.isConnected || layer.div.hidden)) return;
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
    selectionRaw = selected.text;
    selection = normalizeSelectionText(selectionRaw);
    selectionAnchor = selected.anchor;
    selectionRects = selected.groups.flatMap(group => group.boxes.map(box => ({ page: group.page, ...box })));
  } else if (current?.anchorNode && viewer.contains(current.anchorNode) && !current.isCollapsed) {
    selectionRaw = current.toString();
    selection = normalizeSelectionText(selectionRaw);
    if (current.rangeCount === 1) {
      const range = current.getRangeAt(0);
      const start = nativeTextBoundary(range.startContainer, range.startOffset);
      const end = nativeTextBoundary(range.endContainer, range.endOffset);
      if (start && end) selectionAnchor = JSON.stringify([start, end]);
    }
    const pages = [...viewer.querySelectorAll('.page')].map(element => ({ page: Number(element.dataset.pageNumber), box: element.getBoundingClientRect() }));
    for (let i = 0; i < current.rangeCount; i++) {
      for (const rect of current.getRangeAt(i).getClientRects()) {
        if (!rect.width || !rect.height) continue;
        for (const { page, box } of pages) {
          const left = Math.max(rect.left, box.left), top = Math.max(rect.top, box.top);
          const right = Math.min(rect.right, box.right), bottom = Math.min(rect.bottom, box.bottom);
          if (right <= left || bottom <= top) continue;
          selectionRects.push({ page, x: (left - box.left) / box.width, y: (top - box.top) / box.height,
            width: (right - left) / box.width, height: (bottom - top) / box.height });
        }
      }
    }
  }
  if (!selection) selectionMenu.close();
  publish();
}
document.addEventListener('selectionchange', () => {
  if (precise.tracking) return;
  const hasSelection = hasTextSelection(document.getSelection(), viewer);
  if (zoomSelection && !hasSelection) return;
  zoomSelection = null;
  if (precise.current && hasSelection) precise.clear();
  else updateSelection();
});
viewer?.addEventListener('pointerdown', () => {
  if (!zoomSelection) return;
  zoomSelection = null;
  updateSelection();
}, true);

function setZoom(value) {
  if (typeof value !== 'string' || !(['auto', 'page-fit', 'page-width', 'page-actual'].includes(value) ||
      /^\d+(\.\d+)?$/.test(value) && Number(value) > 0)) return false;
  app.pdfViewer.currentScaleValue = value;
  return true;
}

window.addEventListener('copy', event => {
  if (!precise.current || !event.clipboardData || event.target instanceof Element &&
      event.target.closest('input, textarea, [contenteditable=true]')) return;
  event.clipboardData.setData('text/plain', expandLigatures(precise.current.text));
  event.preventDefault();
  event.stopPropagation();
}, true);

window.addEventListener('message', event => {
  if (event.source !== parent || event.origin !== location.origin || event.data?.channel !== 'pdfreader') return;
  const message = event.data;
  if (message.type === 'hello') { post({ type: 'ready' }); return; }
  if (message.type === 'theme' && ['light','dark'].includes(message.theme)) {
    document.documentElement.dataset.theme = message.theme;
    document.documentElement.dataset.accent = message.accent;
    document.documentElement.dataset.palette = ['neutral', 'paper', 'mist'].includes(message.palette) ? message.palette : 'neutral';
    document.documentElement.dataset.density = message.density === 'compact' ? 'compact' : 'standard';
    document.documentElement.dataset.scrollbarMode = ['auto-hide', 'always', 'hidden'].includes(message.scrollbarMode) ? message.scrollbarMode : 'auto-hide';
    const { uiFontSize } = message;
    if (Number.isInteger(uiFontSize) && uiFontSize >= 12 && uiFontSize <= 16) {
      document.documentElement.style.setProperty('--ui-font-size', uiFontSize + 'px');
    }
    return;
  }
  if (message.type === 'selection-toolbar') {
    showSelectionToolbar = message.enabled === true;
    if (!showSelectionToolbar) selectionMenu.close();
    return;
  }
  if (message.type === 'link-preview-active') {
    linkPreviewActive = message.enabled === true;
    if (!linkPreviewActive) linkPreview.close();
    return;
  }
  if (message.type === 'host-ui') {
    hostToolbar = message.enabled === true;
    app.secondaryToolbar?.close();
    if (hostToolbar) app.findBar?.close();
    document.documentElement.classList.toggle('pdfreader-host-toolbar', hostToolbar);
    window.dispatchEvent(new Event('resize'));
    return;
  }
  if (message.type === 'open') {
    linkPreview.reset();
    selectionMenu.close();
    precise.setDocument(null);
    documentId = message.documentId;
    firstPageRendered = false;
    nativeLayoutRequested = message.nativeLayout === true;
    activeDocument = null; selection = ''; selectionRaw = ''; selectionRects = []; selectionAnchor = ''; zoomSelection = null;
    outline = []; outlineVersion++; sentOutlineVersion = -1; destinations = []; pageHasText = null; findResult = null; citationMetadata = null; ++scanSequence;
    snapshots.clear(); ledger = new ExportState(); pendingEdit = false; annotations.reset();
  } else if (message.documentId !== documentId) return;
  if (message.type === 'cancel-page-raster') {
    if (pageRaster?.id === message.ocrId) {
      pageRaster.cancelled = true;
      pageRaster.render?.cancel();
    }
    return;
  }
  if (message.type === 'native-layout') { precise.setNativeLayout(message.page, message.layout); return; }
  if (message.type === 'thumbnail') {
    const pdf = activeDocument;
    const respond = result => post({ type: 'reply', documentId: message.documentId, requestId: message.requestId, result });
    thumbnailQueue = thumbnailQueue.catch(() => {}).then(async () => {
      if (!pdf || pdf !== activeDocument || documentId !== message.documentId) { respond(null); return; }
      const page = await pdf.getPage(message.page);
      const original = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 144 / Math.max(original.width, original.height) });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvas, viewport, annotationMode: 0, background: '#ffffff' }).promise;
      const result = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      canvas.width = canvas.height = 0;
      respond(result);
    }).catch(() => respond(null));
    return;
  }
  if (message.type === 'dismiss-link-preview') { linkPreview.close(); return; }
  if (message.type === 'dismiss-selection-menu') { selectionMenu.close(); linkPreview.close(); return; }
  if (message.type === 'find' || message.type === 'close-find') {
    if (!hostToolbar || !activeDocument || activeDocument !== app.pdfDocument) return;
    if (message.type === 'close-find') {
      if (!findResult) return;
      findResult = null;
      app.eventBus.dispatch('findbarclose', { source: app });
      publish();
    } else {
      const { findId, query, options } = message;
      if (typeof findId !== 'string' || typeof query !== 'string' || !options) return;
      findResult = { requestId: findId, status: 'pending', current: 0, total: 0, previous: false };
      app.eventBus.dispatch('find', {
        source: app, findId, query, type: message.again ? 'again' : '', findPrevious: message.previous === true,
        highlightAll: options.highlightAll === true, caseSensitive: options.caseSensitive === true,
        entireWord: options.entireWord === true, matchDiacritics: options.matchDiacritics === true,
      });
    }
    return;
  }
  queue = queue.catch(() => {}).then(async () => {
    if (message.documentId !== documentId) return;
    const reply = (result, transfer = []) => parent.postMessage({ channel: 'pdfreader', documentId: message.documentId,
      type: 'reply', requestId: message.requestId, result }, location.origin, transfer);
    try {
      if (message.type === 'open') {
        // The shell has already resolved Save / Discard / Cancel. Suppress the
        // upstream close() auto-download, which cannot acknowledge a disk write.
        delete app._annotationStorageModified;
        if (typeof message.url === 'string' && message.url) {
          await app.open({
            url: message.url,
            filename: message.filename,
            rangeChunkSize: 262144,
            disableAutoFetch: true,
            disableStream: false,
          });
        } else {
          await app.open({ data: message.bytes, filename: message.filename });
        }
        if (message.documentId !== documentId) return;
        activeDocument = app.pdfDocument;
        precise.setDocument(activeDocument);
        ledger = new ExportState(storageHash());
        const entries = await activeDocument.getOutline();
        if (message.documentId !== documentId) return;
        function flatten(items, level = 0) {
          for (const item of items || []) {
            const index = destinations.length;
            destinations.push(item.dest);
            outline.push({ title: item.title, index, level });
            flatten(item.items, level + 1);
          }
        }
        flatten(entries); outlineVersion++; publishNow(); reply(state(true)); void readPageText();
        const pdf = activeDocument;
        const resolved = outline;
        void Promise.all(resolved.map(async item => {
          try {
            const source = destinations[item.index];
            const destination = typeof source === 'string' ? await pdf.getDestination(source) : source;
            const ref = destination?.[0];
            if (Number.isInteger(ref)) item.page = ref + 1;
            else if (ref && typeof ref === 'object') item.page = await pdf.getPageIndex(ref) + 1;
          } catch { /* Some outlines refer to external files. */ }
        })).then(() => { if (activeDocument === pdf) { outlineVersion++; publish(); } });
      } else if (message.type === 'outline') {
        const dest = destinations[message.index];
        if (dest) void app.pdfLinkService.goToDestination(dest);
      } else {
        if (!activeDocument || activeDocument !== app.pdfDocument) throw Error('没有可操作的文档');
        if (message.type === 'page-text') {
          const page = await activeDocument.getPage(message.page);
          const text = await page.getTextContent();
          reply(text.items.map(item => typeof item.str === 'string' ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim());
        } else if (message.type === 'page-raster') {
          const job = pageRaster = { id: message.ocrId, render: null, cancelled: false };
          try {
            const page = await activeDocument.getPage(message.page);
            if (job.cancelled || documentId !== message.documentId) throw Error('识别已取消');
            const original = page.getViewport({ scale: 1, rotation: app.pdfViewer.pagesRotation + page.rotate });
            const dimension = Math.min(2800, Number(message.maxDimension));
            if (!Number.isSafeInteger(dimension) || dimension < 100) throw Error('OCR 图像尺寸无效');
            const viewport = page.getViewport({ scale: dimension / Math.max(original.width, original.height), rotation: original.rotation });
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.floor(viewport.width));
            canvas.height = Math.max(1, Math.floor(viewport.height));
            const context = canvas.getContext('2d', { willReadFrequently: true });
            job.render = page.render({ canvas, canvasContext: context, viewport, annotationMode: 0, background: '#ffffff' });
            await job.render.promise;
            const { width, height } = canvas;
            const rgba = context.getImageData(0, 0, width, height).data;
            canvas.width = canvas.height = 0;
            const pixels = new Uint8Array(width * height);
            for (let i = 0, offset = 0; i < pixels.length; i++, offset += 4) {
              pixels[i] = (rgba[offset] * 77 + rgba[offset + 1] * 150 + rgba[offset + 2] * 29) >> 8;
            }
            if (!job.cancelled && message.documentId === documentId) reply({ pixels, width, height }, [pixels.buffer]);
            else throw Error('识别已取消');
          } finally { pageRaster = null; }
        } else if (message.type === 'locate-source') {
          const { page, position } = message;
          const view = app.pdfViewer.getPageView(page - 1);
          if (!view) throw Error('此来源页已不可用。');
          const pinpoint = position && [position.x, position.y].every(value => Number.isFinite(value) && value >= 0 && value <= 1);
          if (pinpoint) {
            const { viewport } = view;
            const [x, y] = viewport.convertToPdfPoint(position.x * viewport.width, position.y * viewport.height);
            app.pdfViewer.scrollPageIntoView({ pageNumber: page, destArray: [null, { name: 'XYZ' }, x, y, null], ignoreDestinationZoom: true });
          } else app.pdfViewer.scrollPageIntoView({ pageNumber: page });
          const marker = document.createElement('div');
          marker.className = pinpoint ? 'pdfreader-annotation-location pdfreader-source-point' : 'pdfreader-annotation-location pdfreader-source-page';
          if (pinpoint) {
            marker.style.left = position.x * 100 + '%';
            marker.style.top = position.y * 100 + '%';
          }
          view.div.append(marker);
          setTimeout(() => marker.remove(), 1400);
          reply();
        } else if (message.type === 'citation-metadata') {
          citationMetadata ??= readCitationMetadata(activeDocument).catch(error => {
            if (message.documentId === documentId) citationMetadata = null;
            throw error;
          });
          const metadata = await citationMetadata;
          if (message.documentId === documentId) reply(metadata);
        } else if (message.type === 'action') {
          const action = message.action;
          if (action === 'previous') app.pdfViewer.currentPageNumber = Math.max(1, app.pdfViewer.currentPageNumber - 1);
          else if (action === 'next') app.pdfViewer.currentPageNumber = Math.min(activeDocument.numPages, app.pdfViewer.currentPageNumber + 1);
          else if (action === 'zoom-in') app.zoomIn();
          else if (action === 'zoom-out') app.zoomOut();
          else if (action === 'zoom-reset') app.zoomReset();
          else if (action === 'rotate') app.rotatePages(90);
          else if (action === 'print') app.triggerPrinting();
          else if (action === 'toggle-highlight') {
            const enabled = app.pdfViewer.annotationEditorMode !== AnnotationEditorType.HIGHLIGHT;
            finishTextBox();
            if (enabled) {
              document.getElementById(controls['cursor-select'])?.click();
              editorManager()?.unselectAll();
              editorParam(AnnotationEditorParamsType.HIGHLIGHT_COLOR, highlightColor);
              app.eventBus.dispatch('switchannotationeditormode', { source: app, mode: AnnotationEditorType.HIGHLIGHT });
            }
          }
          else if (action === 'select' || action === 'finish-text-box') finishTextBox();
          else if (hostToolbar && action === 'text') {
            const manager = editorManager();
            if (!manager) throw Error('当前文档的文本框工具尚未准备好。');
            manager.pdfreaderFinishTextBox();
            manager.unselectAll();
            manager.pdfreaderTextPlacement = true;
            selectionMenu.close();
            app.eventBus.dispatch('switchannotationeditormode', { source: app, mode: AnnotationEditorType.FREETEXT });
          }
          else if (action === 'thumbnails') app.viewsManager?.switchView(1, true);
          else if (action === 'hide-navigation') app.viewsManager?.close();
          else if (action === 'undo' || action === 'redo') {
            app.pdfViewer._layerProperties.annotationEditorUIManager?.[action]();
            scheduleObserve();
          }
          else if (action === 'underline' || action === 'strikeout' || action === 'highlight' && (precise.current || hasTextSelection(window.getSelection(), viewer))) {
            addMarkup(action, 'pdfreader_toolbar');
          }
          else {
            const control = document.getElementById(controls[action]);
            if (!control) throw Error('此工具暂不可用');
            control.click();
          }
          publish(); reply(state());
        } else if (message.type === 'zoom') {
          if (message.step === 1 || message.step === -1) {
            const percent = Math.round(app.pdfViewer.currentScale * 100);
            app.pdfViewer.currentScaleValue = (percent + message.step) / 100;
          } else if (!setZoom(message.value)) throw Error('缩放比例无效');
          publish(); reply(state());
        } else if (message.type === 'restore') {
          await app.pdfViewer.firstPagePromise;
          if (!app.isInitialViewSet) await new Promise((resolve, reject) => {
            const initialized = () => { clearTimeout(timer); app.eventBus.off('documentinit', initialized); resolve(); };
            const timer = setTimeout(() => { app.eventBus.off('documentinit', initialized); reject(Error('阅读器初始视图尚未就绪')); }, 10000);
            app.eventBus.on('documentinit', initialized);
          });
          if (message.documentId !== documentId) return;
          const page = Number(message.page);
          if (!Number.isSafeInteger(page) || page < 1 || page > activeDocument.numPages) throw Error('恢复页码无效');
          setZoom(message.zoom);
          app.pdfViewer.currentPageNumber = page; publish(); reply(state());
        } else if (message.type === 'comment-selection') {
          commentSelection('pdfreader_toolbar');
          reply(true);
        } else if (message.type === 'show-comments') {
          annotations.show(message.reveal !== false);
          reply(true);
        } else if (message.type === 'highlight-color') {
          if (typeof message.color === 'string' && /^#[0-9a-f]{6}$/i.test(message.color)) {
            highlightColor = message.color;
            editorManager()?.unselectAll();
            editorParam(AnnotationEditorParamsType.HIGHLIGHT_COLOR, highlightColor);
            publish();
          }
          reply();
        } else if (message.type === 'ink-style') {
          const { color, width, opacity } = message.style ?? {};
          if (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) && Number.isInteger(width) && width >= 1 && width <= 12 &&
              Number.isFinite(opacity) && opacity >= .2 && opacity <= 1) {
            inkStyle = { color, width, opacity };
            editorParam(AnnotationEditorParamsType.INK_COLOR_AND_OPACITY, { color, opacity });
            editorParam(AnnotationEditorParamsType.INK_THICKNESS, width);
            scheduleObserve();
          }
          reply();
        } else if (message.type === 'text-box-style') {
          const { target, property, value } = message;
          const valid = property === 'size' && Number.isInteger(value) && value >= 5 && value <= 100 ||
            property === 'color' && typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ||
            property === 'background' && typeof value === 'boolean';
          if (valid && textBoxStyle()) editorManager().pdfreaderSetTextBoxStyle(target, property, value);
          scheduleObserve();
          reply(true);
        } else if (message.type === 'annotation-action') {
          reply(await annotations.act(message.action, message.id, message.value));
        } else if (message.type === 'annotation-note') {
          reply(await annotations.finishNote(message.id, message.value));
        } else if (message.type === 'flush') reply(flush());
        else if (message.type === 'pdf-draft') {
          observe();
          if (!ledger.dirty) { reply(null); return; }
          const pdf = activeDocument;
          if ((await pdf.getDownloadInfo()).length > 128 * 1024 * 1024) throw Error('批注快照超过 128 MiB');
          const bytes = await pdf.saveDocument();
          if (message.documentId !== documentId || pdf !== activeDocument) return;
          reply(bytes, [bytes.buffer]);
        } else if (message.type === 'export') {
          exporting = true;
          try {
            flush();
            const snapshot = { ...ledger.snapshot(), annotations: annotations.snapshot() }, pdf = activeDocument;
            const bytes = await (pdf.annotationStorage.size ? pdf.saveDocument() : pdf.getData());
            if (message.documentId !== documentId || pdf !== activeDocument) return;
            snapshots.clear(); snapshots.set(message.requestId, snapshot);
            // Serialization is not a successful export. Only 'exported' may
            // acknowledge the persisted snapshot; failures leave the ledger dirty.
            observe(); publish();
            reply({ bytes, token: message.requestId }, [bytes.buffer]);
          } finally { exporting = false; }
        } else if (message.type === 'exported') {
          const snapshot = snapshots.get(message.token);
          if (!snapshot) throw Error('导出确认已过期');
          flush(); ledger.acknowledge(snapshot); annotations.acknowledge(snapshot.annotations); snapshots.delete(message.token);
          publish(); reply(state());
        }
      }
    } catch (error) {
      if (message.documentId !== documentId) return;
      parent.postMessage({ channel: 'pdfreader', documentId: message.documentId, type: 'reply', requestId: message.requestId,
        error: `阅读器操作失败：${error.message}` }, location.origin);
    }
  });
});
for (const event of ['pointerdown', 'focusin']) {
  document.addEventListener(event, () => {
    if (hostToolbar && activeDocument) post({ type: 'focus' });
  }, true);
}
let scanDrag = null;
viewer?.addEventListener('pointerdown', event => {
  if (hostToolbar && pageHasText === false && event.button === 0 && (app.pdfCursorTools?.activeTool ?? 0) === 0 &&
      app.pdfViewer.annotationEditorMode <= AnnotationEditorType.NONE &&
      event.target instanceof Element && event.target.closest('.page')) {
    scanDrag = { id: event.pointerId, x: event.clientX, y: event.clientY };
  }
});
document.addEventListener('pointerup', event => {
  if (event.pointerId !== scanDrag?.id) return;
  if (pageHasText === false && Math.hypot(event.clientX - scanDrag.x, event.clientY - scanDrag.y) > 4) {
    post({ type: 'scan-selection-attempt' });
  }
  scanDrag = null;
});
document.addEventListener('pointercancel', () => { scanDrag = null; });
document.addEventListener('focusin', event => {
  if (event.target instanceof Element && event.target.closest('.pdfreader-text-box') && textBoxStyle()) publish();
});
// Route shell shortcuts from inside the embedded Viewer, including editing focus.
window.addEventListener('keydown', event => {
  const key = event.key.toLowerCase();
  if (event.isComposing || event.keyCode === 229) return;
  const forward = () => post({ type: 'shortcut', keys: { key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey, altKey: event.altKey } });
  if (hostToolbar && !app.overlayManager?.active && (key === 'f6' || key === 'z' && event.altKey)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    forward();
    return;
  }
  if (!event.isComposing && event.keyCode !== 229 && !event.altKey && !app.overlayManager?.active &&
      (key === 'escape' || key === 'enter' && !event.shiftKey && (event.ctrlKey || event.metaKey)) && textBoxStyle()) {
    event.preventDefault();
    event.stopImmediatePropagation();
    finishTextBox();
    return;
  }
  if (hostToolbar && key === 'delete' && !event.isComposing &&
      !(event.target instanceof Element && event.target.closest('input, textarea, [contenteditable=true]'))) {
    const manager = app.pdfViewer._layerProperties.annotationEditorUIManager;
    if (manager?.getMode() === AnnotationEditorType.NONE && manager.hasSelection) {
      manager.delete();
      scheduleObserve();
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
  }
  if (hostToolbar && !event.altKey && (event.ctrlKey || event.metaKey) &&
      (key === 'f' && !event.shiftKey || key === 'g')) {
    event.preventDefault(); event.stopImmediatePropagation();
    if (!app.overlayManager?.active) forward();
    return;
  }
  if (hostToolbar && key === 'escape' && !event.isComposing && !selectionMenu.isOpen && !app.overlayManager?.active &&
      !(event.target instanceof Element && event.target.closest('textarea, [contenteditable=true]'))) {
    if (linkPreview.isOpen) {
      linkPreview.close(); event.preventDefault(); event.stopImmediatePropagation(); return;
    }
    if (!parent.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))) {
      event.preventDefault(); event.stopImmediatePropagation();
      return;
    }
  }
  if ((event.ctrlKey || event.metaKey) && (['w','tab'].includes(event.key.toLowerCase()) || /^[1-9]$/.test(event.key))) {
    event.preventDefault(); event.stopImmediatePropagation();
    forward(); return;
  }
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'Enter') {
    if (event.target instanceof Element && event.target.closest('input,textarea,[contenteditable=true]')) return;
    event.preventDefault(); event.stopImmediatePropagation();
    forward();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && ['o', 's', 'p', ','].includes(key)) {
    event.preventDefault(); event.stopImmediatePropagation();
    forward();
  }
}, true);
post({ type: 'ready' });
