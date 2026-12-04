use calamine::{open_workbook_auto, Data, Reader};
use encoding_rs::{Encoding, GB18030, UTF_16BE, UTF_16LE, UTF_8};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File},
    io::{self, Cursor, Read},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use crate::{
    document_extension, document_kind_for_path, explorer::DocumentKind,
    files::atomic_write_checked, AllowedFiles,
};

const MAX_SHEET_FILE_BYTES: usize = 64 * 1024 * 1024;
const MAX_SHEET_ROWS: usize = 50_000;
const MAX_SHEET_COLS: usize = 512;
const DEFAULT_COL_WIDTH_PX: u32 = 120;

#[derive(Default)]
pub struct SheetFiles {
    destinations: Mutex<HashSet<PathBuf>>,
    writes: Arc<Mutex<()>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SheetMerge {
    pub start_row: usize,
    pub start_col: usize,
    pub end_row: usize,
    pub end_col: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetData {
    pub name: String,
    pub rows: usize,
    pub cols: usize,
    pub total_rows: usize,
    pub total_cols: usize,
    pub truncated: bool,
    pub cells: Vec<Vec<String>>,
    pub formulas: BTreeMap<String, String>,
    pub merges: Vec<SheetMerge>,
    pub col_widths: Vec<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetFileData {
    pub name: String,
    pub path: String,
    pub format: String,
    pub editable_mode: String,
    pub encoding: Option<&'static str>,
    pub bom: bool,
    pub revision: String,
    pub needs_encoding: bool,
    pub sheets: Vec<SheetData>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetDestination {
    pub path: String,
    pub format: String,
    pub revision: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SheetPatch {
    #[serde(rename_all = "camelCase")]
    SetCell {
        sheet_index: usize,
        row: usize,
        col: usize,
        value: String,
    },
    #[serde(rename_all = "camelCase")]
    InsertRow { sheet_index: usize, row: usize },
    #[serde(rename_all = "camelCase")]
    DeleteRow { sheet_index: usize, row: usize },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetSnapshotInput {
    pub name: String,
    pub cells: Vec<Vec<String>>,
    #[serde(default)]
    pub merges: Vec<SheetMerge>,
    #[serde(default)]
    pub col_widths: Vec<u32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSheetRequest {
    pub path: String,
    pub expected_revision: Option<String>,
    pub source_path: Option<String>,
    pub source_format: String,
    pub target_format: String,
    pub encoding: Option<String>,
    #[serde(default)]
    pub bom: bool,
    #[serde(default)]
    pub active_sheet_index: usize,
    #[serde(default)]
    pub patches: Vec<SheetPatch>,
    #[serde(default)]
    pub sheets: Vec<SheetSnapshotInput>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSheet {
    pub path: String,
    pub name: String,
    pub format: String,
    pub editable_mode: String,
    pub encoding: Option<&'static str>,
    pub bom: bool,
    pub revision: String,
}

fn display(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn basename(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

fn revision(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn read_bytes_limited(path: &Path, limit: usize) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|e| format!("无法打开表格文件：{e}"))?;
    let mut bytes = Vec::new();
    file.take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取表格文件失败：{e}"))?;
    if bytes.len() > limit {
        return Err("表格文件超过 64 MiB 限制，暂不支持直接打开。".into());
    }
    Ok(bytes)
}

fn current_revision(path: &Path) -> Result<Option<String>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => read_bytes_limited(path, MAX_SHEET_FILE_BYTES)
            .map(|bytes| Some(revision(&bytes))),
        Ok(_) => Err("目标路径不是普通文件".into()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.to_string()),
    }
}

fn verify_revision(path: &Path, expected: Option<&str>) -> Result<(), String> {
    if current_revision(path)?.as_deref() == expected {
        Ok(())
    } else {
        Err("保存冲突：磁盘文件已被外部修改或移除。请使用“另存为”保留当前编辑。".into())
    }
}

fn authorized_sheet_path(path: &str, files: &AllowedFiles) -> Result<PathBuf, String> {
    let canonical = PathBuf::from(path)
        .canonicalize()
        .map_err(|e| format!("无法访问表格文件：{e}"))?;
    if !files
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .contains(&canonical)
    {
        return Err("表格文件未经打开操作授权".into());
    }
    if document_kind_for_path(&canonical) != Some(DocumentKind::Sheet) {
        return Err("请选择支持的表格文件".into());
    }
    Ok(canonical)
}

fn sheet_format(path: &Path) -> Result<&'static str, String> {
    match document_extension(path) {
        Some(ext @ ("xlsx" | "xlsm" | "xls" | "ods" | "csv" | "tsv")) => Ok(ext),
        _ => Err("不支持的表格文件格式".into()),
    }
}

fn writable_format(path: &Path) -> Result<&'static str, String> {
    match document_extension(path) {
        Some(ext @ ("xlsx" | "csv" | "tsv")) => Ok(ext),
        _ => Err("仅支持保存为 .xlsx、.csv 或 .tsv 格式".into()),
    }
}

fn encoding_for(label: &str) -> Result<&'static Encoding, String> {
    match label {
        "UTF-8" | "UTF-16LE" | "UTF-16BE" | "GB18030" | "Big5" | "windows-1252" => {
            Encoding::for_label(label.as_bytes()).ok_or_else(|| "无法识别该编码".into())
        }
        _ => Err("请选择支持的文件编码".into()),
    }
}

fn canonical_encoding_name(encoding: &'static Encoding) -> &'static str {
    if encoding == GB18030 {
        "GB18030"
    } else {
        encoding.name()
    }
}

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

fn encode_delimited(content: &str, label: &str, bom: bool) -> Result<Vec<u8>, String> {
    let encoding = encoding_for(label)?;
    if encoding == UTF_16LE || encoding == UTF_16BE {
        let mut bytes = Vec::new();
        let little = encoding == UTF_16LE;
        if bom {
            bytes.extend(if little { [0xff, 0xfe] } else { [0xfe, 0xff] });
        }
        for unit in content.encode_utf16() {
            bytes.extend(if little {
                unit.to_le_bytes()
            } else {
                unit.to_be_bytes()
            });
        }
        return Ok(bytes);
    }
    let (encoded, _, errors) = encoding.encode(content);
    if errors {
        return Err(format!(
            "部分字符无法用 {label} 保存。请先切换为 UTF-8 或另存为 .xlsx。"
        ));
    }
    if bom && encoding == UTF_8 {
        let mut bytes = vec![0xef, 0xbb, 0xbf];
        bytes.extend_from_slice(&encoded);
        return Ok(bytes);
    }
    Ok(encoded.into_owned())
}

fn trim_trailing_empty(mut row: Vec<String>) -> Vec<String> {
    while row.last().is_some_and(|cell| cell.is_empty()) {
        row.pop();
    }
    row
}

fn estimate_col_widths(cells: &[Vec<String>], cols: usize) -> Vec<u32> {
    let mut widths = vec![DEFAULT_COL_WIDTH_PX; cols];
    for row in cells.iter().take(200) {
        for (c, value) in row.iter().enumerate().take(cols) {
            if value.is_empty() {
                continue;
            }
            let visual: f32 = value
                .chars()
                .map(|ch| if (ch as u32) > 255 { 1.8 } else { 1.0 })
                .sum();
            let px = (visual * 8.0 + 26.0).round().clamp(88.0, 320.0) as u32;
            if px > widths[c] {
                widths[c] = px;
            }
        }
    }
    widths
}

fn format_cell_data(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(s) => s.clone(),
        Data::Int(v) => v.to_string(),
        Data::Float(v) => {
            if v.is_finite() && v.fract() == 0.0 && v.abs() < 1e15 {
                format!("{:.0}", v)
            } else {
                v.to_string()
            }
        }
        Data::Bool(b) => {
            if *b {
                "TRUE".into()
            } else {
                "FALSE".into()
            }
        }
        Data::DateTime(dt) => dt.to_string(),
        Data::DateTimeIso(s) | Data::DurationIso(s) => s.clone(),
        Data::Error(err) => format!("{err}"),
    }
}

fn parse_col_letters(letters: &str) -> Option<usize> {
    if letters.is_empty() {
        return None;
    }
    let mut col: usize = 0;
    for ch in letters.chars() {
        let upper = ch.to_ascii_uppercase();
        if !upper.is_ascii_uppercase() {
            return None;
        }
        col = col.checked_mul(26)?.checked_add((upper as usize) - ('A' as usize) + 1)?;
    }
    col.checked_sub(1)
}

fn parse_a1_coord(coord: &str) -> Option<(usize, usize)> {
    let clean = coord.trim().trim_start_matches('$');
    let mut letters = String::new();
    let mut digits = String::new();
    let mut in_digits = false;
    for ch in clean.chars() {
        if ch == '$' {
            continue;
        }
        if !in_digits && ch.is_ascii_alphabetic() {
            letters.push(ch);
        } else if ch.is_ascii_digit() {
            in_digits = true;
            digits.push(ch);
        } else {
            return None;
        }
    }
    let col = parse_col_letters(&letters)?;
    let row = digits.parse::<usize>().ok()?.checked_sub(1)?;
    Some((row, col))
}

fn parse_a1_range(range_str: &str) -> Option<SheetMerge> {
    let (start_s, end_s) = range_str.split_once(':')?;
    let (sr, sc) = parse_a1_coord(start_s)?;
    let (er, ec) = parse_a1_coord(end_s)?;
    Some(SheetMerge {
        start_row: sr.min(er),
        start_col: sc.min(ec),
        end_row: sr.max(er),
        end_col: sc.max(ec),
    })
}

fn column_index_to_letters(col: usize) -> String {
    let mut n = col + 1;
    let mut chars = Vec::new();
    while n > 0 {
        let rem = (n - 1) % 26;
        chars.push((b'A' + rem as u8) as char);
        n = (n - 1) / 26;
    }
    chars.into_iter().rev().collect()
}

fn read_delimited_sheet_file(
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

fn read_xlsx_extra_metadata(
    path: &Path,
) -> BTreeMap<String, (Vec<SheetMerge>, BTreeMap<usize, u32>)> {
    let mut result = BTreeMap::new();
    let Ok(book) = umya_spreadsheet::reader::xlsx::read(path) else {
        return result;
    };
    for sheet in book.sheet_collection() {
        let name = sheet.name().to_string();
        let merges: Vec<SheetMerge> = sheet
            .merge_cells()
            .iter()
            .filter_map(|range| parse_a1_range(&range.range()))
            .filter(|m| m.end_row < MAX_SHEET_ROWS && m.end_col < MAX_SHEET_COLS)
            .collect();
        let mut widths = BTreeMap::new();
        for dim in sheet.column_dimensions() {
            let w_chars = dim.width();
            if w_chars > 0.0 {
                let px = (w_chars * 8.0 + 16.0).round().clamp(48.0, 480.0) as u32;
                let col_idx = dim.col_num().saturating_sub(1) as usize;
                if col_idx < MAX_SHEET_COLS {
                    widths.insert(col_idx, px);
                }
            }
        }
        result.insert(name, (merges, widths));
    }
    result
}

fn read_workbook_sheet_file(path: &Path, format: &'static str) -> Result<SheetFileData, String> {
    let bytes = read_bytes_limited(path, MAX_SHEET_FILE_BYTES)?;
    let rev = revision(&bytes);
    let mut workbook = open_workbook_auto(path)
        .map_err(|e| format!("无法解析 {} 表格：{e}", format.to_ascii_uppercase()))?;

    let extra_meta = if format == "xlsx" || format == "xlsm" {
        read_xlsx_extra_metadata(path)
    } else {
        BTreeMap::new()
    };

    let sheet_names = workbook.sheet_names().to_vec();
    let mut sheets = Vec::with_capacity(sheet_names.len().max(1));
    let mut any_truncated = false;

    for sheet_name in sheet_names {
        let range = workbook
            .worksheet_range(&sheet_name)
            .map_err(|e| format!("读取工作表 “{sheet_name}” 失败：{e}"))?;

        let (start_r, start_c) = range.start().map(|(r, c)| (r as usize, c as usize)).unwrap_or((0, 0));
        let (height, width) = range.get_size();
        let total_rows = if height == 0 { 0 } else { start_r + height };
        let total_cols = if width == 0 { 0 } else { start_c + width };
        let truncated = total_rows > MAX_SHEET_ROWS || total_cols > MAX_SHEET_COLS;
        if truncated {
            any_truncated = true;
        }

        let loaded_rows = total_rows.min(MAX_SHEET_ROWS);
        let loaded_cols = total_cols.min(MAX_SHEET_COLS);
        let mut cells: Vec<Vec<String>> = vec![Vec::new(); loaded_rows];

        for (rel_r, row_data) in range.rows().enumerate() {
            let abs_r = start_r + rel_r;
            if abs_r >= MAX_SHEET_ROWS {
                break;
            }
            let mut row_vec = vec![String::new(); start_c.min(MAX_SHEET_COLS)];
            for (rel_c, cell) in row_data.iter().enumerate() {
                let abs_c = start_c + rel_c;
                if abs_c >= MAX_SHEET_COLS {
                    break;
                }
                row_vec.push(format_cell_data(cell));
            }
            cells[abs_r] = trim_trailing_empty(row_vec);
        }

        let mut formulas = BTreeMap::new();
        if let Ok(formula_range) = workbook.worksheet_formula(&sheet_name) {
            let (f_sr, f_sc) = formula_range
                .start()
                .map(|(r, c)| (r as usize, c as usize))
                .unwrap_or((0, 0));
            for (rel_r, row_data) in formula_range.rows().enumerate() {
                let abs_r = f_sr + rel_r;
                if abs_r >= MAX_SHEET_ROWS {
                    break;
                }
                for (rel_c, formula) in row_data.iter().enumerate() {
                    let abs_c = f_sc + rel_c;
                    if abs_c >= MAX_SHEET_COLS {
                        break;
                    }
                    if !formula.is_empty() {
                        let normalized = if formula.starts_with('=') {
                            formula.clone()
                        } else {
                            format!("={formula}")
                        };
                        formulas.insert(format!("{abs_r}:{abs_c}"), normalized);
                    }
                }
            }
        }

        let mut col_widths = estimate_col_widths(&cells, loaded_cols);
        let mut merges = Vec::new();
        if let Some((sheet_merges, explicit_widths)) = extra_meta.get(&sheet_name) {
            merges = sheet_merges.clone();
            for (&c, &px) in explicit_widths {
                if c < col_widths.len() {
                    col_widths[c] = px;
                }
            }
        }

        sheets.push(SheetData {
            name: sheet_name,
            rows: loaded_rows,
            cols: loaded_cols,
            total_rows,
            total_cols,
            truncated,
            cells,
            formulas,
            merges,
            col_widths,
        });
    }

    if sheets.is_empty() {
        sheets.push(SheetData {
            name: "Sheet1".into(),
            rows: 0,
            cols: 0,
            total_rows: 0,
            total_cols: 0,
            truncated: false,
            cells: Vec::new(),
            formulas: BTreeMap::new(),
            merges: Vec::new(),
            col_widths: Vec::new(),
        });
    }

    let editable_mode = if format == "xlsx" && !any_truncated {
        "direct"
    } else {
        "saveAsOnly"
    };

    Ok(SheetFileData {
        name: basename(path),
        path: display(path),
        format: format.into(),
        editable_mode: editable_mode.into(),
        encoding: None,
        bom: false,
        revision: rev,
        needs_encoding: false,
        sheets,
    })
}

pub fn read_sheet_file(path: &Path, encoding: Option<&str>) -> Result<SheetFileData, String> {
    let format = sheet_format(path)?;
    match format {
        "csv" | "tsv" => read_delimited_sheet_file(path, format, encoding),
        _ => read_workbook_sheet_file(path, format),
    }
}

fn should_write_as_number(value: &str) -> Option<f64> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed != value {
        return None;
    }
    let unsigned = trimmed.strip_prefix('-').unwrap_or(trimmed);
    // 保留带前导零的编号/邮编（如 "00123"）为纯文本，不转为数字
    if unsigned.len() > 1 && unsigned.starts_with('0') && !unsigned.starts_with("0.") {
        return None;
    }
    let parsed = trimmed.parse::<f64>().ok()?;
    parsed.is_finite().then_some(parsed)
}

fn write_cell_value_smart(cell: &mut umya_spreadsheet::Cell, value: &str) {
    // 覆盖已有公式为纯值（若原格有公式）
    cell.set_formula("");
    if value.is_empty() {
        cell.set_value("");
    } else if value.eq_ignore_ascii_case("true") {
        cell.set_value_bool(true);
    } else if value.eq_ignore_ascii_case("false") {
        cell.set_value_bool(false);
    } else if let Some(number) = should_write_as_number(value) {
        cell.set_value_number(number);
    } else {
        cell.set_value_string(value);
    }
}

fn apply_patches_to_book(
    book: &mut umya_spreadsheet::Workbook,
    patches: &[SheetPatch],
) -> Result<(), String> {
    for patch in patches {
        match patch {
            SheetPatch::SetCell {
                sheet_index,
                row,
                col,
                value,
            } => {
                let sheet = book
                    .sheet_mut(*sheet_index)
                    .map_err(|_| format!("找不到索引为 {sheet_index} 的工作表"))?;
                let coord = ((*col + 1) as u32, (*row + 1) as u32);
                let cell = sheet.cell_mut(coord);
                write_cell_value_smart(cell, value);
            }
            SheetPatch::InsertRow { sheet_index, row } => {
                let sheet_name = book
                    .sheet(*sheet_index)
                    .map_err(|_| format!("找不到索引为 {sheet_index} 的工作表"))?
                    .name()
                    .to_string();
                book.insert_new_row(&sheet_name, (*row + 1) as u32, 1);
            }
            SheetPatch::DeleteRow { sheet_index, row } => {
                let sheet_name = book
                    .sheet(*sheet_index)
                    .map_err(|_| format!("找不到索引为 {sheet_index} 的工作表"))?
                    .name()
                    .to_string();
                book.remove_row(&sheet_name, (*row + 1) as u32, 1);
            }
        }
    }
    Ok(())
}

fn build_xlsx_from_snapshot(sheets: &[SheetSnapshotInput]) -> Result<Vec<u8>, String> {
    let mut book = umya_spreadsheet::new_file();
    if sheets.is_empty() {
        let mut cursor = Cursor::new(Vec::new());
        umya_spreadsheet::writer::xlsx::write_writer(&book, &mut cursor)
            .map_err(|e| format!("生成 .xlsx 失败：{e}"))?;
        return Ok(cursor.into_inner());
    }

    let mut used_names = HashSet::new();
    for (idx, snapshot) in sheets.iter().enumerate() {
        let mut name = snapshot
            .name
            .chars()
            .filter(|ch| !matches!(ch, '\\' | '/' | '?' | '*' | '[' | ']' | ':'))
            .take(31)
            .collect::<String>();
        if name.trim().is_empty() {
            name = format!("Sheet{}", idx + 1);
        }
        let base = name.clone();
        let mut suffix = 2usize;
        while !used_names.insert(name.to_lowercase()) {
            let tail = format!("_{suffix}");
            name = format!(
                "{}{}",
                base.chars().take(31 - tail.len()).collect::<String>(),
                tail
            );
            suffix += 1;
        }

        let sheet = if idx == 0 {
            let first = book.sheet_mut(0).map_err(|_| "初始化工作簿失败")?;
            first.set_name(name);
            first
        } else {
            book.new_sheet(name)
                .map_err(|e| format!("创建工作表失败：{e}"))?
        };

        for (r, row) in snapshot.cells.iter().enumerate() {
            for (c, value) in row.iter().enumerate() {
                if value.is_empty() {
                    continue;
                }
                let cell = sheet.cell_mut(((c + 1) as u32, (r + 1) as u32));
                write_cell_value_smart(cell, value);
            }
        }

        for merge in &snapshot.merges {
            let range = format!(
                "{}{}:{}{}",
                column_index_to_letters(merge.start_col),
                merge.start_row + 1,
                column_index_to_letters(merge.end_col),
                merge.end_row + 1
            );
            sheet.add_merge_cells(range);
        }

        for (c, &px) in snapshot.col_widths.iter().enumerate() {
            if px > 0 && px != DEFAULT_COL_WIDTH_PX {
                let width_chars = ((px as f64) - 16.0).max(32.0) / 8.0;
                sheet
                    .column_dimension_mut(&column_index_to_letters(c))
                    .set_width(width_chars);
            }
        }
    }

    let mut cursor = Cursor::new(Vec::new());
    umya_spreadsheet::writer::xlsx::write_writer(&book, &mut cursor)
        .map_err(|e| format!("生成 .xlsx 失败：{e}"))?;
    Ok(cursor.into_inner())
}

fn serialize_delimited_bytes(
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
    encode_delimited(&utf8_str, encoding, bom)
}

fn write_sheet_file(
    target: &Path,
    source: Option<&Path>,
    request: &SaveSheetRequest,
) -> Result<SavedSheet, String> {
    let target_format = writable_format(target)?;
    if target_format != request.target_format {
        return Err("目标文件扩展名与保存格式不匹配".into());
    }
    verify_revision(target, request.expected_revision.as_deref())?;

    let (bytes, saved_encoding, saved_bom) = match target_format {
        "xlsx" => {
            let bytes = if request.source_format == "xlsx" {
                let src = source.ok_or("缺少原 .xlsx 文件路径，无法执行增量写回")?;
                let mut book = umya_spreadsheet::reader::xlsx::read(src)
                    .map_err(|e| format!("读取原 .xlsx 文件失败：{e}"))?;
                apply_patches_to_book(&mut book, &request.patches)?;
                let mut cursor = Cursor::new(Vec::new());
                umya_spreadsheet::writer::xlsx::write_writer(&book, &mut cursor)
                    .map_err(|e| format!("生成 .xlsx 字节失败：{e}"))?;
                cursor.into_inner()
            } else {
                build_xlsx_from_snapshot(&request.sheets)?
            };
            (bytes, None, false)
        }
        "csv" | "tsv" => {
            let sheet = request
                .sheets
                .get(request.active_sheet_index)
                .or_else(|| request.sheets.first())
                .ok_or("没有可保存的工作表内容")?;
            let label = request.encoding.as_deref().unwrap_or("UTF-8");
            let enc_name = canonical_encoding_name(encoding_for(label)?);
            let bytes = serialize_delimited_bytes(sheet, target_format, enc_name, request.bom)?;
            (bytes, Some(enc_name), request.bom)
        }
        _ => return Err("不支持保存为此表格格式".into()),
    };

    if bytes.len() > MAX_SHEET_FILE_BYTES {
        return Err("表格超过 64 MiB 限制，修改仍未保存。".into());
    }

    atomic_write_checked(target, &bytes, || {
        verify_revision(target, request.expected_revision.as_deref())
    })?;

    Ok(SavedSheet {
        path: display(target),
        name: basename(target),
        format: target_format.into(),
        editable_mode: "direct".into(),
        encoding: saved_encoding,
        bom: saved_bom,
        revision: revision(&bytes),
    })
}

#[tauri::command]
pub async fn read_sheet(
    path: String,
    encoding: Option<String>,
    files: tauri::State<'_, AllowedFiles>,
) -> Result<SheetFileData, String> {
    let canonical = authorized_sheet_path(&path, &files)?;
    tauri::async_runtime::spawn_blocking(move || read_sheet_file(&canonical, encoding.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn choose_sheet_destination(
    name: String,
    format: String,
    state: tauri::State<'_, SheetFiles>,
) -> Result<Option<SheetDestination>, String> {
    let default_ext = match format.as_str() {
        "csv" => "csv",
        "tsv" => "tsv",
        _ => "xlsx",
    };
    let stem = Path::new(&name)
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("未命名表格");
    let suggested = format!("{stem}.{default_ext}");

    let target = tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new()
            .set_title("保存表格")
            .set_file_name(suggested);
        dialog = match default_ext {
            "csv" => dialog
                .add_filter("CSV 表格 (*.csv)", &["csv"])
                .add_filter("Excel 工作簿 (*.xlsx)", &["xlsx"])
                .add_filter("TSV 表格 (*.tsv)", &["tsv"]),
            "tsv" => dialog
                .add_filter("TSV 表格 (*.tsv)", &["tsv"])
                .add_filter("CSV 表格 (*.csv)", &["csv"])
                .add_filter("Excel 工作簿 (*.xlsx)", &["xlsx"]),
            _ => dialog
                .add_filter("Excel 工作簿 (*.xlsx)", &["xlsx"])
                .add_filter("CSV 表格 (*.csv)", &["csv"])
                .add_filter("TSV 表格 (*.tsv)", &["tsv"]),
        };
        let Some(mut path) = dialog.save_file() else {
            return Ok::<_, String>(None);
        };
        if path.extension().is_none() {
            path.set_extension(default_ext);
        }
        let target_format = writable_format(&path)?;
        let canonical = if path.exists() {
            path.canonicalize().map_err(|e| e.to_string())?
        } else {
            path.parent()
                .ok_or("保存目录无效")?
                .canonicalize()
                .map_err(|e| e.to_string())?
                .join(path.file_name().ok_or("文件名无效")?)
        };
        writable_format(&canonical)?;
        let rev = current_revision(&canonical)?;
        Ok(Some((canonical, target_format.to_string(), rev)))
    })
    .await
    .map_err(|e| e.to_string())??;

    let Some((path, format, rev)) = target else {
        return Ok(None);
    };
    state
        .destinations
        .lock()
        .map_err(|e| e.to_string())?
        .insert(path.clone());
    Ok(Some(SheetDestination {
        path: display(&path),
        format,
        revision: rev,
    }))
}

#[tauri::command]
pub async fn save_sheet(
    request: SaveSheetRequest,
    files: tauri::State<'_, AllowedFiles>,
    state: tauri::State<'_, SheetFiles>,
) -> Result<SavedSheet, String> {
    let target = PathBuf::from(&request.path);
    writable_format(&target)?;

    let picked = state
        .destinations
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&target);
    if !picked
        && !files
            .0
            .lock()
            .map_err(|e| e.to_string())?
            .contains(&target)
    {
        return Err("请在保存对话框中选择目标表格文件".into());
    }

    let source = request.source_path.as_deref().map(PathBuf::from);
    if let Some(ref src) = source {
        sheet_format(src)?;
        if !files.0.lock().map_err(|e| e.to_string())?.contains(src) {
            return Err("原始表格未经打开操作授权".into());
        }
    }

    let writes = state.writes.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || {
        let _guard = writes.lock().map_err(|e| e.to_string())?;
        write_sheet_file(&target, source.as_deref(), &request)
    })
    .await
    .map_err(|e| e.to_string())??;

    files
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .insert(PathBuf::from(&saved.path));
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TestDir(PathBuf);
    impl TestDir {
        fn new() -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let path =
                std::env::temp_dir().join(format!("pdfreader-sheet-{}-{n}", std::process::id()));
            fs::create_dir_all(&path).unwrap();
            Self(path.canonicalize().unwrap())
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn csv_utf8_bom_and_gb18030_roundtrip() {
        let dir = TestDir::new();
        // UTF-8 BOM CSV
        let utf8_path = dir.0.join("report.csv");
        let utf8_content = "\u{feff}名称,数值,备注\r\n样本A,12.5,\"含,逗号\"\r\n";
        fs::write(&utf8_path, utf8_content.as_bytes()).unwrap();
        let loaded = read_sheet_file(&utf8_path, None).unwrap();
        assert_eq!(loaded.format, "csv");
        assert_eq!(loaded.editable_mode, "direct");
        assert_eq!(loaded.encoding, Some("UTF-8"));
        assert!(loaded.bom);
        assert_eq!(loaded.sheets[0].cells[0], vec!["名称", "数值", "备注"]);
        assert_eq!(loaded.sheets[0].cells[1], vec!["样本A", "12.5", "含,逗号"]);

        // GB18030 CSV 自动识别
        let gb_path = dir.0.join("chinese_gbk.csv");
        let (encoded, _, had_err) = GB18030.encode("实验组,准确率\r\n基线模型,92.3%\r\n");
        assert!(!had_err);
        fs::write(&gb_path, &encoded).unwrap();
        let gb_loaded = read_sheet_file(&gb_path, None).unwrap();
        assert_eq!(gb_loaded.encoding, Some("GB18030"));
        assert!(!gb_loaded.bom);
        assert_eq!(gb_loaded.sheets[0].cells[0], vec!["实验组", "准确率"]);
        assert_eq!(gb_loaded.sheets[0].cells[1], vec!["基线模型", "92.3%"]);

        // 修改并原地保存 GB18030 CSV
        let mut updated_cells = gb_loaded.sheets[0].cells.clone();
        updated_cells[1][1] = "95.6%".into();
        let req = SaveSheetRequest {
            path: display(&gb_path),
            expected_revision: Some(gb_loaded.revision.clone()),
            source_path: Some(display(&gb_path)),
            source_format: "csv".into(),
            target_format: "csv".into(),
            encoding: Some("GB18030".into()),
            bom: false,
            active_sheet_index: 0,
            patches: vec![],
            sheets: vec![SheetSnapshotInput {
                name: "chinese_gbk".into(),
                cells: updated_cells,
                merges: vec![],
                col_widths: vec![],
            }],
        };
        let saved = write_sheet_file(&gb_path, Some(&gb_path), &req).unwrap();
        assert_eq!(saved.encoding, Some("GB18030"));
        let reloaded = read_sheet_file(&gb_path, None).unwrap();
        assert_eq!(reloaded.sheets[0].cells[1][1], "95.6%");
    }

    #[test]
    fn xlsx_incremental_save_preserves_styles_merges_and_multi_sheets() {
        let dir = TestDir::new();
        let xlsx_path = dir.0.join("experiment.xlsx");

        // 构造含样式、合并单元格、公式和双工作表的 .xlsx
        let mut book = umya_spreadsheet::new_file();
        {
            let sheet1 = book.sheet_mut(0).unwrap();
            sheet1.set_name("结果汇总");
            sheet1.cell_mut((1, 1)).set_value("指标");
            sheet1.cell_mut((2, 1)).set_value("得分");
            sheet1.cell_mut((1, 2)).set_value("F1");
            sheet1.cell_mut((2, 2)).set_value_number(88.5);
            sheet1.cell_mut((1, 3)).set_value("合计");
            sheet1.cell_mut((2, 3)).set_formula("SUM(B2:B2)");
            sheet1.style_mut((1, 1)).font_mut().set_bold(true);
            sheet1.add_merge_cells("A5:B5");
            sheet1.cell_mut((1, 5)).set_value("合并备注");
            sheet1.column_dimension_mut("A").set_width(22.0);
        }
        {
            let sheet2 = book.new_sheet("原始日志").unwrap();
            sheet2.cell_mut((1, 1)).set_value("保留工作表");
        }
        umya_spreadsheet::writer::xlsx::write(&book, &xlsx_path).unwrap();

        let loaded = read_sheet_file(&xlsx_path, None).unwrap();
        assert_eq!(loaded.format, "xlsx");
        assert_eq!(loaded.editable_mode, "direct");
        assert_eq!(loaded.sheets.len(), 2);
        assert_eq!(loaded.sheets[0].name, "结果汇总");
        assert_eq!(loaded.sheets[1].name, "原始日志");
        assert_eq!(loaded.sheets[0].cells[1][1], "88.5");
        assert_eq!(
            loaded.sheets[0].formulas.get("2:1").map(|s| s.as_str()),
            Some("=SUM(B2:B2)")
        );
        assert!(loaded.sheets[0].merges.contains(&SheetMerge {
            start_row: 4,
            start_col: 0,
            end_row: 4,
            end_col: 1,
        }));

        // 增量修改单元格 + 末尾追加行 + 保留编号前导零
        let req = SaveSheetRequest {
            path: display(&xlsx_path),
            expected_revision: Some(loaded.revision.clone()),
            source_path: Some(display(&xlsx_path)),
            source_format: "xlsx".into(),
            target_format: "xlsx".into(),
            encoding: None,
            bom: false,
            active_sheet_index: 0,
            patches: vec![
                SheetPatch::SetCell {
                    sheet_index: 0,
                    row: 1,
                    col: 1,
                    value: "91.25".into(),
                },
                SheetPatch::SetCell {
                    sheet_index: 0,
                    row: 3,
                    col: 0,
                    value: "00123".into(),
                },
            ],
            sheets: vec![],
        };
        let saved = write_sheet_file(&xlsx_path, Some(&xlsx_path), &req).unwrap();
        assert_ne!(saved.revision, loaded.revision);

        // 验证重新读取：改值生效，原粗体样式、合并区、公式和第二个 Sheet 全部完好
        let verified_book = umya_spreadsheet::reader::xlsx::read(&xlsx_path).unwrap();
        assert_eq!(verified_book.sheet_collection().len(), 2);
        let s1 = verified_book.sheet(0).unwrap();
        assert!(s1.style((1, 1)).font().unwrap().bold());
        assert_eq!(s1.cell((2, 2)).unwrap().value(), "91.25");
        assert_eq!(s1.cell((1, 4)).unwrap().value(), "00123");
        assert_eq!(s1.cell((2, 3)).unwrap().formula(), "SUM(B2:B2)");
        assert_eq!(s1.merge_cells().len(), 1);
        let s2 = verified_book.sheet(1).unwrap();
        assert_eq!(s2.cell((1, 1)).unwrap().value(), "保留工作表");

        // 冲突检测：用旧 revision 再次写回必须报错且原文件不被破坏
        let conflict_err = write_sheet_file(&xlsx_path, Some(&xlsx_path), &req).unwrap_err();
        assert!(conflict_err.contains("保存冲突"));
    }

    #[test]
    fn readonly_xlsm_cannot_be_overwritten_and_exports_to_xlsx() {
        let dir = TestDir::new();
        let xlsm_path = dir.0.join("macro_book.xlsm");
        let mut book = umya_spreadsheet::new_file();
        book.sheet_mut(0).unwrap().cell_mut((1, 1)).set_value("只读源");
        umya_spreadsheet::writer::xlsx::write(&book, &xlsm_path).unwrap();

        let loaded = read_sheet_file(&xlsm_path, None).unwrap();
        assert_eq!(loaded.format, "xlsm");
        assert_eq!(loaded.editable_mode, "saveAsOnly");
        assert_eq!(loaded.sheets[0].cells[0][0], "只读源");

        // 禁止覆写 .xlsm
        let overwrite_req = SaveSheetRequest {
            path: display(&xlsm_path),
            expected_revision: Some(loaded.revision.clone()),
            source_path: Some(display(&xlsm_path)),
            source_format: "xlsm".into(),
            target_format: "xlsm".into(),
            encoding: None,
            bom: false,
            active_sheet_index: 0,
            patches: vec![],
            sheets: vec![],
        };
        assert!(write_sheet_file(&xlsm_path, Some(&xlsm_path), &overwrite_req).is_err());

        // 另存为新的 .xlsx 副本成功
        let export_path = dir.0.join("macro_copy.xlsx");
        let export_req = SaveSheetRequest {
            path: display(&export_path),
            expected_revision: None,
            source_path: Some(display(&xlsm_path)),
            source_format: "xlsm".into(),
            target_format: "xlsx".into(),
            encoding: None,
            bom: false,
            active_sheet_index: 0,
            patches: vec![],
            sheets: vec![SheetSnapshotInput {
                name: "Sheet1".into(),
                cells: vec![vec!["已导出副本".into()]],
                merges: vec![],
                col_widths: vec![160],
            }],
        };
        let saved = write_sheet_file(&export_path, Some(&xlsm_path), &export_req).unwrap();
        assert_eq!(saved.format, "xlsx");
        assert_eq!(saved.editable_mode, "direct");
        let reloaded = read_sheet_file(&export_path, None).unwrap();
        assert_eq!(reloaded.sheets[0].cells[0][0], "已导出副本");
    }

    #[test]
    fn xlsx_row_insert_delete_and_formula_overwrite_persist() {
        let dir = TestDir::new();
        let path = dir.0.join("rows.xlsx");
        let mut book = umya_spreadsheet::new_file();
        {
            let sheet = book.sheet_mut(0).unwrap();
            sheet.cell_mut((1, 1)).set_value("行1");
            sheet.cell_mut((1, 2)).set_value("行2");
            sheet.cell_mut((2, 2)).set_formula("1+1");
            sheet.cell_mut((1, 3)).set_value("行3");
        }
        umya_spreadsheet::writer::xlsx::write(&book, &path).unwrap();

        let loaded = read_sheet_file(&path, None).unwrap();
        assert_eq!(
            loaded.sheets[0].formulas.get("1:1").map(|s| s.as_str()),
            Some("=1+1")
        );

        // 覆盖公式格为纯值、在第 2 行前插入新行、并删除原最后一行
        let req = SaveSheetRequest {
            path: display(&path),
            expected_revision: Some(loaded.revision.clone()),
            source_path: Some(display(&path)),
            source_format: "xlsx".into(),
            target_format: "xlsx".into(),
            encoding: None,
            bom: false,
            active_sheet_index: 0,
            patches: vec![
                SheetPatch::SetCell {
                    sheet_index: 0,
                    row: 1,
                    col: 1,
                    value: "99".into(),
                },
                SheetPatch::InsertRow {
                    sheet_index: 0,
                    row: 1,
                },
                SheetPatch::SetCell {
                    sheet_index: 0,
                    row: 1,
                    col: 0,
                    value: "插入行".into(),
                },
                SheetPatch::DeleteRow {
                    sheet_index: 0,
                    row: 3,
                },
            ],
            sheets: vec![],
        };
        write_sheet_file(&path, Some(&path), &req).unwrap();

        let verified = umya_spreadsheet::reader::xlsx::read(&path).unwrap();
        let sheet = verified.sheet(0).unwrap();
        assert_eq!(sheet.cell((1, 1)).unwrap().value(), "行1");
        assert_eq!(sheet.cell((1, 2)).unwrap().value(), "插入行");
        assert_eq!(sheet.cell((1, 3)).unwrap().value(), "行2");
        assert_eq!(sheet.cell((2, 3)).unwrap().value(), "99");
        assert!(sheet.cell((2, 3)).unwrap().formula().is_empty());
        assert!(sheet.cell((1, 4)).is_none_or(|c| c.value().is_empty()));
    }

    #[test]
    fn tsv_roundtrip_and_csv_export_to_xlsx() {
        let dir = TestDir::new();
        let tsv_path = dir.0.join("metrics.tsv");
        fs::write(&tsv_path, "模型\t精度\t说明\r\nOurs\t96.4\t\"含\t制表符\"\r\n").unwrap();
        let loaded = read_sheet_file(&tsv_path, None).unwrap();
        assert_eq!(loaded.format, "tsv");
        assert_eq!(loaded.sheets[0].cells[0], vec!["模型", "精度", "说明"]);
        assert_eq!(loaded.sheets[0].cells[1], vec!["Ours", "96.4", "含\t制表符"]);

        // 将 TSV 跨格式导出为 .xlsx
        let xlsx_path = dir.0.join("metrics.xlsx");
        let req = SaveSheetRequest {
            path: display(&xlsx_path),
            expected_revision: None,
            source_path: Some(display(&tsv_path)),
            source_format: "tsv".into(),
            target_format: "xlsx".into(),
            encoding: None,
            bom: false,
            active_sheet_index: 0,
            patches: vec![],
            sheets: vec![SheetSnapshotInput {
                name: "metrics".into(),
                cells: loaded.sheets[0].cells.clone(),
                merges: vec![],
                col_widths: vec![120, 100, 180],
            }],
        };
        let saved = write_sheet_file(&xlsx_path, Some(&tsv_path), &req).unwrap();
        assert_eq!(saved.format, "xlsx");
        let reloaded = read_sheet_file(&xlsx_path, None).unwrap();
        assert_eq!(reloaded.sheets[0].cells[1], vec!["Ours", "96.4", "含\t制表符"]);
    }
}
