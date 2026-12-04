use serde::{Deserialize, Serialize};
use std::{
    cmp::Ordering,
    collections::{HashMap, VecDeque},
    fs::{self, File, OpenOptions},
    io,
    path::{Component, Path, PathBuf},
    sync::Mutex,
};

use crate::{allow, document_extension, document_kind_for_path, text, AllowedFiles};

pub const DEFAULT_PAGE_SIZE: usize = 200;
const MAX_PAGE_SIZE: usize = 500;
const MAX_CURSOR_SNAPSHOTS: usize = 32;
pub const PREVIEW_TEXT_LIMIT: usize = 8 * 1024 * 1024;
const MAX_NAME_CHARS: usize = 200;
const MAX_DISPLAY_PATH_CHARS: usize = 248;

const TEXT_PREVIEW_EXTENSIONS: &[&str] = &[
    "log", "json", "jsonl", "yaml", "yml", "toml", "ini", "conf", "xml", "html", "css",
];
const TEXT_PREVIEW_NAMES: &[&str] = &["README", "LICENSE"];
const RESERVED_WINDOWS_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL",
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
#[cfg(windows)]
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
#[cfg(windows)]
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

#[cfg(windows)]
extern "system" {
    fn GetFinalPathNameByHandleW(
        h_file: *mut core::ffi::c_void,
        lpsz_file_path: *mut u16,
        cch_file_path: u32,
        dw_flags: u32,
    ) -> u32;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ExplorerErrorCode {
    StaleSession,
    StaleCursor,
    StaleRequest,
    InvalidPath,
    OutsideRoot,
    ReparsePoint,
    NotFound,
    PermissionDenied,
    NotADirectory,
    NotAFile,
    Unauthorized,
    AlreadyExists,
    TooLarge,
    BinaryFile,
    UnsupportedType,
    InvalidEncoding,
    IoError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplorerError {
    pub code: ExplorerErrorCode,
    pub message: String,
}

impl ExplorerError {
    pub fn new(code: ExplorerErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }

    fn from_io(error: io::Error, context: &str) -> Self {
        match error.kind() {
            io::ErrorKind::NotFound => Self::new(ExplorerErrorCode::NotFound, format!("{context}不存在，可能已被移动或删除。")),
            io::ErrorKind::PermissionDenied => Self::new(ExplorerErrorCode::PermissionDenied, format!("没有权限访问{context}。")),
            _ => Self::new(ExplorerErrorCode::IoError, format!("无法访问{context}：{error}")),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EntryKind {
    Directory,
    File,
    Link,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EntryCapability {
    Document,
    TextPreview,
    Unsupported,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DocumentKind {
    Pdf,
    Markdown,
    Txt,
    Image,
    Sheet,
    Word,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFolderSession {
    pub session_id: String,
    pub name: String,
    pub path: String,
    pub canonical_path: String,
    pub reused_root: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParentFolderResult {
    pub session: WorkspaceFolderSession,
    pub target_relative_path: String,
    pub target_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderEntry {
    pub name: String,
    pub relative_path: String,
    pub kind: EntryKind,
    pub capability: EntryCapability,
    pub document_kind: Option<DocumentKind>,
    pub size: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderPage {
    pub session_id: String,
    pub relative_path: String,
    pub entries: Vec<FolderEntry>,
    pub total: usize,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedWorkspaceFile {
    pub capability: EntryCapability,
    pub document_kind: Option<DocumentKind>,
    pub name: String,
    pub relative_path: String,
    pub path: Option<String>,
    pub display_path: Option<String>,
    pub size: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CreateEntryKind {
    File,
    Directory,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedWorkspaceEntry {
    pub entry: FolderEntry,
    pub path: Option<String>,
    pub display_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTextPreview {
    pub name: String,
    pub relative_path: String,
    pub encoding: Option<&'static str>,
    pub bom: bool,
    pub content: Option<String>,
    pub size: u64,
}

struct PageSnapshot {
    relative_path: String,
    entries: Vec<FolderEntry>,
    offset: usize,
}

struct FolderSession {
    id: String,
    root: PathBuf,
    name: String,
    display_path: String,
    canonical_path: String,
    cursors: HashMap<String, PageSnapshot>,
    cursor_order: VecDeque<String>,
}

impl FolderSession {
    fn info(&self, reused_root: bool) -> WorkspaceFolderSession {
        WorkspaceFolderSession {
            session_id: self.id.clone(),
            name: self.name.clone(),
            path: self.display_path.clone(),
            canonical_path: self.canonical_path.clone(),
            reused_root,
        }
    }

    fn invalidate_directory_cursors(&mut self, relative_path: &str) {
        self.cursors.retain(|_, snapshot| snapshot.relative_path != relative_path);
        self.cursor_order.retain(|cursor| self.cursors.contains_key(cursor));
    }

    fn insert_cursor(&mut self, cursor_id: String, snapshot: PageSnapshot) {
        while self.cursor_order.len() >= MAX_CURSOR_SNAPSHOTS {
            if let Some(oldest) = self.cursor_order.pop_front() {
                self.cursors.remove(&oldest);
            }
        }
        self.cursors.insert(cursor_id.clone(), snapshot);
        self.cursor_order.push_back(cursor_id);
    }
}

#[derive(Default)]
struct ExplorerInner {
    next_session: u64,
    next_cursor: u64,
    last_request_id: u64,
    session: Option<FolderSession>,
}

#[derive(Default)]
pub struct WorkspaceExplorer(Mutex<ExplorerInner>);

impl WorkspaceExplorer {
    fn lock_inner(&self) -> Result<std::sync::MutexGuard<'_, ExplorerInner>, ExplorerError> {
        self.0.lock().map_err(|_| ExplorerError::new(ExplorerErrorCode::IoError, "文件夹状态暂不可用。"))
    }

    fn reserve_request(&self, request_id: Option<u64>) -> Result<u64, ExplorerError> {
        let mut inner = self.lock_inner()?;
        if let Some(req) = request_id {
            if req < inner.last_request_id {
                return Err(ExplorerError::new(ExplorerErrorCode::StaleRequest, "目录切换请求已过时。"));
            }
            inner.last_request_id = req;
            Ok(req)
        } else {
            inner.last_request_id = inner.last_request_id.saturating_add(1);
            Ok(inner.last_request_id)
        }
    }

    fn commit_root(
        &self,
        canonical_root: PathBuf,
        request_id: u64,
        reuse_if_same: bool,
    ) -> Result<WorkspaceFolderSession, ExplorerError> {
        let mut inner = self.lock_inner()?;
        if request_id < inner.last_request_id {
            return Err(ExplorerError::new(ExplorerErrorCode::StaleRequest, "目录切换请求已过时。"));
        }
        if reuse_if_same {
            if let Some(existing) = inner.session.as_ref() {
                if same_canonical_path(&existing.root, &canonical_root) {
                    return Ok(existing.info(true));
                }
            }
        }
        inner.next_session = inner.next_session.saturating_add(1);
        let id = format!("folder-{}", inner.next_session);
        let display_path = user_display_path(&canonical_root);
        let name = folder_display_name(&canonical_root, &display_path);
        let canonical_path = canonical_root.to_string_lossy().into_owned();
        let session = FolderSession {
            id,
            root: canonical_root,
            name,
            display_path,
            canonical_path,
            cursors: HashMap::new(),
            cursor_order: VecDeque::new(),
        };
        let info = session.info(false);
        inner.session = Some(session);
        Ok(info)
    }

    fn active_root(&self, session_id: &str) -> Result<PathBuf, ExplorerError> {
        let inner = self.lock_inner()?;
        match inner.session.as_ref() {
            Some(session) if session.id == session_id => Ok(session.root.clone()),
            _ => Err(ExplorerError::new(ExplorerErrorCode::StaleSession, "当前文件夹会话已过期，请重新打开文件夹。")),
        }
    }

    fn take_cursor_page(
        &self,
        session_id: &str,
        relative_path: &str,
        cursor: &str,
        page_size: usize,
    ) -> Result<FolderPage, ExplorerError> {
        let mut inner = self.lock_inner()?;
        let Some(session) = inner.session.as_mut() else {
            return Err(ExplorerError::new(ExplorerErrorCode::StaleSession, "当前文件夹会话已过期，请重新打开文件夹。"));
        };
        if session.id != session_id {
            return Err(ExplorerError::new(ExplorerErrorCode::StaleSession, "当前文件夹会话已过期，请重新打开文件夹。"));
        }
        let Some(snapshot) = session.cursors.get_mut(cursor) else {
            return Err(ExplorerError::new(ExplorerErrorCode::StaleCursor, "目录分页已过期，请刷新后重试。"));
        };
        if snapshot.relative_path != relative_path {
            return Err(ExplorerError::new(ExplorerErrorCode::StaleCursor, "目录分页游标与目标路径不匹配，请刷新后重试。"));
        }
        let total = snapshot.entries.len();
        let start = snapshot.offset.min(total);
        let end = (start + page_size).min(total);
        let entries = snapshot.entries[start..end].to_vec();
        snapshot.offset = end;
        let has_more = end < total;
        let next_cursor = if has_more {
            Some(cursor.to_string())
        } else {
            session.cursors.remove(cursor);
            session.cursor_order.retain(|id| id != cursor);
            None
        };
        Ok(FolderPage {
            session_id: session_id.to_string(),
            relative_path: relative_path.to_string(),
            entries,
            total,
            next_cursor,
            has_more,
        })
    }

    fn store_listing_page(
        &self,
        session_id: &str,
        relative_path: &str,
        all_entries: Vec<FolderEntry>,
        page_size: usize,
        refresh: bool,
    ) -> Result<FolderPage, ExplorerError> {
        let mut inner = self.lock_inner()?;
        let next_cursor_num = inner.next_cursor.saturating_add(1);
        let Some(session) = inner.session.as_mut() else {
            return Err(ExplorerError::new(ExplorerErrorCode::StaleSession, "当前文件夹会话已过期，请重新打开文件夹。"));
        };
        if session.id != session_id {
            return Err(ExplorerError::new(ExplorerErrorCode::StaleSession, "当前文件夹会话已过期，请重新打开文件夹。"));
        }
        if refresh {
            session.invalidate_directory_cursors(relative_path);
        }
        let total = all_entries.len();
        let end = page_size.min(total);
        let entries = all_entries[..end].to_vec();
        let has_more = end < total;
        let next_cursor = if has_more {
            let cursor_id = format!("cursor-{next_cursor_num}");
            session.insert_cursor(
                cursor_id.clone(),
                PageSnapshot {
                    relative_path: relative_path.to_string(),
                    entries: all_entries,
                    offset: end,
                },
            );
            inner.next_cursor = next_cursor_num;
            Some(cursor_id)
        } else {
            None
        };
        Ok(FolderPage {
            session_id: session_id.to_string(),
            relative_path: relative_path.to_string(),
            entries,
            total,
            next_cursor,
            has_more,
        })
    }

    fn invalidate_directory_cursors(&self, session_id: &str, relative_path: &str) {
        if let Ok(mut inner) = self.lock_inner() {
            if let Some(session) = inner.session.as_mut() {
                if session.id == session_id {
                    session.invalidate_directory_cursors(relative_path);
                }
            }
        }
    }

    pub fn close_session(&self, session_id: Option<&str>, request_id: Option<u64>) -> Result<bool, ExplorerError> {
        let mut inner = self.lock_inner()?;
        if let Some(req) = request_id {
            if req < inner.last_request_id {
                return Ok(false);
            }
            inner.last_request_id = req;
        }
        let Some(current) = inner.session.as_ref() else {
            return Ok(false);
        };
        if let Some(expected) = session_id {
            if current.id != expected {
                return Ok(false);
            }
        }
        inner.session = None;
        Ok(true)
    }
}

pub fn user_display_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return stripped.to_string();
        }
    }
    raw.into_owned()
}

fn folder_display_name(canonical: &Path, display: &str) -> String {
    if let Some(name) = canonical.file_name().and_then(|s| s.to_str()) {
        if !name.is_empty() {
            return name.to_string();
        }
    }
    display.to_string()
}

fn same_canonical_path(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    {
        left.to_string_lossy().eq_ignore_ascii_case(&right.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

#[cfg(windows)]
fn has_reparse_attribute(attributes: u32) -> bool {
    (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0
}

fn is_reparse_or_symlink(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if has_reparse_attribute(meta.file_attributes()) {
            return true;
        }
    }
    false
}

pub fn classify_file_name(name: &str) -> (EntryCapability, Option<DocumentKind>) {
    let path = Path::new(name);
    if let Some(doc_kind) = document_kind_for_path(path) {
        return (EntryCapability::Document, Some(doc_kind));
    }
    if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
        if TEXT_PREVIEW_EXTENSIONS.iter().any(|candidate| ext.eq_ignore_ascii_case(candidate)) {
            return (EntryCapability::TextPreview, None);
        }
        return (EntryCapability::Unsupported, None);
    }
    if TEXT_PREVIEW_NAMES.iter().any(|candidate| name.eq_ignore_ascii_case(candidate)) {
        return (EntryCapability::TextPreview, None);
    }
    (EntryCapability::Unsupported, None)
}

pub fn validate_path_segment(segment: &str) -> Result<(), ExplorerError> {
    if segment.is_empty() || segment == "." || segment == ".." {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "目录路径包含无效分段。"));
    }
    if segment.chars().any(|ch| ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')) {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "路径名称包含不支持的字符或设备语法。"));
    }
    if segment.ends_with('.') || segment.ends_with(' ') {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "路径名称不能以点或空格结尾。"));
    }
    let stem = segment.split('.').next().unwrap_or(segment);
    if RESERVED_WINDOWS_NAMES.iter().any(|reserved| stem.eq_ignore_ascii_case(reserved)) {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "路径名称不能使用系统保留设备名。"));
    }
    Ok(())
}

pub fn parse_relative_path(raw: &str, allow_empty: bool) -> Result<(String, Vec<String>), ExplorerError> {
    if raw.is_empty() {
        return if allow_empty {
            Ok((String::new(), Vec::new()))
        } else {
            Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "目标路径不能为空。"))
        };
    }
    if raw.contains('\0') || raw.contains(':') || raw.contains('\\') || raw.starts_with('/') || raw.ends_with('/') {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "目标路径必须是当前文件夹内的相对路径。"));
    }
    let mut segments = Vec::new();
    for segment in raw.split('/') {
        validate_path_segment(segment)?;
        segments.push(segment.to_string());
    }
    Ok((segments.join("/"), segments))
}

#[cfg(windows)]
fn final_path_from_handle(file: &File) -> Result<PathBuf, ExplorerError> {
    use std::ffi::OsString;
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};

    let handle = file.as_raw_handle();
    let needed = unsafe { GetFinalPathNameByHandleW(handle, std::ptr::null_mut(), 0, 0) };
    if needed == 0 {
        return Err(ExplorerError::from_io(io::Error::last_os_error(), "目标路径"));
    }
    let mut buffer = vec![0u16; needed as usize];
    let len = unsafe { GetFinalPathNameByHandleW(handle, buffer.as_mut_ptr(), needed, 0) };
    if len == 0 || len >= needed {
        return Err(ExplorerError::from_io(io::Error::last_os_error(), "目标路径"));
    }
    Ok(PathBuf::from(OsString::from_wide(&buffer[..len as usize])))
}

#[cfg(not(windows))]
fn final_path_from_handle(_file: &File) -> Result<PathBuf, ExplorerError> {
    Err(ExplorerError::new(ExplorerErrorCode::IoError, "非 Windows 平台路径句柄解析不可用。"))
}

fn verify_within_root(final_path: &Path, canonical_root: &Path, expected_segments: &[String]) -> Result<(), ExplorerError> {
    let root_components: Vec<Component<'_>> = canonical_root.components().collect();
    let target_components: Vec<Component<'_>> = final_path.components().collect();
    if target_components.len() != root_components.len() + expected_segments.len() {
        return Err(ExplorerError::new(ExplorerErrorCode::OutsideRoot, "目标路径超出当前打开的文件夹范围。"));
    }
    for (root_part, target_part) in root_components.iter().zip(target_components.iter()) {
        let matches = {
            #[cfg(windows)]
            {
                root_part.as_os_str().to_string_lossy().eq_ignore_ascii_case(&target_part.as_os_str().to_string_lossy())
            }
            #[cfg(not(windows))]
            {
                root_part == target_part
            }
        };
        if !matches {
            return Err(ExplorerError::new(ExplorerErrorCode::OutsideRoot, "目标路径超出当前打开的文件夹范围。"));
        }
    }
    for (expected, actual_part) in expected_segments.iter().zip(target_components[root_components.len()..].iter()) {
        let Component::Normal(actual) = actual_part else {
            return Err(ExplorerError::new(ExplorerErrorCode::OutsideRoot, "目标路径超出当前打开的文件夹范围。"));
        };
        let actual_str = actual.to_string_lossy();
        let matches = {
            #[cfg(windows)]
            {
                actual_str.eq_ignore_ascii_case(expected)
            }
            #[cfg(not(windows))]
            {
                actual_str == expected.as_str()
            }
        };
        if !matches {
            return Err(ExplorerError::new(ExplorerErrorCode::OutsideRoot, "目标路径已变更或指向其他条目。"));
        }
    }
    Ok(())
}

fn open_no_follow(path: &Path, directory: bool) -> Result<File, ExplorerError> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let flags = if directory {
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT
        } else {
            FILE_FLAG_OPEN_REPARSE_POINT
        };
        options.custom_flags(flags);
    }
    let context = if directory { "文件夹" } else { "文件" };
    options.open(path).map_err(|error| ExplorerError::from_io(error, context))
}

