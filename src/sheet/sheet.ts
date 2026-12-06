import { invoke } from '@tauri-apps/api/core';
import type { TextEncoding } from '../text/document';

export type SheetFormat = 'xlsx' | 'xlsm' | 'xls' | 'ods' | 'csv' | 'tsv';
export type SheetEditableMode = 'direct' | 'saveAsOnly';
export type SheetSaveFormat = 'xlsx' | 'csv' | 'tsv';
export interface SheetMerge { startRow: number; startCol: number; endRow: number; endCol: number }
export interface CellCoord { row: number; col: number }
export interface CellRange { startRow: number; startCol: number; endRow: number; endCol: number }
export interface SheetCellDelta { row: number; col: number; before: string; after: string; beforeFormula?: string }
export interface SheetDestination { path: string; format: SheetSaveFormat; revision: string | null }

export interface SheetData {
  name: string; rows: number; cols: number; totalRows: number; totalCols: number;
  truncated: boolean; cells: string[][]; formulas: Record<string, string>; merges: SheetMerge[]; colWidths: number[];
}
export interface SheetFileData {
  name: string; path: string; format: SheetFormat; editableMode: SheetEditableMode;
  encoding: TextEncoding | null; bom: boolean; revision: string; needsEncoding: boolean; sheets: SheetData[];
}
export interface SavedSheet {
  path: string; name: string; format: SheetFormat; editableMode: SheetEditableMode;
  encoding: TextEncoding | null; bom: boolean; revision: string;
}
export type SheetPatch =
  | { kind: 'setCell'; sheetIndex: number; row: number; col: number; value: string }
  | { kind: 'insertRow'; sheetIndex: number; row: number }
  | { kind: 'deleteRow'; sheetIndex: number; row: number };
export type SheetHistoryEntry =
  | { kind: 'cells'; sheetIndex: number; deltas: SheetCellDelta[] }
  | { kind: 'insertRow'; sheetIndex: number; row: number }
  | { kind: 'deleteRow'; sheetIndex: number; row: number; removedCells: string[]; removedFormulas: Record<number, string> };

export interface SheetTab {
  kind: 'sheet'; id: string; name: string; path: string; format: SheetFormat;
  editableMode: SheetEditableMode; encoding: TextEncoding | null; bom: boolean; revision: string;
  sheets: SheetData[]; activeSheet: number; patches: SheetPatch[];
  savedVersion: number; version: number; dirty?: boolean; readonly?: boolean; error?: string;
}

export const DEFAULT_COL_WIDTH = 120;
export const MIN_COL_WIDTH = 48;
export const MAX_COL_WIDTH = 480;
export const DEFAULT_ROW_HEIGHT = 28;
export const ROW_HEADER_WIDTH = 50;
export const COL_HEADER_HEIGHT = 28;
export const MIN_VISIBLE_ROWS = 20;
export const MIN_VISIBLE_COLS = 8;

const FORMATS = new Set<SheetFormat>(['xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv']);
export const sheetFormatFromName = (name: string): SheetFormat => {
  const ext = name.match(/\.([^.\\/]+)$/)?.[1]?.toLowerCase() as SheetFormat | undefined;
  return ext && FORMATS.has(ext) ? ext : 'csv';
};
export const isDelimitedFormat = (format: SheetFormat) => format === 'csv' || format === 'tsv';
export const formatDisplayName = (format: SheetFormat) => format.toUpperCase();
export const cellKey = (row: number, col: number) => `${row}:${col}`;
export const getCellValue = (sheet: SheetData, row: number, col: number) => sheet.cells[row]?.[col] ?? '';
export const getCellFormula = (sheet: SheetData, row: number, col: number) => sheet.formulas[cellKey(row, col)];
export const sheetDisplayRows = (sheet: SheetData) => Math.max(sheet.rows, sheet.cells.length, MIN_VISIBLE_ROWS);
export const sheetDisplayCols = (sheet: SheetData) => Math.max(sheet.cols, sheet.colWidths.length, MIN_VISIBLE_COLS);
export const normalizeRange = (a: CellCoord, b: CellCoord): CellRange => ({
  startRow: Math.min(a.row, b.row), startCol: Math.min(a.col, b.col), endRow: Math.max(a.row, b.row), endCol: Math.max(a.col, b.col),
});

