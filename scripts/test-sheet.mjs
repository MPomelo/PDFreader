import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

await build({
  entryPoints: ['src/sheet/sheet.ts'],
  outfile: '.local/sheet-unit.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
});

const {
  SheetHistoryStack,
  applyCellDeltas,
  cellAddress,
  columnLabel,
  deleteSheetRow,
  insertSheetRow,
  parseClipboardGrid,
  parseDelimitedText,
  restoreDeletedRow,
  serializeDelimited,
  serializeRangeAsCsv,
  serializeRangeAsMarkdown,
  serializeRangeAsTsv,
} = await import(pathToFileURL(resolve('.local/sheet-unit.mjs')));

test('column labels and A1 cell addresses handle single and multi-letter columns', () => {
  assert.equal(columnLabel(0), 'A');
  assert.equal(columnLabel(25), 'Z');
  assert.equal(columnLabel(26), 'AA');
  assert.equal(columnLabel(27), 'AB');
  assert.equal(cellAddress(0, 0), 'A1');
  assert.equal(cellAddress(9, 26), 'AA10');
});

test('delimited CSV/TSV parser and serializer preserve quotes, commas, tabs and newlines', () => {
  const csv = '名称,备注,数值\r\n"A,1","含""引号""\n换行",42\r\n';
  const parsed = parseDelimitedText(csv, ',');
  assert.deepEqual(parsed, [
    ['名称', '备注', '数值'],
    ['A,1', '含"引号"\n换行', '42'],
  ]);
  const roundtrip = parseDelimitedText(serializeDelimited(parsed, ','), ',');
  assert.deepEqual(roundtrip, parsed);

  const tsv = '模型\t分数\r\n"Ours\tv2"\t98.5\r\n';
  assert.deepEqual(parseDelimitedText(tsv, '\t'), [
    ['模型', '分数'],
    ['Ours\tv2', '98.5'],
  ]);
});

test('SheetHistoryStack tracks dirty state and computes minimal net patches across save points', () => {
  const stack = new SheetHistoryStack();
  assert.deepEqual(stack.state(), { undo: false, redo: false });
  assert.equal(stack.isDirty, false);
  assert.deepEqual(stack.computePendingPatches(), []);

  // 改动 A1（假设 A1 原本是公式），再撤销回初始状态 -> 净补丁必须为空，不覆写原公式
  stack.push({
    kind: 'cells',
    sheetIndex: 0,
    deltas: [{ row: 0, col: 0, before: '10', after: '20', beforeFormula: '=SUM(B1:B2)' }],
  });
  assert.equal(stack.isDirty, true);
  assert.deepEqual(stack.state(), { undo: true, redo: false });
  assert.equal(stack.computePendingPatches().length, 1);

  stack.popUndo();
  assert.equal(stack.isDirty, false);
  assert.deepEqual(stack.state(), { undo: false, redo: true });
  assert.deepEqual(stack.computePendingPatches(), []);

  // 重做并标记已保存
  stack.popRedo();
  stack.markSaved();
  assert.equal(stack.isDirty, false);
  assert.deepEqual(stack.computePendingPatches(), []);

  // 保存后再撤销 -> 产生回滚补丁；再次重做 -> 抵消回滚补丁恢复干净状态
  stack.popUndo();
  assert.equal(stack.isDirty, true);
  assert.deepEqual(stack.computePendingPatches(), [
    { kind: 'setCell', sheetIndex: 0, row: 0, col: 0, value: '10' },
  ]);

  stack.popRedo();
  assert.equal(stack.isDirty, false);
  assert.deepEqual(stack.computePendingPatches(), []);
});

test('row insert/delete/restore keeps formulas and merged regions synchronized', () => {
  const base = {
    name: 'Sheet1',
    rows: 4,
    cols: 3,
    totalRows: 4,
    totalCols: 3,
    truncated: false,
    cells: [
      ['标题', '值'],
      ['行1', '10'],
      ['合计', '10'],
      ['合并注脚'],
    ],
    formulas: { '2:1': '=SUM(B2:B2)' },
    merges: [{ startRow: 3, startCol: 0, endRow: 3, endCol: 1 }],
    colWidths: [120, 120, 120],
  };

  const inserted = insertSheetRow(base, 1);
  assert.equal(inserted.rows, 5);
  assert.equal(inserted.formulas['3:1'], '=SUM(B2:B2)');
  assert.deepEqual(inserted.merges, [{ startRow: 4, startCol: 0, endRow: 4, endCol: 1 }]);

  const { sheet: deleted, removedCells, removedFormulas } = deleteSheetRow(inserted, 3);
  assert.deepEqual(removedCells, ['合计', '10']);
  assert.deepEqual(removedFormulas, { 1: '=SUM(B2:B2)' });
  assert.equal(deleted.formulas['3:1'], undefined);
  assert.deepEqual(deleted.merges, [{ startRow: 3, startCol: 0, endRow: 3, endCol: 1 }]);

  const restored = restoreDeletedRow(deleted, 3, removedCells, removedFormulas);
  assert.deepEqual(restored.cells[3], ['合计', '10']);
  assert.equal(restored.formulas['3:1'], '=SUM(B2:B2)');

  // 修改含公式格后再反向撤销恢复原公式
  const delta = [{ row: 3, col: 1, before: '10', after: '99', beforeFormula: '=SUM(B2:B2)' }];
  const edited = applyCellDeltas(restored, delta, 'forward');
  assert.equal(edited.cells[3][1], '99');
  assert.equal(edited.formulas['3:1'], undefined);
  const undone = applyCellDeltas(edited, delta, 'backward');
  assert.equal(undone.cells[3][1], '10');
  assert.equal(undone.formulas['3:1'], '=SUM(B2:B2)');
});

test('range serialization exports Markdown, CSV, TSV and parses pasted grids', () => {
  const sheet = {
    name: 'Sheet1',
    rows: 2,
    cols: 2,
    totalRows: 2,
    totalCols: 2,
    truncated: false,
    cells: [
      ['模型', 'F1|得分'],
      ['A,1', '94.2'],
    ],
    formulas: {},
    merges: [],
    colWidths: [],
  };
  const range = { startRow: 0, startCol: 0, endRow: 1, endCol: 1 };
  assert.equal(
    serializeRangeAsMarkdown(sheet, range),
    '| 模型 | F1\\|得分 |\n| --- | --- |\n| A,1 | 94.2 |',
  );
  assert.equal(serializeRangeAsCsv(sheet, range), '模型,F1|得分\r\n"A,1",94.2');
  assert.equal(serializeRangeAsTsv(sheet, range), '模型\tF1|得分\r\nA,1\t94.2');
  assert.deepEqual(parseClipboardGrid('a\tb\r\nc\td\r\n'), [['a', 'b'], ['c', 'd']]);
});