fn validate_root_directory(raw_root: &Path) -> Result<PathBuf, ExplorerError> {
    let canonical = raw_root.canonicalize().map_err(|error| ExplorerError::from_io(error, "所选文件夹"))?;
    let handle = open_no_follow(&canonical, true)?;
    let meta = handle.metadata().map_err(|error| ExplorerError::from_io(error, "所选文件夹"))?;
    if is_reparse_or_symlink(&meta) {
        return Err(ExplorerError::new(ExplorerErrorCode::ReparsePoint, "所选路径是符号链接或目录联接，无法作为根目录打开。"));
    }
    if !meta.is_dir() {
        return Err(ExplorerError::new(ExplorerErrorCode::NotADirectory, "所选路径不是有效文件夹。"));
    }
    // 确认根目录可读，避免提交无法列举的受限目录
    let _ = fs::read_dir(&canonical).map_err(|error| ExplorerError::from_io(error, "所选文件夹"))?;
    Ok(canonical)
}

fn resolve_verified_target(
    canonical_root: &Path,
    segments: &[String],
    expect_directory: bool,
) -> Result<(PathBuf, File, fs::Metadata), ExplorerError> {
    let root_handle = open_no_follow(canonical_root, true)?;
    let root_meta = root_handle.metadata().map_err(|error| ExplorerError::from_io(error, "根目录"))?;
    if is_reparse_or_symlink(&root_meta) || !root_meta.is_dir() {
        return Err(ExplorerError::new(ExplorerErrorCode::NotADirectory, "当前打开的根目录已失效，请重新打开文件夹。"));
    }
    if segments.is_empty() {
        if !expect_directory {
            return Err(ExplorerError::new(ExplorerErrorCode::NotAFile, "目标不是文件。"));
        }
        return Ok((canonical_root.to_path_buf(), root_handle, root_meta));
    }

    let mut current = canonical_root.to_path_buf();
    for (index, segment) in segments.iter().enumerate() {
        current.push(segment);
        let is_last = index + 1 == segments.len();
        let meta = fs::symlink_metadata(&current)
            .map_err(|error| ExplorerError::from_io(error, if is_last && !expect_directory { "文件" } else { "文件夹" }))?;
        if is_reparse_or_symlink(&meta) {
            return Err(ExplorerError::new(
                ExplorerErrorCode::ReparsePoint,
                "该条目是符号链接或目录联接，无法在目录树中打开。",
            ));
        }
        if !is_last && !meta.is_dir() {
            return Err(ExplorerError::new(ExplorerErrorCode::NotADirectory, "路径中的父级不是文件夹。"));
        }
        if is_last {
            if expect_directory && !meta.is_dir() {
                return Err(ExplorerError::new(ExplorerErrorCode::NotADirectory, "目标不是文件夹。"));
            }
            if !expect_directory && !meta.is_file() {
                return Err(ExplorerError::new(ExplorerErrorCode::NotAFile, "目标不是普通文件。"));
            }
        }
    }

    let handle = open_no_follow(&current, expect_directory)?;
    let meta = handle.metadata().map_err(|error| ExplorerError::from_io(error, if expect_directory { "文件夹" } else { "文件" }))?;
    if is_reparse_or_symlink(&meta) {
        return Err(ExplorerError::new(
            ExplorerErrorCode::ReparsePoint,
            "该条目是符号链接或目录联接，无法在目录树中打开。",
        ));
    }
    if expect_directory && !meta.is_dir() {
        return Err(ExplorerError::new(ExplorerErrorCode::NotADirectory, "目标不是文件夹。"));
    }
    if !expect_directory && !meta.is_file() {
        return Err(ExplorerError::new(ExplorerErrorCode::NotAFile, "目标不是普通文件。"));
    }

    let final_path = {
        #[cfg(windows)]
        {
            final_path_from_handle(&handle)?
        }
        #[cfg(not(windows))]
        {
            current.canonicalize().map_err(|error| ExplorerError::from_io(error, "目标路径"))?
        }
    };
    verify_within_root(&final_path, canonical_root, segments)?;
    Ok((final_path, handle, meta))
}

