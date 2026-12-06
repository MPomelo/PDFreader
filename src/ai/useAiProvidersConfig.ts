import { useEffect, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { APP_EVENTS, onAppEvent } from '../local/events';
import { aiClient } from './client';
import type { ModelOption, ModelSelectorGroup } from './ModelSelector';
import {
  CHATGPT_OAUTH_PROVIDER_ID, isDedicatedTranslationProtocol, protocolRequiresModel,
  type AiProvider, type AiProvidersConfig, type AiSelection,
} from './types';

export function useAiProvidersConfig() {
  const [aiConfig, setAiConfig] = useState<AiProvidersConfig | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    const load = () => { void aiClient.loadConfig().then(cfg => { if (active) setAiConfig(cfg); }).catch(() => {}); };
    load();
    const stop = onAppEvent(APP_EVENTS.aiConfigChanged, load);
    return () => { active = false; stop(); };
  }, []);
  return [aiConfig, setAiConfig] as const;
}

const makeOption = (
  p: AiProvider, modelId: string, displayLabel: string, defaultSel: AiSelection | null | undefined, reasoning?: boolean, isDefaultOverride?: boolean,
): ModelOption => ({
  providerId: p.id, providerName: p.name, protocol: p.protocol, modelId, displayLabel, reasoning,
  isDefault: isDefaultOverride ?? (defaultSel?.providerId === p.id && defaultSel.modelId === modelId),
});

export function buildChatModelGroups(
  aiConfig: AiProvidersConfig | null,
  options: {
    chatgptModels: readonly { slug: string; name: string }[];
    chatgptError?: string;
    ollamaLiveModels: Record<string, string[]>;
    onOpenSettings: (providerId: string) => void;
  },
): ModelSelectorGroup[] {
  if (!aiConfig) return [];
  const def = aiConfig.defaultChat;
  return aiConfig.providers
    .filter(p => p.enabled && !isDedicatedTranslationProtocol(p.protocol))
    .map(p => {
      const base = { providerId: p.id, providerName: p.name, protocol: p.protocol };
      if (p.protocol === 'chatgpt-oauth') {
        return {
          ...base,
          options: options.chatgptModels.map(item => makeOption(
            p, item.slug, item.name, def, undefined,
            def?.providerId === p.id && (def.modelId === item.slug || (!def.modelId && item.slug === options.chatgptModels[0]?.slug)),
          )),
          emptyHint: options.chatgptError || '未登录 ChatGPT 订阅',
          emptyActionLabel: '去登录',
          onEmptyAction: () => options.onOpenSettings(CHATGPT_OAUTH_PROVIDER_ID),
        };
      }
      const items = p.models.filter(m => m.enabled && m.forChat).map(m => makeOption(p, m.id, m.label || m.id, def, m.reasoning));
      if (p.protocol === 'ollama') {
        const seen = new Set(items.map(i => i.modelId));
        for (const liveId of options.ollamaLiveModels[p.id] ?? []) {
          if (!seen.has(liveId)) items.push(makeOption(p, liveId, liveId, def));
        }
        return { ...base, options: items, emptyHint: '未检测到本地 Ollama 模型' };
      }
      return {
        ...base, options: items, emptyHint: '尚未勾选启用的对话模型',
        emptyActionLabel: '去勾选', onEmptyAction: () => options.onOpenSettings(p.id),
      };
    });
}

export function buildTranslationModelGroups(aiConfig: AiProvidersConfig | null): ModelSelectorGroup[] {
  if (!aiConfig) return [];
  const def = aiConfig.defaultTranslation;
  const groups: ModelSelectorGroup[] = [];
  for (const p of aiConfig.providers) {
    if (!p.enabled || p.protocol === 'chatgpt-oauth') continue;
    const base = { providerId: p.id, providerName: p.name, protocol: p.protocol };
    if (!protocolRequiresModel(p.protocol)) {
      groups.push({ ...base, options: [makeOption(p, '', p.name, def, undefined, def?.providerId === p.id)] });
      continue;
    }
    const items = p.models.filter(m => m.enabled && m.forTranslation).map(m => makeOption(p, m.id, m.label || m.id, def, m.reasoning));
    if (items.length) groups.push({ ...base, options: items });
  }
  return groups;
}
