import { useEffect, useId, useRef, useState } from 'react';
import { Add16Regular, Delete16Regular } from '@fluentui/react-icons';
import { isDedicatedTranslationProtocol } from '../ai/types';
import { useAiProvidersConfig } from '../ai/useAiProvidersConfig';
import { api, type ApiConfig, type PromptPreset } from './client';
import { APP_EVENTS, emitAppEvent } from '../local/events';
import { Disclosure } from '../ui/Disclosure';

export type TranslationDirtyState = { translation: boolean; saving: boolean };

type Props = {
  automatic: boolean;
  onAutomatic: (enabled: boolean) => void;
  onDirtyChange?: (state: TranslationDirtyState) => void;
  onOpenAiProviders?: (providerId?: string) => void;
};

const MAX_PROMPT_PRESETS = 20;

const BUILTIN_PROMPT_PRESETS: readonly PromptPreset[] = [
  {
    id: 'general',
    name: '通用',
    prompt: '准确翻译为目标语言，保持原文语气与段落，只输出译文。',
    builtin: true,
  },
  {
    id: 'literary',
    name: '文学',
    prompt: '准确传达原文意境、文风与修辞细节，译文自然流畅并保留段落与叙事节奏，只输出译文。',
    builtin: true,
  },
  {
    id: 'academic',
    name: '学术',
    prompt: '忠实翻译学术文本，保留公式、引用编号、变量及 Markdown 结构；只输出译文，不补写原文缺失内容。',
    builtin: true,
  },
];

const BUILTIN_DEFAULT_MAP = new Map(BUILTIN_PROMPT_PRESETS.map(preset => [preset.id, preset]));

function normalizePromptConfig(loaded: ApiConfig): ApiConfig {
  const savedPresets = Array.isArray(loaded.promptPresets) ? loaded.promptPresets : [];
  const savedById = new Map(savedPresets.map(preset => [preset.id, preset]));

  // 确保三个内置偏好始终位于前排，若用户保存过自定义提示词则保留其内容
  const builtins: PromptPreset[] = BUILTIN_PROMPT_PRESETS.map(def => {
    const existing = savedById.get(def.id);
    return {
      id: def.id,
      name: def.name,
      prompt: existing ? existing.prompt : def.prompt,
      builtin: true,
    };
  });

  const customs: PromptPreset[] = savedPresets
    .filter(preset => !BUILTIN_DEFAULT_MAP.has(preset.id))
    .map(preset => ({
      id: preset.id,
      name: preset.name,
      prompt: preset.prompt,
      builtin: false,
    }));

  const presets = [...builtins, ...customs];

  let activeId =
    loaded.activePromptPresetId && presets.some(preset => preset.id === loaded.activePromptPresetId)
      ? loaded.activePromptPresetId
      : presets.find(preset => preset.prompt === loaded.prompt)?.id;

  // 若旧版配置中已有用户手写的非预设提示词，则保留为一个「自定义」条目，不丢失原内容
  if (!activeId) {
    if (loaded.prompt.trim() && presets.length < MAX_PROMPT_PRESETS) {
      const legacyId = 'custom-imported';
      presets.push({
        id: legacyId,
        name: '自定义',
        prompt: loaded.prompt,
        builtin: false,
      });
      activeId = legacyId;
    } else {
      activeId = 'academic';
    }
  }

  return {
    ...loaded,
    activePromptPresetId: activeId,
    promptPresets: presets,
  };
}

function nextCustomPresetName(presets: PromptPreset[]): string {
  const names = new Set(presets.map(preset => preset.name.trim()));
  if (!names.has('自定义')) return '自定义';
  for (let i = 2; i <= MAX_PROMPT_PRESETS + 2; i += 1) {
    const candidate = `自定义 ${i}`;
    if (!names.has(candidate)) return candidate;
  }
  return '自定义偏好';
}

function createCustomPresetId(presets: PromptPreset[]): string {
  const existing = new Set(presets.map(preset => preset.id));
  const raw = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  if (!existing.has(raw)) return raw;
  for (let i = 1; ; i += 1) {
    const candidate = `${raw}-${i}`;
    if (!existing.has(candidate)) return candidate;
  }
}

