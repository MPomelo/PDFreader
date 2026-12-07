#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::SystemTime,
};

mod core;
mod files;
mod explorer;
mod image_viewer;
mod sheet;
mod word;
mod secrets;
mod ai_http;
mod ai_protocol;
mod ai_registry;
mod openai_compat;
mod sse;
mod translation;
mod translation_protocol;
mod chat;
mod chat_history;
mod chatgpt;
mod chatgpt_oauth;
mod local;
mod localdoc;
mod launch;
mod poppler;
mod text;
mod text_drafts;
mod update;

const PDF_LAYOUT_CACHE_CAPACITY: usize = 4;

#[derive(Default)]
struct AllowedFiles(Mutex<HashSet<PathBuf>>);

impl AllowedFiles {
    pub(crate) fn authorize(&self, path: &Path) -> Result<PathBuf, String> {
        let canonical = path.canonicalize().map_err(|e| e.to_string())?;
        if !self.0.lock().map_err(|e| e.to_string())?.contains(&canonical) {
            return Err("文件未经打开操作授权".into());
        }
        Ok(canonical)
    }

    pub(crate) fn authorize_kind(
        &self,
        path: &str,
        expected: explorer::DocumentKind,
        wrong_kind_error: &str,
    ) -> Result<PathBuf, String> {
        let canonical = self.authorize(Path::new(path))?;
        if document_kind_for_path(&canonical) != Some(expected) {
            return Err(wrong_kind_error.into());
        }
        Ok(canonical)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PdfMeta {
    name: String,
    path: String,
    size: u64,
    fingerprint: String,
    doc_token: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct PdfCacheKey {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
}

struct PdfCacheEntry {
    key: PdfCacheKey,
    fingerprint: String,
    bytes: Arc<Vec<u8>>,
}

/// 为 `native_page_layout` 缓存最近打开的少数 PDF 原始字节与 SHA-256 指纹，
/// 避免每次翻页重复整文件读盘与重算哈希。
#[derive(Clone, Default)]
struct PdfLayoutCache(Arc<Mutex<VecDeque<PdfCacheEntry>>>);

impl PdfLayoutCache {
    fn get(&self, key: &PdfCacheKey) -> Option<(String, Arc<Vec<u8>>)> {
        let mut entries = self.0.lock().ok()?;
        let index = entries.iter().position(|entry| &entry.key == key)?;
        let entry = entries.remove(index)?;
        let result = (entry.fingerprint.clone(), Arc::clone(&entry.bytes));
        entries.push_back(entry);
        Some(result)
    }

    fn insert(&self, key: PdfCacheKey, fingerprint: String, bytes: Arc<Vec<u8>>) {
        let Ok(mut entries) = self.0.lock() else { return };
        // 同一路径文件变更后替换旧槽位，避免同文件占用多个 LRU 槽位
        entries.retain(|entry| entry.key.path != key.path);
        while entries.len() >= PDF_LAYOUT_CACHE_CAPACITY {
            entries.pop_front();
        }
        entries.push_back(PdfCacheEntry { key, fingerprint, bytes });
    }

    fn load_verified(&self, path: &Path, expected_fingerprint: &str) -> Option<Arc<Vec<u8>>> {
        let metadata = std::fs::metadata(path).ok()?;
        let key = PdfCacheKey {
            path: path.to_path_buf(),
            len: metadata.len(),
            modified: metadata.modified().ok(),
        };
        if let Some((cached_fingerprint, bytes)) = self.get(&key) {
            return (cached_fingerprint == expected_fingerprint).then_some(bytes);
        }
        let bytes = Arc::new(std::fs::read(path).ok()?);
        let computed = format!("{:x}", Sha256::digest(bytes.as_ref()));
        self.insert(key, computed.clone(), Arc::clone(&bytes));
        (computed == expected_fingerprint).then_some(bytes)
    }
}

fn authorized_pdf_path(path: &str, state: &AllowedFiles) -> Result<PathBuf, String> {
    state.authorize_kind(path, explorer::DocumentKind::Pdf, "请选择 PDF 文件")
}

fn read_validated_pdf_bytes(path: &Path) -> Result<Vec<u8>, String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    if !bytes.starts_with(b"%PDF-") {
        return Err("文件不是有效的 PDF".into());
    }
    Ok(bytes)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportPdfMeta {
    suggested_name: String,
}

#[tauri::command]
async fn export_pdf(request: tauri::ipc::Request<'_>, state: tauri::State<'_, AllowedFiles>) -> Result<Option<String>, String> {
    let (meta, bytes) = binary_request::<ExportPdfMeta>(&request)?;
    let bytes = bytes.to_vec();
    let originals: Vec<PathBuf> = state.0.lock().map_err(|e| e.to_string())?.iter().cloned().collect();
    tauri::async_runtime::spawn_blocking(move || files::choose_pdf_export(&bytes, &meta.suggested_name, &originals))
        .await.map_err(|e| e.to_string())?
}

mod ocr;
mod pdf_drafts;

fn binary_request<'a, T: serde::de::DeserializeOwned>(request: &'a tauri::ipc::Request<'_>) -> Result<(T, &'a [u8]), String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let header = request.headers().get("x-pdfreader-meta").ok_or("请求缺少元数据")?;
    if header.len() > 48 * 1024 { return Err("请求元数据过大".into()); }
    let data = STANDARD.decode(header.as_bytes()).map_err(|_| "请求元数据编码无效")?;
    let meta = serde_json::from_slice(&data).map_err(|_| "请求元数据无效")?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("请求缺少二进制数据".into()); };
    Ok((meta, bytes))
}