export function columnLabel(col: number): string {
  let n = col + 1, out = '';
  while (n > 0) { out = String.fromCharCode(65 + ((n - 1) % 26)) + out; n = Math.floor((n - 1) / 26); }
  return out;
}
export const cellAddress = (row: number, col: number) => `${columnLabel(col)}${row + 1}`;

function trimTrailingEmpty(row: string[]): string[] {
  let end = row.length;
  while (end > 0 && row[end - 1] === '') end--;
  return end === row.length ? row : row.slice(0, end);
}

export function applyCellDeltas(sheet: SheetData, deltas: SheetCellDelta[], direction: 'forward' | 'backward'): SheetData {
  if (!deltas.length) return sheet;
  const cells = sheet.cells.slice(), formulas = { ...sheet.formulas };
  let { rows, cols } = sheet;
  for (const d of deltas) {
    const val = direction === 'forward' ? d.after : d.before;
    while (cells.length <= d.row) cells.push([]);
    const rowCopy = cells[d.row].slice();
    while (rowCopy.length <= d.col) rowCopy.push('');
    rowCopy[d.col] = val;
    cells[d.row] = trimTrailingEmpty(rowCopy);
    if (d.row + 1 > rows && val !== '') rows = d.row + 1;
    if (d.col + 1 > cols && val !== '') cols = d.col + 1;
    const key = cellKey(d.row, d.col);
    if (direction === 'forward') delete formulas[key];
    else if (d.beforeFormula !== undefined) formulas[key] = d.beforeFormula;
  }
  return { ...sheet, rows, cols, cells, formulas };
}

export function insertSheetRow(sheet: SheetData, rowIndex: number): SheetData {
  const index = Math.max(0, Math.min(rowIndex, Math.max(sheet.rows, sheet.cells.length)));
  const cells = sheet.cells.slice();
  while (cells.length < index) cells.push([]);
  cells.splice(index, 0, []);
  const formulas: Record<string, string> = {};
  for (const [key, formula] of Object.entries(sheet.formulas)) {
    const [rStr, cStr] = key.split(':'), r = Number(rStr);
    formulas[`${r >= index ? r + 1 : r}:${cStr}`] = formula;
  }
  const merges = sheet.merges.map(m =>
    m.endRow < index ? m : m.startRow >= index ? { ...m, startRow: m.startRow + 1, endRow: m.endRow + 1 } : { ...m, endRow: m.endRow + 1 },
  );
  return {
    ...sheet,
    rows: Math.max(sheet.rows, cells.length - 1) + 1,
    totalRows: sheet.truncated ? sheet.totalRows : Math.max(sheet.totalRows, cells.length - 1) + 1,
    cells, formulas, merges,
  };
}

export function deleteSheetRow(sheet: SheetData, rowIndex: number): {
  sheet: SheetData; removedCells: string[]; removedFormulas: Record<number, string>;
} {
  const index = Math.max(0, Math.min(rowIndex, Math.max(0, Math.max(sheet.rows, sheet.cells.length) - 1)));
  const cells = sheet.cells.slice();
  const removedCells = index < cells.length ? cells.splice(index, 1)[0] ?? [] : [];
  const formulas: Record<string, string> = {}, removedFormulas: Record<number, string> = {};
  for (const [key, formula] of Object.entries(sheet.formulas)) {
    const [rStr, cStr] = key.split(':'), r = Number(rStr), c = Number(cStr);
    if (r === index) removedFormulas[c] = formula;
    else formulas[r > index ? `${r - 1}:${c}` : key] = formula;
  }
  const merges: SheetMerge[] = [];
  for (const m of sheet.merges) {
    if (m.endRow < index) merges.push(m);
    else if (m.startRow > index) merges.push({ ...m, startRow: m.startRow - 1, endRow: m.endRow - 1 });
    else if (m.startRow !== index || m.endRow !== index) {
      const nextEnd = m.endRow - 1;
      if (nextEnd >= m.startRow && (nextEnd > m.startRow || m.endCol > m.startCol)) merges.push({ ...m, endRow: nextEnd });
    }
  }
  return {
    sheet: { ...sheet, rows: Math.max(0, sheet.rows - 1), totalRows: sheet.truncated ? sheet.totalRows : Math.max(0, sheet.totalRows - 1), cells, formulas, merges },
    removedCells, removedFormulas,
  };
}