fn natural_cmp(left: &str, right: &str) -> Ordering {
    let mut a = left.chars().peekable();
    let mut b = right.chars().peekable();
    while let (Some(&ca), Some(&cb)) = (a.peek(), b.peek()) {
        if ca.is_ascii_digit() && cb.is_ascii_digit() {
            let mut sa = String::new();
            while let Some(&d) = a.peek() {
                if d.is_ascii_digit() {
                    sa.push(d);
                    a.next();
                } else {
                    break;
                }
            }
            let mut sb = String::new();
            while let Some(&d) = b.peek() {
                if d.is_ascii_digit() {
                    sb.push(d);
                    b.next();
                } else {
                    break;
                }
            }
            let ta = sa.trim_start_matches('0');
            let tb = sb.trim_start_matches('0');
            let cmp = ta.len().cmp(&tb.len()).then_with(|| ta.cmp(tb)).then_with(|| sa.len().cmp(&sb.len()));
            if cmp != Ordering::Equal {
                return cmp;
            }
        } else {
            let la = ca.to_lowercase().to_string();
            let lb = cb.to_lowercase().to_string();
            let cmp = la.cmp(&lb);
            if cmp != Ordering::Equal {
                return cmp;
            }
            a.next();
            b.next();
        }
    }
    a.peek().is_some().cmp(&b.peek().is_some()).then_with(|| left.cmp(right))
}

fn read_directory_entries(dir_path: &Path, normalized_rel_path: &str) -> Result<Vec<FolderEntry>, ExplorerError> {
    let read = fs::read_dir(dir_path).map_err(|error| ExplorerError::from_io(error, "文件夹"))?;
    let mut entries = Vec::new();
    for item in read {
        let Ok(entry) = item else { continue };
        let Some(name) = entry.file_name().to_str().map(str::to_string) else { continue };
        let Ok(meta) = fs::symlink_metadata(entry.path()) else { continue };
        let relative_path = if normalized_rel_path.is_empty() {
            name.clone()
        } else {
            format!("{normalized_rel_path}/{name}")
        };
        let (kind, capability, document_kind, size) = if is_reparse_or_symlink(&meta) {
            (EntryKind::Link, EntryCapability::None, None, None)
        } else if meta.is_dir() {
            (EntryKind::Directory, EntryCapability::None, None, None)
        } else if meta.is_file() {
            let (capability, document_kind) = classify_file_name(&name);
            (EntryKind::File, capability, document_kind, Some(meta.len()))
        } else {
            (EntryKind::File, EntryCapability::Unsupported, None, None)
        };
        entries.push(FolderEntry { name, relative_path, kind, capability, document_kind, size });
    }
    entries.sort_by(|left, right| {
        let left_dir = left.kind != EntryKind::Directory;
        let right_dir = right.kind != EntryKind::Directory;
        left_dir.cmp(&right_dir).then_with(|| natural_cmp(&left.name, &right.name))
    });
    Ok(entries)
}

fn verify_allowed_document(path: &str, allowed_files: &AllowedFiles) -> Result<PathBuf, ExplorerError> {
    let allowed = allowed_files
        .0
        .lock()
        .map_err(|_| ExplorerError::new(ExplorerErrorCode::IoError, "文件授权状态暂不可用。"))?;
    let requested = PathBuf::from(path);
    match requested.canonicalize() {
        Ok(canonical) => {
            if !allowed.contains(&canonical) {
                return Err(ExplorerError::new(
                    ExplorerErrorCode::Unauthorized,
                    "当前文档未经打开操作授权，无法打开所在文件夹。",
                ));
            }
            if !canonical.is_file() {
                return Err(ExplorerError::new(ExplorerErrorCode::NotAFile, "当前文档路径不是有效文件。"));
            }
            Ok(canonical)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let was_allowed = allowed.iter().any(|item| {
                same_canonical_path(item, &requested)
                    || user_display_path(item).eq_ignore_ascii_case(&user_display_path(&requested))
            });
            if was_allowed {
                Err(ExplorerError::new(ExplorerErrorCode::NotFound, "当前文档已移动或不存在。"))
            } else {
                Err(ExplorerError::new(
                    ExplorerErrorCode::Unauthorized,
                    "当前文档未经打开操作授权，无法打开所在文件夹。",
                ))
            }
        }
        Err(error) => Err(ExplorerError::from_io(error, "当前文档")),
    }
}

#[cfg(test)]
pub(crate) fn open_root_dir_internal(
    explorer: &WorkspaceExplorer,
    raw_root: &Path,
    request_id: Option<u64>,
    reuse_if_same: bool,
) -> Result<WorkspaceFolderSession, ExplorerError> {
    let reserved = explorer.reserve_request(request_id)?;
    let canonical = validate_root_directory(raw_root)?;
    explorer.commit_root(canonical, reserved, reuse_if_same)
}

#[cfg(test)]
pub(crate) fn open_document_parent_internal(
    explorer: &WorkspaceExplorer,
    allowed_files: &AllowedFiles,
    document_path: &str,
    request_id: Option<u64>,
) -> Result<ParentFolderResult, ExplorerError> {
    let reserved = explorer.reserve_request(request_id)?;
    let canonical_doc = verify_allowed_document(document_path, allowed_files)?;
    let parent = canonical_doc
        .parent()
        .ok_or_else(|| ExplorerError::new(ExplorerErrorCode::NotADirectory, "无法确定当前文档所在的文件夹。"))?;
    let target_relative_path = canonical_doc
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| ExplorerError::new(ExplorerErrorCode::InvalidPath, "当前文档文件名无效。"))?
        .to_string();
    let canonical_parent = validate_root_directory(parent)?;
    let session = explorer.commit_root(canonical_parent, reserved, true)?;
    Ok(ParentFolderResult {
        session,
        target_relative_path,
        target_path: canonical_doc.to_string_lossy().into_owned(),
    })
}

#[cfg(test)]
pub(crate) fn list_folder_internal(
    explorer: &WorkspaceExplorer,
    session_id: &str,
    relative_path: Option<&str>,
    cursor: Option<&str>,
    limit: Option<usize>,
    refresh: bool,
) -> Result<FolderPage, ExplorerError> {
    let (normalized_rel, segments) = parse_relative_path(relative_path.unwrap_or(""), true)?;
    let page_size = limit.unwrap_or(DEFAULT_PAGE_SIZE).clamp(1, MAX_PAGE_SIZE);
    if !refresh {
        if let Some(cursor_id) = cursor {
            return explorer.take_cursor_page(session_id, &normalized_rel, cursor_id, page_size);
        }
    }
    let root = explorer.active_root(session_id)?;
    let (verified_dir, _handle, _meta) = resolve_verified_target(&root, &segments, true)?;
    let entries = read_directory_entries(&verified_dir, &normalized_rel)?;
    explorer.store_listing_page(session_id, &normalized_rel, entries, page_size, refresh)
}

