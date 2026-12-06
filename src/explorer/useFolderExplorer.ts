import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import {
  chooseWorkspaceFolder,
  closeWorkspaceFolder,
  createWorkspaceEntry,
  listWorkspaceFolder,
  openDocumentParentFolder,
  openWorkspaceFile,
  parseExplorerError,
  type CreateEntryKind,
  type CreatedWorkspaceEntry,
  type ExplorerError,
  type FolderEntry,
  type WorkspaceFolderSession,
} from './ipc';

export type ActiveLocalDocument = {
  id: string;
  name: string;
  path: string;
};

export type BranchState = {
  entries: FolderEntry[];
  total: number;
  nextCursor: string | null;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: ExplorerError | null;
};

export type TreeFeedback = {
  kind: 'info' | 'warning' | 'error';
  message: string;
  canRefresh?: boolean;
  canRetryRoot?: boolean;
};

type CachedRoot = {
  entries: FolderEntry[];
  total: number;
  hasMore: boolean;
  expanded: string[];
};

const MAX_ROOT_CACHE = 8;

function emptyBranch(loading = false): BranchState {
  return { entries: [], total: 0, nextCursor: null, hasMore: false, loading, loadingMore: false, error: null };
}

function normalizePathKey(path: string) {
  let clean = path.replace(/\\/g, '/');
  if (clean.startsWith('//?/UNC/')) clean = '//' + clean.slice('//?/UNC/'.length);
  else if (clean.startsWith('//?/')) clean = clean.slice('//?/'.length);
  if (clean.length > 1 && clean.endsWith('/') && !/^[a-zA-Z]:\/$/.test(clean)) {
    clean = clean.replace(/\/+$/, '');
  }
  return clean.toLowerCase();
}

