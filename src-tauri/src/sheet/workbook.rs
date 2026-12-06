use calamine::{open_workbook_auto_from_rs, Data, Reader};
use quick_xml::{events::Event, Reader as XmlReader};
use std::{
    collections::{BTreeMap, HashMap},
    io::{Cursor, Read},
    path::Path,
};
use zip::ZipArchive;

use super::{
    basename, display, estimate_col_widths, read_bytes_limited, revision, trim_trailing_empty,
    SheetData, SheetFileData, SheetMerge, MAX_SHEET_COLS, MAX_SHEET_FILE_BYTES, MAX_SHEET_ROWS,
};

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


fn xml_attr(e: &quick_xml::events::BytesStart<'_>, target: &str) -> Option<String> {
    for attr in e.attributes().flatten() {
        let key = attr.key.as_ref();
        let local = key.rsplit(':').next().unwrap_or(key);
        if key == target || local == target {
            if let Ok(val) = attr.normalized_value(Default::default()) {
                return Some(val.into_owned());
            }
        }
    }
    None
}

fn read_zip_text(archive: &mut ZipArchive<Cursor<&[u8]>>, name: &str) -> Option<String> {
    let mut entry = archive.by_name(name).ok()?;
    let mut text = String::new();
    entry.read_to_string(&mut text).ok()?;
    Some(text)
}

fn collect_sheet_meta_elem(
    e: &quick_xml::events::BytesStart<'_>,
    merges: &mut Vec<SheetMerge>,
    widths: &mut BTreeMap<usize, u32>,
) {
    match e.local_name().as_ref() {
        "col" => {
            if let (Some(min_s), Some(max_s), Some(w_s)) = (
                xml_attr(e, "min"),
                xml_attr(e, "max"),
                xml_attr(e, "width"),
            ) {
                if let (Ok(min_c), Ok(max_c), Ok(w_chars)) = (
                    min_s.parse::<usize>(),
                    max_s.parse::<usize>(),
                    w_s.parse::<f64>(),
                ) {
                    if w_chars > 0.0 && min_c >= 1 {
                        let px = (w_chars * 8.0 + 16.0).round().clamp(48.0, 480.0) as u32;
                        for col_1 in min_c..=max_c.min(MAX_SHEET_COLS) {
                            widths.insert(col_1 - 1, px);
                        }
                    }
                }
            }
        }
        "mergeCell" => {
            if let Some(ref_str) = xml_attr(e, "ref") {
                if let Some(m) = parse_a1_range(&ref_str) {
                    if m.end_row < MAX_SHEET_ROWS && m.end_col < MAX_SHEET_COLS {
                        merges.push(m);
                    }
                }
            }
        }
        _ => {}
    }
}

/// 轻量流式解析 `.xlsx`/`.xlsm` 内的合并单元格与显式列宽（跳过 `<sheetData>`，避免用 `umya_spreadsheet` 二次解析全表）。
fn read_xlsx_extra_metadata(
    bytes: &[u8],
) -> BTreeMap<String, (Vec<SheetMerge>, BTreeMap<usize, u32>)> {
    let mut result = BTreeMap::new();
    let Ok(mut archive) = ZipArchive::new(Cursor::new(bytes)) else {
        return result;
    };

    // 1. 解析 xl/workbook.xml：sheet name -> r:id
    let mut sheet_rids: Vec<(String, String)> = Vec::new();
    if let Some(wb_xml) = read_zip_text(&mut archive, "xl/workbook.xml") {
        let mut reader = XmlReader::from_str(&wb_xml);
        let mut buf = Vec::new();
        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Empty(e)) | Ok(Event::Start(e)) if e.local_name().as_ref() == "sheet" => {
                    if let (Some(name), Some(rid)) = (xml_attr(&e, "name"), xml_attr(&e, "id")) {
                        sheet_rids.push((name, rid));
                    }
                }
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
            buf.clear();
        }
    }
    if sheet_rids.is_empty() {
        return result;
    }

    // 2. 解析 xl/_rels/workbook.xml.rels：r:id -> worksheet 路径
    let mut rid_to_target: HashMap<String, String> = HashMap::new();
    if let Some(rels_xml) = read_zip_text(&mut archive, "xl/_rels/workbook.xml.rels") {
        let mut reader = XmlReader::from_str(&rels_xml);
        let mut buf = Vec::new();
        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Empty(e)) | Ok(Event::Start(e)) if e.local_name().as_ref() == "Relationship" => {
                    if let (Some(id), Some(target)) = (xml_attr(&e, "Id"), xml_attr(&e, "Target")) {
                        let clean = target.trim_start_matches('/');
                        let full = if clean.starts_with("xl/") {
                            clean.to_string()
                        } else {
                            format!("xl/{}", clean.trim_start_matches("../"))
                        };
                        rid_to_target.insert(id, full);
                    }
                }
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
            buf.clear();
        }
    }

    // 3. 逐表只提取 <col> 与 <mergeCell>，遇到 <sheetData> 整段跳过
    for (name, rid) in sheet_rids {
        let Some(sheet_path) = rid_to_target.get(&rid) else { continue };
        let Some(xml) = read_zip_text(&mut archive, sheet_path) else { continue };
        let mut merges = Vec::new();
        let mut widths = BTreeMap::new();
        let mut reader = XmlReader::from_str(&xml);
        let mut buf = Vec::new();
        let mut skipping_sheet_data = false;

        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(e)) => {
                    if e.local_name().as_ref() == "sheetData" {
                        skipping_sheet_data = true;
                    } else if !skipping_sheet_data {
                        collect_sheet_meta_elem(&e, &mut merges, &mut widths);
                    }
                }
                Ok(Event::End(e)) if e.local_name().as_ref() == "sheetData" => {
                    skipping_sheet_data = false;
                }
                Ok(Event::Empty(e)) if !skipping_sheet_data => {
                    collect_sheet_meta_elem(&e, &mut merges, &mut widths);
                }
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
            buf.clear();
        }
        result.insert(name, (merges, widths));
    }
    result
}

pub(super) fn read_workbook_sheet_file(path: &Path, format: &'static str) -> Result<SheetFileData, String> {
    let bytes = read_bytes_limited(path, MAX_SHEET_FILE_BYTES)?;
    let rev = revision(&bytes);
    let mut workbook = open_workbook_auto_from_rs(Cursor::new(bytes.as_slice()))
        .map_err(|e| format!("无法解析 {} 表格：{e}", format.to_ascii_uppercase()))?;

    let extra_meta = if format == "xlsx" || format == "xlsm" {
        read_xlsx_extra_metadata(&bytes)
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

