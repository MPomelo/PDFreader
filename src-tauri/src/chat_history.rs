use crate::{files::atomic_write_checked, local, AllowedFiles};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::{HashMap, HashSet}, fs::{self, File}, io::{self, BufRead, BufReader, Read}, path::{Path, PathBuf}, sync::{Arc, Mutex}};
use tauri::{AppHandle, State};

const SESSION_LIMIT: usize = 64 * 1024 * 1024;
const HEADER_LIMIT: usize = 4096;
const PREFERENCES: &str = "preferences.json";

type SourcePaths = Vec<(String, String)>;
#[derive(Default)]
pub struct TemporarySources(Arc<Mutex<HashMap<String, SourcePaths>>>);

impl TemporarySources {
    pub(crate) fn contains(&self, conversation_id: &str, material_id: &str, path: &str) -> bool {
        self.0.lock().ok().is_some_and(|sessions| sessions.get(conversation_id).is_some_and(|paths|
            paths.iter().any(|(id, saved_path)| id == material_id && saved_path == path)))
    }
}

#[derive(Deserialize, Serialize)]
struct Summary {
    id: String,
    title: String,
    updated: String,
}

#[derive(Serialize, Default)]
pub struct HistoryList {
    entries: Vec<Summary>,
    unreadable: usize,
}

fn session_name(id: &str) -> String {
    format!("session-{:x}.json", Sha256::digest(id.as_bytes()))
}

fn session_file(name: &str) -> bool {
    name.strip_prefix("session-").and_then(|name| name.strip_suffix(".json"))
        .is_some_and(|digest| digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

fn summary(conversation: &Value) -> Result<Summary, String> {
    let id = conversation["id"].as_str().filter(|id| id.len() <= 512).ok_or("无效的对话标识")?;
    let updated = conversation["updated"].as_str().filter(|time| time.len() <= 200).ok_or("无效的对话时间")?;
    let turns = conversation["turns"].as_array().ok_or("对话内容格式无效")?;
    let prompt = turns.first().and_then(|turn| turn["prompt"].as_str()).unwrap_or("");
    let title: String = prompt.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(55).collect();
    Ok(Summary { id: id.into(), title: if title.is_empty() { "AI 对话".into() } else { title }, updated: updated.into() })
}

fn write_session(store: &Path, conversation: &Value) -> Result<(), String> {
    let metadata = summary(conversation)?;
    let mut bytes = serde_json::to_vec(&metadata).map_err(|e| e.to_string())?;
    if bytes.len() >= HEADER_LIMIT { return Err("对话摘要超过大小限制".into()); }
    bytes.push(b'\n');
    serde_json::to_writer(&mut bytes, conversation).map_err(|e| e.to_string())?;
    if bytes.len() > SESSION_LIMIT { return Err("这份对话超过 64 MiB，已有记录已保留。可导出后开始新对话。".into()); }
    atomic_write_checked(&store.join(session_name(&metadata.id)), &bytes, || Ok(()))
}

fn read_summary(reader: &mut BufReader<File>, filename: &str) -> Result<Summary, String> {
    let mut header = Vec::new();
    reader.take(HEADER_LIMIT as u64).read_until(b'\n', &mut header).map_err(|e| e.to_string())?;
    if header.pop() != Some(b'\n') { return Err("对话历史摘要不完整".into()); }
    let metadata: Summary = serde_json::from_slice(&header).map_err(|_| "对话历史摘要损坏")?;
    if session_name(&metadata.id) != filename { return Err("对话文件标识不匹配".into()); }
    Ok(metadata)
}

pub(crate) fn read_conversation(store: &Path, id: &str) -> Result<Option<Value>, String> {
    let name = session_name(id);
    let file = match File::open(store.join(&name)) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    if file.metadata().map_err(|e| e.to_string())?.len() > SESSION_LIMIT as u64 {
        return Err("对话历史文件超过 64 MiB，原文件已保留。".into());
    }
    let mut reader = BufReader::new(file);
    read_summary(&mut reader, &name)?;
    let mut bytes = Vec::new();
    reader.take(SESSION_LIMIT as u64 + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() > SESSION_LIMIT { return Err("对话历史文件超过 64 MiB。".into()); }
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| "对话历史内容损坏，原文件已保留。")?;
    if summary(&data)?.id != id { return Err("对话历史内容与文件标识不匹配".into()); }
    Ok(Some(data))
}

fn migrate(root: &Path) -> Result<PathBuf, String> {
    let store = root.join("chat-v2");
    if store.is_dir() { return Ok(store); }
    let staged = root.join("chat-v2.pending");
    let legacy = root.join("chat.json");
    let _legacy_lock = local::lock(&legacy)?;
    let data = local::read(&legacy)?.data;
    if staged.exists() { fs::remove_dir_all(&staged).map_err(|e| e.to_string())?; }
    fs::create_dir(&staged).map_err(|e| e.to_string())?;
    if !data.is_null() {
        if data["version"] != 1 || !data["preferences"].is_object() {
            return Err("旧版对话数据无法迁移，原文件已保留。".into());
        }
        let conversations = data["conversations"].as_array().ok_or("旧版对话历史格式无效，原文件已保留。")?;
        let mut ids = HashSet::new();
        for conversation in conversations {
            let metadata = summary(conversation)?;
            if !ids.insert(metadata.id) { return Err("旧版对话标识重复，原文件已保留。".into()); }
            write_session(&staged, conversation)?;
        }
        local::write(&staged.join(PREFERENCES), 0, data["preferences"].clone(), |_, _| Ok(()))?;
    }
    // Publish the complete directory only after every record has been written.
    fs::rename(staged, &store).map_err(|e| format!("无法启用新版对话存储，原文件已保留：{e}"))?;
    Ok(store)
}

pub(crate) async fn with_history<T: Send + 'static>(app: AppHandle, state: State<'_, local::LocalState>, work: impl FnOnce(&Path, &Path) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let root = local::directory(&app)?;
    let mutex = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = mutex.lock().map_err(|_| "对话存储暂不可用")?;
        let _file_lock = local::lock(&root.join("chat-v2"))?;
        let store = migrate(&root)?;
        work(&root, &store)
    }).await.map_err(|e| e.to_string())?
}