#[tauri::command]
fn finish_close(window: tauri::WebviewWindow) -> Result<(), String> {
    window.destroy().map_err(|e| e.to_string())
}

const PDF_EXTENSIONS: &[&str] = &["pdf"];
const MARKDOWN_EXTENSIONS: &[&str] = &["md", "markdown"];
const TXT_EXTENSIONS: &[&str] = &["txt"];
const IMAGE_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "webp", "gif", "bmp", "ico", "svg", "avif", "tif", "tiff", "heic", "heif",
];
const SHEET_EXTENSIONS: &[&str] = &["xlsx", "xlsm", "xls", "ods", "csv", "tsv"];
const WORD_EXTENSIONS: &[&str] = &["docx", "doc", "rtf", "odt"];

pub(crate) fn document_kind_for_path(path: &Path) -> Option<explorer::DocumentKind> {
    let extension = path.extension()?.to_str()?;
    if PDF_EXTENSIONS.iter().any(|kind| extension.eq_ignore_ascii_case(kind)) {
        return Some(explorer::DocumentKind::Pdf);
    }
    if MARKDOWN_EXTENSIONS.iter().any(|kind| extension.eq_ignore_ascii_case(kind)) {
        return Some(explorer::DocumentKind::Markdown);
    }
    if TXT_EXTENSIONS.iter().any(|kind| extension.eq_ignore_ascii_case(kind)) {
        return Some(explorer::DocumentKind::Txt);
    }
    if IMAGE_EXTENSIONS.iter().any(|kind| extension.eq_ignore_ascii_case(kind)) {
        return Some(explorer::DocumentKind::Image);
    }
    if SHEET_EXTENSIONS.iter().any(|kind| extension.eq_ignore_ascii_case(kind)) {
        return Some(explorer::DocumentKind::Sheet);
    }
    if WORD_EXTENSIONS.iter().any(|kind| extension.eq_ignore_ascii_case(kind)) {
        return Some(explorer::DocumentKind::Word);
    }
    None
}

fn document_extension(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?;
    PDF_EXTENSIONS
        .iter()
        .chain(MARKDOWN_EXTENSIONS.iter())
        .chain(TXT_EXTENSIONS.iter())
        .chain(IMAGE_EXTENSIONS.iter())
        .chain(SHEET_EXTENSIONS.iter())
        .chain(WORD_EXTENSIONS.iter())
        .copied()
        .find(|kind| extension.eq_ignore_ascii_case(kind))
}

