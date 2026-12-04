import {
  Add16Regular, Copy16Regular, Delete16Regular, Search20Regular,
} from '@fluentui/react-icons';
import {
  useCallback, useEffect, useMemo, useRef, useState,
  type ClipboardEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent,
} from 'react';
import type { ScrollbarMode } from '../local/repository';
import { copyText } from '../text/document';
import { CommandMenu } from '../ui/CommandMenu';
import { FloatingActionDock } from '../ui/FloatingActionDock';
import { scrollbarOptions } from '../ui/WorkspaceRail';
import { EMPTY_HISTORY, type DocumentCommandHandle, type HistoryState } from '../workspace/document-commands';
import { SheetFindBar } from './SheetFindBar';
import {
  COL_HEADER_HEIGHT, DEFAULT_COL_WIDTH, DEFAULT_ROW_HEIGHT, MAX_COL_WIDTH, MIN_COL_WIDTH, ROW_HEADER_WIDTH,
  SheetHistoryStack, applyCellDeltas, cellAddress, cellKey, columnLabel, deleteSheetRow, formatDisplayName,
  getCellFormula, getCellValue, insertSheetRow, isDelimitedFormat, normalizeRange, parseClipboardGrid,
  restoreDeletedRow, serializeRangeAsCsv, serializeRangeAsMarkdown, serializeRangeAsTsv, sheetDisplayCols,
  sheetDisplayRows,
  type CellCoord, type CellRange, type SheetCellDelta, type SheetData, type SheetHistoryEntry, type SheetMerge,
  type SheetTab,
} from './sheet';
import './sheet.css';

type Props = {
  tab: SheetTab;
  active: boolean;
  busy: boolean;
  scrollbarMode: ScrollbarMode;
  registerCommand: (id: string, handle: DocumentCommandHandle | null) => void;
  onHistoryChange: (id: string, history: HistoryState) => void;
  onPatchTab: (id: string, patch: Partial<SheetTab>) => void;
  onChangeEncoding?: () => void;
  onScrollbar: (mode: ScrollbarMode) => void;
  onCopy: (message: string) => void;
  onError: (message: string) => void;
};

type EditingState = {
  row: number;
  col: number;
  value: string;
  initial: string;
};

const NUMERIC_PATTERN = /^-?\d+(?:\.\d+)?%?$/;
const FOOTER_HEIGHT = 32;
const ROW_OVERSCAN = 4;
const COL_OVERSCAN = 3;

function findColAtOffset(offsets: number[], x: number): number {
  let lo = 0;
  let hi = offsets.length - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid + 1] <= x) lo = mid + 1;
    else if (offsets[mid] > x) hi = mid - 1;
    else return mid;
  }
  return Math.max(0, Math.min(offsets.length - 2, lo));
}

