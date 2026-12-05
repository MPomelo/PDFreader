import { invoke } from '@tauri-apps/api/core';
import { APP_EVENTS, emitAppEvent } from '../local/events';
import type {
  AiCredentialInput,
  AiDefaultsPatch,
  AiProvider,
  AiProviderDeleteResult,
  AiProvidersConfig,
  AiProviderSaveResult,
  AiProviderTestResult,
  SecretStatus,
} from './types';

export const aiClient = {
  loadConfig: () => invoke<AiProvidersConfig>('ai_config_load'),

  saveProvider: async (
    provider: AiProvider,
    credential?: AiCredentialInput | null,
  ): Promise<AiProviderSaveResult> => {
    const result = await invoke<AiProviderSaveResult>('ai_provider_save', {
      provider,
      credential: credential ?? null,
    });
    emitAppEvent(APP_EVENTS.aiConfigChanged);
    return result;
  },

  deleteProvider: async (providerId: string): Promise<AiProviderDeleteResult> => {
    const result = await invoke<AiProviderDeleteResult>('ai_provider_delete', { providerId });
    emitAppEvent(APP_EVENTS.aiConfigChanged);
    return result;
  },

  secretStatus: (providerId: string) =>
    invoke<SecretStatus>('ai_provider_secret_status', { providerId }),

  deleteSecret: async (providerId: string): Promise<SecretStatus> => {
    const status = await invoke<SecretStatus>('ai_provider_secret_delete', { providerId });
    emitAppEvent(APP_EVENTS.aiConfigChanged);
    return status;
  },

  fetchModels: (
    providerId: string,
    options?: { draftProvider?: AiProvider; draftKey?: string },
  ) =>
    invoke<string[]>('ai_provider_models', {
      providerId,
      draftProvider: options?.draftProvider ?? null,
      draftKey: options?.draftKey ?? null,
    }),

  testProvider: (
    providerId: string,
    options?: {
      modelId?: string;
      mode?: 'chat' | 'translation';
      draftProvider?: AiProvider;
      draftKey?: string;
    },
  ) =>
    invoke<AiProviderTestResult>('ai_provider_test', {
      providerId,
      modelId: options?.modelId ?? null,
      mode: options?.mode ?? null,
      draftProvider: options?.draftProvider ?? null,
      draftKey: options?.draftKey ?? null,
    }),

  setDefaults: async (patch: AiDefaultsPatch): Promise<AiProvidersConfig> => {
    const config = await invoke<AiProvidersConfig>('ai_set_defaults', { patch });
    emitAppEvent(APP_EVENTS.aiConfigChanged);
    return config;
  },
};
