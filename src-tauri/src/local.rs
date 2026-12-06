use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashSet, fs::{self, OpenOptions}, path::{Path, PathBuf}, sync::{Arc, Mutex}};
use tauri::Manager;
#[derive(Default)] pub struct LocalState(pub Arc<Mutex<()>>);
#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Record { version: u32, pub(crate) revision: u64, pub(crate) data: Value }
fn filename(kind: &str, document: &str) -> Result<String, String> {
    match kind {
        "state" | "notes" | "chat" if document.is_empty() => Ok(format!("{kind}.json")),
        "cache" if document.len() == 64 && document.bytes().all(|b| b.is_ascii_hexdigit()) => Ok(format!("cache-{}.json", document.to_ascii_lowercase())),
        _ => Err("本地数据类型或文档标识无效".into()),
    }
}
pub(crate) fn read(path: &Path) -> Result<Record, String> {
    if !path.exists() { return Ok(Record { version: 1, revision: 0, data: Value::Null }); }
    if fs::metadata(path).map_err(|e| e.to_string())?.len() > 2 * 1024 * 1024 { return Err("本地数据过大；原文件保持不变，请先备份恢复".into()); }
    let record: Record = serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?)
        .map_err(|_| "本地数据损坏，未覆盖原文件；可备份损坏文件后恢复空数据".to_string())?;
    if record.version != 1 { return Err("本地数据版本不支持，未覆盖原文件".into()); }
    Ok(record)
}
pub(crate) fn write(path: &Path, expected: u64, data: Value, verify: impl FnOnce(&Value, &Value) -> Result<(), String>) -> Result<Record, String> {
    let current = read(path)?;
    if current.revision != expected { return Err("另一窗口已更新本地数据，请重新载入后重试；未覆盖其修改".into()); }
    verify(&current.data, &data)?;
    let record = Record { version: 1, revision: expected.checked_add(1).ok_or("数据版本已达上限")?, data };
    let bytes = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
    if bytes.len() > 2 * 1024 * 1024 { return Err("本地数据达到 2 MiB 上限，请先导出并整理笔记；未删除已有内容".into()); }
    crate::files::atomic_write_checked(path, &bytes, || Ok(()))?; Ok(record)
}

fn chat_source_paths(data: &Value) -> impl Iterator<Item = (&str, &str)> {
    data["conversations"].as_array().into_iter().flatten().flat_map(conversation_source_paths)
}

pub(crate) fn conversation_source_paths(conversation: &Value) -> impl Iterator<Item = (&str, &str)> {
    conversation["turns"].as_array().into_iter().flatten()
        .flat_map(|turn| turn["materials"].as_array().into_iter().flatten())
        .filter_map(|material| Some((material["id"].as_str()?, material["source"]["path"].as_str()?)))
}

fn verify_chat_sources(previous: &Value, next: &Value, allowed: &HashSet<PathBuf>) -> Result<(), String> {
    verify_source_paths(chat_source_paths(previous), chat_source_paths(next), allowed)
}

