import { QWEN_MT_MODELS } from '../translation/client';
import type {
  AiModelEntry,
  AiProtocol,
  AiProvider,
  AiProviderCompatibility,
  AiProviderSpecialized,
  AuthMode,
} from './types';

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

export const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    category: 'popular',
    description: 'DeepSeek 官方 API，支持对话、推理与学术翻译。',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com',
    auth: 'bearer',
    streaming: true,
    docsId: 'deepseek',
    defaultModels: [
      { id: 'deepseek-chat', enabled: true, forChat: true, forTranslation: true },
      { id: 'deepseek-reasoner', enabled: false, forChat: true, forTranslation: false, reasoning: true },
    ],
  },
  {
    id: 'mimo',
    name: '小米 MiMo',
    category: 'popular',
    description: '小米 MiMo 平台 API，支持对话与低延迟学术翻译。',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.xiaomimimo.com/v1',
    auth: 'api-key',
    streaming: true,
    docsId: 'mimo',
    defaultModels: [
      {
        id: 'mimo-v2.6-flash',
        enabled: true,
        forChat: true,
        forTranslation: true,
        tokenParam: 'max_completion_tokens',
      },
    ],
    compatibility: { disableThinkingOnTranslate: true },
  },
  {
    id: 'openai',
    name: 'OpenAI',
    category: 'popular',
    description: 'OpenAI 官方 API（Chat Completions 兼容模式，对话与翻译通用）。',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    auth: 'bearer',
    streaming: true,
    docsId: 'openai',
    defaultModels: [
      {
        id: 'gpt-5-mini',
        enabled: true,
        forChat: true,
        forTranslation: true,
        tokenParam: 'max_completion_tokens',
      },
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    category: 'popular',
    description: 'Anthropic 官方 Messages API，支持长文档对话与高质量学术翻译。',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    auth: 'anthropic',
    streaming: true,
    docsId: 'anthropic',
    defaultModels: [
      { id: 'claude-sonnet-4-6', enabled: true, forChat: true, forTranslation: true },
    ],
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    category: 'popular',
    description: 'Google AI Studio OpenAI 兼容接口。',
    protocol: 'openai-compatible',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    auth: 'bearer',
    streaming: true,
    docsId: 'gemini',
  },
  {
    id: 'qwen',
    name: '通义千问（阿里云百炼）',
    category: 'popular',
    description: '阿里云百炼北京区域兼容接口，可改为其他区域或工作空间地址。',
    protocol: 'openai-compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    auth: 'bearer',
    streaming: true,
    docsId: 'qwen',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    category: 'popular',
    description: '聚合多家主流大模型，统一 OpenAI 兼容协议。',
    protocol: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    auth: 'bearer',
    streaming: true,
    docsId: 'openrouter',
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    category: 'popular',
    description: '硅基流动国内开放平台（OpenAI 兼容接口）。',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    auth: 'bearer',
    streaming: true,
    docsId: 'siliconflow',
  },
  {
    id: 'volcengine',
    name: '火山方舟',
    category: 'popular',
    description: '字节火山方舟北京区域，按控制台填写模型名或接入点 ID。',
    protocol: 'openai-compatible',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    auth: 'bearer',
    streaming: true,
    docsId: 'volcengine',
  },
  {
    id: 'kimi-cn',
    name: 'Kimi（国内）',
    category: 'popular',
    description: '月之暗面国内开放平台。',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.moonshot.cn/v1',
    auth: 'bearer',
    streaming: true,
    docsId: 'kimi-cn',
  },
  {
    id: 'kimi-global',
    name: 'Kimi（国际）',
    category: 'popular',
    description: '月之暗面国际开放平台。',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.moonshot.ai/v1',
    auth: 'bearer',
    streaming: true,
    docsId: 'kimi-global',
  },
  {
    id: 'glm',
    name: '智谱 GLM',
    category: 'popular',
    description: '智谱开放平台对话补全接口。',
    protocol: 'openai-compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    auth: 'bearer',
    streaming: true,
    docsId: 'glm',
  },
  {
    id: 'ollama-local',
    name: 'Ollama 本地',
    category: 'local',
    description: '直连本机 Ollama（回环免代理、免密钥），对话与翻译通用。',
    protocol: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    auth: 'none',
    streaming: true,
    docsId: 'ollama-local',
  },
  {
    id: 'custom-openai',
    name: '自定义 OpenAI 兼容',
    category: 'custom',
    description: '接入任意第三方中转站、One-API / New-API、LM Studio 或自托管网关。',
    protocol: 'openai-compatible',
    baseUrl: '',
    auth: 'bearer',
    streaming: true,
  },
  {
    id: 'custom-anthropic',
    name: '自定义 Claude 兼容',
    category: 'custom',
    description: '支持自定义 Base URL 的 Anthropic Messages 协议中转站。',
    protocol: 'anthropic',
    baseUrl: '',
    auth: 'anthropic',
    streaming: true,
  },
  {
    id: 'qwen-mt',
    name: '百炼 Qwen-MT',
    category: 'dedicated-translation',
    description: '阿里云百炼专用机器翻译模型，低延迟输出纯译文。',
    protocol: 'qwen-mt',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    auth: 'bearer',
    streaming: false,
    docsId: 'qwen-mt',
    defaultModels: [
      { id: QWEN_MT_MODELS[0], enabled: true, forChat: false, forTranslation: true },
    ],
    specialized: { sourceLanguage: 'auto', targetLanguage: 'zh' },
  },
  {
    id: 'google-cloud',
    name: 'Google Cloud Translation',
    category: 'dedicated-translation',
    description: 'Google Cloud Translation Basic v2 专用翻译接口。',
    protocol: 'google-cloud',
    baseUrl: 'https://translation.googleapis.com',
    auth: 'google-key',
    streaming: false,
    docsId: 'google-cloud',
    specialized: { targetLanguage: 'zh-Hans' },
  },
  {
    id: 'azure',
    name: 'Microsoft Azure Translator',
    category: 'dedicated-translation',
    description: 'Azure Translator 3.0 文本翻译（区域资源需填写区域代码）。',
    protocol: 'azure',
    baseUrl: 'https://api.cognitive.microsofttranslator.com',
    auth: 'azure-key',
    streaming: false,
    docsId: 'azure',
    specialized: { targetLanguage: 'zh-Hans' },
  },
  {
    id: 'deepl',
    name: 'DeepL API Free',
    category: 'dedicated-translation',
    description: 'DeepL API Free 专用翻译接口。',
    protocol: 'deepl',
    baseUrl: 'https://api-free.deepl.com',
    auth: 'deepl-key',
    streaming: false,
    docsId: 'deepl',
    specialized: { targetLanguage: 'zh-Hans' },
  },
  {
    id: 'deepl-pro',
    name: 'DeepL API Pro',
    category: 'dedicated-translation',
    description: 'DeepL API Pro 付费专用翻译接口。',
    protocol: 'deepl',
    baseUrl: 'https://api.deepl.com',
    auth: 'deepl-key',
    streaming: false,
    docsId: 'deepl-pro',
    specialized: { targetLanguage: 'zh-Hans' },
  },
  {
    id: 'libretranslate',
    name: 'LibreTranslate 自托管',
    category: 'dedicated-translation',
    description: '连接本机或自托管 LibreTranslate 实例。',
    protocol: 'libretranslate',
    baseUrl: 'http://127.0.0.1:5000',
    auth: 'none',
    streaming: false,
    docsId: 'libretranslate',
    specialized: { targetLanguage: 'zh-Hans' },
  },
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

const NO_V1_REQUIRED_HOSTS = new Set([
  'api.deepseek.com',
  'open.bigmodel.cn',
  'ark.cn-beijing.volces.com',
]);

/**
 * 实时检测第三方 OpenAI 兼容服务 Base URL 是否缺少版本路径段（如 `/v1`），
 * 若缺少则返回建议一键补全后的地址。
 */
export function suggestV1BaseUrl(rawUrl: string, protocol: AiProtocol): string | null {
  if (protocol !== 'openai-compatible' && protocol !== 'openai-responses') return null;
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (NO_V1_REQUIRED_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const path = parsed.pathname.toLowerCase();
  if (/\/v\d+(?:beta)?(?:\/|$)/.test(path) || path.endsWith('/openai')) return null;
  if (path.endsWith('/chat/completions') || path.endsWith('/responses') || path.endsWith('/models')) {
    return null;
  }
  return `${trimmed}/v1`;
}
