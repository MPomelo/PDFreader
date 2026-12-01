# PDFreader 界面与翻译配置更新计划

编写日期为 2026-11-30。代码基线为 PDFreader 2.2.6，`main` 提交
`41c0d32b55b979aeaf93f779e7a6eefaf7723374`。适用平台为 Windows 10/11 x64 和
WebView2。开始实现前重新检查 `git status`、`git log` 和仓库说明。保留用户已有修改。
如果基线已改变，以实际代码为准，并在该批交付时记录调整。

> **给新对话的任务**
>
> 按本文件的批次实施。先做第一批，构建并运行相关回归，汇报实际结果后再进入下一批。
> 用户指定批次时按指定范围交付，其他批次仍作为后续计划。汇总回归放在最后执行。
> 本文件描述本轮实现范围。发布版本、推送、打标签和发布安装包另由用户安排。

## 1. 用户要求和范围

| 用户关心的问题 | 本轮设计决定 |
| --- | --- |
| 工具栏、标签栏的细线和尺寸 | 移除装饰性细线和相邻双边框。用间距、底色和选中态表达分组，保留真实分栏线。 |
| 上、下、左、右是否对齐 | 上、下、右共用标签行高。左侧导航标题行与上栏和右栏首行对齐。根据各栏容器宽度收纳内容。 |
| 小图标和小黑三角 | 统一 Fluent Regular 图标语义与大小。功能菜单用按钮，内容展开用细线方向箭头。全界面逐处清理。 |
| 译文重复显示原文 | 移除「原始提取文本」展开项。上方唯一的「原文」仍表示本次实际提交的完整选区或片段。 |
| 顶部「打开」那一栏 | 放全局打开、侧栏、布局、设置、窗口控制。标签和文档命令留在对应层级。 |
| 深浅界面可换底色 | 中性灰、暖纸、冷雾蓝各提供一套浅色与深色。模式、底色、强调色、密度相互独立。 |
| 免费谷歌、必应与常见服务 | 增加两家官网入口，也提供获官方支持的 API、免密钥候选、本地方案和常用 AI 预设。明确配置条件与费用。 |

两张 2026-11-30 截图分别显示右栏标签与工具栏的错位和细线，以及译文详情的黑色三角。
截图只用于了解现状。新对话没有图片时，仍可依据本文件实现。

必须保留已有 PDF 页码、缩放、选区、批注、导出、OCR、链接预览和引文。
保留 Markdown/TXT 编码、保存冲突、附件与草稿恢复。各文档的译文、AI 引用、历史、
临时对话、设置草稿与工作区恢复都要回归。外观调整限于界面及阅读底板，PDF 页面颜色和导出内容照旧。
翻译服务覆盖现有选区和 OCR 文本。一键上传整份文档、OCR 批处理、公式识别及更换 PDF 内核不在本轮范围。

## 2. 技术基线和代码入口

| 范围 | 现状和入口 |
| --- | --- |
| 顶栏与宿主交互 | [TitleBar](../src/ui/TitleBar.tsx)、[WindowControls](../src/ui/WindowControls.tsx)、[主界面](../src/main.tsx)。检查 `onToggleNavigation` 和文档打开目标。 |
| 标签、分栏与布局 | [WorkspaceTabs](../src/workspace/WorkspaceTabs.tsx)、[WorkspaceHeader](../src/workspace/WorkspaceHeader.tsx)、[工作区样式](../src/ui/workspace.css)、[布局模型](../src/workspace/layout.ts)、[状态存储](../src/workspace/useWorkspaceStore.ts)。上栏标签 34 px，紧凑栏 29 px。有相邻标签伪元素竖线。栏头实际高度被传给内容区。新建菜单已用原生 popover 做限宽和翻转。 |
| 文档命令与快捷键 | [PDF 工具栏](../src/ui/DocumentToolbar.tsx)、[文本工具栏](../src/text/TextToolbar.tsx)、[译文来源](../src/workspace/TranslationSource.tsx)、[全局快捷键](../src/ui/useGlobalShortcuts.ts)。有依赖 PDF 选区的命令，检查点击菜单时选区是否保留。 |
| 译文 | [结果](../src/translation/TranslationOutput.tsx)、[请求和缓存](../src/translation/TranslationView.tsx)、[工作区译文](../src/workspace/WorkspaceTranslation.tsx)。`original` 用于展示，`originalRaw` 还有比较、笔记和重译用途。 |
| 外观与 PDF iframe | [外观类型](../src/ui/appearance.ts)、[设置](../src/ui/SettingsDialog.tsx)、[共用外观](../public/appearance.css)、[颜色](../src/ui/tokens.css)、[ReaderAdapter](../src/reader/ReaderAdapter.ts)、[PDF 桥接](../public/pdfjs/web/bridge.mjs)、[PDF 自定义样式](../public/pdfjs/web/pdfreader.css)。已有主题模式和强调色，由桥接同步到 iframe。 |
| 翻译服务与数据 | [翻译设置](../src/translation/TranslationSettings.tsx)、[前端接口](../src/translation/client.ts)、[Rust 翻译](../src-tauri/src/translation.rs)、[兼容协议工具](../src-tauri/src/openai_compat.rs)、[对话预设](../src/chat/chat-api.ts)、[本地存储](../src/local/repository.ts)。翻译默认 DeepSeek、MiMo、自定义，Rust 也按这三类校验。主要传输为 Chat Completions。对话和翻译分别保有配置和凭据。 |

