import type { AiProvider } from '../ai/types';

export type ReasoningEffort = 'low' | 'medium' | 'high';
export type ReasoningEffortSetting = 'default' | ReasoningEffort;

export const ALL_REASONING_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high'];

export const REASONING_EFFORT_LABELS: Record<ReasoningEffortSetting, string> = {
  default: 'Default',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
};

export const REASONING_EFFORT_OPTIONS: readonly {
  value: ReasoningEffortSetting;
  label: string;
  hint: string;
}[] = [
  { value: 'default', label: 'Default', hint: '跟随模型默认' },
  { value: 'low', label: 'Low', hint: '轻量快速思考' },
  { value: 'medium', label: 'Medium', hint: '均衡推理深度' },
  { value: 'high', label: 'High', hint: '深度彻底思考' },
];

const EXCLUDED_TOKENS = new Set([
  'chat',
  'audio',
  'realtime',
  'image',
  'imagen',
  'tts',
  'transcribe',
  'search',
  'embedding',
  'embed',
  'live',
  'robotics',
  'computer',
  'research',
  'veo',
  'whisper',
  'moderation',
]);

function bareModelName(model: string): string {
  const trimmed = model.trim();
  const slash = trimmed.lastIndexOf('/');
  return (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).toLowerCase();
}

function splitModelTokens(bare: string): string[] {
  return bare.split(/[-._:@]+/).filter(Boolean);
}

function hasNonReasoningToken(tokens: readonly string[]): boolean {
  return tokens.some(token => EXCLUDED_TOKENS.has(token));
}

function parseSmallVersion(token: string | undefined): number | null {
  if (!token || token.length > 2 || !/^\d+$/.test(token)) return null;
  return Number(token);
}

function isOfficialHost(rawUrl: string, host: string, allowedPaths: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '') || '/';
  return (
    parsed.protocol === 'https:' &&
    parsed.hostname.toLowerCase() === host &&
    !parsed.port &&
    allowedPaths.includes(normalizedPath)
  );
}

function isOpenAiEffortModel(model: string): boolean {
  const tokens = splitModelTokens(bareModelName(model));
  const first = tokens[0];
  if (!first || hasNonReasoningToken(tokens)) return false;
  if (first === 'o1') {
    if (tokens[1] === 'mini' || tokens[1] === 'preview') return false;
    return true;
  }
  if (first === 'o3' || first === 'o4') return true;
  if (first === 'gpt') {
    const major = parseSmallVersion(tokens[1]);
    return major !== null && major >= 5;
  }
  return false;
}

function isGeminiEffortModel(model: string): boolean {
  const tokens = splitModelTokens(bareModelName(model));
  if (tokens[0] !== 'gemini' || hasNonReasoningToken(tokens)) return false;
  const major = parseSmallVersion(tokens[1]);
  if (major === null) return false;
  if (major >= 3) return true;
  if (major === 2) {
    const minor = parseSmallVersion(tokens[2]) ?? 0;
    return minor >= 5;
  }
  return false;
}

function isAnthropicEffortModel(model: string): boolean {
  const tokens = splitModelTokens(bareModelName(model));
  if (tokens[0] !== 'claude') return false;
  let major: number | null = null;
  let minor = 0;
  for (let i = 1; i < tokens.length; i += 1) {
    const parsed = parseSmallVersion(tokens[i]);
    if (parsed !== null) {
      major = parsed;
      minor = parseSmallVersion(tokens[i + 1]) ?? 0;
      break;
    }
  }
  if (major === null) return false;
  if (major >= 5 || major === 4) return true;
  return major === 3 && minor === 7 && tokens.includes('sonnet');
}

function isOllamaEffortModel(model: string): boolean {
  const bare = bareModelName(model);
  const withoutTag = bare.split(':')[0] ?? '';
  const tokens = splitModelTokens(withoutTag);
  return tokens[0] === 'gpt' && tokens[1] === 'oss';
}

/**
 * 与 Rust 后端 `ai_protocol::reasoning::classify_reasoning_effort` 保持严格一致：
 * 返回当前模型支持的分级档位集合；空数组表示仅支持「默认」（不可手动分级）。
 */
export function availableReasoningEfforts(
  provider: Pick<AiProvider, 'protocol' | 'baseUrl' | 'auth'> | undefined,
  modelId: string,
  chatgptSupportedEfforts?: readonly ReasoningEffort[],
): readonly ReasoningEffort[] {
  if (!provider || !modelId.trim()) return [];
  switch (provider.protocol) {
    case 'chatgpt-oauth':
      if (chatgptSupportedEfforts !== undefined) {
        return ALL_REASONING_EFFORTS.filter(level => chatgptSupportedEfforts.includes(level));
      }
      return isOpenAiEffortModel(modelId) ? ALL_REASONING_EFFORTS : [];
    case 'openai-responses':
      return isOfficialHost(provider.baseUrl, 'api.openai.com', ['/v1']) && isOpenAiEffortModel(modelId)
        ? ALL_REASONING_EFFORTS
        : [];
    case 'openai-compatible':
      if (isOfficialHost(provider.baseUrl, 'api.openai.com', ['/v1']) && isOpenAiEffortModel(modelId)) {
        return ALL_REASONING_EFFORTS;
      }
      if (
        isOfficialHost(provider.baseUrl, 'generativelanguage.googleapis.com', ['/v1beta/openai']) &&
        isGeminiEffortModel(modelId)
      ) {
        return ALL_REASONING_EFFORTS;
      }
      return [];
    case 'anthropic':
      return provider.auth === 'anthropic' &&
        isOfficialHost(provider.baseUrl, 'api.anthropic.com', ['/', '/v1']) &&
        isAnthropicEffortModel(modelId)
        ? ALL_REASONING_EFFORTS
        : [];
    case 'ollama':
      return isOllamaEffortModel(modelId) ? ALL_REASONING_EFFORTS : [];
    default:
      return [];
  }
}

export function supportsReasoningEffort(
  provider: Pick<AiProvider, 'protocol' | 'baseUrl' | 'auth'> | undefined,
  modelId: string,
  chatgptSupportedEfforts?: readonly ReasoningEffort[],
): boolean {
  return availableReasoningEfforts(provider, modelId, chatgptSupportedEfforts).length > 0;
}