function translationPreferences(config: ApiConfig) {
  const {
    targetLanguage,
    prompt,
    glossary,
    streaming,
    answerStyle,
    timeoutSeconds,
    maxTokens,
    activePromptPresetId,
    promptPresets,
  } = config;
  return {
    targetLanguage,
    prompt,
    glossary,
    streaming: streaming !== false,
    answerStyle: answerStyle || 'concise',
    timeoutSeconds,
    maxTokens,
    activePromptPresetId: activePromptPresetId ?? '',
    promptPresets: (promptPresets ?? []).map(({ id, name, prompt: text, builtin }) => ({
      id,
      name,
      prompt: text,
      builtin: !!builtin,
    })),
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
  const [aiConfig] = useAiProvidersConfig();
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const mounted = useRef(false);
  const customNameInputRef = useRef<HTMLInputElement>(null);
  const promptFieldId = useId();

  const translationDirty =
    !!config &&
    !!savedConfig &&
    JSON.stringify(translationPreferences(config)) !== JSON.stringify(translationPreferences(savedConfig));

  useEffect(() => {
    onDirtyChange?.({ translation: translationDirty, saving });
  }, [translationDirty, saving, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.({ translation: false, saving: false }), [onDirtyChange]);

  async function load() {
    setLoadError('');
    try {
      const loaded = normalizePromptConfig(await api.load());
      if (!mounted.current) return;
      setConfig(loaded);
      setSavedConfig(loaded);
    } catch (reason) {
      if (mounted.current) setLoadError(String(reason));
    }
  }

  useEffect(() => {
    mounted.current = true;
    if (api.desktop()) void load();
    return () => {
      mounted.current = false;
    };
  }, []);

  function editPreference(patch: Partial<ApiConfig>) {
    setConfig(previous => (previous ? { ...previous, ...patch } : previous));
    setError('');
    setNotice('');
  }

  function selectPromptPreset(presetId: string) {
    setConfig(previous => {
      if (!previous) return previous;
      const presets = previous.promptPresets ?? [];
      const target = presets.find(item => item.id === presetId);
      if (!target) return previous;
      return {
        ...previous,
        activePromptPresetId: target.id,
        prompt: target.prompt,
      };
    });
    setError('');
    setNotice('');
  }

  function addCustomPromptPreset() {
    setConfig(previous => {
      if (!previous) return previous;
      const presets = previous.promptPresets ?? [];
      if (presets.length >= MAX_PROMPT_PRESETS) return previous;
      const created: PromptPreset = {
        id: createCustomPresetId(presets),
        name: nextCustomPresetName(presets),
        prompt: '',
        builtin: false,
      };
      return {
        ...previous,
        activePromptPresetId: created.id,
        prompt: created.prompt,
        promptPresets: [...presets, created],
      };
    });
    setError('');
    setNotice('');
    requestAnimationFrame(() => {
      customNameInputRef.current?.focus();
      customNameInputRef.current?.select();
    });
  }

  function updateActivePreset(patch: Partial<Pick<PromptPreset, 'name' | 'prompt'>>) {
    setConfig(previous => {
      if (!previous) return previous;
      const activeId = previous.activePromptPresetId;
      const presets = previous.promptPresets ?? [];
      const nextPresets = presets.map(item => (item.id === activeId ? { ...item, ...patch } : item));
      return {
        ...previous,
        promptPresets: nextPresets,
        ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
      };
    });
    setError('');
    setNotice('');
  }

  function restoreBuiltinPrompt(presetId: string) {
    const def = BUILTIN_DEFAULT_MAP.get(presetId);
    if (!def) return;
    updateActivePreset({ prompt: def.prompt });
  }

  function deleteCustomPreset(presetId: string) {
    setConfig(previous => {
      if (!previous) return previous;
      const presets = previous.promptPresets ?? [];
      const target = presets.find(item => item.id === presetId);
      if (!target || target.builtin) return previous;
      const remaining = presets.filter(item => item.id !== presetId);
      const fallback = remaining.find(item => item.id === 'academic') ?? remaining[0];
      return {
        ...previous,
        promptPresets: remaining,
        activePromptPresetId: fallback?.id,
        prompt: fallback ? fallback.prompt : '',
      };
    });
    setError('');
    setNotice('');
  }

  async function savePreferences() {
    if (!config || !translationDirty || saving) return;
    const presets = config.promptPresets ?? [];
    const emptyNamePreset = presets.find(item => !item.name.trim());
    if (emptyNamePreset) {
      setError('请为所有自定义翻译偏好填写名称后再保存。');
      selectPromptPreset(emptyNamePreset.id);
      requestAnimationFrame(() => customNameInputRef.current?.focus());
      return;
    }

    const sanitizedPresets = presets.map(item => ({
      id: item.id,
      name: item.name.trim(),
      prompt: item.prompt,
      builtin: !!item.builtin,
    }));
    const activePreset =
      sanitizedPresets.find(item => item.id === config.activePromptPresetId) ?? sanitizedPresets[0];
    const toSave: ApiConfig = {
      ...config,
      promptPresets: sanitizedPresets,
      activePromptPresetId: activePreset?.id,
      prompt: activePreset ? activePreset.prompt : config.prompt,
    };

    setSaving(true);
    setError('');
    setNotice('');
    try {
      const warning = await api.save(toSave);
      if (!mounted.current) return;
      setConfig(toSave);
      setSavedConfig(toSave);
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

  const presets = config.promptPresets ?? [];
  const activePreset =
    presets.find(item => item.id === config.activePromptPresetId) ?? presets[0] ?? null;
  const builtinDefault = activePreset ? BUILTIN_DEFAULT_MAP.get(activePreset.id) : undefined;
  const builtinModified = !!builtinDefault && activePreset?.prompt !== builtinDefault.prompt;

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
            <div className="prompt-presets" role="group" aria-label="翻译偏好预设">
              {presets.map(preset => {
                const selected = preset.id === activePreset?.id;
                return (
                  <button
                    type="button"
                    key={preset.id}
                    className={`btn-secondary prompt-preset-btn${selected ? ' is-active' : ''}`}
                    aria-pressed={selected}
                    onClick={() => selectPromptPreset(preset.id)}
                  >
                    {preset.name.trim() || '未命名偏好'}
                  </button>
                );
              })}
              <button
                type="button"
                className="btn-secondary prompt-preset-add"
                disabled={presets.length >= MAX_PROMPT_PRESETS}
                title={
                  presets.length >= MAX_PROMPT_PRESETS
                    ? `最多保存 ${MAX_PROMPT_PRESETS} 个翻译偏好`
                    : '新增自定义翻译偏好'
                }
                onClick={addCustomPromptPreset}
              >
                <Add16Regular /> 自定义
              </button>
            </div>

            {activePreset && !activePreset.builtin && (
              <div className="prompt-preset-editor-bar">
                <label className="field">
                  偏好名称
                  <input
                    ref={customNameInputRef}
                    type="text"
                    aria-label="自定义偏好名称"
                    value={activePreset.name}
                    maxLength={40}
                    placeholder="输入偏好名称（如：技术文档、合同审查）"
                    onChange={event => updateActivePreset({ name: event.target.value })}
                  />
                </label>
                <button
                  type="button"
                  className="btn-danger prompt-preset-delete"
                  aria-label={`删除偏好 ${activePreset.name || '未命名偏好'}`}
                  onClick={() => deleteCustomPreset(activePreset.id)}
                >
                  <Delete16Regular /> 删除
                </button>
              </div>
            )}

            <div className="field">
              <div className="prompt-field-header">
                <label htmlFor={promptFieldId}>
                  翻译要求{activePreset ? `（${activePreset.name.trim() || '未命名偏好'}）` : ''}
                </label>
                {builtinModified && activePreset && (
                  <button
                    type="button"
                    className="prompt-reset-btn"
                    onClick={() => restoreBuiltinPrompt(activePreset.id)}
                  >
                    恢复默认提示词
                  </button>
                )}
              </div>
              <textarea
                id={promptFieldId}
                rows={5}
                value={activePreset ? activePreset.prompt : config.prompt}
                maxLength={6000}
                placeholder="输入此偏好的翻译要求与风格提示词…"
                onChange={event => updateActivePreset({ prompt: event.target.value })}
              />
            </div>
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