pub(crate) fn verify_source_paths<'a>(previous: impl Iterator<Item = (&'a str, &'a str)>, next: impl Iterator<Item = (&'a str, &'a str)>, allowed: &HashSet<PathBuf>) -> Result<(), String> {
    let saved: HashSet<_> = previous.collect();
    for (id, path) in next {
        if !allowed.contains(Path::new(path)) && !saved.contains(&(id, path)) {
            return Err("请先打开或选择引用对应的原文文件。".into());
        }
    }
    Ok(())
}
pub(crate) fn lock(path: &Path) -> Result<std::fs::File, String> {
    let mut options = OpenOptions::new(); options.read(true).write(true).create(true).truncate(false);
    #[cfg(windows)] { use std::os::windows::fs::OpenOptionsExt; options.share_mode(0); }
    options.open(path.with_extension("lock")).map_err(|_| "另一窗口正在读写本地数据，请稍后重试".into())
}
pub(crate) fn directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("local-v1");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?; Ok(dir)
}
#[tauri::command]
pub async fn local_read(app: tauri::AppHandle, state: tauri::State<'_, LocalState>, kind: String, document: String) -> Result<Record, String> {
    let lock_mutex = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_mutex.lock().map_err(|e| e.to_string())?;
        let path = directory(&app)?.join(filename(&kind, &document)?); let _lock = lock(&path)?; read(&path)
    }).await.map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn local_write(app: tauri::AppHandle, state: tauri::State<'_, LocalState>, files: tauri::State<'_, crate::AllowedFiles>, kind: String, document: String, revision: u64, data: Value) -> Result<Record, String> {
    let lock_mutex = Arc::clone(&state.0);
    let allowed_snapshot = if kind == "chat" {
        Some(files.0.lock().map_err(|_| "文件列表暂不可用")?.clone())
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_mutex.lock().map_err(|e| e.to_string())?;
        let path = directory(&app)?.join(filename(&kind, &document)?); let _lock = lock(&path)?;
        let record = write(&path, revision, data, |previous, next| {
            if let Some(ref allowed) = allowed_snapshot {
                verify_chat_sources(previous, next, allowed)?;
            }
            Ok(())
        })?;
        if kind == "cache" { prune_caches(path.parent().unwrap(), &path)?; }
        Ok(record)
    }).await.map_err(|e| e.to_string())?
}
fn prune_caches(dir: &Path, keep: &Path) -> Result<(), String> {
    let mut entries: Vec<_> = fs::read_dir(dir).map_err(|e| e.to_string())?.filter_map(Result::ok).filter_map(|entry| {
        let name = entry.file_name().to_string_lossy().into_owned();
        let id = name.strip_prefix("cache-")?.strip_suffix(".json")?;
        if filename("cache", id).ok()? != name { return None; }
        let metadata = entry.metadata().ok()?;
        if !metadata.is_file() { return None; }
        Some((entry.path(), metadata.modified().ok()?, metadata.len()))
    }).collect();
    entries.sort_by_key(|entry| entry.1);
    let mut bytes: u64 = entries.iter().map(|entry| entry.2).sum(); let mut count = entries.len();
    for (path, _, size) in entries {
        if count <= 64 && bytes <= 32 * 1024 * 1024 { break; }
        if path != keep { let _lock = lock(&path)?; if fs::remove_file(&path).is_ok() { bytes -= size; count -= 1; } }
    }
    Ok(())
}
#[tauri::command]
pub async fn local_recover(app: tauri::AppHandle, state: tauri::State<'_, LocalState>, kind: String, document: String) -> Result<String, String> {
    let lock_mutex = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_mutex.lock().map_err(|e| e.to_string())?;
        let path = directory(&app)?.join(filename(&kind, &document)?); let _lock = lock(&path)?;
        if !path.exists() { return Ok("原文件不存在，可重新载入".into()); }
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|e| e.to_string())?.as_nanos();
        let backup = path.with_extension(format!("{stamp}.backup"));
        fs::copy(&path, &backup).map_err(|e| e.to_string())?;
        fs::remove_file(&path).map_err(|e| e.to_string())?;
        Ok(format!("原数据已备份：{}", backup.display()))
    }).await.map_err(|e| e.to_string())?
}
#[tauri::command]
pub fn reopen_pdf(app: tauri::AppHandle, local: tauri::State<LocalState>, files: tauri::State<crate::AllowedFiles>, path: String) -> Result<String, String> {
    let _guard = local.0.lock().map_err(|e| e.to_string())?;
    let state_path = directory(&app)?.join("state.json"); let _lock = lock(&state_path)?;
    let record = read(&state_path)?;
    if !record.data["recents"].as_array().is_some_and(|items| items.iter().any(|item| item["path"].as_str() == Some(path.as_str()))) {
        return Err("该文件不在最近记录中，请使用打开文件重新定位".into());
    }
    crate::allow(PathBuf::from(path), &files).map_err(|_| "文件已移动或不存在，请在最近文件中重新定位或移除记录".into())
}
#[tauri::command]
pub fn reopen_workspace_document(app: tauri::AppHandle, local: tauri::State<LocalState>, files: tauri::State<crate::AllowedFiles>, path: String) -> Result<String, String> {
    let _guard = local.0.lock().map_err(|e| e.to_string())?;
    let state_path = directory(&app)?.join("state.json");
    let _lock = lock(&state_path)?;
    let record = read(&state_path)?;
    let workspace = &record.data["workspace"];
    let allowed = workspace["version"].as_u64() == Some(1) && workspace["resources"].as_array().is_some_and(|items| {
        items.iter().any(|item| {
            matches!(item["kind"].as_str(), Some("pdf" | "markdown" | "txt" | "image" | "sheet" | "word"))
                && item["path"].as_str() == Some(path.as_str())
        })
    });
    if !allowed { return Err("请使用打开文档重新选择该文件。".into()); }
    crate::allow(PathBuf::from(path), &files).map_err(|_| "无法读取文件，可能已移动或权限已变化。".into())
}
#[tauri::command]
pub async fn reopen_chat_source(app: tauri::AppHandle, local: tauri::State<'_, LocalState>, files: tauri::State<'_, crate::AllowedFiles>, temporary_sources: tauri::State<'_, crate::chat_history::TemporarySources>, conversation_id: String, material_id: String, path: String) -> Result<String, String> {
    let requested = PathBuf::from(&path);
    let already_opened = files.0.lock().map_err(|_| "文件列表暂不可用")?.contains(&requested);
    if !already_opened && !temporary_sources.contains(&conversation_id, &material_id, &path) {
        let saved = crate::chat_history::with_history(app, local, move |_, store| {
            let conversation = crate::chat_history::read_conversation(store, &conversation_id)?;
            Ok(conversation.is_some_and(|data| conversation_source_paths(&data).any(|(saved_id, saved_path)| saved_id == material_id && saved_path == path)))
        }).await?;
        if !saved {
            return Err("此引用没有可重新打开的原文，请手动选择文件。".into());
        }
    }
    let resolved = requested.canonicalize().map_err(|_| "原文已移动或无法读取，请重新选择文件。")?;
    if resolved != requested { return Err("原文路径已变更，请重新选择文件。".into()); }
    crate::allow(resolved, &files)
}
#[tauri::command]
pub async fn export_notes(markdown: String) -> Result<Option<String>, String> {
    if markdown.len() > 2 * 1024 * 1024 { return Err("导出内容过大".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = rfd::FileDialog::new().add_filter("Markdown", &["md"]).set_file_name("PDFreader-翻译笔记.md").save_file() else { return Ok(None); };
        if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("md")) { return Err("笔记导出必须使用 .md 扩展名".into()); }
        crate::files::atomic_write_checked(&path, markdown.as_bytes(), || Ok(()))?; Ok(Some(path.to_string_lossy().into_owned()))
    }).await.map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn export_chat(markdown: String, files: tauri::State<'_, crate::AllowedFiles>) -> Result<Option<String>, String> {
    if markdown.len() > 128 * 1024 * 1024 { return Err("对话导出内容超过 128 MiB。".into()); }
    let originals = files.0.lock().map_err(|_| "文件列表暂不可用")?.iter().cloned().collect::<Vec<_>>();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = rfd::FileDialog::new().add_filter("Markdown", &["md"]).set_file_name("PDFreader-对话.md").save_file() else { return Ok(None); };
        if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("md")) { return Err("对话导出必须使用 .md 扩展名".into()); }
        if path.canonicalize().ok().is_some_and(|target| originals.contains(&target)) {
            return Err("请另选导出路径，避免覆盖已打开的文档。".into());
        }
        crate::files::atomic_write_checked(&path, markdown.as_bytes(), || Ok(()))?;
        Ok(Some(path.to_string_lossy().into_owned()))
    }).await.map_err(|_| "无法启动对话导出")?
}
#[cfg(test)] mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    #[test] fn chat_sources_require_open_permission_when_new_or_reassigned() {
        let history = |id, path| serde_json::json!({"conversations":[{"turns":[{"materials":[{"id":id,"source":{"path":path}}]}]}]});
        let original = "C:/papers/source.md";
        let moved = "C:/papers/moved.md";
        let saved = history("reference", original);
        let empty = HashSet::new();
        assert!(verify_chat_sources(&Value::Null, &saved, &empty).is_err());
        assert!(verify_chat_sources(&Value::Null, &saved, &HashSet::from([PathBuf::from(original)])).is_ok());
        assert!(verify_chat_sources(&saved, &saved, &empty).is_ok());
        assert!(verify_chat_sources(&saved, &history("different", original), &empty).is_err());
        assert!(verify_chat_sources(&saved, &history("reference", moved), &empty).is_err());
        assert!(verify_chat_sources(&saved, &history("reference", moved), &HashSet::from([PathBuf::from(moved)])).is_ok());
    }
    #[test] fn atomic_revision_corruption_and_size_failures_preserve_saved_data() {
        let dir = std::env::temp_dir().join(format!("pdfreader-local-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(&dir).unwrap(); let path = dir.join("notes.json");
        assert_eq!(read(&path).unwrap().revision, 0);
        let allow = |_: &Value, _: &Value| Ok(());
        write(&path, 0, serde_json::json!({"notes":["$x$"]}), allow).unwrap(); let good = fs::read(&path).unwrap();
        assert!(write(&path, 0, Value::Null, allow).is_err()); assert_eq!(fs::read(&path).unwrap(), good);
        assert!(write(&path, 1, Value::String("x".repeat(2 * 1024 * 1024)), allow).is_err()); assert_eq!(fs::read(&path).unwrap(), good);
        fs::write(&path, b"corrupt").unwrap(); assert!(write(&path, 1, Value::Null, allow).is_err()); assert_eq!(fs::read(&path).unwrap(), b"corrupt");
        fs::remove_dir_all(dir).unwrap();
    }
    #[test] fn cache_paths_and_cleanup_never_touch_notes_or_state() {
        assert!(filename("cache", "../notes").is_err()); assert!(filename("notes", "id").is_err());
        let dir = std::env::temp_dir().join(format!("pdfreader-cache-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))); fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("notes.json"), b"notes").unwrap(); fs::write(dir.join("state.json"), b"state").unwrap();
        for i in 0..66 { fs::write(dir.join(format!("cache-{i:064x}.json")), b"cache").unwrap(); }
        prune_caches(&dir, &dir.join(format!("cache-{:064x}.json", 65))).unwrap();
        assert_eq!(fs::read(dir.join("notes.json")).unwrap(), b"notes"); assert_eq!(fs::read(dir.join("state.json")).unwrap(), b"state");
        assert_eq!(fs::read_dir(&dir).unwrap().filter_map(Result::ok).filter(|e| e.path().extension().is_some_and(|v|v=="json")).count(), 66);
        fs::remove_dir_all(dir).unwrap();
    }
}
