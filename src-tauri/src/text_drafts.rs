use crate::{files::atomic_write_checked, text, AllowedFiles};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::{self, BufRead, BufReader, Read},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Manager, State};

const HEAD_LIMIT: usize = 2 * 1024 * 1024;
// A 32 MiB Windows-1252 file can occupy up to 96 MiB in UTF-8.
const SOURCE_LIMIT: usize = 96 * 1024 * 1024;
const IMAGE_LIMIT: usize = 16 * 1024 * 1024;

#[derive(Default)]
pub struct DraftState(Arc<Mutex<()>>);

#[derive(Deserialize, Serialize)]
pub struct DraftAsset {
    id: String,
    name: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftMeta {
    version: u32,
    id: String,
    name: String,
    kind: String,
    path: String,
    revision: Option<String>,
    saved_encoding: String,
    encoding: String,
    bom: bool,
    eol: String,
    mode: String,
    wrap: bool,
    column: String,
    copy: bool,
    updated: u64,
    assets: Vec<DraftAsset>,
}

#[derive(Deserialize, Serialize)]
pub struct TextDraft {
    meta: DraftMeta,
    source: String,
}

#[derive(Serialize)]
pub struct DraftSummary {
    id: String,
    name: String,
    path: String,
    updated: u64,
}

#[derive(Serialize, Default)]
pub struct DraftList {
    drafts: Vec<DraftSummary>,
    unreadable: usize,
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 36 && id.bytes().enumerate().all(|(i, byte)| {
        if matches!(i, 8 | 13 | 18 | 23) { byte == b'-' }
        else { byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) }
    })
}

fn draft_dir(root: &Path, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) { return Err("草稿标识无效".into()); }
    Ok(root.join(id))
}

fn asset_path(dir: &Path, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) { return Err("草稿图片标识无效".into()); }
    Ok(dir.join(format!("{id}.image")))
}

fn validate(meta: &DraftMeta) -> Result<(), String> {
    let encoding = |name: &str| matches!(name, "UTF-8" | "UTF-16LE" | "UTF-16BE" | "GB18030" | "Big5" | "windows-1252");
    let kind_matches = match crate::document_extension(Path::new(&meta.path)) {
        Some("md" | "markdown") => meta.kind == "markdown",
        Some("txt") => meta.kind == "txt",
        _ => false,
    };
    if meta.version != 1 || !valid_id(&meta.id) || meta.name.is_empty() || meta.name.len() > 1024
        || !matches!(meta.kind.as_str(), "markdown" | "txt")
        || !encoding(&meta.encoding) || !encoding(&meta.saved_encoding)
        || !matches!(meta.eol.as_str(), "\n" | "\r\n" | "\r")
        || !matches!(meta.mode.as_str(), "edit" | "preview" | "split")
        || !matches!(meta.column.as_str(), "upper" | "lower" | "right")
        || if meta.path.is_empty() { meta.revision.is_some() || meta.copy } else {
            !kind_matches || !Path::new(&meta.path).is_absolute() || !meta.revision.as_ref().is_some_and(|rev|
                rev.len() == 64 && rev.bytes().all(|b| b.is_ascii_hexdigit()))
        }
    { return Err("草稿信息无效".into()); }
    if (meta.kind == "txt" && !meta.assets.is_empty()) || meta.assets.iter().any(|asset|
        !valid_id(&asset.id) || text::single_name(&asset.name).is_err())
    { return Err("草稿图片信息无效".into()); }
    Ok(())
}

// Read only the metadata for the recovery list. Each atomic snapshot contains
// a JSON header followed by the original UTF-8 text, including any line breaks.
fn read_meta(reader: &mut BufReader<File>, id: &str) -> Result<DraftMeta, String> {
    let mut header = Vec::new();
    reader.take(HEAD_LIMIT as u64).read_until(b'\n', &mut header).map_err(|e| e.to_string())?;
    if header.pop() != Some(b'\n') { return Err("草稿头部不完整".into()); }
    let meta: DraftMeta = serde_json::from_slice(&header).map_err(|_| "草稿信息无法读取")?;
    if meta.id != id { return Err("草稿标识不匹配".into()); }
    validate(&meta)?;
    Ok(meta)
}

fn snapshot(dir: &Path) -> io::Result<BufReader<File>> {
    File::open(dir.join("snapshot")).map(BufReader::new)
}

