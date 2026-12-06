use calamine::{open_workbook_auto_from_rs, Data, Reader};
use std::{
    collections::BTreeMap,
    io::Cursor,
    path::Path,
};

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


fn read_xlsx_extra_metadata(
    bytes: &[u8],
) -> BTreeMap<String, (Vec<SheetMerge>, BTreeMap<usize, u32>)> {
    let mut result = BTreeMap::new();
    let Ok(book) = umya_spreadsheet::reader::xlsx::read_reader(Cursor::new(bytes), true) else {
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

