import { invoke } from '@tauri-apps/api/core';
import type { TextEncoding } from '../text/document';

export type SheetFormat = 'xlsx' | 'xlsm' | 'xls' | 'ods' | 'csv' | 'tsv';
export type SheetEditableMode = 'direct' | 'saveAsOnly';
export type SheetSaveFormat = 'xlsx' | 'csv' | 'tsv';

export interface SheetMerge {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

export interface SheetData {
  name: string;
  rows: number;
  cols: number;
  totalRows: number;
  totalCols: number;
  truncated: boolean;
  cells: string[][];
  formulas: Record<string, string>;
  merges: SheetMerge[];
  colWidths: number[];
}

export interface SheetFileData {
  name: string;
  path: string;
  format: SheetFormat;
  editableMode: SheetEditableMode;
  encoding: TextEncoding | null;
  bom: boolean;
  revision: string;
  needsEncoding: boolean;
  sheets: SheetData[];
}

export type SheetPatch =
  | { kind: 'setCell'; sheetIndex: number; row: number; col: number; value: string }
  | { kind: 'insertRow'; sheetIndex: number; row: number }
  | { kind: 'deleteRow'; sheetIndex: number; row: number };

export interface SheetDestination {
  path: string;
  format: SheetSaveFormat;
  revision: string | null;
}

export interface SavedSheet {
  path: string;
  name: string;
  format: SheetFormat;
  editableMode: SheetEditableMode;
  encoding: TextEncoding | null;
  bom: boolean;
  revision: string;
}

export interface CellCoord {
  row: number;
  col: number;
}

export interface CellRange {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

export interface SheetCellDelta {
  row: number;
  col: number;
  before: string;
  after: string;
  beforeFormula?: string;
}

export type SheetHistoryEntry =
  | { kind: 'cells'; sheetIndex: number; deltas: SheetCellDelta[] }
  | { kind: 'insertRow'; sheetIndex: number; row: number }
  | { kind: 'deleteRow'; sheetIndex: number; row: number; removedCells: string[]; removedFormulas: Record<number, string> };

export interface SheetTab {
  kind: 'sheet';
  id: string;
  name: string;
  path: string;
  format: SheetFormat;
  editableMode: SheetEditableMode;
  encoding: TextEncoding | null;
  bom: boolean;
  revision: string;
  sheets: SheetData[];
  activeSheet: number;
  patches: SheetPatch[];
  /** 已保存版本对应的 patches 长度，用于在撤销回原始状态时精确清除 dirty 标记 */
  savedVersion: number;
  /** 当前历史版本指针（单调步数或版本堆栈索引） */
  version: number;
  dirty?: boolean;
  readonly?: boolean;
  /** 浏览器版 File System Access 句柄（非 Tauri 环境） */
  handle?: FileSystemFileHandle;
  error?: string;
}

export const DEFAULT_COL_WIDTH = 120;
export const MIN_COL_WIDTH = 48;
export const MAX_COL_WIDTH = 480;
export const DEFAULT_ROW_HEIGHT = 28;
export const ROW_HEADER_WIDTH = 50;
export const COL_HEADER_HEIGHT = 28;
export const MIN_VISIBLE_ROWS = 20;
export const MIN_VISIBLE_COLS = 8;

export function sheetFormatFromName(name: string): SheetFormat {
  const ext = name.match(/\.([^.\\/]+)$/)?.[1]?.toLowerCase();
  switch (ext) {
    case 'xlsx':
    case 'xlsm':
    case 'xls':
    case 'ods':
    case 'csv':
    case 'tsv':
      return ext;
    default:
      return 'csv';
  }
}

export function isDelimitedFormat(format: SheetFormat): boolean {
  return format === 'csv' || format === 'tsv';
}

export function formatDisplayName(format: SheetFormat): string {
  return format.toUpperCase();
}

export function cellKey(row: number, col: number): string {
  return `${row}:${col}`;
}

/** 0 -> A, 25 -> Z, 26 -> AA */
export function columnLabel(col: number): string {
  let n = col + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function cellAddress(row: number, col: number): string {
  return `${columnLabel(col)}${row + 1}`;
}

export function normalizeRange(a: CellCoord, b: CellCoord): CellRange {
  return {
    startRow: Math.min(a.row, b.row),
    startCol: Math.min(a.col, b.col),
    endRow: Math.max(a.row, b.row),
    endCol: Math.max(a.col, b.col),
  };
}

export function getCellValue(sheet: SheetData, row: number, col: number): string {
  return sheet.cells[row]?.[col] ?? '';
}

export function getCellFormula(sheet: SheetData, row: number, col: number): string | undefined {
  return sheet.formulas[cellKey(row, col)];
}

export function sheetDisplayRows(sheet: SheetData): number {
  return Math.max(sheet.rows, sheet.cells.length, MIN_VISIBLE_ROWS);
}

export function sheetDisplayCols(sheet: SheetData): number {
  return Math.max(sheet.cols, sheet.colWidths.length, MIN_VISIBLE_COLS);
}

function trimTrailingEmpty(row: string[]): string[] {
  let end = row.length;
  while (end > 0 && row[end - 1] === '') end--;
  return end === row.length ? row : row.slice(0, end);
}

/** 对单个 SheetData 执行不可变更新：批量设置单元格值，并清理对应原公式标记 */
export function applyCellDeltas(
  sheet: SheetData,
  deltas: SheetCellDelta[],
  direction: 'forward' | 'backward',
): SheetData {
  if (!deltas.length) return sheet;
  const cells = sheet.cells.slice();
  const formulas = { ...sheet.formulas };
  let rows = sheet.rows;
  let cols = sheet.cols;

  for (const delta of deltas) {
    const nextValue = direction === 'forward' ? delta.after : delta.before;
    while (cells.length <= delta.row) cells.push([]);
    const rowCopy = cells[delta.row].slice();
    while (rowCopy.length <= delta.col) rowCopy.push('');
    rowCopy[delta.col] = nextValue;
    cells[delta.row] = trimTrailingEmpty(rowCopy);

    if (delta.row + 1 > rows && nextValue !== '') rows = delta.row + 1;
    if (delta.col + 1 > cols && nextValue !== '') cols = delta.col + 1;

    const key = cellKey(delta.row, delta.col);
    if (direction === 'forward') {
      delete formulas[key];
    } else if (delta.beforeFormula !== undefined) {
      formulas[key] = delta.beforeFormula;
    }
  }

  return { ...sheet, rows, cols, cells, formulas };
}

/** 在指定索引插入空行，同步平移公式与合并区域索引 */
export function insertSheetRow(sheet: SheetData, rowIndex: number): SheetData {
  const index = Math.max(0, Math.min(rowIndex, Math.max(sheet.rows, sheet.cells.length)));
  const cells = sheet.cells.slice();
  while (cells.length < index) cells.push([]);
  cells.splice(index, 0, []);

  const formulas: Record<string, string> = {};
  for (const [key, formula] of Object.entries(sheet.formulas)) {
    const [rStr, cStr] = key.split(':');
    const r = Number(rStr);
    const nextRow = r >= index ? r + 1 : r;
    formulas[`${nextRow}:${cStr}`] = formula;
  }

  const merges = sheet.merges.map(merge => {
    if (merge.endRow < index) return merge;
    if (merge.startRow >= index) {
      return { ...merge, startRow: merge.startRow + 1, endRow: merge.endRow + 1 };
    }
    return { ...merge, endRow: merge.endRow + 1 };
  });

  return {
    ...sheet,
    rows: Math.max(sheet.rows, cells.length - 1) + 1,
    totalRows: sheet.truncated ? sheet.totalRows : Math.max(sheet.totalRows, cells.length - 1) + 1,
    cells,
    formulas,
    merges,
  };
}

/** 删除指定行，返回更新后的 SheetData 及被移除的数据（供撤销恢复） */
export function deleteSheetRow(sheet: SheetData, rowIndex: number): {
  sheet: SheetData;
  removedCells: string[];
  removedFormulas: Record<number, string>;
} {
  const maxRow = Math.max(sheet.rows, sheet.cells.length);
  const index = Math.max(0, Math.min(rowIndex, Math.max(0, maxRow - 1)));
  const cells = sheet.cells.slice();
  const removedCells = index < cells.length ? cells.splice(index, 1)[0] ?? [] : [];

  const formulas: Record<string, string> = {};
  const removedFormulas: Record<number, string> = {};
  for (const [key, formula] of Object.entries(sheet.formulas)) {
    const [rStr, cStr] = key.split(':');
    const r = Number(rStr);
    const c = Number(cStr);
    if (r === index) {
      removedFormulas[c] = formula;
    } else if (r > index) {
      formulas[`${r - 1}:${c}`] = formula;
    } else {
      formulas[key] = formula;
    }
  }

  const merges: SheetMerge[] = [];
  for (const merge of sheet.merges) {
    if (merge.endRow < index) {
      merges.push(merge);
    } else if (merge.startRow > index) {
      merges.push({ ...merge, startRow: merge.startRow - 1, endRow: merge.endRow - 1 });
    } else if (merge.startRow === index && merge.endRow === index) {
      // 单行合并被删除
    } else {
      const nextEnd = merge.endRow - 1;
      if (nextEnd >= merge.startRow && (nextEnd > merge.startRow || merge.endCol > merge.startCol)) {
        merges.push({ ...merge, endRow: nextEnd });
      }
    }
  }

  const nextRows = Math.max(0, sheet.rows - 1);
  return {
    sheet: {
      ...sheet,
      rows: nextRows,
      totalRows: sheet.truncated ? sheet.totalRows : Math.max(0, sheet.totalRows - 1),
      cells,
      formulas,
      merges,
    },
    removedCells,
    removedFormulas,
  };
}

/** 恢复被删除的行（用于撤销 deleteRow） */
export function restoreDeletedRow(
  sheet: SheetData,
  rowIndex: number,
  removedCells: string[],
  removedFormulas: Record<number, string>,
): SheetData {
  const inserted = insertSheetRow(sheet, rowIndex);
  const cells = inserted.cells.slice();
  while (cells.length <= rowIndex) cells.push([]);
  cells[rowIndex] = removedCells.slice();
  const formulas = { ...inserted.formulas };
  for (const [cStr, formula] of Object.entries(removedFormulas)) {
    formulas[`${rowIndex}:${cStr}`] = formula;
  }
  return { ...inserted, cells, formulas };
}

/** 将一条历史记录转换为发送给后端的增量 Patch 数组 */
export function historyEntryToPatches(entry: SheetHistoryEntry, direction: 'forward' | 'backward'): SheetPatch[] {
  if (entry.kind === 'cells') {
    return entry.deltas.map(delta => ({
      kind: 'setCell',
      sheetIndex: entry.sheetIndex,
      row: delta.row,
      col: delta.col,
      value: direction === 'forward' ? delta.after : delta.before,
    }));
  }
  if (entry.kind === 'insertRow') {
    return direction === 'forward'
      ? [{ kind: 'insertRow', sheetIndex: entry.sheetIndex, row: entry.row }]
      : [{ kind: 'deleteRow', sheetIndex: entry.sheetIndex, row: entry.row }];
  }
  if (direction === 'forward') {
    return [{ kind: 'deleteRow', sheetIndex: entry.sheetIndex, row: entry.row }];
  }
  const restorePatches: SheetPatch[] = [{ kind: 'insertRow', sheetIndex: entry.sheetIndex, row: entry.row }];
  entry.removedCells.forEach((value, col) => {
    if (value !== '') {
      restorePatches.push({ kind: 'setCell', sheetIndex: entry.sheetIndex, row: entry.row, col, value });
    }
  });
  return restorePatches;
}

/** 独立可测的表格编辑历史栈（同时支持计算自上次保存以来的净增补丁，避免撤销后误覆写原 .xlsx 公式） */
export class SheetHistoryStack {
  private undoStack: SheetHistoryEntry[] = [];
  private redoStack: SheetHistoryEntry[] = [];
  private maxEntries: number;
  private savedDepth = 0;
  /** 当用户撤销跨越保存点时，记录需要反向回滚的条目；重做跨越保存点时再抵消 */
  private rollbackEntries: SheetHistoryEntry[] = [];

  constructor(maxEntries = 200) {
    this.maxEntries = maxEntries;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get isDirty(): boolean {
    return this.rollbackEntries.length > 0 || this.undoStack.length !== this.savedDepth;
  }

  state() {
    return { undo: this.canUndo, redo: this.canRedo };
  }

  push(entry: SheetHistoryEntry) {
    this.undoStack.push(entry);
    this.redoStack.length = 0;
    if (this.undoStack.length > this.maxEntries) {
      const overflow = this.undoStack.length - this.maxEntries;
      this.undoStack.splice(0, overflow);
      if (this.savedDepth >= 0) this.savedDepth = Math.max(0, this.savedDepth - overflow);
    }
  }

  popUndo(): SheetHistoryEntry | undefined {
    const entry = this.undoStack.pop();
    if (!entry) return undefined;
    this.redoStack.push(entry);
    if (this.undoStack.length < this.savedDepth) {
      this.rollbackEntries.push(entry);
      this.savedDepth = this.undoStack.length;
    }
    return entry;
  }

  popRedo(): SheetHistoryEntry | undefined {
    const entry = this.redoStack.pop();
    if (!entry) return undefined;
    this.undoStack.push(entry);
    if (this.rollbackEntries.length > 0 && this.rollbackEntries[this.rollbackEntries.length - 1] === entry) {
      this.rollbackEntries.pop();
      this.savedDepth = this.undoStack.length;
    }
    return entry;
  }

  /** 计算自上次保存以来应当重放到磁盘 .xlsx 的最小有序补丁序列 */
  computePendingPatches(): SheetPatch[] {
    const patches: SheetPatch[] = [];
    for (const entry of this.rollbackEntries) {
      patches.push(...historyEntryToPatches(entry, 'backward'));
    }
    for (let i = this.savedDepth; i < this.undoStack.length; i++) {
      patches.push(...historyEntryToPatches(this.undoStack[i], 'forward'));
    }
    return patches;
  }

  markSaved() {
    this.savedDepth = this.undoStack.length;
    this.rollbackEntries.length = 0;
  }

  clear() {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.savedDepth = 0;
    this.rollbackEntries.length = 0;
  }
}

/** RFC 4180 兼容 CSV/TSV 解析器（供浏览器版打开及单元测试使用） */
export function parseDelimitedText(text: string, delimiter: ',' | '\t'): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i += 1;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
      i += 1;
    } else if (ch === '\r' || ch === '\n') {
      row.push(field);
      field = '';
      rows.push(trimTrailingEmpty(row));
      row = [];
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
    } else {
      field += ch;
      i += 1;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(trimTrailingEmpty(row));
  }
  return rows;
}

export function serializeDelimited(rows: string[][], delimiter: ',' | '\t'): string {
  const needsQuote = (value: string) =>
    value.includes(delimiter) || value.includes('"') || value.includes('\n') || value.includes('\r');
  return rows.map(row =>
    row.map(cell => (needsQuote(cell) ? `"${cell.replace(/"/g, '""')}"` : cell)).join(delimiter),
  ).join('\r\n');
}

export function rangeToMatrix(sheet: SheetData, range: CellRange): string[][] {
  const matrix: string[][] = [];
  for (let r = range.startRow; r <= range.endRow; r++) {
    const row: string[] = [];
    for (let c = range.startCol; c <= range.endCol; c++) {
      row.push(getCellValue(sheet, r, c));
    }
    matrix.push(row);
  }
  return matrix;
}

export function serializeRangeAsTsv(sheet: SheetData, range: CellRange): string {
  return serializeDelimited(rangeToMatrix(sheet, range), '\t');
}

export function serializeRangeAsCsv(sheet: SheetData, range: CellRange): string {
  return serializeDelimited(rangeToMatrix(sheet, range), ',');
}

export function serializeRangeAsMarkdown(sheet: SheetData, range: CellRange): string {
  const matrix = rangeToMatrix(sheet, range);
  if (!matrix.length) return '';
  const escapeMd = (cell: string) => cell.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
  const cols = matrix[0].length;
  const header = `| ${matrix[0].map(escapeMd).join(' | ')} |`;
  const divider = `| ${Array.from({ length: cols }, () => '---').join(' | ')} |`;
  const body = matrix.slice(1).map(row => `| ${row.map(escapeMd).join(' | ')} |`);
  return [header, divider, ...body].join('\n');
}

export function parseClipboardGrid(text: string): string[][] {
  const cleaned = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const trimmed = cleaned.endsWith('\n') ? cleaned.slice(0, -1) : cleaned;
  if (!trimmed) return [['']];
  if (trimmed.includes('\t')) {
    return parseDelimitedText(trimmed, '\t');
  }
  return trimmed.split('\n').map(line => [line]);
}

function estimateColWidths(cells: string[][], cols: number): number[] {
  const widths = Array.from({ length: cols }, () => DEFAULT_COL_WIDTH);
  const sampleLimit = Math.min(cells.length, 200);
  for (let r = 0; r < sampleLimit; r++) {
    const row = cells[r];
    if (!row) continue;
    for (let c = 0; c < Math.min(row.length, cols); c++) {
      const value = row[c] ?? '';
      if (!value) continue;
      let visual = 0;
      for (const ch of value) visual += ch.charCodeAt(0) > 255 ? 1.8 : 1;
      const px = Math.min(320, Math.max(88, Math.round(visual * 8 + 26)));
      if (px > widths[c]) widths[c] = px;
    }
  }
  return widths;
}

export function openedSheetTab(file: SheetFileData, id: string = crypto.randomUUID()): SheetTab {
  return {
    kind: 'sheet',
    id,
    name: file.name,
    path: file.path,
    format: file.format,
    editableMode: file.editableMode,
    encoding: file.encoding,
    bom: file.bom,
    revision: file.revision,
    sheets: file.sheets.length ? file.sheets : [{
      name: 'Sheet1',
      rows: 0,
      cols: 0,
      totalRows: 0,
      totalCols: 0,
      truncated: false,
      cells: [],
      formulas: {},
      merges: [],
      colWidths: [],
    }],
    activeSheet: 0,
    patches: [],
    savedVersion: 0,
    version: 0,
    dirty: false,
    readonly: file.editableMode === 'saveAsOnly',
  };
}

export async function readNativeSheet(path: string, encoding?: TextEncoding): Promise<SheetFileData> {
  return invoke<SheetFileData>('read_sheet', { path, encoding });
}

export async function chooseNativeSheetDestination(
  name: string,
  format: SheetFormat,
): Promise<SheetDestination | null> {
  return invoke<SheetDestination | null>('choose_sheet_destination', { name, format });
}

export async function saveNativeSheet(
  tab: SheetTab,
  destination: SheetDestination,
): Promise<SavedSheet> {
  const sheets = tab.sheets.map(sheet => ({
    name: sheet.name,
    cells: sheet.cells,
    merges: sheet.merges,
    colWidths: sheet.colWidths,
  }));
  return invoke<SavedSheet>('save_sheet', {
    request: {
      path: destination.path,
      expectedRevision: destination.revision,
      sourcePath: tab.path || null,
      sourceFormat: tab.format,
      targetFormat: destination.format,
      encoding: tab.encoding ?? 'UTF-8',
      bom: tab.bom,
      activeSheetIndex: tab.activeSheet,
      patches: tab.patches,
      sheets,
    },
  });
}

/** 浏览器预览环境打开 CSV/TSV 文件（非 Tauri 降级） */
export async function openBrowserSheet(file: File, encoding?: TextEncoding): Promise<SheetFileData> {
  const format = sheetFormatFromName(file.name);
  if (!isDelimitedFormat(format)) {
    throw Error(`浏览器预览模式暂仅支持 CSV/TSV，请在桌面端打开 ${formatDisplayName(format)} 文件。`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bom = false;
  let detected: TextEncoding | null = encoding ?? null;
  let slice = bytes;
  if (!detected && bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    detected = 'UTF-8';
    bom = true;
    slice = bytes.subarray(3);
  }
  let text: string | null = null;
  if (detected) {
    try {
      text = new TextDecoder(detected.toLowerCase(), { fatal: true }).decode(slice);
    } catch {
      throw Error(`无法用 ${detected} 读取此表格，请选择其他编码。`);
    }
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(slice);
      detected = 'UTF-8';
    } catch {
      try {
        text = new TextDecoder('gb18030', { fatal: true }).decode(slice);
        detected = 'GB18030';
      } catch {
        return {
          name: file.name,
          path: '',
          format,
          editableMode: 'direct',
          encoding: null,
          bom: false,
          revision: '',
          needsEncoding: true,
          sheets: [],
        };
      }
    }
  }
  const delimiter: ',' | '\t' = format === 'tsv' ? '\t' : ',';
  const cells = parseDelimitedText(text, delimiter);
  const rows = cells.length;
  const cols = cells.reduce((max, row) => Math.max(max, row.length), 0);
  const sheetName = file.name.replace(/\.[^.]+$/, '') || 'Sheet1';
  return {
    name: file.name,
    path: '',
    format,
    editableMode: 'direct',
    encoding: detected,
    bom,
    revision: '',
    needsEncoding: false,
    sheets: [{
      name: sheetName,
      rows,
      cols,
      totalRows: rows,
      totalCols: cols,
      truncated: false,
      cells,
      formulas: {},
      merges: [],
      colWidths: estimateColWidths(cells, cols),
    }],
  };
}

/** 浏览器预览环境保存 CSV/TSV */
export async function saveBrowserSheet(tab: SheetTab, saveAs: boolean): Promise<Partial<SheetTab> | null> {
  const sheet = tab.sheets[tab.activeSheet] ?? tab.sheets[0];
  const delimiter: ',' | '\t' = tab.format === 'tsv' ? '\t' : ',';
  const body = serializeDelimited(sheet?.cells ?? [], delimiter);
  const prefix = tab.bom ? '\ufeff' : '';
  const content = prefix + body;
  const mime = tab.format === 'tsv' ? 'text/tab-separated-values;charset=utf-8' : 'text/csv;charset=utf-8';
  const ext = tab.format === 'tsv' ? '.tsv' : '.csv';
  const suggestedName = tab.name.replace(/\.[^.]+$/, '') + ext;

  const picker = (window as any).showSaveFilePicker;
  if (!picker) {
    const url = URL.createObjectURL(new Blob([content], { type: mime }));
    const link = document.createElement('a');
    link.href = url;
    link.download = suggestedName;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return {
      name: suggestedName,
      dirty: false,
      patches: [],
      savedVersion: tab.version,
    };
  }

  let handle = !saveAs ? tab.handle : undefined;
  if (!handle) {
    try {
      handle = await picker({
        suggestedName,
        types: [{
          description: tab.format === 'tsv' ? 'TSV 表格' : 'CSV 表格',
          accept: { [tab.format === 'tsv' ? 'text/tab-separated-values' : 'text/csv']: [ext] },
        }],
      });
    } catch (error) {
      if ((error as DOMException).name === 'AbortError') return null;
      throw error;
    }
  }
  const writable = await handle!.createWritable();
  try {
    await writable.write(content);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
  return {
    name: handle!.name,
    handle,
    dirty: false,
    patches: [],
    savedVersion: tab.version,
  };
}
