import {
  useCallback, useDeferredValue, useEffect, useMemo, useRef, useState,
  type ClipboardEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent,
} from 'react';
import type { ScrollbarMode } from '../local/repository';
import { copyText } from '../text/document';
import { InlineFindBar } from '../ui/InlineFindBar';
import { EMPTY_HISTORY, type DocumentCommandHandle, type HistoryState } from '../workspace/document-commands';
import { SheetDock } from './SheetDock';
import { SheetFooter } from './SheetFooter';
import { SheetFormulaBar } from './SheetFormulaBar';
import {
  COL_HEADER_HEIGHT, DEFAULT_COL_WIDTH, DEFAULT_ROW_HEIGHT, MAX_COL_WIDTH, MIN_COL_WIDTH, ROW_HEADER_WIDTH,
  SheetHistoryStack, applyCellDeltas, cellAddress, cellKey, columnLabel, deleteSheetRow, formatDisplayName,
  getCellFormula, getCellValue, insertSheetRow, isDelimitedFormat, normalizeRange, parseClipboardGrid,
  restoreDeletedRow, serializeRangeAsCsv, serializeRangeAsMarkdown, serializeRangeAsTsv, sheetDisplayCols,
  sheetDisplayRows,
  type CellCoord, type SheetCellDelta, type SheetData, type SheetHistoryEntry, type SheetMerge, type SheetTab,
} from './sheet';
import './sheet.css';

type Props = {
  tab: SheetTab; active: boolean; busy: boolean; scrollbarMode: ScrollbarMode;
  registerCommand: (id: string, handle: DocumentCommandHandle | null) => void;
  onHistoryChange: (id: string, history: HistoryState) => void;
  onPatchTab: (id: string, patch: Partial<SheetTab>) => void;
  onChangeEncoding?: () => void;
  onScrollbar: (mode: ScrollbarMode) => void;
  onCopy: (message: string) => void;
  onError: (message: string) => void;
};

type EditingState = { row: number; col: number; value: string; initial: string };
const NUMERIC_PATTERN = /^-?\d+(?:\.\d+)?%?$/;
const FOOTER_HEIGHT = 32;
const ROW_OVERSCAN = 4;
const COL_OVERSCAN = 3;
const EMPTY_SHEET: SheetData = { name: 'Sheet1', rows: 0, cols: 0, totalRows: 0, totalCols: 0, truncated: false, cells: [], formulas: {}, merges: [], colWidths: [] };

function findColAtOffset(offsets: number[], x: number): number {
  let lo = 0, hi = offsets.length - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid + 1] <= x) lo = mid + 1;
    else if (offsets[mid] > x) hi = mid - 1;
    else return mid;
  }
  return Math.max(0, Math.min(offsets.length - 2, lo));
}