export function SheetPane({
  tab,
  active,
  busy,
  scrollbarMode,
  registerCommand,
  onHistoryChange,
  onPatchTab,
  onChangeEncoding,
  onScrollbar,
  onCopy,
  onError,
}: Props) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLInputElement>(null);
  const historyRef = useRef<SheetHistoryStack>(new SheetHistoryStack());
  const tabRef = useRef(tab);
  tabRef.current = tab;

  const [viewportSize, setViewportSize] = useState({ width: 800, height: 480 });
  const [scroll, setScroll] = useState({ top: 0, left: 0 });
  const [selection, setSelection] = useState<{ anchor: CellCoord; focus: CellCoord }>({
    anchor: { row: 0, col: 0 },
    focus: { row: 0, col: 0 },
  });
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [formulaDraft, setFormulaDraft] = useState<string | null>(null);
  const [draggingSelection, setDraggingSelection] = useState(false);

  // 查找状态
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findIndex, setFindIndex] = useState(0);
  const [findFocusSignal, setFindFocusSignal] = useState(0);

  // 记录保存点同步与编码重载清理
  const prevSavedVersion = useRef(tab.savedVersion);
  const prevResetKey = useRef(`${tab.id}:${tab.revision}:${tab.encoding ?? ''}`);

  useEffect(() => {
    const key = `${tab.id}:${tab.revision}:${tab.encoding ?? ''}`;
    if (key !== prevResetKey.current) {
      prevResetKey.current = key;
      if (!tab.dirty && tab.version === 0) {
        historyRef.current.clear();
        onHistoryChange(tab.id, EMPTY_HISTORY);
        setEditing(null);
        setFormulaDraft(null);
      } else if (tab.savedVersion !== prevSavedVersion.current) {
        historyRef.current.markSaved();
      }
    } else if (tab.savedVersion !== prevSavedVersion.current) {
      historyRef.current.markSaved();
    }
    prevSavedVersion.current = tab.savedVersion;
  }, [tab.id, tab.revision, tab.encoding, tab.dirty, tab.version, tab.savedVersion, onHistoryChange]);

  const sheetIndex = Math.max(0, Math.min(tab.activeSheet, Math.max(0, tab.sheets.length - 1)));
  const sheet: SheetData = tab.sheets[sheetIndex] ?? {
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
  };

  const displayRows = sheetDisplayRows(sheet);
  const displayCols = sheetDisplayCols(sheet);
  const editingBlocked = sheet.truncated;

  const colWidths = useMemo(() => {
    const arr = new Array<number>(displayCols);
    for (let c = 0; c < displayCols; c++) {
      arr[c] = sheet.colWidths[c] || DEFAULT_COL_WIDTH;
    }
    return arr;
  }, [sheet.colWidths, displayCols]);

  const colOffsets = useMemo(() => {
    const offsets = new Array<number>(displayCols + 1);
    offsets[0] = ROW_HEADER_WIDTH;
    for (let c = 0; c < displayCols; c++) {
      offsets[c + 1] = offsets[c] + colWidths[c];
    }
    return offsets;
  }, [colWidths, displayCols]);

  const totalWidth = colOffsets[displayCols];
  const totalHeight = COL_HEADER_HEIGHT + displayRows * DEFAULT_ROW_HEIGHT;

  const { mergeByOrigin, coveredByMerge } = useMemo(() => {
    const byOrigin = new Map<string, SheetMerge>();
    const covered = new Map<string, SheetMerge>();
    for (const merge of sheet.merges) {
      if (merge.endRow < merge.startRow || merge.endCol < merge.startCol) continue;
      if (merge.startRow === merge.endRow && merge.startCol === merge.endCol) continue;
      byOrigin.set(cellKey(merge.startRow, merge.startCol), merge);
      for (let r = merge.startRow; r <= merge.endRow; r++) {
        for (let c = merge.startCol; c <= merge.endCol; c++) {
          if (r === merge.startRow && c === merge.startCol) continue;
          covered.set(cellKey(r, c), merge);
        }
      }
    }
    return { mergeByOrigin: byOrigin, coveredByMerge: covered };
  }, [sheet.merges]);

  const normalizeCoord = useCallback((coord: CellCoord): CellCoord => {
    const clamped: CellCoord = {
      row: Math.max(0, Math.min(displayRows - 1, coord.row)),
      col: Math.max(0, Math.min(displayCols - 1, coord.col)),
    };
    const merged = coveredByMerge.get(cellKey(clamped.row, clamped.col));
    return merged ? { row: merged.startRow, col: merged.startCol } : clamped;
  }, [displayRows, displayCols, coveredByMerge]);

  const selectedRange = useMemo(
    () => normalizeRange(selection.anchor, selection.focus),
    [selection.anchor, selection.focus],
  );

  // 监测视口尺寸
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setViewportSize({ width: rect.width, height: rect.height });
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, []);

  // 将目标单元格滚动到可见区域
  const scrollCellIntoView = useCallback((row: number, col: number) => {
    const el = viewportRef.current;
    if (!el) return;
    const cellTop = COL_HEADER_HEIGHT + row * DEFAULT_ROW_HEIGHT;
    const cellBottom = cellTop + DEFAULT_ROW_HEIGHT;
    const cellLeft = colOffsets[col] ?? ROW_HEADER_WIDTH;
    const cellRight = colOffsets[col + 1] ?? (cellLeft + DEFAULT_COL_WIDTH);

    let nextTop = el.scrollTop;
    let nextLeft = el.scrollLeft;

    if (cellTop - COL_HEADER_HEIGHT < el.scrollTop) {
      nextTop = Math.max(0, cellTop - COL_HEADER_HEIGHT);
    } else if (cellBottom > el.scrollTop + el.clientHeight) {
      nextTop = Math.max(0, cellBottom - el.clientHeight + 4);
    }

    if (cellLeft - ROW_HEADER_WIDTH < el.scrollLeft) {
      nextLeft = Math.max(0, cellLeft - ROW_HEADER_WIDTH);
    } else if (cellRight > el.scrollLeft + el.clientWidth) {
      nextLeft = Math.max(0, cellRight - el.clientWidth + 4);
    }

    if (nextTop !== el.scrollTop || nextLeft !== el.scrollLeft) {
      el.scrollTo({ top: nextTop, left: nextLeft });
    }
  }, [colOffsets]);

  // 提交一条历史条目并通知宿主更新状态与顶栏撤销/重做按钮
  const commitHistoryEntry = useCallback((entry: SheetHistoryEntry) => {
    const current = tabRef.current;
    const targetSheet = current.sheets[entry.sheetIndex];
    if (!targetSheet) return;

    let nextSheet: SheetData;
    if (entry.kind === 'cells') {
      nextSheet = applyCellDeltas(targetSheet, entry.deltas, 'forward');
    } else if (entry.kind === 'insertRow') {
      nextSheet = insertSheetRow(targetSheet, entry.row);
    } else {
      nextSheet = deleteSheetRow(targetSheet, entry.row).sheet;
    }

    historyRef.current.push(entry);
    const nextSheets = current.sheets.slice();
    nextSheets[entry.sheetIndex] = nextSheet;
    onPatchTab(current.id, {
      sheets: nextSheets,
      patches: historyRef.current.computePendingPatches(),
      version: current.version + 1,
      dirty: historyRef.current.isDirty,
    });
    onHistoryChange(current.id, historyRef.current.state());
  }, [onPatchTab, onHistoryChange]);

  const applyUndoRedo = useCallback((direction: 'undo' | 'redo') => {
    setEditing(null);
    setFormulaDraft(null);
    const current = tabRef.current;
    const entry = direction === 'undo' ? historyRef.current.popUndo() : historyRef.current.popRedo();
    if (!entry) {
      onHistoryChange(current.id, historyRef.current.state());
      return;
    }
    const targetSheet = current.sheets[entry.sheetIndex];
    if (!targetSheet) return;

    let nextSheet: SheetData;
    let jumpCoord: CellCoord | null = null;
    if (entry.kind === 'cells') {
      nextSheet = applyCellDeltas(targetSheet, entry.deltas, direction === 'undo' ? 'backward' : 'forward');
      if (entry.deltas[0]) jumpCoord = { row: entry.deltas[0].row, col: entry.deltas[0].col };
    } else if (entry.kind === 'insertRow') {
      nextSheet = direction === 'undo'
        ? deleteSheetRow(targetSheet, entry.row).sheet
        : insertSheetRow(targetSheet, entry.row);
      jumpCoord = { row: Math.max(0, entry.row), col: 0 };
    } else {
      nextSheet = direction === 'undo'
        ? restoreDeletedRow(targetSheet, entry.row, entry.removedCells, entry.removedFormulas)
        : deleteSheetRow(targetSheet, entry.row).sheet;
      jumpCoord = { row: Math.max(0, entry.row), col: 0 };
    }

    const nextSheets = current.sheets.slice();
    nextSheets[entry.sheetIndex] = nextSheet;
    onPatchTab(current.id, {
      sheets: nextSheets,
      activeSheet: entry.sheetIndex,
      patches: historyRef.current.computePendingPatches(),
      version: current.version + 1,
      dirty: historyRef.current.isDirty,
    });
    onHistoryChange(current.id, historyRef.current.state());

    if (jumpCoord) {
      setSelection({ anchor: jumpCoord, focus: jumpCoord });
      scrollCellIntoView(jumpCoord.row, jumpCoord.col);
    }
  }, [onPatchTab, onHistoryChange, scrollCellIntoView]);

  const openFind = useCallback(() => {
    setFindOpen(true);
    setFindFocusSignal(n => n + 1);
  }, []);

  // 注册到统一 DocumentCommandHandle
  const commandApiRef = useRef({ applyUndoRedo, openFind });
  commandApiRef.current = { applyUndoRedo, openFind };

  useEffect(() => {
    registerCommand(tab.id, {
      undo: () => commandApiRef.current.applyUndoRedo('undo'),
      redo: () => commandApiRef.current.applyUndoRedo('redo'),
      history: () => historyRef.current.state(),
      find: () => commandApiRef.current.openFind(),
    });
    onHistoryChange(tab.id, historyRef.current.state());
    return () => {
      registerCommand(tab.id, null);
    };
  }, [tab.id, registerCommand, onHistoryChange]);

  // 查找匹配列表
  const findMatches = useMemo<CellCoord[]>(() => {
    if (!findOpen || !findQuery) return [];
    const needle = findCaseSensitive ? findQuery : findQuery.toLowerCase();
    const hits: CellCoord[] = [];
    for (let r = 0; r < sheet.cells.length; r++) {
      const row = sheet.cells[r];
      if (!row) continue;
      for (let c = 0; c < row.length; c++) {
        const value = row[c];
        if (!value) continue;
        const haystack = findCaseSensitive ? value : value.toLowerCase();
        if (haystack.includes(needle)) {
          hits.push({ row: r, col: c });
          if (hits.length >= 2000) return hits;
        }
      }
    }
    return hits;
  }, [findOpen, findQuery, findCaseSensitive, sheet.cells]);

  const matchSet = useMemo(() => {
    const set = new Set<string>();
    for (const hit of findMatches) set.add(cellKey(hit.row, hit.col));
    return set;
  }, [findMatches]);

  const activeMatch = findMatches.length > 0 ? findMatches[findIndex % findMatches.length] : null;

  useEffect(() => {
    setFindIndex(0);
    if (findMatches.length > 0) {
      const first = findMatches[0];
      setSelection({ anchor: first, focus: first });
      scrollCellIntoView(first.row, first.col);
    }
  }, [findQuery, findCaseSensitive, sheetIndex]);

  const stepFind = useCallback((delta: 1 | -1) => {
    if (!findMatches.length) return;
    setFindIndex(previous => {
      const next = (previous + delta + findMatches.length) % findMatches.length;
      const target = findMatches[next];
      if (target) {
        setSelection({ anchor: target, focus: target });
        scrollCellIntoView(target.row, target.col);
      }
      return next;
    });
  }, [findMatches, scrollCellIntoView]);

  // 单元格编辑开始 / 提交 / 取消
  const startEditing = useCallback((row: number, col: number, seedValue?: string) => {
    if (editingBlocked) return;
    const coord = normalizeCoord({ row, col });
    const currentValue = getCellValue(sheet, coord.row, coord.col);
    setSelection({ anchor: coord, focus: coord });
    setEditing({
      row: coord.row,
      col: coord.col,
      value: seedValue !== undefined ? seedValue : currentValue,
      initial: currentValue,
    });
    setFormulaDraft(null);
    requestAnimationFrame(() => {
      const input = editorRef.current;
      if (!input) return;
      input.focus();
      if (seedValue === undefined) {
        input.setSelectionRange(input.value.length, input.value.length);
      }
    });
  }, [editingBlocked, normalizeCoord, sheet]);

  const commitCellValue = useCallback((row: number, col: number, nextValue: string) => {
    if (editingBlocked) return;
    const current = tabRef.current.sheets[sheetIndex];
    if (!current) return;
    const before = getCellValue(current, row, col);
    if (before === nextValue) return;
    const beforeFormula = getCellFormula(current, row, col);
    commitHistoryEntry({
      kind: 'cells',
      sheetIndex,
      deltas: [{ row, col, before, after: nextValue, beforeFormula }],
    });
  }, [editingBlocked, sheetIndex, commitHistoryEntry]);

  const finishEditing = useCallback((commit: boolean, move?: { dRow: number; dCol: number }) => {
    setEditing(current => {
      if (!current) return null;
      if (commit && current.value !== current.initial) {
        commitCellValue(current.row, current.col, current.value);
      }
      if (move) {
        const nextCoord = normalizeCoord({
          row: current.row + move.dRow,
          col: current.col + move.dCol,
        });
        setSelection({ anchor: nextCoord, focus: nextCoord });
        scrollCellIntoView(nextCoord.row, nextCoord.col);
      }
      return null;
    });
    requestAnimationFrame(() => viewportRef.current?.focus({ preventScroll: true }));
  }, [commitCellValue, normalizeCoord, scrollCellIntoView]);

  // 批量清空选区
  const clearSelectionCells = useCallback(() => {
    if (editingBlocked) return;
    const current = tabRef.current.sheets[sheetIndex];
    if (!current) return;
    const deltas: SheetCellDelta[] = [];
    for (let r = selectedRange.startRow; r <= selectedRange.endRow; r++) {
      for (let c = selectedRange.startCol; c <= selectedRange.endCol; c++) {
        if (coveredByMerge.has(cellKey(r, c))) continue;
        const before = getCellValue(current, r, c);
        if (before !== '') {
          deltas.push({
            row: r,
            col: c,
            before,
            after: '',
            beforeFormula: getCellFormula(current, r, c),
          });
        }
      }
    }
    if (deltas.length) {
      commitHistoryEntry({ kind: 'cells', sheetIndex, deltas });
    }
  }, [editingBlocked, sheetIndex, selectedRange, coveredByMerge, commitHistoryEntry]);

  // 增删行
  const appendRowAtEnd = useCallback(() => {
    if (editingBlocked) return;
    const current = tabRef.current.sheets[sheetIndex];
    if (!current) return;
    const insertAt = Math.max(current.rows, current.cells.length);
    commitHistoryEntry({ kind: 'insertRow', sheetIndex, row: insertAt });
    const nextCoord = { row: insertAt, col: 0 };
    setSelection({ anchor: nextCoord, focus: nextCoord });
    requestAnimationFrame(() => scrollCellIntoView(insertAt, 0));
  }, [editingBlocked, sheetIndex, commitHistoryEntry, scrollCellIntoView]);

  const insertRowAboveCurrent = useCallback(() => {
    if (editingBlocked) return;
    const rowIndex = selectedRange.startRow;
    commitHistoryEntry({ kind: 'insertRow', sheetIndex, row: rowIndex });
    const nextCoord = { row: rowIndex, col: selectedRange.startCol };
    setSelection({ anchor: nextCoord, focus: nextCoord });
  }, [editingBlocked, sheetIndex, selectedRange.startRow, selectedRange.startCol, commitHistoryEntry]);

  const deleteCurrentRow = useCallback(() => {
    if (editingBlocked) return;
    const current = tabRef.current.sheets[sheetIndex];
    if (!current) return;
    const rowIndex = selectedRange.startRow;
    const maxDataRow = Math.max(current.rows, current.cells.length);
    if (maxDataRow === 0 || rowIndex >= maxDataRow) return;
    const { removedCells, removedFormulas } = deleteSheetRow(current, rowIndex);
    commitHistoryEntry({
      kind: 'deleteRow',
      sheetIndex,
      row: rowIndex,
      removedCells,
      removedFormulas,
    });
    const nextRow = Math.max(0, Math.min(rowIndex, maxDataRow - 2));
    setSelection({ anchor: { row: nextRow, col: selectedRange.startCol }, focus: { row: nextRow, col: selectedRange.startCol } });
  }, [editingBlocked, sheetIndex, selectedRange.startRow, selectedRange.startCol, commitHistoryEntry]);

  // 复制选区
  const copySelection = useCallback((mode: 'tsv' | 'csv' | 'markdown') => {
    const content = mode === 'markdown'
      ? serializeRangeAsMarkdown(sheet, selectedRange)
      : mode === 'csv'
        ? serializeRangeAsCsv(sheet, selectedRange)
        : serializeRangeAsTsv(sheet, selectedRange);
    const label = mode === 'markdown' ? '已复制选区为 Markdown' : mode === 'csv' ? '已复制选区为 CSV' : '已复制选区';
    void copyText(content).then(() => onCopy(label), err => onError(String(err)));
  }, [sheet, selectedRange, onCopy, onError]);

  // 网格键盘事件
  const onGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (editing || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if ((event.target as Element).closest('input,textarea')) return;

    const { focus, anchor } = selection;
    const ctrl = event.ctrlKey || event.metaKey;

    if (ctrl && event.key.toLowerCase() === 'c') {
      event.preventDefault();
      copySelection('tsv');
      return;
    }
    if (ctrl && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      const maxR = Math.max(0, Math.max(sheet.rows, sheet.cells.length) - 1);
      const maxC = Math.max(0, sheet.cols - 1);
      setSelection({ anchor: { row: 0, col: 0 }, focus: { row: maxR, col: maxC } });
      return;
    }

    const moveFocus = (dRow: number, dCol: number, extend: boolean) => {
      event.preventDefault();
      const target = normalizeCoord({ row: focus.row + dRow, col: focus.col + dCol });
      setSelection(extend ? { anchor, focus: target } : { anchor: target, focus: target });
      scrollCellIntoView(target.row, target.col);
    };

    switch (event.key) {
      case 'ArrowUp':
        moveFocus(-1, 0, event.shiftKey);
        return;
      case 'ArrowDown':
        moveFocus(1, 0, event.shiftKey);
        return;
      case 'ArrowLeft':
        moveFocus(0, -1, event.shiftKey);
        return;
      case 'ArrowRight':
        moveFocus(0, 1, event.shiftKey);
        return;
      case 'Tab':
        moveFocus(0, event.shiftKey ? -1 : 1, false);
        return;
      case 'PageUp':
        moveFocus(-Math.max(1, Math.floor(viewportSize.height / DEFAULT_ROW_HEIGHT) - 2), 0, event.shiftKey);
        return;
      case 'PageDown':
        moveFocus(Math.max(1, Math.floor(viewportSize.height / DEFAULT_ROW_HEIGHT) - 2), 0, event.shiftKey);
        return;
      case 'Home':
        event.preventDefault();
        {
          const target = normalizeCoord({ row: ctrl ? 0 : focus.row, col: 0 });
          setSelection(event.shiftKey ? { anchor, focus: target } : { anchor: target, focus: target });
          scrollCellIntoView(target.row, target.col);
        }
        return;
      case 'End':
        event.preventDefault();
        {
          const lastCol = Math.max(0, sheet.cols - 1);
          const lastRow = Math.max(0, Math.max(sheet.rows, sheet.cells.length) - 1);
          const target = normalizeCoord({ row: ctrl ? lastRow : focus.row, col: lastCol });
          setSelection(event.shiftKey ? { anchor, focus: target } : { anchor: target, focus: target });
          scrollCellIntoView(target.row, target.col);
        }
        return;
      case 'Enter':
      case 'F2':
        if (!editingBlocked) {
          event.preventDefault();
          startEditing(focus.row, focus.col);
        }
        return;
      case 'Delete':
      case 'Backspace':
        if (!editingBlocked) {
          event.preventDefault();
          clearSelectionCells();
        }
        return;
      default:
        if (!editingBlocked && !ctrl && !event.altKey && event.key.length === 1) {
          event.preventDefault();
          startEditing(focus.row, focus.col, event.key);
        }
    }
  };

  // 网格粘贴事件
  const onGridPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (editing || editingBlocked) return;
    if ((event.target as Element).closest('input,textarea')) return;
    const text = event.clipboardData.getData('text/plain');
    if (!text) return;
    event.preventDefault();
    const matrix = parseClipboardGrid(text);
    const current = tabRef.current.sheets[sheetIndex];
    if (!current) return;
    const startRow = selectedRange.startRow;
    const startCol = selectedRange.startCol;
    const deltas: SheetCellDelta[] = [];

    for (let r = 0; r < matrix.length; r++) {
      const targetRow = startRow + r;
      if (targetRow >= 50_000) break;
      const line = matrix[r];
      for (let c = 0; c < line.length; c++) {
        const targetCol = startCol + c;
        if (targetCol >= 512) break;
        if (coveredByMerge.has(cellKey(targetRow, targetCol))) continue;
        const after = line[c] ?? '';
        const before = getCellValue(current, targetRow, targetCol);
        if (before !== after) {
          deltas.push({
            row: targetRow,
            col: targetCol,
            before,
            after,
            beforeFormula: getCellFormula(current, targetRow, targetCol),
          });
        }
      }
    }
    if (deltas.length) {
      commitHistoryEntry({ kind: 'cells', sheetIndex, deltas });
    }
    const endRow = startRow + Math.max(0, matrix.length - 1);
    const maxCols = matrix.reduce((m, row) => Math.max(m, row.length), 1);
    const endCol = startCol + Math.max(0, maxCols - 1);
    setSelection({
      anchor: { row: startRow, col: startCol },
      focus: { row: Math.min(49_999, endRow), col: Math.min(511, endCol) },
    });
  };

  // 列宽拖拽调整
  const startResizeColumn = (col: number, event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth = colWidths[col];

    const onMove = (moveEvent: PointerEvent) => {
      const nextWidth = Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, Math.round(startWidth + moveEvent.clientX - startX)));
      const current = tabRef.current;
      const target = current.sheets[sheetIndex];
      if (!target) return;
      const nextWidths = target.colWidths.slice();
      while (nextWidths.length <= col) nextWidths.push(DEFAULT_COL_WIDTH);
      nextWidths[col] = nextWidth;
      const nextSheets = current.sheets.slice();
      nextSheets[sheetIndex] = { ...target, colWidths: nextWidths };
      onPatchTab(current.id, { sheets: nextSheets });
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // 切回激活态时透明恢复离开前的滚动位置
  const scrollRef = useRef(scroll);
  scrollRef.current = scroll;
  useEffect(() => {
    if (!active) return;
    const el = viewportRef.current;
    if (!el) return;
    const { top, left } = scrollRef.current;
    if (el.scrollTop !== top || el.scrollLeft !== left) {
      el.scrollTo({ top, left });
    }
  }, [active]);

  // 鼠标拖拽选区结束监听
  useEffect(() => {
    if (!draggingSelection) return;
    const stop = () => setDraggingSelection(false);
    window.addEventListener('pointerup', stop);
    return () => window.removeEventListener('pointerup', stop);
  }, [draggingSelection]);

  // 计算可见行与列区间
  const visibleRowStart = Math.max(0, Math.floor((scroll.top - COL_HEADER_HEIGHT) / DEFAULT_ROW_HEIGHT) - ROW_OVERSCAN);
  const visibleRowEnd = Math.min(
    displayRows - 1,
    Math.ceil((scroll.top + viewportSize.height) / DEFAULT_ROW_HEIGHT) + ROW_OVERSCAN,
  );
  const visibleColStart = Math.max(0, findColAtOffset(colOffsets, scroll.left + ROW_HEADER_WIDTH) - COL_OVERSCAN);
  const visibleColEnd = Math.min(
    displayCols - 1,
    findColAtOffset(colOffsets, scroll.left + viewportSize.width) + COL_OVERSCAN,
  );

  // 收集要渲染的合并起点（包含起点在视口外但跨入视口内的合并单元格）
  const extraMergedOrigins = useMemo(() => {
    const extras: SheetMerge[] = [];
    for (const merge of sheet.merges) {
      if (merge.endRow < visibleRowStart || merge.startRow > visibleRowEnd) continue;
      if (merge.endCol < visibleColStart || merge.startCol > visibleColEnd) continue;
      if (merge.startRow < visibleRowStart || merge.startCol < visibleColStart) {
        extras.push(merge);
      }
    }
    return extras;
  }, [sheet.merges, visibleRowStart, visibleRowEnd, visibleColStart, visibleColEnd]);

  const activeCell = selection.focus;
  const activeFormula = getCellFormula(sheet, activeCell.row, activeCell.col);
  const activeValue = getCellValue(sheet, activeCell.row, activeCell.col);
  const selectionLabel =
    selectedRange.startRow === selectedRange.endRow && selectedRange.startCol === selectedRange.endCol
      ? cellAddress(selectedRange.startRow, selectedRange.startCol)
      : `${cellAddress(selectedRange.startRow, selectedRange.startCol)}:${cellAddress(selectedRange.endRow, selectedRange.endCol)}`;

  const switchSheet = (index: number) => {
    if (index === sheetIndex) return;
    if (editing) finishEditing(true);
    setFormulaDraft(null);
    setSelection({ anchor: { row: 0, col: 0 }, focus: { row: 0, col: 0 } });
    onPatchTab(tab.id, { activeSheet: index });
    viewportRef.current?.scrollTo({ top: 0, left: 0 });
  };

  const renderCell = (row: number, col: number, merge?: SheetMerge) => {
    const key = cellKey(row, col);
    const left = colOffsets[col];
    const width = merge ? colOffsets[merge.endCol + 1] - colOffsets[merge.startCol] : colWidths[col];
    const top = COL_HEADER_HEIGHT + row * DEFAULT_ROW_HEIGHT;
    const height = merge ? (merge.endRow - merge.startRow + 1) * DEFAULT_ROW_HEIGHT : DEFAULT_ROW_HEIGHT;
    const value = getCellValue(sheet, row, col);
    const hasFormula = Boolean(sheet.formulas[key]);
    const isActive = activeCell.row === row && activeCell.col === col;
    const inRange =
      row >= selectedRange.startRow && row <= selectedRange.endRow &&
      col >= selectedRange.startCol && col <= selectedRange.endCol;
    const isMatch = matchSet.has(key);
    const isCurrentMatch = activeMatch?.row === row && activeMatch?.col === col;
    const isNumeric = Boolean(value) && NUMERIC_PATTERN.test(value.trim());

    return <div
      key={key}
      role="gridcell"
      data-row={row}
      data-col={col}
      data-active={isActive ? 'true' : 'false'}
      data-in-range={inRange && !isActive ? 'true' : 'false'}
      data-match={isMatch ? 'true' : 'false'}
      data-current-match={isCurrentMatch ? 'true' : 'false'}
      data-has-formula={hasFormula ? 'true' : 'false'}
      data-numeric={isNumeric ? 'true' : 'false'}
      className={`sheet-cell${merge ? ' is-merged' : ''}`}
      style={{ left, top, width, height }}
      title={hasFormula ? `${value}\n公式：${sheet.formulas[key]}` : value || undefined}
      onPointerDown={event => {
        if (event.button !== 0) return;
        if (editing && (editing.row !== row || editing.col !== col)) {
          finishEditing(true);
        }
        setFormulaDraft(null);
        const coord = { row, col };
        if (event.shiftKey) {
          setSelection(prev => ({ anchor: prev.anchor, focus: coord }));
        } else {
          setSelection({ anchor: coord, focus: coord });
          setDraggingSelection(true);
        }
        viewportRef.current?.focus({ preventScroll: true });
      }}
      onPointerEnter={() => {
        if (!draggingSelection) return;
        setSelection(prev => ({ anchor: prev.anchor, focus: { row, col } }));
      }}
      onDoubleClick={() => startEditing(row, col)}
    >
      <span className="sheet-cell-text">{value}</span>
    </div>;
  };

  const renderedCells = [];
  const renderedColHeaders = [];
  const renderedRowHeaders = [];

  // 非激活后台表格暂停渲染单元格与行列头 DOM，切回时瞬时恢复滚屏与选区，降低多标签内存占用
  if (active) {
    for (const merge of extraMergedOrigins) {
      renderedCells.push(renderCell(merge.startRow, merge.startCol, merge));
    }
    for (let r = visibleRowStart; r <= visibleRowEnd; r++) {
      for (let c = visibleColStart; c <= visibleColEnd; c++) {
        const key = cellKey(r, c);
        if (coveredByMerge.has(key)) continue;
        renderedCells.push(renderCell(r, c, mergeByOrigin.get(key)));
      }
    }

    for (let c = visibleColStart; c <= visibleColEnd; c++) {
      const isColSelected = c >= selectedRange.startCol && c <= selectedRange.endCol;
      renderedColHeaders.push(
        <div
          key={c}
          role="columnheader"
          className="sheet-col-header"
          data-selected={isColSelected ? 'true' : 'false'}
          style={{ left: colOffsets[c], width: colWidths[c], height: COL_HEADER_HEIGHT }}
          onClick={event => {
            const lastRow = Math.max(0, Math.max(sheet.rows, sheet.cells.length) - 1);
            if (event.shiftKey) {
              setSelection(prev => ({ anchor: { row: 0, col: prev.anchor.col }, focus: { row: lastRow, col: c } }));
            } else {
              setSelection({ anchor: { row: 0, col: c }, focus: { row: lastRow, col: c } });
            }
            viewportRef.current?.focus({ preventScroll: true });
          }}
        >
          <span>{columnLabel(c)}</span>
          <div
            className="sheet-col-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label={`调整 ${columnLabel(c)} 列宽`}
            onPointerDown={event => startResizeColumn(c, event)}
          />
        </div>,
      );
    }

    for (let r = visibleRowStart; r <= visibleRowEnd; r++) {
      const isRowSelected = r >= selectedRange.startRow && r <= selectedRange.endRow;
      renderedRowHeaders.push(
        <div
          key={r}
          role="rowheader"
          className="sheet-row-header"
          data-selected={isRowSelected ? 'true' : 'false'}
          style={{ top: r * DEFAULT_ROW_HEIGHT, width: ROW_HEADER_WIDTH, height: DEFAULT_ROW_HEIGHT }}
          onClick={event => {
            const lastCol = Math.max(0, Math.max(sheet.cols, 1) - 1);
            if (event.shiftKey) {
              setSelection(prev => ({ anchor: { row: prev.anchor.row, col: 0 }, focus: { row: r, col: lastCol } }));
            } else {
              setSelection({ anchor: { row: r, col: 0 }, focus: { row: r, col: lastCol } });
            }
            viewportRef.current?.focus({ preventScroll: true });
          }}
        >
          {r + 1}
        </div>,
      );
    }
  }

  const editorMerge = editing ? mergeByOrigin.get(cellKey(editing.row, editing.col)) : undefined;
  const editorStyle = editing
    ? {
      left: colOffsets[editing.col],
      top: COL_HEADER_HEIGHT + editing.row * DEFAULT_ROW_HEIGHT,
      width: editorMerge
        ? colOffsets[editorMerge.endCol + 1] - colOffsets[editorMerge.startCol]
        : colWidths[editing.col],
      height: editorMerge
        ? (editorMerge.endRow - editorMerge.startRow + 1) * DEFAULT_ROW_HEIGHT
        : DEFAULT_ROW_HEIGHT,
    }
    : undefined;

  const isSaveAsOnly = tab.editableMode === 'saveAsOnly';
  const formatLabel = formatDisplayName(tab.format);
  const statusSubtitle = sheet.truncated
    ? `大表已截断预览（共 ${sheet.totalRows} 行 × ${sheet.totalCols} 列），只读保护`
    : isSaveAsOnly
      ? '受保护格式：可编辑并通过顶栏“另存为”导出 .xlsx / .csv'
      : isDelimitedFormat(tab.format)
        ? `${tab.encoding ?? 'UTF-8'}${tab.bom ? ' BOM' : ''} · 可直接保存`
        : '增量保存（保留原样式与多工作表）';

  return <div
    id={'document-pane-' + tab.id}
    className="document-pane sheet-pane"
    data-active={active}
    data-format={tab.format}
    data-editable-mode={tab.editableMode}
    role="tabpanel"
    aria-labelledby={'document-tab-' + tab.id}
    aria-hidden={!active}
    inert={!active}
  >
    <div className="sheet-formula-bar" role="region" aria-label="单元格编辑栏">
      <span className="sheet-cell-badge" title="当前选区">{selectionLabel}</span>
      <span className="sheet-fx-tag" data-formula={activeFormula ? 'true' : 'false'} title={activeFormula ? `公式：${activeFormula}` : '单元格内容'}>
        fx
      </span>
      <input
        type="text"
        className="sheet-formula-input"
        aria-label="单元格内容编辑栏"
        disabled={editingBlocked}
        value={formulaDraft !== null ? formulaDraft : (editing ? editing.value : activeValue)}
        placeholder={activeFormula ? `值：${activeValue}（公式 ${activeFormula}）` : '双击单元格或在此输入内容…'}
        onFocus={() => {
          if (editing) finishEditing(true);
          setFormulaDraft(activeValue);
        }}
        onChange={event => setFormulaDraft(event.target.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            if (formulaDraft !== null) {
              commitCellValue(activeCell.row, activeCell.col, formulaDraft);
              setFormulaDraft(null);
            }
            viewportRef.current?.focus({ preventScroll: true });
          } else if (event.key === 'Escape') {
            event.preventDefault();
            setFormulaDraft(null);
            viewportRef.current?.focus({ preventScroll: true });
          }
        }}
        onBlur={() => {
          if (formulaDraft !== null) {
            commitCellValue(activeCell.row, activeCell.col, formulaDraft);
            setFormulaDraft(null);
          }
        }}
      />
      {activeFormula && <span className="sheet-formula-hint" title={`原公式：${activeFormula}；直接修改将覆盖公式为纯值`}>
        {activeFormula} · 修改将覆盖公式
      </span>}
    </div>

    {sheet.truncated && <div className="sheet-readonly-banner" role="status">
      当前工作表超出单次加载保护上限（实际 {sheet.totalRows} 行 × {sheet.totalCols} 列，当前展示前 {sheet.rows} 行 × {sheet.cols} 列），已自动启用只读保护。
    </div>}

    {findOpen && <SheetFindBar
      query={findQuery}
      caseSensitive={findCaseSensitive}
      matchIndex={findIndex}
      matchCount={findMatches.length}
      focusSignal={findFocusSignal}
      onQueryChange={setFindQuery}
      onToggleCase={() => setFindCaseSensitive(v => !v)}
      onStep={stepFind}
      onClose={() => {
        setFindOpen(false);
        viewportRef.current?.focus({ preventScroll: true });
      }}
    />}

    <div
      ref={viewportRef}
      className="sheet-grid-viewport"
      role="grid"
      aria-label={`${tab.name} - ${sheet.name}`}
      aria-rowcount={displayRows}
      aria-colcount={displayCols}
      tabIndex={0}
      onScroll={event => {
        const el = event.currentTarget;
        setScroll({ top: el.scrollTop, left: el.scrollLeft });
      }}
      onKeyDown={onGridKeyDown}
      onPaste={onGridPaste}
    >
      <div className="sheet-grid-canvas" style={{ width: totalWidth, height: totalHeight }}>
        <div
          className="sheet-corner-cell"
          style={{ width: ROW_HEADER_WIDTH, height: COL_HEADER_HEIGHT }}
          title="全选数据区域"
          onClick={() => {
            const maxR = Math.max(0, Math.max(sheet.rows, sheet.cells.length) - 1);
            const maxC = Math.max(0, Math.max(sheet.cols, 1) - 1);
            setSelection({ anchor: { row: 0, col: 0 }, focus: { row: maxR, col: maxC } });
            viewportRef.current?.focus({ preventScroll: true });
          }}
        />
        <div className="sheet-col-headers" style={{ width: totalWidth, height: COL_HEADER_HEIGHT, marginTop: -COL_HEADER_HEIGHT }}>
          {renderedColHeaders}
        </div>
        <div className="sheet-row-headers" style={{ width: ROW_HEADER_WIDTH, height: displayRows * DEFAULT_ROW_HEIGHT }}>
          {renderedRowHeaders}
        </div>
        {renderedCells}
        {editing && editorStyle && <input
          ref={editorRef}
          type="text"
          className="sheet-cell-editor"
          aria-label={`编辑单元格 ${cellAddress(editing.row, editing.col)}`}
          style={editorStyle}
          value={editing.value}
          onChange={event => setEditing(prev => prev ? { ...prev, value: event.target.value } : null)}
          onBlur={() => finishEditing(true)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter') {
              event.preventDefault();
              finishEditing(true, { dRow: event.shiftKey ? -1 : 1, dCol: 0 });
            } else if (event.key === 'Tab') {
              event.preventDefault();
              finishEditing(true, { dRow: 0, dCol: event.shiftKey ? -1 : 1 });
            } else if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              finishEditing(false);
            }
          }}
        />}
      </div>
    </div>

    <footer className="sheet-footer" role="region" aria-label="工作表切换栏">
      <div className="sheet-tabs" role="tablist" aria-label="工作表列表">
        {tab.sheets.map((item, idx) => <button
          key={`${item.name}-${idx}`}
          type="button"
          role="tab"
          className="sheet-tab-btn"
          aria-selected={idx === sheetIndex}
          onClick={() => switchSheet(idx)}
        >
          {item.name}
        </button>)}
      </div>
      <div className="sheet-footer-meta">
        <span>{sheet.rows} 行 × {sheet.cols} 列</span>
        <span>{formatLabel}{tab.encoding ? ` · ${tab.encoding}` : ''}{isSaveAsOnly ? ' · 只读' : ''}</span>
      </div>
    </footer>

    <FloatingActionDock
      label="表格操作"
      disabled={busy}
      footerOffset={FOOTER_HEIGHT}
      badge={<div className="sheet-dock-meta">
        <strong>{formatLabel} · {isSaveAsOnly ? '受保护只读' : '可编辑'}</strong>
        <span>{statusSubtitle}</span>
      </div>}
    >
      <button type="button" disabled={busy} onClick={openFind}>
        <Search20Regular /><span>查找</span><kbd>Ctrl+F</kbd>
      </button>
      {!editingBlocked && <section aria-label="行操作">
        <button type="button" disabled={busy} onClick={appendRowAtEnd}>
          <Add16Regular /><span>末尾新增行</span>
        </button>
        <button type="button" disabled={busy} onClick={insertRowAboveCurrent}>
          <Add16Regular /><span>在当前行上方插入行</span>
        </button>
        <button
          type="button"
          disabled={busy || Math.max(sheet.rows, sheet.cells.length) === 0 || selectedRange.startRow >= Math.max(sheet.rows, sheet.cells.length)}
          onClick={deleteCurrentRow}
        >
          <Delete16Regular /><span>删除当前行（第 {selectedRange.startRow + 1} 行）</span>
        </button>
      </section>}
      <section aria-label="复制选区">
        <button type="button" disabled={busy} onClick={() => copySelection('markdown')}>
          <Copy16Regular /><span>复制选区为 Markdown</span>
        </button>
        <button type="button" disabled={busy} onClick={() => copySelection('csv')}>
          <Copy16Regular /><span>复制选区为 CSV</span>
        </button>
      </section>
      <section aria-label="显示与编码">
        {isDelimitedFormat(tab.format) && onChangeEncoding && <button
          type="button"
          disabled={busy || Boolean(tab.dirty)}
          title={tab.dirty ? '请先保存当前修改后再切换编码' : '使用其他字符编码重新读取此表格'}
          onClick={onChangeEncoding}
        >
          <span>切换编码</span><kbd>{tab.encoding ?? 'UTF-8'}</kbd>
        </button>}
        <CommandMenu label="滚动条显示" closeParent trigger={<>滚动条显示</>}>
          {scrollbarOptions.map(([mode, label]) => <button key={mode} aria-pressed={mode === scrollbarMode}
            onClick={() => onScrollbar(mode)}>{label}</button>)}
        </CommandMenu>
      </section>
    </FloatingActionDock>
  </div>;
}

export default SheetPane;
