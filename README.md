# PDFreader

面向文献阅读的 Windows 本地文档工作区，支持 PDF 阅读与批注、Word 只读查询、表格查看与单元格编辑、图片只读查看、Markdown 笔记和 TXT 编辑。

A local Windows workspace for reading and annotating PDFs, viewing Word documents and images, viewing/editing spreadsheets, writing Markdown notes, and editing plain text.

[下载 2.3.0 正式版](https://github.com/MPomelo/PDFreader/releases/tag/v2.3.0) · [使用说明](docs/WORKSPACE_TABS_AND_SETTINGS.md) · [构建与贡献](CONTRIBUTING.md) · [隐私说明](docs/PRIVACY.md)

![PDFreader 阅读与翻译界面](docs/assets/workspace-light.png)

*截图使用项目自制示例 PDF；右侧译文为明确模拟的演示响应，不代表真实 API 测试结果。*

## 功能

- **多文档标签与视觉分类**：同一窗口打开或拖入 PDF、Word（`.docx`/`.doc`/`.rtf`/`.odt`）、表格（`.xlsx`/`.xlsm`/`.xls`/`.ods`/`.csv`/`.tsv`）、图片（PNG/JPG/WebP/GIF/BMP/ICO/SVG/AVIF/TIFF/HEIC）、Markdown 和 TXT，6 类大图标配双主题独立色系，支持上/下/右三栏任意组合。
- **紧凑顶栏与浮动操作按钮**：顶栏「打开」「保存」采用合并下拉按钮并统一管理全文档撤销/重做；仅 PDF 保留栏内顶部工具栏，TXT、Markdown、图片、表格、Word 均采用无顶部工具栏 + 右下角悬停浮动按钮，释放更大内容视野。
- **Word 只读查询**：高保真渲染 `.docx`（支持嵌入图片、外链安全跳转、文内书签、OMML 原生 MathML 数学公式及 Windows GDI+ 转码 MathType WMF/EMF 预览图），支持 `.odt`/`.rtf` 清洗安全 HTML 展示与旧版 `.doc`（优先 LibreOffice 静默转预览，否则降级 OLE2 段落文本），支持零 DOM 破坏的 `Ctrl+F` 全文查找与 AI `@` 引用。
- **表格查看与单元格编辑**：二维虚拟滚动网格支持多工作表切换、公式提示、合并单元格、单格与多格选区编辑、复制为 Markdown/CSV、`Ctrl+F` 查找及撤销/重做同步；`.csv`/`.tsv` 自动识别 UTF-8/BOM/GB18030，`.xlsx` 支持增量写回保留原样式与多工作表，`.xls`/`.ods`/`.xlsm` 受保护只读并支持另存为 `.xlsx`/`.csv` 副本。
- **图片只读查看与 Markdown 双击放大**：独立图片标签支持滚轮缩放、拖拽、旋转、像素清晰模式、多页 TIFF 翻页与离线 OCR；Markdown 预览区双击图片可弹出贴边无留白放大查看弹窗。
- **Markdown 笔记**：源码编辑、即时预览与左右分栏，离线排版公式，支持表格、任务清单、代码高亮及图片附件。
- **TXT 编辑**：纯文本显示、撤销重做、查找替换、自动换行；状态栏显示行列号、编码和换行格式。
- **文本草稿恢复**：Windows 桌面版定期保留 Markdown 和 TXT 的本地草稿。异常退出后可预览并恢复，原文件发生变化时可另存恢复副本。
- **阅读与批注**：目录、缩略图、查找、旋转、打印、高亮、下划线、删除线、文本、画笔与独立注释。选中文字后右键可快速复制、标注或翻译。
- **链接预览**：鼠标停在 PDF 内部链接上可查看图表、参考文献条目或目标页，点击跳转到原链接的位置。
- **保留原件**：导出带批注的 PDF 副本；关闭标签或整窗时检查未保存修改，支持保存、放弃、取消。
- **PDF 批注恢复**：意外退出后可导出并打开最近一次批注快照，保留原 PDF。
- **离线 OCR**。在「阅读工具 → 离线识别当前页」使用 Windows 已安装的 OCR 语言包，支持按左右栏识别。校对后可复制、翻译或加入问答。
- **选区翻译**。支持官网交接、机器翻译和 AI 翻译。机器译文按纯文本保存，支持流式的 AI 服务可输出 Markdown 和数学公式。两种应用内译文都可保存为笔记。
- **三栏工作区**：上栏、下栏和右栏可各自打开标签，支持移栏、调整比例和恢复布局。
- **文件夹面板与纯文本预览**：桌面版左侧功能栏与「文件」菜单提供文件夹树浏览，支持按需加载、行内新建 `.txt`/`.md`/`.markdown` 与单级目录、可选跟随当前文档，以及对日志、配置和 HTML 源码等常见文本格式进行 8 MiB 内只读纯文本查看与编码切换。
- **AI 对话**：用 `@` 添加文档资料，用 `/` 使用快捷命令。支持 ChatGPT 订阅登录、Ollama 本地模型、OpenAI、Anthropic 和第三方兼容 API。回答中的引用可以重新打开本地原文，文件移动后可重新关联，也可查看发送时的原文片段。
- **本地数据**：阅读恢复、最近文件、按文档隔离的翻译缓存、独立笔记及 Markdown 导出。

![PDFreader 翻译设置](docs/assets/settings.png)

## 安装与开始

当前源码版本为 **2.3.1-rc01**，适用于 Windows 10/11 x64。[下载 2.3.1-rc01 预发行版](https://github.com/MPomelo/PDFreader/releases/tag/v2.3.1-rc01) · [查看版本说明](docs/RELEASE_NOTES.md)

1. 在 GitHub 下载最新版本的 Windows x64 `-setup.exe`，并用同页的 `SHA256SUMS.txt` 核对。[2.3.0 正式版](https://github.com/MPomelo/PDFreader/releases/tag/v2.3.0)
2. 运行安装程序。应用使用 Microsoft Edge WebView2 Runtime；已有运行时可离线阅读，缺失时安装程序需要联网下载安装运行时。日常使用无需 Node.js 或 Python。
3. 点击“打开”选择文档，或通过“＋”新建 Markdown 和 TXT；桌面版也可从「文件 → 打开文件夹…」或左侧功能栏的文件夹图标浏览目录、行内新建文件或以纯文本只读方式查看日志与配置文件。PDF 也可从资源管理器的“打开方式”打开。
4. 要在应用内翻译，在「设置 → 翻译配置」添加服务（含百炼 Qwen-MT 专用协议及旧版配置一键迁移），填写相应的语言或模型，按需要输入密钥。可先测试固定短句，再保存并设为当前服务。选中文字后按 `Ctrl+Shift+Enter`。要通过 Google 翻译或必应翻译官网翻译，可从译文栏的「网页翻译」复制文字并打开官网，然后手动粘贴。
5. 需要使用 ChatGPT 订阅对话时，进入「设置 → AI设置 → 模型服务」，选择「ChatGPT 订阅」并登录授权。

2.2.6 和更早版本需要从发布页手动下载预发行版。2.2.7-rc01 起可在「设置 → 关于与更新」勾选「包括预发行版」，检查后续候选版本。

安装包目前未做代码签名，Windows 可能显示未知发布者提示。只在确认下载来源与校验和后继续。在线翻译的费用与隐私规则由对应服务决定。自动翻译每次启动默认关闭，切换当前服务后需重新启用。

| 快捷键 | 操作 |
| --- | --- |
| Ctrl+O | 打开文档 |
| Ctrl+S | 保存文本/表格或导出带批注的 PDF |
| Ctrl+Shift+S | 另存为（文本与表格支持，受保护表格可导出为 `.xlsx`/`.csv`） |
| Ctrl+F | 文档内查找（PDF、文本、表格与 Word 均支持） |
| Ctrl+Tab / Ctrl+Shift+Tab | 后一个 / 前一个标签 |
| Ctrl+1…8 / Ctrl+9 | 指定标签 / 最后一个标签 |
| Ctrl+W | 关闭当前标签 |
| Ctrl+Shift+Enter | 翻译当前选区 |

## 从源码构建

需要 Node.js 24+、Rust 1.90+、Visual Studio C++ 工具链与 Windows SDK，以及 WebView2 Runtime。

```powershell
git clone https://github.com/MPomelo/PDFreader.git
cd PDFreader
npm ci
npm run desktop:dev
# 独立 EXE / 主要分发安装包
npm run desktop:build
npm run desktop:bundle
```

安装包输出到 `src-tauri/target/release/bundle/nsis/`。阅读内核、Worker、图标、Markdown 与数学字体均随应用分发。开发、测试与许可再生成命令见 [CONTRIBUTING](CONTRIBUTING.md)。Windows CI 会运行本地检查并构建安装包，不调用付费 API，也不会自动发布正式版本。

技术栈：Tauri 2 / Rust、React / TypeScript、固定版本 PDF.js、Fluent 20 Regular、CodeMirror 6、Markdown / KaTeX。应用面向 Windows x64。OCR 支持手动识别当前页。

## 开源与来源

项目自有代码采用 [MIT](LICENSE)。PDF.js、Fluent 图标及其他依赖各自保留原许可，详见 [NOTICE](NOTICE)、[来源记录](docs/REFERENCES.md)和 [第三方许可](licenses)。PDFgear 仅作为交互分组参考，未复制其源码、品牌或素材。

欢迎提交可复现的问题或改进。请使用自制[演示文档](docs/assets/research-notes.pdf)，不要公开上传密钥、私人论文或个人阅读记录。
