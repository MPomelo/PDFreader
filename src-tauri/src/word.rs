use base64::{engine::general_purpose::STANDARD, Engine};
use encoding_rs::{Encoding, BIG5, GB18030, UTF_8, WINDOWS_1252};
use quick_xml::{events::Event, Reader as XmlReader};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    ffi::c_void,
    fs::{self, File},
    io::{Cursor, Read, Write},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::ipc::Response;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

use crate::{document_extension, document_kind_for_path, explorer::DocumentKind, AllowedFiles};

const MAX_WORD_FILE_BYTES: usize = 64 * 1024 * 1024;
const MAX_EMBEDDED_IMAGE_BYTES: usize = 4 * 1024 * 1024;
const WORD_CACHE_CAPACITY: usize = 6;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CONVERT_TIMEOUT: Duration = Duration::from_secs(20);

static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);

struct CachedWordDocx {
    token: String,
    path: PathBuf,
    bytes: Arc<Vec<u8>>,
}

#[derive(Default)]
pub struct WordCache(Mutex<VecDeque<CachedWordDocx>>);

impl WordCache {
    fn insert(&self, path: PathBuf, bytes: Vec<u8>) -> String {
        let token = format!(
            "word-{}-{}",
            std::process::id(),
            NEXT_TOKEN.fetch_add(1, Ordering::Relaxed)
        );
        if let Ok(mut guard) = self.0.lock() {
            guard.retain(|item| item.path != path);
            while guard.len() >= WORD_CACHE_CAPACITY {
                guard.pop_front();
            }
            guard.push_back(CachedWordDocx {
                token: token.clone(),
                path,
                bytes: Arc::new(bytes),
            });
        }
        token
    }

    fn get(&self, token: &str, path: &Path) -> Option<Arc<Vec<u8>>> {
        let guard = self.0.lock().ok()?;
        guard
            .iter()
            .find(|item| item.token == token && item.path == path)
            .map(|item| Arc::clone(&item.bytes))
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WordDocumentMeta {
    pub name: String,
    pub path: String,
    pub format: String,
    pub file_size: u64,
    pub mode: String,
    pub notice: Option<String>,
    pub token: Option<String>,
    pub html: Option<String>,
    pub plain_text: Option<String>,
    pub converted_media_count: usize,
}

fn authorized_word_path(path: &str, files: &AllowedFiles) -> Result<PathBuf, String> {
    let canonical = PathBuf::from(path)
        .canonicalize()
        .map_err(|e| format!("无法访问 Word 文档：{e}"))?;
    if !files
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .contains(&canonical)
    {
        return Err("文档未经打开操作授权".into());
    }
    if document_kind_for_path(&canonical) != Some(DocumentKind::Word) {
        return Err("请选择支持的 Word 文档（.docx / .doc / .rtf / .odt）".into());
    }
    Ok(canonical)
}

fn read_bytes_limited(path: &Path, limit: usize) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|e| format!("无法打开 Word 文档：{e}"))?;
    let mut bytes = Vec::new();
    file.take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取 Word 文档失败：{e}"))?;
    if bytes.len() > limit {
        return Err("Word 文档超过 64 MiB 限制，暂不支持直接打开。".into());
    }
    Ok(bytes)
}

fn escape_html(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn validate_external_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.chars().any(|c| c.is_control()) {
        return Err("链接地址无效或包含非法字符。".into());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "链接地址格式无效。".to_string())?;
    match parsed.scheme() {
        "http" | "https" | "mailto" => Ok(parsed.into()),
        scheme => Err(format!("出于安全策略，已阻止打开 {scheme}: 协议链接。")),
    }
}

fn is_safe_href(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.starts_with('#') {
        return trimmed.len() <= 256 && !trimmed.chars().any(|c| c.is_control());
    }
    validate_external_url(trimmed).is_ok()
}

// ---------- Windows GDI+ WMF / EMF -> PNG 矢量图光栅化 ----------

#[cfg(target_os = "windows")]
mod gdiplus_convert {
    use super::c_void;
    use std::ptr::{null, null_mut};

    #[repr(C)]
    struct GdiplusStartupInput {
        gdiplus_version: u32,
        debug_event_callback: *const c_void,
        suppress_background_thread: i32,
        suppress_external_codecs: i32,
    }

    #[repr(C)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    // Windows GDI+ 官方内置 PNG 编码器 CLSID: {557CF406-1A04-11D3-9A73-0000F81EF32E}
    const PNG_CLSID: Guid = Guid {
        data1: 0x557CF406,
        data2: 0x1A04,
        data3: 0x11D3,
        data4: [0x9A, 0x73, 0x00, 0x00, 0xF8, 0x1E, 0xF3, 0x2E],
    };

    const GMEM_MOVEABLE: u32 = 0x0002;
    const PIXEL_FORMAT_32BPP_ARGB: i32 = 0x0026_200A;
    const SMOOTHING_MODE_HIGH_QUALITY: i32 = 2;
    const INTERPOLATION_MODE_HIGH_QUALITY_BICUBIC: i32 = 7;

    #[repr(C)]
    struct IUnknownVtbl {
        query_interface: *const c_void,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
    }

    unsafe fn com_release(ptr: *mut c_void) {
        if !ptr.is_null() {
            let vtbl = *(ptr as *const *const IUnknownVtbl);
            ((*vtbl).release)(ptr);
        }
    }