fn allow(path: PathBuf, state: &AllowedFiles) -> Result<String, String> {
    let path = path.canonicalize().map_err(|e| e.to_string())?;
    if !path.is_file() || document_extension(&path).is_none() {
        return Err("请选择支持的文档、表格或图片文件".into());
    }
    state.0.lock().map_err(|e| e.to_string())?.insert(path.clone());
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
async fn choose_pdf(state: tauri::State<'_, AllowedFiles>) -> Result<Option<String>, String> {
    // Match the working save-dialog path: initialize the native dialog on its
    // own blocking thread, keeping WebView2's IPC/COM thread responsive.
    let candidate = tauri::async_runtime::spawn_blocking(|| rfd::FileDialog::new().add_filter("PDF", &["pdf"]).pick_file())
        .await.map_err(|error| error.to_string())?;
    candidate.map(|path| allow(path, &state)).transpose()
}

#[tauri::command]
async fn choose_documents(state: tauri::State<'_, AllowedFiles>) -> Result<Vec<String>, String> {
    let candidates = tauri::async_runtime::spawn_blocking(|| {
        let all_supported: Vec<&str> = PDF_EXTENSIONS
            .iter()
            .chain(WORD_EXTENSIONS.iter())
            .chain(SHEET_EXTENSIONS.iter())
            .chain(IMAGE_EXTENSIONS.iter())
            .chain(MARKDOWN_EXTENSIONS.iter())
            .chain(TXT_EXTENSIONS.iter())
            .copied()
            .collect();
        rfd::FileDialog::new()
            .add_filter("所有支持的文件", &all_supported)
            .add_filter("PDF", PDF_EXTENSIONS)
            .add_filter("Word 文档", WORD_EXTENSIONS)
            .add_filter("表格", SHEET_EXTENSIONS)
            .add_filter("图片", IMAGE_EXTENSIONS)
            .add_filter("Markdown", MARKDOWN_EXTENSIONS)
            .add_filter("TXT", TXT_EXTENSIONS)
            .pick_files()
    })
        .await.map_err(|error| error.to_string())?.unwrap_or_default();
    candidates.into_iter().map(|path| allow(path, &state)).collect()
}

fn stream_validate_and_hash_pdf(path: &Path) -> Result<(u64, String), String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut head = [0u8; 5];
    if file.read_exact(&mut head).is_err() || &head != b"%PDF-" {
        return Err("文件不是有效的 PDF".into());
    }
    let mut hasher = Sha256::new();
    hasher.update(head);
    let mut total = head.len() as u64;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    Ok((total, format!("{:x}", hasher.finalize())))
}

#[tauri::command]
async fn resolve_pdf_meta(
    path: String,
    state: tauri::State<'_, AllowedFiles>,
    docs: tauri::State<'_, localdoc::LocalDocRegistry>,
) -> Result<PdfMeta, String> {
    let canonical = authorized_pdf_path(&path, &state)?;
    let doc_token = docs.register(explorer::DocumentKind::Pdf, canonical.clone());
    let name = canonical.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let path_str = canonical.to_string_lossy().into_owned();
    let (size, fingerprint) = tauri::async_runtime::spawn_blocking(move || stream_validate_and_hash_pdf(&canonical))
        .await
        .map_err(|e| e.to_string())??;
    Ok(PdfMeta {
        name,
        path: path_str,
        size,
        fingerprint,
        doc_token,
    })
}

#[tauri::command]
async fn read_pdf_bytes(path: String, state: tauri::State<'_, AllowedFiles>) -> Result<tauri::ipc::Response, String> {
    let path = authorized_pdf_path(&path, &state)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || read_validated_pdf_bytes(&path))
        .await
        .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn native_page_layout(
    path: String,
    fingerprint: String,
    page: u32,
    state: tauri::State<'_, AllowedFiles>,
    cache: tauri::State<'_, PdfLayoutCache>,
) -> Result<Option<poppler::PageLayout>, String> {
    if !poppler::enabled() || page == 0 {
        return Ok(None);
    }
    let path = authorized_pdf_path(&path, &state)?;
    let cache = cache.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = cache.load_verified(&path, &fingerprint)?;
        poppler::page_layout(&bytes, page)
    }).await.map_err(|e| e.to_string())
}