export function restoreDeletedRow(sheet: SheetData, rowIndex: number, removedCells: string[], removedFormulas: Record<number, string>): SheetData {
  const inserted = insertSheetRow(sheet, rowIndex);
  const cells = inserted.cells.slice();
  while (cells.length <= rowIndex) cells.push([]);
  cells[rowIndex] = removedCells.slice();
  const formulas = { ...inserted.formulas };
  for (const [cStr, formula] of Object.entries(removedFormulas)) formulas[`${rowIndex}:${cStr}`] = formula;
  return { ...inserted, cells, formulas };
}

export function historyEntryToPatches(entry: SheetHistoryEntry, direction: 'forward' | 'backward'): SheetPatch[] {
  if (entry.kind === 'cells') {
    return entry.deltas.map(d => ({ kind: 'setCell', sheetIndex: entry.sheetIndex, row: d.row, col: d.col, value: direction === 'forward' ? d.after : d.before }));
  }
  if (entry.kind === 'insertRow') {
    return [{ kind: direction === 'forward' ? 'insertRow' : 'deleteRow', sheetIndex: entry.sheetIndex, row: entry.row }];
  }
  if (direction === 'forward') return [{ kind: 'deleteRow', sheetIndex: entry.sheetIndex, row: entry.row }];
  const patches: SheetPatch[] = [{ kind: 'insertRow', sheetIndex: entry.sheetIndex, row: entry.row }];
  entry.removedCells.forEach((value, col) => {
    if (value !== '') patches.push({ kind: 'setCell', sheetIndex: entry.sheetIndex, row: entry.row, col, value });
  });
  return patches;
}

export class SheetHistoryStack {
  private undoStack: SheetHistoryEntry[] = [];
  private redoStack: SheetHistoryEntry[] = [];
  private savedDepth = 0;
  private rollbackEntries: SheetHistoryEntry[] = [];
  constructor(private maxEntries = 200) {}

  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }
  get isDirty() { return this.rollbackEntries.length > 0 || this.undoStack.length !== this.savedDepth; }
  state() { return { undo: this.canUndo, redo: this.canRedo }; }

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
    if (this.undoStack.length < this.savedDepth) { this.rollbackEntries.push(entry); this.savedDepth = this.undoStack.length; }
    return entry;
  }
  popRedo(): SheetHistoryEntry | undefined {
    const entry = this.redoStack.pop();
    if (!entry) return undefined;
    this.undoStack.push(entry);
    if (this.rollbackEntries.at(-1) === entry) { this.rollbackEntries.pop(); this.savedDepth = this.undoStack.length; }
    return entry;
  }
  computePendingPatches(): SheetPatch[] {
    return [
      ...this.rollbackEntries.flatMap(e => historyEntryToPatches(e, 'backward')),
      ...this.undoStack.slice(this.savedDepth).flatMap(e => historyEntryToPatches(e, 'forward')),
    ];
  }
  markSaved() { this.savedDepth = this.undoStack.length; this.rollbackEntries.length = 0; }
  clear() { this.undoStack.length = 0; this.redoStack.length = 0; this.savedDepth = 0; this.rollbackEntries.length = 0; }
}