## 3. 界面实施规格

### 3.1 区域、尺寸和细线

规格为 CSS px。Windows 系统缩放后复测实际视觉和热区。

```text
40 px 标题栏    应用标识  打开  左侧栏      拖窗空白     布局  设置    － □ ×
                 左导航标题   上栏标签  ＋  ⋯             右栏标签  ＋  ⋯
                              PDF / 文本工具栏             译文 / 对话操作
                 导航内容     上栏内容                      右栏内容
                              上下可拖分隔线                右栏继续贯穿
                              下栏标签  ＋  ⋯
                              下栏内容
```

- 上、下、右栏标签行默认 **34 px**，紧凑模式统一 **30 px**。左侧导航标题采用相同行高和内边距。
  右栏横跨上下时，其顶部与上栏对齐，右栏中段保持连续。先核对栏头实测高度传递，避免内容被遮盖。
- 标签宽度约 **80–220 px**，根据标题与本栏剩余宽度调整。长标题省略，辅助技术与提示可获取全名。
  键盘访问和标签选中时滚动本栏标签区使其可见。预留关闭按钮和脏标记空间；隐藏按钮不能成为不可见的鼠标热区。
  `＋`、栏位操作、关闭和跨栏移动始终可达。
- 文档工具栏目标 **38 px**。标签图标 16 px，主工具图标 20 px，常用按钮热区 28–32 px。
  窄栏根据容器宽度收纳低频动作，优先保留页码、查找及溢出入口。继续按空间展示导出、缩放、批注和翻译。
  放入菜单的动作仍可通过键盘访问。断点在 720 px 窄窗和多栏实测后定值。
- 移除标签短竖线、工具组装饰线和重叠双边框。工具组留 6–8 px 间距。区域交界最多显示一条分界。
  真实分隔线保持 **1 px** 可见、约 **9 px** 拖动热区，悬停和焦点态加强识别度。热区不能吞掉周围点击。
  活动标签用底色与文字对比度，当前栏只留一个主要强调标记。

### 3.2 顶部与工具栏

| 命令 | 行为 |
| --- | --- |
| 打开 | 标题栏和 Ctrl+O 指向当前可见且聚焦的文档栏；不适用时用可见上栏或首个可见栏。某栏 `＋ → 打开文档` 始终指定该栏。取消选择器保留原焦点和选中态。 |
| 左侧栏 | 按钮切换显隐，展开恢复原侧栏视图。目录、最近文件、笔记和批注在侧栏内切换。关闭后焦点回到触发按钮或当前文档。 |
| 布局 | 显示各栏开关，分别命名「显示／收起」「退出单栏」「恢复默认比例」。保留最后一个可见栏。恢复比例不移动、关闭或清空文档。 |
| 设置、窗口控制 | 设置靠右，窄窗可收成有可访问名称的图标。窗口按钮固定在最右。仅空白区域参与拖窗。检查双击、最大化/还原、系统贴靠和脏文档关闭保护。栏位放大与窗口最大化的名称和图标应有区别。 |
| PDF 与文本工具栏 | PDF 常用区按导出、页码/缩放、查找、批注/翻译和更多组织。旋转、打印、OCR、滚动方式及页面布局进入分组菜单。Markdown/TXT 同高，按能力展示保存、查找、编辑/预览、编码和图片。 |