fn main() {
    use tauri::{Emitter, Manager};
    tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("localdoc", localdoc::handle_protocol)
        .manage(AllowedFiles::default())
        .manage(localdoc::LocalDocRegistry::default())
        .manage(explorer::WorkspaceExplorer::default())
        .manage(PdfLayoutCache::default())
        .manage(launch::IncomingPdfs::default())
        .manage(text::TextFiles::default())
        .manage(sheet::SheetFiles::default())
        .manage(word::WordCache::default())
        .manage(text_drafts::DraftState::default())
        .manage(ocr::OcrState::default())
        .manage(translation::ApiState::default())
        .manage(ai_registry::AiRegistryState::default())
        .manage(local::LocalState::default())
        .manage(chat_history::TemporarySources::default())
        .manage(chatgpt::ChatGptState::default())
        .manage(update::UpdateState::default())
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            launch::enqueue(args, Path::new(&cwd), &app.state::<launch::IncomingPdfs>(), &app.state::<AllowedFiles>());
            let _ = app.emit("pdfs-queued", ());
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show(); let _ = window.unminimize(); let _ = window.set_focus();
            }
        }))
        .setup(|app| {
            let cwd = std::env::current_dir()?;
            launch::enqueue(std::env::args(), &cwd, &app.state::<launch::IncomingPdfs>(), &app.state::<AllowedFiles>());
            update::clean_cache(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            choose_pdf, choose_documents, launch::startup_pdfs, resolve_pdf_meta, read_pdf_bytes, export_pdf, finish_close,
            image_viewer::read_image_meta, image_viewer::read_image_bytes,
            sheet::read_sheet, sheet::choose_sheet_destination, sheet::save_sheet,
            word::read_word_document, word::read_word_docx_bytes, word::open_external_url,
            explorer::commands::choose_workspace_folder, explorer::commands::open_document_parent_folder, explorer::commands::list_workspace_folder,
            explorer::commands::open_workspace_file, explorer::commands::read_workspace_text_preview, explorer::commands::create_workspace_entry,
            explorer::commands::close_workspace_folder, explorer::commands::open_workspace_parent_folder,
            native_page_layout, text::read_text, text::choose_text_destination, text::save_text,
            text_drafts::text_draft_list, text_drafts::text_draft_read, text_drafts::text_draft_write,
            text_drafts::text_draft_store_asset, text_drafts::text_draft_read_asset,
            text_drafts::text_draft_reopen, text_drafts::text_draft_remove,
            pdf_drafts::pdf_draft_list, pdf_drafts::pdf_draft_write, pdf_drafts::pdf_draft_remove, pdf_drafts::pdf_draft_export,
            ocr::ocr_languages, ocr::ocr_recognize, ocr::ocr_cancel,
            text::store_text_image, text::read_text_image, text::read_dropped_image,
            local::local_read, local::local_write, local::local_recover, local::reopen_pdf, local::reopen_workspace_document, local::reopen_chat_source, local::export_notes, local::export_chat,
            translation::api_load, translation::api_save, translation::api_secret_status,
            translation::api_request, translation::api_stream_request, translation::api_cancel,
            translation::open_translation_link,
            chat::chat_request,
            chat_history::chat_history_preferences, chat_history::chat_history_save_preferences, chat_history::chat_history_read,
            chat_history::chat_history_list, chat_history::chat_history_save, chat_history::chat_history_delete, chat_history::chat_history_release_sources,
            ai_registry::ai_config_load, ai_registry::ai_provider_save, ai_registry::ai_provider_delete,
            ai_registry::ai_provider_secret_status, ai_registry::ai_provider_secret_delete,
            ai_registry::ai_provider_models, ai_registry::ai_provider_test, ai_registry::ai_set_defaults,
            chatgpt::chatgpt_status, chatgpt::chatgpt_sign_in, chatgpt::chatgpt_cancel_sign_in, chatgpt::chatgpt_select_account,
            chatgpt::chatgpt_sign_out, chatgpt::chatgpt_models, chatgpt::chatgpt_open_usage,
            update::update_status, update::update_check, update::update_download, update::update_cancel_download, update::update_install
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // Always let the shell flush active text/ink before deciding.
                api.prevent_close();
                let _ = window.emit("close-requested", ());
            }
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, position, .. }) = event {
                let mut opened = Vec::new();
                let mut images = Vec::new();
                for path in paths {
                    if document_kind_for_path(&path) == Some(explorer::DocumentKind::Image) {
                        // 同时授权 AllowedFiles（供独立图片标签打开）及可选的 Markdown 拖入附件通道
                        match allow(path.clone(), &window.state::<AllowedFiles>()) {
                            Ok(allowed_path) => {
                                if text::image_mime(path).is_some() {
                                    let _ = text::allow_drop(path.clone(), &window.state::<text::TextFiles>());
                                }
                                images.push(allowed_path);
                            }
                            Err(message) => { let _ = window.emit("pdf-open-error", message); }
                        }
                    } else {
                        match allow(path.clone(), &window.state::<AllowedFiles>()) {
                            Ok(path) => opened.push(path),
                            Err(message) => { let _ = window.emit("pdf-open-error", message); }
                        }
                    }
                }
                if !images.is_empty() {
                    let scale = window.scale_factor().unwrap_or(1.0);
                    let _ = window.emit("images-dropped", serde_json::json!({
                        "paths": images, "x": position.x / scale, "y": position.y / scale
                    }));
                }
                if !opened.is_empty() { let _ = window.emit("pdfs-dropped", opened); }
            }
        })
        .run(tauri::generate_context!()).expect("PDFreader could not start");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(label: &str) -> Self {
            let stamp = SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let path = std::env::temp_dir().join(format!("pdfreader-{label}-{}-{stamp}", std::process::id()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn pdf_layout_cache_keeps_recent_four_and_invalidates_when_file_changes() {
        let dir = TempDir::new("layout-cache");
        let cache = PdfLayoutCache::default();
        let mut files = Vec::new();
        for index in 0..5 {
            let path = dir.0.join(format!("doc-{index}.pdf"));
            let data = format!("%PDF-1.7\ncontent-{index}").into_bytes();
            fs::write(&path, &data).unwrap();
            let canonical = path.canonicalize().unwrap();
            let fp = format!("{:x}", Sha256::digest(&data));
            files.push((canonical, data, fp));
        }

        // 先加载 0..4 填满 4 个槽位
        for (path, data, fp) in &files[..4] {
            let loaded = cache.load_verified(path, fp).unwrap();
            assert_eq!(loaded.as_slice(), data.as_slice());
        }
        // 再次访问 doc-0，将其提升到 LRU 队尾
        let first_ptr = Arc::as_ptr(&cache.load_verified(&files[0].0, &files[0].2).unwrap());
        let again_ptr = Arc::as_ptr(&cache.load_verified(&files[0].0, &files[0].2).unwrap());
        assert_eq!(first_ptr, again_ptr);

        // 加载第 5 份文档应淘汰最久未使用的 doc-1，保留 doc-0
        assert!(cache.load_verified(&files[4].0, &files[4].2).is_some());
        let cached_paths: Vec<PathBuf> = cache.0.lock().unwrap().iter().map(|e| e.key.path.clone()).collect();
        assert_eq!(cached_paths.len(), PDF_LAYOUT_CACHE_CAPACITY);
        assert!(cached_paths.contains(&files[0].0));
        assert!(!cached_paths.contains(&files[1].0));

        // 错误指纹必须被拒绝
        assert!(cache.load_verified(&files[0].0, "deadbeef").is_none());

        // 文件内容变更后（长度改变）缓存自动失效并重新校验新指纹
        let updated = b"%PDF-1.7\nupdated-longer-content".to_vec();
        fs::write(&files[0].0, &updated).unwrap();
        let updated_fp = format!("{:x}", Sha256::digest(&updated));
        assert!(cache.load_verified(&files[0].0, &files[0].2).is_none());
        let reloaded = cache.load_verified(&files[0].0, &updated_fp).unwrap();
        assert_eq!(reloaded.as_slice(), updated.as_slice());
    }

    #[test]
    fn pdf_authorization_and_header_validation_reject_untrusted_or_corrupt_files() {
        let dir = TempDir::new("pdf-auth");
        let pdf = dir.0.join("valid.pdf");
        let bad = dir.0.join("corrupt.pdf");
        let txt = dir.0.join("note.txt");
        fs::write(&pdf, b"%PDF-1.7\nhello").unwrap();
        fs::write(&bad, b"NOT-A-PDF").unwrap();
        fs::write(&txt, b"plain text").unwrap();

        let allowed = AllowedFiles::default();
        assert!(authorized_pdf_path(&pdf.to_string_lossy(), &allowed).is_err());

        let pdf_str = allow(pdf.clone(), &allowed).unwrap();
        let bad_str = allow(bad.clone(), &allowed).unwrap();
        let txt_str = allow(txt.clone(), &allowed).unwrap();

        let authorized_pdf = authorized_pdf_path(&pdf_str, &allowed).unwrap();
        assert_eq!(read_validated_pdf_bytes(&authorized_pdf).unwrap(), b"%PDF-1.7\nhello");

        let authorized_bad = authorized_pdf_path(&bad_str, &allowed).unwrap();
        assert!(read_validated_pdf_bytes(&authorized_bad).is_err());
        assert!(authorized_pdf_path(&txt_str, &allowed).is_err());
    }
}