export function parseDelimitedText(text: string, delimiter: ',' | '\t'): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; ) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; } else { inQuotes = false; i++; }
      } else { field += ch; i++; }
    } else if (ch === '"' && !field.length) {
      inQuotes = true; i++;
    } else if (ch === delimiter) {
      row.push(field); field = ''; i++;
    } else if (ch === '\r' || ch === '\n') {
      row.push(field); field = ''; rows.push(trimTrailingEmpty(row)); row = [];
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
    } else { field += ch; i++; }
  }
  if (field.length || row.length) { row.push(field); rows.push(trimTrailingEmpty(row)); }
  return rows;
}

export function serializeDelimited(rows: string[][], delimiter: ',' | '\t'): string {
  return rows.map(row => row.map(c =>
    c.includes(delimiter) || c.includes('"') || c.includes('\n') || c.includes('\r') ? `"${c.replace(/"/g, '""')}"` : c,
  ).join(delimiter)).join('\r\n');
}

export function rangeToMatrix(sheet: SheetData, range: CellRange): string[][] {
  const matrix: string[][] = [];
  for (let r = range.startRow; r <= range.endRow; r++) {
    const row: string[] = [];
    for (let c = range.startCol; c <= range.endCol; c++) row.push(getCellValue(sheet, r, c));
    matrix.push(row);
  }
  return matrix;
}
export const serializeRangeAsTsv = (sheet: SheetData, range: CellRange) => serializeDelimited(rangeToMatrix(sheet, range), '\t');
export const serializeRangeAsCsv = (sheet: SheetData, range: CellRange) => serializeDelimited(rangeToMatrix(sheet, range), ',');

export function serializeRangeAsMarkdown(sheet: SheetData, range: CellRange): string {
  const matrix = rangeToMatrix(sheet, range);
  if (!matrix.length) return '';
  const esc = (cell: string) => cell.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
  return [
    `| ${matrix[0].map(esc).join(' | ')} |`,
    `| ${Array.from({ length: matrix[0].length }, () => '---').join(' | ')} |`,
    ...matrix.slice(1).map(row => `| ${row.map(esc).join(' | ')} |`),
  ].join('\n');
}

export function parseClipboardGrid(text: string): string[][] {
  const trimmed = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  if (!trimmed) return [['']];
  return trimmed.includes('\t') ? parseDelimitedText(trimmed, '\t') : trimmed.split('\n').map(line => [line]);
}

export function openedSheetTab(file: SheetFileData, id: string = crypto.randomUUID()): SheetTab {
  return {
    kind: 'sheet', id, name: file.name, path: file.path, format: file.format,
    editableMode: file.editableMode, encoding: file.encoding, bom: file.bom, revision: file.revision,
    sheets: file.sheets.length ? file.sheets : [{ name: 'Sheet1', rows: 0, cols: 0, totalRows: 0, totalCols: 0, truncated: false, cells: [], formulas: {}, merges: [], colWidths: [] }],
    activeSheet: 0, patches: [], savedVersion: 0, version: 0, dirty: false, readonly: file.editableMode === 'saveAsOnly',
  };
}

export const readNativeSheet = (path: string, encoding?: TextEncoding) => invoke<SheetFileData>('read_sheet', { path, encoding });
export const chooseNativeSheetDestination = (name: string, format: SheetFormat) => invoke<SheetDestination | null>('choose_sheet_destination', { name, format });
export const saveNativeSheet = (tab: SheetTab, destination: SheetDestination) => invoke<SavedSheet>('save_sheet', {
  request: {
    path: destination.path, expectedRevision: destination.revision, sourcePath: tab.path || null,
    sourceFormat: tab.format, targetFormat: destination.format, encoding: tab.encoding ?? 'UTF-8',
    bom: tab.bom, activeSheetIndex: tab.activeSheet, patches: tab.patches,
    sheets: tab.sheets.map(({ name, cells, merges, colWidths }) => ({ name, cells, merges, colWidths })),
  },
});
