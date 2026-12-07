import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import {
  chooseWorkspaceFolder, closeWorkspaceFolder, createWorkspaceEntry, listWorkspaceFolder,
  openDocumentParentFolder, openWorkspaceFile, openWorkspaceParentFolder, parseExplorerError,
  type CreateEntryKind, type CreatedWorkspaceEntry, type ExplorerError, type FolderEntry, type WorkspaceFolderSession,
} from './ipc';

export type ActiveLocalDocument = { id: string; name: string; path: string };
export type BranchState = {
  entries: FolderEntry[]; total: number; nextCursor: string | null; hasMore: boolean;
  loading: boolean; loadingMore: boolean; error: ExplorerError | null;
};
export type TreeFeedback = { kind: 'info' | 'warning' | 'error'; message: string; canRefresh?: boolean; canRetryRoot?: boolean };
type CachedRoot = Pick<BranchState, 'entries' | 'total' | 'hasMore'>;
type RootChange = 'manual' | 'follow';

export type PlainTextPreviewRequest = { sessionId: string; relativePath: string; name: string; key: string };
export type PlainTextPreviewOutcome = { status: 'opened' } | { status: 'cancelled' } | { status: 'error'; error: ExplorerError };
export type CreateEntryOutcome = { ok: true; created: CreatedWorkspaceEntry } | { ok: false; error: ExplorerError };

const MAX_ROOT_CACHE = 8;
const emptyBranch = (loading = false): BranchState => ({ entries: [], total: 0, nextCursor: null, hasMore: false, loading, loadingMore: false, error: null });

