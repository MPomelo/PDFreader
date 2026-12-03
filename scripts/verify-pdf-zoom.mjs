import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chromium, expect } from '@playwright/test';
import { createServer } from 'vite';

execFileSync('python', ['scripts/stage02-fixtures.py']);
const server = await createServer({ cacheDir: 'node_modules/.vite/pdf-zoom', server: { port: 0, strictPort: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch(process.env.PDFREADER_CHROMIUM
    ? { executablePath: process.env.PDFREADER_CHROMIUM } : { channel: 'msedge' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.readerStates = new Map();
    if (window === parent) window.addEventListener('message', event => {
      if (event.origin === location.origin && event.data?.channel === 'pdfreader' && event.data.type === 'state') {
        window.readerStates.set(event.source, event.data.state);
      }
    });
  });
  await page.goto(server.resolvedUrls.local[0]);

  const iframe = page.locator('.document-pane[data-active=true] iframe');
  const frame = iframe.contentFrame();
  const body = frame.locator('body');
  const viewer = frame.locator('#viewerContainer');
  const toolbar = page.getByRole('toolbar', { name: '文档工具栏' });
  const input = toolbar.getByRole('textbox', { name: '缩放百分比' });
  const preset = toolbar.getByRole('combobox', { name: '缩放', exact: true });
  const button = (name, root = toolbar) => root.getByRole('button', { name, exact: true });
  const file = page.locator('input[type=file]');
  const line = frame.locator('.page[data-page-number="1"] .textLayer span[dir]').first();
  const pageView = frame.locator('.page[data-page-number="1"]');
  const ink = pageView.locator('.inkEditor');

  const scale = () => body.evaluate(() => PDFViewerApplication.pdfViewer.currentScale);
  const mode = () => body.evaluate(() => PDFViewerApplication.pdfViewer.currentScaleValue);
  async function enter(percent, field = input) {
    await field.fill(String(percent));
    await field.press('Enter');
  }
  async function zoom(percent, field = input) {
    await enter(percent, field);
    await expect(field).toHaveValue(`${percent}%`);
    await expect.poll(scale).toBe(percent / 100);
  }
  const request = (type, params = {}) => iframe.evaluate((element, { type, params }) => new Promise((resolve, reject) => {
    const target = element.contentWindow;
    const requestId = crypto.randomUUID();
    const documentId = window.readerStates.get(target).documentId;
    const timer = setTimeout(() => {
      window.removeEventListener('message', listener);
      reject(new Error(`Timed out waiting for ${type}`));
    }, 15000);
    const listener = async event => {
      if (event.source !== target || event.origin !== location.origin || event.data?.requestId !== requestId) return;
      clearTimeout(timer);
      window.removeEventListener('message', listener);
      if (event.data.error) { reject(new Error(event.data.error)); return; }
      const result = event.data.result;
      if (type === 'page-raster') {
        const digest = await crypto.subtle.digest('SHA-256', result.pixels);
        resolve([result.width, result.height, [...new Uint8Array(digest)]]);
      } else if (type === 'export') {
        resolve([...result.bytes]);
      } else resolve(result);
    };
    window.addEventListener('message', listener);
    target.postMessage({ channel: 'pdfreader', documentId, requestId, type, ...params }, location.origin);
  }), { type, params });

  await file.setInputFiles('test-results/stage02/reading.pdf');
  await expect(line).toBeVisible({ timeout: 60000 });
  await input.click();
  await page.keyboard.type('137');
  await input.press('Enter');
  await expect(input).toHaveValue('137%');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('138%');
  await input.press('ArrowDown');
  await expect(input).toHaveValue('137%');
  await input.fill('150');
  await input.press('Escape');
  await expect(input).toHaveValue('137%');
  await enter('1.5');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await input.press('Escape');
  await button('放大').dblclick();
  await expect(input).toHaveValue('157%');
  await button('缩小').click();
  await expect(input).toHaveValue('147%');
  await page.keyboard.press('Control+=');
  await expect(input).toHaveValue('157%');
  await enter(900);
  await expect(input).toHaveValue('200%');
  await expect(button('放大')).toBeDisabled();
  await viewer.focus();
  await page.keyboard.press('Control+=');
  await expect.poll(scale).toBe(2);
  const viewport = await viewer.boundingBox();
  await page.mouse.move(viewport.x + 100, viewport.y + 100);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -240);
  await page.keyboard.up('Control');
  await expect.poll(scale).toBe(2);
  await enter(1);
  await expect(input).toHaveValue('10%');
  await expect(button('缩小')).toBeDisabled();
  await request('restore', { page: 1, zoom: '4.5' });
  await expect(input).toHaveValue('200%');

  await preset.selectOption('page-fit');
  await expect.poll(mode).toBe('page-fit');
  const fitted = Math.round(100 * await scale());
  await expect(input).toHaveValue(`${fitted}%`);
  await button('放大').click();
  await expect(input).toHaveValue(`${Math.min(fitted + 10, 200)}%`);
  await zoom(100);
  const readLocation = () => body.evaluate(() => {
    const { pageNumber, top } = PDFViewerApplication.pdfViewer._location;
    return { pageNumber, top };
  });
  await viewer.evaluate(node => { node.scrollTop = 370; PDFViewerApplication.pdfViewer.update(); });
  const before = await readLocation();
  await zoom(137);
  const after = await readLocation();
  assert.equal(after.pageNumber, before.pageNumber);
  assert.ok(Math.abs(after.top - before.top) <= 2);
  await zoom(100);
  await viewer.evaluate(node => { node.scrollTop = 0; PDFViewerApplication.pdfViewer.update(); });

  const lineBox = await line.boundingBox();
  await page.mouse.move(lineBox.x + 5, lineBox.y + lineBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(lineBox.x + 110, lineBox.y + lineBox.height / 2, { steps: 8 });
  await page.mouse.up();
  const preciseRange = pageView.locator('.pdfreader-precise-selection');
  await expect(preciseRange).toBeVisible();
  const selected = () => iframe.evaluate(element => {
    const { selection, selectionAnchor } = window.readerStates.get(element.contentWindow);
    return { selection, selectionAnchor };
  });
  await expect.poll(async () => (await selected()).selection.length).toBeGreaterThan(0);
  const originalSelection = await selected();
  await zoom(137);
  await expect(preciseRange).toBeVisible();
  await expect.poll(selected).toEqual(originalSelection);
  await zoom(100);

  await button('批注工具').click();
  await button('自由画笔').click();
  await expect(pageView.locator('.annotationEditorLayer')).toHaveClass(/inkEditing/);
  const bounds = await pageView.boundingBox();
  await page.mouse.move(bounds.x + 100, bounds.y + 150);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 165, bounds.y + 156, { steps: 10 });
  await page.mouse.up();
  await request('flush');
  await expect(ink).toHaveCount(1);
  const drawnPath = pageView.locator('svg[stroke-width][stroke]');
  const drawnGeometry = () => drawnPath.evaluate(svg => {
    const path = svg.querySelector('use').getBoundingClientRect();
    const page = svg.closest('.canvasWrapper').getBoundingClientRect();
    return [path.x - page.x, path.y - page.y, path.width, Number(svg.getAttribute('stroke-width'))];
  });
  const originalGeometry = await drawnGeometry();
  const storage = () => body.evaluate(() => Array.from(PDFViewerApplication.pdfDocument.annotationStorage.serializable.map?.values() ?? []));
  const savedInk = (await storage()).find(item => item.annotationType === 15);
  assert.ok(savedInk);
  await zoom(200);
  await expect.poll(async () => Math.max(...(await drawnGeometry()).map((value, index) =>
    Math.abs(value - originalGeometry[index] * 2)))).toBeLessThan(1.5);
  assert.deepEqual((await storage()).find(item => item.annotationType === 15), savedInk);

  await viewer.focus();
  await page.keyboard.press('Escape');
  async function selectLine() {
    return line.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      return getSelection().toString();
    });
  }
  const selectedText = await selectLine();
  await zoom(137);
  await expect.poll(() => body.evaluate(() => getSelection().toString())).toBe(selectedText);
  await zoom(200);
  await expect.poll(() => body.evaluate(() => getSelection().toString())).toBe(selectedText);
  await button('批注工具').click();
  await button('下划线').click();
  await viewer.focus();
  await selectLine();
  await page.keyboard.press('Shift+F10');
  await frame.getByRole('button', { name: '写注释', exact: true }).click();
  const panel = page.getByRole('complementary', { name: '批注管理' });
  await panel.getByRole('textbox', { name: '注释内容' }).fill('Zoom regression note');
  await panel.getByRole('button', { name: '保存批注', exact: true }).click();
  await panel.getByRole('button', { name: '关闭批注侧栏' }).click();
  await zoom(100);
  const bytes = Buffer.from(await request('export'));
  await file.setInputFiles({ name: 'zoom-export.pdf', mimeType: 'application/pdf', buffer: bytes });
  await expect(page.getByRole('tab', { name: 'zoom-export.pdf' })).toHaveAttribute('aria-selected', 'true');
  await expect(line).toBeVisible({ timeout: 60000 });
  const annotations = await body.evaluate(async () => (await (await PDFViewerApplication.pdfDocument.getPage(1)).getAnnotations())
    .map(item => ({ subtype: item.subtype, text: item.contentsObj?.str, rect: item.rect })));
  const exportedInk = annotations.find(item => item.subtype === 'Ink');
  assert.ok(exportedInk.rect.every((value, index) => Math.abs(value - savedInk.rect[index]) < 0.01));
  assert.ok(annotations.some(item => item.subtype === 'Underline'));
  assert.ok(annotations.some(item => item.text === 'Zoom regression note'));

  await file.setInputFiles('test-results/stage02/scanned.pdf');
  await expect(page.getByRole('tab', { name: 'scanned.pdf' })).toHaveAttribute('aria-selected', 'true');
  await expect(input).toBeEnabled();
  const rasters = [];
  for (const percent of [100, 137, 200]) {
    await zoom(percent);
    rasters.push(await request('page-raster', { page: 1, maxDimension: 1200, ocrId: String(percent) }));
  }
  assert.deepEqual(rasters[1], rasters[0]);
  assert.deepEqual(rasters[2], rasters[0]);
  await page.getByRole('tab', { name: 'reading.pdf' }).click();
  await expect(input).toHaveValue('100%');
  await zoom(137);
  await expect(line).toBeVisible();
  await page.screenshot({ path: 'test-results/stage02/zoom-toolbar.png' });
  await button('顺时针旋转').click();
  await expect.poll(() => body.evaluate(() => PDFViewerApplication.pdfViewer.pagesRotation)).toBe(90);
  await zoom(136);
  await page.setViewportSize({ width: 420, height: 850 });
  await button('更多 PDF 工具').click();
  await zoom(138, toolbar.getByRole('group', { name: '更多 PDF 工具' }).getByRole('textbox', { name: '缩放百分比' }));
  await page.screenshot({ path: 'test-results/stage02/zoom-toolbar-narrow.png' });
  assert.deepEqual(errors, []);
  console.log('Verified PDF zoom steps, bounds, reading position, annotations, OCR raster, and narrow toolbar.');
} finally {
  await browser?.close();
  await server.close();
}