    /// 使用系统内置 `gdiplus.dll` 将 WMF / EMF 矢量图高质量渲染并编码为 PNG 字节。
    pub fn convert_metafile_to_png(input: &[u8]) -> Result<Vec<u8>, String> {
        if input.is_empty() {
            return Err("矢量图数据为空".into());
        }
        unsafe {
            let kernel32 = libloading::Library::new("kernel32.dll")
                .map_err(|e| format!("加载 kernel32 失败：{e}"))?;
            let ole32 = libloading::Library::new("ole32.dll")
                .map_err(|e| format!("加载 ole32 失败：{e}"))?;
            let gdiplus = libloading::Library::new("gdiplus.dll")
                .map_err(|e| format!("加载 gdiplus 失败：{e}"))?;

            let global_alloc: libloading::Symbol<unsafe extern "system" fn(u32, usize) -> *mut c_void> =
                kernel32.get(b"GlobalAlloc\0").map_err(|e| e.to_string())?;
            let global_lock: libloading::Symbol<unsafe extern "system" fn(*mut c_void) -> *mut u8> =
                kernel32.get(b"GlobalLock\0").map_err(|e| e.to_string())?;
            let global_unlock: libloading::Symbol<unsafe extern "system" fn(*mut c_void) -> i32> =
                kernel32.get(b"GlobalUnlock\0").map_err(|e| e.to_string())?;
            let global_size: libloading::Symbol<unsafe extern "system" fn(*mut c_void) -> usize> =
                kernel32.get(b"GlobalSize\0").map_err(|e| e.to_string())?;
            let global_free: libloading::Symbol<unsafe extern "system" fn(*mut c_void) -> *mut c_void> =
                kernel32.get(b"GlobalFree\0").map_err(|e| e.to_string())?;

            let create_stream: libloading::Symbol<
                unsafe extern "system" fn(*mut c_void, i32, *mut *mut c_void) -> i32,
            > = ole32.get(b"CreateStreamOnHGlobal\0").map_err(|e| e.to_string())?;
            let get_hglobal: libloading::Symbol<
                unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
            > = ole32.get(b"GetHGlobalFromStream\0").map_err(|e| e.to_string())?;

            let startup: libloading::Symbol<
                unsafe extern "system" fn(*mut usize, *const GdiplusStartupInput, *mut c_void) -> i32,
            > = gdiplus.get(b"GdiplusStartup\0").map_err(|e| e.to_string())?;
            let shutdown: libloading::Symbol<unsafe extern "system" fn(usize)> =
                gdiplus.get(b"GdiplusShutdown\0").map_err(|e| e.to_string())?;
            let load_from_stream: libloading::Symbol<
                unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
            > = gdiplus.get(b"GdipLoadImageFromStream\0").map_err(|e| e.to_string())?;
            let get_width: libloading::Symbol<
                unsafe extern "system" fn(*mut c_void, *mut u32) -> i32,
            > = gdiplus.get(b"GdipGetImageWidth\0").map_err(|e| e.to_string())?;
            let get_height: libloading::Symbol<
                unsafe extern "system" fn(*mut c_void, *mut u32) -> i32,
            > = gdiplus.get(b"GdipGetImageHeight\0").map_err(|e| e.to_string())?;
            let create_bitmap: libloading::Symbol<
                unsafe extern "system" fn(i32, i32, i32, i32, *const u8, *mut *mut c_void) -> i32,
            > = gdiplus.get(b"GdipCreateBitmapFromScan0\0").map_err(|e| e.to_string())?;
            let get_graphics: libloading::Symbol<
                unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
            > = gdiplus.get(b"GdipGetImageGraphicsContext\0").map_err(|e| e.to_string())?;
            let set_smoothing: libloading::Symbol<unsafe extern "system" fn(*mut c_void, i32) -> i32> =
                gdiplus.get(b"GdipSetSmoothingMode\0").map_err(|e| e.to_string())?;
            let set_interp: libloading::Symbol<unsafe extern "system" fn(*mut c_void, i32) -> i32> =
                gdiplus.get(b"GdipSetInterpolationMode\0").map_err(|e| e.to_string())?;
            let graphics_clear: libloading::Symbol<unsafe extern "system" fn(*mut c_void, u32) -> i32> =
                gdiplus.get(b"GdipGraphicsClear\0").map_err(|e| e.to_string())?;
            let draw_image_rect: libloading::Symbol<
                unsafe extern "system" fn(*mut c_void, *mut c_void, i32, i32, i32, i32) -> i32,
            > = gdiplus.get(b"GdipDrawImageRectI\0").map_err(|e| e.to_string())?;
            let save_to_stream: libloading::Symbol<
                unsafe extern "system" fn(*mut c_void, *mut c_void, *const Guid, *const c_void) -> i32,
            > = gdiplus.get(b"GdipSaveImageToStream\0").map_err(|e| e.to_string())?;
            let dispose_image: libloading::Symbol<unsafe extern "system" fn(*mut c_void) -> i32> =
                gdiplus.get(b"GdipDisposeImage\0").map_err(|e| e.to_string())?;
            let delete_graphics: libloading::Symbol<unsafe extern "system" fn(*mut c_void) -> i32> =
                gdiplus.get(b"GdipDeleteGraphics\0").map_err(|e| e.to_string())?;

            let mut token: usize = 0;
            let startup_input = GdiplusStartupInput {
                gdiplus_version: 1,
                debug_event_callback: null(),
                suppress_background_thread: 0,
                suppress_external_codecs: 0,
            };
            if startup(&mut token, &startup_input, null_mut()) != 0 {
                return Err("初始化 GDI+ 失败".into());
            }

            let result = (|| -> Result<Vec<u8>, String> {
                let hmem = global_alloc(GMEM_MOVEABLE, input.len());
                if hmem.is_null() {
                    return Err("分配内存失败".into());
                }
                let ptr = global_lock(hmem);
                if ptr.is_null() {
                    global_free(hmem);
                    return Err("锁定内存失败".into());
                }
                std::ptr::copy_nonoverlapping(input.as_ptr(), ptr, input.len());
                global_unlock(hmem);

                let mut in_stream: *mut c_void = null_mut();
                if create_stream(hmem, 1, &mut in_stream) < 0 || in_stream.is_null() {
                    global_free(hmem);
                    return Err("创建输入流失败".into());
                }

                let mut src_img: *mut c_void = null_mut();
                let load_status = load_from_stream(in_stream, &mut src_img);
                com_release(in_stream);
                if load_status != 0 || src_img.is_null() {
                    return Err(format!("GDI+ 无法解码矢量图 (status={load_status})"));
                }

                let mut w: u32 = 0;
                let mut h: u32 = 0;
                let _ = get_width(src_img, &mut w);
                let _ = get_height(src_img, &mut h);
                if w == 0 || h == 0 {
                    dispose_image(src_img);
                    return Err("矢量图尺寸无效".into());
                }

                // 对小尺寸 MathType 公式预览图做 2x 超采样，同时限制最大边在 2048px 以内
                let max_side = w.max(h);
                let scale = if max_side < 512 {
                    2.0_f64
                } else if max_side > 2048 {
                    2048.0 / (max_side as f64)
                } else {
                    1.0
                };
                let target_w = ((w as f64 * scale).round() as i32).clamp(1, 2048);
                let target_h = ((h as f64 * scale).round() as i32).clamp(1, 2048);

                let mut bitmap: *mut c_void = null_mut();
                let bmp_status = create_bitmap(
                    target_w,
                    target_h,
                    0,
                    PIXEL_FORMAT_32BPP_ARGB,
                    null(),
                    &mut bitmap,
                );
                if bmp_status != 0 || bitmap.is_null() {
                    dispose_image(src_img);
                    return Err("创建位图失败".into());
                }

                let mut graphics: *mut c_void = null_mut();
                let g_status = get_graphics(bitmap, &mut graphics);
                if g_status != 0 || graphics.is_null() {
                    dispose_image(bitmap);
                    dispose_image(src_img);
                    return Err("创建绘制上下文失败".into());
                }

                let _ = graphics_clear(graphics, 0x0000_0000);
                let _ = set_smoothing(graphics, SMOOTHING_MODE_HIGH_QUALITY);
                let _ = set_interp(graphics, INTERPOLATION_MODE_HIGH_QUALITY_BICUBIC);
                let draw_status = draw_image_rect(graphics, src_img, 0, 0, target_w, target_h);
                delete_graphics(graphics);
                dispose_image(src_img);
                if draw_status != 0 {
                    dispose_image(bitmap);
                    return Err("渲染矢量图失败".into());
                }

                let mut out_stream: *mut c_void = null_mut();
                if create_stream(null_mut(), 1, &mut out_stream) < 0 || out_stream.is_null() {
                    dispose_image(bitmap);
                    return Err("创建输出流失败".into());
                }

                let save_status = save_to_stream(bitmap, out_stream, &PNG_CLSID, null());
                dispose_image(bitmap);
                if save_status != 0 {
                    com_release(out_stream);
                    return Err("编码 PNG 失败".into());
                }

                let mut out_hglobal: *mut c_void = null_mut();
                if get_hglobal(out_stream, &mut out_hglobal) < 0 || out_hglobal.is_null() {
                    com_release(out_stream);
                    return Err("读取输出 PNG 缓冲区失败".into());
                }
                let size = global_size(out_hglobal);
                let out_ptr = global_lock(out_hglobal);
                if out_ptr.is_null() || size == 0 {
                    com_release(out_stream);
                    return Err("输出 PNG 数据为空".into());
                }
                let png_bytes = std::slice::from_raw_parts(out_ptr, size).to_vec();
                global_unlock(out_hglobal);
                com_release(out_stream);

                if !png_bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
                    return Err("编码输出不是有效 PNG".into());
                }
                Ok(png_bytes)
            })();

            shutdown(token);
            result
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod gdiplus_convert {
    pub fn convert_metafile_to_png(_input: &[u8]) -> Result<Vec<u8>, String> {
        Err("当前平台不支持 GDI+ 矢量图转码".into())
    }
}

// ---------- .docx 校验与 WMF/EMF -> PNG 预处理 ----------

pub fn preprocess_docx_bytes(bytes: Vec<u8>) -> Result<(Vec<u8>, usize), String> {
    let mut archive = ZipArchive::new(Cursor::new(&bytes))
        .map_err(|_| "DOCX 文件已损坏或不是有效的压缩包。".to_string())?;

    let mut has_document_xml = false;
    let mut existing_names = HashSet::new();
    let mut metafiles = Vec::new();

    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|e| format!("读取 DOCX 条目失败：{e}"))?;
        let name = entry.name().to_string();
        if name.eq_ignore_ascii_case("word/document.xml") {
            has_document_xml = true;
        }
        let lower = name.to_ascii_lowercase();
        if lower.starts_with("word/media/") && (lower.ends_with(".wmf") || lower.ends_with(".emf"))
        {
            metafiles.push(name.clone());
        }
        existing_names.insert(lower);
    }