function stripExtendedPrefix(path: string) {
  return path.replace(/\\/g, '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\//, '');
}

function normalizePathKey(path: string) {
  let clean = stripExtendedPrefix(path);
  if (clean.length > 1 && clean.endsWith('/') && !/^[a-zA-Z]:\/$/.test(clean)) clean = clean.replace(/\/+$/, '');
  return clean.toLowerCase();
}

export function relativePathWithinRoot(rootPath: string, filePath: string): string | null {
  if (!rootPath || !filePath) return null;
  const rootKey = normalizePathKey(rootPath);
  const fileKey = normalizePathKey(filePath);
  if (!fileKey.startsWith(rootKey.endsWith('/') ? rootKey : `${rootKey}/`)) return null;
  const cleanRoot = stripExtendedPrefix(rootPath).replace(/\/+$/, '');
  return stripExtendedPrefix(filePath).slice(cleanRoot.length).replace(/^\/+/, '') || null;
}

export function parentRelativePath(relativePath: string): string {
  const index = relativePath.lastIndexOf('/');
  return index < 0 ? '' : relativePath.slice(0, index);
}

export function useFolderExplorer({
  panelVisible, followActiveDocument, localDocumentCount, activeDocument, busy,
  onOpenDocument, onOpenCreatedDocument, onOpenTextPreview,
}: {
  panelVisible: boolean; followActiveDocument: boolean; localDocumentCount: number;
  activeDocument: ActiveLocalDocument | null; busy: boolean;
  onOpenDocument: (path: string) => Promise<boolean>;
  onOpenCreatedDocument: (path: string) => Promise<boolean>;
  onOpenTextPreview: (request: PlainTextPreviewRequest) => Promise<PlainTextPreviewOutcome>;
}) {
  const [session, setSession] = useState<WorkspaceFolderSession | null>(null);
  const [branches, setBranches] = useState<Record<string, BranchState>>({});
  const [expanded, setExpanded] = useState<string[]>(['']);
  const [selectedPath, setSelectedPath] = useState('');
  const [focusedPath, setFocusedPath] = useState('');
  const [locateSignal, setLocateSignal] = useState<{ path: string } | null>(null);
  const [openingNotice, setOpeningNotice] = useState('');
  const [rootChange, setRootChange] = useState<RootChange | null>(null);
  const [feedback, setFeedback] = useState<TreeFeedback | null>(null);
  const [pendingPreview, setPendingPreview] = useState<FolderEntry | null>(null);
  const [openingPreview, setOpeningPreview] = useState(false);

  const sessionRef = useRef(session); sessionRef.current = session;
  const expandedRef = useRef(expanded); expandedRef.current = expanded;
  const branchesRef = useRef(branches); branchesRef.current = branches;
  const selectedRef = useRef(selectedPath); selectedRef.current = selectedPath;
  const requestSeq = useRef(0);
  const pendingRootChange = useRef<RootChange | null>(null);
  const branchSeq = useRef(new Map<string, number>());
  const pagingBranches = useRef(new Set<string>());
  const openingFiles = useRef(new Set<string>());
  const creatingEntry = useRef(false);
  const rootCache = useRef(new Map<string, CachedRoot>());
  const lastFollowedKey = useRef('');
  const documentKey = activeDocument ? `${activeDocument.id}|${normalizePathKey(activeDocument.path)}` : '';

  const nextRequestId = () => ++requestSeq.current;
  const nextBranchSeq = (key: string) => { const v = (branchSeq.current.get(key) ?? 0) + 1; branchSeq.current.set(key, v); return v; };
  const selectAndLocate = (path: string, locate = false) => {
    setSelectedPath(path); setFocusedPath(path);
    if (locate) setLocateSignal({ path });
  };
  const reportEntryError = (parsed: ExplorerError) => {
    if (parsed.code === 'not_found') setFeedback({ kind: 'warning', message: '文件已移动或删除。', canRefresh: true });
    else setFeedback({ kind: 'error', message: parsed.message, canRefresh: parsed.code === 'io_error' });
  };

  const rememberRootCache = useCallback((curSession: WorkspaceFolderSession | null, curBranches: Record<string, BranchState>) => {
    const rootBranch = curSession && curBranches[''];
    if (!curSession || !rootBranch || rootBranch.loading || rootBranch.error) return;
    const key = normalizePathKey(curSession.canonicalPath || curSession.path);
    rootCache.current.delete(key);
    rootCache.current.set(key, { entries: rootBranch.entries, total: rootBranch.total, hasMore: rootBranch.hasMore });
    if (rootCache.current.size > MAX_ROOT_CACHE) {
      const oldest = rootCache.current.keys().next().value;
      if (oldest) rootCache.current.delete(oldest);
    }
  }, []);

  const loadBranch = useCallback(async (sessionId: string, relativePath: string, options?: { refresh?: boolean; cursor?: string; preserveExisting?: boolean }) => {
    const cursor = options?.cursor;
    const seq = nextBranchSeq(`${sessionId}:${relativePath}`);
    setBranches(prev => {
      const cur = prev[relativePath] ?? emptyBranch();
      return { ...prev, [relativePath]: { ...cur, loading: !cursor && (!options?.preserveExisting || cur.entries.length === 0), loadingMore: !!cursor, error: null } };
    });
    try {
      const page = await listWorkspaceFolder({ sessionId, relativePath: relativePath || undefined, cursor, refresh: !!options?.refresh });
      if (sessionRef.current?.sessionId !== sessionId || branchSeq.current.get(`${sessionId}:${relativePath}`) !== seq) return null;
      setBranches(prev => ({
        ...prev,
        [relativePath]: {
          entries: cursor && prev[relativePath] ? [...prev[relativePath].entries, ...page.entries] : page.entries,
          total: page.total, nextCursor: page.nextCursor, hasMore: page.hasMore, loading: false, loadingMore: false, error: null,
        },
      }));
      return page;
    } catch (error) {
      const parsed = parseExplorerError(error);
      if (parsed.code === 'stale_session' || parsed.code === 'stale_request' || sessionRef.current?.sessionId !== sessionId || branchSeq.current.get(`${sessionId}:${relativePath}`) !== seq) return null;
      setBranches(prev => ({ ...prev, [relativePath]: { ...(prev[relativePath] ?? emptyBranch()), loading: false, loadingMore: false, error: parsed } }));
      return null;
    }
  }, []);

  const activateSession = useCallback(async (nextSession: WorkspaceFolderSession, targetRelativePath?: string, useCache = false) => {
    const previous = sessionRef.current;
    if (previous && !nextSession.reusedRoot) rememberRootCache(previous, branchesRef.current);
    if (nextSession.reusedRoot && previous?.sessionId === nextSession.sessionId) {
      setFeedback(null);
      if (targetRelativePath) {
        setExpanded(cur => (cur.includes('') ? cur : ['', ...cur]));
        selectAndLocate(targetRelativePath, true);
      }
      return;
    }
    sessionRef.current = nextSession;
    setSession(nextSession);
    setFeedback(null);
    setPendingPreview(null);
    setLocateSignal(null);
    const cached = useCache ? rootCache.current.get(normalizePathKey(nextSession.canonicalPath || nextSession.path)) : undefined;
    setBranches({
      '': cached
        ? { entries: cached.entries, total: cached.total, nextCursor: null, hasMore: cached.hasMore, loading: false, loadingMore: false, error: null }
        : emptyBranch(true),
    });
    setExpanded(['']);
    selectAndLocate(targetRelativePath ?? '', false);
    const loaded = await loadBranch(nextSession.sessionId, '', { refresh: true, preserveExisting: !!cached });
    if (loaded && targetRelativePath && sessionRef.current?.sessionId === nextSession.sessionId) {
      setLocateSignal({ path: targetRelativePath });
    }
  }, [loadBranch, rememberRootCache]);

  const changeRoot = useCallback(async (
    open: (requestId: number) => Promise<{ session: WorkspaceFolderSession; targetRelativePath?: string } | null>,
    options?: { fromFollow?: boolean; notice?: string; useCache?: boolean },
  ): Promise<boolean> => {
    const kind = options?.fromFollow ? 'follow' : 'manual';
    if (!isTauri() || pendingRootChange.current === 'manual' || (pendingRootChange.current && kind === 'manual')) return false;
    const reqId = nextRequestId();
    pendingRootChange.current = kind;
    setRootChange(kind);
    setOpeningNotice(options?.notice ?? '');
    setFeedback(null);
    try {
      const result = await open(reqId);
      if (!result || reqId !== requestSeq.current) return false;
      if (kind === 'manual') lastFollowedKey.current = documentKey;
      setOpeningNotice('');
      await activateSession(result.session, result.targetRelativePath, options?.useCache);
      return true;
    } catch (error) {
      const parsed = parseExplorerError(error);
      if (reqId === requestSeq.current && parsed.code !== 'stale_request') {
        setFeedback({ kind: 'error', message: parsed.message });
      }
      return false;
    } finally {
      if (reqId === requestSeq.current) {
        pendingRootChange.current = null;
        setRootChange(null);
        setOpeningNotice('');
      }
    }
  }, [activateSession, documentKey]);

  const chooseFolder = useCallback(async () => {
    if (busy) return false;
    return changeRoot(async requestId => {
      const picked = await chooseWorkspaceFolder(requestId);
      return picked ? { session: picked } : null;
    });
  }, [busy, changeRoot]);

  const openParentOfDocument = useCallback((doc: ActiveLocalDocument, options?: { showOpeningMessage?: boolean; fromFollow?: boolean }) =>
    changeRoot(requestId => openDocumentParentFolder(doc.path, requestId), {
      useCache: true, fromFollow: options?.fromFollow,
      notice: options?.showOpeningMessage ? `正在打开《${doc.name}》所在的文件夹` : undefined,
    }), [changeRoot]);

  const openParentFolder = useCallback(async () => {
    const current = sessionRef.current;
    if (busy || !current?.hasParent) return false;
    return changeRoot(async requestId => ({
      session: await openWorkspaceParentFolder(current.sessionId, requestId),
      targetRelativePath: current.name,
    }), { useCache: true });
  }, [busy, changeRoot]);

  const closeFolder = useCallback(async () => {
    const current = sessionRef.current;
    const closingPendingRoot = pendingRootChange.current !== null;
    const reqId = nextRequestId();
    if (current) rememberRootCache(current, branchesRef.current);
    sessionRef.current = null;
    pendingRootChange.current = null;
    setRootChange(null);
    setSession(null); setBranches({}); setExpanded(['']); selectAndLocate('', false);
    setOpeningNotice(''); setFeedback(null); setPendingPreview(null); setLocateSignal(null);
    if (isTauri() && (current || closingPendingRoot)) {
      await closeWorkspaceFolder(closingPendingRoot ? undefined : current?.sessionId, reqId).catch(() => {});
    }
  }, [rememberRootCache]);

  const toggleDirectory = useCallback(async (relativePath: string) => {
    const current = sessionRef.current;
    if (!current) return;
    setFeedback(null);
    if (expandedRef.current.includes(relativePath)) { setExpanded(prev => prev.filter(i => i !== relativePath)); return; }
    setExpanded(prev => [...prev, relativePath]);
    const existing = branchesRef.current[relativePath];
    if (!existing || existing.error || (existing.entries.length === 0 && !existing.loading)) await loadBranch(current.sessionId, relativePath);
  }, [loadBranch]);

  const loadMore = useCallback(async (relativePath: string) => {
    const current = sessionRef.current;
    const branch = current && branchesRef.current[relativePath];
    if (!current || !branch?.nextCursor || branch.loading || branch.loadingMore) return;
    const key = `${current.sessionId}:${relativePath}:${branch.nextCursor}`;
    if (pagingBranches.current.has(key)) return;
    pagingBranches.current.add(key);
    try { await loadBranch(current.sessionId, relativePath, { cursor: branch.nextCursor }); }
    finally { pagingBranches.current.delete(key); }
  }, [loadBranch]);

  const refresh = useCallback(async (targetRelativePath?: string) => {
    const current = sessionRef.current;
    if (!current) return;
    setFeedback(null);
    const sessionId = current.sessionId;
    const targets = targetRelativePath !== undefined ? [targetRelativePath] : Array.from(new Set(['', ...expandedRef.current]));
    await Promise.all(targets.map(path => loadBranch(sessionId, path, { refresh: true, preserveExisting: true })));
    if (sessionRef.current?.sessionId !== sessionId) return;
    setBranches(latest => {
      const validDirs = new Set(['']), validItems = new Set(['']), queue = [''];
      while (queue.length) {
        const branch = latest[queue.shift()!];
        if (!branch) continue;
        for (const entry of branch.entries) {
          validItems.add(entry.relativePath);
          if (entry.kind === 'directory') {
            validDirs.add(entry.relativePath);
            if (expandedRef.current.includes(entry.relativePath)) queue.push(entry.relativePath);
          }
        }
      }
      setExpanded(prev => prev.filter(p => validDirs.has(p)));
      const selected = selectedRef.current;
      if (selected && !validItems.has(selected)) {
        let fallback = parentRelativePath(selected);
        while (fallback && !validDirs.has(fallback)) fallback = parentRelativePath(fallback);
        selectAndLocate(fallback, false);
      }
      return latest;
    });
  }, [loadBranch]);

  const collapseAll = useCallback(() => {
    setExpanded(['']);
    if (selectedRef.current.includes('/')) selectAndLocate('', false);
  }, []);

  const openPreviewAsPlainText = useCallback(async (entry: FolderEntry) => {
    const current = sessionRef.current;
    if (!current || entry.capability !== 'textPreview') return;
    const key = `preview:${current.sessionId}:${entry.relativePath}`;
    if (openingFiles.current.has(key)) return;
    openingFiles.current.add(key);
    setOpeningPreview(true); setFeedback(null);
    try {
      const outcome = await onOpenTextPreview({
        sessionId: current.sessionId, relativePath: entry.relativePath, name: entry.name,
        key: `${normalizePathKey(current.canonicalPath || current.path)}/${entry.relativePath.toLowerCase()}`,
      });
      if (sessionRef.current?.sessionId !== current.sessionId) return;
      if (outcome.status === 'opened') { setPendingPreview(null); setFeedback(null); }
      else if (outcome.status === 'error') { setPendingPreview(null); reportEntryError(outcome.error); }
    } finally { openingFiles.current.delete(key); setOpeningPreview(false); }
  }, [onOpenTextPreview]);

  const ensureDirectoryExpanded = useCallback(async (dirRelativePath: string) => {
    const current = sessionRef.current;
    if (!current) return;
    const ancestors = [''];
    let cursor = '';
    for (const part of dirRelativePath.split('/').filter(Boolean)) {
      cursor = cursor ? `${cursor}/${part}` : part;
      ancestors.push(cursor);
    }
    setExpanded(prev => Array.from(new Set([...prev, ...ancestors])));
    const branch = branchesRef.current[dirRelativePath];
    if (!branch || branch.error) await loadBranch(current.sessionId, dirRelativePath);
  }, [loadBranch]);

  const createEntry = useCallback(async (parentRel: string, rawName: string, kind: CreateEntryKind): Promise<CreateEntryOutcome> => {
    const current = sessionRef.current;
    if (!current) return { ok: false, error: { code: 'stale_session', message: '当前未打开文件夹，请重新打开后再试。' } };
    if (creatingEntry.current) return { ok: false, error: { code: 'io_error', message: '正在创建，请稍候。' } };
    creatingEntry.current = true; setFeedback(null); setPendingPreview(null);
    try {
      const created = await createWorkspaceEntry({ sessionId: current.sessionId, parentRelativePath: parentRel || undefined, name: rawName, kind });
      if (sessionRef.current?.sessionId !== current.sessionId) return { ok: false, error: { code: 'stale_session', message: '文件夹已切换，请重新操作。' } };
      setExpanded(prev => Array.from(new Set([...prev, '', ...(parentRel ? [parentRel] : [])])));
      await loadBranch(current.sessionId, parentRel, { refresh: true, preserveExisting: true });
      if (sessionRef.current?.sessionId !== current.sessionId) return { ok: true, created };
      selectAndLocate(created.entry.relativePath, true);
      if (kind === 'file' && created.path) {
        try {
          if (!(await onOpenCreatedDocument(created.path)) && sessionRef.current?.sessionId === current.sessionId) {
            setFeedback({ kind: 'warning', message: `文件“${created.entry.name}”已创建，但未能直接打开，可从目录树重新打开。` });
          }
        } catch {
          if (sessionRef.current?.sessionId === current.sessionId) {
            setFeedback({ kind: 'warning', message: `文件“${created.entry.name}”已创建，但打开失败，可从目录树重新打开。` });
          }
        }
      }
      return { ok: true, created };
    } catch (error) { return { ok: false, error: parseExplorerError(error) }; }
    finally { creatingEntry.current = false; }
  }, [loadBranch, onOpenCreatedDocument]);

  const openEntry = useCallback(async (entry: FolderEntry) => {
    const current = sessionRef.current;
    if (!current) return;
    selectAndLocate(entry.relativePath, false);
    if (entry.kind === 'directory') { setPendingPreview(null); await toggleDirectory(entry.relativePath); return; }
    if (entry.kind === 'link') { setPendingPreview(null); setFeedback({ kind: 'warning', message: '该条目是符号链接或目录联接，无法在目录树中打开。' }); return; }
    const key = `${current.sessionId}:${entry.relativePath}`;
    if (openingFiles.current.has(key)) return;
    openingFiles.current.add(key); setFeedback(null);
    try {
      const opened = await openWorkspaceFile(current.sessionId, entry.relativePath);
      if (sessionRef.current?.sessionId !== current.sessionId) return;
      if (opened.capability === 'document' && opened.path) { setPendingPreview(null); await onOpenDocument(opened.path); }
      else if (opened.capability === 'textPreview') setPendingPreview(entry);
      else { setPendingPreview(null); setFeedback({ kind: 'info', message: `PDFreader 暂不支持打开此文件类型（${opened.name}）。` }); }
    } catch (error) {
      setPendingPreview(null);
      const parsed = parseExplorerError(error);
      if (parsed.code !== 'stale_session') reportEntryError(parsed);
    } finally { openingFiles.current.delete(key); }
  }, [onOpenDocument, toggleDirectory]);

  const activeRelativePath = useMemo(() => (session && activeDocument?.path ? relativePathWithinRoot(session.canonicalPath || session.path, activeDocument.path) : null), [session, activeDocument?.path]);
  useEffect(() => {
    if (!panelVisible) setLocateSignal(null);
    if (!followActiveDocument || !activeDocument) { lastFollowedKey.current = ''; return; }
    if (!panelVisible || localDocumentCount < 2 || pendingRootChange.current === 'manual' || lastFollowedKey.current === documentKey) return;
    lastFollowedKey.current = documentKey;
    const current = sessionRef.current;
    const relative = current && relativePathWithinRoot(current.canonicalPath || current.path, activeDocument.path);
    if (!pendingRootChange.current && relative && !relative.includes('/')) {
      setExpanded(prev => prev.includes('') ? prev : ['', ...prev]);
      selectAndLocate(relative, true);
    } else void openParentOfDocument(activeDocument, { fromFollow: true });
  }, [panelVisible, followActiveDocument, localDocumentCount, documentKey, rootChange, openParentOfDocument]);

  useEffect(() => {
    const root = branches[''];
    if (!panelVisible || !locateSignal || locateSignal.path !== selectedPath || locateSignal.path.includes('/') ||
        !expanded.includes('') || !root?.nextCursor || root.error) return;
    if (!root.entries.some(entry => entry.relativePath.toLowerCase() === selectedPath.toLowerCase())) void loadMore('');
  }, [panelVisible, locateSignal, selectedPath, expanded, branches, loadMore]);

  useEffect(() => { if (session) rememberRootCache(session, branches); }, [session, branches, rememberRootCache]);

  return {
    session, branches, expanded, selectedPath, focusedPath, activeRelativePath, locateSignal, openingNotice, rootChanging: !!rootChange,
    feedback, pendingPreview, openingPreview, hasExpandedSubdirs: expanded.some(item => item !== ''),
    setSelectedPath, setFocusedPath, setFeedback, setPendingPreview, chooseFolder, openParentOfDocument, openParentFolder,
    closeFolder, toggleDirectory, ensureDirectoryExpanded, loadMore, refresh, collapseAll,
    openEntry, openPreviewAsPlainText, createEntry,
  };
}

export type FolderExplorerState = ReturnType<typeof useFolderExplorer>;