#[cfg(test)]
pub(crate) fn open_file_internal(
    explorer: &WorkspaceExplorer,
    allowed_files: &AllowedFiles,
    session_id: &str,
    relative_path: &str,
) -> Result<OpenedWorkspaceFile, ExplorerError> {
    let (normalized_rel, segments) = parse_relative_path(relative_path, false)?;
    let root = explorer.active_root(session_id)?;
    let (verified_file, _handle, meta) = resolve_verified_target(&root, &segments, false)?;
    let name = segments
        .last()
        .cloned()
        .ok_or_else(|| ExplorerError::new(ExplorerErrorCode::InvalidPath, "目标文件名无效。"))?;
    let (capability, document_kind) = classify_file_name(&name);
    let size = meta.len();
    match capability {
        EntryCapability::Document => {
            let authorized_path = allow(verified_file.clone(), allowed_files)
                .map_err(|message| ExplorerError::new(ExplorerErrorCode::IoError, message))?;
            Ok(OpenedWorkspaceFile {
                capability,
                document_kind,
                name,
                relative_path: normalized_rel,
                path: Some(authorized_path),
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

fn looks_like_binary(bytes: &[u8], chosen_encoding: Option<&str>) -> bool {
    if bytes.is_empty() {
        return false;
    }
    const BINARY_SIGNATURES: &[&[u8]] = &[
        b"\x89PNG\r\n\x1a\n",
        b"\xFF\xD8\xFF",
        b"GIF87a",
        b"GIF89a",
        b"PK\x03\x04",
        b"%PDF-",
        b"\x7FELF",
        b"MZ\x90\x00",
        b"\x1F\x8B\x08",
        b"7z\xBC\xAF\x27\x1C",
        b"Rar!\x1A\x07",
        b"SQLite format 3\0",
        b"\0asm",
    ];
    if BINARY_SIGNATURES.iter().any(|signature| bytes.starts_with(signature)) {
        return true;
    }
    let has_utf16_le_bom = bytes.starts_with(&[0xFF, 0xFE]);
    let has_utf16_be_bom = bytes.starts_with(&[0xFE, 0xFF]);
    let is_utf16 = has_utf16_le_bom
        || has_utf16_be_bom
        || matches!(chosen_encoding, Some("UTF-16LE" | "UTF-16BE"));
    if is_utf16 {
        let payload = if has_utf16_le_bom || has_utf16_be_bom { &bytes[2..] } else { bytes };
        if payload.len() % 2 != 0 {
            return true;
        }
        let little = has_utf16_le_bom || (!has_utf16_be_bom && chosen_encoding == Some("UTF-16LE"));
        let sample_units = (payload.len() / 2).min(4096);
        let mut bad_controls = 0usize;
        for index in 0..sample_units {
            let pair = [payload[index * 2], payload[index * 2 + 1]];
            let unit = if little { u16::from_le_bytes(pair) } else { u16::from_be_bytes(pair) };
            if unit == 0 {
                return true;
            }
            if unit < 0x20 && !matches!(unit, 0x09 | 0x0A | 0x0C | 0x0D) {
                bad_controls += 1;
            }
        }
        return sample_units > 0 && bad_controls > 8 && bad_controls * 50 > sample_units;
    }

    if bytes.contains(&0) {
        return true;
    }
    let sample = &bytes[..bytes.len().min(8192)];
    let bad_controls = sample
        .iter()
        .filter(|&&byte| byte < 0x20 && !matches!(byte, b'\t' | b'\n' | 0x0C | b'\r'))
        .count();
    bad_controls > 8 && bad_controls * 50 > sample.len()
}

fn normalize_create_name(raw_name: &str, kind: CreateEntryKind) -> Result<String, ExplorerError> {
    if raw_name.trim().is_empty() {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "名称不能为空。"));
    }
    validate_path_segment(raw_name)?;
    let final_name = match kind {
        CreateEntryKind::Directory => raw_name.to_string(),
        CreateEntryKind::File => {
            let candidate = if Path::new(raw_name).extension().is_none() {
                format!("{raw_name}.txt")
            } else {
                raw_name.to_string()
            };
            validate_path_segment(&candidate)?;
            match document_extension(Path::new(&candidate)) {
                Some("txt" | "md" | "markdown") => candidate,
                _ => {
                    return Err(ExplorerError::new(
                        ExplorerErrorCode::InvalidPath,
                        "新建文件仅支持 .txt、.md 和 .markdown 格式。",
                    ));
                }
            }
        }
    };
    if final_name.chars().count() > MAX_NAME_CHARS {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "名称过长，请缩短后重试。"));
    }
    Ok(final_name)
}

fn read_text_preview_from_root(
    root: &Path,
    normalized_rel: &str,
    segments: &[String],
    encoding: Option<&str>,
) -> Result<WorkspaceTextPreview, ExplorerError> {
    let (_verified_file, mut handle, meta) = resolve_verified_target(root, segments, false)?;
    let name = segments
        .last()
        .cloned()
        .ok_or_else(|| ExplorerError::new(ExplorerErrorCode::InvalidPath, "目标文件名无效。"))?;
    let (capability, _) = classify_file_name(&name);
    if capability != EntryCapability::TextPreview {
        return Err(ExplorerError::new(
            ExplorerErrorCode::UnsupportedType,
            "此文件不在纯文本只读预览支持列表中。",
        ));
    }
    if meta.len() > PREVIEW_TEXT_LIMIT as u64 {
        return Err(ExplorerError::new(
            ExplorerErrorCode::TooLarge,
            "文件超过 8 MiB 纯文本预览上限，暂无法打开。",
        ));
    }
    let bytes = text::read_handle_bytes(&mut handle, PREVIEW_TEXT_LIMIT).map_err(|error| {
        if error.kind() == io::ErrorKind::InvalidData {
            ExplorerError::new(ExplorerErrorCode::TooLarge, "文件超过 8 MiB 纯文本预览上限，暂无法打开。")
        } else {
            ExplorerError::from_io(error, "文件")
        }
    })?;
    if looks_like_binary(&bytes, encoding) {
        return Err(ExplorerError::new(
            ExplorerErrorCode::BinaryFile,
            "文件内容包含二进制数据，无法以纯文本打开。",
        ));
    }
    let (detected_encoding, bom, content) = text::decode_bytes(&bytes, encoding)
        .map_err(|message| ExplorerError::new(ExplorerErrorCode::InvalidEncoding, message))?;
    Ok(WorkspaceTextPreview {
        name,
        relative_path: normalized_rel.to_string(),
        encoding: detected_encoding,
        bom,
        content,
        size: bytes.len() as u64,
    })
}

fn create_entry_in_root(
    root: &Path,
    normalized_parent: &str,
    parent_segments: &[String],
    final_name: &str,
    kind: CreateEntryKind,
) -> Result<(FolderEntry, PathBuf), ExplorerError> {
    let (verified_parent, _parent_handle, _parent_meta) = resolve_verified_target(root, parent_segments, true)?;
    let target_path = verified_parent.join(final_name);
    if user_display_path(&target_path).encode_utf16().count() > MAX_DISPLAY_PATH_CHARS {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "目标路径过长，请缩短名称后重试。"));
    }

    let mut target_segments = parent_segments.to_vec();
    target_segments.push(final_name.to_string());
    let relative_path = if normalized_parent.is_empty() {
        final_name.to_string()
    } else {
        format!("{normalized_parent}/{final_name}")
    };

    match kind {
        CreateEntryKind::File => {
            let mut options = OpenOptions::new();
            options.read(true).write(true).create_new(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
            }
            let handle = options.open(&target_path).map_err(|error| match error.kind() {
                io::ErrorKind::AlreadyExists => {
                    ExplorerError::new(ExplorerErrorCode::AlreadyExists, "同名文件或文件夹已存在，请改名后重试。")
                }
                io::ErrorKind::PermissionDenied => {
                    ExplorerError::new(ExplorerErrorCode::PermissionDenied, "没有写入权限，无法在此目录创建文件。")
                }
                _ => ExplorerError::from_io(error, "新建文件"),
            })?;
            let meta = handle.metadata().map_err(|error| ExplorerError::from_io(error, "新建文件"))?;
            if is_reparse_or_symlink(&meta) || !meta.is_file() {
                let _ = fs::remove_file(&target_path);
                return Err(ExplorerError::new(ExplorerErrorCode::OutsideRoot, "创建目标校验失败，请重试。"));
            }
            let final_path = {
                #[cfg(windows)]
                {
                    final_path_from_handle(&handle)?
                }
                #[cfg(not(windows))]
                {
                    target_path.canonicalize().map_err(|error| ExplorerError::from_io(error, "新建文件"))?
                }
            };
            verify_within_root(&final_path, root, &target_segments)?;
            let (capability, document_kind) = classify_file_name(final_name);
            let entry = FolderEntry {
                name: final_name.to_string(),
                relative_path,
                kind: EntryKind::File,
                capability,
                document_kind,
                size: Some(0),
            };
            Ok((entry, final_path))
        }
        CreateEntryKind::Directory => {
            fs::create_dir(&target_path).map_err(|error| match error.kind() {
                io::ErrorKind::AlreadyExists => {
                    ExplorerError::new(ExplorerErrorCode::AlreadyExists, "同名文件或文件夹已存在，请改名后重试。")
                }
                io::ErrorKind::PermissionDenied => {
                    ExplorerError::new(ExplorerErrorCode::PermissionDenied, "没有写入权限，无法在此目录创建文件夹。")
                }
                _ => ExplorerError::from_io(error, "新建文件夹"),
            })?;
            let handle = open_no_follow(&target_path, true)?;
            let meta = handle.metadata().map_err(|error| ExplorerError::from_io(error, "新建文件夹"))?;
            if is_reparse_or_symlink(&meta) || !meta.is_dir() {
                return Err(ExplorerError::new(ExplorerErrorCode::OutsideRoot, "创建的目录校验失败，请重试。"));
            }
            let final_path = {
                #[cfg(windows)]
                {
                    final_path_from_handle(&handle)?
                }
                #[cfg(not(windows))]
                {
                    target_path.canonicalize().map_err(|error| ExplorerError::from_io(error, "新建文件夹"))?
                }
            };
            verify_within_root(&final_path, root, &target_segments)?;
            let entry = FolderEntry {
                name: final_name.to_string(),
                relative_path,
                kind: EntryKind::Directory,
                capability: EntryCapability::None,
                document_kind: None,
                size: None,
            };
            Ok((entry, final_path))
        }
    }
}

#[cfg(test)]
pub(crate) fn read_text_preview_internal(
    explorer: &WorkspaceExplorer,
    session_id: &str,
    relative_path: &str,
    encoding: Option<&str>,
) -> Result<WorkspaceTextPreview, ExplorerError> {
    let (normalized_rel, segments) = parse_relative_path(relative_path, false)?;
    let root = explorer.active_root(session_id)?;
    read_text_preview_from_root(&root, &normalized_rel, &segments, encoding)
}

#[cfg(test)]
pub(crate) fn create_entry_internal(
    explorer: &WorkspaceExplorer,
    allowed_files: &AllowedFiles,
    session_id: &str,
    parent_relative_path: Option<&str>,
    name: &str,
    kind: CreateEntryKind,
) -> Result<CreatedWorkspaceEntry, ExplorerError> {
    let (normalized_parent, parent_segments) = parse_relative_path(parent_relative_path.unwrap_or(""), true)?;
    let final_name = normalize_create_name(name, kind)?;
    let root = explorer.active_root(session_id)?;
    let (entry, final_path) = create_entry_in_root(&root, &normalized_parent, &parent_segments, &final_name, kind)?;
    explorer.invalidate_directory_cursors(session_id, &normalized_parent);
    if kind == CreateEntryKind::File {
        let _ = explorer.active_root(session_id)?;
        let authorized = allow(final_path.clone(), allowed_files)
            .map_err(|message| ExplorerError::new(ExplorerErrorCode::IoError, message))?;
        Ok(CreatedWorkspaceEntry {
            entry,
            path: Some(authorized),
            display_path: Some(user_display_path(&final_path)),
        })
    } else {
        Ok(CreatedWorkspaceEntry {
            entry,
            path: None,
            display_path: None,
        })
    }
}