    if !has_document_xml {
        return Err("DOCX 文件缺少核心文档结构 (word/document.xml)。".into());
    }

    if metafiles.is_empty() {
        return Ok((bytes, 0));
    }

    // 转码所有可转换的 WMF / EMF 媒体
    let mut converted_map: HashMap<String, (String, Vec<u8>)> = HashMap::new();
    let mut rel_replacements: Vec<(String, String)> = Vec::new();

    for old_full in metafiles {
        let mut entry = match archive.by_name(&old_full) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let mut raw = Vec::new();
        if entry
            .by_ref()
            .take((MAX_EMBEDDED_IMAGE_BYTES + 1) as u64)
            .read_to_end(&mut raw)
            .is_err()
            || raw.len() > MAX_EMBEDDED_IMAGE_BYTES
        {
            continue;
        }
        drop(entry);

        if let Ok(png) = gdiplus_convert::convert_metafile_to_png(&raw) {
            let stem = &old_full[..old_full.len() - 4];
            let mut candidate = format!("{stem}.png");
            let mut suffix = 1usize;
            while existing_names.contains(&candidate.to_ascii_lowercase()) {
                candidate = format!("{stem}_conv{suffix}.png");
                suffix += 1;
            }
            existing_names.insert(candidate.to_ascii_lowercase());

            let old_rel = old_full
                .strip_prefix("word/")
                .unwrap_or(&old_full)
                .to_string();
            let new_rel = candidate
                .strip_prefix("word/")
                .unwrap_or(&candidate)
                .to_string();
            rel_replacements.push((old_rel, new_rel));
            rel_replacements.push((old_full.clone(), candidate.clone()));
            converted_map.insert(old_full, (candidate, png));
        }
    }

    if converted_map.is_empty() {
        return Ok((bytes, 0));
    }

    let converted_count = converted_map.len();
    let mut out_cursor = Cursor::new(Vec::with_capacity(bytes.len()));
    {
        let mut writer = ZipWriter::new(&mut out_cursor);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        for i in 0..archive.len() {
            let mut entry = archive
                .by_index(i)
                .map_err(|e| format!("重写 DOCX 条目失败：{e}"))?;
            let name = entry.name().to_string();
            if entry.is_dir() {
                writer
                    .add_directory(name, options)
                    .map_err(|e| e.to_string())?;
                continue;
            }

            if let Some((new_name, png_bytes)) = converted_map.get(&name) {
                writer
                    .start_file(new_name, options)
                    .map_err(|e| e.to_string())?;
                writer.write_all(png_bytes).map_err(|e| e.to_string())?;
                continue;
            }

            let mut buf = Vec::new();
            entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;

            if name.eq_ignore_ascii_case("[Content_Types].xml") {
                let mut xml = String::from_utf8_lossy(&buf).into_owned();
                if !xml.to_ascii_lowercase().contains("extension=\"png\"") {
                    if let Some(pos) = xml.rfind("</Types>") {
                        xml.insert_str(
                            pos,
                            "<Default Extension=\"png\" ContentType=\"image/png\"/>",
                        );
                    }
                }
                writer.start_file(name, options).map_err(|e| e.to_string())?;
                writer
                    .write_all(xml.as_bytes())
                    .map_err(|e| e.to_string())?;
            } else if name.to_ascii_lowercase().ends_with(".rels") {
                let mut xml = String::from_utf8_lossy(&buf).into_owned();
                for (old_ref, new_ref) in &rel_replacements {
                    if xml.contains(old_ref) {
                        xml = xml.replace(old_ref, new_ref);
                    }
                }
                writer.start_file(name, options).map_err(|e| e.to_string())?;
                writer
                    .write_all(xml.as_bytes())
                    .map_err(|e| e.to_string())?;
            } else {
                writer.start_file(name, options).map_err(|e| e.to_string())?;
                writer.write_all(&buf).map_err(|e| e.to_string())?;
            }
        }
        writer.finish().map_err(|e| e.to_string())?;
    }

    Ok((out_cursor.into_inner(), converted_count))
}

// ---------- .odt 轻量原生只读解析 ----------

fn picture_mime(name: &str) -> Option<&'static str> {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".png") {
        Some("image/png")
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        Some("image/jpeg")
    } else if lower.ends_with(".gif") {
        Some("image/gif")
    } else if lower.ends_with(".webp") {
        Some("image/webp")
    } else if lower.ends_with(".bmp") {
        Some("image/bmp")
    } else if lower.ends_with(".svg") {
        Some("image/svg+xml")
    } else {
        None
    }
}

