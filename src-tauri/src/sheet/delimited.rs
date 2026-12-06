use encoding_rs::{Encoding, GB18030, UTF_8};
use std::{collections::BTreeMap, path::Path};

use crate::core::encoding::{canonical_encoding_name, encode_text, encoding_for};

use super::{
    basename, display, estimate_col_widths, read_bytes_limited, revision, trim_trailing_empty,
    SheetData, SheetFileData, SheetSnapshotInput, MAX_SHEET_COLS, MAX_SHEET_FILE_BYTES,
    MAX_SHEET_ROWS,
};

/// CSV/TSV 自动编码检测：优先 BOM，其次严格 UTF-8，再次严格 GB18030（兼容中文 Excel CSV）。
fn decode_delimited(
    bytes: &[u8],
    chosen: Option<&str>,
) -> Result<(Option<&'static str>, bool, Option<String>), String> {
    let signature = Encoding::for_bom(bytes);
    if let Some(label) = chosen {
        let encoding = encoding_for(label)?;
        let skip = signature
            .filter(|(found, _)| *found == encoding)
            .map_or(0, |(_, len)| len);
        return match encoding.decode_without_bom_handling_and_without_replacement(&bytes[skip..]) {
            Some(content) => Ok((
                Some(canonical_encoding_name(encoding)),
                skip > 0,
                Some(content.into_owned()),
            )),
            None => Err("无法用所选编码读取此表格，请选择其他编码。".into()),
        };
    }

    if let Some((encoding, bom_len)) = signature {
        if let Some(content) =
            encoding.decode_without_bom_handling_and_without_replacement(&bytes[bom_len..])
        {
            return Ok((
                Some(canonical_encoding_name(encoding)),
                true,
                Some(content.into_owned()),
            ));
        }
    }

    if let Some(content) = UTF_8.decode_without_bom_handling_and_without_replacement(bytes) {
        return Ok((Some("UTF-8"), false, Some(content.into_owned())));
    }

    if let Some(content) = GB18030.decode_without_bom_handling_and_without_replacement(bytes) {
        return Ok((Some("GB18030"), false, Some(content.into_owned())));
    }

    Ok((None, false, None))
}


pub(super) fn read_delimited_sheet_file(
    path: &Path,
    format: &'static str,
    chosen_encoding: Option<&str>,
) -> Result<SheetFileData, String> {
    let bytes = read_bytes_limited(path, MAX_SHEET_FILE_BYTES)?;
    let rev = revision(&bytes);
    let (encoding, bom, content) = decode_delimited(&bytes, chosen_encoding)?;
    let Some(text) = content else {
        return Ok(SheetFileData {
            name: basename(path),
            path: display(path),
            format: format.into(),
            editable_mode: "direct".into(),
            encoding: None,
            bom: false,
            revision: rev,
            needs_encoding: true,
            sheets: Vec::new(),
        });
    };

    let delimiter = if format == "tsv" { b'\t' } else { b',' };
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .delimiter(delimiter)
        .from_reader(text.as_bytes());

    let mut cells: Vec<Vec<String>> = Vec::new();
    let mut total_rows = 0usize;
    let mut total_cols = 0usize;
    let mut truncated = false;

    for result in reader.records() {
        let record = result.map_err(|e| format!("解析 {format} 失败：{e}"))?;
        total_rows += 1;
        if record.len() > total_cols {
            total_cols = record.len();
        }
        if cells.len() >= MAX_SHEET_ROWS {
            truncated = true;
            continue;
        }
        if record.len() > MAX_SHEET_COLS {
            truncated = true;
        }
        let row: Vec<String> = record
            .iter()
            .take(MAX_SHEET_COLS)
            .map(|s| s.to_string())
            .collect();
        cells.push(trim_trailing_empty(row));
    }

    let rows = cells.len();
    let cols = total_cols.min(MAX_SHEET_COLS);
    let col_widths = estimate_col_widths(&cells, cols);
    let sheet_name = path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("Sheet1")
        .to_string();

    Ok(SheetFileData {
        name: basename(path),
        path: display(path),
        format: format.into(),
        editable_mode: if truncated { "saveAsOnly" } else { "direct" }.into(),
        encoding,
        bom,
        revision: rev,
        needs_encoding: false,
        sheets: vec![SheetData {
            name: sheet_name,
            rows,
            cols,
            total_rows,
            total_cols,
            truncated,
            cells,
            formulas: BTreeMap::new(),
            merges: Vec::new(),
            col_widths,
        }],
    })
}

pub(super) fn serialize_delimited_bytes(
    sheet: &SheetSnapshotInput,
    target_format: &str,
    encoding: &str,
    bom: bool,
) -> Result<Vec<u8>, String> {
    let delimiter = if target_format == "tsv" { b'\t' } else { b',' };
    let mut writer = csv::WriterBuilder::new()
        .delimiter(delimiter)
        .flexible(true)
        .terminator(csv::Terminator::CRLF)
        .from_writer(Vec::new());

    for row in &sheet.cells {
        writer
            .write_record(row)
            .map_err(|e| format!("序列化 {target_format} 失败：{e}"))?;
    }
    let utf8_bytes = writer
        .into_inner()
        .map_err(|e| format!("完成 {target_format} 写入失败：{e}"))?;
    let utf8_str = String::from_utf8(utf8_bytes).map_err(|e| e.to_string())?;
    encode_text(&utf8_str, encoding, bom)
}