打开模态弹窗、文档恢复、另存选择器、分栏拖动和 PDF iframe 选区时，禁用冲突操作并在结束后恢复。
保留现有 Ctrl+W、Ctrl+S、Ctrl+F、Ctrl+Tab、Ctrl+1…9、F6 和 Ctrl+Shift+Enter 的含义及输入法处理。

### 3.3 图标、菜单和展开控件

沿用 Fluent System Icons Regular。确认图标导入名后使用带类型特征的 PDF、文本文件、
翻译、聊天和引文图标。「工具」用扳手配文字；纯溢出使用横向省略号；栏位显隐采用侧栏或明显有方向的图标。
同一种动作的语义、线宽、点击面积和高亮规则一致。

命令菜单从按钮触发，按实际选择的 ARIA 角色实现键盘操作。复用适合的 popover 和现有限宽、翻转逻辑。
点击外部与 Escape 关闭，焦点按情形返回触发器或新激活项。处理子菜单关闭、切换文档、调整大小及打开模态框。
「原文」「源码」「详情」「思考」「提示词与术语」是内容展开，采用 16 px 右向/下向箭头、
可访问名称和展开状态。清除浏览器默认黑色标记；省略号无需再加箭头。

覆盖清单包括顶栏布局、各栏 `＋`、标签操作、译文来源、紧凑工具、批注、阅读工具、译文结果、AI 资料
与设置。检查宿主维护的 PDF 浮层，以及操作系统原生控件与应用自绘控件的区别。

### 3.4 译文输出

上方状态行显示结果状态和必要页码。右侧「原文」显示实际提交的完整片段。
移除「原始提取文本」显示项与专用样式。保留 `originalRaw` 的内部语义、`showOriginal` 和 `showMetadata` 偏好。
一组动作即可满足使用。主按钮复制纯文本，次级菜单含「复制 Markdown」「查看源码」「重译」。
成功译文的「保存笔记」优先显示，窄栏可收进更多。元信息只渲染一份，按偏好展示；
缺失模型名或 tokens 时按协议显示可获得的数据。

流式、取消、失败、成功有可区分状态。允许在明确标注未完成的情况下手动复制，成功结果才保存笔记和成功缓存。
文档 A/B 状态分开，原文和源码展开可按同一翻译快照恢复；首次访问使用全局默认。
切换来源、关闭再重开译文、重译或 OCR 校对后翻译，均以原文档与请求身份为准。

### 3.5 外观与兼容

| 底色 | 浅色工具区／内容区／阅读底板 | 深色工具区／内容区／阅读底板 |
| --- | --- | --- |
| 中性灰，默认 | `#F6F7F9`／`#FFFFFF`／`#EDF0F4` | `#191B20`／`#22262D`／`#13161B` |
| 暖纸 | `#F3EEE5`／`#FFFCF5`／`#EDE4D6` | `#25211D`／`#302923`／`#1C1916` |
| 冷雾蓝 | `#EDF2F7`／`#F8FAFD`／`#E5EDF5` | `#19232F`／`#222F3E`／`#131C26` |

次要文字的初始值为浅色 `#58616D`、深色 `#B1B8C2`。上述背景组合的最低示例对比度分别约
4.98∶1 和 6.80∶1。实施时额外测文字、必要控件轮廓、各强调色的选中/悬停/焦点和状态。
普通文字以 4.5∶1 为下限。强制颜色优先用系统色，响应减少动态效果的偏好。

外观页面加入可预览的底色和密度，保留原跟随系统、浅/深和强调色。旧记录默认中性灰/标准密度，
过时新字段单独回退，勿因外观字段拒绝整个阅读状态。PDF iframe 不重载文档即可同步新外观。
逐项检查菜单、弹窗、导航、设置、AI、译文、代码块、表格、Markdown/TXT 编辑器、PDF 阅读底板及宿主控件。
页码、缩放、批注和原 PDF 页面颜色继续保留。

## 4. 翻译配置更新

### 4.1 产品流程