pub fn parse_odt_to_safe_html(bytes: &[u8]) -> Result<(String, String), String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| "ODT 文件已损坏或不是有效的压缩包。".to_string())?;

    let mut content_xml = String::new();
    {
        let mut entry = archive
            .by_name("content.xml")
            .map_err(|_| "ODT 文件缺少 content.xml。".to_string())?;
        entry
            .read_to_string(&mut content_xml)
            .map_err(|e| format!("读取 ODT 内容失败：{e}"))?;
    }

    let mut pictures: HashMap<String, String> = HashMap::new();
    for i in 0..archive.len() {
        let mut entry = match archive.by_index(i) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = entry.name().to_string();
        if !name.starts_with("Pictures/") || entry.is_dir() {
            continue;
        }
        let mut raw = Vec::new();
        if entry
            .by_ref()
            .take((MAX_EMBEDDED_IMAGE_BYTES + 1) as u64)
            .read_to_end(&mut raw)
            .is_err()
            || raw.len() > MAX_EMBEDDED_IMAGE_BYTES
        {
            continue;
        }
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".wmf") || lower.ends_with(".emf") {
            if let Ok(png) = gdiplus_convert::convert_metafile_to_png(&raw) {
                pictures.insert(name, format!("data:image/png;base64,{}", STANDARD.encode(png)));
            }
        } else if let Some(mime) = picture_mime(&name) {
            pictures.insert(name, format!("data:{mime};base64,{}", STANDARD.encode(raw)));
        }
    }

    let mut reader = XmlReader::from_str(&content_xml);
    reader.config_mut().trim_text(false);
    let mut html = String::new();
    let mut plain = String::new();
    let mut in_body = false;
    let mut open_tags: Vec<&'static str> = Vec::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let qname = e.name();
                let tag = qname.as_ref();
                if tag == "office:text" {
                    in_body = true;
                    continue;
                }
                if !in_body {
                    continue;
                }
                match tag {
                    "text:h" => {
                        let mut level = 1u8;
                        for attr in e.attributes().flatten() {
                            if attr.key.as_ref() == "text:outline-level" {
                                if let Ok(v) = attr.normalized_value(Default::default()) {
                                    level = v.parse::<u8>().unwrap_or(1).clamp(1, 6);
                                }
                            }
                        }
                        let close = match level {
                            1 => { html.push_str("<h1>"); "</h1>" }
                            2 => { html.push_str("<h2>"); "</h2>" }
                            3 => { html.push_str("<h3>"); "</h3>" }
                            4 => { html.push_str("<h4>"); "</h4>" }
                            5 => { html.push_str("<h5>"); "</h5>" }
                            _ => { html.push_str("<h6>"); "</h6>" }
                        };
                        open_tags.push(close);
                    }
                    "text:p" => {
                        html.push_str("<p>");
                        open_tags.push("</p>");
                    }
                    "text:list" => {
                        html.push_str("<ul>");
                        open_tags.push("</ul>");
                    }
                    "text:list-item" => {
                        html.push_str("<li>");
                        open_tags.push("</li>");
                    }
                    "table:table" => {
                        html.push_str("<table><tbody>");
                        open_tags.push("</tbody></table>");
                    }
                    "table:table-row" => {
                        html.push_str("<tr>");
                        open_tags.push("</tr>");
                    }
                    "table:table-cell" => {
                        html.push_str("<td>");
                        open_tags.push("</td>");
                    }
                    "text:a" => {
                        let mut href = None;
                        for attr in e.attributes().flatten() {
                            if attr.key.as_ref() == "xlink:href" {
                                if let Ok(v) = attr.normalized_value(Default::default()) {
                                    if is_safe_href(&v) {
                                        href = Some(v.into_owned());
                                    }
                                }
                            }
                        }
                        if let Some(url) = href {
                            html.push_str(&format!("<a href=\"{}\">", escape_html(&url)));
                            open_tags.push("</a>");
                        } else {
                            open_tags.push("");
                        }
                    }
                    "draw:image" => {
                        for attr in e.attributes().flatten() {
                            if attr.key.as_ref() == "xlink:href" {
                                if let Ok(v) = attr.normalized_value(Default::default()) {
                                    let key = v.trim_start_matches("./");
                                    if let Some(data_url) = pictures.get(key) {
                                        html.push_str(&format!(
                                            "<img class=\"word-embedded-img\" src=\"{data_url}\" alt=\"\" />"
                                        ));
                                    }
                                }
                            }
                        }
                        open_tags.push("");
                    }
                    _ => open_tags.push(""),
                }
            }
            Ok(Event::Empty(e)) => {
                if !in_body {
                    continue;
                }
                let qname = e.name();
                let tag = qname.as_ref();
                match tag {
                    "text:line-break" => {
                        html.push_str("<br />");
                        plain.push('\n');
                    }
                    "text:tab" => {
                        html.push_str("&emsp;");
                        plain.push('\t');
                    }
                    "text:s" => {
                        let mut count = 1usize;
                        for attr in e.attributes().flatten() {
                            if attr.key.as_ref() == "text:c" {
                                if let Ok(v) = attr.normalized_value(Default::default()) {
                                    count = v.parse::<usize>().unwrap_or(1).min(64);
                                }
                            }
                        }
                        for _ in 0..count {
                            html.push_str("&nbsp;");
                            plain.push(' ');
                        }
                    }
                    "draw:image" => {
                        for attr in e.attributes().flatten() {
                            if attr.key.as_ref() == "xlink:href" {
                                if let Ok(v) = attr.normalized_value(Default::default()) {
                                    let key = v.trim_start_matches("./");
                                    if let Some(data_url) = pictures.get(key) {
                                        html.push_str(&format!(
                                            "<img class=\"word-embedded-img\" src=\"{data_url}\" alt=\"\" />"
                                        ));
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                if !in_body {
                    continue;
                }
                let raw_txt: &str = e.as_ref();
                let unescaped = quick_xml::escape::unescape(raw_txt)
                    .map(|c| c.into_owned())
                    .unwrap_or_else(|_| raw_txt.to_owned());
                html.push_str(&escape_html(&unescaped));
                plain.push_str(&unescaped);
            }
            Ok(Event::GeneralRef(e)) => {
                if !in_body {
                    continue;
                }
                let resolved = if let Ok(Some(ch)) = e.resolve_char_ref() {
                    ch.to_string()
                } else {
                    match e.as_ref() {
                        "lt" => "<".into(),
                        "gt" => ">".into(),
                        "amp" => "&".into(),
                        "quot" => "\"".into(),
                        "apos" => "'".into(),
                        other => format!("&{other};"),
                    }
                };
                html.push_str(&escape_html(&resolved));
                plain.push_str(&resolved);
            }
            Ok(Event::End(e)) => {
                let qname = e.name();
                let tag = qname.as_ref();
                if tag == "office:text" {
                    in_body = false;
                    continue;
                }
                if !in_body {
                    continue;
                }
                if let Some(close) = open_tags.pop() {
                    if !close.is_empty() {
                        html.push_str(close);
                        if matches!(
                            close,
                            "</p>" | "</h1>" | "</h2>" | "</h3>" | "</h4>" | "</h5>" | "</h6>" | "</li>" | "</tr>"
                        ) {
                            plain.push('\n');
                        }
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(err) => return Err(format!("解析 ODT XML 失败：{err}")),
            _ => {}
        }
    }

    if html.trim().is_empty() {
        html.push_str("<p class=\"word-empty-hint\">文档暂无可显示内容。</p>");
    }
    Ok((html, plain.trim().to_string()))
}

// ---------- .rtf 轻量原生只读解析（支持中文代码页、Unicode 与超链接） ----------

#[derive(Clone)]
struct RtfGroupState {
    skip: bool,
    uc: usize,
    bold: bool,
    italic: bool,
    underline: bool,
}

fn encoding_for_codepage(cpg: i32) -> &'static Encoding {
    match cpg {
        65001 => UTF_8,
        936 | 54936 => GB18030,
        950 => BIG5,
        _ => WINDOWS_1252,
    }
}

pub fn parse_rtf_to_safe_html(bytes: &[u8]) -> Result<(String, String), String> {
    let trimmed = bytes
        .iter()
        .position(|&b| !b.is_ascii_whitespace())
        .map(|i| &bytes[i..])
        .unwrap_or(bytes);
    if !trimmed.starts_with(b"{\\rtf") {
        return Err("RTF 文件格式无效（缺少 {\\rtf 文件头）。".into());
    }

    let mut encoding: &'static Encoding = WINDOWS_1252;
    let mut stack: Vec<RtfGroupState> = vec![RtfGroupState {
        skip: false,
        uc: 1,
        bold: false,
        italic: false,
        underline: false,
    }];
    let mut paragraphs: Vec<String> = Vec::new();
    let mut current_html = String::new();
    let mut plain = String::new();
    let mut hex_buf: Vec<u8> = Vec::new();
    let mut pending_skip_chars: usize = 0;
    let mut run_buf = String::new();
    let mut run_style = (false, false, false);

    let flush_run = |run_buf: &mut String, style: (bool, bool, bool), out_html: &mut String| {
        if run_buf.is_empty() {
            return;
        }
        let escaped = escape_html(run_buf);
        run_buf.clear();
        let (bold, italic, underline) = style;
        if bold { out_html.push_str("<strong>"); }
        if italic { out_html.push_str("<em>"); }
        if underline { out_html.push_str("<u>"); }
        out_html.push_str(&escaped);
        if underline { out_html.push_str("</u>"); }
        if italic { out_html.push_str("</em>"); }
        if bold { out_html.push_str("</strong>"); }
    };

    let push_text = |text: &str,
                     state: &RtfGroupState,
                     run_buf: &mut String,
                     run_style: &mut (bool, bool, bool),
                     out_html: &mut String,
                     out_plain: &mut String| {
        if state.skip || text.is_empty() {
            return;
        }
        let target_style = (state.bold, state.italic, state.underline);
        if *run_style != target_style {
            flush_run(run_buf, *run_style, out_html);
            *run_style = target_style;
        }
        run_buf.push_str(text);
        out_plain.push_str(text);
    };

    let flush_hex = |hex_buf: &mut Vec<u8>,
                     enc: &'static Encoding,
                     state: &RtfGroupState,
                     run_buf: &mut String,
                     run_style: &mut (bool, bool, bool),
                     out_html: &mut String,
                     out_plain: &mut String| {
        if hex_buf.is_empty() {
            return;
        }
        let (decoded, _, _) = enc.decode(hex_buf);
        push_text(&decoded, state, run_buf, run_style, out_html, out_plain);
        hex_buf.clear();
    };

    let bytes = trimmed;
    let len = bytes.len();
    let mut i = 0usize;

    while i < len {
        let b = bytes[i];
        if b == b'{' {
            let cur = stack.last().cloned().unwrap();
            flush_hex(&mut hex_buf, encoding, &cur, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
            stack.push(cur);
            i += 1;
            continue;
        }
        if b == b'}' {
            let cur = stack.last().cloned().unwrap();
            flush_hex(&mut hex_buf, encoding, &cur, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
            if stack.len() > 1 {
                stack.pop();
            }
            i += 1;
            continue;
        }
        if b == b'\r' || b == b'\n' {
            i += 1;
            continue;
        }
        if b == b'\\' {
            i += 1;
            if i >= len {
                break;
            }
            let next = bytes[i];
            let cur_state = stack.last().cloned().unwrap();

            // 十六进制编码字节 \'xx
            if next == b'\'' {
                i += 1;
                if i + 1 < len {
                    if let Ok(hex_str) = std::str::from_utf8(&bytes[i..i + 2]) {
                        if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                            if pending_skip_chars > 0 {
                                pending_skip_chars -= 1;
                            } else if !cur_state.skip {
                                hex_buf.push(val);
                            }
                        }
                    }
                    i += 2;
                }
                continue;
            }

            flush_hex(&mut hex_buf, encoding, &cur_state, &mut run_buf, &mut run_style, &mut current_html, &mut plain);

            // 可忽略目标组 \*
            if next == b'*' {
                if let Some(top) = stack.last_mut() {
                    top.skip = true;
                }
                i += 1;
                continue;
            }
            if matches!(next, b'\\' | b'{' | b'}') {
                if pending_skip_chars > 0 {
                    pending_skip_chars -= 1;
                } else {
                    let s = (next as char).to_string();
                    push_text(&s, &cur_state, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
                }
                i += 1;
                continue;
            }
            if next == b'~' {
                if !cur_state.skip {
                    flush_run(&mut run_buf, run_style, &mut current_html);
                    current_html.push_str("&nbsp;");
                    plain.push(' ');
                }
                i += 1;
                continue;
            }
            if next == b'-' || next == b'_' {
                push_text("-", &cur_state, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
                i += 1;
                continue;
            }
            if !next.is_ascii_alphabetic() {
                i += 1;
                continue;
            }

            // 解析控制字与可选整数参数
            let word_start = i;
            while i < len && bytes[i].is_ascii_alphabetic() {
                i += 1;
            }
            let word = std::str::from_utf8(&bytes[word_start..i]).unwrap_or("");
            let mut param: Option<i32> = None;
            if i < len && (bytes[i] == b'-' || bytes[i].is_ascii_digit()) {
                let num_start = i;
                if bytes[i] == b'-' {
                    i += 1;
                }
                while i < len && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                param = std::str::from_utf8(&bytes[num_start..i])
                    .ok()
                    .and_then(|s| s.parse::<i32>().ok());
            }
            if i < len && bytes[i] == b' ' {
                i += 1;
            }

            match word {
                "fonttbl" | "colortbl" | "stylesheet" | "info" | "pict" | "object" | "header"
                | "footer" | "headerl" | "headerr" | "footerl" | "footerr" | "listtable"
                | "listoverridetable" | "revtbl" | "fldinst" | "themedata" | "colorschememapping"
                | "datastore" => {
                    if let Some(top) = stack.last_mut() {
                        top.skip = true;
                    }
                }
                "ansicpg" => {
                    if let Some(cpg) = param {
                        encoding = encoding_for_codepage(cpg);
                    }
                }
                "uc" => {
                    if let Some(v) = param {
                        if let Some(top) = stack.last_mut() {
                            top.uc = v.max(0) as usize;
                        }
                    }
                }
                "u" => {
                    if let Some(code) = param {
                        let u16_val = if code < 0 {
                            (code + 65536) as u16
                        } else {
                            code as u16
                        };
                        if let Some(ch) = char::from_u32(u16_val as u32) {
                            let s = ch.to_string();
                            push_text(&s, &cur_state, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
                        }
                        pending_skip_chars = cur_state.uc;
                    }
                }
                "b" => {
                    if let Some(top) = stack.last_mut() {
                        top.bold = param != Some(0);
                    }
                }
                "i" => {
                    if let Some(top) = stack.last_mut() {
                        top.italic = param != Some(0);
                    }
                }
                "ul" => {
                    if let Some(top) = stack.last_mut() {
                        top.underline = param != Some(0);
                    }
                }
                "ulnone" => {
                    if let Some(top) = stack.last_mut() {
                        top.underline = false;
                    }
                }
                "plain" => {
                    if let Some(top) = stack.last_mut() {
                        top.bold = false;
                        top.italic = false;
                        top.underline = false;
                    }
                }
                "par" | "row" => {
                    if !cur_state.skip {
                        flush_run(&mut run_buf, run_style, &mut current_html);
                        paragraphs.push(std::mem::take(&mut current_html));
                        plain.push('\n');
                    }
                }
                "line" => {
                    if !cur_state.skip {
                        flush_run(&mut run_buf, run_style, &mut current_html);
                        current_html.push_str("<br />");
                        plain.push('\n');
                    }
                }
                "tab" | "cell" => {
                    if !cur_state.skip {
                        flush_run(&mut run_buf, run_style, &mut current_html);
                        current_html.push_str("&emsp;");
                        plain.push('\t');
                    }
                }
                _ => {}
            }
            continue;
        }

        // 普通 ASCII 字符
        let cur_state = stack.last().cloned().unwrap();
        flush_hex(&mut hex_buf, encoding, &cur_state, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
        if pending_skip_chars > 0 {
            pending_skip_chars -= 1;
        } else {
            let s = (b as char).to_string();
            push_text(&s, &cur_state, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
        }
        i += 1;
    }

    let cur_state = stack.last().cloned().unwrap();
    flush_hex(&mut hex_buf, encoding, &cur_state, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
    flush_run(&mut run_buf, run_style, &mut current_html);
    if !current_html.is_empty() {
        paragraphs.push(current_html);
    }

    let mut html = String::new();
    for para in paragraphs {
        if para.trim().is_empty() {
            html.push_str("<p>&nbsp;</p>");
        } else {
            html.push_str("<p>");
            html.push_str(&para);
            html.push_str("</p>");
        }
    }
    if html.trim().is_empty() {
        html.push_str("<p class=\"word-empty-hint\">RTF 文档暂无可显示文本。</p>");
    }

    Ok((html, plain.trim().to_string()))
}

// ---------- .doc 转换（LibreOffice 优先）+ OLE2 纯文本降级 ----------

fn find_libreoffice_binary() -> Option<PathBuf> {
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join("soffice.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    for fixed in [
        r"C:\Program Files\LibreOffice\program\soffice.exe",
        r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
    ] {
        let path = PathBuf::from(fixed);
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

fn try_convert_doc_with_libreoffice(doc_path: &Path) -> Option<Vec<u8>> {
    let soffice = find_libreoffice_binary()?;
    let stamp = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    let temp_dir = std::env::temp_dir().join(format!(
        "pdfreader-doc-conv-{}-{stamp}",
        std::process::id()
    ));
    let profile_dir = temp_dir.join("profile");
    fs::create_dir_all(&profile_dir).ok()?;

    let profile_url = format!(
        "file:///{}",
        profile_dir.to_string_lossy().replace('\\', "/")
    );
    let mut child = Command::new(&soffice)
        .arg(format!("-env:UserInstallation={profile_url}"))
        .args(["--headless", "--norestore", "--convert-to", "docx", "--outdir"])
        .arg(&temp_dir)
        .arg(doc_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .ok()?;

    let deadline = Instant::now() + CONVERT_TIMEOUT;
    let exited = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break false;
                }
                std::thread::sleep(Duration::from_millis(60));
            }
            Err(_) => break false,
        }
    };

    let result = if exited {
        let stem = doc_path.file_stem()?.to_string_lossy();
        let converted = temp_dir.join(format!("{stem}.docx"));
        fs::read(&converted).ok()
    } else {
        None
    };

    let _ = fs::remove_dir_all(&temp_dir);
    result
}

fn clean_doc_extracted_text(raw: &str) -> String {
    let mut paragraphs: Vec<String> = Vec::new();
    let mut current = String::new();
    for ch in raw.chars() {
        match ch {
            '\r' | '\n' | '\u{000B}' | '\u{000C}' => {
                let t = current.trim();
                if !t.is_empty() {
                    paragraphs.push(t.to_string());
                }
                current.clear();
            }
            '\u{0007}' => {
                // Word 表格单元格分隔符
                if !current.ends_with('\t') && !current.is_empty() {
                    current.push('\t');
                }
            }
            '\t' => current.push('\t'),
            c if c.is_control() => {}
            c => current.push(c),
        }
    }
    let t = current.trim();
    if !t.is_empty() {
        paragraphs.push(t.to_string());
    }
    paragraphs.join("\n")
}

/// 解析 Word 97-2003 OLE2 二进制格式（FIB + Table Stream CLX Piece Table），
/// 若文件结构非常规，则回退扫描可读段落文本。
pub fn extract_doc_plain_text(bytes: &[u8]) -> Result<String, String> {
    let mut comp = cfb::CompoundFile::open(Cursor::new(bytes))
        .map_err(|_| "该 .doc 文件不是有效的 Word 97-2003 OLE2 文档。".to_string())?;

    let mut word_doc = Vec::new();
    comp.open_stream("/WordDocument")
        .or_else(|_| comp.open_stream("WordDocument"))
        .map_err(|_| "DOC 文件缺少 WordDocument 主数据流。".to_string())?
        .read_to_end(&mut word_doc)
        .map_err(|e| format!("读取 WordDocument 失败：{e}"))?;

    if word_doc.len() < 0x1A6 {
        return Err("DOC 文件头不完整。".into());
    }

    let flags = u16::from_le_bytes([word_doc[0x0A], word_doc[0x0B]]);
    let encrypted = (flags & 0x0100) != 0;
    if encrypted {
        return Err("该 .doc 文档已加密，暂不支持直接预览。".into());
    }
    let table_name = if (flags & 0x0200) != 0 {
        "1Table"
    } else {
        "0Table"
    };

    let fc_clx = u32::from_le_bytes([
        word_doc[0x01A2],
        word_doc[0x01A3],
        word_doc[0x01A4],
        word_doc[0x01A5],
    ]) as usize;
    let lcb_clx = u32::from_le_bytes([
        word_doc[0x01A6],
        word_doc[0x01A7],
        word_doc[0x01A8],
        word_doc[0x01A9],
    ]) as usize;

    let mut table_stream = Vec::new();
    if let Ok(mut stream) = comp
        .open_stream(format!("/{table_name}"))
        .or_else(|_| comp.open_stream(table_name))
    {
        let _ = stream.read_to_end(&mut table_stream);
    }

    if lcb_clx > 0 && fc_clx + lcb_clx <= table_stream.len() {
        let clx = &table_stream[fc_clx..fc_clx + lcb_clx];
        if let Some(text) = parse_doc_clx(&word_doc, clx) {
            let cleaned = clean_doc_extracted_text(&text);
            if !cleaned.is_empty() {
                return Ok(cleaned);
            }
        }
    }

    // 兜底：从 WordDocument 流中扫描可读 UTF-16LE 片段
    let fallback = scan_utf16le_fallback(&word_doc);
    let cleaned = clean_doc_extracted_text(&fallback);
    if cleaned.is_empty() {
        Err("未能从该 .doc 文件提取出可读文本，建议先转换为 .docx 后再打开。".into())
    } else {
        Ok(cleaned)
    }
}

fn parse_doc_clx(word_doc: &[u8], clx: &[u8]) -> Option<String> {
    let mut pos = 0usize;
    while pos < clx.len() {
        let clxt = clx[pos];
        pos += 1;
        if clxt == 0x01 {
            // Prc: 2 字节 cbGrpprl 后跟 grpprl
            if pos + 2 > clx.len() {
                return None;
            }
            let cb = u16::from_le_bytes([clx[pos], clx[pos + 1]]) as usize;
            pos += 2 + cb;
        } else if clxt == 0x02 {
            // Pcdt: 4 字节 lcb 后跟 PlcPcd
            if pos + 4 > clx.len() {
                return None;
            }
            let lcb = u32::from_le_bytes([clx[pos], clx[pos + 1], clx[pos + 2], clx[pos + 3]])
                as usize;
            pos += 4;
            if pos + lcb > clx.len() || lcb < 12 {
                return None;
            }
            let plc = &clx[pos..pos + lcb];
            // n 个 piece: (n+1)*4 字节 CP 数组 + n*8 字节 PCD 数组 => 12*n + 4 = lcb
            if (lcb - 4) % 12 != 0 {
                return None;
            }
            let n = (lcb - 4) / 12;
            let pcd_offset = (n + 1) * 4;
            let mut out = String::new();

            for idx in 0..n {
                let cp_start = u32::from_le_bytes([
                    plc[idx * 4],
                    plc[idx * 4 + 1],
                    plc[idx * 4 + 2],
                    plc[idx * 4 + 3],
                ]) as usize;
                let cp_end = u32::from_le_bytes([
                    plc[(idx + 1) * 4],
                    plc[(idx + 1) * 4 + 1],
                    plc[(idx + 1) * 4 + 2],
                    plc[(idx + 1) * 4 + 3],
                ]) as usize;
                if cp_end <= cp_start {
                    continue;
                }
                let char_count = cp_end - cp_start;
                let pcd_base = pcd_offset + idx * 8;
                let fc_raw = u32::from_le_bytes([
                    plc[pcd_base + 2],
                    plc[pcd_base + 3],
                    plc[pcd_base + 4],
                    plc[pcd_base + 5],
                ]);
                let compressed = (fc_raw & 0x4000_0000) != 0;
                let fc = (fc_raw & 0x3FFF_FFFF) as usize;
                if compressed {
                    let byte_start = fc / 2;
                    let byte_end = byte_start.saturating_add(char_count).min(word_doc.len());
                    if byte_start < byte_end {
                        let (decoded, _, _) = WINDOWS_1252.decode(&word_doc[byte_start..byte_end]);
                        out.push_str(&decoded);
                    }
                } else {
                    let byte_start = fc;
                    let byte_end = byte_start
                        .saturating_add(char_count * 2)
                        .min(word_doc.len());
                    if byte_start + 1 < byte_end {
                        let units: Vec<u16> = word_doc[byte_start..byte_end]
                            .chunks_exact(2)
                            .map(|c| u16::from_le_bytes([c[0], c[1]]))
                            .collect();
                        out.push_str(&String::from_utf16_lossy(&units));
                    }
                }
            }
            return Some(out);
        } else {
            return None;
        }
    }
    None
}

fn scan_utf16le_fallback(data: &[u8]) -> String {
    let mut out = String::new();
    let mut run = String::new();
    for pair in data.chunks_exact(2) {
        let unit = u16::from_le_bytes([pair[0], pair[1]]);
        let ch = char::from_u32(unit as u32);
        let readable = matches!(
            ch,
            Some('\r' | '\n' | '\t' | ' '..='~' | '\u{4E00}'..='\u{9FFF}' | '\u{3000}'..='\u{303F}' | '\u{FF00}'..='\u{FFEF}')
        );
        if readable {
            if let Some(c) = ch {
                run.push(c);
            }
        } else {
            if run.chars().filter(|c| !c.is_whitespace()).count() >= 4 {
                out.push_str(&run);
                out.push('\n');
            }
            run.clear();
        }
    }
    if run.chars().filter(|c| !c.is_whitespace()).count() >= 4 {
        out.push_str(&run);
    }
    out
}

pub fn load_word_file(
    path: &Path,
    cache: &WordCache,
) -> Result<WordDocumentMeta, String> {
    let format = match document_extension(path) {
        Some(ext @ ("docx" | "doc" | "rtf" | "odt")) => ext,
        _ => return Err("不支持的 Word 文档格式".into()),
    };
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let path_str = path.to_string_lossy().into_owned();
    let bytes = read_bytes_limited(path, MAX_WORD_FILE_BYTES)?;
    let file_size = bytes.len() as u64;

    match format {
        "docx" => {
            let (processed, converted_media_count) = preprocess_docx_bytes(bytes)?;
            let token = cache.insert(path.to_path_buf(), processed);
            Ok(WordDocumentMeta {
                name,
                path: path_str,
                format: "docx".into(),
                file_size,
                mode: "docx".into(),
                notice: if converted_media_count > 0 {
                    Some(format!(
                        "已自动转换文档中 {converted_media_count} 张 WMF/EMF 矢量或公式预览图。"
                    ))
                } else {
                    None
                },
                token: Some(token),
                html: None,
                plain_text: None,
                converted_media_count,
            })
        }
        "odt" => {
            let (html, plain_text) = parse_odt_to_safe_html(&bytes)?;
            Ok(WordDocumentMeta {
                name,
                path: path_str,
                format: "odt".into(),
                file_size,
                mode: "html_safe".into(),
                notice: Some("ODT 文档轻量只读视图".into()),
                token: None,
                html: Some(html),
                plain_text: Some(plain_text),
                converted_media_count: 0,
            })
        }
        "rtf" => {
            let (html, plain_text) = parse_rtf_to_safe_html(&bytes)?;
            Ok(WordDocumentMeta {
                name,
                path: path_str,
                format: "rtf".into(),
                file_size,
                mode: "html_safe".into(),
                notice: Some("RTF 文档轻量只读视图".into()),
                token: None,
                html: Some(html),
                plain_text: Some(plain_text),
                converted_media_count: 0,
            })
        }
        "doc" => {
            if let Some(converted_docx) = try_convert_doc_with_libreoffice(path) {
                if let Ok((processed, converted_media_count)) =
                    preprocess_docx_bytes(converted_docx)
                {
                    let token = cache.insert(path.to_path_buf(), processed);
                    return Ok(WordDocumentMeta {
                        name,
                        path: path_str,
                        format: "doc".into(),
                        file_size,
                        mode: "converted_docx".into(),
                        notice: Some("已通过本机 LibreOffice 静默转换为临时只读视图".into()),
                        token: Some(token),
                        html: None,
                        plain_text: None,
                        converted_media_count,
                    });
                }
            }
            let plain_text = extract_doc_plain_text(&bytes)?;
            Ok(WordDocumentMeta {
                name,
                path: path_str,
                format: "doc".into(),
                file_size,
                mode: "plain_fallback".into(),
                notice: Some(
                    "当前为旧版 .doc 文本降级视图，建议转换为 .docx 查看完整排版。".into(),
                ),
                token: None,
                html: None,
                plain_text: Some(plain_text),
                converted_media_count: 0,
            })
        }
        _ => Err("不支持的 Word 文档格式".into()),
    }
}

#[tauri::command]
pub async fn read_word_document(
    path: String,
    files: tauri::State<'_, AllowedFiles>,
    cache: tauri::State<'_, WordCache>,
) -> Result<WordDocumentMeta, String> {
    let canonical = authorized_word_path(&path, &files)?;
    // 在阻塞线程中完成解析与转码，完成后再写入托管缓存
    let format = document_extension(&canonical).unwrap_or("");
    if format == "docx" || format == "doc" {
        let canonical_for_job = canonical.clone();
        let (meta, cached_bytes) = tauri::async_runtime::spawn_blocking(move || {
            let local_cache = WordCache::default();
            let meta = load_word_file(&canonical_for_job, &local_cache)?;
            let bytes = meta
                .token
                .as_deref()
                .and_then(|t| local_cache.get(t, &canonical_for_job))
                .map(|arc| arc.as_ref().clone());
            Ok::<_, String>((meta, bytes))
        })
        .await
        .map_err(|e| e.to_string())??;

        if let Some(bytes) = cached_bytes {
            let token = cache.insert(canonical, bytes);
            return Ok(WordDocumentMeta {
                token: Some(token),
                ..meta
            });
        }
        Ok(meta)
    } else {
        tauri::async_runtime::spawn_blocking(move || {
            let local_cache = WordCache::default();
            load_word_file(&canonical, &local_cache)
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

#[tauri::command]
pub async fn read_word_docx_bytes(
    path: String,
    token: Option<String>,
    files: tauri::State<'_, AllowedFiles>,
    cache: tauri::State<'_, WordCache>,
) -> Result<Response, String> {
    let canonical = authorized_word_path(&path, &files)?;
    if let Some(ref tok) = token {
        if let Some(cached) = cache.get(tok, &canonical) {
            return Ok(Response::new(cached.as_ref().clone()));
        }
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let raw = read_bytes_limited(&canonical, MAX_WORD_FILE_BYTES)?;
        let (processed, _) = preprocess_docx_bytes(raw)?;
        Ok::<_, String>(processed)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let validated = validate_external_url(&url)?;
    crate::chatgpt_oauth::open_browser(&validated)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_minimal_docx(extra_files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = ZipWriter::new(&mut cursor);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            writer.start_file("[Content_Types].xml", opts).unwrap();
            writer
                .write_all(
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="wmf" ContentType="image/x-wmf"/>
</Types>"#,
                )
                .unwrap();

            writer.start_file("word/document.xml", opts).unwrap();
            writer
                .write_all(
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>Hello Word</w:t></w:r></w:p></w:body>
</w:document>"#,
                )
                .unwrap();

            for (name, data) in extra_files {
                writer.start_file(*name, opts).unwrap();
                writer.write_all(data).unwrap();
            }
            writer.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn docx_validation_rejects_corrupt_and_accepts_valid_archive() {
        assert!(preprocess_docx_bytes(b"not a zip".to_vec()).is_err());

        let valid = build_minimal_docx(&[]);
        let (out, count) = preprocess_docx_bytes(valid.clone()).unwrap();
        assert_eq!(count, 0);
        assert_eq!(out, valid);
    }

    #[test]
    fn external_url_whitelist_blocks_dangerous_schemes() {
        assert!(validate_external_url("https://arxiv.org/abs/2301.00001").is_ok());
        assert!(validate_external_url("http://example.org/paper").is_ok());
        assert!(validate_external_url("mailto:author@example.org").is_ok());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_external_url("cmd://calc").is_err());
        assert!(validate_external_url("https://example.org/\nnewline").is_err());
    }

    #[test]
    fn odt_and_rtf_parsers_produce_escaped_safe_html() {
        // ODT 测试：验证标题、超链接白名单和 XSS 转义
        let mut odt_cursor = Cursor::new(Vec::new());
        {
            let mut writer = ZipWriter::new(&mut odt_cursor);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            writer.start_file("content.xml", opts).unwrap();
            writer
                .write_all(
                    r#"<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
  xmlns:xlink="http://www.w3.org/1999/xlink">
  <office:body><office:text>
    <text:h text:outline-level="1">研究概述</text:h>
    <text:p>&lt;script&gt;alert(1)&lt;/script&gt; <text:a xlink:href="https://example.org">外链</text:a> <text:a xlink:href="javascript:evil()">坏链</text:a></text:p>
  </office:text></office:body>
</office:document-content>"#.as_bytes(),
                )
                .unwrap();
            writer.finish().unwrap();
        }
        let (odt_html, odt_plain) = parse_odt_to_safe_html(&odt_cursor.into_inner()).unwrap();
        assert!(odt_html.contains("<h1>研究概述</h1>"));
        assert!(odt_html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
        assert!(odt_html.contains("href=\"https://example.org\""));
        assert!(!odt_html.contains("javascript:"));
        assert!(odt_plain.contains("研究概述"));

        // RTF 测试：验证中文 GB18030 + Unicode 转义 + 粗体 + 跳过 fonttbl
        let rtf = br#"{\rtf1\ansi\ansicpg936{\fonttbl{\f0 SimSun;}}{\*\generator Word}\b \u27979?\u35797?\'d6\'d0\'ce\'c4\b0\par <img onerror=1>}"#;
        let (rtf_html, rtf_plain) = parse_rtf_to_safe_html(rtf).unwrap();
        assert!(rtf_html.contains("<strong>测试中文</strong>"));
        assert!(!rtf_html.contains("SimSun"));
        assert!(rtf_html.contains("&lt;img onerror=1&gt;"));
        assert!(rtf_plain.contains("测试中文"));
    }

    #[test]
    fn doc_ole2_fallback_extracts_piece_table_text() {
        // 构造一个最小合法 OLE2 .doc（带 WordDocument + 0Table PieceTable）
        let sample_utf16: Vec<u8> = "旧版文档标题\r正文段落测试。"
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect();
        let text_offset: usize = 0x200;
        let mut word_doc = vec![0u8; text_offset + sample_utf16.len()];
        // flags = 0 (使用 0Table, 未加密)
        word_doc[0x0A] = 0;
        word_doc[0x0B] = 0;

        // 构造 CLX: clxt=0x02 (Pcdt), lcb=16 (1 个 piece: 2 个 CP + 1 个 8 字节 PCD)
        let char_count = "旧版文档标题\r正文段落测试。".encode_utf16().count() as u32;
        let mut clx = Vec::new();
        clx.push(0x02);
        clx.extend_from_slice(&16u32.to_le_bytes());
        clx.extend_from_slice(&0u32.to_le_bytes());
        clx.extend_from_slice(&char_count.to_le_bytes());
        clx.extend_from_slice(&0u16.to_le_bytes()); // PCD flags
        clx.extend_from_slice(&(text_offset as u32).to_le_bytes()); // fc (bit30=0 -> UTF-16LE)
        clx.extend_from_slice(&0u16.to_le_bytes()); // prm

        // 写入 FIB 中的 fcClx=0, lcbClx=clx.len()
        word_doc[0x01A2..0x01A6].copy_from_slice(&0u32.to_le_bytes());
        word_doc[0x01A6..0x01AA].copy_from_slice(&(clx.len() as u32).to_le_bytes());
        word_doc[text_offset..].copy_from_slice(&sample_utf16);

        let mut cfb_buf = Cursor::new(Vec::new());
        {
            let mut comp = cfb::CompoundFile::create(&mut cfb_buf).unwrap();
            comp.create_stream("/WordDocument")
                .unwrap()
                .write_all(&word_doc)
                .unwrap();
            comp.create_stream("/0Table")
                .unwrap()
                .write_all(&clx)
                .unwrap();
            comp.flush().unwrap();
        }

        let extracted = extract_doc_plain_text(&cfb_buf.into_inner()).unwrap();
        assert_eq!(extracted, "旧版文档标题\n正文段落测试。");

        // 损坏的 .doc 返回清晰错误
        assert!(extract_doc_plain_text(b"corrupt doc").is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn gdiplus_converts_minimal_wmf_metafile_in_docx_to_png() {
        // 构造一个最小的合法 Aldus Placeable WMF 矢量图（100x50 矩形）
        let mut wmf = Vec::new();
        // Aldus Placeable Metafile Header (22 bytes)
        wmf.extend_from_slice(&0x9AC6CDD7u32.to_le_bytes()); // key
        wmf.extend_from_slice(&0u16.to_le_bytes()); // hmf
        wmf.extend_from_slice(&0i16.to_le_bytes()); // left
        wmf.extend_from_slice(&0i16.to_le_bytes()); // top
        wmf.extend_from_slice(&100i16.to_le_bytes()); // right
        wmf.extend_from_slice(&50i16.to_le_bytes()); // bottom
        wmf.extend_from_slice(&96u16.to_le_bytes()); // inch (96 twips/dpi)
        wmf.extend_from_slice(&0u32.to_le_bytes()); // reserved
        let mut checksum: u16 = 0;
        for chunk in wmf.chunks_exact(2) {
            checksum ^= u16::from_le_bytes([chunk[0], chunk[1]]);
        }
        wmf.extend_from_slice(&checksum.to_le_bytes());

        // Standard WMF Header (18 bytes = 9 words)
        // Total size: 9 (header) + 5 (SetWindowOrg) + 5 (SetWindowExt) + 7 (Rectangle) + 3 (EOF) = 29 words
        let header_words: [u16; 9] = [
            1,      // Type: memory metafile
            9,      // HeaderSize: 9 words
            0x0300, // Version 3.0
            29, 0,  // FileSize in words (low, high)
            0,      // NumOfObjects
            7, 0,   // MaxRecord in words
            0,      // NumOfMembers
        ];
        for w in header_words {
            wmf.extend_from_slice(&w.to_le_bytes());
        }
        // META_SETWINDOWORG (5 words): 0, 0
        wmf.extend_from_slice(&5u32.to_le_bytes());
        wmf.extend_from_slice(&0x020Bu16.to_le_bytes());
        wmf.extend_from_slice(&0i16.to_le_bytes());
        wmf.extend_from_slice(&0i16.to_le_bytes());
        // META_SETWINDOWEXT (5 words): 50, 100
        wmf.extend_from_slice(&5u32.to_le_bytes());
        wmf.extend_from_slice(&0x020Cu16.to_le_bytes());
        wmf.extend_from_slice(&50i16.to_le_bytes());
        wmf.extend_from_slice(&100i16.to_le_bytes());
        // META_RECTANGLE (7 words): bottom=45, right=95, top=5, left=5
        wmf.extend_from_slice(&7u32.to_le_bytes());
        wmf.extend_from_slice(&0x041Bu16.to_le_bytes());
        wmf.extend_from_slice(&45i16.to_le_bytes());
        wmf.extend_from_slice(&95i16.to_le_bytes());
        wmf.extend_from_slice(&5i16.to_le_bytes());
        wmf.extend_from_slice(&5i16.to_le_bytes());
        // META_EOF (3 words)
        wmf.extend_from_slice(&3u32.to_le_bytes());
        wmf.extend_from_slice(&0x0000u16.to_le_bytes());

        // 直接校验 GDI+ 转码路径返回有效 PNG
        let direct_png = gdiplus_convert::convert_metafile_to_png(&wmf).unwrap();
        assert!(direct_png.starts_with(b"\x89PNG\r\n\x1a\n"));

        let rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/mathtype1.wmf"/>
</Relationships>"#;

        let docx = build_minimal_docx(&[
            ("word/media/mathtype1.wmf", &wmf),
            ("word/_rels/document.xml.rels", rels),
        ]);
        let (processed, count) = preprocess_docx_bytes(docx).unwrap();
        assert_eq!(count, 1);

        let mut archive = ZipArchive::new(Cursor::new(processed)).unwrap();
        let mut png_bytes = Vec::new();
        archive
            .by_name("word/media/mathtype1.png")
            .unwrap()
            .read_to_end(&mut png_bytes)
            .unwrap();
        assert!(png_bytes.starts_with(b"\x89PNG\r\n\x1a\n"));

        let mut new_rels = String::new();
        archive
            .by_name("word/_rels/document.xml.rels")
            .unwrap()
            .read_to_string(&mut new_rels)
            .unwrap();
        assert!(new_rels.contains("media/mathtype1.png"));
        assert!(!new_rels.contains("media/mathtype1.wmf"));

        let mut content_types = String::new();
        archive
            .by_name("[Content_Types].xml")
            .unwrap()
            .read_to_string(&mut content_types)
            .unwrap();
        assert!(content_types.contains("Extension=\"png\""));
    }
}
