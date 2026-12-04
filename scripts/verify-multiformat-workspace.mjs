import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import JSZip from 'jszip';

// 生成 160x100 纯色 PNG 用于图片标签与 Markdown 预览弹窗测试
const samplePngBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAFCAYAAAB4ka1VAAAAFElEQVR42mP8z8AARAwMDEwM5AMAA9cBBW35+78AAAAASUVORK5CYII=',
  'base64',
);

async function buildMiniDocx() {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>三栏联调 Word 样本：检索关键词 Alpha 与 Alpha。</w:t></w:r></w:p>
  </w:body>
</w:document>`);
  return Array.from(await zip.generateAsync({ type: 'uint8array' }));
}

const base = 'http://127.0.0.1:1437';
const server = spawn(process.execPath, [resolve('node_modules/vite/bin/vite.js'), 'preview', '--port', '1437', '--strictPort']);
server.stdout.pipe(process.stdout);
server.stderr.pipe(process.stderr);

let browser;

try {
  const docxBytes = await buildMiniDocx();
  const pdfBytes = Array.from(readFileSync(resolve('docs/assets/research-notes.pdf')));
  const pngBytes = Array.from(samplePngBytes);

  await expect.poll(async () => fetch(base).then(r => r.ok, () => false), { timeout: 15_000 }).toBe(true);
  browser = await chromium.launch(process.env.PDFREADER_CHROMIUM
    ? { executablePath: process.env.PDFREADER_CHROMIUM }
    : process.platform === 'win32' ? { channel: 'msedge' } : {});
  const context = await browser.newContext({
    viewport: { width: 1360, height: 860 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });

  await context.addInitScript(({ docxBytes, pdfBytes, pngBytes, pngBase64 }) => {
    const callbacks = new Map();
    const events = new Map();
    let next = 0;

    const paths = {
      pdf: 'C:/samples/paper.pdf',
      md: 'C:/samples/notes.md',
      txt: 'C:/samples/memo.txt',
      img: 'C:/samples/diagram.png',
      sheet: 'C:/samples/data.xlsx',
      word: 'C:/samples/report.docx',
    };

    const bigRows = Array.from({ length: 80 }, (_, idx) => [`Row-${idx + 1}`, String((idx + 1) * 10)]);

    window.multiFixture = { paths, nextOpen: Object.values(paths) };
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
            return [...window.multiFixture.nextOpen];
          case 'resolve_pdf_meta':
            return { name: 'paper.pdf', path: paths.pdf };
          case 'read_pdf_bytes':
            return new Uint8Array(pdfBytes).buffer;
          case 'read_text':
            if (args.path === paths.md) {
              return {
                name: 'notes.md', path: paths.md, revision: 'md-rev-1', encoding: 'UTF-8', bom: false,
                content: '# 笔记\n\n![示意图](notes.assets/diagram.png)\n', assetsDir: 'notes.assets',
              };
            }
            return {
              name: 'memo.txt', path: paths.txt, revision: 'txt-rev-1', encoding: 'UTF-8', bom: false,
              content: '纯文本备忘录第一行', assetsDir: 'memo.assets',
            };
          case 'read_text_image':
            return { mime: 'image/png', data: pngBase64 };
          case 'read_image_meta':
            return {
              name: 'diagram.png', path: paths.img, format: 'PNG', mime: 'image/png',
              fileSize: pngBytes.length, width: 8, height: 5, pageCount: 1, needsTranscode: false,
            };
          case 'read_image_bytes':
            return new Uint8Array(pngBytes).buffer;
          case 'read_sheet':
            return {
              name: 'data.xlsx', path: paths.sheet, format: 'xlsx', editableMode: 'direct',
              encoding: null, bom: false, revision: 'sheet-rev-1', needsEncoding: false,
              sheets: [{
                name: '主表', rows: bigRows.length, cols: 2, totalRows: bigRows.length, totalCols: 2,
                truncated: false, cells: bigRows, formulas: {}, merges: [], colWidths: [140, 120],
              }],
            };
          case 'read_word_document':
            return {
              name: 'report.docx', path: paths.word, format: 'docx', fileSize: docxBytes.length,
              mode: 'docx', notice: null, token: 'tok-1', html: null, plainText: null, convertedMediaCount: 0,
            };
          case 'read_word_docx_bytes':
            return new Uint8Array(docxBytes).buffer;
          default:
            return null;
        }
      },
    };
  }, { docxBytes, pdfBytes, pngBytes, pngBase64: samplePngBytes.toString('base64') });

  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(String(err)));

  await page.goto(base);
  await page.waitForSelector('.welcome');
  await expect(page.locator('.welcome-card p')).toContainText('Word');
  await expect(page.locator('.welcome-card p')).toContainText('表格');
  await expect(page.locator('.welcome-card p')).toContainText('图片');

  // 1. 一次打开全部 6 类文档，校验 6 类图标在浅色与深色主题下的独立色彩区分度
  await page.getByRole('button', { name: '打开', exact: true }).click();
  await expect(page.locator('.document-tabs button[role="tab"]')).toHaveCount(6, { timeout: 15_000 });

  for (const theme of ['light', 'dark']) {
    await page.evaluate(mode => { document.documentElement.dataset.theme = mode; }, theme);
    const colors = await page.evaluate(() => {
      const icons = [...document.querySelectorAll('.document-tabs .doc-kind-icon')];
      return icons.map(el => ({ cls: el.getAttribute('class'), color: getComputedStyle(el).color }));
    });
    assert.equal(colors.length, 6, `${theme} 主题应渲染 6 个文档图标`);
    const uniqueColors = new Set(colors.map(item => item.color));
    assert.equal(uniqueColors.size, 6, `${theme} 主题下 6 类图标颜色应各不相同: ${JSON.stringify(colors)}`);
  }
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });

  // 2. 校验顶栏合并「打开」下拉菜单
  await page.getByRole('button', { name: '更多打开选项' }).click();
  await expect(page.locator('.quick-split-popup button', { hasText: '打开文件夹' })).toBeVisible();
  await page.keyboard.press('Escape');

  // 3. 验证 5 类文档无顶部工具栏，仅 PDF 保留 .document-toolbar
  for (const name of ['notes.md', 'memo.txt', 'diagram.png', 'data.xlsx', 'report.docx']) {
    await page.getByRole('tab', { name }).click();
    assert.equal(await page.locator('.document-toolbar').count(), 0, `${name} 不应渲染栏内顶部工具栏`);
  }
  await page.getByRole('tab', { name: 'paper.pdf' }).click();
  await expect(page.locator('.document-toolbar')).toBeVisible();

  // 4. Markdown 预览模式双击图片 -> 校验贴边弹窗零多余留白（dialogRect 与 imgRect 四边贴合）
  await page.getByRole('tab', { name: 'notes.md' }).click();
  await page.locator('.text-pane[data-active="true"] .floating-dock-trigger').hover();
  await expect(page.locator('.text-pane[data-active="true"] [data-floating-dock-menu]')).toBeVisible();
  await page.locator('.text-pane[data-active="true"] button[aria-label="预览"]').click();
  const previewImg = page.locator('.text-pane[data-active="true"] .text-preview img');
  await expect(previewImg).toBeVisible();
  await expect.poll(async () => previewImg.evaluate(el => el.complete && el.naturalWidth > 0)).toBe(true);
  await previewImg.dblclick();

  const lightboxImg = page.locator('.image-lightbox-img');
  await expect(lightboxImg).toBeVisible();
  const gap = await page.evaluate(() => {
    const panel = document.querySelector('.image-lightbox-frame').getBoundingClientRect();
    const img = document.querySelector('.image-lightbox-img').getBoundingClientRect();
    return {
      left: Math.abs(panel.left - img.left),
      right: Math.abs(panel.right - img.right),
      top: Math.abs(panel.top - img.top),
      bottom: Math.abs(panel.bottom - img.bottom),
    };
  });
  assert.ok(gap.left <= 2 && gap.right <= 2 && gap.top <= 2 && gap.bottom <= 2,
    `Markdown 预览弹窗应四边紧贴图片无多余留白，实测差值: ${JSON.stringify(gap)}`);
  await page.keyboard.press('Escape');
  await expect(lightboxImg).toHaveCount(0);

  // 5. 三栏联调：表格移到下栏、图片移到右栏、Word 留在上栏同时展示
  await page.getByRole('tab', { name: 'data.xlsx' }).click();
  await page.getByRole('button', { name: '上栏标签操作' }).click();
  await page.getByRole('button', { name: '移到下栏' }).click();

  await page.getByRole('tab', { name: 'diagram.png' }).click();
  await page.getByRole('button', { name: '上栏标签操作' }).click();
  await page.getByRole('button', { name: '移到右栏' }).click();

  await page.getByRole('tab', { name: 'report.docx' }).click();
  await expect(page.locator('.workspace-slot[data-column="upper"] .word-pane')).toBeVisible();
  await expect(page.locator('.workspace-slot[data-column="lower"] .sheet-pane')).toBeVisible();
  await expect(page.locator('.workspace-slot[data-column="right"] .image-pane')).toBeVisible();

  // 上栏 Word 查找高亮
  await page.keyboard.press('Control+f');
  await page.locator('.word-find-input').fill('Alpha');
  await expect(page.locator('.word-find-count')).toHaveText('1 / 2');
  await page.locator('.word-find-input').press('Escape');

  // 右栏图片旋转与放大
  await page.locator('.workspace-slot[data-column="right"] .floating-dock-trigger').click();
  await page.locator('.workspace-slot[data-column="right"] button', { hasText: '右旋 90°' }).click();
  const imgTransform = await page.locator('.workspace-slot[data-column="right"] .image-stage-img').evaluate(el => el.style.transform);
  assert.ok(imgTransform.includes('rotate(90deg)'), `图片旋转应生效，实际 transform: ${imgTransform}`);
  await page.keyboard.press('Escape');

  // 下栏表格编辑 + 顶栏撤销同步 + 滚屏位置后台切回透明恢复
  const lowerSheetCell = page.locator('.workspace-slot[data-column="lower"] .sheet-cell[data-row="0"][data-col="1"]');
  await lowerSheetCell.dblclick();
  await page.locator('.workspace-slot[data-column="lower"] .sheet-cell-editor').fill('999');
  await page.locator('.workspace-slot[data-column="lower"] .sheet-cell-editor').press('Enter');
  await expect(lowerSheetCell).toContainText('999');
  await expect(page.getByRole('button', { name: '快速撤销' })).toBeEnabled();
  await page.getByRole('button', { name: '快速撤销' }).click();
  await expect(lowerSheetCell).toContainText('10');

  // 滚屏后切走再切回下栏，验证多标签内存治理保留滚屏位置
  await page.locator('.workspace-slot[data-column="lower"] .sheet-grid-viewport').evaluate(el => { el.scrollTop = 420; });
  await page.waitForTimeout(80);
  await page.getByRole('tab', { name: 'memo.txt' }).click();
  await page.getByRole('button', { name: '上栏标签操作' }).click();
  await page.getByRole('button', { name: '移到下栏' }).click();
  // 此时 data.xlsx 在下栏后台 -> 虚拟单元格已暂停渲染以节省内存
  await expect(page.locator('.workspace-slot[data-column="lower"] .sheet-pane[data-active="false"] .sheet-cell')).toHaveCount(0);
  // 切回 data.xlsx -> 瞬间恢复滚屏位置与渲染
  await page.getByRole('tab', { name: 'data.xlsx' }).click();
  await expect.poll(async () =>
    page.locator('.workspace-slot[data-column="lower"] .sheet-grid-viewport').evaluate(el => el.scrollTop),
  ).toBeGreaterThanOrEqual(380);

  assert.equal(pageErrors.length, 0, `联调过程不应存在未捕获异常: ${pageErrors.join('; ')}`);
  console.log('Stage 6 multiformat three-column workspace E2E verification passed!');
} finally {
  await browser?.close();
  server.kill();
}
