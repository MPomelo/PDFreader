use serde::{Deserialize, Serialize};
use std::io;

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

    pub(super) fn from_io(error: io::Error, context: &str) -> Self {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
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
    pub has_parent: bool,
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

