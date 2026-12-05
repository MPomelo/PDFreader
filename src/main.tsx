import { Suspense, lazy, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { isTauri } from '@tauri-apps/api/core';
import { ArrowUpload20Regular, Dismiss16Regular, Dismiss20Regular, DocumentAdd20Regular, FolderOpen20Regular, ScanText20Regular } from '@fluentui/react-icons';
import { ReaderAdapter, type ReaderEvent, type ReaderState, type ReaderAction, type AnnotationWorkspace, type AnnotationDraft, type AnnotationAction } from './reader/ReaderAdapter';
import { DocumentPane, type PdfTab } from './reader/DocumentPane';
import { useDocumentLifecycle } from './reader/useDocumentLifecycle';
import { LibraryPanel, type LibraryView } from './local/LibraryPanel';
import { repository, DEFAULT_READER_PREFERENCES, type Layout, type ReaderPreferences, type ScrollbarMode } from './local/repository';
import { ResizeHandle } from './ui/ResizeHandle';
import { DEFAULT_FOLDER_WIDTH, DEFAULT_WIDTHS, FOLDER_WIDTH_KEY, MIN_FOLDER_WIDTH, MIN_LEFT_WIDTH, WIDTHS_KEY, panelLayout, parseFolderWidth, parseWidths } from './ui/panel-widths';
import { SettingsDialog, type SettingsSection } from './ui/SettingsDialog';
import { DocumentToolbar } from './ui/DocumentToolbar';
import { TextBoxToolbar } from './ui/TextBoxToolbar';
import { InkToolbar } from './ui/InkToolbar';
import { displayPath } from './ui/display-path';
import { AnnotationPanel } from './ui/AnnotationPanel';
import { TitleBar } from './ui/TitleBar';
import { LayoutMenu, WorkspaceRail, type LayoutPreset, type NavigationView } from './ui/WorkspaceRail';
import { FolderPanel } from './explorer/FolderPanel';
import { parseExplorerError, readWorkspaceTextPreview } from './explorer/ipc';
import { useFolderExplorer, type PlainTextPreviewOutcome, type PlainTextPreviewRequest } from './explorer/useFolderExplorer';
import { PageThumbnails } from './reader/PageThumbnails';
import { ConfirmDialogs, type TranslationConflict } from './ui/ConfirmDialogs';
import { useGlobalShortcuts } from './ui/useGlobalShortcuts';
import { dismissToolbarMenus } from './ui/CommandMenu';
import { DEFAULT_ACCENT, DEFAULT_DENSITY, DEFAULT_PALETTE, type Accent, type ColorScheme, type Density, type Palette, type ThemeMode } from './ui/appearance';
import { CitationDialog } from './citation/CitationDialog';
import type { TextEditor } from './text/TextPane';
// Loaded eagerly at TextPane's former import position to keep the stylesheet order.
import './text/text.css';
import { ImagePane, type ImageOcrTarget } from './image/ImagePane';
import { ImageLightbox, type LightboxImage } from './image/ImageLightbox';
import type { WordDocumentHandle } from './word/word';

const SheetPane = lazy(() => import('./sheet/SheetPane'));
const WordPane = lazy(() => import('./word/WordPane'));
import { EncodingDialog } from './text/EncodingDialog';
import { DraftRecoveryDialog } from './text/DraftRecoveryDialog';
import { PdfRecoveryDialog } from './reader/PdfRecoveryDialog';
import { OcrDialog } from './reader/OcrDialog';
import { cursorStore } from './text/cursor-store';
import { acceptDocuments, newTextTab, type TextKind, type TextTab } from './text/document';
import { imageName, isImage, markdownUrl, readDroppedImage, storeImage } from './text/attachments';
import { WorkspaceSeparator, WorkspaceTabs, type HeaderTab } from './workspace/WorkspaceTabs';
import { columns, columnOf, DEFAULT_RIGHT_SHARE, SPLITTER_TRACK_SIZE, type Column } from './workspace/layout';
import { WorkspaceHeader } from './workspace/WorkspaceHeader';
import { TranslationSource } from './workspace/TranslationSource';
import { WorkspaceTranslation } from './workspace/WorkspaceTranslation';
import type { TranslationExcerpt } from './translation/TranslationView';
import { isTabDirty, useWorkspaceStore } from './workspace/useWorkspaceStore';
import { EMPTY_HISTORY, type DocumentCommandHandle, type HistoryState } from './workspace/document-commands';
import { isImageTab, isPdfTab, isReadonlyTextPreviewTab, isSheetTab, isTextTab, isWordTab } from './workspace/document-kind';
import { ChatPane, type Material, type StopChat } from './chat/ChatPane';
import { chatHistory } from './chat/history';
import { MaterialSourceDialog } from './chat/MaterialSourceDialog';
import { sourceFor } from './chat/source-location';
import { useMaterialLocation } from './chat/useMaterialLocation';
import './ui/tokens.css';
import './ui/base.css';
import './ui/workspace.css';
import './ui/workspace-controls.css';
import './ui/annotations.css';

// CodeMirror loads with the first text tab instead of at startup.
const TextPane = lazy(() => import('./text/TextPane').then(module => ({ default: module.TextPane })));
const systemColorScheme = window.matchMedia('(prefers-color-scheme: dark)');
const splitterMoving = () => document.documentElement.classList.contains('resizing-panels');
const scrollbarScript = document.createElement('script');
scrollbarScript.type = 'module';
scrollbarScript.src = '/overlay-scrollbars.mjs';
document.head.append(scrollbarScript);

function App() {
  const [translationSignals, setTranslationSignals] = useState<Record<string, { pdf: string; count: number; excerpt?: TranslationExcerpt }>>({});
  const [chatMaterials, setChatMaterials] = useState<Record<string, Material[]>>({});
  const chatStops = useRef(new Map<string, StopChat>());
  const [chatRevisions, setChatRevisions] = useState<Record<string, number>>({});
  const panes = useRef(new Map<string, ReaderAdapter>());
  const editors = useRef(new Map<string, TextEditor>());
  const [editorRevision, setEditorRevision] = useState(0);
  const wordHandles = useRef(new Map<string, WordDocumentHandle>());
  const documentCommands = useRef(new Map<string, DocumentCommandHandle>());
  const [historyStates, setHistoryStates] = useState<Record<string, HistoryState>>({});
  const imageInput = useRef<HTMLInputElement>(null);
  const imageTarget = useRef('');
  const [translationConflict, setTranslationConflict] = useState<TranslationConflict | null>(null);
  const automaticSignature = useRef('');
  const input = useRef<HTMLInputElement>(null);
  const exclusive = useRef(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [left, setLeft] = useState(false);
  const [folderOpen, setFolderOpen] = useState(false);
  const [drawer, setDrawer] = useState<'left' | 'right' | 'folder' | null>('right');
  const folderScrollTop = useRef(0);
  const lastViewport = useRef(window.innerWidth);
  const [collapsedTools, setCollapsedTools] = useState<Partial<Record<Column, boolean>>>({});
  const [reading, setReading] = useState(false);
  const [navigationId, setNavigationId] = useState('');
  const [libraryView, setLibraryView] = useState<LibraryView>('outline');
  const [annotationTab, setAnnotationTab] = useState('');
  const [annotations, setAnnotations] = useState<Record<string, AnnotationWorkspace>>({});
  const draftValues = useRef(new Map<string, { draft: AnnotationDraft; value: string }>());
  const [, refreshDraft] = useState(0);
  const [theme, setTheme] = useState<ThemeMode>('system');
  const [systemTheme, setSystemTheme] = useState<ColorScheme>(() => systemColorScheme.matches ? 'dark' : 'light');
  const [accent, setAccent] = useState<Accent>(DEFAULT_ACCENT);
  const [palette, setPalette] = useState<Palette>(DEFAULT_PALETTE);
  const [density, setDensity] = useState<Density>(DEFAULT_DENSITY);
  const colorScheme = theme === 'system' ? systemTheme : theme;
  const [library, setLibrary] = useState(repository.snapshot);
  const [localReady, setLocalReady] = useState(false);
  const [preferences, setPreferences] = useState<ReaderPreferences>(DEFAULT_READER_PREFERENCES);
  const prefsRef = useRef(preferences);
  prefsRef.current = preferences;
  const [automatic, setAutomatic] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('general');
  const [settingsProviderId, setSettingsProviderId] = useState<string | undefined>(undefined);
  const [citationId, setCitationId] = useState('');
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [pdfRecoveryOpen, setPdfRecoveryOpen] = useState(false);
  const [dismissedDraftBanner, setDismissedDraftBanner] = useState(false);
  const [dismissedPdfBanner, setDismissedPdfBanner] = useState(false);
  const [ocr, setOcr] = useState<
    | { kind: 'pdf'; tab: PdfTab; page: number; pane: ReaderAdapter }
    | { kind: 'image'; tabId: string; target: ImageOcrTarget }
    | null
  >(null);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null);
  const [scanHint, setScanHint] = useState<{ id: string; page: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [viewport, setViewport] = useState(window.innerWidth);
  const [preferredWidths, setPreferredWidths] = useState(() => {
    try { return parseWidths(localStorage.getItem(WIDTHS_KEY)); } catch { return DEFAULT_WIDTHS; }
  });
  const [preferredFolderWidth, setPreferredFolderWidth] = useState(() => {
    try { return parseFolderWidth(localStorage.getItem(FOLDER_WIDTH_KEY)); } catch { return DEFAULT_FOLDER_WIDTH; }
  });
  const pickerColumn = useRef<Column>('upper');

  const leftDrawer = viewport < 1150;
  const narrow = viewport <= 780;
  const layout: Layout = { left, reading, leftWidth: preferredWidths.left, rightWidth: preferredWidths.right, theme, accent, palette, density };
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const {
    tabs, tabsRef, activeId, activeRef, workspace, workspaceRef, extras, extrasRef,
    maximized, maximizedRef, setMaximized, layoutReady, setLayoutReady, preserveLayout, temporaryChats,
    active, translation, pdfs, reader, text, openColumns, verticalSplit, horizontalSplit, gridLayout,
    updateTabs, updateWorkspace, updateExtras, focusColumn, moveTab, collapseColumn, resetWorkspace, resizeWorkspace,
    resolveTranslationSource, setTranslationSource, addFeature, addDocument, patchText: updateText, patchSheet, activate,
    revealTranslation, openConversation, setTemporaryChat, removeFromWorkspace, workspaceSnapshot, cycleColumns,
  } = useWorkspaceStore({
    isExclusive: () => exclusive.current || splitterMoving(),
    onActiveChanged: previousId => {
      dismissToolbarMenus();
      panes.current.get(previousId)?.dismissSelectionMenu();
    },
    onActivateTab: id => {
      if (layoutRef.current.left) void panes.current.get(id)?.action('hide-navigation').catch(() => {});
    },
    onExitReading: () => setReading(false),
  });

  const layoutReadyRef = useRef(layoutReady);
  layoutReadyRef.current = layoutReady;
  const modalRef = useRef(false);

  function pendingNote(id: string) {
    const note = draftValues.current.get(id);
    return note && note.value !== note.draft.value ? note : undefined;
  }
  async function finishNote(tabId: string, draftId: string, value: string | null) {
    await panes.current.get(tabId)?.annotationNote(draftId, value);
    draftValues.current.delete(tabId);
    setAnnotations(previous => {
      const current = previous[tabId];
      return current?.draft?.id === draftId ? { ...previous, [tabId]: { ...current, draft: null } } : previous;
    });
  }
  function showAnnotations(id: string) {
    setNavigationId(id); setAnnotationTab(id); setReading(false); setFolderOpen(false); setDrawer('left');
    if (!leftDrawer) setLeft(true);
    void panes.current.get(id)?.action('hide-navigation').catch(() => {});
  }
  function applyLayout(value: Layout) {
    setLeft(value.left); setReading(value.reading); setTheme(value.theme);
    setAccent(value.accent ?? DEFAULT_ACCENT);
    setPalette(value.palette ?? DEFAULT_PALETTE);
    setDensity(value.density ?? DEFAULT_DENSITY);
    setPreferredWidths(previous => ({ ...previous, left: value.leftWidth, right: value.rightWidth }));
  }

  const {
    operation, missing, prompt, answerLeave, encodingFile, encodingPrompt, encodingError, answerEncoding,
    runOperation, queueOpen, scheduleProgress, reportRestoreRender, openData, openReadonlyPreview, changeReadonlyPreviewEncoding, changeSheetEncoding,
    openPath, openPaths, fileOpen, choose, openRecent, relocate, locateNote,
    exportTab, saveTab, closeTab, closeWindow, relocateWorkspace, openCitationPath,
    recoverableDrafts, trackTextDraft, recoverTextDraft, discardTextDraft,
    trackPdfDraft, recoverablePdfs, recoverPdfDraft, discardPdfDraft,
  } = useDocumentLifecycle({
    exclusiveRef: exclusive,
    tabsRef,
    workspaceRef,
    extrasRef,
    layoutReadyRef,
    preserveLayout,
    temporaryChats,
    updateTabs,
    updateWorkspace,
    updateExtras,
    focusColumn,
    addFeature,
    addDocument,
    patchText,
    patchSheet,
    activate,
    removeFromWorkspace,
    workspaceSnapshot,
    panes,
    editors,
    chatStops,
    prefsRef,
    layoutRef,
    fileInputRef: input,
    pickerColumnRef: pickerColumn,
    pendingNote,
    showAnnotations,
    finishNote,
    onCleanupPdfTab: id => {
      draftValues.current.delete(id);
      documentCommands.current.delete(id);
      wordHandles.current.delete(id);
      setHistoryStates(previous => {
        if (!(id in previous)) return previous;
        const next = { ...previous };
        delete next[id];
        return next;
      });
      setAnnotations(previous => { const next = { ...previous }; delete next[id]; return next; });
      setAnnotationTab(previous => previous === id ? '' : previous);
    },
    onCleanupExtraTab: id => {
      setTranslationSignals(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== id)));
      setChatMaterials(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== id)));
    },
    onImagesDropped: (paths, x, y) => {
      if (modalRef.current) return;
      const canAttachAll = paths.every(path => /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i.test(path));
      const hitElement = (x > 0 || y > 0) ? document.elementFromPoint(x, y) : null;
      const hitPane = hitElement?.closest<HTMLElement>('.text-pane');
      const hitId = hitPane?.id?.startsWith('document-pane-') ? hitPane.id.slice('document-pane-'.length) : '';
      const markdownTabId = hitId
        ? (tabsRef.current.some(tab => tab.id === hitId && tab.kind === 'markdown' && tab.mode !== 'preview') ? hitId : '')
        : (x === 0 && y === 0 && tabsRef.current.some(tab => tab.id === activeRef.current && tab.kind === 'markdown' && tab.mode !== 'preview')
          ? activeRef.current
          : '');
      if (markdownTabId && canAttachAll) {
        void insertImageBatch(markdownTabId, () => Promise.all(paths.map(readDroppedImage)), editors.current.get(markdownTabId)?.atCoordinates(x, y));
        return;
      }
      const hitColumn = hitElement?.closest<HTMLElement>('[data-column]')?.dataset.column as Column | undefined;
      const column = hitColumn && columns.includes(hitColumn) ? hitColumn : targetDocumentColumn();
      void queueOpen(() => openPaths(paths, column));
    },
    onInitLocal: snapshot => {
      applyLayout(snapshot.book.layout);
      const nextPreferences = { ...DEFAULT_READER_PREFERENCES, ...snapshot.book.preferences };
      setPreferences(nextPreferences);
      prefsRef.current = nextPreferences;
      setLocalReady(true);
    },
    onLayoutReady: () => setLayoutReady(true),
    onError: setError,
    onNotice: setNotice,
  });
  const { locateMaterial, missingSource, chooseCitationSource, closeMissingSource } = useMaterialLocation({
    tabs, tabsRef, workspaceRef, exclusiveRef: exclusive, panes, editors, editorRevision, activate, moveTab, patchText, runOperation, openCitationPath,
  });

  const annotationPdf = pdfs.find(tab => tab.id === annotationTab);
  const navigationPdf = annotationPdf ?? (active?.kind === 'pdf' ? active : pdfs.find(tab => tab.id === navigationId) ?? pdfs.find(tab => tab.id === workspace.selected.upper));
  const navigationReader = navigationPdf?.state ?? null;
  const navigationTabId = navigationPdf?.id ?? '';
  const activeNavigation: NavigationView = annotationPdf ? 'annotations' : libraryView;
  const readingColumn = reading ? [workspace.focus, ...openColumns].find(column =>
    openColumns.includes(column) && pdfs.some(pdf => pdf.id === workspace.selected[column])) : undefined;
  const folderEnabled = isTauri();
  const leftRailWidth = narrow ? 0 : 40;
  const rightDrawer = !reading && viewport < 900 && horizontalSplit;
  const minWorkspaceForFolder = 560 + (horizontalSplit && !rightDrawer ? 320 + SPLITTER_TRACK_SIZE : 0);
  const folderAvailable = viewport - leftRailWidth - minWorkspaceForFolder;
  const folderDrawer = viewport < 1000 || folderAvailable < MIN_FOLDER_WIDTH;
  const folderMax = Math.max(MIN_FOLDER_WIDTH, Math.min(380, folderDrawer ? viewport - leftRailWidth - 40 : folderAvailable));
  const folderWidth = Math.max(MIN_FOLDER_WIDTH, Math.min(folderMax, preferredFolderWidth));
  const shownFolder = folderEnabled && !readingColumn && (folderDrawer ? drawer === 'folder' : folderOpen);
  const shownLeft = !reading && !shownFolder && (leftDrawer ? drawer === 'left' : left);
  const widths = panelLayout(preferredWidths, viewport - leftRailWidth, shownLeft, false,
    leftDrawer ? 360 : 560 + (horizontalSplit ? 320 + SPLITTER_TRACK_SIZE : 0));
  const lastFolderDrawer = useRef(folderDrawer);
  const shownRight = !rightDrawer || drawer === 'right';
  const visibleColumns = readingColumn ? [readingColumn] : openColumns.filter(column => column !== 'right' || shownRight);
  const leftColumn = openColumns.includes('upper') ? 'upper' : 'lower';
  const activeDiskDocument = active?.path && !isReadonlyTextPreviewTab(active)
    ? { id: active.id, name: active.name, path: active.path }
    : null;
  const localDocumentCount = tabs.filter(tab => !!tab.path && !isReadonlyTextPreviewTab(tab)).length;
  const rightWidth = workspace.rightShare === DEFAULT_RIGHT_SHARE ? preferredWidths.right + 'px' : workspace.rightShare * 100 + '%';
  const displayedGrid: CSSProperties = readingColumn ? {
    gridTemplateAreas: '"' + readingColumn + '"', gridTemplateRows: 'minmax(0, 1fr)', gridTemplateColumns: 'minmax(0, 1fr)',
  } : rightDrawer ? {
    ...gridLayout, gridTemplateColumns: 'minmax(0, 1fr)',
    gridTemplateAreas: verticalSplit ? '"upper" "divider-lower" "lower"' : '"' + leftColumn + '"',
  } : horizontalSplit ? {
    ...gridLayout,
    gridTemplateColumns: `minmax(0, 1fr) ${SPLITTER_TRACK_SIZE}px clamp(280px, ${rightWidth}, min(720px, calc(100% - ${560 + SPLITTER_TRACK_SIZE}px)))`,
  } : gridLayout;
  const citationTab = tabs.find(tab => tab.id === citationId);
  const citationAdapter = panes.current.get(citationId);
  const modalOpen = settingsOpen || recoveryOpen || pdfRecoveryOpen || !!ocr || !!lightboxImage || !!prompt || !!citationTab || !!encodingFile || !!translationConflict || !!missingSource;
  modalRef.current = modalOpen;
  const workspaceBusy = !layoutReady || !!operation || modalOpen;

  function targetDocumentColumn(): Column {
    const current = workspaceRef.current;
    const visible = columns.filter(item => !current.collapsed[item] && (!maximizedRef.current || maximizedRef.current === item));
    const selected = current.selected[current.focus];
    const focusedDocument = visible.includes(current.focus) && (!selected || tabsRef.current.some(tab => tab.id === selected));
    const fallback = visible.includes('upper') ? 'upper' : visible[0] ?? 'upper';
    return focusedDocument ? current.focus : fallback;
  }

  async function openDocumentFromExplorer(path: string): Promise<boolean> {
    if (workspaceBusy || exclusive.current || splitterMoving()) return false;
    const targetColumn = targetDocumentColumn();
    const openedId = await runOperation('opening', () => openPath(path, '', undefined, targetColumn));
    if (!openedId) return false;
    const target = columnOf(workspaceRef.current, openedId);
    if (target === 'right' && rightDrawer) setDrawer('right');
    else if (folderDrawer && drawer === 'folder') setDrawer(null);
    return true;
  }

  async function openCreatedDocumentFromExplorer(path: string): Promise<boolean> {
    if (workspaceBusy || exclusive.current || splitterMoving()) return false;
    const targetColumn = targetDocumentColumn();
    let openedId = '';
    await runOperation('opening', async () => {
      try {
        openedId = await openPath(path, '', undefined, targetColumn, undefined, 'edit');
      } catch {
        openedId = '';
      }
    });
    if (!openedId) return false;
    const target = columnOf(workspaceRef.current, openedId);
    if (target === 'right' && rightDrawer) setDrawer('right');
    else if (folderDrawer && drawer === 'folder') setDrawer(null);
    return true;
  }

  async function openTextPreviewFromExplorer(request: PlainTextPreviewRequest): Promise<PlainTextPreviewOutcome> {
    if (workspaceBusy || exclusive.current || splitterMoving()) return { status: 'cancelled' };
    const targetColumn = targetDocumentColumn();
    let outcome: PlainTextPreviewOutcome = { status: 'cancelled' };
    await runOperation('opening', async () => {
      try {
        const openedId = await openReadonlyPreview(
          encoding => readWorkspaceTextPreview(request.sessionId, request.relativePath, encoding),
          { sessionId: request.sessionId, relativePath: request.relativePath, key: request.key },
          targetColumn,
        );
        if (!openedId) {
          outcome = { status: 'cancelled' };
          return;
        }
        const target = columnOf(workspaceRef.current, openedId);
        if (target === 'right' && rightDrawer) setDrawer('right');
        else if (folderDrawer && drawer === 'folder') setDrawer(null);
        outcome = { status: 'opened' };
      } catch (error) {
        outcome = { status: 'error', error: parseExplorerError(error) };
      }
    });
    return outcome;
  }

  async function reencodeReadonlyTab(tab: TextTab) {
    const preview = tab.readonlyPreview;
    if (!preview || workspaceBusy || exclusive.current || splitterMoving()) return;
    await runOperation('opening', () =>
      changeReadonlyPreviewEncoding(tab.id, encoding =>
        readWorkspaceTextPreview(preview.sessionId, preview.relativePath, encoding),
      ),
    );
  }

  const explorer = useFolderExplorer({
    panelVisible: shownFolder,
    followActiveDocument: preferences.folderFollowActiveDocument,
    localDocumentCount,
    activeDocument: activeDiskDocument,
    busy: workspaceBusy,
    onOpenDocument: openDocumentFromExplorer,
    onOpenCreatedDocument: openCreatedDocumentFromExplorer,
    onOpenTextPreview: openTextPreviewFromExplorer,
  });

  function hideFolderPanel() {
    if (!folderDrawer) setFolderOpen(false);
    if (drawer === 'folder') setDrawer(null);
    requestAnimationFrame(() => {
      const target = document.getElementById('activity-folder')
        ?? document.querySelector<HTMLElement>('.workspace-file-menu > .command-trigger');
      target?.focus();
    });
  }

  function showFolderPanel() {
    setReading(false);
    setLeft(false);
    if (folderDrawer) setDrawer('folder');
    else {
      if (drawer === 'left') setDrawer(null);
      setFolderOpen(true);
    }
  }

  function toggleFolderPanel() {
    if (shownFolder) { hideFolderPanel(); return; }
    showFolderPanel();
    if (!explorer.session && activeDiskDocument) {
      void explorer.openParentOfDocument(activeDiskDocument, { showOpeningMessage: true });
    }
  }

  async function openFolderFromMenu() {
    if (workspaceBusy || exclusive.current || splitterMoving()) return;
    const opened = await explorer.chooseFolder();
    if (opened) showFolderPanel();
  }

  function openCurrentFolderFromMenu() {
    if (workspaceBusy || exclusive.current || splitterMoving() || !activeDiskDocument) return;
    showFolderPanel();
    void explorer.openParentOfDocument(activeDiskDocument, { showOpeningMessage: !explorer.session });
  }

  function resizeFolder(value: number) {
    setPreferredFolderWidth(Math.max(MIN_FOLDER_WIDTH, Math.min(folderMax, value)));
  }

  function chooseDocument(column?: Column) {
    if (workspaceBusy || exclusive.current || splitterMoving()) return;
    void choose(column ?? targetDocumentColumn());
  }

  function hideNavigation() {
    if (!leftDrawer) setLeft(false);
    if (drawer === 'left') setDrawer(null);
    document.getElementById(narrow ? 'workspace-navigation-button' : 'activity-' + activeNavigation)?.focus();
  }

  function showNavigation(view: NavigationView, toggle = false) {
    if (toggle && shownLeft && activeNavigation === view) { hideNavigation(); return; }
    setFolderOpen(false);
    if (view === 'annotations' && !navigationTabId) {
      setAnnotationTab('');
      setLibraryView('annotations');
    } else if (view === 'annotations') {
      showAnnotations(navigationTabId);
      void panes.current.get(navigationTabId)?.showComments(false).catch(error => setError(String(error)));
      return;
    } else {
      setAnnotationTab('');
      setLibraryView(view);
      if (view === 'thumbnails') void panes.current.get(navigationTabId)?.showComments(false).catch(() => {});
    }
    setNavigationId(navigationTabId);
    setReading(false);
    setDrawer('left');
    if (!leftDrawer) setLeft(true);
  }

  function setScrollbarMode(mode: ScrollbarMode) {
    void changePreferences({ ...prefsRef.current, scrollbarMode: mode });
  }

  function toggleReading() {
    if (!reading && !openColumns.some(column => pdfs.some(pdf => pdf.id === workspace.selected[column]))) return;
    setReading(value => !value);
  }

  function applyPreset(preset: LayoutPreset) {
    setReading(false);
    setMaximized(null);
    if (preset === 'translation' && navigationTabId) {
      const id = revealTranslation(navigationTabId);
      const origin = columnOf(workspaceRef.current, navigationTabId) ?? 'upper';
      const target = origin === 'right' ? 'upper' : 'right';
      if (columnOf(workspaceRef.current, id) !== target) moveTab(id, target);
      const current = workspaceRef.current;
      updateWorkspace({ ...current, focus: origin, collapsed: { upper: origin !== 'upper' && target !== 'upper', lower: origin !== 'lower', right: false } });
      setDrawer('right');
      return;
    }
    const current = workspaceRef.current;
    const focus = preset === 'single' ? current.focus : current.focus === 'right' && preset === 'stacked' ? 'upper' : current.focus;
    const collapsed = preset === 'single'
      ? { upper: focus !== 'upper', lower: focus !== 'lower', right: focus !== 'right' }
      : { upper: false, lower: preset === 'translation', right: preset === 'stacked' };
    if (preset === 'translation' && !translation) addFeature('translation', 'right', 'upper');
    updateWorkspace({ ...workspaceRef.current, focus, collapsed });
    if (preset === 'all' || preset === 'translation') setDrawer('right');
  }

  function openTranslation(id: string, toggle = false) {
    const existing = extrasRef.current.find(tab => tab.kind === 'translation');
    const column = existing && columnOf(workspaceRef.current, existing.id);
    if (toggle && !reading && column && visibleColumns.includes(column) && workspace.selected[column] === existing?.id) {
      if (column === 'right' && rightDrawer) setDrawer(null);
      else collapseColumn(column);
      return existing!.id;
    }
    const result = revealTranslation(id);
    setDrawer('right');
    return result;
  }

  function openOcr(id: string) {
    const tab = pdfs.find(item => item.id === id);
    const pane = panes.current.get(id);
    if (isTauri() && tab?.state && pane) setOcr({ kind: 'pdf', tab, page: tab.state.page, pane });
  }

  const registerCommand = useCallback((id: string, handle: DocumentCommandHandle | null) => {
    if (handle) documentCommands.current.set(id, handle);
    else documentCommands.current.delete(id);
  }, []);

  const registerWordHandle = useCallback((id: string, handle: WordDocumentHandle | null) => {
    if (handle) wordHandles.current.set(id, handle);
    else wordHandles.current.delete(id);
  }, []);

  const updateHistoryState = useCallback((id: string, next: HistoryState) => {
    setHistoryStates(previous => {
      const current = previous[id];
      if (current && current.undo === next.undo && current.redo === next.redo) return previous;
      return { ...previous, [id]: next };
    });
  }, []);

  function undoRedo(command: 'undo' | 'redo') {
    const current = tabsRef.current.find(item => item.id === activeRef.current);
    if (!current || isReadonlyTextPreviewTab(current)) return;
    const handle = documentCommands.current.get(activeRef.current);
    if (handle?.[command]) {
      handle[command]!();
      return;
    }
    if (isPdfTab(current)) void action(command);
  }

  function closeDrawer() {
    if (drawer === 'left' && shownLeft && leftDrawer) hideNavigation();
    else if (drawer === 'folder' && shownFolder && folderDrawer) hideFolderPanel();
    else if (drawer === 'right' && rightDrawer) {
      setDrawer(null);
      const column = workspaceRef.current.focus;
      if (column === 'right') focusColumn(leftColumn);
    }
  }

  function newTranslation(column: Column) {
    const existing = extrasRef.current.find(tab => tab.kind === 'translation');
    if (existing) {
      if (columnOf(workspaceRef.current, existing.id) === column) activate(existing.id);
      else setTranslationConflict({ id: existing.id, to: column });
    } else {
      const focused = workspaceRef.current.focus;
      const source = resolveTranslationSource('upper') ? 'upper' : columns.find(item => item !== column && resolveTranslationSource(item)) ?? focused;
      addFeature('translation', column, source);
    }
  }
  function answerTranslationConflict(choice: 'move' | 'locate' | 'cancel') {
    if (!translationConflict) return;
    const { id, to } = translationConflict;
    setTranslationConflict(null);
    if (choice === 'cancel') return;
    if (choice === 'move') moveTab(id, to);
    else activate(id);
    requestAnimationFrame(() => document.getElementById('document-tab-' + id)?.focus());
  }
  function createText(kind: TextKind, column = workspaceRef.current.focus) {
    if (exclusive.current) return;
    const extension = kind === 'txt' ? '.txt' : '.md';
    let name = '未命名' + extension;
    for (let index = 2; tabsRef.current.some(tab => tab.name === name); index++) name = `未命名-${index}${extension}`;
    addDocument(newTextTab(kind, name), column);
  }
  function registerText(id: string, editor: TextEditor | null) {
    if (editor) {
      editors.current.set(id, editor);
      documentCommands.current.set(id, {
        undo: () => editor.undo(),
        redo: () => editor.redo(),
        history: () => editor.history(),
        find: () => editor.find(),
      });
    } else {
      editors.current.delete(id);
      documentCommands.current.delete(id);
    }
    setEditorRevision(revision => revision + 1);
  }
  function patchText(id: string, patch: Partial<TextTab>) {
    updateText(id, patch);
    trackTextDraft(id);
  }
  function editText(id: string, source: string | undefined, position: TextTab['position']) {
    cursorStore.set(id, position);
    if (source !== undefined) {
      const current = tabsRef.current.find(item => item.id === id);
      if (!isTextTab(current) || current.readonlyPreview) return;
      patchText(id, { source });
    }
  }
  function openSettings(section: SettingsSection = 'general', providerId?: string) {
    dismissToolbarMenus();
    panes.current.get(activeRef.current)?.dismissSelectionMenu();
    setSettingsSection(section);
    setSettingsProviderId(providerId);
    setSettingsOpen(true);
  }
  function openCitation(id = activeRef.current) {
    if (exclusive.current || modalRef.current || !panes.current.get(id)?.hasDocument) return;
    dismissToolbarMenus();
    panes.current.get(id)?.dismissSelectionMenu();
    setCitationId(id);
  }
  function resizeNavigation(value: number) {
    setPreferredWidths(previous => ({ ...previous, left: Math.max(MIN_LEFT_WIDTH, Math.min(widths.leftMax, value)) }));
  }
  async function changePreferences(value: ReaderPreferences) {
    setPreferences(value); prefsRef.current = value;
    try { await repository.savePreferences(value); } catch (error) { setError(String(error)); }
  }
  async function annotationAction(id: string, action: AnnotationAction, item: string, value?: number) {
    try { return await panes.current.get(id)?.annotationAction(action, item, value) ?? false; }
    catch (error) { setError(String(error)); return false; }
  }
  function updateDraft(id: string, value: string) {
    const note = draftValues.current.get(id);
    if (note) { note.value = value; refreshDraft(version => version + 1); }
  }
  function insertImages(id: string, files: File[], position?: number) {
    return insertImageBatch(id, async () => files, position);
  }
  async function insertImageBatch(id: string, makeFiles: () => Promise<File[]>, position?: number) {
    const tab = tabsRef.current.find(item => item.id === id);
    const editor = editors.current.get(id);
    if (tab?.kind !== 'markdown' || !editor || !isTauri()) return;
    const untrack = position === undefined ? undefined : editor.track(position);
    try {
      await runOperation('attaching', async () => {
        const files = await makeFiles();
        if (tab.mode === 'preview') patchText(id, { mode: 'split' });
        let nextPosition = untrack?.();
        for (const file of files) {
          const name = imageName(file);
          if (!file.size || file.size > 16 * 1024 * 1024) throw Error('图片为空或超过 16 MiB。');
          let path: string;
          if (tab.path) {
            path = tab.assetsDir + '/' + await storeImage(tab, file);
          } else {
            path = '.pdfreader-staged/' + crypto.randomUUID() + '/' + name;
            const current = tabsRef.current.find(item => item.id === id);
            if (current?.kind !== 'markdown') return;
            patchText(id, { staged: { ...current.staged, [path]: file } });
          }
          const label = name.replace(/\.[^.]+$/, '').replace(/[\[\]]/g, '\\$&');
          const link = `![${label}](${markdownUrl(path)})`;
          editor.insert(link, nextPosition);
          if (nextPosition !== undefined) nextPosition += link.length;
        }
      });
    } finally { untrack?.(); }
  }
  async function action(value: ReaderAction, id = activeRef.current) {
    const pane = panes.current.get(id);
    if (value === 'thumbnails') { showNavigation('thumbnails'); return; }
    try { await pane?.action(value); } catch (error) { setError(String(error)); }
  }
  async function position(id: string, page: number) {
    const tab = tabsRef.current.find(item => item.id === id);
    if (tab?.kind !== 'pdf' || !tab.state) return;
    try { await panes.current.get(tab.id)?.restore(page, tab.state.zoom); } catch (error) { setError(String(error)); }
  }
  function register(id: string, pane: ReaderAdapter | null) {
    if (pane) panes.current.set(id, pane); else panes.current.delete(id);
  }
  function opened(id: string, state?: ReaderState, message?: string) {
    updateTabs(items => items.map(tab => tab.id === id && tab.kind === 'pdf' ? { ...tab, bytes: undefined, state: state || null, error: message } : tab));
    if (state) scheduleProgress(id);
    else reportRestoreRender(id);
  }
  function requestTranslation(pdfId: string, excerpt?: TranslationExcerpt) {
    const column = columnOf(workspaceRef.current, pdfId);
    if (!column) return;
    const id = openTranslation(pdfId);
    const state = pdfs.find(tab => tab.id === pdfId)?.state;
    if (!excerpt && state?.pageHasText === false && !state.selection) setScanHint({ id: pdfId, page: state.page });
    setTranslationSignals(previous => ({ ...previous, [id]: { pdf: pdfId, count: (previous[id]?.count ?? 0) + 1, excerpt } }));
  }
  function readerEvent(id: string, event: ReaderEvent) {
    const previous = tabsRef.current.find(tab => tab.id === id);
    if (previous?.kind !== 'pdf') return;
    if (event.type === 'state') {
      updateTabs(items => items.map(tab => tab.id === id && tab.kind === 'pdf' ? { ...tab, state: event.state } : tab));
      trackPdfDraft(id, event.state);
      if (!previous.bytes && (previous.state?.page !== event.state.page || previous.state?.zoom !== event.state.zoom)) scheduleProgress(id);
    } else if (event.type === 'first-page-rendered') {
      reportRestoreRender(id);
    } else if (event.type === 'error') {
      setError(previous.name + '：' + event.message);
    } else if (event.type === 'export-requested') {
      void runOperation('exporting', () => exportTab(id));
    } else if (event.type === 'annotations') {
      const draft = event.workspace.draft;
      if (draft) {
        if (draftValues.current.get(id)?.draft.id !== draft.id) draftValues.current.set(id, { draft, value: draft.value });
      } else draftValues.current.delete(id);
      setAnnotations(current => ({ ...current, [id]: event.workspace }));
    } else if (event.type === 'file-open-requested') {
      void fileOpen([new File([new Uint8Array(event.bytes)], event.filename, { type: 'application/pdf' })]);
    } else if (event.type === 'focus') {
      if (drawer && ((drawer === 'left' && leftDrawer) || (drawer === 'right' && rightDrawer) || (drawer === 'folder' && folderDrawer)) &&
        columnOf(workspaceRef.current, id) !== 'right') closeDrawer();
      const column = columnOf(workspaceRef.current, id);
      if (column && workspaceRef.current.selected[column] === id && workspaceRef.current.focus !== column) focusColumn(column);
    } else if (event.type === 'shortcut') {
      const column = columnOf(workspaceRef.current, id);
      if (column && workspaceRef.current.selected[column] === id && workspaceRef.current.focus !== column) focusColumn(column);
      if (id === activeRef.current) window.dispatchEvent(new KeyboardEvent('keydown', { ...event.keys, bubbles: true, cancelable: true }));
    } else if (id === activeRef.current) {
      if (event.type === 'annotations-open') showAnnotations(id);
      if (event.type === 'dismiss-menus') dismissToolbarMenus();
      if (event.type === 'translate-selection' && !exclusive.current && !modalRef.current) requestTranslation(id);
      if (event.type === 'ask-selection' && !exclusive.current && !modalRef.current) void attachMaterial(id, 'selection');
      if (event.type === 'selection-copied') setNotice('已复制选区');
      if (event.type === 'cite-document') openCitation(id);
      if (event.type === 'scan-selection-attempt' && previous.state?.pageHasText === false) setScanHint({ id, page: previous.state.page });
    }
  }

  useGlobalShortcuts({
    isModalOpen: () => modalRef.current,
    isExclusive: () => exclusive.current || !layoutReadyRef.current || splitterMoving(),
    getActiveId: () => activeRef.current,
    hasPdfPane: id => panes.current.has(id),
    hasDocumentTab: id => tabsRef.current.some(tab => tab.id === id),
    getDocumentCommand: id => documentCommands.current.get(id),
    getTabOrder: () => columns.flatMap(column => workspaceRef.current.order[column]),
    onDismissLinkPreview: id => panes.current.get(id)?.dismissLinkPreview(),
    onEscape: id => {
      if (tabsRef.current.some(tab => tab.id === id && tab.kind === 'pdf' && tab.state?.annotationMode)) {
        void action('select', id); return true;
      }
      if (reading) { setReading(false); return true; }
      if (folderDrawer && drawer === 'folder' && shownFolder || rightDrawer && drawer === 'right' || leftDrawer && drawer === 'left' && shownLeft) { closeDrawer(); return true; }
      return false;
    },
    onSettings: () => openSettings(),
    onPrint: id => { if (panes.current.get(id)?.hasDocument) void action('print', id); },
    onReading: toggleReading,
    onCycleColumns: reverse => cycleColumns(reverse, visibleColumns),
    onRequestTranslation: requestTranslation,
    onChoose: chooseDocument,
    onSaveTab: (id, saveAs) => {
      const target = tabsRef.current.find(item => item.id === id);
      if (!target || isReadonlyTextPreviewTab(target)) return;
      if (isPdfTab(target)) {
        if (!saveAs && target.state) void runOperation('exporting', () => saveTab(id, false));
        return;
      }
      if (isTextTab(target)) {
        void runOperation('saving', () => saveTab(id, saveAs));
        return;
      }
      if (isSheetTab(target)) {
        if (saveAs || !target.readonly) void runOperation('saving', () => saveTab(id, saveAs));
      }
    },
    onCloseTab: id => { void closeTab(id); },
    onReaderZoom: (command, id) => { void action(command, id); },
    onUndoRedo: undoRedo,
    onActivateTab: id => {
      if (columnOf(workspaceRef.current, id) === 'right') setDrawer('right');
      activate(id);
    },
    hasUnsavedChanges: () => tabsRef.current.some(tab => isTabDirty(tab) || !!pendingNote(tab.id)),
  });

  useEffect(() => {
    if (!layoutReady || preserveLayout.current) return;
    const timer = setTimeout(() => { void repository.saveWorkspace(workspaceSnapshot()).catch(error => setError(String(error))); }, 500);
    return () => clearTimeout(timer);
  }, [workspace, extras, layoutReady, tabs.map(tab => tab.path).join('\u0000')]);
  useEffect(() => repository.subscribe(() => setLibrary(repository.snapshot)), []);
  useEffect(() => { const resize = () => setViewport(window.innerWidth); window.addEventListener('resize', resize); return () => window.removeEventListener('resize', resize); }, []);
  useEffect(() => {
    const previous = lastViewport.current;
    lastViewport.current = viewport;
    if (!localReady) return;
    if (previous >= 1150 && leftDrawer && left) setDrawer('left');
    else if (previous >= 900 && viewport < 900 && horizontalSplit) {
      setDrawer(current => (current === 'left' && leftDrawer) || (current === 'folder' && folderDrawer) ? current : 'right');
    }
  }, [viewport, localReady, leftDrawer, horizontalSplit, left]);
  useEffect(() => {
    const previous = lastFolderDrawer.current;
    lastFolderDrawer.current = folderDrawer;
    if (!localReady) return;
    if (!previous && folderDrawer && folderOpen) setDrawer(current => current === 'left' && leftDrawer ? current : 'folder');
    else if (previous && !folderDrawer && drawer === 'folder') { setFolderOpen(true); setDrawer(null); }
  }, [folderDrawer, localReady, folderOpen, drawer, leftDrawer]);
  useEffect(() => {
    const change = () => setSystemTheme(systemColorScheme.matches ? 'dark' : 'light');
    systemColorScheme.addEventListener('change', change);
    change();
    return () => systemColorScheme.removeEventListener('change', change);
  }, []);
  useEffect(() => {
    Object.assign(document.documentElement.dataset, { theme: colorScheme, accent, palette, density, scrollbarMode: preferences.scrollbarMode });
  }, [colorScheme, accent, palette, density, preferences.scrollbarMode]);
  useEffect(() => { if (modalOpen || operation) dismissToolbarMenus(); }, [modalOpen, operation]);
  useEffect(() => {
    if (!shownLeft || !annotationTab || !reader?.documentId || !activeId || activeId === annotationTab || annotations[annotationTab]?.draft) return;
    setAnnotationTab(activeId);
    void panes.current.get(activeId)?.showComments(false).catch(error => setError(String(error)));
  }, [shownLeft, annotationTab, activeId, reader?.documentId, annotations[annotationTab]?.draft?.id]);
  useEffect(() => {
    const { style } = document.documentElement;
    style.setProperty('--ui-font-size', preferences.uiFontSize + 'px');
    style.setProperty('--translation-font-size', preferences.translationFontSize + 'px');
  }, [preferences.uiFontSize, preferences.translationFontSize]);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(''), 3500); return () => clearTimeout(timer); }, [notice]);
  useEffect(() => { try { localStorage.setItem(WIDTHS_KEY, JSON.stringify(preferredWidths)); } catch {} }, [preferredWidths]);
  useEffect(() => { try { localStorage.setItem(FOLDER_WIDTH_KEY, String(preferredFolderWidth)); } catch {} }, [preferredFolderWidth]);
  useEffect(() => {
    if (!localReady) return;
    const timer = setTimeout(() => { void repository.saveLayout(layoutRef.current).catch(() => {}); }, 400);
    return () => clearTimeout(timer);
  }, [localReady, left, reading, preferredWidths.left, preferredWidths.right, theme, accent, palette, density]);
  useEffect(() => {
    if (!automatic) { automaticSignature.current = ''; return; }
    if (!layoutReady || !reader?.selection || settingsOpen || operation) return;
    const signature = JSON.stringify([activeId, reader.selection, reader.selectionAnchor]);
    if (signature === automaticSignature.current) return;
    automaticSignature.current = signature;
    if (!translation) openTranslation(activeId);
  }, [automatic, layoutReady, activeId, reader?.selection, reader?.selectionAnchor, settingsOpen, operation, translation]);

  function documentTools(column: Column) {
    const tab = tabs.find(item => item.id === workspace.selected[column]);
    if (!tab || !isPdfTab(tab)) return null;
    const id = tab.id;
    const translationColumn = translation && columnOf(workspace, translation.id);
    return <DocumentToolbar reader={tab.state} fontSize={preferences.uiFontSize} findAdapter={panes.current.get(id)} density={density}
      keyboardActive={column === (readingColumn ?? workspace.focus)} busy={workspaceBusy}
      right={!!translationColumn && visibleColumns.includes(translationColumn) && workspace.selected[translationColumn] === translation?.id}
      reading={readingColumn === column} collapsed={!!collapsedTools[column]} scrollbarMode={preferences.scrollbarMode}
      onCollapse={() => setCollapsedTools(previous => ({ ...previous, [column]: !previous[column] }))}
      onScrollbar={setScrollbarMode}
      onHighlightColor={color => { void panes.current.get(id)?.setHighlightColor(color).catch(error => setError(String(error))); }}
      onExport={() => { void runOperation('exporting', () => exportTab(id)); }}
      onRight={() => { openTranslation(id, true); }}
      onReading={toggleReading}
      onAsk={() => {
        if (tab.state?.selection) { void attachMaterial(id, 'selection'); return; }
        const existing = extrasRef.current.find(item => item.kind === 'chat' && columnOf(workspaceRef.current, item.id) === 'right');
        setDrawer('right'); setReading(false);
        if (existing) activate(existing.id); else addFeature('chat', 'right');
      }}
      onCitation={() => openCitation(id)} onAction={value => { void action(value, id); }}
      onPosition={page => { void position(id, page); }}
      onZoom={change => { void panes.current.get(id)?.zoom(change).catch(error => setError(String(error))); }}
      onOcr={isTauri() ? () => openOcr(id) : undefined}
      onComment={() => { void panes.current.get(id)?.commentSelection().catch(error => setError(String(error))); }}
      onComments={() => { void panes.current.get(id)?.showComments().catch(error => setError(String(error))); }} />;
  }
  function renderTabs(column: Column) {
    const items = workspace.order[column].flatMap<HeaderTab>(id => {
      const tab = tabs.find(item => item.id === id);
      if (tab) return [{ ...tab, dirty: isTabDirty(tab) || !!pendingNote(id), readonly: isReadonlyTextPreviewTab(tab) }];
      const extra = extras.find(item => item.id === id);
      return extra ? [{ ...extra, dirty: false }] : [];
    });
    const selected = workspace.selected[column];
    return <WorkspaceTabs column={column} tabs={items} selected={workspace.selected[column]} busy={workspaceBusy} maximized={maximized === column}
      onExpandTools={collapsedTools[column] && pdfs.some(pdf => pdf.id === selected)
        ? () => setCollapsedTools(previous => ({ ...previous, [column]: false })) : undefined}
      narrowCommands={narrow ? <><LayoutMenu {...layoutMenuProps} nested /><button onClick={() => openSettings()}>设置</button></> : undefined}
      onSelect={id => activate(id)} onClose={id => { void closeTab(id); }}
      onMove={(id, target, before) => { if (target === 'right') setDrawer('right'); moveTab(id, target, before); }} onOpen={() => chooseDocument(column)}
      onNew={kind => { if (column === 'right') setDrawer('right'); if (kind === 'translation') newTranslation(column); else if (kind === 'chat') addFeature(kind, column); else createText(kind, column); }}
      onCollapse={openColumns.length > 1 && !maximized ? () => collapseColumn(column, true) : undefined}
      onMaximize={() => { focusColumn(column); setMaximized(maximized === column ? null : column); }} onReset={resetWorkspace} />;
  }
  function sourceControl(id: string, source = 'upper') {
    const sourceId = resolveTranslationSource(source);
    const pin = active?.kind === 'pdf' ? active.id : sourceId;
    return <TranslationSource source={source} available={pdfs.some(pdf => pdf.id === sourceId && pdf.state)}
      canPin={!!pin} onFollow={target => setTranslationSource(id, target)}
      onPin={() => { if (pin) setTranslationSource(id, pin); }} disabled={workspaceBusy} />;
  }
  function locateTranslationSource(id: string, page: number) {
    activate(id);
    if (rightDrawer && columnOf(workspaceRef.current, id) !== 'right') setDrawer(null);
    const pane = panes.current.get(id);
    if (pane && page > 0) void pane.locateSource(page).catch(error => setError(String(error)));
  }
  async function clearChatHistory(ids?: string[]) {
    const targets = ids ?? extrasRef.current.filter(tab => tab.kind === 'chat' && !temporaryChats.current.has(tab.id)).map(tab => tab.id);
    await Promise.all(targets.map(id => chatStops.current.get(id)?.()));
    await chatHistory.delete(ids);
    setChatRevisions(previous => {
      const next = { ...previous };
      for (const id of targets) next[id] = (next[id] ?? 0) + 1;
      return next;
    });
  }
  async function makeMaterial(id: string, mode: 'selection' | 'page' | 'document'): Promise<Material> {
    const tab = tabsRef.current.find(item => item.id === id);
    if (!tab) throw Error('请先打开材料所在的文档。');
    if (isReadonlyTextPreviewTab(tab)) throw Error('临时只读纯文本预览不支持作为 AI 引用资料。');
    if (isPdfTab(tab)) {
      const state = tab.state;
      const pane = panes.current.get(id);
      if (!state || !pane) throw Error('PDF 尚未准备好。');
      const page = mode === 'page' ? state.page : state.selectionRects[0]?.page || state.page;
      const text = mode === 'page' ? await pane.pageText(page) : state.selectionRaw || state.selection;
      if (!text.trim()) throw Error('没有可用文字。扫描页可手动粘贴文字。');
      const rectangle = mode === 'selection' ? state.selectionRects[0] : undefined;
      return { id: crypto.randomUUID(), documentId: id, fingerprint: tab.fingerprint, name: tab.name, page, text,
        position: rectangle ? { x: rectangle.x, y: rectangle.y } : undefined, source: sourceFor(tab) };
    }
    if (isWordTab(tab)) {
      const handle = wordHandles.current.get(id);
      if (mode === 'document') {
        const text = (handle?.plainText() || tab.plainText || '').trim();
        if (!text) throw Error('Word 文档没有可用文字。');
        return { id: crypto.randomUUID(), documentId: id, name: tab.name, text };
      }
      const selected = handle?.selection().trim() ?? '';
      if (!selected) throw Error('请先在 Word 文档中选中文字。');
      return { id: crypto.randomUUID(), documentId: id, name: tab.name, text: selected };
    }
    if (!isTextTab(tab)) throw Error('当前文档类型暂不支持作为 AI 引用资料。');
    if (mode === 'document') {
      if (!tab.source.trim()) throw Error('文档没有可用文字。');
      return { id: crypto.randomUUID(), documentId: id, name: tab.name, line: 1, text: tab.source, source: sourceFor(tab, 0) };
    }
    const selection = editors.current.get(id)?.selection();
    if (!selection?.text.trim()) throw Error('请先在文档中选中文字。');
    return { id: crypto.randomUUID(), documentId: id, name: tab.name, line: selection.line, text: selection.text, source: sourceFor(tab, selection.from) };
  }
  function enqueueMaterial(material: Material) {
    const current = workspaceRef.current;
    const target = extrasRef.current.find(item => item.kind === 'chat' && item.id === current.selected.right);
    const chatId = target?.id ?? addFeature('chat', 'right');
    setDrawer('right');
    activate(chatId);
    setChatMaterials(previous => ({ ...previous, [chatId]: [...(previous[chatId] ?? []), material] }));
  }
  async function attachMaterial(id: string, mode: 'selection' | 'page') {
    try {
      enqueueMaterial(await makeMaterial(id, mode));
    } catch (error) { setError(String(error)); }
  }
  const layoutMenuProps = {
    busy: workspaceBusy, workspace, maximized, reading, scrollbarMode: preferences.scrollbarMode,
    onPreset: applyPreset, onToggleColumn: (column: Column) => {
      if (workspaceRef.current.collapsed[column]) {
        focusColumn(column);
        if (column === 'right') setDrawer('right');
      } else collapseColumn(column);
    },
    onReset: resetWorkspace, onRestore: () => setMaximized(null), onReading: toggleReading, onScrollbar: setScrollbarMode,
  };
  const canSave = isPdfTab(active)
    ? !!active.state
    : isTextTab(active)
      ? !active.readonlyPreview
      : isSheetTab(active) && !active.readonly;
  const canSaveAs = isTextTab(active)
    ? !active.readonlyPreview
    : isSheetTab(active);
  const pdfReady = isPdfTab(active) && !!active.state;
  const history = isPdfTab(active)
    ? active.state?.annotationHistory
    : isTextTab(active)
      ? (active.readonlyPreview ? EMPTY_HISTORY : (historyStates[activeId] ?? editors.current.get(activeId)?.history()))
      : isSheetTab(active)
        ? (historyStates[activeId] ?? documentCommands.current.get(activeId)?.history?.() ?? EMPTY_HISTORY)
        : EMPTY_HISTORY;
  return <div className={'app workspace' + (readingColumn ? ' reading-mode' : '')}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { if (!isTauri()) setDragging(true); event.preventDefault(); } }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false); }}
    onDrop={event => { const handled = event.defaultPrevented; event.preventDefault(); setDragging(false); if (!handled && !isTauri()) void fileOpen([...event.dataTransfer.files]); }}
    onPaste={event => {
      if (event.defaultPrevented || modalRef.current || text?.kind !== 'markdown' || !isTauri()) return;
      const files = [...event.clipboardData.files].filter(isImage);
      if (files.length) { event.preventDefault(); void insertImages(text.id, files); }
    }}>
    <TitleBar busy={workspaceBusy} navigationPressed={shownLeft} kind={active?.kind}
      canSave={canSave} canSaveAs={canSaveAs} canPrint={pdfReady} canInspectPdf={pdfReady}
      undo={!!history?.undo} redo={!!history?.redo} recents={library.book.recents}
      layoutMenu={<LayoutMenu {...layoutMenuProps} nested />}
      canOpenCurrentFolder={!!activeDiskDocument}
      onOpen={chooseDocument}
      onOpenFolder={folderEnabled ? () => { void openFolderFromMenu(); } : undefined}
      onOpenCurrentFolder={folderEnabled ? openCurrentFolderFromMenu : undefined}
      onNew={createText}
      onRecent={recent => { void openRecent(recent); }} onClearRecents={() => { void repository.clearRecents().catch(error => setError(String(error))); }}
      onSave={asCopy => { void runOperation(asCopy ? 'saving' : active?.kind === 'pdf' ? 'exporting' : 'saving', () => saveTab(activeId, asCopy)); }}
      onPrint={() => { void action('print'); }} onUndoRedo={undoRedo}
      onProperties={() => { void action('document-properties'); }} onCitation={() => openCitation(activeId)}
      onToggleNavigation={() => { if (shownLeft) hideNavigation(); else showNavigation('outline'); }}
      onOpenSettings={() => openSettings()}
      onCloseWindow={() => { void closeWindow(); }}
      onError={setError} />
    <input ref={input} type="file" multiple accept={acceptDocuments} hidden onChange={event => { const files = [...(event.target.files || [])]; event.target.value = ''; if (files.length) void fileOpen(files, pickerColumn.current); }} />
    {isTauri() && tabs.some(tab => tab.kind === 'markdown') && <input ref={imageInput} type="file" multiple accept="image/*,.svg,.avif,.ico" hidden onChange={event => {
      const files = [...(event.target.files ?? [])]; event.target.value = '';
      if (files.length && imageTarget.current) void insertImages(imageTarget.current, files);
      imageTarget.current = '';
    }} />}
    {error && <div className="error" role="alert">{error}<button aria-label="关闭错误提示" onClick={() => setError('')}><Dismiss20Regular /></button></div>}
    {notice && <div className="notice" role="status">{notice}<button aria-label="关闭通知" onClick={() => setNotice('')}><Dismiss20Regular /></button></div>}
    {!!recoverableDrafts.length && !dismissedDraftBanner && <div className="local-problem" role="status">
      <span>发现 {recoverableDrafts.length} 份未保存的文本草稿</span>
      <button type="button" disabled={!layoutReady || !!operation} onClick={() => setRecoveryOpen(true)}>查看恢复草稿</button>
      <button type="button" className="local-problem-dismiss" aria-label="隐藏草稿恢复提示" title="本次运行隐藏此提示" onClick={() => setDismissedDraftBanner(true)}><Dismiss16Regular /></button>
    </div>}
    {!!recoverablePdfs.length && !dismissedPdfBanner && <div className="local-problem" role="status">
      <span>发现 {recoverablePdfs.length} 份未导出的 PDF 批注快照</span>
      <button type="button" disabled={!layoutReady || !!operation} onClick={() => setPdfRecoveryOpen(true)}>查看批注恢复</button>
      <button type="button" className="local-problem-dismiss" aria-label="隐藏批注恢复提示" title="本次运行隐藏此提示" onClick={() => setDismissedPdfBanner(true)}><Dismiss16Regular /></button>
    </div>}
    {library.problems.map(problem => <div className="local-problem" role="alert" key={problem.kind + problem.document}>
      <span>{problem.message}</span>
      <button onClick={() => { void repository.reload(); }}>重新载入</button>
      <button onClick={() => { void repository.recover(problem).then(setNotice).catch(error => setError(String(error))); }}>备份并恢复</button>
    </div>)}
    <main>
      {!readingColumn && <WorkspaceRail selected={shownLeft ? activeNavigation : null}
        folderActive={shownFolder} onToggleFolder={folderEnabled ? toggleFolderPanel : undefined}
        busy={workspaceBusy}
        pending={!!(navigationReader?.dirty || pendingNote(navigationTabId))} updateAvailable={updateAvailable} onView={view => showNavigation(view, true)}
        layoutMenu={<LayoutMenu {...layoutMenuProps} />} onSettings={() => openSettings()} />}
      {shownFolder && <div id="folder-panel" className={'panel-shell folder-shell' + (folderDrawer ? ' folder-drawer' : '')} style={{ width: folderWidth }}>
        {!folderDrawer && <ResizeHandle side="left" width={folderWidth} min={MIN_FOLDER_WIDTH} max={folderMax} defaultWidth={DEFAULT_FOLDER_WIDTH}
          label="调整文件夹面板宽度" controlsId="folder-panel" onResize={resizeFolder} disabled={workspaceBusy} />}
        <FolderPanel
          session={explorer.session}
          branches={explorer.branches}
          expanded={explorer.expanded}
          selectedPath={explorer.selectedPath}
          focusedPath={explorer.focusedPath}
          activeRelativePath={explorer.activeRelativePath}
          locateSignal={explorer.locateSignal}
          openingNotice={explorer.openingNotice}
          feedback={explorer.feedback}
          pendingPreview={explorer.pendingPreview}
          openingPreview={explorer.openingPreview}
          hasExpandedSubdirs={explorer.hasExpandedSubdirs}
          activeDocument={activeDiskDocument}
          busy={workspaceBusy}
          savedScrollTop={folderScrollTop.current}
          onScrollChange={top => { folderScrollTop.current = top; }}
          onSelectPath={explorer.setSelectedPath}
          onFocusPath={explorer.setFocusedPath}
          onChooseFolder={() => { void explorer.chooseFolder(); }}
          onOpenCurrentFolder={openCurrentFolderFromMenu}
          onCloseFolder={() => { void explorer.closeFolder(); hideFolderPanel(); }}
          onToggleDirectory={path => { void explorer.toggleDirectory(path); }}
          onEnsureDirectoryExpanded={explorer.ensureDirectoryExpanded}
          onOpenEntry={entry => { void explorer.openEntry(entry); }}
          onOpenPreviewAsPlainText={entry => { void explorer.openPreviewAsPlainText(entry); }}
          onDismissPendingPreview={() => explorer.setPendingPreview(null)}
          onCreateEntry={explorer.createEntry}
          onLoadMore={path => { void explorer.loadMore(path); }}
          onRefresh={path => { void explorer.refresh(path); }}
          onCollapseAll={explorer.collapseAll}
          onDismissFeedback={() => explorer.setFeedback(null)}
          onClosePanel={hideFolderPanel}
        />
      </div>}
      {shownLeft && <div id="left-panel" className={'panel-shell navigation-shell' + (leftDrawer ? ' navigation-drawer' : '')} style={{ width: widths.left }}>
        {!leftDrawer && <ResizeHandle side="left" width={widths.left} max={widths.leftMax} onResize={resizeNavigation} disabled={workspaceBusy} />}
        {navigationReader && annotationTab === navigationTabId
          ? <AnnotationPanel key={navigationTabId} workspace={annotations[navigationTabId]} draftValue={draftValues.current.get(navigationTabId)?.value || ''}
            busy={workspaceBusy} onClose={hideNavigation} onBack={() => {
              setAnnotationTab(''); setLibraryView('outline');
              requestAnimationFrame(() => document.querySelector<HTMLElement>('.library-views [aria-selected="true"]')?.focus());
            }} onHistory={value => { void action(value, navigationTabId); }}
            onDraftValue={value => updateDraft(navigationTabId, value)}
            onNote={async (draftId, value) => { try { await finishNote(navigationTabId, draftId, value); } catch (error) { setError(String(error)); } }}
            onAction={(value, item, width) => annotationAction(navigationTabId, value, item, width)} />
          : <LibraryPanel view={libraryView} onView={view => showNavigation(view)} snapshot={library} reader={navigationReader}
            showNavigationChoices={narrow} onClose={hideNavigation}
            thumbnails={<PageThumbnails reader={navigationReader} adapter={panes.current.get(navigationTabId)}
              annotations={annotations[navigationTabId]} onSelect={page => { void position(navigationTabId, page); }} />}
            onNavigate={index => panes.current.get(navigationTabId)?.navigate(index)}
            onNote={note => { void locateNote(note); }} onError={setError} />}
      </div>}
      <section className="reader workspace-grid" data-split-lower={verticalSplit && !readingColumn} data-multi={visibleColumns.length > 1}
        data-right-drawer={rightDrawer} aria-label="文档内容" style={displayedGrid}>
        {!reading && (shownLeft && leftDrawer || rightDrawer && shownRight || folderDrawer && shownFolder) && <button type="button" className="drawer-dismiss"
          aria-label="收起覆盖式侧栏" onClick={() => { if (shownLeft && leftDrawer) hideNavigation(); else closeDrawer(); }} />}
        {visibleColumns.map(column => <div key={column} id={`workspace-column-${column}`} className="workspace-column" data-column={column} data-focused={column === workspace.focus} style={{ gridArea: column }}
          onPointerDownCapture={event => { if (workspaceRef.current.focus !== column && !(event.target as Element).closest('.new-document')) focusColumn(column); }}
          onFocusCapture={event => { if (workspaceRef.current.focus !== column && !(event.target as Element).closest('.new-document')) focusColumn(column); }}>
          <WorkspaceHeader column={column}>
            {renderTabs(column)}
            {documentTools(column)}
            {scanHint && workspace.selected[column] === scanHint.id &&
              pdfs.some(pdf => pdf.id === scanHint.id && pdf.state?.page === scanHint.page && pdf.state.pageHasText === false) &&
              <div className="scan-hint" role="status">
                <span>当前页为扫描图像，暂无法选中文字。</span>
                {isTauri() && <button className="btn-soft" onClick={() => openOcr(scanHint.id)}><ScanText20Regular />离线识别本页</button>}
                <button aria-label="关闭扫描页提示" onClick={() => setScanHint(null)}><Dismiss16Regular /></button>
              </div>}
            {(() => {
              const pdf = pdfs.find(item => item.id === workspace.selected[column]);
              const style = pdf?.state?.textBox;
              if (pdf?.state?.annotationMode === 'ink' && pdf.state.inkStyle) return <InkToolbar key={pdf.id} style={pdf.state.inkStyle}
                busy={workspaceBusy} undo={!!pdf.state.annotationHistory?.undo}
                onChange={change => { void panes.current.get(pdf.id)?.setInkStyle(change).catch(error => setError(String(error))); }}
                onUndo={() => { void action('undo', pdf.id); }} onDone={() => { void action('select', pdf.id); }} />;
              return pdf && style && <TextBoxToolbar key={pdf.id} value={style} busy={!!operation}
                onChange={change => { void panes.current.get(pdf.id)?.updateTextBoxStyle(style.target, change).catch(error => setError(String(error))); }}
                onDone={() => { void action('finish-text-box', pdf.id); }} />;
            })()}
          </WorkspaceHeader>
          {!workspace.selected[column] && (column === 'upper'
            ? <div className="welcome">
              <div className="welcome-card">
                <h1>PDFreader</h1>
                <p>打开或拖入 PDF、Word、表格、图片、Markdown 和 TXT 文件。</p>
                <div className="welcome-actions">
                  <button className="primary" disabled={workspaceBusy} onClick={() => chooseDocument('upper')}><FolderOpen20Regular />打开文档</button>
                  <button className="btn-secondary" disabled={!!operation} onClick={() => createText('markdown', 'upper')}><DocumentAdd20Regular />新建 Markdown</button>
                </div>
                <button className="welcome-sample" disabled={!!operation} onClick={() => { void queueOpen(async () => { const response = await fetch('/pdfjs/web/compressed.tracemonkey-pldi-09.pdf'); if (!response.ok) throw Error('示例文件不可用'); await openData(new Uint8Array(await response.arrayBuffer()), '示例论文.pdf'); }); }}>阅读示例论文</button>
                {!!library.book.recents.length && <section className="welcome-recent" aria-label="最近打开">
                  <h2>最近打开</h2>
                  {library.book.recents.slice(0, 5).map(item => <div key={item.fingerprint}>
                    <button disabled={workspaceBusy} title={displayPath(item.path)} onClick={() => { void openRecent(item); }}>
                      <span>{item.name}</span><small>第 {item.page} 页</small>
                    </button>
                    <button aria-label={'重新定位 ' + item.name} disabled={workspaceBusy} onClick={() => { void relocate(item); }}>重新定位</button>
                  </div>)}
                </section>}
                <div className="welcome-shortcuts" aria-label="常用快捷键">
                  <span><kbd>Ctrl</kbd>+<kbd>O</kbd> 打开</span>
                  <span><kbd>Ctrl</kbd>+<kbd>Tab</kbd> 切换标签</span>
                  <span><kbd>F6</kbd> 切换分栏</span>
                </div>
              </div>
            </div>
            : <div className="empty-column"><p>此窗格暂无文档</p>
              <button disabled={workspaceBusy} onClick={() => chooseDocument(column)}>打开文档</button>
              <button disabled={workspaceBusy} onClick={() => createText('markdown', column)}>新建 Markdown</button>
            </div>)}
        </div>)}
        {horizontalSplit && !maximized && !rightDrawer && !readingColumn && <WorkspaceSeparator vertical value={workspace.rightShare} onChange={value => resizeWorkspace('rightShare', value)} disabled={workspaceBusy} />}
        {verticalSplit && !maximized && !readingColumn && <WorkspaceSeparator value={workspace.lowerShare} onChange={value => resizeWorkspace('lowerShare', value)} disabled={workspaceBusy} />}
        {tabs.map(tab => {
          const column = columnOf(workspace, tab.id);
          const visible = !!column && visibleColumns.includes(column) && workspace.selected[column] === tab.id;
          return <div className="workspace-slot" key={tab.id} data-column={column} style={{ gridArea: column }} hidden={!visible}
            onPointerDownCapture={() => { if (column && workspaceRef.current.focus !== column) focusColumn(column); }}
            onFocusCapture={() => { if (column && workspaceRef.current.focus !== column) focusColumn(column); }}>
            {isPdfTab(tab)
              ? <DocumentPane tab={tab} active={visible} linkPreviewActive={visible && !modalRef.current && !operation} theme={colorScheme} accent={accent} palette={palette} density={density} uiFontSize={preferences.uiFontSize} scrollbarMode={preferences.scrollbarMode} selectionToolbar={preferences.selectionPopup} register={register} onEvent={readerEvent} onOpened={opened} onClose={() => { void closeTab(tab.id); }} />
              : isTextTab(tab)
                ? <Suspense fallback={null}>
                  <TextPane tab={tab} active={visible} busy={!!operation} showLineNumbers={preferences.showLineNumbers}
                    attachments={isTauri()} scrollbarMode={preferences.scrollbarMode}
                    register={registerText} onEdit={editText} onHistoryChange={updateHistoryState}
                    onMode={(id, mode) => patchText(id, { mode })}
                    onWrap={() => patchText(tab.id, { wrap: !tab.wrap })}
                    onImage={() => { imageTarget.current = tab.id; imageInput.current?.click(); }}
                    onPreviewImage={setLightboxImage}
                    onUtf8={() => patchText(tab.id, { encoding: 'UTF-8', bom: false })}
                    onChangeEncoding={tab.readonlyPreview ? () => { void reencodeReadonlyTab(tab); } : undefined}
                    onScrollbar={setScrollbarMode}
                    onImages={(id, files, position) => { void insertImages(id, files, position); }}
                    onCopy={setNotice} onError={setError} />
                </Suspense>
                : isImageTab(tab)
                  ? <ImagePane tab={tab} active={visible} busy={!!operation} registerCommand={registerCommand}
                    onDimensions={(id, width, height) => updateTabs(items => items.map(item =>
                      item.id === id && isImageTab(item) ? { ...item, width, height } : item))}
                    onOcr={isTauri() ? target => setOcr({ kind: 'image', tabId: tab.id, target }) : undefined}
                    onCopy={setNotice} onError={setError} onClose={() => { void closeTab(tab.id); }} />
                  : isSheetTab(tab)
                    ? <Suspense fallback={<div id={'document-pane-' + tab.id} className="document-pane" data-active={visible}><div className="loading" role="status">正在加载表格视图…</div></div>}>
                      <SheetPane tab={tab} active={visible} busy={!!operation} scrollbarMode={preferences.scrollbarMode}
                        registerCommand={registerCommand} onHistoryChange={updateHistoryState}
                        onPatchTab={patchSheet}
                        onChangeEncoding={isTauri() && tab.path ? () => { void runOperation('opening', () => changeSheetEncoding(tab.id)); } : undefined}
                        onScrollbar={setScrollbarMode} onCopy={setNotice} onError={setError} />
                    </Suspense>
                      : <Suspense fallback={<div id={'document-pane-' + tab.id} className="document-pane" data-active={visible}><div className="loading" role="status">正在加载 Word 视图…</div></div>}>
                        <WordPane tab={tab} active={visible} busy={!!operation} scrollbarMode={preferences.scrollbarMode}
                          registerCommand={registerCommand} registerWordHandle={registerWordHandle}
                          onScrollbar={setScrollbarMode}
                          onTranslateSelection={text => requestTranslation(tab.id, { text, page: 1 })}
                          onAskSelection={text => enqueueMaterial({ id: crypto.randomUUID(), documentId: tab.id, name: tab.name, text })}
                          onCopy={setNotice} onError={setError} onClose={() => { void closeTab(tab.id); }} />
                      </Suspense>}
          </div>;
        })}
        {extras.map(tab => {
          const column = columnOf(workspace, tab.id);
          const visible = !!column && visibleColumns.includes(column) && workspace.selected[column] === tab.id;
          return <div className="workspace-slot" key={tab.id} data-column={column} style={{ gridArea: column }} hidden={!visible}
            onPointerDownCapture={() => { if (column && workspaceRef.current.focus !== column) focusColumn(column); }}
            onFocusCapture={() => { if (column && workspaceRef.current.focus !== column) focusColumn(column); }}>
            <div id={'document-pane-' + tab.id} role="tabpanel" aria-labelledby={'document-tab-' + tab.id} className="workspace-feature">
              {tab.kind === 'translation'
                ? <WorkspaceTranslation sourceId={resolveTranslationSource(tab.source)} configuredSource={tab.source}
                  pdfs={pdfs} visible={visible} focusedPdf={active?.kind === 'pdf' ? active.id : ''} automatic={automatic}
                  signal={translationSignals[tab.id]} showMetadata={preferences.showMetadata} showOriginal={preferences.showOriginal}
                  sourceControl={sourceControl(tab.id, tab.source)} onLocate={locateTranslationSource}
                  onNotes={() => showNavigation('notes')} onOcr={isTauri() ? openOcr : undefined}
                  onSettings={providerId => openSettings('ai-providers', providerId)} disabled={!localReady || !!operation || settingsOpen} />
                : tab.kind === 'chat'
                  ? <ChatPane id={tab.id} visible={visible} incoming={chatMaterials[tab.id]} onReceive={() => setChatMaterials(previous => {
                    const next = { ...previous }; delete next[tab.id]; return next;
                  })} onTemporary={temporary => setTemporaryChat(tab.id, temporary)}
                    documents={tabs.filter(item => isPdfTab(item) || (isTextTab(item) && !item.readonlyPreview) || isWordTab(item)).map(item => ({ id: item.id, name: item.name, kind: item.kind }))}
                    getMaterial={makeMaterial} onLocate={locateMaterial} onOpenHistory={openConversation} onDeleteHistory={id => clearChatHistory([id])}
                    onNew={() => addFeature('chat', column ?? workspaceRef.current.focus)}
                    onSettings={providerId => openSettings('ai-providers', providerId)}
                    clearRevision={chatRevisions[tab.id] ?? 0} stopRegistration={(id, stop) => {
                      if (stop) chatStops.current.set(id, stop); else chatStops.current.delete(id);
                    }} />
                  : <div className="document-error" role="alert"><h2>文档无法恢复</h2><p>{missing[tab.id]}</p><button onClick={() => { void relocateWorkspace(tab); }}>重新定位</button></div>}
            </div>
          </div>;
        })}
      </section>
    </main>
    <SettingsDialog onClearChat={() => { void clearChatHistory().catch(error => setError(String(error))); }}
      onInstallUpdate={() => closeWindow(true)} installUpdateDisabled={!!operation || !layoutReady}
      open={settingsOpen} initialSection={settingsSection} initialProviderId={settingsProviderId} onClose={() => setSettingsOpen(false)} theme={theme} onTheme={setTheme}
      accent={accent} onAccent={setAccent} palette={palette} onPalette={setPalette} density={density} onDensity={setDensity}
      preferences={preferences} onPreferences={value => { void changePreferences(value); }} automatic={automatic} onAutomatic={setAutomatic}
      onRecoverDrafts={recoverableDrafts.length ? () => { setSettingsOpen(false); setRecoveryOpen(true); } : undefined}
      onRecoverPdfs={recoverablePdfs.length ? () => { setSettingsOpen(false); setPdfRecoveryOpen(true); } : undefined}
      onUpdateAvailable={setUpdateAvailable}
      documentKey={active?.kind === 'pdf' ? active.fingerprint : ''} />
    {citationTab && citationAdapter && <CitationDialog key={citationTab.id} documentName={citationTab.name} adapter={citationAdapter} onClose={() => setCitationId('')} />}
    {missingSource && <MaterialSourceDialog material={missingSource.material} reason={missingSource.reason}
      onChoose={chooseCitationSource} onClose={closeMissingSource} />}
    {encodingPrompt && <EncodingDialog name={encodingPrompt.name} initialEncoding={encodingPrompt.initialEncoding}
      reason={encodingPrompt.reason} error={encodingError} onAnswer={answerEncoding} />}
    {recoveryOpen && <DraftRecoveryDialog drafts={recoverableDrafts} onRestore={recoverTextDraft}
      onDiscard={discardTextDraft} onClose={() => setRecoveryOpen(false)} />}
    {pdfRecoveryOpen && <PdfRecoveryDialog drafts={recoverablePdfs} onRestore={recoverPdfDraft}
      onDiscard={discardPdfDraft} onClose={() => setPdfRecoveryOpen(false)} />}
    {ocr && (ocr.kind === 'pdf'
      ? <OcrDialog name={ocr.tab.name} pane={ocr.pane} page={ocr.page} onClose={() => setOcr(null)}
        onTranslate={text => requestTranslation(ocr.tab.id, { text, page: ocr.page })}
        onAsk={text => enqueueMaterial({ id: crypto.randomUUID(), documentId: ocr.tab.id, fingerprint: ocr.tab.fingerprint,
          name: ocr.tab.name, page: ocr.page, text, source: sourceFor(ocr.tab) })} />
      : <OcrDialog name={ocr.target.name} source={{ title: '离线识别图片文字', subtitle: ocr.target.subtitle, raster: ocr.target.raster }}
        onClose={() => setOcr(null)}
        onTranslate={text => requestTranslation(ocr.tabId, { text, page: 1 })}
        onAsk={text => enqueueMaterial({ id: crypto.randomUUID(), documentId: ocr.tabId, name: ocr.target.name, text })} />)}
    <ImageLightbox image={lightboxImage} onClose={() => setLightboxImage(null)} />
    <ConfirmDialogs workspace={workspace} translationConflict={translationConflict} onAnswerTranslationConflict={answerTranslationConflict}
      prompt={prompt} fallbackIsText={!!text} onAnswerLeave={answerLeave} />
    {dragging && !isTauri() && <div className="drop-target"><ArrowUpload20Regular />松开以在新标签打开文档或图片</div>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