设置打开后显示当前服务、已配置服务和「添加服务」。添加页可搜索、按类型查看和收藏。
列表至少写明供应商、连接方式、是否需要账户/密钥、是否本地运行，以及可确认的免费条件。
已配置项显示「待设置」「已配置」「测试通过」等实际状态，允许一人配置同一家供应商的多套账户、
地区或模型。新预设的数量与当前已保存实例的 12 项上限分别处理。

推荐路径为「选预设 → 填必要字段 → 测试固定示例 → 保存 → 设为当前服务」。只有明确操作才联网。
测试连接不提交真实 PDF、Markdown、TXT、OCR 或 AI 历史内容。官方机器翻译显示语言、认证和地区等必要字段；
AI 翻译再显示模型、提示词、术语和流式。查看链接和建立配置都不影响正在使用的默认服务。

### 4.2 Google、必应及其他机器翻译

网页免费、官方 API 免费额度、免密钥和本地运行是不同条件。标注服务的实际门槛及数据去向。
下列额度来自 2026-11-30 前已核对的官方页面或官方索引。实施时再次查阅相应地区与账户规则。
方案本身没有进行真实供应商测试。

| 预设 | 实施和验收 |
| --- | --- |
| **Google 翻译网页、必应翻译网页** | 两项都提供「复制选区并打开官网」。由用户粘贴，原文不拼进 URL；不生成应用内译文缓存。TWP 等开源项目的网页接入及失效记录可用于评估。首批正式入口采用公开网页或官方 API。网页内部接口若另行评估，需重新核实使用条件、稳定性、隐私及网络访问，并经用户明确选择。 [Google 翻译](https://translate.google.com/) · [必应翻译](https://www.bing.com/translator) · [TWP 发布记录](https://github.com/FilipePS/Traduzir-paginas-web/releases) · [QTranslate 免费入口说明](https://github.com/YoukaiCat/QTranslate/blob/main/doc/free-endpoints.md) |
| **Google Cloud Translation Basic** | 单独适配 Basic v2 文本翻译，`POST` 到 `translation.googleapis.com/language/translate/v2`，使用项目 API Key、目标语言和普通文本格式。按官方认证方式传递密钥并遮蔽日志。需要启用 API 与结算。NMT 当前列有每月前 50 万字符对应的抵扣额度。 [v2 接口](https://docs.cloud.google.com/translate/docs/reference/rest/v2/translate) · [开通条件](https://docs.cloud.google.com/translate/docs/setup) · [定价](https://cloud.google.com/products/translate/pricing) |
| **Microsoft Azure Translator** | 先接有明确官方文档的文本翻译 3.0，使用 `api.cognitive.microsofttranslator.com/translate`、版本、目标语言和资源密钥。按资源类型处理 `Ocp-Apim-Subscription-Region`。固定地址模板和专用资源端点分别实测。F0 标称每月 200 万字符。 [REST](https://learn.microsoft.com/en-us/azure/ai-services/translator/text-translation/reference/v3/translate) · [配置与认证](https://learn.microsoft.com/en-us/azure/cognitive-services/translator/quickstart-translator) · [定价](https://azure.microsoft.com/en-us/pricing/details/translator/) |
| **DeepL** | Free 和付费账号使用各自端点。对 `api-free.deepl.com` 或 `api.deepl.com` 调用官方 `/v2/translate`，按 `DeepL-Auth-Key` 认证。API Free 需要账户和密钥，官方标称每月 50 万字符。 [认证](https://developers.deepl.com/docs/getting-started/auth) · [OpenAPI](https://github.com/DeepL/openapi) · [套餐](https://support.deepl.com/hc/en-us/articles/360021200939-DeepL-API-plans) |
| **LibreTranslate 自托管** | 给出可编辑的回环地址、官方 `/translate` 和语言查询。用户需先启动服务并准备语言模型，是否填密钥由实例配置决定。公共托管实例按其规则另行标注。 [接口](https://docs.libretranslate.com/guides/api_usage/) · [密钥](https://docs.libretranslate.com/guides/manage_api_keys/) |
| **MyMemory 可选免密钥** | 给非敏感短选区一个可选应用内入口。官方匿名用量索引列为每日 5,000 字符。正式启用前再核实单请求限长、技术规格与隐私；只查询，不上传翻译记忆。官方文档当前直接访问有 403 时，不猜参数，验收前保持未启用。 [技术规格](https://mymemory.translated.net/doc/spec.php) · [用量](https://mymemory.translated.net/doc/usagelimits.php) |
| **Ollama 本地** | 预备回环地址及本地模型选择，需用户已有服务与模型。与同平台的云模型区分；只有确认在本机运行的模型才标为本地。 [兼容接口](https://docs.ollama.com/api/openai-compatibility) |

### 4.3 常见 AI 预设

覆盖表中的常用服务。预设写清基础地址、认证、区域、支持能力和官方文档。模型优先从服务端读取，
查不到时按官方文档手填。模型名单和可用地区以实际账户为准。某项未完成官方校验或合成样本验收时，
保留为待验收模板，状态不要写成可用。避免硬填模型后一打开页面就发请求。

| 预设 | 必须确认的差异 |
| --- | --- |
| **DeepSeek** | 保留已有官方端点，核对现行模型名称与思考参数。官方特有逻辑只作用于对应官方路由。 [模型与地址](https://api-docs.deepseek.com/quick_start/pricing/) |
| **小米 MiMo** | 当前项目单独使用 `api-key` 路由。复核官方认证、地址、流式和输出上限。保留旧用户配置和密钥绑定。 [现有模板](../src/chat/chat-api.ts) · [MiMo 平台](https://platform.xiaomimimo.com/) |
| **OpenAI** | 官方 Chat Completions，核对各模型支持的参数。现有 ChatGPT 订阅登录和 API Key 留在各自的使用流程。 [官方接口](https://developers.openai.com/api/reference/resources/chat) |
| **Google Gemini** | 保留官方兼容路径 `/v1beta/openai/`，单独校验鉴权和能力。它和 Google Cloud 翻译属于不同模板。 [官方兼容接口](https://aistudio.google.com/docs/openai) |
| **OpenRouter** | 保留官方 `/api/v1`，核对模型标识、账户配额和网关返回格式。 [官方接口](https://openrouter.ai/docs/api/api-reference/chat/send-chat-completion-request) |
| **通义千问** | 工作空间与地区决定地址；拒绝携带未展开的 `{WorkspaceId}` 发请求。兼容路径和已保存的旧地址分别验收。 [区域及兼容路由](https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope) |
| **Kimi、智谱 GLM** | 项目已预备对话资料。按账户地区和官方说明校验路径与可用模型后用于翻译，不把国际站参数套给国内账户。 [Kimi 官方](https://platform.kimi.ai/docs/get-your-api-key) · [现有模板](../src/chat/chat-api.ts) |
| **火山方舟、硅基流动** | 方舟保留 `/api/v3`，核对实账户使用的推理接入点或模型。硅基流动按官方接口处理模型查询与流式响应。 [方舟](https://docs.volcengine.com/docs/ark/integrate-third-party-tools?lang=zh) · [硅基流动](https://docs.siliconflow.cn/docs/api/chat-completions-post) |
| **自定义兼容、Anthropic** | 保留用户自定义地址与认证。Anthropic 原生 Messages 单独适配，可复用项目已有原生请求经验，再按相应接口验收。 [Anthropic Messages](https://platform.claude.com/docs/en/api/messages) |

### 4.4 模块接口、数据兼容与错误

- **预设库和用户实例保持独立。** 预设的稳定标识和用户保存的配置标识分开。更新预设不覆盖自定义地址、
  认证、模型、顺序、当前服务和密钥。对话和翻译可以复用已确认的供应商元数据，激活选择和凭据仍各自绑定。
  如需扩充配置格式，检查 Rust 校验、序列化以及 2.2.6 实际记录。验证旧配置可读、可改、可以继续翻译。
  若新版配置改变旧版读取能力，记录旧配置可恢复的方式。
- **把协议差异封装在 Rust 翻译模块的接口之后。** 先用现有 Chat Completions 与一种机器翻译实现校验接口，
  再接其他协议。请求 URL、认证、语言映射、输出解析及协议错误集中处理，复用现有
  `api_*` 命令、传输、取消和结果渲染。只有支持语言列表、模型列表、流式、术语或模型选项时才显示对应控件。
- **语言和限制按协议。** 显式映射简繁中文和源语言自动检测。未知语言组合及时提示。按官方字节/字符限制校验。
  机器翻译输出视为纯文本，AI 文本仍经现有安全 Markdown/LaTeX 渲染。以同一组选区验证公式、表格、
  引用编号、双栏片段与换行边界。
- **凭据继续由原生端持有。** 复用 Windows Credential Manager 或会话凭据，前端只读取状态。
  账户、地区、端点、认证或协议发生变更时按身份隔离判断需重新填写的凭据。日志、错误、缓存和笔记不带密钥。
  回环 HTTP、外部 HTTPS、自定义 URL 校验和重定向沿用现有约束。供应商失败后提示当前错误，由用户决定是否换服务。
- **保持输出归属与缓存一致。** 继续核对请求 ID、文档 ID、来源、配置和取消状态。
  新协议的缓存命名区分协议、地区、地址、源/目标语言、模型及影响译文的选项；密钥与令牌不进入缓存。
  缓存迁移可以兼容旧键或使旧译文缓存失效，收藏笔记、批注与对话历史要保留。迟到结果不能显示到其他文档或服务。
- **错误分辨到可操作的程度。** 清楚区分未配置、鉴权、地区、模型/语言、限额、网络、超时、取消、
  译文不完整和写入失败。测试固定短句与设置关闭守卫，测试取消后恢复可用状态。
  切换新服务时保持自动翻译的显式启用行为，打开设置或新增预设不产生隐含发送。

## 5. 分批实施、退出条件和交付

| 批次 | 改动范围 | 可交付条件 |
| --- | --- | --- |
| **1. 统一可见细节** | 清理装饰线与默认三角，统一图标和菜单行为，整理译文输出和原文入口。先复用当前网格和外观配置。 | 第 3.3 节入口清单逐处检查。默认、深色、窄栏、键盘、菜单防裁切、PDF 选区与译文复制通过。给出两组有代表性的前后截图。 |
| **2. 分栏和主题** | 统一标签行、侧栏对齐、工具栏溢出、顶部行为、三套配色和密度。 | 单栏、两栏、三栏及旧设置恢复通过。验证分隔器、右栏贯穿、拖动和焦点，以及 PDF 内外主题同步。 |
| **3A. 服务设置与兼容预设** | 预设库、Google/必应官网入口、已验证的常见兼容服务、本地 Ollama。 | 新建、测试、保存、切换、多账户、删除、重启恢复与旧配置通过。可用条目有合成样本的实测结果。 |
| **3B. 专用翻译协议** | Google Cloud、Azure、DeepL、LibreTranslate，核实后可加入 MyMemory。Anthropic 原生也按单独实现验收。 | 各协议有认证失败、限额、正常响应和长文本样本。注明需要凭据、服务或连接条件的条目。 |
| **4. 合并回归** | 联合检查 UI、PDF、OCR、翻译、AI、草稿和工作区的数据衔接，更新实际使用说明。 | 交付已完成的验收记录、尚未验证项和实际取舍。保留早期升级测试，同时用真实 2.2.6 数据格式走升级场景。 |

每一批在当前实现上继续。先补已有测试的覆盖，再加能够捕获具体回归的用例。
每批交接写明基线、实际改动、测试结果、未验证条件和下一批的起点。
用公开示例或合成资料制作截图和接口样本。新设计细节与原型不同的地方一并记录。

### 5.1 界面和跨功能验收矩阵

| 场景 | 必须看到的结果 |
| --- | --- |
| **最小窗 720 px、约 1280 px 和宽屏** | 分别检查 Windows 100% / 125% / 150%，单栏、两栏、三栏、左导航显隐和单栏放大。第一行齐线，工具和菜单不被裁切，最后一枚标签、加号与窗口按钮可用。 |
| **鼠标、键盘和输入法** | 测 Ctrl+O、Ctrl+S、Ctrl+F、Ctrl+W、Ctrl+Tab、Ctrl+1…9、F6/Shift+F6 和 Ctrl+Shift+Enter。检查菜单方向键、Escape、中文输入法焦点、隐藏项不能误触。跨栏拖放与键盘拖动分隔器后焦点和比例正确。 |
| **主题、字号、密度** | 标准/紧凑、三套浅深色、跟随系统、高对比度及不同字号。宿主与 PDF iframe 一致；Markdown、代码、表格、弹窗、按钮状态可读；重启恢复外观和布局。 |
| **保存、恢复和升级** | 关闭脏 PDF 和文本的保存、放弃、取消都正常。原件和导出副本分开。测试草稿、Markdown 附件、PDF 批注快照、OCR、历史引用与覆盖安装后的本地状态。 |
| **翻译、笔记和问答** | PDF A 请求中切换 B，A 的迟到响应不显示到 B。切服务、暂停、隐藏/打开译文、固定/跟随来源、OCR 校对后发送都保持明确来源。纯文本与 Markdown 分别复制，译文笔记可重开，问答引用能回原位。 |
| **旧配置与凭据** | 2.2.6 旧配置能继续读、改、保存与翻译；同供应商两份配置有正确隔离；修改地址不会把旧密钥发送过去；取消设置或保存失败保留正确版本。 |
| **协议异常与科研正文** | 用相同合成选区验证简繁中文、双栏、引文编号、公式和表格。覆盖401/403、429、服务超时、截断、语言/模型不支持和取消。非流式协议不显示流式选项。输出和元信息来自实际响应。 |

### 5.2 可复用项目检查

先构建再跑依赖 `dist` 的浏览器测试。依赖安装和 Windows 测试环境见 [CONTRIBUTING](../CONTRIBUTING.md)。

```powershell
npm run build
npm run test:workspace
npm run test:workspace-browser
npm run test:text-browser
npm run test:stage02
npm run test:stage03
npm run test:stage04
npm run test:stage05
npm run test:native
npm run test:link-preview
npm run test:annotation-workspace
npm run test:pdfjs-replay
```

- 第一、二批优先复用工作区、文本、链接和批注的浏览器检查。最终重复执行相关回归和真实桌面验收。
- 第三批的协议用固定模拟响应和本机回环验证错误、超时、取消、路由及请求体。仅在明确有测试账号或允许的服务时做真实接入实测。
  未实测如实记录，不把模拟测试写成已与供应商成功连通。
- 真实 WebView2 验证系统 DPI、窗口操作、焦点、分割器和原生对话框。使用隔离 QA 配置与合成资料。
  复用 [综合验收脚本](../scripts/verify-integrated-workspace.mjs) 和
  [覆盖升级脚本](../scripts/verify-windows-upgrade.mjs)，注意它们的隔离参数及当前覆盖范围。
- 保留 [Windows CI](../.github/workflows/windows.yml) 已能复现的测试。记录哪个结果来自 CI、浏览器模拟或真实 Windows。
  托管机的保存窗口、WebView2 和系统语言包差异单独记录。

## 6. 参考依据

- Windows 标题栏与多文档工作区的层次参考 [Windows 标题栏指导](https://learn.microsoft.com/en-us/windows/apps/design/basics/titlebar-design)、
  [Windows Terminal 标签尺寸](https://learn.microsoft.com/en-us/windows/terminal/customize-settings/appearance)、
  [VS Code 自定义布局](https://code.visualstudio.com/docs/configure/custom-layout) 和 [Zotero PDF 阅读器](https://www.zotero.org/support/pdf_reader)。
- 图标与主题参考 [Fluent 图标指南](https://fluent2.microsoft.design/iconography)、
  [Fluent 开源素材](https://github.com/microsoft/fluentui-system-icons)、
  [Fluent 色彩令牌](https://fluent2.microsoft.design/color-tokens/) 和 [Obsidian 主题](https://obsidian.md/help/themes)。
- 键盘和无障碍采用 W3C 的 [标签规范](https://www.w3.org/WAI/ARIA/apg/patterns/tabs/)、
  [分隔器规范](https://www.w3.org/WAI/ARIA/apg/patterns/windowsplitter/)、
  [菜单按钮规范](https://www.w3.org/WAI/ARIA/apg/patterns/menu-button/)、
  [内容展开规范](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/)、
  [文字对比度](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html) 和
  [点击目标大小](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)。
- 服务选择与分层参考 [Linguist](https://linguister.io/en/)、[TWP](https://github.com/FilipePS/Traduzir-paginas-web) 和
  [QTranslate](https://github.com/YoukaiCat/QTranslate)。供应商协议、认证、费用以第 4 节所列官方文档及实施时的复核为准。
