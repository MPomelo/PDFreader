import { QWEN_MT_MODELS, legacyQwenMtModel, isPlaceholderBase, profileBaseUrl, qwenMtLanguages, translationResponseMode,
  type ApiConfig, type Profile, type Protocol, type ResponseMode } from './client';

export const WEB_TRANSLATORS = [
  { id: 'google-web', name: 'Google 翻译', url: 'https://translate.google.com/' },
  { id: 'bing-web', name: '必应翻译', url: 'https://www.bing.com/translator' },
] as const;
export type WebTranslator = (typeof WEB_TRANSLATORS)[number];

type Connection = Pick<Profile, 'baseUrl' | 'auth' | 'provider' | 'specialized'> & { model?: string };
export type TranslationPreset = {
  id: string;
  name: string;
  category: 'web' | 'cloud' | 'local' | 'template';
  details: string;
  docs?: boolean;
  connection?: Connection;
  pending?: boolean;
};

export const PROTOCOL_NAMES: Record<Protocol, string> = {
  'google-cloud': 'Cloud Translation Basic v2', azure: 'Azure Translator 3.0', deepl: 'DeepL API v2',
  libretranslate: 'LibreTranslate', anthropic: 'Anthropic Messages', 'qwen-mt': '百炼 Qwen-MT · 完整响应',
};
function dedicatedConnection(baseUrl: string, auth: Profile['auth'], protocol: Protocol): Connection {
  return { baseUrl, auth, provider: 'custom', specialized: protocol === 'anthropic' ? { protocol } : { protocol, targetLanguage: 'zh-Hans' } };
}

