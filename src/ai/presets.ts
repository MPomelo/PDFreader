import { QWEN_MT_MODELS } from '../translation/client';
import type { AiModelEntry, AiProtocol, AiProvider, AiProviderCompatibility, AiProviderSpecialized, AuthMode } from './types';

export type AiPresetCategory = 'popular' | 'local' | 'custom' | 'dedicated-translation';

export interface AiProviderPreset {
  id: string;
  name: string;
  category: AiPresetCategory;
  description: string;
  protocol: AiProtocol;
  baseUrl: string;
  auth: AuthMode;
  streaming: boolean;
  defaultModels?: AiModelEntry[];
  compatibility?: AiProviderCompatibility;
  specialized?: AiProviderSpecialized;
  docsId?: string;
}

export const AI_PROTOCOL_LABELS: Record<AiProtocol, string> = {
  'openai-compatible': 'OpenAI 兼容（Chat Completions）',
  'openai-responses': 'OpenAI Responses API',
  anthropic: 'Anthropic Messages',
  ollama: 'Ollama 本地模型',
  'chatgpt-oauth': 'ChatGPT 订阅（OAuth）',
  'qwen-mt': '百炼 Qwen-MT 专用翻译',
  'google-cloud': 'Google Cloud Translation v2',
  azure: 'Microsoft Azure Translator 3.0',
  deepl: 'DeepL API v2',
  libretranslate: 'LibreTranslate 自托管',
};

export const AUTH_MODE_LABELS: Record<AuthMode, string> = {
  bearer: 'Authorization: Bearer',
  'api-key': 'api-key 请求头',
  anthropic: 'Anthropic x-api-key',
  'google-key': 'x-goog-api-key',
  'azure-key': 'Ocp-Apim-Subscription-Key',
  'deepl-key': 'DeepL-Auth-Key',
  'libre-key': 'LibreTranslate api_key',
  none: '无鉴权（免密钥）',
};

const p = (
  id: string, name: string, category: AiPresetCategory, description: string, baseUrl: string,
  extra: Partial<Omit<AiProviderPreset, 'id' | 'name' | 'category' | 'description' | 'baseUrl'>> = {},
): AiProviderPreset => ({
  id, name, category, description, baseUrl,
  protocol: 'openai-compatible', auth: 'bearer', streaming: true,
  docsId: category === 'custom' ? undefined : id,
  ...extra,
});

const mt = (id: string, name: string, description: string, protocol: AiProtocol, baseUrl: string, auth: AuthMode, extra: Partial<AiProviderPreset> = {}) =>
  p(id, name, 'dedicated-translation', description, baseUrl, {
    protocol, auth, streaming: false, specialized: { targetLanguage: 'zh-Hans' }, ...extra,
  });

