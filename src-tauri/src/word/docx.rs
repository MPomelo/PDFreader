use std::{
    collections::{HashMap, HashSet},
    io::{Cursor, Read, Write},
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

use super::{gdiplus::gdiplus_convert, MAX_EMBEDDED_IMAGE_BYTES};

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