export const TRANSLATION_PRESETS: readonly TranslationPreset[] = [
  ...WEB_TRANSLATORS.map(item => ({ id: item.id, name: item.name, category: 'web' as const,
    details: '公开网页可免费使用文字翻译，使用时无需 API 密钥。粘贴后文字由该网站处理。', docs: true })),
  { id: 'google-cloud', name: 'Google Cloud Translation Basic', category: 'cloud', docs: true,
    details: '使用启用 Cloud Translation 和结算的 Google Cloud 项目密钥。选区发送至 Google Cloud。',
    connection: dedicatedConnection('https://translation.googleapis.com', 'google-key', 'google-cloud') },
  { id: 'azure', name: 'Microsoft Azure Translator', category: 'cloud', docs: true,
    details: '需要 Translator 资源密钥。区域或多服务资源还需填写区域代码，可使用全局或资源专用地址。选区发送至 Azure。',
    connection: dedicatedConnection('https://api.cognitive.microsofttranslator.com', 'azure-key', 'azure') },
  { id: 'deepl', name: 'DeepL API Free', category: 'cloud', docs: true,
    details: '需要 DeepL API Free 账户和密钥。选区发送至 DeepL，额度以账户为准。',
    connection: dedicatedConnection('https://api-free.deepl.com', 'deepl-key', 'deepl') },
  { id: 'deepl-pro', name: 'DeepL API Pro', category: 'cloud', docs: true,
    details: '需要 DeepL API Pro 账户和密钥。选区发送至 DeepL，按账户规则计费。',
    connection: dedicatedConnection('https://api.deepl.com', 'deepl-key', 'deepl') },
  { id: 'libretranslate', name: 'LibreTranslate 自托管', category: 'local', docs: true, pending: true,
    details: '先启动自己的实例并安装语言模型。可填写本机地址或自托管 HTTPS 地址，选区发送至所填实例，密钥由实例配置决定。',
    connection: dedicatedConnection('http://127.0.0.1:5000', 'none', 'libretranslate') },
  { id: 'ollama-local', name: 'Ollama 本地', category: 'local', docs: true,
    details: '启动本机 Ollama 并下载支持对话的模型。无需账户或密钥，模型在本机运行。',
    connection: { baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none', provider: 'custom' } },
  { id: 'deepseek', name: 'DeepSeek', category: 'cloud', docs: true,
    details: '需要平台账户和 API 密钥，模型与计费以平台为准。',
    connection: { baseUrl: 'https://api.deepseek.com', auth: 'bearer', provider: 'deepseek' } },
  { id: 'mimo', name: '小米 MiMo', category: 'cloud', docs: true,
    details: '需要 MiMo 平台账户和 API 密钥，按平台用量或套餐规则计费。',
    connection: { baseUrl: 'https://api.xiaomimimo.com/v1', auth: 'api-key', provider: 'mimo' } },
  { id: 'openai', name: 'OpenAI', category: 'cloud', docs: true,
    details: '需要 OpenAI API 项目密钥及 API 计费账户。使用支持 Chat Completions 的文本模型。',
    connection: { baseUrl: 'https://api.openai.com/v1', auth: 'bearer', provider: 'custom' } },
  { id: 'gemini', name: 'Google Gemini', category: 'cloud', docs: true,
    details: '需要 Google AI Studio API 密钥。指定地区与模型可能提供免费用量，以账户及定价页为准。',
    connection: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', auth: 'bearer', provider: 'custom' } },
  { id: 'openrouter', name: 'OpenRouter', category: 'cloud', docs: true,
    details: '需要 OpenRouter 账户和 API 密钥。免费模型受用量限制，价格与额度以选用模型及账户为准。',
    connection: { baseUrl: 'https://openrouter.ai/api/v1', auth: 'bearer', provider: 'custom' } },
  { id: 'qwen', name: '通义千问（阿里云百炼）', category: 'cloud', docs: true,
    details: '预填北京区域的兼容地址。可粘贴控制台提供的其他区域或工作空间专用地址，使用对应区域与空间的密钥。',
    connection: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', auth: 'bearer', provider: 'custom' } },
  { id: 'qwen-mt', name: '百炼 Qwen-MT', category: 'cloud', docs: true,
    details: '预填北京共享兼容地址。可以选择其他区域或输入工作空间的兼容地址，并使用对应的百炼 API 密钥。',
    connection: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', auth: 'bearer', provider: 'custom',
      model: QWEN_MT_MODELS[0], specialized: { protocol: 'qwen-mt', sourceLanguage: 'auto', targetLanguage: 'zh' } } },
  { id: 'kimi-cn', name: 'Kimi（国内）', category: 'cloud', docs: true,
    details: '国内开放平台账户及 API 密钥，价格与模型以该平台为准。',
    connection: { baseUrl: 'https://api.moonshot.cn/v1', auth: 'bearer', provider: 'custom' } },
  { id: 'kimi-global', name: 'Kimi（国际）', category: 'cloud', docs: true,
    details: '国际开放平台账户及 API 密钥，价格与模型以该平台为准。',
    connection: { baseUrl: 'https://api.moonshot.ai/v1', auth: 'bearer', provider: 'custom' } },
  { id: 'glm', name: '智谱 GLM（国内）', category: 'cloud', docs: true,
    details: '智谱开放平台账户及 API 密钥。具体模型、免费条件和价格以平台为准。',
    connection: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', auth: 'bearer', provider: 'custom' } },
  { id: 'volcengine', name: '火山方舟（北京）', category: 'cloud', docs: true,
    details: '需要开通方舟服务和 API 密钥。按控制台填写模型名称或推理接入点 ID，费用视账户与接入点而定。',
    connection: { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', auth: 'bearer', provider: 'custom' } },
  { id: 'siliconflow', name: '硅基流动（国内）', category: 'cloud', docs: true,
    details: '需要硅基流动国内账户及 API 密钥。部分模型可能免费，按账户与模型定价核对。',
    connection: { baseUrl: 'https://api.siliconflow.cn/v1', auth: 'bearer', provider: 'custom' } },
  { id: 'custom', name: '自定义兼容服务', category: 'template',
    details: '自行填写兼容 Chat Completions 的地址、认证和模型。账户、费用和数据去向由该实例决定。',
    connection: { baseUrl: '', auth: 'bearer', provider: 'custom' } },
  { id: 'anthropic', name: 'Anthropic 原生 Messages', category: 'cloud', docs: true,
    details: '需要 Anthropic API 账户和密钥。使用 Claude 文本模型，选区与翻译提示词发送至 Anthropic。',
    connection: dedicatedConnection('https://api.anthropic.com', 'anthropic', 'anthropic') },
  { id: 'mymemory', name: 'MyMemory', category: 'template', docs: true,
    details: '暂未启用。查询需要把短选区放入请求 URL，待确认接口与隐私条件。' },
];

export function newTranslationProfile(preset: TranslationPreset): Profile | undefined {
  if (preset.connection) return { ...preset.connection, id: crypto.randomUUID(), name: preset.name, model: preset.connection.model ?? '', presetId: preset.id };
}

export function profileRoute(profile: Profile) {
  const specialized = profile.specialized;
  const region = specialized?.region?.trim().toLowerCase();
  const base = (profileBaseUrl(profile)?.href ?? profile.baseUrl.trim()).replace(/\/+$/, '');
  return JSON.stringify([profile.id, base, profile.auth, specialized?.protocol, region === 'global' ? '' : region || '']);
}

export function profileTestIdentity(profile: Profile, config: ApiConfig, mode: ResponseMode = translationResponseMode(config, profile)) {
  return JSON.stringify([profileRoute(profile), profile.provider, profile.presetId, profile.model.trim(),
    profile.specialized?.sourceLanguage?.trim() || '', profile.specialized?.targetLanguage?.trim() || config.targetLanguage.trim(), mode]);
}

export function qwenMtMigration(profile: Profile, desiredLanguage: string): Profile | undefined {
  const model = legacyQwenMtModel(profile);
  const base = profileBaseUrl(profile);
  const connection = TRANSLATION_PRESETS.find(item => item.id === 'qwen-mt')?.connection;
  if (!model || !base || !connection) return;
  const value = desiredLanguage.trim().toLowerCase();
  const aliases: Record<string, string> = { 'zh-cn': 'zh', 'zh-hans': 'zh', '中文': 'zh', 'zh-tw': 'zh_tw',
    'zh-hant': 'zh_tw', '繁體中文': 'zh_tw', '英文': 'en', 'en-us': 'en', 'en-gb': 'en' };
  const targetLanguage = qwenMtLanguages(model).find(language =>
    [language.code, language.label?.toLowerCase(), language.name.toLowerCase(), language.liteName?.toLowerCase()]
      .includes(aliases[value] ?? value))?.code || '';
  return { ...profile, ...connection, presetId: 'qwen-mt', model, baseUrl: isPlaceholderBase(base) ? connection.baseUrl : base.href.replace(/\/+$/, ''),
    specialized: { protocol: 'qwen-mt', sourceLanguage: 'auto', targetLanguage } };
}