export function relativePathWithinRoot(rootPath: string, filePath: string): string | null {
  if (!rootPath || !filePath) return null;
  const rootKey = normalizePathKey(rootPath);
  const fileKey = normalizePathKey(filePath);
  const prefix = rootKey.endsWith('/') ? rootKey : rootKey + '/';
  if (!fileKey.startsWith(prefix)) return null;
  // 从原始路径中按相同长度切出保留大小写的相对路径
  const cleanFile = filePath.replace(/\\/g, '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\//, '');
  const cleanRoot = rootPath.replace(/\\/g, '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\//, '').replace(/\/+$/, '');
  const rel = cleanFile.slice(cleanRoot.length).replace(/^\/+/, '');
  return rel || null;
}

export function parentRelativePath(relativePath: string): string {
  const index = relativePath.lastIndexOf('/');
  return index < 0 ? '' : relativePath.slice(0, index);
}

export type PlainTextPreviewRequest = {
  sessionId: string;
  relativePath: string;
  name: string;
  key: string;
};

export type PlainTextPreviewOutcome =
  | { status: 'opened' }
  | { status: 'cancelled' }
  | { status: 'error'; error: ExplorerError };

export type CreateEntryOutcome =
  | { ok: true; created: CreatedWorkspaceEntry }
  | { ok: false; error: ExplorerError };

export function useFolderExplorer({
  panelVisible,
  followActiveDocument,
  localDocumentCount,
  activeDocument,
  busy,
  onOpenDocument,
  onOpenCreatedDocument,
  onOpenTextPreview,
}: {
  panelVisible: boolean;
  followActiveDocument: boolean;
  localDocumentCount: number;
  activeDocument: ActiveLocalDocument | null;
  busy: boolean;
  onOpenDocument: (path: string) => Promise<boolean>;
  onOpenCreatedDocument: (path: string) => Promise<boolean>;
  onOpenTextPreview: (request: PlainTextPreviewRequest) => Promise<PlainTextPreviewOutcome>;
}) {
  const [session, setSession] = useState<WorkspaceFolderSession | null>(null);
  const [branches, setBranches] = useState<Record<string, BranchState>>({});
  const [expanded, setExpanded] = useState<string[]>(['']);
  const [selectedPath, setSelectedPath] = useState<string>('');
  const [focusedPath, setFocusedPath] = useState<string>('');
  const [locateSignal, setLocateSignal] = useState<{ path: string; seq: number } | null>(null);
  const [openingNotice, setOpeningNotice] = useState<string>('');
  const [feedback, setFeedback] = useState<TreeFeedback | null>(null);
  const [pendingPreview, setPendingPreview] = useState<FolderEntry | null>(null);
  const [openingPreview, setOpeningPreview] = useState(false);

  const sessionRef = useRef<WorkspaceFolderSession | null>(null);
  sessionRef.current = session;
  const expandedRef = useRef<string[]>(expanded);
  expandedRef.current = expanded;
  const branchesRef = useRef<Record<string, BranchState>>(branches);
  branchesRef.current = branches;
  const selectedRef = useRef<string>(selectedPath);
  selectedRef.current = selectedPath;
  const activeDocRef = useRef<ActiveLocalDocument | null>(activeDocument);
  activeDocRef.current = activeDocument;

  const requestSeq = useRef(0);
  const inFlightRootRequests = useRef(0);
  const branchSeq = useRef(new Map<string, number>());
  const openingFiles = useRef(new Set<string>());
  const creatingEntry = useRef(false);
  const rootCache = useRef(new Map<string, CachedRoot>());
  const lastFollowedKey = useRef('');

  const nextRequestId = () => ++requestSeq.current;
  const nextBranchSeq = (key: string) => {
    const value = (branchSeq.current.get(key) ?? 0) + 1;
    branchSeq.current.set(key, value);
    return value;
  };

  const rememberRootCache = useCallback((currentSession: WorkspaceFolderSession | null, currentBranches: Record<string, BranchState>, currentExpanded: string[]) => {
    if (!currentSession) return;
    const rootBranch = currentBranches[''];
    if (!rootBranch || rootBranch.loading || rootBranch.error) return;
    const key = normalizePathKey(currentSession.canonicalPath || currentSession.path);
    rootCache.current.delete(key);
    rootCache.current.set(key, {
      entries: rootBranch.entries,
      total: rootBranch.total,
      hasMore: rootBranch.hasMore,
      expanded: [...currentExpanded],
    });
    if (rootCache.current.size > MAX_ROOT_CACHE) {
      const oldest = rootCache.current.keys().next().value;
      if (oldest) rootCache.current.delete(oldest);
    }
  }, []);

  const loadBranch = useCallback(async (
    sessionId: string,
    relativePath: string,
    options?: { refresh?: boolean; cursor?: string; preserveExisting?: boolean },
  ) => {
    const refresh = !!options?.refresh;
    const cursor = options?.cursor;
    const seq = nextBranchSeq(`${sessionId}:${relativePath}`);

    setBranches(previous => {
      const current = previous[relativePath] ?? emptyBranch();
      return {
        ...previous,
        [relativePath]: {
          ...current,
          loading: !cursor && (!options?.preserveExisting || current.entries.length === 0),
          loadingMore: !!cursor,
          error: null,
        },
      };
    });

    try {
      const page = await listWorkspaceFolder({
        sessionId,
        relativePath: relativePath || undefined,
        cursor,
        refresh,
      });
      if (sessionRef.current?.sessionId !== sessionId) return null;
      if (branchSeq.current.get(`${sessionId}:${relativePath}`) !== seq) return null;

      setBranches(previous => {
        const current = previous[relativePath];
        const merged = cursor && current ? [...current.entries, ...page.entries] : page.entries;
        return {
          ...previous,
          [relativePath]: {
            entries: merged,
            total: page.total,
            nextCursor: page.nextCursor,
            hasMore: page.hasMore,
            loading: false,
            loadingMore: false,
            error: null,
          },
        };
      });
      return page;
    } catch (error) {
      const parsed = parseExplorerError(error);
      if (parsed.code === 'stale_session' || parsed.code === 'stale_request') return null;
      if (sessionRef.current?.sessionId !== sessionId) return null;
      if (branchSeq.current.get(`${sessionId}:${relativePath}`) !== seq) return null;

      setBranches(previous => {
        const current = previous[relativePath] ?? emptyBranch();
        return {
          ...previous,
          [relativePath]: { ...current, loading: false, loadingMore: false, error: parsed },
        };
      });
      return null;
    }
  }, []);

  const activateSession = useCallback(async (
    nextSession: WorkspaceFolderSession,
    targetRelativePath?: string,
    useCache = false,
  ) => {
    const previous = sessionRef.current;
    if (previous && !nextSession.reusedRoot) {
      rememberRootCache(previous, branchesRef.current, expandedRef.current);
    }

    if (nextSession.reusedRoot && previous?.sessionId === nextSession.sessionId) {
      setFeedback(null);
      if (targetRelativePath) {
        setExpanded(current => (current.includes('') ? current : ['', ...current]));
        setSelectedPath(targetRelativePath);
        setFocusedPath(targetRelativePath);
        setLocateSignal(prev => ({ path: targetRelativePath, seq: (prev?.seq ?? 0) + 1 }));
      }
      return;
    }

    sessionRef.current = nextSession;
    setSession(nextSession);
    setFeedback(null);
    setPendingPreview(null);

    const cacheKey = normalizePathKey(nextSession.canonicalPath || nextSession.path);
    const cached = useCache ? rootCache.current.get(cacheKey) : undefined;
    if (cached) {
      setBranches({
        '': {
          entries: cached.entries,
          total: cached.total,
          nextCursor: null,
          hasMore: cached.hasMore,
          loading: false,
          loadingMore: false,
          error: null,
        },
      });
      setExpanded(['']);
    } else {
      setBranches({ '': emptyBranch(true) });
      setExpanded(['']);
    }

    if (targetRelativePath) {
      setSelectedPath(targetRelativePath);
      setFocusedPath(targetRelativePath);
    } else {
      setSelectedPath('');
      setFocusedPath('');
    }

    const loaded = await loadBranch(nextSession.sessionId, '', { refresh: true, preserveExisting: !!cached });
    if (loaded && targetRelativePath && sessionRef.current?.sessionId === nextSession.sessionId) {
      setLocateSignal(prev => ({ path: targetRelativePath, seq: (prev?.seq ?? 0) + 1 }));
    }
  }, [loadBranch, rememberRootCache]);

  const chooseFolder = useCallback(async (): Promise<boolean> => {
    if (!isTauri() || busy) return false;
    const reqId = nextRequestId();
    setFeedback(null);
    try {
      const picked = await chooseWorkspaceFolder(reqId);
      if (!picked) return false;
      if (reqId !== requestSeq.current) return false;
      setOpeningNotice('');
      await activateSession(picked, undefined, false);
      return true;
    } catch (error) {
      const parsed = parseExplorerError(error);
      if (parsed.code === 'stale_request') return false;
      setFeedback({ kind: 'error', message: parsed.message });
      return false;
    }
  }, [activateSession, busy]);

  const openParentOfDocument = useCallback(async (
    doc: ActiveLocalDocument,
    options?: { showOpeningMessage?: boolean; fromFollow?: boolean },
  ): Promise<boolean> => {
    if (!isTauri()) return false;
    const reqId = nextRequestId();
    inFlightRootRequests.current += 1;
    if (options?.showOpeningMessage) {
      setOpeningNotice(`正在打开《${doc.name}》所在的文件夹`);
    }
    setFeedback(null);
    try {
      const result = await openDocumentParentFolder(doc.path, reqId);
      if (reqId !== requestSeq.current) return false;
      setOpeningNotice('');
      await activateSession(result.session, result.targetRelativePath, true);
      return true;
    } catch (error) {
      if (reqId === requestSeq.current) setOpeningNotice('');
      const parsed = parseExplorerError(error);
      if (parsed.code === 'stale_request') return false;
      if (!options?.fromFollow || sessionRef.current) {
        setFeedback({ kind: 'error', message: parsed.message });
      }
      return false;
    } finally {
      inFlightRootRequests.current = Math.max(0, inFlightRootRequests.current - 1);
    }
  }, [activateSession]);

  const closeFolder = useCallback(async () => {
    const current = sessionRef.current;
    const reqId = nextRequestId();
    if (current) {
      rememberRootCache(current, branchesRef.current, expandedRef.current);
    }
    sessionRef.current = null;
    setSession(null);
    setBranches({});
    setExpanded(['']);
    setSelectedPath('');
    setFocusedPath('');
    setOpeningNotice('');
    setFeedback(null);
    setPendingPreview(null);
    lastFollowedKey.current = '';
    if (isTauri() && current) {
      await closeWorkspaceFolder(current.sessionId, reqId).catch(() => {});
    }
  }, [rememberRootCache]);

  const toggleDirectory = useCallback(async (relativePath: string) => {
    const current = sessionRef.current;
    if (!current) return;
    setFeedback(null);
    const isExpanded = expandedRef.current.includes(relativePath);
    if (isExpanded) {
      setExpanded(prev => prev.filter(item => item !== relativePath));
      return;
    }
    setExpanded(prev => [...prev, relativePath]);
    const existing = branchesRef.current[relativePath];
    if (!existing || existing.error || (existing.entries.length === 0 && !existing.loading)) {
      await loadBranch(current.sessionId, relativePath);
    }
  }, [loadBranch]);

  const loadMore = useCallback(async (relativePath: string) => {
    const current = sessionRef.current;
    if (!current) return;
    const branch = branchesRef.current[relativePath];
    if (!branch?.nextCursor || branch.loadingMore) return;
    await loadBranch(current.sessionId, relativePath, { cursor: branch.nextCursor });
  }, [loadBranch]);

  const refresh = useCallback(async (targetRelativePath?: string) => {
    const current = sessionRef.current;
    if (!current) return;
    setFeedback(null);
    const sessionId = current.sessionId;
    const targets = targetRelativePath !== undefined
      ? [targetRelativePath]
      : Array.from(new Set(['', ...expandedRef.current]));
    await Promise.all(targets.map(path => loadBranch(sessionId, path, { refresh: true, preserveExisting: true })));
    if (sessionRef.current?.sessionId !== sessionId) return;

    // 清理已经从父目录消失的展开节点与选中项，选中回退到最近可见父目录
    setBranches(latestBranches => {
      const validDirs = new Set<string>(['']);
      const validItems = new Set<string>(['']);
      const queue = [''];
      while (queue.length) {
        const dir = queue.shift()!;
        const branch = latestBranches[dir];
        if (!branch) continue;
        for (const entry of branch.entries) {
          validItems.add(entry.relativePath);
          if (entry.kind === 'directory') {
            validDirs.add(entry.relativePath);
            if (expandedRef.current.includes(entry.relativePath)) {
              queue.push(entry.relativePath);
            }
          }
        }
      }
      setExpanded(prev => prev.filter(path => validDirs.has(path)));
      const selected = selectedRef.current;
      if (selected && !validItems.has(selected)) {
        let fallback = parentRelativePath(selected);
        while (fallback && !validDirs.has(fallback)) {
          fallback = parentRelativePath(fallback);
        }
        setSelectedPath(fallback);
        setFocusedPath(fallback);
      }
      return latestBranches;
    });
  }, [loadBranch]);

  const collapseAll = useCallback(() => {
    setExpanded(['']);
    if (selectedRef.current && selectedRef.current.includes('/')) {
      setSelectedPath('');
      setFocusedPath('');
    }
  }, []);

  const openPreviewAsPlainText = useCallback(async (entry: FolderEntry) => {
    const current = sessionRef.current;
    if (!current || entry.capability !== 'textPreview') return;
    const key = `preview:${current.sessionId}:${entry.relativePath}`;
    if (openingFiles.current.has(key)) return;
    openingFiles.current.add(key);
    setOpeningPreview(true);
    setFeedback(null);
    try {
      const previewKey = `${normalizePathKey(current.canonicalPath || current.path)}/${entry.relativePath.toLowerCase()}`;
      const outcome = await onOpenTextPreview({
        sessionId: current.sessionId,
        relativePath: entry.relativePath,
        name: entry.name,
        key: previewKey,
      });
      if (sessionRef.current?.sessionId !== current.sessionId) return;
      if (outcome.status === 'opened') {
        setPendingPreview(null);
        setFeedback(null);
      } else if (outcome.status === 'error') {
        setPendingPreview(null);
        if (outcome.error.code === 'not_found') {
          setFeedback({ kind: 'warning', message: '文件已移动或删除。', canRefresh: true });
        } else {
          setFeedback({
            kind: 'error',
            message: outcome.error.message,
            canRefresh: outcome.error.code === 'io_error',
          });
        }
      }
    } finally {
      openingFiles.current.delete(key);
      setOpeningPreview(false);
    }
  }, [onOpenTextPreview]);

  const ensureDirectoryExpanded = useCallback(async (dirRelativePath: string) => {
    const current = sessionRef.current;
    if (!current) return;
    const ancestors: string[] = [''];
    if (dirRelativePath) {
      const parts = dirRelativePath.split('/').filter(Boolean);
      let cursor = '';
      for (const part of parts) {
        cursor = cursor ? `${cursor}/${part}` : part;
        ancestors.push(cursor);
      }
    }
    setExpanded(prev => {
      const next = new Set(prev);
      for (const item of ancestors) next.add(item);
      return Array.from(next);
    });
    const branch = branchesRef.current[dirRelativePath];
    if (!branch || branch.error) {
      await loadBranch(current.sessionId, dirRelativePath);
    }
  }, [loadBranch]);

  const createEntry = useCallback(async (
    parentRel: string,
    rawName: string,
    kind: CreateEntryKind,
  ): Promise<CreateEntryOutcome> => {
    const current = sessionRef.current;
    if (!current) {
      return { ok: false, error: { code: 'stale_session', message: '当前未打开文件夹，请重新打开后再试。' } };
    }
    if (creatingEntry.current) {
      return { ok: false, error: { code: 'io_error', message: '正在创建，请稍候。' } };
    }
    creatingEntry.current = true;
    setFeedback(null);
    setPendingPreview(null);
    try {
      const created = await createWorkspaceEntry({
        sessionId: current.sessionId,
        parentRelativePath: parentRel || undefined,
        name: rawName,
        kind,
      });
      if (sessionRef.current?.sessionId !== current.sessionId) {
        return { ok: false, error: { code: 'stale_session', message: '文件夹已切换，请重新操作。' } };
      }
      setExpanded(prev => {
        const next = new Set(prev);
        next.add('');
        if (parentRel) next.add(parentRel);
        return Array.from(next);
      });
      await loadBranch(current.sessionId, parentRel, { refresh: true, preserveExisting: true });
      if (sessionRef.current?.sessionId !== current.sessionId) {
        return { ok: true, created };
      }
      setSelectedPath(created.entry.relativePath);
      setFocusedPath(created.entry.relativePath);
      setLocateSignal(prev => ({ path: created.entry.relativePath, seq: (prev?.seq ?? 0) + 1 }));

      if (kind === 'file' && created.path) {
        try {
          const opened = await onOpenCreatedDocument(created.path);
          if (!opened && sessionRef.current?.sessionId === current.sessionId) {
            setFeedback({
              kind: 'warning',
              message: `文件“${created.entry.name}”已创建，但未能直接打开，可从目录树重新打开。`,
            });
          }
        } catch {
          if (sessionRef.current?.sessionId === current.sessionId) {
            setFeedback({
              kind: 'warning',
              message: `文件“${created.entry.name}”已创建，但打开失败，可从目录树重新打开。`,
            });
          }
        }
      }
      return { ok: true, created };
    } catch (error) {
      return { ok: false, error: parseExplorerError(error) };
    } finally {
      creatingEntry.current = false;
    }
  }, [loadBranch, onOpenCreatedDocument]);

  const openEntry = useCallback(async (entry: FolderEntry) => {
    const current = sessionRef.current;
    if (!current) return;
    setSelectedPath(entry.relativePath);
    setFocusedPath(entry.relativePath);
    if (entry.kind === 'directory') {
      setPendingPreview(null);
      await toggleDirectory(entry.relativePath);
      return;
    }
    if (entry.kind === 'link') {
      setPendingPreview(null);
      setFeedback({ kind: 'warning', message: '该条目是符号链接或目录联接，无法在目录树中打开。' });
      return;
    }
    const key = `${current.sessionId}:${entry.relativePath}`;
    if (openingFiles.current.has(key)) return;
    openingFiles.current.add(key);
    setFeedback(null);
    try {
      const opened = await openWorkspaceFile(current.sessionId, entry.relativePath);
      if (sessionRef.current?.sessionId !== current.sessionId) return;
      if (opened.capability === 'document' && opened.path) {
        setPendingPreview(null);
        await onOpenDocument(opened.path);
      } else if (opened.capability === 'textPreview') {
        setPendingPreview(entry);
      } else {
        setPendingPreview(null);
        setFeedback({ kind: 'info', message: `PDFreader 暂不支持打开此文件类型（${opened.name}）。` });
      }
    } catch (error) {
      setPendingPreview(null);
      const parsed = parseExplorerError(error);
      if (parsed.code === 'stale_session') return;
      if (parsed.code === 'not_found') {
        setFeedback({ kind: 'warning', message: '文件已移动或删除。', canRefresh: true });
      } else {
        setFeedback({ kind: 'error', message: parsed.message, canRefresh: parsed.code === 'io_error' });
      }
    } finally {
      openingFiles.current.delete(key);
    }
  }, [onOpenDocument, toggleDirectory]);

  // 自动跟随当前活动本地文档（仅面板可见、开启跟随、且本地文档标签 >= 2 时生效）
  useEffect(() => {
    if (!panelVisible || !followActiveDocument || localDocumentCount < 2 || !activeDocument?.path || !isTauri()) {
      return;
    }
    const current = sessionRef.current;
    const followKey = `${normalizePathKey(activeDocument.path)}|${current?.sessionId ?? ''}`;
    if (lastFollowedKey.current === followKey && current) return;
    lastFollowedKey.current = followKey;

    // 同目录切换且无在途切换请求时，只更新高亮与定位，不触发目录切换 IPC
    if (current && inFlightRootRequests.current === 0) {
      const sameDirRel = relativePathWithinRoot(current.canonicalPath || current.path, activeDocument.path);
      if (sameDirRel && !sameDirRel.includes('/')) {
        nextRequestId();
        setSelectedPath(sameDirRel);
        setFocusedPath(sameDirRel);
        setLocateSignal(prev => ({ path: sameDirRel, seq: (prev?.seq ?? 0) + 1 }));
        return;
      }
    }
    void openParentOfDocument(activeDocument, { fromFollow: true });
  }, [panelVisible, followActiveDocument, localDocumentCount, activeDocument?.path, activeDocument?.id, openParentOfDocument]);

  // 当面板重新隐藏时重置跟随签名，以便再次展开时按最新活动文档同步
  useEffect(() => {
    if (!panelVisible) {
      lastFollowedKey.current = '';
    }
  }, [panelVisible]);

  // 活动文档位于当前根目录内时，同步高亮已加载的对应条目
  const activeRelativePath = useMemo(() => {
    if (!session || !activeDocument?.path) return null;
    return relativePathWithinRoot(session.canonicalPath || session.path, activeDocument.path);
  }, [session, activeDocument?.path]);

  // 当已有根目录且处于打开状态时同步缓存
  useEffect(() => {
    if (session) {
      rememberRootCache(session, branches, expanded);
    }
  }, [session, branches, expanded, rememberRootCache]);

  const hasExpandedSubdirs = expanded.some(item => item !== '');

  return {
    session,
    branches,
    expanded,
    selectedPath,
    focusedPath,
    activeRelativePath,
    locateSignal,
    openingNotice,
    feedback,
    pendingPreview,
    openingPreview,
    hasExpandedSubdirs,
    setSelectedPath,
    setFocusedPath,
    setFeedback,
    setPendingPreview,
    chooseFolder,
    openParentOfDocument,
    closeFolder,
    toggleDirectory,
    ensureDirectoryExpanded,
    loadMore,
    refresh,
    collapseAll,
    openEntry,
    openPreviewAsPlainText,
    createEntry,
  };
}

export type FolderExplorerState = ReturnType<typeof useFolderExplorer>;
