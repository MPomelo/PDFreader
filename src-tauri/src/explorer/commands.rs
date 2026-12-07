use std::path::PathBuf;

use crate::{allow, AllowedFiles};

use super::{
    security::{
        classify_file_name, create_entry_in_root, normalize_create_name, parse_relative_path,
        read_directory_entries, read_text_preview_from_root, resolve_verified_target,
        user_display_path, validate_root_directory, verify_allowed_document,
    },
    session::WorkspaceExplorer,
    types::{
        CreateEntryKind, CreatedWorkspaceEntry, EntryCapability, ExplorerError,
        ExplorerErrorCode, FolderEntry, FolderPage, OpenedWorkspaceFile, ParentFolderResult,
        WorkspaceFolderSession, WorkspaceTextPreview,
    },
    DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE,
};

async fn run_blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, ExplorerError> + Send + 'static,
) -> Result<T, ExplorerError> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|error| ExplorerError::new(ExplorerErrorCode::IoError, error.to_string()))?
}

pub(super) fn prepare_document_parent(
    document_path: &str,
    files: &AllowedFiles,
) -> Result<(PathBuf, PathBuf, String), ExplorerError> {
    let canonical_doc = verify_allowed_document(document_path, files)?;
    let parent = canonical_doc
        .parent()
        .ok_or_else(|| ExplorerError::new(ExplorerErrorCode::NotADirectory, "无法确定当前文档所在的文件夹。"))?
        .to_path_buf();
    let target_relative_path = canonical_doc
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| ExplorerError::new(ExplorerErrorCode::InvalidPath, "当前文档文件名无效。"))?
        .to_string();
    Ok((canonical_doc, parent, target_relative_path))
}

pub(super) fn finalize_open_file(
    explorer: &WorkspaceExplorer,
    files: &AllowedFiles,
    session_id: &str,
    name: String,
    normalized_rel: String,
    verified_file: PathBuf,
    size: u64,
) -> Result<OpenedWorkspaceFile, ExplorerError> {
    let (capability, document_kind) = classify_file_name(&name);
    match capability {
        EntryCapability::Document => {
            let _ = explorer.active_root(session_id)?;
            let authorized = allow(verified_file.clone(), files)
                .map_err(|message| ExplorerError::new(ExplorerErrorCode::IoError, message))?;
            Ok(OpenedWorkspaceFile {
                capability,
                document_kind,
                name,
                relative_path: normalized_rel,
                path: Some(authorized),
                display_path: Some(user_display_path(&verified_file)),
                size,
            })
        }
        EntryCapability::TextPreview | EntryCapability::Unsupported => Ok(OpenedWorkspaceFile {
            capability,
            document_kind: None,
            name,
            relative_path: normalized_rel,
            path: None,
            display_path: None,
            size,
        }),
        EntryCapability::None => Err(ExplorerError::new(ExplorerErrorCode::NotAFile, "目标不是可打开的文件。")),
    }
}

pub(super) fn finalize_create_entry(
    explorer: &WorkspaceExplorer,
    files: &AllowedFiles,
    session_id: &str,
    normalized_parent: &str,
    kind: CreateEntryKind,
    entry: FolderEntry,
    final_path: PathBuf,
) -> Result<CreatedWorkspaceEntry, ExplorerError> {
    explorer.invalidate_directory_cursors(session_id, normalized_parent);
    if kind == CreateEntryKind::File {
        let _ = explorer.active_root(session_id)?;
        let authorized = allow(final_path.clone(), files)
            .map_err(|message| ExplorerError::new(ExplorerErrorCode::IoError, message))?;
        Ok(CreatedWorkspaceEntry {
            entry,
            path: Some(authorized),
            display_path: Some(user_display_path(&final_path)),
        })
    } else {
        Ok(CreatedWorkspaceEntry { entry, path: None, display_path: None })
    }
}

#[tauri::command]
pub async fn choose_workspace_folder(
    request_id: Option<u64>,
    state: tauri::State<'_, WorkspaceExplorer>,
) -> Result<Option<WorkspaceFolderSession>, ExplorerError> {
    let Some(path) = run_blocking(|| Ok(rfd::FileDialog::new().set_title("打开文件夹").pick_folder())).await? else {
        return Ok(None);
    };
    let reserved = state.reserve_request(request_id)?;
    let canonical = run_blocking(move || validate_root_directory(&path)).await?;
    state.commit_root(canonical, reserved, false).map(Some)
}

