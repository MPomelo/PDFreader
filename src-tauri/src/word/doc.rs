use encoding_rs::WINDOWS_1252;
use std::{
    fs,
    io::{Cursor, Read},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::Ordering,
    time::{Duration, Instant},
};

use super::NEXT_TOKEN;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CONVERT_TIMEOUT: Duration = Duration::from_secs(20);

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

pub(super) fn try_convert_doc_with_libreoffice(doc_path: &Path) -> Option<Vec<u8>> {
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
