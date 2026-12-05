import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import bailian from './bailian.json' with { type: 'json' };
export type Protocol = 'google-cloud' | 'azure' | 'deepl' | 'libretranslate' | 'anthropic' | 'qwen-mt';
export type ProtocolSettings = { protocol: Protocol; sourceLanguage?: string; targetLanguage?: string; region?: string };
export type Profile = { id: string; name: string; provider: 'deepseek' | 'mimo' | 'custom'; baseUrl: string; model: string;
  auth: 'bearer' | 'api-key' | 'none' | 'google-key' | 'azure-key' | 'deepl-key' | 'libre-key' | 'anthropic'; presetId?: string; specialized?: ProtocolSettings };
export type TranslationLanguage = { code: string; name: string; targets: string[] };
export type ResponseMode = 'stream' | 'full';
export function usesServiceLanguages(profile: Profile | undefined) {
  return !!profile?.specialized && profile.specialized.protocol !== 'anthropic';
}
export function translationResponseMode(config: ApiConfig, profile: Profile): ResponseMode {
  return (config.streaming !== false && (!profile.specialized || profile.specialized.protocol === 'anthropic')) || bailianRequiresStreaming(profile)
    ? 'stream' : 'full';
}
export const QWEN_MT_MODELS = bailian.models;
export function qwenMtLanguages(model: string) {
  return bailian.languages.filter(language => model !== 'qwen-mt-lite' || language.liteName);
}
export function profileBaseUrl(profile: Profile) {
  try {
    const url = new URL(profile.baseUrl.trim());
    if (profile.presetId === 'ollama-local' && url.hostname === 'localhost') url.hostname = '127.0.0.1';
    if (profile.specialized?.protocol === 'azure' && url.hostname.endsWith('.cognitiveservices.azure.com')) url.pathname = '/';
    return url;
  } catch { return null; }
}

export function isPlaceholderBase(url: URL) {
  const host = url.hostname.replace(/\.+$/, '');
  return ['example.com', 'example.net', 'example.org'].some(domain => host === domain || host.endsWith('.' + domain)) ||
    host.endsWith('.example') || host.endsWith('.invalid');
}

function isBailianCompatible(url: URL) {
  const workspace = /^([a-z0-9-]+)\.([a-z0-9-]+)\.maas\.aliyuncs\.com$/.exec(url.hostname);
  const officialHost = bailian.sharedHosts.includes(url.hostname) ||
    !!workspace && workspace[1] !== 'token-plan' && bailian.workspaceRegions.includes(workspace[2]);
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.search && !url.hash &&
    url.pathname.replace(/\/+$/, '') === '/compatible-mode/v1' && officialHost;
}

export function bailianRequiresStreaming(profile: Profile | undefined) {
  if (!profile || profile.specialized || !bailian.streamOnlyChatModels.includes(profile.model.trim())) return false;
  const url = profileBaseUrl(profile);
  return !!url && isBailianCompatible(url);
}

export function legacyQwenMtModel(profile: Profile) {
  if (profile.specialized) return undefined;
  const model = profile.model.trim().toLowerCase();
  if (model !== 'qwen-mt' && !QWEN_MT_MODELS.includes(model)) return undefined;
  const url = profileBaseUrl(profile);
  if (!url) return undefined;
  if (isPlaceholderBase(url) || isBailianCompatible(url)) {
    return model === 'qwen-mt' ? QWEN_MT_MODELS[0] : model;
  }
}

export function connectionBlock(profile: Profile) {
  const url = profileBaseUrl(profile);
  if (!url || isPlaceholderBase(url)) return '待填写服务地址';
  return legacyQwenMtModel(profile) ? '待切换到 Qwen-MT 专用协议' : '';
}