#[tauri::command]
pub async fn open_document_parent_folder(
    path: String,
    request_id: Option<u64>,
    state: tauri::State<'_, WorkspaceExplorer>,
    files: tauri::State<'_, AllowedFiles>,
) -> Result<ParentFolderResult, ExplorerError> {
    let reserved = state.reserve_request(request_id)?;
    let (canonical_doc, parent, target_relative_path) = prepare_document_parent(&path, &files)?;
    let canonical_parent = run_blocking(move || validate_root_directory(&parent)).await?;
    let session = state.commit_root(canonical_parent, reserved, true)?;
    Ok(ParentFolderResult {
        session,
        target_relative_path,
        target_path: canonical_doc.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
pub async fn open_workspace_parent_folder(
    session_id: String,
    request_id: Option<u64>,
    state: tauri::State<'_, WorkspaceExplorer>,
) -> Result<WorkspaceFolderSession, ExplorerError> {
    let root = state.active_root(&session_id)?;
    let parent = root.parent()
        .ok_or_else(|| ExplorerError::new(ExplorerErrorCode::NotADirectory, "当前文件夹已是根目录。"))?
        .to_path_buf();
    let reserved = state.reserve_request(request_id)?;
    let canonical_parent = run_blocking(move || validate_root_directory(&parent)).await?;
    state.commit_root(canonical_parent, reserved, false)
}

#[tauri::command]
pub async fn list_workspace_folder(
    session_id: String,
    relative_path: Option<String>,
    cursor: Option<String>,
    limit: Option<usize>,
    refresh: Option<bool>,
    state: tauri::State<'_, WorkspaceExplorer>,
) -> Result<FolderPage, ExplorerError> {
    let refresh = refresh.unwrap_or(false);
    let (normalized_rel, segments) = parse_relative_path(relative_path.as_deref().unwrap_or(""), true)?;
    let page_size = limit.unwrap_or(DEFAULT_PAGE_SIZE).clamp(1, MAX_PAGE_SIZE);
    if !refresh {
        if let Some(cursor_id) = cursor.as_deref() {
            return state.take_cursor_page(&session_id, &normalized_rel, cursor_id, page_size);
        }
    }
    let root = state.active_root(&session_id)?;
    let rel_for_io = normalized_rel.clone();
    let entries = run_blocking(move || {
        let (verified_dir, _, _) = resolve_verified_target(&root, &segments, true)?;
        read_directory_entries(&verified_dir, &rel_for_io)
    })
    .await?;
    state.store_listing_page(&session_id, &normalized_rel, entries, page_size, refresh)
}

#[tauri::command]
pub async fn open_workspace_file(
    session_id: String,
    relative_path: String,
    state: tauri::State<'_, WorkspaceExplorer>,
    files: tauri::State<'_, AllowedFiles>,
) -> Result<OpenedWorkspaceFile, ExplorerError> {
    let (normalized_rel, segments) = parse_relative_path(&relative_path, false)?;
    let root = state.active_root(&session_id)?;
    let name = segments
        .last()
        .cloned()
        .ok_or_else(|| ExplorerError::new(ExplorerErrorCode::InvalidPath, "目标文件名无效。"))?;
    let (verified_file, size) = run_blocking(move || {
        let (verified, _, meta) = resolve_verified_target(&root, &segments, false)?;
        Ok((verified, meta.len()))
    })
    .await?;
    finalize_open_file(&state, &files, &session_id, name, normalized_rel, verified_file, size)
}

#[tauri::command]
pub async fn read_workspace_text_preview(
    session_id: String,
    relative_path: String,
    encoding: Option<String>,
    state: tauri::State<'_, WorkspaceExplorer>,
) -> Result<WorkspaceTextPreview, ExplorerError> {
    let (normalized_rel, segments) = parse_relative_path(&relative_path, false)?;
    let root = state.active_root(&session_id)?;
    run_blocking(move || read_text_preview_from_root(&root, &normalized_rel, &segments, encoding.as_deref())).await
}

#[tauri::command]
pub async fn create_workspace_entry(
    session_id: String,
    parent_relative_path: Option<String>,
    name: String,
    kind: CreateEntryKind,
    state: tauri::State<'_, WorkspaceExplorer>,
    files: tauri::State<'_, AllowedFiles>,
) -> Result<CreatedWorkspaceEntry, ExplorerError> {
    let (normalized_parent, parent_segments) = parse_relative_path(parent_relative_path.as_deref().unwrap_or(""), true)?;
    let final_name = normalize_create_name(&name, kind)?;
    let root = state.active_root(&session_id)?;
    let parent_for_io = normalized_parent.clone();
    let (entry, final_path) = run_blocking(move || {
        create_entry_in_root(&root, &parent_for_io, &parent_segments, &final_name, kind)
    })
    .await?;
    finalize_create_entry(&state, &files, &session_id, &normalized_parent, kind, entry, final_path)
}

#[tauri::command]
pub fn close_workspace_folder(
    session_id: Option<String>,
    request_id: Option<u64>,
    state: tauri::State<'_, WorkspaceExplorer>,
) -> Result<bool, ExplorerError> {
    state.close_session(session_id.as_deref(), request_id)
}
