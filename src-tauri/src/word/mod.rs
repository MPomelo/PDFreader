mod doc;
mod docx;
mod gdiplus;
mod odt;
mod rtf;

use serde::Serialize;
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};
use tauri::ipc::Response;

use crate::{
    core::{fs::read_bytes_limited as read_core_bytes_limited, win32::open_browser},
    document_extension,
    explorer::DocumentKind,
    AllowedFiles,
};

pub use doc::extract_doc_plain_text;
pub use docx::preprocess_docx_bytes;
pub use odt::parse_odt_to_safe_html;
pub use rtf::parse_rtf_to_safe_html;

const MAX_WORD_FILE_BYTES: usize = 64 * 1024 * 1024;
pub(super) const MAX_EMBEDDED_IMAGE_BYTES: usize = 4 * 1024 * 1024;
const WORD_CACHE_CAPACITY: usize = 6;

pub(super) static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);

struct CachedWordDocx {
    token: String,
    path: PathBuf,
    bytes: Arc<Vec<u8>>,
}

#[derive(Default, Clone)]
pub struct WordCache(Arc<Mutex<VecDeque<CachedWordDocx>>>);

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
    files.authorize_kind(
        path,
        DocumentKind::Word,
        "请选择支持的 Word 文档（.docx / .doc / .rtf / .odt）",
    )
}

fn read_bytes_limited(path: &Path, limit: usize) -> Result<Vec<u8>, String> {
    read_core_bytes_limited(path, limit, "Word 文档")
}

pub(super) fn escape_html(value: &str) -> String {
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

pub(super) fn is_safe_href(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.starts_with('#') {
        return trimmed.len() <= 256 && !trimmed.chars().any(|c| c.is_control());
    }
    validate_external_url(trimmed).is_ok()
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
            if let Some(converted_docx) = doc::try_convert_doc_with_libreoffice(path) {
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
    // 在阻塞线程中完成解析与转码，直接写入共享 WordCache 避免大文件整份拷贝
    let cache_for_job = cache.inner().clone();
    tauri::async_runtime::spawn_blocking(move || load_word_file(&canonical, &cache_for_job))
        .await
        .map_err(|e| e.to_string())?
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
    open_browser(&validated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::gdiplus::gdiplus_convert;
    use std::io::{Cursor, Read, Write};
    use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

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
