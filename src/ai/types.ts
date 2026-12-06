import type { SecretStatus } from '../translation/client';

export type { SecretStatus };

export const SAVED_SECRET_MASK = '••••••••••••••••';

export type AiProtocol =
  | 'openai-compatible'
  | 'openai-responses'
  | 'anthropic'
  | 'ollama'
  | 'chatgpt-oauth'
  | 'qwen-mt'
  | 'google-cloud'
  | 'azure'
  | 'deepl'
  | 'libretranslate';

export type AuthMode =
  | 'bearer'
  | 'api-key'
  | 'anthropic'
  | 'google-key'
  | 'azure-key'
  | 'deepl-key'
  | 'libre-key'
  | 'none';

export type TokenParam = 'auto' | 'max_tokens' | 'max_completion_tokens';

export type SystemRoleMode = 'system' | 'developer' | 'merge-into-user';

export interface AiModelEntry {
  id: string;
  label?: string;
  enabled: boolean;
  forChat: boolean;
  forTranslation: boolean;
  reasoning?: boolean;
  tokenParam?: TokenParam;
}

export interface AiProviderCompatibility {
  systemRoleMode?: SystemRoleMode;
  disableThinkingOnTranslate?: boolean;
  forceNonStreaming?: boolean;
}

export interface AiProviderSpecialized {
  sourceLanguage?: string;
  targetLanguage?: string;
  region?: string;
}

export interface AiProvider {
  id: string;
  name: string;
  presetId?: string;
  protocol: AiProtocol;
  baseUrl: string;
  auth: AuthMode;
  enabled: boolean;
  streaming: boolean;
  models: AiModelEntry[];
  compatibility?: AiProviderCompatibility;
  specialized?: AiProviderSpecialized;
}

export interface AiSelection {
  providerId: string;
  modelId: string;
}

export interface AiProvidersConfig {
  version: 1;
  providers: AiProvider[];
  defaultChat: AiSelection | null;
  defaultTranslation: AiSelection | null;
}

export interface AiCredentialInput {
  key: string;
  sessionOnly: boolean;
}

export interface AiProviderSaveResult {
  config: AiProvidersConfig;
  secretStatus: SecretStatus;
  warning: string | null;
}

export interface AiProviderDeleteResult {
  config: AiProvidersConfig;
  warning: string | null;
}

export interface AiProviderTestResult {
  model: string;
  elapsedMs: number;
  streaming: boolean;
  mode: 'chat' | 'translation';
}

export interface AiDefaultsPatch {
  defaultChat?: AiSelection | null;
  defaultTranslation?: AiSelection | null;
}

export const CHATGPT_OAUTH_PROVIDER_ID = 'chatgpt-oauth';

export const DEDICATED_TRANSLATION_PROTOCOLS: ReadonlySet<AiProtocol> = new Set<AiProtocol>([
  'qwen-mt',
  'google-cloud',
  'azure',
  'deepl',
  'libretranslate',
]);

export function isDedicatedTranslationProtocol(protocol: AiProtocol): boolean {
  return DEDICATED_TRANSLATION_PROTOCOLS.has(protocol);
}

export function protocolRequiresModel(protocol: AiProtocol): boolean {
  return !['google-cloud', 'azure', 'deepl', 'libretranslate'].includes(protocol);
}