#[tauri::command]
pub async fn choose_workspace_folder(
    request_id: Option<u64>,
    state: tauri::State<'_, WorkspaceExplorer>,
) -> Result<Option<WorkspaceFolderSession>, ExplorerError> {
    let candidate = tauri::async_runtime::spawn_blocking(|| {
        rfd::FileDialog::new().set_title("打开文件夹").pick_folder()
    })
    .await
    .map_err(|error| ExplorerError::new(ExplorerErrorCode::IoError, error.to_string()))?;
    let Some(path) = candidate else {
        return Ok(None);
    };
    let reserved = state.reserve_request(request_id)?;
    let canonical = tauri::async_runtime::spawn_blocking(move || validate_root_directory(&path))
        .await
        .map_err(|error| ExplorerError::new(ExplorerErrorCode::IoError, error.to_string()))??;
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
    let canonical_doc = verify_allowed_document(&path, &files)?;
    let parent = canonical_doc
        .parent()
        .ok_or_else(|| ExplorerError::new(ExplorerErrorCode::NotADirectory, "无法确定当前文档所在的文件夹。"))?
        .to_path_buf();
    let target_relative_path = canonical_doc
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| ExplorerError::new(ExplorerErrorCode::InvalidPath, "当前文档文件名无效。"))?
        .to_string();
    let canonical_parent = tauri::async_runtime::spawn_blocking(move || validate_root_directory(&parent))
        .await
        .map_err(|error| ExplorerError::new(ExplorerErrorCode::IoError, error.to_string()))??;
    let session = state.commit_root(canonical_parent, reserved, true)?;
    Ok(ParentFolderResult {
        session,
        target_relative_path,
        target_path: canonical_doc.to_string_lossy().into_owned(),
    })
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
    let entries = tauri::async_runtime::spawn_blocking(move || {
        let (verified_dir, _handle, _meta) = resolve_verified_target(&root, &segments, true)?;
        read_directory_entries(&verified_dir, &rel_for_io)
    })
    .await
    .map_err(|error| ExplorerError::new(ExplorerErrorCode::IoError, error.to_string()))??;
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
    let (verified_file, size) = tauri::async_runtime::spawn_blocking(move || {
        let (verified, _handle, meta) = resolve_verified_target(&root, &segments, false)?;
        Ok::<_, ExplorerError>((verified, meta.len()))
    })
    .await
    .map_err(|error| ExplorerError::new(ExplorerErrorCode::IoError, error.to_string()))??;
    let (capability, document_kind) = classify_file_name(&name);
    match capability {
        EntryCapability::Document => {
            // 授权前复核会话仍有效，避免目录关闭或切换后产生迟到授权
            let _ = state.active_root(&session_id)?;
            let authorized_path = allow(verified_file.clone(), &files)
                .map_err(|message| ExplorerError::new(ExplorerErrorCode::IoError, message))?;
            Ok(OpenedWorkspaceFile {
                capability,
                document_kind,
                name,
                relative_path: normalized_rel,
                path: Some(authorized_path),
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

#[tauri::command]
pub async fn read_workspace_text_preview(
    session_id: String,
    relative_path: String,
    encoding: Option<String>,
    state: tauri::State<'_, WorkspaceExplorer>,
) -> Result<WorkspaceTextPreview, ExplorerError> {
    let (normalized_rel, segments) = parse_relative_path(&relative_path, false)?;
    let root = state.active_root(&session_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        read_text_preview_from_root(&root, &normalized_rel, &segments, encoding.as_deref())
    })
    .await
    .map_err(|error| ExplorerError::new(ExplorerErrorCode::IoError, error.to_string()))?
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
    let (entry, final_path) = tauri::async_runtime::spawn_blocking(move || {
        create_entry_in_root(&root, &parent_for_io, &parent_segments, &final_name, kind)
    })
    .await
    .map_err(|error| ExplorerError::new(ExplorerErrorCode::IoError, error.to_string()))??;
    state.invalidate_directory_cursors(&session_id, &normalized_parent);
    if kind == CreateEntryKind::File {
        let _ = state.active_root(&session_id)?;
        let authorized = allow(final_path.clone(), &files)
            .map_err(|message| ExplorerError::new(ExplorerErrorCode::IoError, message))?;
        Ok(CreatedWorkspaceEntry {
            entry,
            path: Some(authorized),
            display_path: Some(user_display_path(&final_path)),
        })
    } else {
        Ok(CreatedWorkspaceEntry {
            entry,
            path: None,
            display_path: None,
        })
    }
}

#[tauri::command]
pub fn close_workspace_folder(
    session_id: Option<String>,
    request_id: Option<u64>,
    state: tauri::State<'_, WorkspaceExplorer>,
) -> Result<bool, ExplorerError> {
    state.close_session(session_id.as_deref(), request_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    struct TempTree(PathBuf);

    impl TempTree {
        fn new(label: &str) -> Self {
            let seq = TEST_SEQ.fetch_add(1, AtomicOrdering::Relaxed);
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "pdfreader-explorer-{label}-{}-{stamp}-{seq}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempTree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn list_two_levels_natural_sort_and_file_classification() {
        let tree = TempTree::new("two-levels");
        fs::create_dir_all(tree.0.join("Chapter 10")).unwrap();
        fs::create_dir_all(tree.0.join("Chapter 2")).unwrap();
        fs::create_dir_all(tree.0.join("中文资料")).unwrap();
        fs::write(tree.0.join("paper.PDF"), b"%PDF-1.7\nroot").unwrap();
        fs::write(tree.0.join("README"), b"readme text").unwrap();
        fs::write(tree.0.join("config.json"), b"{}").unwrap();
        fs::write(tree.0.join("archive.zip"), b"PK").unwrap();
        fs::write(tree.0.join("Chapter 2").join("notes.MARKDOWN"), b"# note").unwrap();
        fs::write(tree.0.join("Chapter 2").join("draft.txt"), b"hello").unwrap();

        let explorer = WorkspaceExplorer::default();
        let session = open_root_dir_internal(&explorer, &tree.0, None, false).unwrap();
        assert!(!session.reused_root);

        let root_page = list_folder_internal(&explorer, &session.session_id, None, None, None, false).unwrap();
        assert!(!root_page.has_more);
        assert_eq!(root_page.total, 7);
        let names: Vec<&str> = root_page.entries.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["Chapter 2", "Chapter 10", "中文资料", "archive.zip", "config.json", "paper.PDF", "README"]
        );
        assert_eq!(root_page.entries[0].kind, EntryKind::Directory);
        assert_eq!(root_page.entries[3].capability, EntryCapability::Unsupported);
        assert_eq!(root_page.entries[4].capability, EntryCapability::TextPreview);
        assert_eq!(root_page.entries[5].capability, EntryCapability::Document);
        assert_eq!(root_page.entries[5].document_kind, Some(DocumentKind::Pdf));
        assert_eq!(root_page.entries[6].capability, EntryCapability::TextPreview);

        let child_page =
            list_folder_internal(&explorer, &session.session_id, Some("Chapter 2"), None, None, false).unwrap();
        let child_paths: Vec<&str> = child_page.entries.iter().map(|entry| entry.relative_path.as_str()).collect();
        assert_eq!(child_paths, vec!["Chapter 2/draft.txt", "Chapter 2/notes.MARKDOWN"]);
        assert_eq!(child_page.entries[0].document_kind, Some(DocumentKind::Txt));
        assert_eq!(child_page.entries[1].document_kind, Some(DocumentKind::Markdown));
    }

    #[test]
    fn open_supported_files_authorizes_allowed_files_and_keeps_others_isolated() {
        let tree = TempTree::new("open-auth");
        fs::create_dir_all(tree.0.join("sub")).unwrap();
        fs::write(tree.0.join("sub").join("论文.pdf"), b"%PDF-1.7\nbody").unwrap();
        fs::write(tree.0.join("sub").join("app.log"), b"log line").unwrap();
        fs::write(tree.0.join("sub").join("photo.png"), b"\x89PNG").unwrap();
        fs::write(tree.0.join("sub").join("archive.bin"), b"\x00\x01\x02").unwrap();

        let explorer = WorkspaceExplorer::default();
        let allowed = AllowedFiles::default();
        let session = open_root_dir_internal(&explorer, &tree.0, None, false).unwrap();

        let opened_pdf = open_file_internal(&explorer, &allowed, &session.session_id, "sub/论文.pdf").unwrap();
        assert_eq!(opened_pdf.capability, EntryCapability::Document);
        assert_eq!(opened_pdf.document_kind, Some(DocumentKind::Pdf));
        let pdf_path = opened_pdf.path.as_deref().unwrap();
        assert!(crate::authorized_pdf_path(pdf_path, &allowed).is_ok());

        let opened_img = open_file_internal(&explorer, &allowed, &session.session_id, "sub/photo.png").unwrap();
        assert_eq!(opened_img.capability, EntryCapability::Document);
        assert_eq!(opened_img.document_kind, Some(DocumentKind::Image));
        assert!(opened_img.path.is_some());

        let preview = open_file_internal(&explorer, &allowed, &session.session_id, "sub/app.log").unwrap();
        assert_eq!(preview.capability, EntryCapability::TextPreview);
        assert!(preview.path.is_none());

        let unsupported = open_file_internal(&explorer, &allowed, &session.session_id, "sub/archive.bin").unwrap();
        assert_eq!(unsupported.capability, EntryCapability::Unsupported);
        assert!(unsupported.path.is_none());
        assert_eq!(allowed.0.lock().unwrap().len(), 2);

        // 关闭目录会话后，已明确打开的普通文档仍保留 AllowedFiles 授权
        assert!(explorer.close_session(Some(&session.session_id), None).unwrap());
        assert!(crate::authorized_pdf_path(pdf_path, &allowed).is_ok());
        assert_eq!(
            open_file_internal(&explorer, &allowed, &session.session_id, "sub/论文.pdf").unwrap_err().code,
            ExplorerErrorCode::StaleSession
        );
    }

    #[test]
    fn parent_folder_requires_allowed_document_and_reuses_same_root() {
        let tree = TempTree::new("parent-dir");
        let doc_a = tree.0.join("a.pdf");
        let doc_b = tree.0.join("b.md");
        let unauthorized = tree.0.join("unopened.pdf");
        fs::write(&doc_a, b"%PDF-1.7\na").unwrap();
        fs::write(&doc_b, b"# b").unwrap();
        fs::write(&unauthorized, b"%PDF-1.7\nu").unwrap();

        let explorer = WorkspaceExplorer::default();
        let allowed = AllowedFiles::default();

        assert_eq!(
            open_document_parent_internal(&explorer, &allowed, &unauthorized.to_string_lossy(), None)
                .unwrap_err()
                .code,
            ExplorerErrorCode::Unauthorized
        );

        let a_str = allow(doc_a.clone(), &allowed).unwrap();
        let b_str = allow(doc_b.clone(), &allowed).unwrap();

        let first = open_document_parent_internal(&explorer, &allowed, &a_str, Some(10)).unwrap();
        assert_eq!(first.target_relative_path, "a.pdf");
        assert!(!first.session.reused_root);

        // 同目录切换复用原会话，保留展开和游标状态
        let second = open_document_parent_internal(&explorer, &allowed, &b_str, Some(11)).unwrap();
        assert_eq!(second.target_relative_path, "b.md");
        assert!(second.session.reused_root);
        assert_eq!(second.session.session_id, first.session.session_id);

        // 过时的 request_id 无法覆盖最新会话
        assert_eq!(
            open_document_parent_internal(&explorer, &allowed, &a_str, Some(9)).unwrap_err().code,
            ExplorerErrorCode::StaleRequest
        );
    }

    #[test]
    fn pagination_and_refresh_invalidate_old_cursors() {
        let tree = TempTree::new("pagination");
        for index in 1..=25 {
            fs::write(tree.0.join(format!("item-{index}.txt")), b"x").unwrap();
        }

        let explorer = WorkspaceExplorer::default();
        let session = open_root_dir_internal(&explorer, &tree.0, None, false).unwrap();

        let page1 = list_folder_internal(&explorer, &session.session_id, None, None, Some(10), false).unwrap();
        assert_eq!(page1.total, 25);
        assert_eq!(page1.entries.len(), 10);
        assert!(page1.has_more);
        assert_eq!(page1.entries[0].name, "item-1.txt");
        assert_eq!(page1.entries[9].name, "item-10.txt");
        let cursor = page1.next_cursor.clone().unwrap();

        let page2 =
            list_folder_internal(&explorer, &session.session_id, None, Some(&cursor), Some(10), false).unwrap();
        assert_eq!(page2.entries.len(), 10);
        assert!(page2.has_more);
        assert_eq!(page2.entries[0].name, "item-11.txt");

        // 刷新后旧游标失效
        let refreshed = list_folder_internal(&explorer, &session.session_id, None, None, Some(10), true).unwrap();
        assert!(refreshed.has_more);
        assert_eq!(
            list_folder_internal(&explorer, &session.session_id, None, Some(&cursor), Some(10), false)
                .unwrap_err()
                .code,
            ExplorerErrorCode::StaleCursor
        );

        // 用新游标一直翻到末尾后自动清理
        let mut current_cursor = refreshed.next_cursor;
        let mut collected = refreshed.entries.len();
        while let Some(c) = current_cursor {
            let next = list_folder_internal(&explorer, &session.session_id, None, Some(&c), Some(10), false).unwrap();
            collected += next.entries.len();
            current_cursor = next.next_cursor;
        }
        assert_eq!(collected, 25);
    }

    #[test]
    fn rejects_traversal_absolute_ads_device_names_removed_files_and_stale_sessions() {
        let root_a = TempTree::new("boundary-a");
        let root_b = TempTree::new("boundary-b");
        let doomed = root_a.0.join("vanish.pdf");
        fs::write(&doomed, b"%PDF-1.7\nvanish").unwrap();
        fs::write(root_b.0.join("other.pdf"), b"%PDF-1.7\nother").unwrap();

        let explorer = WorkspaceExplorer::default();
        let allowed = AllowedFiles::default();
        let session_a = open_root_dir_internal(&explorer, &root_a.0, None, false).unwrap();

        for bad in [
            "../outside.pdf",
            "sub/../../outside.pdf",
            "/etc/passwd",
            r"C:\Windows\win.ini",
            r"\\server\share\file.pdf",
            "vanish.pdf:ads",
            "CON.txt",
            "nul",
            "sub/aux.pdf",
            "trail.",
            "space ",
            "a//b.pdf",
            "./vanish.pdf",
        ] {
            assert_eq!(
                open_file_internal(&explorer, &allowed, &session_a.session_id, bad).unwrap_err().code,
                ExplorerErrorCode::InvalidPath,
                "expected invalid_path for {bad:?}"
            );
        }

        // 外部移除文件后返回 NotFound
        fs::remove_file(&doomed).unwrap();
        assert_eq!(
            open_file_internal(&explorer, &allowed, &session_a.session_id, "vanish.pdf")
                .unwrap_err()
                .code,
            ExplorerErrorCode::NotFound
        );

        // 切换到新根目录后，旧会话立即失效
        let session_b = open_root_dir_internal(&explorer, &root_b.0, None, false).unwrap();
        assert_ne!(session_a.session_id, session_b.session_id);
        assert_eq!(
            list_folder_internal(&explorer, &session_a.session_id, None, None, None, false)
                .unwrap_err()
                .code,
            ExplorerErrorCode::StaleSession
        );
        assert!(list_folder_internal(&explorer, &session_b.session_id, None, None, None, false).is_ok());

        // 关闭旧会话 ID 不能关闭当前新会话
        assert!(!explorer.close_session(Some(&session_a.session_id), None).unwrap());
        assert!(list_folder_internal(&explorer, &session_b.session_id, None, None, None, false).is_ok());
    }

    #[test]
    fn verify_within_root_and_reparse_attribute_checks_catch_escapes() {
        let root = Path::new(r"\\?\C:\workspace\papers");
        assert!(verify_within_root(
            Path::new(r"\\?\C:\workspace\papers\sub\a.pdf"),
            root,
            &["sub".into(), "a.pdf".into()],
        )
        .is_ok());
        // 兄弟前缀目录 papers2 不可绕过前缀校验
        assert_eq!(
            verify_within_root(
                Path::new(r"\\?\C:\workspace\papers2\a.pdf"),
                root,
                &["a.pdf".into()],
            )
            .unwrap_err()
            .code,
            ExplorerErrorCode::OutsideRoot
        );
        // 句柄指向被替换的其他位置或不同文件名时必须拦截
        assert_eq!(
            verify_within_root(
                Path::new(r"\\?\C:\elsewhere\secret.pdf"),
                root,
                &["a.pdf".into()],
            )
            .unwrap_err()
            .code,
            ExplorerErrorCode::OutsideRoot
        );
        assert_eq!(
            verify_within_root(
                Path::new(r"\\?\C:\workspace\papers\sub\other.pdf"),
                root,
                &["sub".into(), "a.pdf".into()],
            )
            .unwrap_err()
            .code,
            ExplorerErrorCode::OutsideRoot
        );
        #[cfg(windows)]
        {
            assert!(has_reparse_attribute(FILE_ATTRIBUTE_REPARSE_POINT));
            assert!(has_reparse_attribute(FILE_ATTRIBUTE_REPARSE_POINT | 0x10));
            assert!(!has_reparse_attribute(0x10));
        }
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "Requires Windows NTFS junction creation (mklink /J) outside the agent sandbox"]
    fn windows_junction_is_marked_as_link_and_blocked_from_listing_or_opening() {
        let workspace = TempTree::new("junction-root");
        let outside = TempTree::new("junction-outside");
        fs::write(outside.0.join("secret.pdf"), b"%PDF-1.7\nsecret").unwrap();

        let junction = workspace.0.join("linked-dir");
        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &junction.to_string_lossy(),
                &outside.0.to_string_lossy(),
            ])
            .status()
            .expect("cmd mklink /J should execute");
        assert!(status.success(), "mklink /J failed");

        let explorer = WorkspaceExplorer::default();
        let allowed = AllowedFiles::default();
        let session = open_root_dir_internal(&explorer, &workspace.0, None, false).unwrap();

        let page = list_folder_internal(&explorer, &session.session_id, None, None, None, false).unwrap();
        let link_entry = page.entries.iter().find(|entry| entry.name == "linked-dir").unwrap();
        assert_eq!(link_entry.kind, EntryKind::Link);
        assert_eq!(link_entry.capability, EntryCapability::None);

        assert_eq!(
            list_folder_internal(&explorer, &session.session_id, Some("linked-dir"), None, None, false)
                .unwrap_err()
                .code,
            ExplorerErrorCode::ReparsePoint
        );
        assert_eq!(
            open_file_internal(&explorer, &allowed, &session.session_id, "linked-dir/secret.pdf")
                .unwrap_err()
                .code,
            ExplorerErrorCode::ReparsePoint
        );
        assert_eq!(
            read_text_preview_internal(&explorer, &session.session_id, "linked-dir/secret.log", None)
                .unwrap_err()
                .code,
            ExplorerErrorCode::ReparsePoint
        );
        assert_eq!(
            create_entry_internal(
                &explorer,
                &allowed,
                &session.session_id,
                Some("linked-dir"),
                "escape.txt",
                CreateEntryKind::File,
            )
            .unwrap_err()
            .code,
            ExplorerErrorCode::ReparsePoint
        );
        assert!(allowed.0.lock().unwrap().is_empty());

        // 清理联接再释放临时目录
        let _ = fs::remove_dir(&junction);
    }

    #[test]
    fn type_mismatch_cursor_mismatch_and_failed_switch_preserve_existing_session() {
        let root_a = TempTree::new("preserve-a");
        let root_b = TempTree::new("preserve-b");
        fs::create_dir_all(root_a.0.join("dir1")).unwrap();
        fs::create_dir_all(root_a.0.join("dir2")).unwrap();
        for index in 1..=5 {
            fs::write(root_a.0.join("dir1").join(format!("f{index}.txt")), b"1").unwrap();
        }
        let doc = root_b.0.join("removed.pdf");
        fs::write(&doc, b"%PDF-1.7\nremoved").unwrap();

        let explorer = WorkspaceExplorer::default();
        let allowed = AllowedFiles::default();
        let doc_path = allow(doc.clone(), &allowed).unwrap();
        let session = open_root_dir_internal(&explorer, &root_a.0, Some(1), false).unwrap();

        // 打开目录当文件 / 列举文件当目录 均返回明确类型错误
        assert_eq!(
            open_file_internal(&explorer, &allowed, &session.session_id, "dir1").unwrap_err().code,
            ExplorerErrorCode::NotAFile
        );
        assert_eq!(
            list_folder_internal(&explorer, &session.session_id, Some("dir1/f1.txt"), None, None, false)
                .unwrap_err()
                .code,
            ExplorerErrorCode::NotADirectory
        );

        // dir1 的游标不能用于 dir2
        let p1 = list_folder_internal(&explorer, &session.session_id, Some("dir1"), None, Some(2), false).unwrap();
        let c1 = p1.next_cursor.unwrap();
        assert_eq!(
            list_folder_internal(&explorer, &session.session_id, Some("dir2"), Some(&c1), Some(2), false)
                .unwrap_err()
                .code,
            ExplorerErrorCode::StaleCursor
        );

        // 删除已授权文档后，切换父目录失败且保留原会话 root_a
        fs::remove_file(&doc).unwrap();
        assert_eq!(
            open_document_parent_internal(&explorer, &allowed, &doc_path, Some(2)).unwrap_err().code,
            ExplorerErrorCode::NotFound
        );
        let still_active = list_folder_internal(&explorer, &session.session_id, None, None, None, false).unwrap();
        assert_eq!(still_active.total, 2);
    }

    #[test]
    fn default_page_size_paginates_large_directory_and_classifies_all_preview_types() {
        let tree = TempTree::new("large-page");
        for index in 1..=520 {
            fs::write(tree.0.join(format!("doc-{index}.txt")), b"x").unwrap();
        }

        let explorer = WorkspaceExplorer::default();
        let session = open_root_dir_internal(&explorer, &tree.0, None, false).unwrap();

        let p1 = list_folder_internal(&explorer, &session.session_id, None, None, None, false).unwrap();
        assert_eq!(p1.total, 520);
        assert_eq!(p1.entries.len(), DEFAULT_PAGE_SIZE);
        assert!(p1.has_more);
        let p2 = list_folder_internal(&explorer, &session.session_id, None, p1.next_cursor.as_deref(), None, false)
            .unwrap();
        assert_eq!(p2.entries.len(), DEFAULT_PAGE_SIZE);
        assert!(p2.has_more);
        let p3 = list_folder_internal(&explorer, &session.session_id, None, p2.next_cursor.as_deref(), None, false)
            .unwrap();
        assert_eq!(p3.entries.len(), 120);
        assert!(!p3.has_more);
        assert!(p3.next_cursor.is_none());
        assert_eq!(p1.entries[0].name, "doc-1.txt");
        assert_eq!(p3.entries.last().unwrap().name, "doc-520.txt");

        for preview_name in [
            "a.log", "a.json", "a.jsonl", "a.yaml", "a.yml",
            "a.toml", "a.ini", "a.conf", "a.xml", "a.html", "a.css", "README", "license",
        ] {
            assert_eq!(classify_file_name(preview_name), (EntryCapability::TextPreview, None), "{preview_name}");
        }
        assert_eq!(classify_file_name("README.bin"), (EntryCapability::Unsupported, None));
        assert_eq!(classify_file_name("README.md"), (EntryCapability::Document, Some(DocumentKind::Markdown)));
        assert_eq!(classify_file_name("LICENSE.TXT"), (EntryCapability::Document, Some(DocumentKind::Txt)));
        for image_name in ["photo.png", "scan.JPG", "fig.webp", "anim.gif", "raw.tif", "multi.TIFF", "ios.heic", "icon.svg", "next.avif"] {
            assert_eq!(classify_file_name(image_name), (EntryCapability::Document, Some(DocumentKind::Image)), "{image_name}");
        }
        for sheet_name in ["data.xlsx", "macro.xlsm", "legacy.xls", "calc.ods", "a.CSV", "a.tsv"] {
            assert_eq!(classify_file_name(sheet_name), (EntryCapability::Document, Some(DocumentKind::Sheet)), "{sheet_name}");
        }
        for word_name in ["paper.docx", "old.DOC", "notes.rtf", "libre.odt"] {
            assert_eq!(classify_file_name(word_name), (EntryCapability::Document, Some(DocumentKind::Word)), "{word_name}");
        }
    }

    #[test]
    fn create_entry_supports_txt_md_directory_no_overwrite_and_validation() {
        let tree = TempTree::new("create-entry");
        let existing_file = tree.0.join("existing.txt");
        fs::write(&existing_file, b"keep-me-intact").unwrap();

        let explorer = WorkspaceExplorer::default();
        let allowed = AllowedFiles::default();
        let session = open_root_dir_internal(&explorer, &tree.0, None, false).unwrap();

        // 先建立一个游标，验证新建后会令该目录旧游标失效
        for index in 1..=3 {
            fs::write(tree.0.join(format!("seed-{index}.txt")), b"seed").unwrap();
        }
        let paged = list_folder_internal(&explorer, &session.session_id, None, None, Some(2), false).unwrap();
        let old_cursor = paged.next_cursor.unwrap();

        // 无扩展名自动追加 .txt，空 UTF-8 文件并立即授权
        let created_txt = create_entry_internal(
            &explorer,
            &allowed,
            &session.session_id,
            None,
            "读书笔记",
            CreateEntryKind::File,
        )
        .unwrap();
        assert_eq!(created_txt.entry.name, "读书笔记.txt");
        assert_eq!(created_txt.entry.relative_path, "读书笔记.txt");
        assert_eq!(created_txt.entry.document_kind, Some(DocumentKind::Txt));
        let txt_path = created_txt.path.as_deref().unwrap();
        assert!(verify_allowed_document(txt_path, &allowed).is_ok());
        assert_eq!(fs::read(tree.0.join("读书笔记.txt")).unwrap(), b"");

        // 新建后旧游标立即失效
        assert_eq!(
            list_folder_internal(&explorer, &session.session_id, None, Some(&old_cursor), Some(2), false)
                .unwrap_err()
                .code,
            ExplorerErrorCode::StaleCursor
        );

        // 单级新建文件夹，并在其下新建 .md / .markdown
        let created_dir = create_entry_internal(
            &explorer,
            &allowed,
            &session.session_id,
            None,
            "研究笔记",
            CreateEntryKind::Directory,
        )
        .unwrap();
        assert_eq!(created_dir.entry.kind, EntryKind::Directory);
        assert!(created_dir.path.is_none());

        let created_md = create_entry_internal(
            &explorer,
            &allowed,
            &session.session_id,
            Some("研究笔记"),
            "outline.md",
            CreateEntryKind::File,
        )
        .unwrap();
        assert_eq!(created_md.entry.relative_path, "研究笔记/outline.md");
        assert_eq!(created_md.entry.document_kind, Some(DocumentKind::Markdown));
        assert!(verify_allowed_document(created_md.path.as_deref().unwrap(), &allowed).is_ok());

        let created_markdown = create_entry_internal(
            &explorer,
            &allowed,
            &session.session_id,
            Some("研究笔记"),
            "summary.markdown",
            CreateEntryKind::File,
        )
        .unwrap();
        assert_eq!(created_markdown.entry.document_kind, Some(DocumentKind::Markdown));

        // 重名不覆盖原文件，也不允许重名目录
        assert_eq!(
            create_entry_internal(&explorer, &allowed, &session.session_id, None, "existing", CreateEntryKind::File)
                .unwrap_err()
                .code,
            ExplorerErrorCode::AlreadyExists
        );
        assert_eq!(fs::read(&existing_file).unwrap(), b"keep-me-intact");
        assert_eq!(
            create_entry_internal(&explorer, &allowed, &session.session_id, None, "研究笔记", CreateEntryKind::Directory)
                .unwrap_err()
                .code,
            ExplorerErrorCode::AlreadyExists
        );

        // 非法名称、多级路径、保留设备名和不允许的扩展名全部拦截
        for bad_file in [
            "",
            "   ",
            "sub/file.txt",
            r"sub\file.txt",
            "../escape.txt",
            "CON",
            "NUL.txt",
            "note.pdf",
            "script.js",
            "config.json",
            "trail.",
            "space ",
            "bad:name.txt",
        ] {
            assert_eq!(
                create_entry_internal(&explorer, &allowed, &session.session_id, None, bad_file, CreateEntryKind::File)
                    .unwrap_err()
                    .code,
                ExplorerErrorCode::InvalidPath,
                "expected InvalidPath for file {bad_file:?}"
            );
        }
        for bad_dir in ["", "a/b", r"a\b", "..", "AUX", "dir."] {
            assert_eq!(
                create_entry_internal(&explorer, &allowed, &session.session_id, None, bad_dir, CreateEntryKind::Directory)
                    .unwrap_err()
                    .code,
                ExplorerErrorCode::InvalidPath,
                "expected InvalidPath for dir {bad_dir:?}"
            );
        }
    }

    #[test]
    fn concurrent_create_entry_is_exclusive_without_overwrite() {
        use std::sync::{Arc, Barrier};

        let tree = TempTree::new("create-race");
        let explorer = Arc::new(WorkspaceExplorer::default());
        let allowed = Arc::new(AllowedFiles::default());
        let session = open_root_dir_internal(&explorer, &tree.0, None, false).unwrap();

        let workers = 8usize;
        let barrier = Arc::new(Barrier::new(workers));
        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            let explorer = Arc::clone(&explorer);
            let allowed = Arc::clone(&allowed);
            let barrier = Arc::clone(&barrier);
            let sid = session.session_id.clone();
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                create_entry_internal(&explorer, &allowed, &sid, None, "race-note.md", CreateEntryKind::File)
            }));
        }

        let mut ok_count = 0usize;
        let mut exists_count = 0usize;
        for handle in handles {
            match handle.join().unwrap() {
                Ok(_) => ok_count += 1,
                Err(error) if error.code == ExplorerErrorCode::AlreadyExists => exists_count += 1,
                Err(other) => panic!("unexpected error in concurrent create: {other:?}"),
            }
        }
        assert_eq!(ok_count, 1);
        assert_eq!(exists_count, workers - 1);
    }

    #[test]
    fn text_preview_handles_encodings_utf16_binary_limit_and_does_not_authorize() {
        let tree = TempTree::new("text-preview");
        fs::write(tree.0.join("page.html"), b"<html><body><script>alert(1)</script></body></html>").unwrap();
        fs::write(tree.0.join("README"), "说明文档\nLine 2".as_bytes()).unwrap();

        // UTF-16LE with BOM
        let mut utf16_le = vec![0xFFu8, 0xFE];
        for unit in "你好 UTF-16LE".encode_utf16() {
            utf16_le.extend_from_slice(&unit.to_le_bytes());
        }
        fs::write(tree.0.join("utf16le.log"), &utf16_le).unwrap();

        // UTF-16BE with BOM
        let mut utf16_be = vec![0xFEu8, 0xFF];
        for unit in "你好 UTF-16BE".encode_utf16() {
            utf16_be.extend_from_slice(&unit.to_be_bytes());
        }
        fs::write(tree.0.join("utf16be.ini"), &utf16_be).unwrap();

        // GB18030
        let (gb_bytes, _, _) = encoding_rs::GB18030.encode("中文日志 GB18030 内容");
        fs::write(tree.0.join("legacy.log"), gb_bytes.as_ref()).unwrap();

        // 二进制伪装成 .log / .json
        let mut fake_png = b"\x89PNG\r\n\x1a\n".to_vec();
        fake_png.extend_from_slice(b"pretend log payload");
        fs::write(tree.0.join("fake-png.log"), &fake_png).unwrap();
        fs::write(tree.0.join("nul-bytes.json"), b"{\"a\":1}\0{\"b\":2}").unwrap();
        let mut control_noise = vec![0x01u8; 40];
        control_noise.extend_from_slice(b"noise");
        fs::write(tree.0.join("controls.log"), &control_noise).unwrap();

        // 超过 8 MiB
        fs::write(tree.0.join("huge.log"), vec![b'a'; PREVIEW_TEXT_LIMIT + 1]).unwrap();
        // 非纯文本候选扩展名
        fs::write(tree.0.join("paper.pdf"), b"%PDF-1.7\n1").unwrap();
        fs::write(tree.0.join("img.png"), b"\x89PNG").unwrap();

        let explorer = WorkspaceExplorer::default();
        let allowed = AllowedFiles::default();
        let session = open_root_dir_internal(&explorer, &tree.0, None, false).unwrap();

        let html = read_text_preview_internal(&explorer, &session.session_id, "page.html", None).unwrap();
        assert_eq!(html.encoding.as_deref(), Some("UTF-8"));
        assert_eq!(html.content.as_deref(), Some("<html><body><script>alert(1)</script></body></html>"));

        let readme = read_text_preview_internal(&explorer, &session.session_id, "README", None).unwrap();
        assert_eq!(readme.content.as_deref(), Some("说明文档\nLine 2"));

        let le = read_text_preview_internal(&explorer, &session.session_id, "utf16le.log", None).unwrap();
        assert_eq!(le.encoding.as_deref(), Some("UTF-16LE"));
        assert!(le.bom);
        assert_eq!(le.content.as_deref(), Some("你好 UTF-16LE"));

        let be = read_text_preview_internal(&explorer, &session.session_id, "utf16be.ini", None).unwrap();
        assert_eq!(be.encoding.as_deref(), Some("UTF-16BE"));
        assert!(be.bom);
        assert_eq!(be.content.as_deref(), Some("你好 UTF-16BE"));

        // GB18030 未指定编码时返回 content: None 交由前端弹编码选择框
        let gb_prompt = read_text_preview_internal(&explorer, &session.session_id, "legacy.log", None).unwrap();
        assert!(gb_prompt.content.is_none());
        assert!(gb_prompt.encoding.is_none());

        let gb_decoded =
            read_text_preview_internal(&explorer, &session.session_id, "legacy.log", Some("GB18030")).unwrap();
        assert_eq!(gb_decoded.encoding.as_deref(), Some("GB18030"));
        assert_eq!(gb_decoded.content.as_deref(), Some("中文日志 GB18030 内容"));

        // 伪装二进制均返回 BinaryFile
        for fake in ["fake-png.log", "nul-bytes.json", "controls.log"] {
            assert_eq!(
                read_text_preview_internal(&explorer, &session.session_id, fake, None)
                    .unwrap_err()
                    .code,
                ExplorerErrorCode::BinaryFile,
                "expected BinaryFile for {fake}"
            );
        }
        // 即便手动强制 UTF-16LE 也拦截带 PNG 签名的伪装文件
        assert_eq!(
            read_text_preview_internal(&explorer, &session.session_id, "fake-png.log", Some("UTF-16LE"))
                .unwrap_err()
                .code,
            ExplorerErrorCode::BinaryFile
        );

        // 超大小与不支持扩展名
        assert_eq!(
            read_text_preview_internal(&explorer, &session.session_id, "huge.log", None)
                .unwrap_err()
                .code,
            ExplorerErrorCode::TooLarge
        );
        for unsupported in ["paper.pdf", "img.png"] {
            assert_eq!(
                read_text_preview_internal(&explorer, &session.session_id, unsupported, None)
                    .unwrap_err()
                    .code,
                ExplorerErrorCode::UnsupportedType
            );
        }

        // 只读预览绝不污染 AllowedFiles
        assert!(allowed.0.lock().unwrap().is_empty());
    }

    #[test]
    fn long_chinese_paths_same_name_different_dirs_and_5000_entries_pagination() {
        let tree = TempTree::new("batch6-edge");

        // 1) 长中文嵌套路径的列举、新建与打开
        let cn_rel = "科研资料_第一阶段/2026年度文献综述与实验记录/子目录甲";
        fs::create_dir_all(tree.0.join(cn_rel)).unwrap();

        // 2) 同名不同路径的常规文档与纯文本预览互不冲突
        fs::create_dir_all(tree.0.join("dir-a")).unwrap();
        fs::create_dir_all(tree.0.join("dir-b")).unwrap();
        fs::write(tree.0.join("dir-a").join("same.txt"), b"from-a").unwrap();
        fs::write(tree.0.join("dir-b").join("same.txt"), b"from-b").unwrap();
        fs::write(tree.0.join("dir-a").join("data.log"), b"log-a").unwrap();
        fs::write(tree.0.join("dir-b").join("data.log"), b"log-b").unwrap();

        // 3) 五千条目的惰性分页加载（200 项/批 = 25 页）
        let huge_dir = tree.0.join("five-thousand");
        fs::create_dir_all(&huge_dir).unwrap();
        for index in 1..=5000 {
            fs::write(huge_dir.join(format!("item-{index}.txt")), b"x").unwrap();
        }

        let explorer = WorkspaceExplorer::default();
        let allowed = AllowedFiles::default();
        let session = open_root_dir_internal(&explorer, &tree.0, None, false).unwrap();

        let created_cn = create_entry_internal(
            &explorer,
            &allowed,
            &session.session_id,
            Some(cn_rel),
            "论文笔记_最终版.md",
            CreateEntryKind::File,
        )
        .unwrap();
        assert_eq!(created_cn.entry.relative_path, format!("{cn_rel}/论文笔记_最终版.md"));
        let opened_cn = open_file_internal(
            &explorer,
            &allowed,
            &session.session_id,
            &created_cn.entry.relative_path,
        )
        .unwrap();
        assert_eq!(opened_cn.document_kind, Some(DocumentKind::Markdown));
        assert!(verify_allowed_document(opened_cn.path.as_deref().unwrap(), &allowed).is_ok());

        let open_a = open_file_internal(&explorer, &allowed, &session.session_id, "dir-a/same.txt").unwrap();
        let open_b = open_file_internal(&explorer, &allowed, &session.session_id, "dir-b/same.txt").unwrap();
        assert_ne!(open_a.path, open_b.path);
        assert_eq!(fs::read(open_a.path.as_deref().unwrap()).unwrap(), b"from-a");
        assert_eq!(fs::read(open_b.path.as_deref().unwrap()).unwrap(), b"from-b");

        let preview_a = read_text_preview_internal(&explorer, &session.session_id, "dir-a/data.log", None).unwrap();
        let preview_b = read_text_preview_internal(&explorer, &session.session_id, "dir-b/data.log", None).unwrap();
        assert_eq!(preview_a.content.as_deref(), Some("log-a"));
        assert_eq!(preview_b.content.as_deref(), Some("log-b"));

        let mut cursor: Option<String> = None;
        let mut seen = std::collections::HashSet::new();
        let mut pages = 0usize;
        let mut first_name = String::new();
        let mut last_name = String::new();
        loop {
            let page = list_folder_internal(
                &explorer,
                &session.session_id,
                Some("five-thousand"),
                cursor.as_deref(),
                None,
                false,
            )
            .unwrap();
            assert_eq!(page.total, 5000);
            if pages == 0 {
                first_name = page.entries[0].name.clone();
            }
            if let Some(last) = page.entries.last() {
                last_name = last.name.clone();
            }
            for entry in &page.entries {
                assert!(seen.insert(entry.relative_path.clone()), "duplicate entry {}", entry.relative_path);
            }
            pages += 1;
            if !page.has_more {
                assert!(page.next_cursor.is_none());
                break;
            }
            cursor = page.next_cursor;
        }
        assert_eq!(pages, 25);
        assert_eq!(seen.len(), 5000);
        assert_eq!(first_name, "item-1.txt");
        assert_eq!(last_name, "item-5000.txt");
    }
}
