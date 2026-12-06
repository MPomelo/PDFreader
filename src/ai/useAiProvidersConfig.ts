import { useEffect, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { APP_EVENTS, onAppEvent } from '../local/events';
import { aiClient } from './client';
import type { ModelOption, ModelSelectorGroup } from './ModelSelector';
import {
  CHATGPT_OAUTH_PROVIDER_ID,
  isDedicatedTranslationProtocol,
  protocolRequiresModel,
  type AiProvidersConfig,
} from './types';

export function useAiProvidersConfig() {
  const [aiConfig, setAiConfig] = useState<AiProvidersConfig | null>(null);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    const load = () => {
      void aiClient
        .loadConfig()
        .then(cfg => {
          if (active) setAiConfig(cfg);
        })
        .catch(() => {});
    };
    load();
    const stop = onAppEvent(APP_EVENTS.aiConfigChanged, load);
    return () => {
      active = false;
      stop();
    };
  }, []);

  return [aiConfig, setAiConfig] as const;
}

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
  const groups: ModelSelectorGroup[] = [];
  for (const p of aiConfig.providers) {
    if (!p.enabled || isDedicatedTranslationProtocol(p.protocol)) continue;
    if (p.protocol === 'chatgpt-oauth') {
      const items: ModelOption[] = options.chatgptModels.map(item => ({
        providerId: p.id,
        providerName: p.name,
        protocol: p.protocol,
        modelId: item.slug,
        displayLabel: item.name,
        isDefault:
          aiConfig.defaultChat?.providerId === p.id &&
          (aiConfig.defaultChat.modelId === item.slug ||
            (!aiConfig.defaultChat.modelId && item.slug === options.chatgptModels[0]?.slug)),
      }));
      groups.push({
        providerId: p.id,
        providerName: p.name,
        protocol: p.protocol,
        options: items,
        emptyHint: options.chatgptError || '未登录 ChatGPT 订阅',
        emptyActionLabel: '去登录',
        onEmptyAction: () => options.onOpenSettings(CHATGPT_OAUTH_PROVIDER_ID),
      });
      continue;
    }
    if (p.protocol === 'ollama') {
      const mergedIds = new Set<string>();
      const items: ModelOption[] = [];
      for (const m of p.models) {
        if (!m.enabled || !m.forChat) continue;
        mergedIds.add(m.id);
        items.push({
          providerId: p.id,
          providerName: p.name,
          protocol: p.protocol,
          modelId: m.id,
          displayLabel: m.label || m.id,
          reasoning: m.reasoning,
          isDefault:
            aiConfig.defaultChat?.providerId === p.id && aiConfig.defaultChat.modelId === m.id,
        });
      }
      for (const liveId of options.ollamaLiveModels[p.id] ?? []) {
        if (mergedIds.has(liveId)) continue;
        items.push({
          providerId: p.id,
          providerName: p.name,
          protocol: p.protocol,
          modelId: liveId,
          displayLabel: liveId,
          isDefault:
            aiConfig.defaultChat?.providerId === p.id && aiConfig.defaultChat.modelId === liveId,
        });
      }
      groups.push({
        providerId: p.id,
        providerName: p.name,
        protocol: p.protocol,
        options: items,
        emptyHint: '未检测到本地 Ollama 模型',
      });
      continue;
    }

    const items: ModelOption[] = p.models
      .filter(m => m.enabled && m.forChat)
      .map(m => ({
        providerId: p.id,
        providerName: p.name,
        protocol: p.protocol,
        modelId: m.id,
        displayLabel: m.label || m.id,
        reasoning: m.reasoning,
        isDefault:
          aiConfig.defaultChat?.providerId === p.id && aiConfig.defaultChat.modelId === m.id,
      }));
    groups.push({
      providerId: p.id,
      providerName: p.name,
      protocol: p.protocol,
      options: items,
      emptyHint: '尚未勾选启用的对话模型',
      emptyActionLabel: '去勾选',
      onEmptyAction: () => options.onOpenSettings(p.id),
    });
  }
  return groups;
}

export function buildTranslationModelGroups(
  aiConfig: AiProvidersConfig | null,
): ModelSelectorGroup[] {
  if (!aiConfig) return [];
  const groups: ModelSelectorGroup[] = [];
  for (const p of aiConfig.providers) {
    if (!p.enabled || p.protocol === 'chatgpt-oauth') continue;
    if (!protocolRequiresModel(p.protocol)) {
      groups.push({
        providerId: p.id,
        providerName: p.name,
        protocol: p.protocol,
        options: [
          {
            providerId: p.id,
            providerName: p.name,
            protocol: p.protocol,
            modelId: '',
            displayLabel: p.name,
            isDefault: aiConfig.defaultTranslation?.providerId === p.id,
          },
        ],
      });
      continue;
    }
    const items: ModelOption[] = p.models
      .filter(m => m.enabled && m.forTranslation)
      .map(m => ({
        providerId: p.id,
        providerName: p.name,
        protocol: p.protocol,
        modelId: m.id,
        displayLabel: m.label || m.id,
        reasoning: m.reasoning,
        isDefault:
          aiConfig.defaultTranslation?.providerId === p.id &&
          aiConfig.defaultTranslation.modelId === m.id,
      }));
    if (items.length > 0) {
      groups.push({
        providerId: p.id,
        providerName: p.name,
        protocol: p.protocol,
        options: items,
      });
    }
  }
  return groups;
}
