import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import JSZip from 'jszip';

// 生成一个 2x2 红色 PNG
const pngBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR42mP8z8AARAwMDAwAAgAB/0k0VwAAAABJRU5ErkJggg==',
  'base64',
);

async function buildSampleDocxBytes() {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`);

  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);

  zip.file('word/_rels/document.xml.rels', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/figure1.png"/>
  <Relationship Id="rIdLink1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://arxiv.org/abs/2401.00001" TargetMode="External"/>
</Relationships>`);

  zip.file('word/styles.xml', `<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:rPr><w:b/><w:sz w:val="32"/></w:rPr>
  </w:style>
</w:styles>`);

  zip.file('word/media/figure1.png', pngBytes);

  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>1. 实验方法与公式推导</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>本研究提出一种高效的视觉算法，参考论文请见 </w:t></w:r>
      <w:hyperlink r:id="rIdLink1"><w:r><w:t>arXiv 论文链接</w:t></w:r></w:hyperlink>
      <w:r><w:t>，或跳转至 </w:t></w:r>
      <w:hyperlink w:anchor="sec_conclusion"><w:r><w:t>结论章节</w:t></w:r></w:hyperlink>
      <w:r><w:t>。</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>行内公式示例（分数与根号）：</w:t></w:r>
      <m:oMath>
        <m:f>
          <m:num><m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:e><m:r><m:t>x</m:t></m:r></m:e></m:rad></m:num>
          <m:den><m:sSup><m:e><m:r><m:t>y</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup></m:den>
        </m:f>
      </m:oMath>
    </w:p>
    <w:p>
      <m:oMathPara>
        <m:oMath>
          <m:nary>
            <m:naryPr><m:chr m:val="∫"/><m:limLoc m:val="subSup"/></m:naryPr>
            <m:sub><m:r><m:t>0</m:t></m:r></m:sub>
            <m:sup><m:r><m:t>∞</m:t></m:r></m:sup>
            <m:e>
              <m:d>
                <m:dPr><m:begChr m:val="["/><m:endChr m:val="]"/></m:dPr>
                <m:e>
                  <m:m>
                    <m:mr><m:e><m:r><m:t>1</m:t></m:r></m:e><m:e><m:r><m:t>0</m:t></m:r></m:e></m:mr>
                    <m:mr><m:e><m:r><m:t>0</m:t></m:r></m:e><m:e><m:r><m:t>1</m:t></m:r></m:e></m:mr>
                  </m:m>
                </m:e>
              </m:d>
            </m:e>
          </m:nary>
        </m:oMath>
      </m:oMathPara>
    </w:p>
    <w:p>
      <w:r>
        <w:drawing>
          <wp:inline>
            <wp:extent cx="914400" cy="914400"/>
            <wp:docPr id="1" name="Figure 1"/>
            <a:graphic>
              <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:pic>
                  <pic:nvPicPr><pic:cNvPr id="0" name="figure1.png"/><pic:cNvPicPr/></pic:nvPicPr>
                  <pic:blipFill><a:blip r:embed="rIdImg1"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
                  <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
                </pic:pic>
              </a:graphicData>
            </a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
    </w:p>
    <w:p>
      <w:r><w:t>第二处提及算法指标：该算法在基准数据集上取得显著提升。</w:t></w:r>
    </w:p>
    <w:p>
      <w:bookmarkStart w:id="0" w:name="sec_conclusion"/>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>2. 结论</w:t></w:r>
      <w:bookmarkEnd w:id="0"/>
    </w:p>
    <w:p>
      <w:r><w:t>综上所述，本算法具备良好的通用性与稳定性。</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`);

  const uint8 = await zip.generateAsync({ type: 'uint8array' });
  return Array.from(uint8);
}

const base = 'http://127.0.0.1:1436';
const server = spawn(process.execPath, [resolve('node_modules/vite/bin/vite.js'), 'preview', '--port', '1436', '--strictPort']);
server.stdout.pipe(process.stdout);
server.stderr.pipe(process.stderr);

let browser;

try {
  const docxByteArray = await buildSampleDocxBytes();
  await expect.poll(async () => fetch(base).then(r => r.ok, () => false), { timeout: 15_000 }).toBe(true);
  browser = await chromium.launch(process.env.PDFREADER_CHROMIUM
    ? { executablePath: process.env.PDFREADER_CHROMIUM }
    : process.platform === 'win32' ? { channel: 'msedge' } : {});
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });

  await context.addInitScript(({ docxByteArray }) => {
    const callbacks = new Map();
    const events = new Map();
    const openedUrls = [];
    let next = 0;

    const docxPath = 'C:/samples/学术论文草稿.docx';
    const odtPath = 'C:/samples/安全测试.odt';
    const docPath = 'C:/samples/旧版报告.doc';

    const wordMetas = new Map([
      [docxPath, {
        name: '学术论文草稿.docx',
        path: docxPath,
        format: 'docx',
        fileSize: docxByteArray.length,
        mode: 'docx',
        notice: null,
        token: 'tok-docx-1',
        html: null,
        plainText: null,
        convertedMediaCount: 0,
      }],
      [odtPath, {
        name: '安全测试.odt',
        path: odtPath,
        format: 'odt',
        fileSize: 1024,
        mode: 'html_safe',
        notice: 'ODT 文档轻量只读视图',
        token: null,
        html: '<h1>安全章节</h1><p>正文内容<script>window.__xssFired = true;</script><a href="javascript:window.__xssFired=true">恶意链接</a></p>',
        plainText: '安全章节\n正文内容',
        convertedMediaCount: 0,
      }],
      [docPath, {
        name: '旧版报告.doc',
        path: docPath,
        format: 'doc',
        fileSize: 2048,
        mode: 'plain_fallback',
        notice: '当前为旧版 .doc 文本降级视图，建议转换为 .docx 查看完整排版。',
        token: null,
        html: null,
        plainText: '旧版标题\n第一段降级正文内容。',
        convertedMediaCount: 0,
      }],
    ]);

    window.wordFixture = { nextOpen: [docxPath], openedUrls, docxPath, odtPath, docPath };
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
            return [...window.wordFixture.nextOpen];
          case 'read_word_document': {
            const meta = wordMetas.get(args.path);
            if (!meta) throw '找不到 Word 文档';
            return structuredClone(meta);
          }
          case 'read_word_docx_bytes':
            return new Uint8Array(docxByteArray).buffer;
          case 'open_external_url':
            openedUrls.push(args.url);
            return null;
          default:
            return null;
        }
      },
    };
  }, { docxByteArray });

  const page = await context.newPage();
  const loadedWordChunks = [];
  page.on('response', response => {
    if (/\/assets\/(WordPane|word)-.*\.js$/.test(response.url())) loadedWordChunks.push(response.url());
  });
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(String(err)));

  await page.goto(base);
  await page.waitForSelector('.welcome');
  // 冷启动零加载 Word 分包
  assert.equal(loadedWordChunks.length, 0, '冷启动不应预加载 Word chunk');

  // 1. 打开 .docx，验证懒加载、无顶部工具栏、只读顶栏矩阵
  await page.getByRole('button', { name: '打开', exact: true }).click();
  await page.waitForSelector('.word-pane .word-docx');
  assert.ok(loadedWordChunks.length >= 1, '打开 Word 文档后应动态加载 Word chunk');
  assert.equal(await page.locator('.document-toolbar').count(), 0, 'Word 标签不应渲染顶部工具栏');

  await expect(page.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: '更多保存选项' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '快速撤销' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '快速重做' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '快速打印' })).toBeDisabled();

  // 2. 验证嵌入 PNG 图片、OMML MathML 公式（分数/根号/积分/矩阵）、外链拦截
  const imgCount = await page.locator('.word-pane img').count();
  assert.ok(imgCount >= 1, '应正常渲染嵌入 PNG 图片');
  await expect.poll(async () => page.locator('.word-pane img').first().evaluate(el => el.complete && el.naturalWidth > 0)).toBe(true);

  const mathStats = await page.evaluate(() => ({
    math: document.querySelectorAll('.word-pane math').length,
    mfrac: document.querySelectorAll('.word-pane math mfrac').length,
    msqrt: document.querySelectorAll('.word-pane math msqrt').length,
    msubsup: document.querySelectorAll('.word-pane math msubsup').length,
    mtable: document.querySelectorAll('.word-pane math mtable').length,
  }));
  assert.ok(mathStats.math >= 2, `应渲染至少 2 个 OMML MathML 公式，实际: ${JSON.stringify(mathStats)}`);
  assert.ok(mathStats.mfrac >= 1 && mathStats.msqrt >= 1 && mathStats.msubsup >= 1 && mathStats.mtable >= 1,
    `MathML 结构不完整: ${JSON.stringify(mathStats)}`);

  // 点击外部链接 -> 应调用 open_external_url 而非跳出应用
  await page.locator('.word-pane a', { hasText: 'arXiv 论文链接' }).click();
  const openedUrls = await page.evaluate(() => window.wordFixture.openedUrls);
  assert.deepEqual(openedUrls, ['https://arxiv.org/abs/2401.00001']);

  // 点击文内书签链接 -> 不触发外链调用
  await page.locator('.word-pane a', { hasText: '结论章节' }).click();
  assert.deepEqual(await page.evaluate(() => window.wordFixture.openedUrls), ['https://arxiv.org/abs/2401.00001']);

  // 3. 验证 Ctrl+F 文内查找与 CSS Custom Highlight API（“算法”在全文共出现 4 次）
  await page.keyboard.press('Control+f');
  const findInput = page.locator('.word-find-input');
  await expect(findInput).toBeVisible();
  await findInput.fill('算法');
  await expect(page.locator('.word-find-count')).toHaveText('1 / 4');
  const highlightSize = await page.evaluate(() => CSS.highlights?.get('word-find-all')?.size ?? -1);
  assert.equal(highlightSize, 4, 'CSS.highlights 应注册 4 个匹配 Range');

  await findInput.press('Enter');
  await expect(page.locator('.word-find-count')).toHaveText('2 / 4');
  await findInput.press('Escape');
  await expect(findInput).toHaveCount(0);

  // 4. 验证右下角浮动菜单缩放功能及移到下栏正常显示
  await page.locator('.word-pane .floating-dock-trigger').click();
  await page.getByRole('button', { name: '放大' }).click();
  await expect(page.locator('.word-dock-meta')).toContainText('115%');

  await page.getByRole('button', { name: '上栏标签操作' }).click();
  await page.getByRole('button', { name: '移到下栏' }).click();
  await expect(page.locator('.workspace-slot[data-column="lower"] .word-pane')).toBeVisible();

  // 5. 打开 .odt 安全 HTML 样本 -> 确认 <script> 与 javascript: 全部被剥离且零 XSS 执行
  await page.evaluate(() => { window.wordFixture.nextOpen = [window.wordFixture.odtPath]; });
  await page.getByRole('button', { name: '打开', exact: true }).click();
  await expect(page.locator('.word-pane[data-format="odt"] .word-paper')).toContainText('正文内容');
  const xssState = await page.evaluate(() => ({
    fired: Boolean(window.__xssFired),
    scripts: document.querySelectorAll('.word-pane[data-format="odt"] script').length,
    badLinks: document.querySelectorAll('.word-pane[data-format="odt"] a[href^="javascript:"]').length,
  }));
  assert.deepEqual(xssState, { fired: false, scripts: 0, badLinks: 0 });

  // 6. 打开 .doc 降级文本样本 -> 验证降级横幅提示与正文展示
  await page.evaluate(() => { window.wordFixture.nextOpen = [window.wordFixture.docPath]; });
  await page.getByRole('button', { name: '打开', exact: true }).click();
  await expect(page.locator('.word-pane[data-format="doc"] .word-status-banner')).toContainText('旧版 .doc 文本降级视图');
  await expect(page.locator('.word-pane[data-format="doc"] .word-paper')).toContainText('第一段降级正文内容');

  assert.equal(pageErrors.length, 0, `页面不应存在未捕获异常: ${pageErrors.join('; ')}`);
  console.log('Stage 5 word workspace E2E verification passed!');
} finally {
  await browser?.close();
  server.kill();
}
