mod delimited;
mod workbook;
mod xlsx_write;

use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::{self, Cursor},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use crate::{
    core::{
        encoding::{canonical_encoding_name, encoding_for},
        fs::{
            canonicalize_save_target, read_bytes_limited as read_core_bytes_limited, sha256_hex,
        },
    },
    document_extension,
    explorer::DocumentKind,
    files::atomic_write_checked,
    AllowedFiles,
};

use delimited::{read_delimited_sheet_file, serialize_delimited_bytes};
use workbook::read_workbook_sheet_file;
use xlsx_write::{apply_patches_to_book, build_xlsx_from_snapshot};

pub(super) const MAX_SHEET_FILE_BYTES: usize = 64 * 1024 * 1024;
pub(super) const MAX_SHEET_ROWS: usize = 50_000;
pub(super) const MAX_SHEET_COLS: usize = 512;
pub(super) const DEFAULT_COL_WIDTH_PX: u32 = 120;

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

pub(super) fn display(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

pub(super) fn basename(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

pub(super) fn revision(bytes: &[u8]) -> String {
    sha256_hex(bytes)
}

pub(super) fn read_bytes_limited(path: &Path, limit: usize) -> Result<Vec<u8>, String> {
    read_core_bytes_limited(path, limit, "表格文件")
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
    files.authorize_kind(path, DocumentKind::Sheet, "请选择支持的表格文件")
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


pub(super) fn trim_trailing_empty(mut row: Vec<String>) -> Vec<String> {
    while row.last().is_some_and(|cell| cell.is_empty()) {
        row.pop();
    }
    row
}

pub(super) fn estimate_col_widths(cells: &[Vec<String>], cols: usize) -> Vec<u32> {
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


pub fn read_sheet_file(path: &Path, encoding: Option<&str>) -> Result<SheetFileData, String> {
    let format = sheet_format(path)?;
    match format {
        "csv" | "tsv" => read_delimited_sheet_file(path, format, encoding),
        _ => read_workbook_sheet_file(path, format),
    }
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
        let canonical = canonicalize_save_target(&path)?;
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
    use encoding_rs::GB18030;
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
