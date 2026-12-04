import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';

const base = 'http://127.0.0.1:1435';
const server = spawn(process.execPath, [resolve('node_modules/vite/bin/vite.js'), 'preview', '--port', '1435', '--strictPort']);
server.stdout.pipe(process.stdout);
server.stderr.pipe(process.stderr);

let browser;

try {
  await expect.poll(async () => fetch(base).then(r => r.ok, () => false), { timeout: 15_000 }).toBe(true);
  browser = await chromium.launch(process.env.PDFREADER_CHROMIUM
    ? { executablePath: process.env.PDFREADER_CHROMIUM }
    : process.platform === 'win32' ? { channel: 'msedge' } : {});
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });

  await context.addInitScript(() => {
    const callbacks = new Map();
    const events = new Map();
    const savedSheets = [];
    let next = 0;

    const xlsxPath = 'C:/samples/实验结果.xlsx';
    const xlsPath = 'C:/samples/旧版报表.xls';

    const sheetsOnDisk = new Map([
      [xlsxPath, {
        name: '实验结果.xlsx',
        path: xlsxPath,
        format: 'xlsx',
        editableMode: 'direct',
        encoding: null,
        bom: false,
        revision: 'xlsx-rev-1',
        needsEncoding: false,
        sheets: [
          {
            name: '结果汇总',
            rows: 4,
            cols: 3,
            totalRows: 4,
            totalCols: 3,
            truncated: false,
            cells: [
              ['模型', '精度', '备注'],
              ['Baseline', '88.5', '基准'],
              ['Ours', '94.2', '改进'],
              ['总计', '182.7', '公式格'],
            ],
            formulas: { '3:1': '=SUM(B2:B3)' },
            merges: [{ startRow: 0, startCol: 2, endRow: 0, endCol: 2 }],
            colWidths: [140, 110, 160],
          },
          {
            name: '明细表',
            rows: 2,
            cols: 2,
            totalRows: 2,
            totalCols: 2,
            truncated: false,
            cells: [
              ['样本ID', '耗时ms'],
              ['S-001', '12.4'],
            ],
            formulas: {},
            merges: [],
            colWidths: [120, 120],
          },
        ],
      }],
      [xlsPath, {
        name: '旧版报表.xls',
        path: xlsPath,
        format: 'xls',
        editableMode: 'saveAsOnly',
        encoding: null,
        bom: false,
        revision: 'xls-rev-1',
        needsEncoding: false,
        sheets: [
          {
            name: 'Sheet1',
            rows: 2,
            cols: 2,
            totalRows: 2,
            totalCols: 2,
            truncated: false,
            cells: [
              ['项目', '金额'],
              ['设备', '1200'],
            ],
            formulas: {},
            merges: [],
            colWidths: [120, 120],
          },
        ],
      }],
    ]);

    window.sheetFixture = {
      nextOpen: [xlsxPath],
      nextDestination: null,
      savedSheets,
      xlsxPath,
      xlsPath,
    };
    window.isTauri = true;
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' } },
      transformCallback: fn => { callbacks.set(++next, fn); return next; },
      async invoke(command, args) {
        switch (command) {
          case 'plugin:event|listen':
            events.set(args.event, callbacks.get(args.handler));
            return args.handler;
          case 'plugin:window|is_maximized':
            return false;
          case 'local_read':
            return { version: 1, revision: 0, data: null };
          case 'local_write':
            return { version: 1, revision: 1, data: args.data };
          case 'startup_pdfs':
            return { paths: [], errors: [] };
          case 'pdf_draft_list':
          case 'text_draft_list':
            return { drafts: [], unreadable: 0 };
          case 'choose_documents':
            return [...window.sheetFixture.nextOpen];
          case 'read_sheet': {
            const doc = sheetsOnDisk.get(args.path);
            if (!doc) throw '找不到表格文件';
            return structuredClone(doc);
          }
          case 'choose_sheet_destination':
            return window.sheetFixture.nextDestination;
          case 'save_sheet': {
            const req = args.request;
            savedSheets.push(structuredClone(req));
            const name = req.path.split(/[\\/]/).at(-1);
            return {
              path: req.path,
              name,
              format: req.targetFormat,
              editableMode: 'direct',
              encoding: req.targetFormat === 'xlsx' ? null : (req.encoding || 'UTF-8'),
              bom: Boolean(req.bom),
              revision: `saved-rev-${savedSheets.length}`,
            };
          }
          default:
            return null;
        }
      },
    };
  });

  const page = await context.newPage();
  const loadedSheetChunk = [];
  page.on('response', response => {
    if (/\/assets\/sheet-.*\.js$/.test(response.url())) loadedSheetChunk.push(response.url());
  });
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(String(err)));

  await page.goto(base);
  await page.waitForSelector('.welcome');
  // 冷启动尚未打开表格时，不应提前加载独立 sheet chunk
  assert.equal(loadedSheetChunk.length, 0, '冷启动不应预加载 sheet chunk');

  // 1. 打开 .xlsx，验证独立 chunk 懒加载、无顶部工具栏、多工作表与公式提示
  await page.getByRole('button', { name: '打开', exact: true }).click();
  await page.waitForSelector('.sheet-pane');
  assert.ok(loadedSheetChunk.length >= 1, '打开表格后应动态加载 sheet-*.js chunk');
  assert.equal(await page.locator('.document-toolbar').count(), 0, '表格标签不应渲染栏内顶部工具栏');

  // 验证顶栏保存/另存为矩阵（.xlsx 两者皆可用）
  const saveBtn = page.getByRole('button', { name: '保存', exact: true });
  const undoBtn = page.getByRole('button', { name: '快速撤销' });
  const redoBtn = page.getByRole('button', { name: '快速重做' });
  await expect(saveBtn).toBeEnabled();
  await expect(undoBtn).toBeDisabled();
  await expect(redoBtn).toBeDisabled();

  // 点击含公式的 B4 单元格，验证顶部编辑栏显示公式提示
  const formulaCell = page.locator('.sheet-cell[data-row="3"][data-col="1"]');
  await formulaCell.click();
  await expect(page.locator('.sheet-formula-hint')).toContainText('=SUM(B2:B3)');

  // 2. 双击 B3（row=2, col=1）修改值为 96.8 -> 验证脏点、顶栏撤销立即启用
  const targetCell = page.locator('.sheet-cell[data-row="2"][data-col="1"]');
  await targetCell.dblclick();
  const cellEditor = page.locator('.sheet-cell-editor');
  await expect(cellEditor).toBeVisible();
  await cellEditor.fill('96.8');
  await cellEditor.press('Enter');
  await expect(targetCell).toContainText('96.8');
  const dirtyDot = page.locator('.document-tabs button[role="tab"][aria-selected="true"] .dirty-dot');
  await expect(dirtyDot).toBeVisible();
  await expect(undoBtn).toBeEnabled();
  await expect(redoBtn).toBeDisabled();

  // 3. 点击顶栏撤销 -> 单元格恢复 94.2，撤销置灰、重做启用、脏点消失
  await undoBtn.click();
  await expect(targetCell).toContainText('94.2');
  await expect(undoBtn).toBeDisabled();
  await expect(redoBtn).toBeEnabled();
  await expect(dirtyDot).toHaveCount(0);

  // 点击顶栏重做 -> 恢复 96.8，再执行 Ctrl+S 保存，验证后端收到精确单条增量 patch
  await redoBtn.click();
  await expect(targetCell).toContainText('96.8');
  await saveBtn.click();
  await expect(dirtyDot).toHaveCount(0);
  const savedAfterXlsx = await page.evaluate(() => window.sheetFixture.savedSheets);
  assert.equal(savedAfterXlsx.length, 1);
  assert.equal(savedAfterXlsx[0].targetFormat, 'xlsx');
  assert.deepEqual(savedAfterXlsx[0].patches, [
    { kind: 'setCell', sheetIndex: 0, row: 2, col: 1, value: '96.8' },
  ]);

  // 4. 切换工作表 -> 明细表，并测试 Ctrl+F 查找条
  await page.getByRole('tab', { name: '明细表' }).click();
  await expect(page.locator('.sheet-cell[data-row="1"][data-col="0"]')).toContainText('S-001');
  await page.keyboard.press('Control+f');
  const findInput = page.locator('.sheet-find-input');
  await expect(findInput).toBeVisible();
  await findInput.fill('S-001');
  await expect(page.locator('.sheet-find-count')).toHaveText('1 / 1');
  await findInput.press('Escape');
  await expect(findInput).toHaveCount(0);

  // 5. 检查右下角浮动按钮不与底部 Sheet 切换栏重叠，并测试末尾新增行
  const overlap = await page.evaluate(() => {
    const pane = document.querySelector('.sheet-pane');
    const footer = pane.querySelector('.sheet-footer').getBoundingClientRect();
    const trigger = pane.querySelector('.floating-dock-trigger').getBoundingClientRect();
    return { triggerBottom: trigger.bottom, footerTop: footer.top, gap: footer.top - trigger.bottom };
  });
  assert.ok(overlap.gap >= 6, `浮动按钮不应遮挡底部 Sheet 切换栏，实际间距: ${overlap.gap}px`);

  await page.locator('.sheet-pane .floating-dock-trigger').click();
  await page.getByRole('button', { name: '末尾新增行' }).click();
  await expect(page.locator('.sheet-footer-meta')).toContainText('3 行 × 2 列');

  // 6. 打开只读受保护格式 .xls -> 验证主保存禁用，修改后可另存为新 .xlsx
  await page.evaluate(() => {
    window.sheetFixture.nextOpen = [window.sheetFixture.xlsPath];
    window.sheetFixture.nextDestination = { path: 'C:/samples/旧版报表-副本.xlsx', format: 'xlsx', revision: null };
  });
  await page.getByRole('button', { name: '打开', exact: true }).click();
  await expect(page.locator('.sheet-pane[data-format="xls"]')).toBeVisible();
  await expect(saveBtn).toBeDisabled();

  const xlsCell = page.locator('.sheet-pane[data-format="xls"] .sheet-cell[data-row="1"][data-col="1"]');
  await xlsCell.dblclick();
  await page.locator('.sheet-pane[data-format="xls"] .sheet-cell-editor').fill('1500');
  await page.locator('.sheet-pane[data-format="xls"] .sheet-cell-editor').press('Enter');
  await expect(xlsCell).toContainText('1500');
  await expect(undoBtn).toBeEnabled();

  // 通过顶栏保存合并下拉菜单点击“另存为”
  await page.getByRole('button', { name: '更多保存选项' }).click();
  const saveAsItem = page.locator('.quick-split-popup button', { hasText: '另存为' });
  await expect(saveAsItem).toBeEnabled();
  await saveAsItem.click();
  await expect(page.locator('.sheet-pane[data-format="xlsx"][data-active="true"]')).toBeVisible();
  await expect(saveBtn).toBeEnabled();

  // 7. 将当前表格移到下栏，验证双栏同时显示两个表格且下栏浮动按钮不与底部 Sheet 栏重叠
  await page.getByRole('button', { name: '上栏标签操作' }).click();
  await page.getByRole('button', { name: '移到下栏' }).click();
  await expect(page.locator('.workspace-slot[data-column="lower"] .sheet-pane')).toBeVisible();
  const lowerOverlap = await page.evaluate(() => {
    const pane = document.querySelector('.workspace-slot[data-column="lower"] .sheet-pane');
    const footer = pane.querySelector('.sheet-footer').getBoundingClientRect();
    const trigger = pane.querySelector('.floating-dock-trigger').getBoundingClientRect();
    return { gap: footer.top - trigger.bottom };
  });
  assert.ok(lowerOverlap.gap >= 6, `下栏浮动按钮不应遮挡底部 Sheet 切换栏，实际间距: ${lowerOverlap.gap}px`);

  // 8. 切回仍有未保存新增行的上栏表格并点关闭 -> 验证弹出未保存确认弹窗
  await page.locator('.workspace-column[data-column="upper"] button.close-document').first().click();
  await expect(page.locator('dialog.unsaved-dialog[open]')).toBeVisible();
  await page.getByRole('button', { name: '放弃修改' }).click();
  await expect(page.locator('dialog.unsaved-dialog[open]')).toHaveCount(0);

  assert.equal(pageErrors.length, 0, `页面不应存在未捕获异常: ${pageErrors.join('; ')}`);
  console.log('Stage 4 sheet workspace E2E verification passed!');
} finally {
  await browser?.close();
  server.kill();
}