fn read(root: &Path, id: &str) -> Result<TextDraft, String> {
    let mut reader = snapshot(&draft_dir(root, id)?).map_err(|e| e.to_string())?;
    let meta = read_meta(&mut reader, id)?;
    let mut source = String::new();
    reader.take(SOURCE_LIMIT as u64 + 1).read_to_string(&mut source).map_err(|e| e.to_string())?;
    if source.len() > SOURCE_LIMIT { return Err("草稿正文超过大小限制".into()); }
    Ok(TextDraft { meta, source })
}

fn list(root: &Path) -> Result<DraftList, String> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(DraftList::default()),
        Err(error) => return Err(error.to_string()),
    };
    let mut result = DraftList::default();
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let id = entry.file_name();
        let Some(id) = id.to_str().filter(|id| valid_id(id)) else { continue; };
        if !entry.file_type().map_err(|e| e.to_string())?.is_dir() { continue; }
        match snapshot(&entry.path()) {
            Ok(mut reader) => match read_meta(&mut reader, id) {
                Ok(meta) => result.drafts.push(DraftSummary { id: meta.id, name: meta.name, path: meta.path, updated: meta.updated }),
                Err(_) => result.unreadable += 1,
            },
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let stale = entry.metadata().ok()
                    .and_then(|meta| meta.modified().ok())
                    .and_then(|modified| modified.elapsed().ok())
                    .is_some_and(|age| age.as_secs() > 60);
                if stale {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
            Err(_) => result.unreadable += 1,
        }
    }
    result.drafts.sort_by(|a, b| b.updated.cmp(&a.updated).then_with(|| a.id.cmp(&b.id)));
    Ok(result)
}

fn write(root: &Path, draft: TextDraft, original_authorized: bool) -> Result<(), String> {
    validate(&draft.meta)?;
    if draft.source.len() > SOURCE_LIMIT { return Err("草稿正文超过大小限制".into()); }
    let dir = draft_dir(root, &draft.meta.id)?;
    if !draft.meta.path.is_empty() && !original_authorized {
        let previous = snapshot(&dir).ok().and_then(|mut file| read_meta(&mut file, &draft.meta.id).ok());
        if !previous.is_some_and(|meta| meta.path == draft.meta.path && meta.revision == draft.meta.revision) {
            return Err("草稿原文件未经打开操作授权".into());
        }
    }
    for asset in &draft.meta.assets {
        if !asset_path(&dir, &asset.id)?.is_file() { return Err("草稿图片尚未写入".into()); }
    }
    let mut bytes = serde_json::to_vec(&draft.meta).map_err(|e| e.to_string())?;
    if bytes.len() >= HEAD_LIMIT { return Err("草稿信息超过大小限制".into()); }
    bytes.push(b'\n');
    bytes.extend_from_slice(draft.source.as_bytes());
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    atomic_write_checked(&dir.join("snapshot"), &bytes, || Ok(()))
}

async fn with_store<T: Send + 'static>(app: AppHandle, state: State<'_, DraftState>, work: impl FnOnce(&Path) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?.join("text-drafts-v1");
    let mutex = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = mutex.lock().map_err(|_| "草稿存储暂不可用")?;
        work(&root)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn text_draft_list(app: AppHandle, state: State<'_, DraftState>) -> Result<DraftList, String> {
    with_store(app, state, list).await
}

#[tauri::command]
pub async fn text_draft_read(app: AppHandle, state: State<'_, DraftState>, id: String) -> Result<TextDraft, String> {
    with_store(app, state, move |root| read(root, &id)).await
}

#[tauri::command]
pub async fn text_draft_write(app: AppHandle, state: State<'_, DraftState>, files: State<'_, AllowedFiles>, draft: TextDraft) -> Result<(), String> {
    let authorized = files.0.lock().map_err(|_| "文件列表暂不可用")?.contains(Path::new(&draft.meta.path));
    with_store(app, state, move |root| write(root, draft, authorized)).await
}

#[tauri::command]
pub async fn text_draft_store_asset(app: AppHandle, state: State<'_, DraftState>, id: String, asset_id: String, data: String) -> Result<(), String> {
    with_store(app, state, move |root| {
        let dir = draft_dir(root, &id)?;
        let path = asset_path(&dir, &asset_id)?;
        let bytes = text::attachment_bytes(&data)?;
        if bytes.is_empty() || bytes.len() > IMAGE_LIMIT { return Err("草稿图片为空或超过 16 MiB".into()); }
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        atomic_write_checked(&path, &bytes, || Ok(()))
    }).await
}

