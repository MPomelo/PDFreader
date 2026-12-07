import { invoke } from '@tauri-apps/api/core';
import type { TextEncoding } from '../text/document';
import type { DocumentKind } from '../workspace/document-kind';
export type { DocumentKind };

export type ExplorerErrorCode =
  | 'stale_session'
  | 'stale_cursor'
  | 'stale_request'
  | 'invalid_path'
  | 'outside_root'
  | 'reparse_point'
  | 'not_found'
  | 'already_exists'
  | 'permission_denied'
  | 'not_a_directory'
  | 'not_a_file'
  | 'unauthorized'
  | 'too_large'
  | 'binary_file'
  | 'unsupported_type'
  | 'invalid_encoding'
  | 'io_error';

export type ExplorerError = {
  code: ExplorerErrorCode;
  message: string;
};

export type EntryKind = 'directory' | 'file' | 'link';
export type EntryCapability = 'document' | 'textPreview' | 'unsupported' | 'none';

export type WorkspaceFolderSession = {
  sessionId: string;
  name: string;
  path: string;
  canonicalPath: string;
  hasParent: boolean;
  reusedRoot: boolean;
};

export type ParentFolderResult = {
  session: WorkspaceFolderSession;
  targetRelativePath: string;
  targetPath: string;
};

export type FolderEntry = {
  name: string;
  relativePath: string;
  kind: EntryKind;
  capability: EntryCapability;
  documentKind: DocumentKind | null;
  size: number | null;
};

export type FolderPage = {
  sessionId: string;
  relativePath: string;
  entries: FolderEntry[];
  total: number;
  nextCursor: string | null;
  hasMore: boolean;
};

export type OpenedWorkspaceFile = {
  capability: EntryCapability;
  documentKind: DocumentKind | null;
  name: string;
  relativePath: string;
  path: string | null;
  displayPath: string | null;
  size: number;
};

export type CreateEntryKind = 'file' | 'directory';

export type CreatedWorkspaceEntry = {
  entry: FolderEntry;
  path: string | null;
  displayPath: string | null;
};

export type WorkspaceTextPreview = {
  name: string;
  relativePath: string;
  encoding: TextEncoding | null;
  bom: boolean;
  content: string | null;
  size: number;
};

export function parseExplorerError(error: unknown): ExplorerError {
  if (error && typeof error === 'object') {
    const candidate = error as Partial<ExplorerError>;
    if (typeof candidate.code === 'string' && typeof candidate.message === 'string') {
      return { code: candidate.code as ExplorerErrorCode, message: candidate.message };
    }
  }
  if (typeof error === 'string') {
    try {
      const parsed = JSON.parse(error) as Partial<ExplorerError>;
      if (typeof parsed.code === 'string' && typeof parsed.message === 'string') {
        return { code: parsed.code as ExplorerErrorCode, message: parsed.message };
      }
    } catch { /* plain text message */ }
    return { code: 'io_error', message: error };
  }
  return { code: 'io_error', message: error instanceof Error ? error.message : String(error) };
}

export function chooseWorkspaceFolder(requestId?: number) {
  return invoke<WorkspaceFolderSession | null>('choose_workspace_folder', { requestId });
}

export function openDocumentParentFolder(path: string, requestId?: number) {
  return invoke<ParentFolderResult>('open_document_parent_folder', { path, requestId });
}

export function openWorkspaceParentFolder(sessionId: string, requestId: number) {
  return invoke<WorkspaceFolderSession>('open_workspace_parent_folder', { sessionId, requestId });
}

export function listWorkspaceFolder(params: {
  sessionId: string;
  relativePath?: string;
  cursor?: string;
  limit?: number;
  refresh?: boolean;
}) {
  return invoke<FolderPage>('list_workspace_folder', params);
}

export function openWorkspaceFile(sessionId: string, relativePath: string) {
  return invoke<OpenedWorkspaceFile>('open_workspace_file', { sessionId, relativePath });
}

export function readWorkspaceTextPreview(sessionId: string, relativePath: string, encoding?: TextEncoding) {
  return invoke<WorkspaceTextPreview>('read_workspace_text_preview', { sessionId, relativePath, encoding });
}

export function createWorkspaceEntry(params: {
  sessionId: string;
  parentRelativePath?: string;
  name: string;
  kind: CreateEntryKind;
}) {
  return invoke<CreatedWorkspaceEntry>('create_workspace_entry', params);
}

export function closeWorkspaceFolder(sessionId?: string, requestId?: number) {
  return invoke<boolean>('close_workspace_folder', { sessionId, requestId });
}