export const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = [
  p('deepseek', 'DeepSeek', 'popular', 'DeepSeek 官方 API，支持对话、推理与学术翻译。', 'https://api.deepseek.com', {
    defaultModels: [
      { id: 'deepseek-chat', enabled: true, forChat: true, forTranslation: true },
      { id: 'deepseek-reasoner', enabled: false, forChat: true, forTranslation: false, reasoning: true },
    ],
  }),
  p('mimo', '小米 MiMo', 'popular', '小米 MiMo 平台 API，支持对话与低延迟学术翻译。', 'https://api.xiaomimimo.com/v1', {
    auth: 'api-key',
    defaultModels: [{ id: 'mimo-v2.6-flash', enabled: true, forChat: true, forTranslation: true, tokenParam: 'max_completion_tokens' }],
    compatibility: { disableThinkingOnTranslate: true },
  }),
  p('openai', 'OpenAI', 'popular', 'OpenAI 官方 API（Chat Completions 兼容模式，对话与翻译通用）。', 'https://api.openai.com/v1', {
    defaultModels: [{ id: 'gpt-5-mini', enabled: true, forChat: true, forTranslation: true, tokenParam: 'max_completion_tokens' }],
  }),
  p('anthropic', 'Anthropic Claude', 'popular', 'Anthropic 官方 Messages API，支持长文档对话与高质量学术翻译。', 'https://api.anthropic.com', {
    protocol: 'anthropic', auth: 'anthropic',
    defaultModels: [{ id: 'claude-sonnet-4-6', enabled: true, forChat: true, forTranslation: true }],
  }),
  p('gemini', 'Google Gemini', 'popular', 'Google AI Studio OpenAI 兼容接口。', 'https://generativelanguage.googleapis.com/v1beta/openai'),
  p('qwen', '通义千问（阿里云百炼）', 'popular', '阿里云百炼北京区域兼容接口，可改为其他区域或工作空间地址。', 'https://dashscope.aliyuncs.com/compatible-mode/v1'),
  p('openrouter', 'OpenRouter', 'popular', '聚合多家主流大模型，统一 OpenAI 兼容协议。', 'https://openrouter.ai/api/v1'),
  p('siliconflow', '硅基流动', 'popular', '硅基流动国内开放平台（OpenAI 兼容接口）。', 'https://api.siliconflow.cn/v1'),
  p('volcengine', '火山方舟', 'popular', '字节火山方舟北京区域，按控制台填写模型名或接入点 ID。', 'https://ark.cn-beijing.volces.com/api/v3'),
  p('kimi-cn', 'Kimi（国内）', 'popular', '月之暗面国内开放平台。', 'https://api.moonshot.cn/v1'),
  p('kimi-global', 'Kimi（国际）', 'popular', '月之暗面国际开放平台。', 'https://api.moonshot.ai/v1'),
  p('glm', '智谱 GLM', 'popular', '智谱开放平台对话补全接口。', 'https://open.bigmodel.cn/api/paas/v4'),
  p('ollama-local', 'Ollama 本地', 'local', '直连本机 Ollama（回环免代理、免密钥），对话与翻译通用。', 'http://127.0.0.1:11434', { protocol: 'ollama', auth: 'none' }),
  p('custom-openai', '自定义 OpenAI 兼容', 'custom', '接入任意第三方中转站、One-API / New-API、LM Studio 或自托管网关。', ''),
  p('custom-anthropic', '自定义 Claude 兼容', 'custom', '支持自定义 Base URL 的 Anthropic Messages 协议中转站。', '', { protocol: 'anthropic', auth: 'anthropic' }),
  mt('qwen-mt', '百炼 Qwen-MT', '阿里云百炼专用机器翻译模型，低延迟输出纯译文。', 'qwen-mt', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'bearer', {
    defaultModels: [{ id: QWEN_MT_MODELS[0], enabled: true, forChat: false, forTranslation: true }],
    specialized: { sourceLanguage: 'auto', targetLanguage: 'zh' },
  }),
  mt('google-cloud', 'Google Cloud Translation', 'Google Cloud Translation Basic v2 专用翻译接口。', 'google-cloud', 'https://translation.googleapis.com', 'google-key'),
  mt('azure', 'Microsoft Azure Translator', 'Azure Translator 3.0 文本翻译（区域资源需填写区域代码）。', 'azure', 'https://api.cognitive.microsofttranslator.com', 'azure-key'),
  mt('deepl', 'DeepL API Free', 'DeepL API Free 专用翻译接口。', 'deepl', 'https://api-free.deepl.com', 'deepl-key'),
  mt('deepl-pro', 'DeepL API Pro', 'DeepL API Pro 付费专用翻译接口。', 'deepl', 'https://api.deepl.com', 'deepl-key'),
  mt('libretranslate', 'LibreTranslate 自托管', '连接本机或自托管 LibreTranslate 实例。', 'libretranslate', 'http://127.0.0.1:5000', 'none'),
];

export function createProviderFromPreset(preset: AiProviderPreset): AiProvider {
  return {
    id: crypto.randomUUID(),
    name: preset.name,
    presetId: preset.id,
    protocol: preset.protocol,
    baseUrl: preset.baseUrl,
    auth: preset.auth,
    enabled: true,
    streaming: preset.streaming,
    models: preset.defaultModels ? preset.defaultModels.map(m => ({ ...m })) : [],
    compatibility: preset.compatibility ? { ...preset.compatibility } : undefined,
    specialized: preset.specialized ? { ...preset.specialized } : undefined,
  };
}

const NO_V1_REQUIRED_HOSTS = new Set(['api.deepseek.com', 'open.bigmodel.cn', 'ark.cn-beijing.volces.com']);

export function suggestV1BaseUrl(rawUrl: string, protocol: AiProtocol): string | null {
  if (protocol !== 'openai-compatible' && protocol !== 'openai-responses') return null;
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { return null; }
  if (NO_V1_REQUIRED_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const path = parsed.pathname.toLowerCase();
  if (/\/v\d+(?:beta)?(?:\/|$)/.test(path) || /(?:\/openai|\/chat\/completions|\/responses|\/models)$/.test(path)) return null;
  return `${trimmed}/v1`;
}
