# UI 和翻译更新验收记录

2026-12-01。基线为发布标签 `v2.2.6`（`41c0d32`）。候选包含第一批、第二批、第三批 A 和第三批 B 的改动。[批次方案](UI_AND_TRANSLATION_UPDATE_PLAN.md) · [2.2.6 发布记录](https://github.com/MPomelo/PDFreader/releases/tag/v2.2.6)

## 验证结果

| 场景 | 结果与覆盖 |
| --- | --- |
| 构建与自动化 | 前端和生产桌面构建通过。前端与阶段测试 58 项通过。Rust 默认 57 项通过，另有 4 项 WinHTTP 和 1 项 Windows 凭据管理器测试通过。Edge 的工作区、文本、链接预览、批注检查通过。PDF.js 6.5.438 的压缩包和四个本地补丁可重放。 |
| 工作区与外观 | Edge 检查了单栏、两栏、三栏、跨栏拖动、左导航、主题与三套底色、字号、密度、焦点、对比度、系统主题和强制颜色模拟。PDF iframe 与宿主同步，原始 PDF 页面颜色保持。 |
| 键盘 | Edge 检查了 `Ctrl+O/S/F/W`、`Ctrl+Tab`、`Ctrl+Shift+Tab`、`F6/Shift+F6` 和 `Ctrl+Shift+Enter`。数字键映射覆盖 `Ctrl+1` 至 `Ctrl+9`。输入法组合事件通过模拟检查。 |
| Windows 窗口 | 在宿主实际 125% DPI 下检查了最大化、还原、标题区双击、分隔器拖动和键盘调整、文件选择器取消后的焦点恢复，以及有未保存文字时取消关闭。用 WebView2 设备指标模拟 100%、125%、150%，各检查了 720×500、1280×760 和 1600×900 下的标签、加号、工具栏、菜单边界及窗口按钮。 |
| PDF、文本和草稿 | Edge 验证原件保护、批注保存和导出、Markdown 图片附件及保存错误。Windows 综合验收恢复了未保存 Markdown 与 PDF 批注，通过系统保存窗口导出并重开批注副本，原件字节保持一致。 |
| OCR、译文、笔记和问答 | 原生 Windows 验证了中英文扫描页 OCR、双栏阅读顺序、取消、校对后翻译及加入问答，以及重启后通过历史引用定位原页。Edge 验证了两个 PDF 间迟到译文隔离、固定或跟随来源、取消、纯文本和 Markdown 复制、保存并重开笔记。官网交接使用模拟剪贴板和浏览器调用。 |
| 翻译协议与凭据 | 合成响应和 Windows 回环覆盖了请求路由、鉴权头、简繁语言映射、长选区、取消、超时、错误脱敏和截断。LibreTranslate 在实例不支持所选组合时先提示。兼容服务的凭据绑定和原生凭据存取独立验证。 |
| 2.2.4 覆盖升级 | 隔离 NSIS 安装通过。确认候选 x64 程序替换了旧程序，并恢复 PDF 第 2 页、Markdown、布局和旧格式对话。 |
| 2.2.6 覆盖升级 | 从发布标签构建的隔离旧版实际写入阅读位置、深色主题、Markdown 草稿、问答历史、翻译配置和虚拟 Windows 凭据。候选版恢复了这些状态，可读取、编辑旧配置并使用原凭据完成回环翻译。改址后旧密钥未发往新地址。核对了 PDF 与 Markdown 原件字节。 |

两组覆盖升级使用独立的 QA 产品和配置目录。旧版和候选保留原版本号，通过可执行文件哈希确认已覆盖。复跑支持在 `test:windows-upgrade` 中增加 `--from-2.2.6`，默认 CI 路径仍使用 2.2.4。[运行说明](../CONTRIBUTING.md#windows-upgrade-regression)

## 尚未验证

- 真实云端翻译与 AI 账户的连通性、权限、额度、计费，以及实际 Ollama 与 LibreTranslate 模型的推理和译文质量。MyMemory 保留文档入口，当前停用。
- 系统剪贴板到默认浏览器的官网粘贴流程，以及原生中文输入法候选窗口。Windows 实际设置为 100% 或 150% 时的原生窗口和系统弹窗也未实测。
- QA 安装包禁用生产安装钩子，并使用已安装的 WebView2。正式安装包的文件关联、安装钩子、新机器的 WebView2 引导安装及应用内自动更新留待在相应环境验证。

## 翻译 A4 验收

2026-12-02。在 `v2.2.7-rc03`（`4bf3464`）的工作区上验收 A1–A4 翻译改动。

| 项目 | 验收结果 |
| --- | --- |
| Qwen-MT 请求与响应 | 模拟传输核对官方工作空间 URL、Bearer、单条原文、语言参数和完整响应。覆盖取消、空白、截断、异常结束及错误详情脱敏。 |
| 旧配置与凭据 | 核对示例域名拦截、迁移后区域地址保留，以及凭据或配置保存失败时原配置和旧密钥仍可用。用唯一的假密钥验证 Windows 凭据回退。 |
| 测试与正式请求模式 | Windows 本机回环验证两种响应模式下的固定样例和选区请求。模拟传输回归 DeepSeek、MiMo、Anthropic 和通用兼容服务。浏览器覆盖百炼指定型号的流式提示。 |
| 选区翻译和缓存 | Chrome 使用真实 PDF.js 和模拟桌面 IPC。Qwen-MT 从 PDF 选区走完整响应，取消后的迟到结果与截断结果均未写入缓存，成功重试的译文按纯文本显示并缓存。缓存单测覆盖模型、地址和语言组合隔离。 |

通过的命令为 `npm run build`、`npm run test:stage03`、`npm run test:stage04`、`npm run test:stage05`、`npm run test:workspace-browser`、`npm run test:native -- translation -- --include-ignored`（27 项）、`npm run test:native -- secrets::tests -- --include-ignored`（3 项）和 `git diff --check`。

云端账号、地区授权及套餐兼容性仍需使用相应账号验证。Windows 安装、升级和文件夹功能的联合验收归后续批次。

## 文件夹浏览与联合验收（批次 3–6）

2026-12-02。在 `v2.2.7-rc03`（`4bf3464`）工作区上联合验收批次 3（原生目录浏览）、批次 4（左侧功能栏入口与文件树）、批次 5（行内新建与纯文本只读预览）与批次 6（组合回归与文档整理）。

| 项目 | 验收结果 |
| --- | --- |
| 原生目录会话与边界 | Rust 单测覆盖两层自然排序、扩展名分类、已授权文档反查父目录、200 项分页与刷新游标失效、越界路径/保留设备名/ADS/失效会话拒绝、长中文嵌套路径、同名不同路径以及 5,000 条目 25 页惰性加载。宿主机真实 `mklink /J` 验证 NTFS 目录联接标记为链接并拦截列举、打开、纯文本读取与新建。 |
| 行内新建与读写竞态 | Rust 单测与 8 线程并发竞态验证 `create_new` 独占创建无覆盖、无扩展名自动追加 `.txt`、单级目录与非法名称拦截、新建后立即授权。Edge 文本回归验证目标目录解析、实时 `.txt` 预览、重名保留输入、`Esc` 优先取消行内输入且不收起面板、新建 `.md` 直接进入编辑模式。 |
| 纯文本只读与编码 | Rust 单测验证 8 MiB 有界读取、UTF-16LE/BE BOM、GB18030 回退、HTML 原文、PNG/NUL/控制字符伪装二进制拦截且不污染 `AllowedFiles`。Edge 文本回归验证二次确认提示、「纯文本 · 只读」工具栏与状态栏、防编辑与防 `Ctrl+S`、查找（无替换）、编码弹窗取消与「更换编码」原地重读、关闭文件夹后保留快照以及工作区持久化与草稿零污染。 |
| 树与翻译联合回归 | Edge 三栏回归验证目录树打开 PDF 后完成真实 PDF.js 选区翻译，切换根目录期间原 PDF 标签与译文会话保持完好；覆盖单文件收起与手动定位、多文件跟随开关、同目录切换不重复读盘、隐藏暂停读取、迟到响应屏蔽、1600/1280/900/720 px 停靠与抽屉切换无水平溢出、浅深色与标准/紧凑密度切换，以及重启后普通文档正常恢复。 |

通过的联合验收命令：`npm run build`、`npm run test:stage03`（4 项）、`npm run test:stage04`（8 项）、`npm run test:stage05`（8 项）、`npm run test:workspace`（11 项）、`npm run test:workspace-browser`、`npm run test:text-browser`、`npm run test:native`（77 项通过，9 项宿主机/环境跳过）、`npm run test:native -- explorer::tests::windows_junction_is_marked_as_link_and_blocked_from_listing_or_opening -- --ignored`（1 项通过）、`npm run audit:public`（630 个已跟踪文件通过）与 `git diff --check`。

仍需在目标真机或独立测试环境实测的范围：真实云端翻译与 AI 账户（含百炼 Qwen-MT 地区端点、DeepSeek、MiMo、Anthropic、Google/Azure/DeepL 及实际本地 Ollama/LibreTranslate）、系统文件对话框与原生中文输入法候选窗、只读磁盘/受限系统目录实际写入权限提示，以及基于 `.github/workflows/windows.yml` 的正式 Windows NSIS 安装与覆盖升级包。
