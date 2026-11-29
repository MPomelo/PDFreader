use crate::{files, text_drafts::valid_id, AllowedFiles};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File}, io::{self, BufRead, BufReader, Read},
    path::{Path, PathBuf},
};
use tauri::{ipc::Request, AppHandle, Manager, State};

const MAX_PDF: usize = 128 * 1024 * 1024;
const MAX_META: usize = 36 * 1024;

#[derive(Serialize, Deserialize)]
struct Draft {
    id: String,
    name: String,
    path: String,
    updated: u64,
}

#[derive(Default, Serialize)]
pub struct Drafts {
    drafts: Vec<Draft>,
    unreadable: usize,
}

fn root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("local-v1").join("pdf-drafts-v1"))
}

fn draft_path(root: &Path, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) { return Err("批注快照标识无效".into()); }
    Ok(root.join(format!("{id}.draft")))
}

fn header(reader: &mut BufReader<File>, id: &str) -> Result<Draft, String> {
    let mut data = Vec::new();
    reader.take(MAX_META as u64).read_until(b'\n', &mut data).map_err(|e| e.to_string())?;
    if data.pop() != Some(b'\n') { return Err("批注快照头部不完整".into()); }
    let draft: Draft = serde_json::from_slice(&data).map_err(|_| "批注快照无法读取")?;
    if draft.id != id { return Err("批注快照标识不匹配".into()); }
    Ok(draft)
}

fn write(root: &Path, draft: &Draft, pdf: &[u8]) -> Result<(), String> {
    let target = draft_path(root, &draft.id)?;
    if draft.name.is_empty() || draft.name.len() > 1024 || draft.name.contains(['/', '\\', '\0'])
        || !pdf.starts_with(b"%PDF-") || pdf.len() > MAX_PDF {
        return Err("批注快照无效或超过 128 MiB".into());
    }
    let mut data = serde_json::to_vec(draft).map_err(|e| e.to_string())?;
    if data.len() >= MAX_META { return Err("批注快照元数据过大".into()); }
    data.push(b'\n');
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    files::atomic_write_parts(&target, &[&data, pdf], || Ok(()))
}

fn list(root: &Path) -> Result<Drafts, String> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Drafts::default()),
        Err(error) => return Err(error.to_string()),
    };
    let mut result = Drafts::default();
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().map_err(|e| e.to_string())?.is_file() { continue; }
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|name| name.strip_suffix(".draft")).filter(|id| valid_id(id)) else { continue; };
        match File::open(entry.path()).map(BufReader::new).map_err(|e| e.to_string()).and_then(|mut reader| header(&mut reader, id)) {
            Ok(draft) => result.drafts.push(draft),
            Err(_) => result.unreadable += 1,
        }
    }
    result.drafts.sort_by(|a, b| b.updated.cmp(&a.updated).then_with(|| a.id.cmp(&b.id)));
    Ok(result)
}

#[tauri::command]
pub async fn pdf_draft_list(app: AppHandle) -> Result<Drafts, String> {
    let root = root(&app)?;
    tauri::async_runtime::spawn_blocking(move || list(&root)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pdf_draft_write(app: AppHandle, request: Request<'_>, state: State<'_, AllowedFiles>) -> Result<(), String> {
    let (draft, bytes) = crate::binary_request::<Draft>(&request)?;
    if bytes.len() > MAX_PDF { return Err("批注快照超过 128 MiB".into()); }
    if !draft.path.is_empty() && (!state.0.lock().map_err(|e| e.to_string())?.contains(Path::new(&draft.path))
        || crate::document_extension(Path::new(&draft.path)) != Some("pdf")) {
        return Err("批注原文件未经打开操作授权".into());
    }
    let bytes = bytes.to_vec();
    let root = root(&app)?;
    tauri::async_runtime::spawn_blocking(move || write(&root, &draft, &bytes)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pdf_draft_remove(app: AppHandle, id: String) -> Result<(), String> {
    let path = draft_path(&root(&app)?, &id)?;
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub async fn pdf_draft_export(app: AppHandle, id: String, state: State<'_, AllowedFiles>) -> Result<Option<String>, String> {
    let path = draft_path(&root(&app)?, &id)?;
    let mut originals: Vec<PathBuf> = state.0.lock().map_err(|e| e.to_string())?.iter().cloned().collect();
    let output = tauri::async_runtime::spawn_blocking(move || -> Result<Option<PathBuf>, String> {
        let mut reader = BufReader::new(File::open(path).map_err(|e| e.to_string())?);
        let draft = header(&mut reader, &id)?;
        if !draft.path.is_empty() {
            let original = PathBuf::from(draft.path);
            originals.push(original.canonicalize().unwrap_or(original));
        }
        let mut bytes = Vec::new();
        reader.take(MAX_PDF as u64 + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        if bytes.len() > MAX_PDF || !bytes.starts_with(b"%PDF-") { return Err("批注快照不完整或超过大小限制".into()); }
        let name = Path::new(&draft.name).file_stem().unwrap_or_default().to_string_lossy();
        Ok(files::choose_pdf_export(&bytes, &format!("{name}-恢复批注.pdf"), &originals)?.map(PathBuf::from))
    }).await.map_err(|e| e.to_string())??;
    output.map(|path| crate::allow(path, &state)).transpose()
}