#[tauri::command]
pub async fn text_draft_read_asset(app: AppHandle, state: State<'_, DraftState>, id: String, asset_id: String) -> Result<tauri::ipc::Response, String> {
    with_store(app, state, move |root| {
        let dir = draft_dir(root, &id)?;
        let meta = read_meta(&mut snapshot(&dir).map_err(|e| e.to_string())?, &id)?;
        if !meta.assets.iter().any(|asset| asset.id == asset_id) { return Err("草稿中没有此图片".into()); }
        let mut bytes = Vec::new();
        File::open(asset_path(&dir, &asset_id)?).and_then(|file| file.take(IMAGE_LIMIT as u64 + 1).read_to_end(&mut bytes)).map_err(|e| e.to_string())?;
        if bytes.is_empty() || bytes.len() > IMAGE_LIMIT { return Err("草稿图片为空或超过 16 MiB".into()); }
        Ok(tauri::ipc::Response::new(bytes))
    }).await
}

#[tauri::command]
pub async fn text_draft_reopen(app: AppHandle, state: State<'_, DraftState>, files: State<'_, AllowedFiles>, id: String) -> Result<Option<String>, String> {
    let path = with_store(app, state, move |root| {
        let dir = draft_dir(root, &id)?;
        let meta = read_meta(&mut snapshot(&dir).map_err(|e| e.to_string())?, &id)?;
        let path = PathBuf::from(meta.path);
        Ok(path.canonicalize().ok().filter(|resolved| *resolved == path && resolved.is_file()))
    }).await?;
    let Some(path) = path else { return Ok(None); };
    Ok(crate::allow(path, &files).ok())
}

#[tauri::command]
pub async fn text_draft_remove(app: AppHandle, state: State<'_, DraftState>, id: String) -> Result<(), String> {
    with_store(app, state, move |root| {
        match fs::remove_dir_all(draft_dir(root, &id)?) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    const ID: &str = "11111111-1111-4111-8111-111111111111";
    const ASSET: &str = "22222222-2222-4222-8222-222222222222";

    struct Directory(PathBuf);
    impl Directory {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!("text-draft-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Directory {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    fn draft() -> TextDraft {
        TextDraft {
            meta: DraftMeta {
                version: 1, id: ID.into(), name: "研究笔记.md".into(), kind: "markdown".into(), path: String::new(), revision: None,
                saved_encoding: "UTF-8".into(), encoding: "UTF-16LE".into(), bom: true, eol: "\r\n".into(),
                mode: "split".into(), wrap: true, column: "lower".into(), copy: false, updated: 100,
                assets: vec![],
            },
            source: "草稿\n\n第二行\0".into(),
        }
    }

    #[test]
    fn a_snapshot_is_replaced_only_after_its_images_are_available() {
        let root = Directory::new();
        write(&root.0, draft(), false).unwrap();
        let dir = draft_dir(&root.0, ID).unwrap();
        let edited = || {
            let mut next = draft();
            next.source.push_str("图片链接");
            next.meta.assets.push(DraftAsset { id: ASSET.into(), name: "实验结果.png".into() });
            next
        };
        assert!(write(&root.0, edited(), false).is_err());
        assert_eq!(read(&root.0, ID).unwrap().source, draft().source);
        fs::write(asset_path(&dir, ASSET).unwrap(), b"image").unwrap();
        write(&root.0, edited(), false).unwrap();
        let restored = read(&root.0, ID).unwrap();
        assert_eq!(restored.source, edited().source);
        assert_eq!(restored.meta.eol, "\r\n");
        assert_eq!(restored.meta.assets[0].name, "实验结果.png");
        assert_eq!(list(&root.0).unwrap().drafts.len(), 1);
    }

    #[test]
    fn named_drafts_keep_their_base_revision_without_touching_the_original() {
        let root = Directory::new();
        let original = root.0.join("研究笔记.md");
        fs::write(&original, "原文").unwrap();
        let named = |revision| {
            let mut value = draft();
            value.meta.path = original.to_string_lossy().into_owned();
            value.meta.revision = Some(revision);
            value
        };
        let revision = "a".repeat(64);
        assert!(write(&root.0, named(revision.clone()), false).is_err());
        write(&root.0, named(revision.clone()), true).unwrap();
        fs::write(&original, "外部编辑").unwrap();
        write(&root.0, named(revision.clone()), false).unwrap();
        assert!(write(&root.0, named("b".repeat(64)), false).is_err());
        assert_eq!(read(&root.0, ID).unwrap().meta.revision, Some(revision));
        assert_eq!(fs::read_to_string(original).unwrap(), "外部编辑");
        assert!(draft_dir(&root.0, "../state").is_err());
        assert!(asset_path(&root.0, "../state").is_err());
    }
}
