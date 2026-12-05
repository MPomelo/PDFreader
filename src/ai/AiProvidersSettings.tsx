import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import {
  Add16Regular,
  ArrowSync16Regular,
  Delete16Regular,
  Play16Regular,
  Search16Regular,
} from '@fluentui/react-icons';
import { aiClient } from './client';
import {
  AI_PROTOCOL_LABELS,
  AUTH_MODE_LABELS,
  createProviderFromPreset,
  suggestV1BaseUrl,
  type AiProviderPreset,
} from './presets';
import {
  CHATGPT_OAUTH_PROVIDER_ID,
  isDedicatedTranslationProtocol,
  protocolRequiresModel,
  type AiModelEntry,
  type AiProtocol,
  type AiProvider,
  type AiProvidersConfig,
  type AiProviderTestResult,
  type AuthMode,
  type SecretStatus,
  type SystemRoleMode,
} from './types';
import { AiProviderPresetsDialog } from './AiProviderPresetsDialog';
import { ChatGptSettings } from '../chat/ChatGptSettings';
import { qwenMtLanguages, QWEN_MT_MODELS } from '../translation/client';
import { Disclosure } from '../ui/Disclosure';
import { SAVED_SECRET_MASK } from '../ui/ApiKeyField';
import './ai-settings.css';

const COMMON_LANGUAGES: readonly [string, string][] = [
  ['zh-Hans', '简体中文'],
  ['zh-Hant', '繁体中文'],
  ['en', '英语'],
  ['ja', '日语'],
  ['ko', '韩语'],
  ['fr', '法语'],
  ['de', '德语'],
  ['es', '西班牙语'],
  ['pt', '葡萄牙语'],
  ['ru', '俄语'],
];

const QWEN_MT_ENDPOINTS: readonly [string, string][] = [
  ['https://dashscope.aliyuncs.com/compatible-mode/v1', '北京'],
  ['https://dashscope-intl.aliyuncs.com/compatible-mode/v1', '新加坡'],
  ['https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1', '中国香港'],
  ['https://dashscope-us.aliyuncs.com/compatible-mode/v1', '美国弗吉尼亚'],
];

const REASONING_MODEL_HINT = /(?:reasoner|deepseek-r1|\bo1\b|\bo3\b|\bo4\b|qwq|thinking)/i;

function allowedAuthModes(protocol: AiProtocol): AuthMode[] {
  switch (protocol) {
    case 'openai-compatible':
    case 'openai-responses':
      return ['bearer', 'api-key', 'none'];
    case 'anthropic':
      return ['anthropic', 'bearer', 'api-key', 'none'];
    case 'ollama':
    case 'chatgpt-oauth':
      return ['none'];
    case 'qwen-mt':
      return ['bearer'];
    case 'google-cloud':
      return ['google-key'];
    case 'azure':
      return ['azure-key'];
    case 'deepl':
      return ['deepl-key'];
    case 'libretranslate':
      return ['none', 'libre-key'];
  }
}

function defaultAuthForProtocol(protocol: AiProtocol): AuthMode {
  return allowedAuthModes(protocol)[0];
}

function providerSnapshot(provider: AiProvider | null): string {
  return provider ? JSON.stringify(provider) : '';
}