export function profileIsReady(profile: Profile | undefined) {
  if (!profile || connectionBlock(profile)) return false;
  if (profile?.specialized?.protocol === 'qwen-mt') {
    const model = profile.model.trim();
    const { sourceLanguage, targetLanguage } = profile.specialized;
    const languages = qwenMtLanguages(model);
    return QWEN_MT_MODELS.includes(model) && sourceLanguage !== targetLanguage &&
      languages.some(language => language.code === targetLanguage) &&
      (!sourceLanguage || sourceLanguage === 'auto' || languages.some(language => language.code === sourceLanguage));
  }
  return !!(profile && (usesServiceLanguages(profile) ? profile.specialized?.targetLanguage?.trim() : profile.model.trim()));
}
export function translationTarget(config: ApiConfig, profile: Profile) {
  const target = profile.specialized?.targetLanguage || '';
  if (profile.specialized?.protocol === 'qwen-mt') {
    const language = bailian.languages.find(item => item.code === target);
    return language?.label || language?.name || target;
  }
  return usesServiceLanguages(profile) ? target : config.targetLanguage;
}
export type ProfileCredential = { profileId: string; key: string; sessionOnly: boolean };
export type ApiConfig = { version: number; activeId: string; profiles: Profile[]; targetLanguage: string; prompt: string; glossary: string; timeoutSeconds: number; maxTokens: number; streaming?: boolean; answerStyle?: 'concise' | 'detailed' };
export type SecretStatus = { available: boolean; mode: 'missing' | 'credential' | 'session' | 'unavailable' };
export type ApiKind = 'translate' | 'test' | 'math-test' | 'models' | 'languages';
export const TRANSLATION_CAPABILITIES = Object.freeze({ selection: true, fullDocument: false, ocr: true });
export const MATH_TEST_TEXT = String.raw`The loss is $L=\frac{1}{N}\sum_{i=1}^{N}(y_i-\hat{y}_i)^2$, where $N$ is the sample count.`;
export function fixedTestText(profile: Profile, kind: 'test' | 'math-test') {
  if (kind === 'math-test') return MATH_TEST_TEXT;
  return profile.specialized?.protocol === 'qwen-mt' && profile.specialized.targetLanguage === 'en'
    ? bailian.englishTargetSample : 'The sky is blue.';
}
export type ApiRequest = {
  requestId: string;
  documentId: string;
  profileId: string;
  aiProviderId?: string;
  aiModelId?: string;
  kind: ApiKind;
  text: string;
};
export type ApiResult = { requestId: string; documentId: string; text: string; model: string; elapsedMs: number; usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null; models: string[]; reasoning?: string;
  outputFormat?: 'plain'; detectedLanguage?: string; billedCharacters?: number; languages?: TranslationLanguage[]; responseMode?: ResponseMode };
export type DisplayResult = { response: ApiResult; original: string; originalRaw: string; page: number; test: boolean; domain?: string; language?: string; cached?: boolean; testKind?: 'test' | 'math-test'; service: string; outcome: 'complete' | 'streaming' | 'cancelled' | 'error' };
export type StreamUpdate = { requestId: string; documentId: string; seq: number; content: string; reasoning: string };
export const api = {
  desktop: isTauri,
  load: () => invoke<ApiConfig>('api_load'),
  save: (config: ApiConfig, credential?: ProfileCredential) => invoke<string | null>('api_save', { config, credential }),
  status: (profileId: string) => invoke<SecretStatus>('api_secret_status', { profileId }),
  saveKey: (profileId: string, key: string, sessionOnly: boolean) => invoke<SecretStatus>('api_secret_save', { profileId, key, sessionOnly }),
  deleteKey: (profileId: string, expectedProfile?: Profile) => invoke<SecretStatus>('api_secret_delete', { profileId, expectedProfile }),
  request: (request: ApiRequest, expectedProfile?: Profile) => invoke<ApiResult>('api_request', { request, expectedProfile }),
  stream: async (request: ApiRequest, onChunk: (update: StreamUpdate) => void, expectedProfile?: Profile) => {
    const onChunkChannel = new Channel<StreamUpdate>(onChunk);
    try { return await invoke<ApiResult>('api_stream_request', { request, onChunk: onChunkChannel, expectedProfile }); }
    finally { onChunkChannel.onmessage = () => {}; }
  },
  cancel: (requestId: string) => invoke<void>('api_cancel', { requestId }),
  testProfile: (profile: Profile, kind: Exclude<ApiKind, 'translate'>, requestId: string, key?: string) =>
    invoke<ApiResult>('api_test_profile', { profile, kind, requestId, key }),
  openLink: (id: string) => invoke<void>('open_translation_link', { id }),
};
export class StreamAccumulator {
  text = ''; reasoning = ''; private seq = 0;
  push(update: StreamUpdate) {
    if (!Number.isSafeInteger(update.seq) || update.seq < 1 || typeof update.content !== 'string' || typeof update.reasoning !== 'string') throw Error('流式事件格式无效，当前内容未完成。');
    if (update.seq <= this.seq) return false;
    if (update.seq !== this.seq + 1) throw Error('流式事件顺序缺失，当前内容未完成，请重试。');
    this.seq = update.seq; this.text += update.content; this.reasoning += update.reasoning;
    return true;
  }
}
export function selectionIdentity(text: string, rectangles: readonly unknown[], anchor?: string) {
  return text ? JSON.stringify([text, anchor || rectangles]) : '';
}
// Invalidation also rejects already-completed replies that race with cancel.
// Used for selection, settings, new documents, repeated requests and unmounts.
export class RequestGate {
  private generation = 0;
  private current = '';
  private cancelRequest: (id: string) => Promise<void>;
  constructor(cancelRequest: (id: string) => Promise<void>) { this.cancelRequest = cancelRequest; }
  invalidate() {
    ++this.generation;
    if (this.current) void this.cancelRequest(this.current).catch(() => {});
    this.current = '';
  }
  begin(id: string) { this.invalidate(); this.current = id; return this.generation; }
  accepts(generation: number, id: string) { return this.generation === generation && this.current === id; }
  finish(generation: number, id: string) { if (this.accepts(generation, id)) this.current = ''; }
}