fn list(store: &Path) -> Result<HistoryList, String> {
    let mut history = HistoryList::default();
    for entry in fs::read_dir(store).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let Some(name) = name.to_str().filter(|name| session_file(name)) else { continue; };
        let header = File::open(entry.path()).map(BufReader::new).map_err(|e| e.to_string())
            .and_then(|mut reader| read_summary(&mut reader, name));
        match header {
            Ok(metadata) => history.entries.push(metadata),
            Err(_) => history.unreadable += 1,
        }
    }
    history.entries.sort_by(|a, b| b.updated.cmp(&a.updated).then_with(|| a.id.cmp(&b.id)));
    Ok(history)
}

fn delete(root: &Path, store: &Path, ids: Option<Vec<String>>) -> Result<(), String> {
    if ids.as_ref().is_some_and(Vec::is_empty) { return Ok(()); }
    let legacy = root.join("chat.json");
    let _legacy_lock = local::lock(&legacy)?;
    let old = local::read(&legacy)?;
    if !old.data.is_null() {
        let mut data = old.data;
        let conversations = data["conversations"].as_array_mut().ok_or("无法清理旧版历史备份，原文件已保留。")?;
        let count = conversations.len();
        conversations.retain(|conversation| ids.as_ref().is_some_and(|ids| !ids.iter().any(|id| conversation["id"] == id.as_str())));
        if conversations.len() != count { local::write(&legacy, old.revision, data, |_, _| Ok(()))?; }
    }
    let paths = if let Some(ids) = ids {
        ids.iter().map(|id| store.join(session_name(id))).collect::<Vec<_>>()
    } else {
        fs::read_dir(store).map_err(|e| e.to_string())?.map(|entry| entry.map(|entry| entry.path()))
            .collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
            .into_iter().filter(|path| path.file_name().and_then(|name| name.to_str()).is_some_and(session_file)).collect()
    };
    for path in paths {
        match fs::remove_file(path) {
            Ok(()) => {},
            Err(error) if error.kind() == io::ErrorKind::NotFound => {},
            Err(error) => return Err(format!("无法删除对话，请重试：{error}")),
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn chat_history_preferences(app: AppHandle, state: State<'_, local::LocalState>) -> Result<Value, String> {
    with_history(app, state, |_, store| Ok(local::read(&store.join(PREFERENCES))?.data)).await
}

#[tauri::command]
pub async fn chat_history_save_preferences(app: AppHandle, state: State<'_, local::LocalState>, preferences: Value) -> Result<(), String> {
    with_history(app, state, move |_, store| {
        if !preferences.is_object() { return Err("无效的对话设置".into()); }
        let path = store.join(PREFERENCES);
        let current = local::read(&path)?;
        local::write(&path, current.revision, preferences, |_, _| Ok(()))?;
        Ok(())
    }).await
}

#[tauri::command]
pub async fn chat_history_read(app: AppHandle, state: State<'_, local::LocalState>, id: String) -> Result<Option<Value>, String> {
    with_history(app, state, move |_, store| read_conversation(store, &id)).await
}

#[tauri::command]
pub async fn chat_history_list(app: AppHandle, state: State<'_, local::LocalState>) -> Result<HistoryList, String> {
    with_history(app, state, |_, store| list(store)).await
}

#[tauri::command]
pub async fn chat_history_save(app: AppHandle, state: State<'_, local::LocalState>, files: State<'_, AllowedFiles>, temporary_sources: State<'_, TemporarySources>, conversation: Value) -> Result<(), String> {
    let allowed = files.0.lock().map_err(|_| "文件列表暂不可用")?.clone();
    let temporary_sources = temporary_sources.0.clone();
    with_history(app, state, move |_, store| {
        let id = summary(&conversation)?.id;
        let previous = read_conversation(store, &id)?.unwrap_or(Value::Null);
        let mut retained = temporary_sources.lock().map_err(|_| "临时会话来源暂不可用")?;
        let paths = retained.get(&id).into_iter().flatten().map(|(id, path)| (id.as_str(), path.as_str()));
        local::verify_source_paths(local::conversation_source_paths(&previous).chain(paths), local::conversation_source_paths(&conversation), &allowed)?;
        write_session(store, &conversation)?;
        retained.remove(&id);
        Ok(())
    }).await
}

#[tauri::command]
pub async fn chat_history_delete(app: AppHandle, state: State<'_, local::LocalState>, temporary_sources: State<'_, TemporarySources>, ids: Option<Vec<String>>, temporary: Option<bool>) -> Result<(), String> {
    let temporary_sources = temporary_sources.0.clone();
    with_history(app, state, move |root, store| {
        if !temporary.unwrap_or(false) { return delete(root, store, ids); }
        let [id] = ids.as_deref().unwrap_or_default() else { return Err("请选择一个临时会话".into()); };
        let previous = read_conversation(store, id)?.unwrap_or(Value::Null);
        let paths: SourcePaths = local::conversation_source_paths(&previous).map(|(id, path)| (id.to_owned(), path.to_owned())).collect();
        let mut retained = temporary_sources.lock().map_err(|_| "临时会话来源暂不可用")?;
        let id = id.clone();
        delete(root, store, ids)?;
        if !paths.is_empty() { retained.insert(id, paths); }
        Ok(())
    }).await
}

#[tauri::command]
pub fn chat_history_release_sources(temporary_sources: State<TemporarySources>, id: String) -> Result<(), String> {
    temporary_sources.0.lock().map_err(|_| "临时会话来源暂不可用")?.remove(&id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct Directory(PathBuf);
    impl Directory {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!("chat-history-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Directory {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    fn conversation(id: &str, answer: &str) -> Value {
        json!({"id": id, "updated": "2026-01-01T00:00:00Z", "turns": [
            {"id":"fixture", "prompt":"  Paper\n notes ", "text":answer, "state":"complete", "materials":[
                {"id":"cite", "text":"quote", "source":{"path":"C:/test/paper.md"}}
            ]}
        ]})
    }

    #[test]
    fn interrupted_migration_never_publishes_a_partial_store_and_retries_from_the_legacy_file() {
        let root = Directory::new();
        let legacy = root.0.join("chat.json");
        let prefs = json!({"provider": "anthropic", "prompt": "keep"});
        let archive = |conversations| json!({"version":1,"preferences":prefs,"conversations":conversations});
        let interrupted = conversation("interrupted", "partial");
        local::write(&legacy, 0, archive(vec![interrupted.clone(), interrupted]), |_, _| Ok(())).unwrap();
        let initial = fs::read(&legacy).unwrap();
        assert!(migrate(&root.0).is_err());
        assert!(!root.0.join("chat-v2").exists());
        assert_eq!(fs::read(&legacy).unwrap(), initial);

        let saved = conversation("published", "legacy excerpt and local source");
        local::write(&legacy, 1, archive(vec![saved.clone()]), |_, _| Ok(())).unwrap();
        let original = fs::read(&legacy).unwrap();
        let store = migrate(&root.0).unwrap();
        assert_eq!(list(&store).unwrap().entries.len(), 1);
        assert!(read_conversation(&store, "interrupted").unwrap().is_none());
        assert_eq!(read_conversation(&store, "published").unwrap(), Some(saved));
        assert_eq!(local::read(&store.join(PREFERENCES)).unwrap().data, prefs);
        assert_eq!(fs::read(&legacy).unwrap(), original);
        assert_eq!(migrate(&root.0).unwrap(), store);
    }

    #[test]
    fn independent_sessions_can_exceed_the_legacy_limit_and_delete_with_their_archived_copy() {
        let root = Directory::new();
        let legacy = root.0.join("chat.json");
        local::write(&legacy, 0, json!({"version":1,"preferences":{"provider":"openai"},
            "conversations":[conversation("old", "answer"), conversation("other", "keep me")]
        }), |_, _| Ok(())).unwrap();
        let store = migrate(&root.0).unwrap();
        let long = conversation("old", &"文".repeat(740_000));
        write_session(&store, &long).unwrap();
        assert_eq!(read_conversation(&store, "old").unwrap(), Some(long));
        assert_eq!(list(&store).unwrap().entries.len(), 2);
        delete(&root.0, &store, Some(vec!["old".into()])).unwrap();
        assert!(read_conversation(&store, "old").unwrap().is_none());
        assert_eq!(read_conversation(&store, "other").unwrap(), Some(conversation("other", "keep me")));
        assert_eq!(local::read(&legacy).unwrap().data["conversations"].as_array().unwrap().len(), 1);
        delete(&root.0, &store, None).unwrap();
        assert!(list(&store).unwrap().entries.is_empty());
        assert_eq!(local::read(&legacy).unwrap().data["conversations"].as_array().unwrap().len(), 0);
        assert_eq!(local::read(&store.join(PREFERENCES)).unwrap().data["provider"], "openai");
    }
}