export function AiProvidersSettings({
  initialProviderId,
  onDirtyChange,
}: {
  initialProviderId?: string;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [config, setConfig] = useState<AiProvidersConfig | null>(null);
  const [loadError, setLoadError] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [draft, setDraft] = useState<AiProvider | null>(null);
  const [isNewDraft, setIsNewDraft] = useState(false);
  const [secretStatuses, setSecretStatuses] = useState<Record<string, SecretStatus>>({});
  const [showPresets, setShowPresets] = useState(false);
  const [sidebarQuery, setSidebarQuery] = useState('');
  const [modelQuery, setModelQuery] = useState('');
  const [onlyEnabledModels, setOnlyEnabledModels] = useState(false);
  const [manualModelInput, setManualModelInput] = useState('');
  const [testMode, setTestMode] = useState<'chat' | 'translation'>('chat');
  const [sessionOnly, setSessionOnly] = useState(false);
  const [keyFilled, setKeyFilled] = useState(false);
  const [keyFocused, setKeyFocused] = useState(false);
  const [saving, setSaving] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [testingModel, setTestingModel] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<AiProviderTestResult | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pendingSwitchId, setPendingSwitchId] = useState<string | null>(null);
  const keyInputRef = useRef<HTMLInputElement>(null);

  const savedProvider = useMemo(
    () => config?.providers.find(item => item.id === selectedId) ?? null,
    [config, selectedId],
  );

  const dirty = useMemo(() => {
    if (!draft) return false;
    if (isNewDraft) return true;
    if (keyFilled) return true;
    return providerSnapshot(draft) !== providerSnapshot(savedProvider);
  }, [draft, isNewDraft, keyFilled, savedProvider]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const refreshSecretStatuses = useCallback(async (providers: AiProvider[]) => {
    const entries = await Promise.all(
      providers.map(async item => {
        if (item.auth === 'none' || item.protocol === 'chatgpt-oauth') {
          return [item.id, { mode: 'missing', available: false } as SecretStatus] as const;
        }
        try {
          const status = await aiClient.secretStatus(item.id);
          return [item.id, status] as const;
        } catch {
          return [item.id, { mode: 'unavailable', available: false } as SecretStatus] as const;
        }
      }),
    );
    setSecretStatuses(Object.fromEntries(entries));
  }, []);

  const clearKeyInput = useCallback(() => {
    if (keyInputRef.current) keyInputRef.current.value = '';
    setKeyFilled(false);
    setKeyFocused(false);
  }, []);

  const selectSavedProvider = useCallback(
    (provider: AiProvider) => {
      setSelectedId(provider.id);
      setDraft(structuredClone(provider));
      setIsNewDraft(false);
      setShowPresets(false);
      setConfirmDelete(false);
      setPendingSwitchId(null);
      setTestResult(null);
      setError('');
      setNotice('');
      setModelQuery('');
      setManualModelInput('');
      setTestMode(isDedicatedTranslationProtocol(provider.protocol) ? 'translation' : 'chat');
      clearKeyInput();
    },
    [clearKeyInput],
  );

  const initialProviderIdRef = useRef(initialProviderId);
  initialProviderIdRef.current = initialProviderId;
  const appliedInitialIdRef = useRef<string | undefined>(undefined);

  const loadConfig = useCallback(async () => {
    if (!isTauri()) return;
    setLoadError('');
    try {
      const loaded = await aiClient.loadConfig();
      setConfig(loaded);
      void refreshSecretStatuses(loaded.providers);
      const initId = initialProviderIdRef.current;
      appliedInitialIdRef.current = initId;
      const preferred =
        (initId && loaded.providers.find(p => p.id === initId)) ||
        (loaded.defaultChat && loaded.providers.find(p => p.id === loaded.defaultChat?.providerId)) ||
        loaded.providers[0];
      if (preferred) selectSavedProvider(preferred);
    } catch (reason) {
      setLoadError(String(reason));
    }
  }, [refreshSecretStatuses, selectSavedProvider]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  useEffect(() => {
    if (!initialProviderId) {
      appliedInitialIdRef.current = undefined;
      return;
    }
    if (!config || appliedInitialIdRef.current === initialProviderId) return;
    const target = config.providers.find(p => p.id === initialProviderId);
    appliedInitialIdRef.current = initialProviderId;
    if (target && target.id !== selectedId && !dirty) {
      selectSavedProvider(target);
    }
  }, [initialProviderId, config, selectedId, dirty, selectSavedProvider]);

  function requestSelectProvider(id: string) {
    if (!config) return;
    if (id === selectedId && !showPresets) return;
    if (dirty) {
      setPendingSwitchId(id);
      return;
    }
    const target = config.providers.find(p => p.id === id);
    if (target) selectSavedProvider(target);
  }

  function confirmSwitchDiscard() {
    if (!config || !pendingSwitchId) return;
    const target = config.providers.find(p => p.id === pendingSwitchId);
    setPendingSwitchId(null);
    if (target) selectSavedProvider(target);
  }

  function handleSelectPreset(preset: AiProviderPreset) {
    const created = createProviderFromPreset(preset);
    setSelectedId(created.id);
    setDraft(created);
    setIsNewDraft(true);
    setShowPresets(false);
    setConfirmDelete(false);
    setPendingSwitchId(null);
    setTestResult(null);
    setError('');
    setNotice('');
    setModelQuery('');
    setManualModelInput('');
    setTestMode(isDedicatedTranslationProtocol(created.protocol) ? 'translation' : 'chat');
    clearKeyInput();
  }

  function updateDraft(patch: Partial<AiProvider>) {
    setDraft(prev => (prev ? { ...prev, ...patch } : prev));
    setError('');
    setNotice('');
  }

  function updateCompatibility(patch: Partial<NonNullable<AiProvider['compatibility']>>) {
    setDraft(prev => {
      if (!prev) return prev;
      return { ...prev, compatibility: { ...prev.compatibility, ...patch } };
    });
    setError('');
    setNotice('');
  }

  function updateSpecialized(patch: Partial<NonNullable<AiProvider['specialized']>>) {
    setDraft(prev => {
      if (!prev) return prev;
      return { ...prev, specialized: { ...prev.specialized, ...patch } };
    });
    setError('');
    setNotice('');
  }

  async function saveCurrentProvider(overrideDraft?: AiProvider): Promise<AiProvidersConfig | null> {
    const target = overrideDraft ?? draft;
    if (!target || saving) return null;
    const trimmedKey = keyInputRef.current?.value.trim() ?? '';
    const credential =
      target.auth !== 'none' && target.protocol !== 'chatgpt-oauth' && trimmedKey
        ? { key: trimmedKey, sessionOnly }
        : null;

    setSaving(true);
    setError('');
    setNotice('');
    try {
      const result = await aiClient.saveProvider(target, credential);
      setConfig(result.config);
      setSecretStatuses(prev => ({ ...prev, [target.id]: result.secretStatus }));
      const persisted = result.config.providers.find(p => p.id === target.id) ?? target;
      setDraft(structuredClone(persisted));
      setSelectedId(persisted.id);
      setIsNewDraft(false);
      clearKeyInput();
      if (result.warning) {
        setError(result.warning);
      } else {
        setNotice(credential ? '已保存服务配置与 API 密钥。' : '已保存服务配置与模型设置。');
      }
      return result.config;
    } catch (reason) {
      setError(String(reason));
      return null;
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteProvider() {
    if (!draft || saving) return;
    if (isNewDraft) {
      const fallback = config?.providers[0];
      if (fallback) selectSavedProvider(fallback);
      return;
    }
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const result = await aiClient.deleteProvider(draft.id);
      setConfig(result.config);
      setConfirmDelete(false);
      const next = result.config.providers[0];
      if (next) selectSavedProvider(next);
      else setDraft(null);
      if (result.warning) setError(result.warning);
      else setNotice('已删除服务配置。');
    } catch (reason) {
      setError(String(reason));
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteSecret() {
    if (!draft || isNewDraft || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const status = await aiClient.deleteSecret(draft.id);
      setSecretStatuses(prev => ({ ...prev, [draft.id]: status }));
      clearKeyInput();
      setNotice('已删除此服务的 API 密钥。');
    } catch (reason) {
      setError(String(reason));
    } finally {
      setSaving(false);
    }
  }

  async function handleFetchModels() {
    if (!draft || fetchingModels) return;
    const trimmedKey = keyInputRef.current?.value.trim() ?? '';
    setFetchingModels(true);
    setError('');
    setNotice('');
    try {
      const fetched = await aiClient.fetchModels(draft.id, {
        draftProvider: draft,
        draftKey: trimmedKey || undefined,
      });
      if (!fetched.length) {
        setNotice('服务端返回了空模型列表，可直接在下方手动添加模型。');
        return;
      }
      const dedicated = isDedicatedTranslationProtocol(draft.protocol);
      let addedCount = 0;
      setDraft(prev => {
        if (!prev) return prev;
        const existingIds = new Set(prev.models.map(m => m.id));
        const wasEmpty = prev.models.length === 0;
        const merged = [...prev.models];
        for (const id of fetched) {
          if (existingIds.has(id)) continue;
          addedCount += 1;
          merged.push({
            id,
            enabled: wasEmpty && merged.length === 0,
            forChat: !dedicated,
            forTranslation: true,
            reasoning: REASONING_MODEL_HINT.test(id) ? true : undefined,
          });
        }
        return { ...prev, models: merged };
      });
      setNotice(
        addedCount > 0
          ? `已拉取 ${fetched.length} 个模型（新增 ${addedCount} 个），勾选常用模型后点击「保存配置」持久化。`
          : `已拉取 ${fetched.length} 个模型，全部已在列表中。`,
      );
    } catch (reason) {
      setError(String(reason));
    } finally {
      setFetchingModels(false);
    }
  }

  async function handleTestModel(explicitModelId?: string, explicitMode?: 'chat' | 'translation') {
    if (!draft || testingModel !== null) return;
    const targetModel =
      explicitModelId ||
      draft.models.find(m => m.enabled)?.id ||
      draft.models[0]?.id ||
      '';
    const mode = explicitMode ?? (isDedicatedTranslationProtocol(draft.protocol) ? 'translation' : testMode);
    const trimmedKey = keyInputRef.current?.value.trim() ?? '';
    setTestingModel(targetModel || '__service__');
    setTestResult(null);
    setError('');
    setNotice('');
    try {
      const result = await aiClient.testProvider(draft.id, {
        modelId: targetModel || undefined,
        mode,
        draftProvider: draft,
        draftKey: trimmedKey || undefined,
      });
      setTestResult(result);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setTestingModel(null);
    }
  }

  function handleAddManualModel() {
    if (!draft) return;
    const id = manualModelInput.trim();
    if (!id) return;
    const dedicated = isDedicatedTranslationProtocol(draft.protocol);
    setDraft(prev => {
      if (!prev) return prev;
      const existing = prev.models.find(m => m.id === id);
      if (existing) {
        return {
          ...prev,
          models: prev.models.map(m => (m.id === id ? { ...m, enabled: true } : m)),
        };
      }
      return {
        ...prev,
        models: [
          {
            id,
            enabled: true,
            forChat: !dedicated,
            forTranslation: true,
            reasoning: REASONING_MODEL_HINT.test(id) ? true : undefined,
          },
          ...prev.models,
        ],
      };
    });
    setManualModelInput('');
    setNotice(`已添加模型 ${id}，记得点击「保存配置」。`);
  }

  function updateModel(modelId: string, patch: Partial<AiModelEntry>) {
    setDraft(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        models: prev.models.map(m => (m.id === modelId ? { ...m, ...patch } : m)),
      };
    });
  }

  function removeModel(modelId: string) {
    setDraft(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        models: prev.models.filter(m => m.id !== modelId),
      };
    });
  }

  async function handleSetDefault(kind: 'chat' | 'translation', modelId: string) {
    if (!draft || saving) return;
    // 若当前服务有未保存更改，先原子保存再更新默认路由，确保一次点击到位。
    let nextDraft = draft;
    const hasModel = draft.models.some(m => m.id === modelId);
    if (modelId && hasModel) {
      nextDraft = {
        ...draft,
        enabled: true,
        models: draft.models.map(m =>
          m.id === modelId
            ? {
                ...m,
                enabled: true,
                forChat: kind === 'chat' ? true : m.forChat,
                forTranslation: kind === 'translation' ? true : m.forTranslation,
              }
            : m,
        ),
      };
    }
    if (dirty || nextDraft !== draft) {
      const saved = await saveCurrentProvider(nextDraft);
      if (!saved) return;
    }
    setSaving(true);
    setError('');
    try {
      const updated = await aiClient.setDefaults(
        kind === 'chat'
          ? { defaultChat: { providerId: draft.id, modelId } }
          : { defaultTranslation: { providerId: draft.id, modelId } },
      );
      setConfig(updated);
      setNotice(
        kind === 'chat'
          ? `已将「${draft.name}${modelId ? ` · ${modelId}` : ''}」设为默认对话模型。`
          : `已将「${draft.name}${modelId ? ` · ${modelId}` : ''}」设为默认翻译服务。`,
      );
    } catch (reason) {
      setError(String(reason));
    } finally {
      setSaving(false);
    }
  }

  async function handleChatGptModelChange(slug: string) {
    if (!config || !slug) return;
    if (
      config.defaultChat?.providerId === CHATGPT_OAUTH_PROVIDER_ID &&
      config.defaultChat.modelId === slug
    ) {
      return;
    }
    try {
      const updated = await aiClient.setDefaults({
        defaultChat: { providerId: CHATGPT_OAUTH_PROVIDER_ID, modelId: slug },
      });
      setConfig(updated);
    } catch (reason) {
      setError(String(reason));
    }
  }

  const sidebarGroups = useMemo(() => {
    const all = config?.providers ?? [];
    const q = sidebarQuery.trim().toLowerCase();
    const matches = (p: AiProvider) =>
      !q ||
      p.name.toLowerCase().includes(q) ||
      p.baseUrl.toLowerCase().includes(q) ||
      p.models.some(m => m.id.toLowerCase().includes(q));
    const filtered = all.filter(matches);
    const enabledLlm = filtered.filter(
      p => p.enabled && p.protocol !== 'chatgpt-oauth' && !isDedicatedTranslationProtocol(p.protocol),
    );
    const chatgpt = filtered.filter(p => p.protocol === 'chatgpt-oauth');
    const dedicated = filtered.filter(p => isDedicatedTranslationProtocol(p.protocol));
    const disabledLlm = filtered.filter(
      p => !p.enabled && p.protocol !== 'chatgpt-oauth' && !isDedicatedTranslationProtocol(p.protocol),
    );
    return { enabledLlm, chatgpt, dedicated, disabledLlm };
  }, [config, sidebarQuery]);

  const visibleModels = useMemo(() => {
    if (!draft) return [];
    const q = modelQuery.trim().toLowerCase();
    return [...draft.models]
      .filter(m => {
        if (onlyEnabledModels && !m.enabled) return false;
        if (!q) return true;
        return m.id.toLowerCase().includes(q) || (m.label?.toLowerCase().includes(q) ?? false);
      })
      .sort((a, b) => Number(b.enabled) - Number(a.enabled));
  }, [draft, modelQuery, onlyEnabledModels]);

  if (!isTauri()) {
    return <p className="muted">请在 Windows 桌面应用中配置 AI 服务与密钥。</p>;
  }
  if (loadError) {
    return (
      <div>
        <p className="ai-test-error" role="alert">{loadError}</p>
        <button type="button" className="btn-secondary" onClick={() => { void loadConfig(); }}>
          重新加载配置
        </button>
      </div>
    );
  }
  if (!config) {
    return <p className="muted" role="status">正在加载 AI 服务与模型配置…</p>;
  }

  const currentSecretStatus = draft ? secretStatuses[draft.id] : undefined;
  const hasSavedKey = !isNewDraft && !!currentSecretStatus?.available;
  const v1Suggestion = draft ? suggestV1BaseUrl(draft.baseUrl, draft.protocol) : null;
  const dedicated = draft ? isDedicatedTranslationProtocol(draft.protocol) : false;
  const needsModel = draft ? protocolRequiresModel(draft.protocol) : false;
  const enabledModelCount = draft ? draft.models.filter(m => m.enabled).length : 0;
  const qwenLanguages =
    draft?.protocol === 'qwen-mt'
      ? qwenMtLanguages(draft.models.find(m => m.enabled)?.id || QWEN_MT_MODELS[0])
      : [];

  function renderSidebarItem(item: AiProvider) {
    const status = secretStatuses[item.id];
    const ready = item.protocol === 'chatgpt-oauth' || item.auth === 'none' || !!status?.available;
    const activeCount = item.models.filter(m => m.enabled).length;
    const selected = !showPresets && item.id === selectedId;
    return (
      <button
        key={item.id}
        type="button"
        className={`ai-provider-item${item.enabled ? '' : ' is-disabled'}`}
        aria-pressed={selected}
        onClick={() => requestSelectProvider(item.id)}
      >
        <span
          className={`ai-provider-dot ${item.enabled ? (ready ? 'ready' : 'warn') : ''}`}
          aria-hidden="true"
        />
        <span className="ai-provider-item-name">{item.name}</span>
        {protocolRequiresModel(item.protocol) && item.protocol !== 'chatgpt-oauth' && activeCount > 0 && (
          <span className="ai-provider-item-badge" title={`已启用 ${activeCount} 个模型`}>
            {activeCount}
          </span>
        )}
      </button>
    );
  }

  return (
    <div className="ai-providers-shell">
      <aside className="ai-providers-sidebar" aria-label="AI 服务列表">
        <div className="ai-providers-search">
          <div className="ai-providers-search-box">
            <Search16Regular />
            <input
              type="search"
              aria-label="搜索已添加的服务商"
              placeholder="搜索服务商或模型…"
              value={sidebarQuery}
              onChange={event => setSidebarQuery(event.target.value)}
            />
          </div>
        </div>
        <div className="ai-providers-list">
          {sidebarGroups.enabledLlm.length > 0 && (
            <>
              <p className="ai-providers-group-title">已启用服务</p>
              {sidebarGroups.enabledLlm.map(renderSidebarItem)}
            </>
          )}
          {sidebarGroups.chatgpt.length > 0 && (
            <>
              <p className="ai-providers-group-title">ChatGPT 订阅</p>
              {sidebarGroups.chatgpt.map(renderSidebarItem)}
            </>
          )}
          {sidebarGroups.dedicated.length > 0 && (
            <>
              <p className="ai-providers-group-title">专用翻译服务</p>
              {sidebarGroups.dedicated.map(renderSidebarItem)}
            </>
          )}
          {sidebarGroups.disabledLlm.length > 0 && (
            <>
              <p className="ai-providers-group-title">已停用服务</p>
              {sidebarGroups.disabledLlm.map(renderSidebarItem)}
            </>
          )}
        </div>
        <div className="ai-providers-sidebar-footer">
          <button
            type="button"
            className="btn-secondary ai-providers-add-btn"
            disabled={saving || config.providers.length >= 40}
            onClick={() => {
              if (dirty) {
                setError('请先保存当前服务的更改，或放弃后再添加新服务。');
                return;
              }
              setShowPresets(true);
              setError('');
              setNotice('');
            }}
          >
            <Add16Regular /> 添加服务
          </button>
        </div>
      </aside>

      {showPresets ? (
        <AiProviderPresetsDialog
          disabled={saving}
          onSelect={handleSelectPreset}
          onBack={() => setShowPresets(false)}
        />
      ) : !draft ? (
        <div className="ai-providers-detail">
          <p className="muted">请从左侧选择一个 AI 服务，或点击「添加服务」新增配置。</p>
        </div>
      ) : (
        <div className="ai-providers-detail">
          {pendingSwitchId && (
            <div className="ai-inline-confirm" role="alert">
              <p>当前服务有未保存的更改，切换将丢失草稿。</p>
              <button type="button" className="btn-secondary" onClick={() => setPendingSwitchId(null)}>
                留在此页
              </button>
              <button type="button" className="btn-danger" onClick={confirmSwitchDiscard}>
                放弃并切换
              </button>
            </div>
          )}

          {draft.protocol === 'chatgpt-oauth' ? (
            <>
              <div className="ai-detail-header">
                <h2 className="ai-detail-header-title">ChatGPT 订阅</h2>
                <button
                  type="button"
                  className={
                    config.defaultChat?.providerId === CHATGPT_OAUTH_PROVIDER_ID
                      ? 'ai-mini-btn is-active'
                      : 'btn-secondary'
                  }
                  disabled={saving}
                  onClick={() => {
                    void handleSetDefault(
                      'chat',
                      config.defaultChat?.providerId === CHATGPT_OAUTH_PROVIDER_ID
                        ? config.defaultChat.modelId
                        : '',
                    );
                  }}
                >
                  {config.defaultChat?.providerId === CHATGPT_OAUTH_PROVIDER_ID
                    ? '当前默认对话服务 ✓'
                    : '设为默认对话服务'}
                </button>
              </div>
              <div className="ai-card">
                <ChatGptSettings
                  model={
                    config.defaultChat?.providerId === CHATGPT_OAUTH_PROVIDER_ID
                      ? config.defaultChat.modelId
                      : ''
                  }
                  onModel={slug => {
                    void handleChatGptModelChange(slug);
                  }}
                />
              </div>
              {error && <p className="ai-test-error" role="alert">{error}</p>}
              {notice && <p className="muted" role="status">{notice}</p>}
            </>
          ) : (
            <>
              <div className="ai-detail-header">
                <input
                  className="ai-detail-name-input"
                  aria-label="服务名称"
                  value={draft.name}
                  maxLength={120}
                  disabled={saving}
                  onChange={event => updateDraft({ name: event.target.value })}
                />
                <label className="ai-detail-toggle">
                  <input
                    type="checkbox"
                    checked={draft.enabled}
                    disabled={saving}
                    onChange={event => updateDraft({ enabled: event.target.checked })}
                  />
                  启用
                </label>
                <button
                  type="button"
                  className="btn-danger"
                  disabled={saving}
                  onClick={() => {
                    if (isNewDraft) void handleDeleteProvider();
                    else setConfirmDelete(true);
                  }}
                >
                  <Delete16Regular /> {isNewDraft ? '取消新建' : '删除'}
                </button>
              </div>

              {confirmDelete && (
                <div className="ai-inline-confirm" role="alert">
                  <p>确认删除「{draft.name}」及其保存的 API 密钥？</p>
                  <button type="button" className="btn-secondary" onClick={() => setConfirmDelete(false)}>
                    取消
                  </button>
                  <button type="button" className="btn-danger" disabled={saving} onClick={() => { void handleDeleteProvider(); }}>
                    确认删除
                  </button>
                </div>
              )}

              {/* 连接与凭据卡片 */}
              <div className="ai-card">
                <h3 className="ai-card-title">
                  <span>连接与凭据</span>
                  <span className="muted" style={{ fontWeight: 400, fontSize: '0.88em' }}>
                    {AI_PROTOCOL_LABELS[draft.protocol]}
                  </span>
                </h3>

                <div className="compact-fields">
                  {!dedicated && (
                    <label className="field">
                      协议类型
                      <select
                        aria-label="协议类型"
                        value={draft.protocol}
                        disabled={saving}
                        onChange={event => {
                          const nextProto = event.target.value as AiProtocol;
                          const nextAuth = allowedAuthModes(nextProto).includes(draft.auth)
                            ? draft.auth
                            : defaultAuthForProtocol(nextProto);
                          updateDraft({ protocol: nextProto, auth: nextAuth });
                        }}
                      >
                        <option value="openai-compatible">OpenAI 兼容（Chat Completions）</option>
                        <option value="openai-responses">OpenAI Responses API</option>
                        <option value="anthropic">Anthropic Messages</option>
                        <option value="ollama">Ollama 本地</option>
                      </select>
                    </label>
                  )}

                  {allowedAuthModes(draft.protocol).length > 1 ? (
                    <label className="field">
                      鉴权方式
                      <select
                        aria-label="鉴权方式"
                        value={draft.auth}
                        disabled={saving}
                        onChange={event => updateDraft({ auth: event.target.value as AuthMode })}
                      >
                        {allowedAuthModes(draft.protocol).map(mode => (
                          <option key={mode} value={mode}>
                            {AUTH_MODE_LABELS[mode]}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : (
                    <label className="field">
                      鉴权方式
                      <input value={AUTH_MODE_LABELS[draft.auth]} readOnly />
                    </label>
                  )}
                </div>

                <label className="field">
                  Base URL
                  <input
                    type="url"
                    aria-label="Base URL"
                    spellCheck={false}
                    disabled={saving}
                    readOnly={draft.protocol === 'google-cloud' || draft.protocol === 'deepl'}
                    list={draft.protocol === 'qwen-mt' ? 'ai-qwen-mt-urls' : undefined}
                    placeholder={
                      draft.protocol === 'ollama'
                        ? 'http://127.0.0.1:11434'
                        : draft.protocol === 'anthropic'
                          ? 'https://api.anthropic.com 或自定义中转地址'
                          : 'https://api.example.com/v1'
                    }
                    value={draft.baseUrl}
                    onChange={event => updateDraft({ baseUrl: event.target.value })}
                  />
                </label>

                {draft.protocol === 'qwen-mt' && (
                  <datalist id="ai-qwen-mt-urls">
                    {QWEN_MT_ENDPOINTS.map(([url, label]) => (
                      <option key={url} value={url} label={label} />
                    ))}
                  </datalist>
                )}

                {v1Suggestion && (
                  <div className="ai-v1-hint" role="note">
                    <span>
                      多数第三方 OpenAI 兼容服务需要以 <code>/v1</code> 结尾（如 <code>{v1Suggestion}</code>）。
                    </span>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => updateDraft({ baseUrl: v1Suggestion })}
                    >
                      自动补全 /v1
                    </button>
                  </div>
                )}

                {draft.protocol === 'azure' && (
                  <label className="field">
                    Azure 资源区域
                    <input
                      value={draft.specialized?.region ?? ''}
                      maxLength={40}
                      spellCheck={false}
                      placeholder="例如 eastasia，全局资源可留空"
                      onChange={event => updateSpecialized({ region: event.target.value })}
                    />
                  </label>
                )}

                {draft.protocol === 'qwen-mt' && (
                  <div className="compact-fields">
                    <label className="field">
                      源语言
                      <select
                        aria-label="Qwen-MT 源语言"
                        value={draft.specialized?.sourceLanguage || 'auto'}
                        onChange={event => updateSpecialized({ sourceLanguage: event.target.value })}
                      >
                        <option value="auto">自动检测</option>
                        {qwenLanguages.map(lang => (
                          <option key={lang.code} value={lang.code}>
                            {lang.label || lang.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      目标语言
                      <select
                        aria-label="Qwen-MT 目标语言"
                        value={draft.specialized?.targetLanguage || 'zh'}
                        onChange={event => updateSpecialized({ targetLanguage: event.target.value })}
                      >
                        {qwenLanguages.map(lang => (
                          <option key={lang.code} value={lang.code}>
                            {lang.label || lang.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}

                {dedicated && draft.protocol !== 'qwen-mt' && (
                  <>
                    <div className="compact-fields">
                      <label className="field">
                        源语言（留空自动检测）
                        <input
                          list="ai-common-lang-codes"
                          value={draft.specialized?.sourceLanguage ?? ''}
                          maxLength={24}
                          spellCheck={false}
                          placeholder="留空自动检测"
                          onChange={event => updateSpecialized({ sourceLanguage: event.target.value })}
                        />
                      </label>
                      <label className="field">
                        目标语言代码
                        <input
                          list="ai-common-lang-codes"
                          value={draft.specialized?.targetLanguage ?? 'zh-Hans'}
                          maxLength={24}
                          spellCheck={false}
                          placeholder="如 zh-Hans / en"
                          onChange={event => updateSpecialized({ targetLanguage: event.target.value })}
                        />
                      </label>
                    </div>
                    <datalist id="ai-common-lang-codes">
                      {COMMON_LANGUAGES.map(([code, label]) => (
                        <option key={code} value={code} label={label} />
                      ))}
                    </datalist>
                  </>
                )}

                {draft.auth !== 'none' && (
                  <div style={{ marginTop: 10 }}>
                    <div className="ai-key-status-line">
                      <span>
                        {hasSavedKey
                          ? currentSecretStatus?.mode === 'session'
                            ? '密钥状态：已保存 · 仅本次会话'
                            : '密钥状态：已保存 · Windows 凭据管理器'
                          : currentSecretStatus?.mode === 'unavailable'
                            ? '密钥状态：凭据管理器不可用，可选择仅本次会话'
                            : '密钥状态：尚未配置（填写后点击下方「保存配置」一次提交）'}
                      </span>
                      {hasSavedKey && (
                        <button
                          type="button"
                          className="ai-mini-btn danger"
                          disabled={saving}
                          onClick={() => { void handleDeleteSecret(); }}
                        >
                          删除密钥
                        </button>
                      )}
                    </div>
                    <label className="field">
                      API 密钥
                      <input
                        ref={keyInputRef}
                        type="password"
                        aria-label="API 密钥"
                        className={hasSavedKey ? 'secret-saved' : undefined}
                        placeholder={
                          hasSavedKey
                            ? keyFocused
                              ? '已保存密钥，输入新内容可覆盖'
                              : SAVED_SECRET_MASK
                            : '输入 API 密钥（仅驻留本机安全存储）'
                        }
                        autoComplete="off"
                        spellCheck={false}
                        disabled={saving}
                        onFocus={() => setKeyFocused(true)}
                        onBlur={() => setKeyFocused(false)}
                        onChange={event => {
                          setKeyFilled(!!event.target.value.trim());
                          setError('');
                          setNotice('');
                        }}
                      />
                    </label>
                    <div className="ai-key-row">
                      <label className="checkbox">
                        <input
                          type="checkbox"
                          checked={sessionOnly}
                          disabled={saving}
                          onChange={event => setSessionOnly(event.target.checked)}
                        />
                        仅本次会话（关闭应用后自动清除，不写入 Windows 凭据管理器）
                      </label>
                    </div>
                  </div>
                )}

                {!dedicated && (
                  <div style={{ marginTop: 10 }}>
                    <Disclosure label="高级兼容选项">
                      <label className="checkbox" style={{ margin: '8px 0' }}>
                        <input
                          type="checkbox"
                          checked={draft.streaming}
                          disabled={saving}
                          onChange={event => updateDraft({ streaming: event.target.checked })}
                        />
                        启用流式输出（SSE）
                      </label>
                      <label className="checkbox" style={{ margin: '8px 0' }}>
                        <input
                          type="checkbox"
                          checked={!!draft.compatibility?.forceNonStreaming}
                          disabled={saving}
                          onChange={event =>
                            updateCompatibility({ forceNonStreaming: event.target.checked || undefined })
                          }
                        />
                        强制非流式（兼容不支持 SSE 的中转站）
                      </label>
                      {draft.protocol === 'openai-compatible' && (
                        <>
                          <label className="field" style={{ marginTop: 8 }}>
                            system 角色兼容策略
                            <select
                              aria-label="system 角色兼容策略"
                              value={draft.compatibility?.systemRoleMode ?? 'system'}
                              disabled={saving}
                              onChange={event => {
                                const val = event.target.value as SystemRoleMode;
                                updateCompatibility({
                                  systemRoleMode: val === 'system' ? undefined : val,
                                });
                              }}
                            >
                              <option value="system">标准 system 角色（默认）</option>
                              <option value="developer">developer 角色（OpenAI 新推理模型）</option>
                              <option value="merge-into-user">合并到首条用户消息（解决网关拒收 system 报 400）</option>
                            </select>
                          </label>
                          <label className="checkbox" style={{ margin: '8px 0 0' }}>
                            <input
                              type="checkbox"
                              checked={!!draft.compatibility?.disableThinkingOnTranslate}
                              disabled={saving}
                              onChange={event =>
                                updateCompatibility({
                                  disableThinkingOnTranslate: event.target.checked ? true : undefined,
                                })
                              }
                            />
                            翻译时自动请求关闭思考模式（适用于 MiMo / DeepSeek 等推理模型）
                          </label>
                        </>
                      )}
                    </Disclosure>
                  </div>
                )}
              </div>

              {/* 一体化操作栏 */}
              <div className="ai-action-bar">
                <button
                  type="button"
                  className="btn-primary"
                  disabled={saving || (!dirty && !isNewDraft)}
                  onClick={() => { void saveCurrentProvider(); }}
                >
                  {saving ? '保存中…' : '保存配置'}
                </button>
                {needsModel && (
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={saving || fetchingModels || !draft.baseUrl.trim()}
                    onClick={() => { void handleFetchModels(); }}
                  >
                    <ArrowSync16Regular /> {fetchingModels ? '拉取中…' : '拉取模型列表'}
                  </button>
                )}
                {!dedicated && (
                  <select
                    aria-label="连通性测试模式"
                    value={testMode}
                    disabled={testingModel !== null}
                    onChange={event => setTestMode(event.target.value as 'chat' | 'translation')}
                    style={{ padding: '5px 8px', borderRadius: 6 }}
                  >
                    <option value="chat">按对话链路测试</option>
                    <option value="translation">按翻译链路测试</option>
                  </select>
                )}
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={saving || testingModel !== null || !draft.baseUrl.trim()}
                  onClick={() => { void handleTestModel(); }}
                >
                  <Play16Regular /> {testingModel !== null ? '测试中…' : '连通性测试'}
                </button>
                {!needsModel && (
                  <button
                    type="button"
                    className={
                      config.defaultTranslation?.providerId === draft.id
                        ? 'ai-mini-btn is-active'
                        : 'btn-secondary'
                    }
                    disabled={saving}
                    onClick={() => { void handleSetDefault('translation', ''); }}
                  >
                    {config.defaultTranslation?.providerId === draft.id
                      ? '默认翻译服务 ✓'
                      : '设为默认翻译'}
                  </button>
                )}
                <span className="ai-action-bar-spacer" />
                {dirty && (
                  <span className="settings-dirty">
                    <i className="dirty-dot" />有未保存更改
                  </span>
                )}
              </div>

              {testResult && (
                <div className="ai-test-result" role="status">
                  连通性测试通过 · 模式：{testResult.mode === 'chat' ? '对话' : '翻译'}（
                  {testResult.streaming ? '流式' : '完整响应'}）
                  {testResult.model ? ` · 模型：${testResult.model}` : ''} · 耗时 {testResult.elapsedMs} ms
                </div>
              )}
              {error && <div className="ai-test-error" role="alert">{error}</div>}
              {notice && <p className="muted" role="status" style={{ marginBottom: 12 }}>{notice}</p>}

              {/* 模型管理卡片 */}
              {needsModel && (
                <div className="ai-card">
                  <div className="ai-card-title">
                    <span>模型列表与启用管理</span>
                    <span className="muted" style={{ fontWeight: 400, fontSize: '0.88em' }}>
                      已启用 {enabledModelCount} / 共 {draft.models.length} 个
                    </span>
                  </div>

                  <div className="ai-models-toolbar">
                    <input
                      type="search"
                      aria-label="筛选模型"
                      placeholder="搜索模型 ID…"
                      value={modelQuery}
                      onChange={event => setModelQuery(event.target.value)}
                    />
                    <input
                      type="text"
                      aria-label="手动添加模型 ID"
                      placeholder="手动输入模型 ID（如 deepseek-chat）"
                      value={manualModelInput}
                      onChange={event => setManualModelInput(event.target.value)}
                      onKeyDown={event => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          handleAddManualModel();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={!manualModelInput.trim()}
                      onClick={handleAddManualModel}
                    >
                      <Add16Regular /> 添加模型
                    </button>
                  </div>

                  <div className="ai-models-meta">
                    <span>勾选启用的模型会出现在对话与翻译下拉选择器中，已启用项自动置顶。</span>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={onlyEnabledModels}
                        onChange={event => setOnlyEnabledModels(event.target.checked)}
                      />
                      仅看已启用
                    </label>
                  </div>

                  {visibleModels.length === 0 ? (
                    <p className="muted">
                      {draft.models.length === 0
                        ? '暂无模型。点击上方「拉取模型列表」自动获取，或直接手动输入模型 ID 添加。'
                        : '没有符合筛选条件的模型。'}
                    </p>
                  ) : (
                    <ul className="ai-models-list" aria-label="模型列表">
                      {visibleModels.map(model => {
                        const isDefaultChat =
                          config.defaultChat?.providerId === draft.id &&
                          config.defaultChat.modelId === model.id;
                        const isDefaultTrans =
                          config.defaultTranslation?.providerId === draft.id &&
                          config.defaultTranslation.modelId === model.id;
                        const isTestingThis = testingModel === model.id;
                        return (
                          <li
                            key={model.id}
                            className={`ai-model-row${model.enabled ? ' is-enabled' : ''}`}
                          >
                            <label className="ai-model-check">
                              <input
                                type="checkbox"
                                checked={model.enabled}
                                onChange={event =>
                                  updateModel(model.id, { enabled: event.target.checked })
                                }
                              />
                              <span className="ai-model-id">{model.id}</span>
                            </label>
                            <div className="ai-model-tags">
                              {!dedicated && (
                                <button
                                  type="button"
                                  className="ai-tag-btn"
                                  aria-pressed={model.forChat}
                                  title="是否允许在对话面板选用"
                                  onClick={() => updateModel(model.id, { forChat: !model.forChat })}
                                >
                                  对话
                                </button>
                              )}
                              <button
                                type="button"
                                className="ai-tag-btn"
                                aria-pressed={model.forTranslation}
                                title="是否允许在翻译面板选用"
                                onClick={() =>
                                  updateModel(model.id, { forTranslation: !model.forTranslation })
                                }
                              >
                                翻译
                              </button>
                              {!dedicated && (
                                <button
                                  type="button"
                                  className="ai-tag-btn"
                                  aria-pressed={!!model.reasoning}
                                  title="标记为思考/推理模型（对话面板折叠展示思考过程）"
                                  onClick={() =>
                                    updateModel(model.id, { reasoning: !model.reasoning || undefined })
                                  }
                                >
                                  思考
                                </button>
                              )}
                            </div>
                            <div className="ai-model-actions">
                              {!dedicated && (
                                <button
                                  type="button"
                                  className={`ai-mini-btn${isDefaultChat ? ' is-active' : ''}`}
                                  disabled={saving}
                                  onClick={() => { void handleSetDefault('chat', model.id); }}
                                >
                                  {isDefaultChat ? '默认对话 ✓' : '设默认对话'}
                                </button>
                              )}
                              <button
                                type="button"
                                className={`ai-mini-btn${isDefaultTrans ? ' is-active' : ''}`}
                                disabled={saving}
                                onClick={() => { void handleSetDefault('translation', model.id); }}
                              >
                                {isDefaultTrans ? '默认翻译 ✓' : '设默认翻译'}
                              </button>
                              <button
                                type="button"
                                className="ai-mini-btn"
                                disabled={testingModel !== null}
                                onClick={() => { void handleTestModel(model.id); }}
                              >
                                {isTestingThis ? '测试中…' : '测试'}
                              </button>
                              <button
                                type="button"
                                className="ai-mini-btn danger"
                                title="移除该模型"
                                aria-label={`移除模型 ${model.id}`}
                                onClick={() => removeModel(model.id)}
                              >
                                ×
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
