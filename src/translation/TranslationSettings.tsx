import { useEffect, useRef, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { aiClient } from '../ai/client';
import { isDedicatedTranslationProtocol, type AiProvidersConfig } from '../ai/types';
import { api, type ApiConfig } from './client';
import { APP_EVENTS, emitAppEvent, onAppEvent } from '../local/events';
import { Disclosure } from '../ui/Disclosure';
import './settings.css';

export type TranslationDirtyState = { translation: boolean; api: boolean; saving: boolean };

type Props = {
  section?: 'translation' | 'api';
  automatic: boolean;
  onAutomatic: (enabled: boolean) => void;
  onDirtyChange?: (state: TranslationDirtyState) => void;
  onOpenAiProviders?: (providerId?: string) => void;
  showMetadata?: boolean;
  showOriginal?: boolean;
};

const prompts = {
  general: '准确翻译为目标语言，保持原文语气与段落，只输出译文。',
  academic: '忠实翻译学术文本，保留公式、引用编号、变量及 Markdown 结构；只输出译文，不补写原文缺失内容。',
  ai: '准确翻译计算机与人工智能论文，注意模型、训练流程、数据集和指标术语；保留数学公式、变量、引用编号，只输出译文。',
};

function translationPreferences(config: ApiConfig) {
  const { targetLanguage, prompt, glossary, streaming, answerStyle, timeoutSeconds, maxTokens } = config;
  return {
    targetLanguage,
    prompt,
    glossary,
    streaming: streaming !== false,
    answerStyle: answerStyle || 'concise',
    timeoutSeconds,
    maxTokens,
  };
}

export function TranslationSettings({
  automatic,
  onAutomatic,
  onDirtyChange,
  onOpenAiProviders,
}: Props) {
  const [config, setConfig] = useState<ApiConfig | null>(null);
  const [savedConfig, setSavedConfig] = useState<ApiConfig | null>(null);
  const [aiConfig, setAiConfig] = useState<AiProvidersConfig | null>(null);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const mounted = useRef(false);

  const translationDirty =
    !!config &&
    !!savedConfig &&
    JSON.stringify(translationPreferences(config)) !== JSON.stringify(translationPreferences(savedConfig));

  useEffect(() => {
    onDirtyChange?.({ translation: translationDirty, api: false, saving });
  }, [translationDirty, saving, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.({ translation: false, api: false, saving: false }), [onDirtyChange]);

  async function load() {
    setLoadError('');
    try {
      const [loaded, loadedAi] = await Promise.all([
        api.load(),
        isTauri() ? aiClient.loadConfig().catch(() => null) : Promise.resolve(null),
      ]);
      if (!mounted.current) return;
      setConfig(loaded);
      setSavedConfig(loaded);
      setAiConfig(loadedAi);
    } catch (reason) {
      if (mounted.current) setLoadError(String(reason));
    }
  }

  useEffect(() => {
    mounted.current = true;
    if (api.desktop()) void load();
    const stopAi = onAppEvent(APP_EVENTS.aiConfigChanged, () => {
      if (!isTauri()) return;
      void aiClient
        .loadConfig()
        .then(cfg => {
          if (mounted.current) setAiConfig(cfg);
        })
        .catch(() => {});
    });
    return () => {
      mounted.current = false;
      stopAi();
    };
  }, []);

  function editPreference(patch: Partial<ApiConfig>) {
    setConfig(previous => (previous ? { ...previous, ...patch } : previous));
    setError('');
    setNotice('');
  }

  async function savePreferences() {
    if (!config || !translationDirty || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const warning = await api.save(config);
      if (!mounted.current) return;
      setSavedConfig(config);
      if (warning) setError(warning);
      else setNotice('翻译偏好已保存。');
      emitAppEvent(APP_EVENTS.apiSettingsChanged);
    } catch (reason) {
      if (mounted.current) setError(String(reason));
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  if (!api.desktop()) return <p className="hint">桌面版支持翻译偏好设置。</p>;
  if (loadError) {
    return (
      <div>
        <p role="alert">{loadError}</p>
        <button type="button" className="btn-secondary" onClick={() => void load()}>
          重新读取设置
        </button>
      </div>
    );
  }
  if (!config || !savedConfig) return <p role="status">正在读取设置…</p>;

  const defaultTransProvider = aiConfig?.defaultTranslation
    ? aiConfig.providers.find(p => p.id === aiConfig.defaultTranslation?.providerId)
    : null;
  const defaultTransDedicated = defaultTransProvider
    ? isDedicatedTranslationProtocol(defaultTransProvider.protocol)
    : false;
  const defaultTransSummary = defaultTransProvider
    ? `${defaultTransProvider.name}${
        aiConfig?.defaultTranslation?.modelId ? ` · ${aiConfig.defaultTranslation.modelId}` : ''
      }`
    : '尚未设置默认翻译服务';

  return (
    <section className="translation-settings">
      <h2>翻译偏好</h2>
      {onOpenAiProviders && (
        <div className="ai-route-summary-banner">
          <span>
            当前默认翻译引擎：<strong>{defaultTransSummary}</strong>
          </span>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => onOpenAiProviders(defaultTransProvider?.id)}
          >
            前往「AI 服务与模型」管理
          </button>
        </div>
      )}
      <fieldset className="api-settings" disabled={saving}>
        {defaultTransDedicated ? (
          <p className="muted">
            当前默认引擎为专用翻译协议，源语言与目标语言请在「AI 服务与模型」对应服务卡片中配置。
          </p>
        ) : (
          <>
            <label className="field">
              目标语言
              <input
                value={config.targetLanguage}
                maxLength={50}
                onChange={event => editPreference({ targetLanguage: event.target.value })}
              />
            </label>
            <div className="translation-preferences">
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={config.streaming !== false}
                  onChange={event => editPreference({ streaming: event.target.checked })}
                />
                流式输出
              </label>
              <label>
                回答样式{' '}
                <select
                  aria-label="回答样式"
                  value={config.answerStyle || 'concise'}
                  onChange={event =>
                    editPreference({ answerStyle: event.target.value as 'concise' | 'detailed' })
                  }
                >
                  <option value="concise">普通译文</option>
                  <option value="detailed">长回答与术语说明</option>
                </select>
              </label>
            </div>
          </>
        )}
        <label className="checkbox">
          <input
            type="checkbox"
            checked={automatic}
            onChange={event => onAutomatic(event.target.checked)}
          />
          选中文字后自动翻译（仅本次运行，可能产生费用）
        </label>
        <p className="muted">Ctrl+Shift+Enter 翻译选区。切换当前服务后可重新启用自动翻译。</p>
        {!defaultTransDedicated && (
          <Disclosure label="提示词与术语">
            <div className="prompt-presets">
              {(
                [
                  ['general', '通用'],
                  ['academic', '学术'],
                  ['ai', '计算机 / AI'],
                ] as const
              ).map(([id, label]) => (
                <button
                  type="button"
                  className="btn-secondary"
                  key={id}
                  onClick={() => editPreference({ prompt: prompts[id] })}
                >
                  {label}
                </button>
              ))}
            </div>
            <label className="field">
              翻译要求
              <textarea
                rows={5}
                value={config.prompt}
                maxLength={6000}
                onChange={event => editPreference({ prompt: event.target.value })}
              />
            </label>
            <label className="field">
              术语表（每行 原词=译法）
              <textarea
                rows={4}
                value={config.glossary}
                maxLength={6000}
                placeholder="segmentation=分割"
                onChange={event => editPreference({ glossary: event.target.value })}
              />
            </label>
          </Disclosure>
        )}
        <div className="compact-fields">
          <label className="field">
            超时（秒）
            <input
              type="number"
              min={5}
              max={180}
              value={config.timeoutSeconds}
              onChange={event => editPreference({ timeoutSeconds: Number(event.target.value) })}
            />
          </label>
          {!defaultTransDedicated && (
            <label className="field">
              输出 token 上限
              <input
                type="number"
                min={128}
                max={32768}
                value={config.maxTokens}
                onChange={event => editPreference({ maxTokens: Number(event.target.value) })}
              />
            </label>
          )}
        </div>
      </fieldset>
      <div className="panel-actions settings-save-bar">
        {translationDirty && (
          <span className="settings-dirty">
            <i className="dirty-dot" />有未保存更改
          </span>
        )}
        <button
          type="button"
          className="btn-primary"
          disabled={!translationDirty || saving}
          onClick={() => {
            void savePreferences();
          }}
        >
          保存翻译偏好
        </button>
      </div>
      {error && (
        <p className="panel-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="muted" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
