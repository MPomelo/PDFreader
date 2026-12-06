use std::{collections::HashSet, io::Cursor};

use super::{SheetPatch, SheetSnapshotInput, DEFAULT_COL_WIDTH_PX};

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

pub(super) fn apply_patches_to_book(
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

pub(super) fn build_xlsx_from_snapshot(sheets: &[SheetSnapshotInput]) -> Result<Vec<u8>, String> {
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

