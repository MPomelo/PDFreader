use std::{
    collections::{HashMap, VecDeque},
    path::PathBuf,
    sync::Mutex,
};

use super::{
    security::{folder_display_name, same_canonical_path, user_display_path},
    types::{
        ExplorerError, ExplorerErrorCode, FolderEntry, FolderPage, WorkspaceFolderSession,
    },
    MAX_CURSOR_SNAPSHOTS,
};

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
            has_parent: self.root.parent().is_some(),
            reused_root,
        }
    }

    pub(super) fn invalidate_directory_cursors(&mut self, relative_path: &str) {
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

    pub(super) fn reserve_request(&self, request_id: Option<u64>) -> Result<u64, ExplorerError> {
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

    pub(super) fn commit_root(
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

    pub(super) fn active_root(&self, session_id: &str) -> Result<PathBuf, ExplorerError> {
        let inner = self.lock_inner()?;
        match inner.session.as_ref() {
            Some(session) if session.id == session_id => Ok(session.root.clone()),
            _ => Err(ExplorerError::new(ExplorerErrorCode::StaleSession, "当前文件夹会话已过期，请重新打开文件夹。")),
        }
    }

    pub(super) fn take_cursor_page(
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

    pub(super) fn store_listing_page(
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

    pub(super) fn invalidate_directory_cursors(&self, session_id: &str, relative_path: &str) {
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