export function SheetPane({
  tab, active, busy, scrollbarMode, registerCommand, onHistoryChange, onPatchTab, onChangeEncoding, onScrollbar, onCopy, onError,
}: Props) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLInputElement>(null);
  const historyRef = useRef(new SheetHistoryStack());
  const tabRef = useRef(tab); tabRef.current = tab;
  const scrollRef = useRef({ top: 0, left: 0 });

  const [viewportSize, setViewportSize] = useState({ width: 800, height: 480 });
  const [scrollWindow, setScrollWindow] = useState({ rowStart: 0, rowEnd: 30, colStart: 0, colEnd: 16 });
  const [resizingCol, setResizingCol] = useState<{ col: number; width: number } | null>(null);
  const [selection, setSelection] = useState<{ anchor: CellCoord; focus: CellCoord }>({ anchor: { row: 0, col: 0 }, focus: { row: 0, col: 0 } });
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [formulaDraft, setFormulaDraft] = useState<string | null>(null);
  const [draggingSelection, setDraggingSelection] = useState(false);

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findIndex, setFindIndex] = useState(0);
  const [findFocusSignal, setFindFocusSignal] = useState(0);

  const prevSavedVersion = useRef(tab.savedVersion);
  const prevResetKey = useRef(`${tab.id}:${tab.revision}:${tab.encoding ?? ''}`);

  useEffect(() => {
    const key = `${tab.id}:${tab.revision}:${tab.encoding ?? ''}`;
    if (key !== prevResetKey.current) {
      prevResetKey.current = key;
      if (!tab.dirty && tab.version === 0) {
        historyRef.current.clear(); onHistoryChange(tab.id, EMPTY_HISTORY);
        setEditing(null); setFormulaDraft(null);
      } else if (tab.savedVersion !== prevSavedVersion.current) historyRef.current.markSaved();
    } else if (tab.savedVersion !== prevSavedVersion.current) historyRef.current.markSaved();
    prevSavedVersion.current = tab.savedVersion;
  }, [tab.id, tab.revision, tab.encoding, tab.dirty, tab.version, tab.savedVersion, onHistoryChange]);

  const sheetIndex = Math.max(0, Math.min(tab.activeSheet, Math.max(0, tab.sheets.length - 1)));
  const sheet = tab.sheets[sheetIndex] ?? EMPTY_SHEET;
  const displayRows = sheetDisplayRows(sheet);
  const displayCols = sheetDisplayCols(sheet);
  const editingBlocked = sheet.truncated;

  const colWidths = useMemo(
    () => Array.from({ length: displayCols }, (_, c) => resizingCol?.col === c ? resizingCol.width : (sheet.colWidths[c] || DEFAULT_COL_WIDTH)),
    [sheet.colWidths, displayCols, resizingCol],
  );
  const colOffsets = useMemo(() => {
    const offsets = new Array<number>(displayCols + 1);
    offsets[0] = ROW_HEADER_WIDTH;
    for (let c = 0; c < displayCols; c++) offsets[c + 1] = offsets[c] + colWidths[c];
    return offsets;
  }, [colWidths, displayCols]);

  const totalWidth = colOffsets[displayCols];
  const totalHeight = COL_HEADER_HEIGHT + displayRows * DEFAULT_ROW_HEIGHT;

  const { mergeByOrigin, coveredByMerge } = useMemo(() => {
    const byOrigin = new Map<string, SheetMerge>(), covered = new Map<string, SheetMerge>();
    for (const m of sheet.merges) {
      if (m.endRow < m.startRow || m.endCol < m.startCol || (m.startRow === m.endRow && m.startCol === m.endCol)) continue;
      byOrigin.set(cellKey(m.startRow, m.startCol), m);
      for (let r = m.startRow; r <= m.endRow; r++) {
        for (let c = m.startCol; c <= m.endCol; c++) {
          if (r !== m.startRow || c !== m.startCol) covered.set(cellKey(r, c), m);
        }
      }
    }
    return { mergeByOrigin: byOrigin, coveredByMerge: covered };
  }, [sheet.merges]);

  const normalizeCoord = useCallback((coord: CellCoord): CellCoord => {
    const clamped = { row: Math.max(0, Math.min(displayRows - 1, coord.row)), col: Math.max(0, Math.min(displayCols - 1, coord.col)) };
    const merged = coveredByMerge.get(cellKey(clamped.row, clamped.col));
    return merged ? { row: merged.startRow, col: merged.startCol } : clamped;
  }, [displayRows, displayCols, coveredByMerge]);

  const selectedRange = useMemo(() => normalizeRange(selection.anchor, selection.focus), [selection.anchor, selection.focus]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) setViewportSize({ width: r.width, height: r.height }); };
    const observer = new ResizeObserver(measure);
    observer.observe(el); measure();
    return () => observer.disconnect();
  }, []);

  const scrollCellIntoView = useCallback((row: number, col: number) => {
    const el = viewportRef.current;
    if (!el) return;
    const top = COL_HEADER_HEIGHT + row * DEFAULT_ROW_HEIGHT, bottom = top + DEFAULT_ROW_HEIGHT;
    const left = colOffsets[col] ?? ROW_HEADER_WIDTH, right = colOffsets[col + 1] ?? (left + DEFAULT_COL_WIDTH);
    const nextTop = top - COL_HEADER_HEIGHT < el.scrollTop ? Math.max(0, top - COL_HEADER_HEIGHT)
      : bottom > el.scrollTop + el.clientHeight ? Math.max(0, bottom - el.clientHeight + 4) : el.scrollTop;
    const nextLeft = left - ROW_HEADER_WIDTH < el.scrollLeft ? Math.max(0, left - ROW_HEADER_WIDTH)
      : right > el.scrollLeft + el.clientWidth ? Math.max(0, right - el.clientWidth + 4) : el.scrollLeft;
    if (nextTop !== el.scrollTop || nextLeft !== el.scrollLeft) el.scrollTo({ top: nextTop, left: nextLeft });
  }, [colOffsets]);

  const focusViewport = () => viewportRef.current?.focus({ preventScroll: true });
  const selectSingle = useCallback((coord: CellCoord, scroll = false) => {
    setSelection({ anchor: coord, focus: coord });
    if (scroll) scrollCellIntoView(coord.row, coord.col);
  }, [scrollCellIntoView]);

  const applySheetChange = useCallback((targetSheetIndex: number, nextSheet: SheetData, switchActive = false) => {
    const current = tabRef.current;
    const nextSheets = current.sheets.slice();
    nextSheets[targetSheetIndex] = nextSheet;
    onPatchTab(current.id, {
      sheets: nextSheets,
      ...(switchActive ? { activeSheet: targetSheetIndex } : {}),
      patches: historyRef.current.computePendingPatches(),
      version: current.version + 1,
      dirty: historyRef.current.isDirty,
    });
    onHistoryChange(current.id, historyRef.current.state());
  }, [onPatchTab, onHistoryChange]);

  const commitHistoryEntry = useCallback((entry: SheetHistoryEntry) => {
    const targetSheet = tabRef.current.sheets[entry.sheetIndex];
    if (!targetSheet) return;
    const nextSheet = entry.kind === 'cells' ? applyCellDeltas(targetSheet, entry.deltas, 'forward')
      : entry.kind === 'insertRow' ? insertSheetRow(targetSheet, entry.row)
      : deleteSheetRow(targetSheet, entry.row).sheet;
    historyRef.current.push(entry);
    applySheetChange(entry.sheetIndex, nextSheet);
  }, [applySheetChange]);

  const applyUndoRedo = useCallback((direction: 'undo' | 'redo') => {
    setEditing(null); setFormulaDraft(null);
    const current = tabRef.current;
    const entry = direction === 'undo' ? historyRef.current.popUndo() : historyRef.current.popRedo();
    if (!entry) { onHistoryChange(current.id, historyRef.current.state()); return; }
    const targetSheet = current.sheets[entry.sheetIndex];
    if (!targetSheet) return;
    const isUndo = direction === 'undo';
    let nextSheet: SheetData;
    let jumpCoord: CellCoord | null = null;
    if (entry.kind === 'cells') {
      nextSheet = applyCellDeltas(targetSheet, entry.deltas, isUndo ? 'backward' : 'forward');
      if (entry.deltas[0]) jumpCoord = { row: entry.deltas[0].row, col: entry.deltas[0].col };
    } else if (entry.kind === 'insertRow') {
      nextSheet = isUndo ? deleteSheetRow(targetSheet, entry.row).sheet : insertSheetRow(targetSheet, entry.row);
      jumpCoord = { row: Math.max(0, entry.row), col: 0 };
    } else {
      nextSheet = isUndo ? restoreDeletedRow(targetSheet, entry.row, entry.removedCells, entry.removedFormulas) : deleteSheetRow(targetSheet, entry.row).sheet;
      jumpCoord = { row: Math.max(0, entry.row), col: 0 };
    }
    applySheetChange(entry.sheetIndex, nextSheet, true);
    if (jumpCoord) selectSingle(jumpCoord, true);
  }, [applySheetChange, onHistoryChange, selectSingle]);

  const openFind = useCallback(() => { setFindOpen(true); setFindFocusSignal(n => n + 1); }, []);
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
    return () => registerCommand(tab.id, null);
  }, [tab.id, registerCommand, onHistoryChange]);

  const deferredFindQuery = useDeferredValue(findQuery);
  const findMatches = useMemo<CellCoord[]>(() => {
    if (!findOpen || !deferredFindQuery) return [];
    const needle = findCaseSensitive ? deferredFindQuery : deferredFindQuery.toLowerCase();
    const hits: CellCoord[] = [];
    for (let r = 0; r < sheet.cells.length; r++) {
      const row = sheet.cells[r];
      if (!row) continue;
      for (let c = 0; c < row.length; c++) {
        const value = row[c];
        if (!value) continue;
        if ((findCaseSensitive ? value : value.toLowerCase()).includes(needle)) {
          hits.push({ row: r, col: c });
          if (hits.length >= 2000) return hits;
        }
      }
    }
    return hits;
  }, [findOpen, deferredFindQuery, findCaseSensitive, sheet.cells]);

  const matchSet = useMemo(() => new Set(findMatches.map(h => cellKey(h.row, h.col))), [findMatches]);
  const activeMatch = findMatches.length > 0 ? findMatches[findIndex % findMatches.length] : null;

  useEffect(() => {
    setFindIndex(0);
    if (findMatches.length > 0) selectSingle(findMatches[0], true);
  }, [findQuery, findCaseSensitive, sheetIndex]);

  const stepFind = useCallback((delta: 1 | -1) => {
    if (!findMatches.length) return;
    setFindIndex(prev => {
      const next = (prev + delta + findMatches.length) % findMatches.length;
      if (findMatches[next]) selectSingle(findMatches[next], true);
      return next;
    });
  }, [findMatches, selectSingle]);

  const startEditing = useCallback((row: number, col: number, seedValue?: string) => {
    if (editingBlocked) return;
    const coord = normalizeCoord({ row, col });
    const currentValue = getCellValue(sheet, coord.row, coord.col);
    selectSingle(coord);
    setEditing({ row: coord.row, col: coord.col, value: seedValue ?? currentValue, initial: currentValue });
    setFormulaDraft(null);
    requestAnimationFrame(() => {
      const input = editorRef.current;
      if (!input) return;
      input.focus();
      if (seedValue === undefined) input.setSelectionRange(input.value.length, input.value.length);
    });
  }, [editingBlocked, normalizeCoord, sheet, selectSingle]);

  const commitCellValue = useCallback((row: number, col: number, nextValue: string) => {
    if (editingBlocked) return;
    const current = tabRef.current.sheets[sheetIndex];
    if (!current) return;
    const before = getCellValue(current, row, col);
    if (before === nextValue) return;
    commitHistoryEntry({ kind: 'cells', sheetIndex, deltas: [{ row, col, before, after: nextValue, beforeFormula: getCellFormula(current, row, col) }] });
  }, [editingBlocked, sheetIndex, commitHistoryEntry]);

  const finishEditing = useCallback((commit: boolean, move?: { dRow: number; dCol: number }) => {
    setEditing(current => {
      if (!current) return null;
      if (commit && current.value !== current.initial) commitCellValue(current.row, current.col, current.value);
      if (move) selectSingle(normalizeCoord({ row: current.row + move.dRow, col: current.col + move.dCol }), true);
      return null;
    });
    requestAnimationFrame(focusViewport);
  }, [commitCellValue, normalizeCoord, selectSingle]);

  const clearSelectionCells = useCallback(() => {
    if (editingBlocked) return;
    const current = tabRef.current.sheets[sheetIndex];
    if (!current) return;
    const deltas: SheetCellDelta[] = [];
    for (let r = selectedRange.startRow; r <= selectedRange.endRow; r++) {
      for (let c = selectedRange.startCol; c <= selectedRange.endCol; c++) {
        if (coveredByMerge.has(cellKey(r, c))) continue;
        const before = getCellValue(current, r, c);
        if (before !== '') deltas.push({ row: r, col: c, before, after: '', beforeFormula: getCellFormula(current, r, c) });
      }
    }
    if (deltas.length) commitHistoryEntry({ kind: 'cells', sheetIndex, deltas });
  }, [editingBlocked, sheetIndex, selectedRange, coveredByMerge, commitHistoryEntry]);

  const appendRowAtEnd = useCallback(() => {
    if (editingBlocked) return;
    const current = tabRef.current.sheets[sheetIndex];
    if (!current) return;
    const insertAt = Math.max(current.rows, current.cells.length);
    commitHistoryEntry({ kind: 'insertRow', sheetIndex, row: insertAt });
    selectSingle({ row: insertAt, col: 0 });
    requestAnimationFrame(() => scrollCellIntoView(insertAt, 0));
  }, [editingBlocked, sheetIndex, commitHistoryEntry, selectSingle, scrollCellIntoView]);

  const insertRowAboveCurrent = useCallback(() => {
    if (editingBlocked) return;
    commitHistoryEntry({ kind: 'insertRow', sheetIndex, row: selectedRange.startRow });
    selectSingle({ row: selectedRange.startRow, col: selectedRange.startCol });
  }, [editingBlocked, sheetIndex, selectedRange.startRow, selectedRange.startCol, commitHistoryEntry, selectSingle]);

  const deleteCurrentRow = useCallback(() => {
    if (editingBlocked) return;
    const current = tabRef.current.sheets[sheetIndex];
    const rowIndex = selectedRange.startRow;
    const maxDataRow = current ? Math.max(current.rows, current.cells.length) : 0;
    if (!current || maxDataRow === 0 || rowIndex >= maxDataRow) return;
    const { removedCells, removedFormulas } = deleteSheetRow(current, rowIndex);
    commitHistoryEntry({ kind: 'deleteRow', sheetIndex, row: rowIndex, removedCells, removedFormulas });
    selectSingle({ row: Math.max(0, Math.min(rowIndex, maxDataRow - 2)), col: selectedRange.startCol });
  }, [editingBlocked, sheetIndex, selectedRange.startRow, selectedRange.startCol, commitHistoryEntry, selectSingle]);

  const copySelection = useCallback((mode: 'tsv' | 'csv' | 'markdown') => {
    const content = mode === 'markdown' ? serializeRangeAsMarkdown(sheet, selectedRange) : mode === 'csv' ? serializeRangeAsCsv(sheet, selectedRange) : serializeRangeAsTsv(sheet, selectedRange);
    const label = mode === 'markdown' ? '已复制选区为 Markdown' : mode === 'csv' ? '已复制选区为 CSV' : '已复制选区';
    void copyText(content).then(() => onCopy(label), err => onError(String(err)));
  }, [sheet, selectedRange, onCopy, onError]);

  const onGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (editing || event.nativeEvent.isComposing || event.keyCode === 229 || (event.target as Element).closest('input,textarea')) return;
    const { focus, anchor } = selection;
    const ctrl = event.ctrlKey || event.metaKey;
    const keyLower = event.key.toLowerCase();
    if (ctrl && keyLower === 'c') { event.preventDefault(); copySelection('tsv'); return; }
    if (ctrl && keyLower === 'a') {
      event.preventDefault();
      setSelection({ anchor: { row: 0, col: 0 }, focus: { row: Math.max(0, Math.max(sheet.rows, sheet.cells.length) - 1), col: Math.max(0, sheet.cols - 1) } });
      return;
    }
    const moveTo = (row: number, col: number, extend: boolean) => {
      event.preventDefault();
      const target = normalizeCoord({ row, col });
      setSelection(extend ? { anchor, focus: target } : { anchor: target, focus: target });
      scrollCellIntoView(target.row, target.col);
    };
    const pageStep = Math.max(1, Math.floor(viewportSize.height / DEFAULT_ROW_HEIGHT) - 2);
    const deltas: Record<string, [number, number]> = {
      ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
      PageUp: [-pageStep, 0], PageDown: [pageStep, 0],
    };
    if (deltas[event.key]) { const [dr, dc] = deltas[event.key]; moveTo(focus.row + dr, focus.col + dc, event.shiftKey); return; }
    if (event.key === 'Tab') { moveTo(focus.row, focus.col + (event.shiftKey ? -1 : 1), false); return; }
    if (event.key === 'Home') { moveTo(ctrl ? 0 : focus.row, 0, event.shiftKey); return; }
    if (event.key === 'End') { moveTo(ctrl ? Math.max(0, Math.max(sheet.rows, sheet.cells.length) - 1) : focus.row, Math.max(0, sheet.cols - 1), event.shiftKey); return; }
    if (event.key === 'Enter' || event.key === 'F2') { if (!editingBlocked) { event.preventDefault(); startEditing(focus.row, focus.col); } return; }
    if (event.key === 'Delete' || event.key === 'Backspace') { if (!editingBlocked) { event.preventDefault(); clearSelectionCells(); } return; }
    if (!editingBlocked && !ctrl && !event.altKey && event.key.length === 1) { event.preventDefault(); startEditing(focus.row, focus.col, event.key); }
  };

  const onGridPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (editing || editingBlocked || (event.target as Element).closest('input,textarea')) return;
    const text = event.clipboardData.getData('text/plain');
    if (!text) return;
    event.preventDefault();
    const matrix = parseClipboardGrid(text);
    const current = tabRef.current.sheets[sheetIndex];
    if (!current) return;
    const { startRow, startCol } = selectedRange;
    const deltas: SheetCellDelta[] = [];
    for (let r = 0; r < matrix.length && startRow + r < 50_000; r++) {
      const line = matrix[r];
      for (let c = 0; c < line.length && startCol + c < 512; c++) {
        const targetRow = startRow + r, targetCol = startCol + c;
        if (coveredByMerge.has(cellKey(targetRow, targetCol))) continue;
        const after = line[c] ?? '', before = getCellValue(current, targetRow, targetCol);
        if (before !== after) deltas.push({ row: targetRow, col: targetCol, before, after, beforeFormula: getCellFormula(current, targetRow, targetCol) });
      }
    }
    if (deltas.length) commitHistoryEntry({ kind: 'cells', sheetIndex, deltas });
    const maxCols = matrix.reduce((m, row) => Math.max(m, row.length), 1);
    setSelection({
      anchor: { row: startRow, col: startCol },
      focus: { row: Math.min(49_999, startRow + Math.max(0, matrix.length - 1)), col: Math.min(511, startCol + Math.max(0, maxCols - 1)) },
    });
  };

  const startResizeColumn = (col: number, event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault(); event.stopPropagation();
    const startX = event.clientX, startWidth = colWidths[col];
    let latestWidth = startWidth, rafId = 0;
    const onMove = (e: PointerEvent) => {
      latestWidth = Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, Math.round(startWidth + e.clientX - startX)));
      if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; setResizingCol({ col, width: latestWidth }); });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp);
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      setResizingCol(null);
      if (latestWidth !== startWidth) {
        const current = tabRef.current, target = current.sheets[sheetIndex];
        if (!target) return;
        const nextWidths = target.colWidths.slice();
        while (nextWidths.length <= col) nextWidths.push(DEFAULT_COL_WIDTH);
        nextWidths[col] = latestWidth;
        const nextSheets = current.sheets.slice();
        nextSheets[sheetIndex] = { ...target, colWidths: nextWidths };
        onPatchTab(current.id, { sheets: nextSheets });
      }
    };
    window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp);
  };

  const syncScrollWindow = useCallback((top: number, left: number) => {
    const next = {
      rowStart: Math.max(0, Math.floor((top - COL_HEADER_HEIGHT) / DEFAULT_ROW_HEIGHT) - ROW_OVERSCAN),
      rowEnd: Math.min(displayRows - 1, Math.ceil((top + viewportSize.height) / DEFAULT_ROW_HEIGHT) + ROW_OVERSCAN),
      colStart: Math.max(0, findColAtOffset(colOffsets, left + ROW_HEADER_WIDTH) - COL_OVERSCAN),
      colEnd: Math.min(displayCols - 1, findColAtOffset(colOffsets, left + viewportSize.width) + COL_OVERSCAN),
    };
    setScrollWindow(p => p.rowStart === next.rowStart && p.rowEnd === next.rowEnd && p.colStart === next.colStart && p.colEnd === next.colEnd ? p : next);
  }, [displayRows, displayCols, viewportSize.height, viewportSize.width, colOffsets]);

  useEffect(() => { syncScrollWindow(scrollRef.current.top, scrollRef.current.left); }, [syncScrollWindow]);
  useEffect(() => {
    if (!active || !viewportRef.current) return;
    const { top, left } = scrollRef.current;
    if (viewportRef.current.scrollTop !== top || viewportRef.current.scrollLeft !== left) viewportRef.current.scrollTo({ top, left });
  }, [active]);
  useEffect(() => {
    if (!draggingSelection) return;
    const stop = () => setDraggingSelection(false);
    window.addEventListener('pointerup', stop);
    return () => window.removeEventListener('pointerup', stop);
  }, [draggingSelection]);

  const visibleRowStart = Math.min(Math.max(0, displayRows - 1), scrollWindow.rowStart);
  const visibleRowEnd = Math.min(displayRows - 1, scrollWindow.rowEnd);
  const visibleColStart = Math.min(Math.max(0, displayCols - 1), scrollWindow.colStart);
  const visibleColEnd = Math.min(displayCols - 1, scrollWindow.colEnd);

  const extraMergedOrigins = useMemo(() => sheet.merges.filter(m =>
    m.endRow >= visibleRowStart && m.startRow <= visibleRowEnd && m.endCol >= visibleColStart && m.startCol <= visibleColEnd &&
    (m.startRow < visibleRowStart || m.startCol < visibleColStart),
  ), [sheet.merges, visibleRowStart, visibleRowEnd, visibleColStart, visibleColEnd]);

  const activeCell = selection.focus;
  const activeFormula = getCellFormula(sheet, activeCell.row, activeCell.col);
  const activeValue = getCellValue(sheet, activeCell.row, activeCell.col);
  const selectionLabel = selectedRange.startRow === selectedRange.endRow && selectedRange.startCol === selectedRange.endCol
    ? cellAddress(selectedRange.startRow, selectedRange.startCol)
    : `${cellAddress(selectedRange.startRow, selectedRange.startCol)}:${cellAddress(selectedRange.endRow, selectedRange.endCol)}`;

  const cellBox = (row: number, col: number, merge?: SheetMerge) => ({
    left: colOffsets[col],
    top: COL_HEADER_HEIGHT + row * DEFAULT_ROW_HEIGHT,
    width: merge ? colOffsets[merge.endCol + 1] - colOffsets[merge.startCol] : colWidths[col],
    height: merge ? (merge.endRow - merge.startRow + 1) * DEFAULT_ROW_HEIGHT : DEFAULT_ROW_HEIGHT,
  });

  const renderCell = (row: number, col: number, merge?: SheetMerge) => {
    const key = cellKey(row, col);
    const value = getCellValue(sheet, row, col);
    const hasFormula = Boolean(sheet.formulas[key]);
    const isActive = activeCell.row === row && activeCell.col === col;
    const inRange = row >= selectedRange.startRow && row <= selectedRange.endRow && col >= selectedRange.startCol && col <= selectedRange.endCol;
    return <div
      key={key} role="gridcell" data-row={row} data-col={col}
      data-active={String(isActive)} data-in-range={String(inRange && !isActive)}
      data-match={String(matchSet.has(key))} data-current-match={String(activeMatch?.row === row && activeMatch?.col === col)}
      data-has-formula={String(hasFormula)} data-numeric={String(Boolean(value) && NUMERIC_PATTERN.test(value.trim()))}
      className={`sheet-cell${merge ? ' is-merged' : ''}`} style={cellBox(row, col, merge)}
      title={hasFormula ? `${value}\n公式：${sheet.formulas[key]}` : value || undefined}
      onPointerDown={e => {
        if (e.button !== 0) return;
        if (editing && (editing.row !== row || editing.col !== col)) finishEditing(true);
        setFormulaDraft(null);
        const coord = { row, col };
        if (e.shiftKey) setSelection(prev => ({ anchor: prev.anchor, focus: coord }));
        else { setSelection({ anchor: coord, focus: coord }); setDraggingSelection(true); }
        focusViewport();
      }}
      onPointerEnter={() => { if (draggingSelection) setSelection(prev => ({ anchor: prev.anchor, focus: { row, col } })); }}
      onDoubleClick={() => startEditing(row, col)}
    ><span className="sheet-cell-text">{value}</span></div>;
  };

  const renderedCells = [], renderedColHeaders = [], renderedRowHeaders = [];
  if (active) {
    for (const merge of extraMergedOrigins) renderedCells.push(renderCell(merge.startRow, merge.startCol, merge));
    for (let r = visibleRowStart; r <= visibleRowEnd; r++) {
      for (let c = visibleColStart; c <= visibleColEnd; c++) {
        const key = cellKey(r, c);
        if (!coveredByMerge.has(key)) renderedCells.push(renderCell(r, c, mergeByOrigin.get(key)));
      }
    }
    const lastRow = Math.max(0, Math.max(sheet.rows, sheet.cells.length) - 1);
    const lastCol = Math.max(0, Math.max(sheet.cols, 1) - 1);
    for (let c = visibleColStart; c <= visibleColEnd; c++) {
      renderedColHeaders.push(
        <div key={c} role="columnheader" className="sheet-col-header" data-selected={String(c >= selectedRange.startCol && c <= selectedRange.endCol)}
          style={{ left: colOffsets[c], width: colWidths[c], height: COL_HEADER_HEIGHT }}
          onClick={e => { setSelection(prev => ({ anchor: { row: 0, col: e.shiftKey ? prev.anchor.col : c }, focus: { row: lastRow, col: c } })); focusViewport(); }}>
          <span>{columnLabel(c)}</span>
          <div className="sheet-col-resizer" role="separator" aria-orientation="vertical" aria-label={`调整 ${columnLabel(c)} 列宽`}
            onPointerDown={e => startResizeColumn(c, e)} />
        </div>,
      );
    }
    for (let r = visibleRowStart; r <= visibleRowEnd; r++) {
      renderedRowHeaders.push(
        <div key={r} role="rowheader" className="sheet-row-header" data-selected={String(r >= selectedRange.startRow && r <= selectedRange.endRow)}
          style={{ top: r * DEFAULT_ROW_HEIGHT, width: ROW_HEADER_WIDTH, height: DEFAULT_ROW_HEIGHT }}
          onClick={e => { setSelection(prev => ({ anchor: { row: e.shiftKey ? prev.anchor.row : r, col: 0 }, focus: { row: r, col: lastCol } })); focusViewport(); }}>
          {r + 1}
        </div>,
      );
    }
  }

  const isSaveAsOnly = tab.editableMode === 'saveAsOnly';
  const formatLabel = formatDisplayName(tab.format);
  const statusSubtitle = sheet.truncated
    ? `大表已截断预览（共 ${sheet.totalRows} 行 × ${sheet.totalCols} 列），只读保护`
    : isSaveAsOnly ? '受保护格式：可编辑并通过顶栏“另存为”导出 .xlsx / .csv'
    : isDelimitedFormat(tab.format) ? `${tab.encoding ?? 'UTF-8'}${tab.bom ? ' BOM' : ''} · 可直接保存`
    : '增量保存（保留原样式与多工作表）';

  const commitFormula = () => { if (formulaDraft !== null) { commitCellValue(activeCell.row, activeCell.col, formulaDraft); setFormulaDraft(null); } };

  return <div id={'document-pane-' + tab.id} className="document-pane sheet-pane" data-active={active}
    data-format={tab.format} data-editable-mode={tab.editableMode} role="tabpanel"
    aria-labelledby={'document-tab-' + tab.id} aria-hidden={!active} inert={!active}>
    <SheetFormulaBar selectionLabel={selectionLabel} activeFormula={activeFormula} activeValue={activeValue}
      editingValue={editing ? editing.value : null} formulaDraft={formulaDraft} disabled={editingBlocked}
      onFocus={() => { if (editing) finishEditing(true); setFormulaDraft(activeValue); }}
      onChange={setFormulaDraft} onCommit={() => { commitFormula(); focusViewport(); }}
      onCancel={() => { setFormulaDraft(null); focusViewport(); }} onBlur={commitFormula} />

    {sheet.truncated && <div className="sheet-readonly-banner" role="status">
      当前工作表超出单次加载保护上限（实际 {sheet.totalRows} 行 × {sheet.totalCols} 列，当前展示前 {sheet.rows} 行 × {sheet.cols} 列），已自动启用只读保护。
    </div>}

    {findOpen && <InlineFindBar ariaLabel="表格内查找" placeholder="在当前工作表中查找…" classPrefix="sheet"
      query={findQuery} caseSensitive={findCaseSensitive} matchIndex={findIndex} matchCount={findMatches.length}
      focusSignal={findFocusSignal} onQueryChange={setFindQuery} onToggleCase={() => setFindCaseSensitive(v => !v)}
      onStep={stepFind} onClose={() => { setFindOpen(false); focusViewport(); }} />}

    <div ref={viewportRef} className="sheet-grid-viewport" role="grid" aria-label={`${tab.name} - ${sheet.name}`}
      aria-rowcount={displayRows} aria-colcount={displayCols} tabIndex={0}
      onScroll={e => { const el = e.currentTarget; scrollRef.current = { top: el.scrollTop, left: el.scrollLeft }; syncScrollWindow(el.scrollTop, el.scrollLeft); }}
      onKeyDown={onGridKeyDown} onPaste={onGridPaste}>
      <div className="sheet-grid-canvas" style={{ width: totalWidth, height: totalHeight }}>
        <div className="sheet-corner-cell" style={{ width: ROW_HEADER_WIDTH, height: COL_HEADER_HEIGHT }} title="全选数据区域"
          onClick={() => {
            setSelection({ anchor: { row: 0, col: 0 }, focus: { row: Math.max(0, Math.max(sheet.rows, sheet.cells.length) - 1), col: Math.max(0, Math.max(sheet.cols, 1) - 1) } });
            focusViewport();
          }} />
        <div className="sheet-col-headers" style={{ width: totalWidth, height: COL_HEADER_HEIGHT, marginTop: -COL_HEADER_HEIGHT }}>{renderedColHeaders}</div>
        <div className="sheet-row-headers" style={{ width: ROW_HEADER_WIDTH, height: displayRows * DEFAULT_ROW_HEIGHT }}>{renderedRowHeaders}</div>
        {renderedCells}
        {editing && <input ref={editorRef} type="text" className="sheet-cell-editor" aria-label={`编辑单元格 ${cellAddress(editing.row, editing.col)}`}
          style={cellBox(editing.row, editing.col, mergeByOrigin.get(cellKey(editing.row, editing.col)))} value={editing.value}
          onChange={e => setEditing(prev => prev ? { ...prev, value: e.target.value } : null)} onBlur={() => finishEditing(true)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter') { e.preventDefault(); finishEditing(true, { dRow: e.shiftKey ? -1 : 1, dCol: 0 }); }
            else if (e.key === 'Tab') { e.preventDefault(); finishEditing(true, { dRow: 0, dCol: e.shiftKey ? -1 : 1 }); }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finishEditing(false); }
          }} />}
      </div>
    </div>

    <SheetFooter sheets={tab.sheets} sheetIndex={sheetIndex} rows={sheet.rows} cols={sheet.cols}
      formatLabel={formatLabel} encoding={tab.encoding} isSaveAsOnly={isSaveAsOnly}
      onSwitchSheet={index => {
        if (index === sheetIndex) return;
        if (editing) finishEditing(true);
        setFormulaDraft(null); selectSingle({ row: 0, col: 0 });
        onPatchTab(tab.id, { activeSheet: index });
        viewportRef.current?.scrollTo({ top: 0, left: 0 });
      }} />

    <SheetDock tab={tab} busy={busy} footerOffset={FOOTER_HEIGHT} formatLabel={formatLabel} isSaveAsOnly={isSaveAsOnly}
      statusSubtitle={statusSubtitle} editingBlocked={editingBlocked}
      canDeleteCurrentRow={Math.max(sheet.rows, sheet.cells.length) > 0 && selectedRange.startRow < Math.max(sheet.rows, sheet.cells.length)}
      currentRowNumber={selectedRange.startRow + 1} scrollbarMode={scrollbarMode}
      onOpenFind={openFind} onAppendRow={appendRowAtEnd} onInsertRowAbove={insertRowAboveCurrent}
      onDeleteCurrentRow={deleteCurrentRow} onCopySelection={copySelection} onChangeEncoding={onChangeEncoding} onScrollbar={onScrollbar} />
  </div>;
}

export default SheetPane;
