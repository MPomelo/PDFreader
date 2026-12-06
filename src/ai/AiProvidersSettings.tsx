import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { ArrowSync16Regular, Delete16Regular, Play16Regular } from '@fluentui/react-icons';
import { aiClient } from './client';
import { createProviderFromPreset, type AiProviderPreset } from './presets';
import {
  CHATGPT_OAUTH_PROVIDER_ID, isDedicatedTranslationProtocol, protocolRequiresModel,
  type AiModelEntry, type AiProvider, type AiProvidersConfig, type AiProviderTestResult, type SecretStatus,
} from './types';
import { AiProviderPresetsDialog } from './AiProviderPresetsDialog';
import { ProviderConnectionCard } from './ProviderConnectionCard';
import { ProviderModelListCard } from './ProviderModelListCard';
import { ProviderSidebar } from './ProviderSidebar';
import { ChatGptSettings } from '../chat/ChatGptSettings';
import './ai-settings.css';

const REASONING_MODEL_HINT = /(?:reasoner|deepseek-r1|\bo1\b|\bo3\b|\bo4\b|qwq|thinking)/i;
const snapshot = (p: AiProvider | null) => (p ? JSON.stringify(p) : '');

export function AiProvidersSettings({ initialProviderId, onDirtyChange }: {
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
  const initialProviderIdRef = useRef(initialProviderId);
  initialProviderIdRef.current = initialProviderId;
  const appliedInitialIdRef = useRef<string | undefined>(undefined);

  const savedProvider = useMemo(() => config?.providers.find(i => i.id === selectedId) ?? null, [config, selectedId]);
  const dirty = useMemo(() => Boolean(draft && (isNewDraft || keyFilled || snapshot(draft) !== snapshot(savedProvider))), [draft, isNewDraft, keyFilled, savedProvider]);

  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const clearKeyInput = useCallback(() => {
    if (keyInputRef.current) keyInputRef.current.value = '';
    setKeyFilled(false);
    setKeyFocused(false);
  }, []);

  const activateDraft = useCallback((provider: AiProvider, isNew: boolean) => {
    setSelectedId(provider.id);
    setDraft(isNew ? provider : structuredClone(provider));
    setIsNewDraft(isNew);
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
  }, [clearKeyInput]);

  const refreshSecretStatuses = useCallback(async (providers: AiProvider[]) => {
    const entries = await Promise.all(providers.map(async item => {
      if (item.auth === 'none' || item.protocol === 'chatgpt-oauth') return [item.id, { mode: 'missing', available: false } as SecretStatus] as const;
      try { return [item.id, await aiClient.secretStatus(item.id)] as const; }
      catch { return [item.id, { mode: 'unavailable', available: false } as SecretStatus] as const; }
    }));
    setSecretStatuses(Object.fromEntries(entries));
  }, []);

  const loadConfig = useCallback(async () => {
    if (!isTauri()) return;
    setLoadError('');
    try {
      const loaded = await aiClient.loadConfig();
      setConfig(loaded);
      void refreshSecretStatuses(loaded.providers);
      const initId = initialProviderIdRef.current;
      appliedInitialIdRef.current = initId;
      const preferred = (initId && loaded.providers.find(p => p.id === initId))
        || (loaded.defaultChat && loaded.providers.find(p => p.id === loaded.defaultChat?.providerId))
        || loaded.providers[0];
      if (preferred) activateDraft(preferred, false);
    } catch (reason) { setLoadError(String(reason)); }
  }, [refreshSecretStatuses, activateDraft]);

  useEffect(() => { void loadConfig(); }, [loadConfig]);

  useEffect(() => {
    if (!initialProviderId) { appliedInitialIdRef.current = undefined; return; }
    if (!config || appliedInitialIdRef.current === initialProviderId) return;
    appliedInitialIdRef.current = initialProviderId;
    const target = config.providers.find(p => p.id === initialProviderId);
    if (target && target.id !== selectedId && !dirty) activateDraft(target, false);
  }, [initialProviderId, config, selectedId, dirty, activateDraft]);

  function clearFeedback() { setError(''); setNotice(''); }
  function updateDraft(patch: Partial<AiProvider>) { setDraft(p => (p ? { ...p, ...patch } : p)); clearFeedback(); }
  function updateCompatibility(patch: Partial<NonNullable<AiProvider['compatibility']>>) {
    setDraft(p => (p ? { ...p, compatibility: { ...p.compatibility, ...patch } } : p)); clearFeedback();
  }
  function updateSpecialized(patch: Partial<NonNullable<AiProvider['specialized']>>) {
    setDraft(p => (p ? { ...p, specialized: { ...p.specialized, ...patch } } : p)); clearFeedback();
  }

  async function runSaving<T>(work: () => Promise<T>): Promise<T | null> {
    if (saving) return null;
    setSaving(true); clearFeedback();
    try { return await work(); }
    catch (reason) { setError(String(reason)); return null; }
    finally { setSaving(false); }
  }

  function requestSelectProvider(id: string) {
    if (!config || (id === selectedId && !showPresets)) return;
    if (dirty) { setPendingSwitchId(id); return; }
    const target = config.providers.find(p => p.id === id);
    if (target) activateDraft(target, false);
  }

  function confirmSwitchDiscard() {
    const target = config?.providers.find(p => p.id === pendingSwitchId);
    setPendingSwitchId(null);
    if (target) activateDraft(target, false);
  }

  async function saveCurrentProvider(overrideDraft?: AiProvider): Promise<AiProvidersConfig | null> {
    const target = overrideDraft ?? draft;
    if (!target) return null;
    const trimmedKey = keyInputRef.current?.value.trim() ?? '';
    const credential = target.auth !== 'none' && target.protocol !== 'chatgpt-oauth' && trimmedKey ? { key: trimmedKey, sessionOnly } : null;
    return runSaving(async () => {
      const result = await aiClient.saveProvider(target, credential);
      setConfig(result.config);
      setSecretStatuses(prev => ({ ...prev, [target.id]: result.secretStatus }));
      const persisted = result.config.providers.find(p => p.id === target.id) ?? target;
      setDraft(structuredClone(persisted));
      setSelectedId(persisted.id);
      setIsNewDraft(false);
      clearKeyInput();
      if (result.warning) setError(result.warning);
      else setNotice(credential ? '已保存服务配置与 API 密钥。' : '已保存服务配置与模型设置。');
      return result.config;
    });
  }

  async function handleDeleteProvider() {
    if (!draft) return;
    if (isNewDraft) {
      const fallback = config?.providers[0];
      if (fallback) activateDraft(fallback, false);
      return;
    }
    await runSaving(async () => {
      const result = await aiClient.deleteProvider(draft.id);
      setConfig(result.config);
      setConfirmDelete(false);
      const next = result.config.providers[0];
      if (next) activateDraft(next, false); else setDraft(null);
      if (result.warning) setError(result.warning); else setNotice('已删除服务配置。');
    });
  }

  async function handleDeleteSecret() {
    if (!draft || isNewDraft) return;
    await runSaving(async () => {
      const status = await aiClient.deleteSecret(draft.id);
      setSecretStatuses(prev => ({ ...prev, [draft.id]: status }));
      clearKeyInput();
      setNotice('已删除此服务的 API 密钥。');
    });
  }

  async function handleFetchModels() {
    if (!draft || fetchingModels) return;
    setFetchingModels(true); clearFeedback();
    try {
      const fetched = await aiClient.fetchModels(draft.id, { draftProvider: draft, draftKey: keyInputRef.current?.value.trim() || undefined });
      if (!fetched.length) { setNotice('服务端返回了空模型列表，可直接在下方手动添加模型。'); return; }
      const dedicated = isDedicatedTranslationProtocol(draft.protocol);
      let addedCount = 0;
      setDraft(prev => {
        if (!prev) return prev;
        const existingIds = new Set(prev.models.map(m => m.id));
        const wasEmpty = prev.models.length === 0;
        const merged = [...prev.models];
        for (const id of fetched) {
          if (existingIds.has(id)) continue;
          addedCount++;
          merged.push({ id, enabled: wasEmpty && merged.length === 0, forChat: !dedicated, forTranslation: true, reasoning: REASONING_MODEL_HINT.test(id) ? true : undefined });
        }
        return { ...prev, models: merged };
      });
      setNotice(addedCount > 0 ? `已拉取 ${fetched.length} 个模型（新增 ${addedCount} 个），勾选常用模型后点击「保存配置」持久化。` : `已拉取 ${fetched.length} 个模型，全部已在列表中。`);
    } catch (reason) { setError(String(reason)); } finally { setFetchingModels(false); }
  }

  async function handleTestModel(explicitModelId?: string, explicitMode?: 'chat' | 'translation') {
    if (!draft || testingModel !== null) return;
    const targetModel = explicitModelId || draft.models.find(m => m.enabled)?.id || draft.models[0]?.id || '';
    const mode = explicitMode ?? (isDedicatedTranslationProtocol(draft.protocol) ? 'translation' : testMode);
    setTestingModel(targetModel || '__service__');
    setTestResult(null); clearFeedback();
    try {
      setTestResult(await aiClient.testProvider(draft.id, {
        modelId: targetModel || undefined, mode, draftProvider: draft, draftKey: keyInputRef.current?.value.trim() || undefined,
      }));
    } catch (reason) { setError(String(reason)); } finally { setTestingModel(null); }
  }

  function handleAddManualModel() {
    if (!draft) return;
    const id = manualModelInput.trim();
    if (!id) return;
    const dedicated = isDedicatedTranslationProtocol(draft.protocol);
    setDraft(prev => {
      if (!prev) return prev;
      return prev.models.some(m => m.id === id)
        ? { ...prev, models: prev.models.map(m => (m.id === id ? { ...m, enabled: true } : m)) }
        : { ...prev, models: [{ id, enabled: true, forChat: !dedicated, forTranslation: true, reasoning: REASONING_MODEL_HINT.test(id) ? true : undefined }, ...prev.models] };
    });
    setManualModelInput('');
    setNotice(`已添加模型 ${id}，记得点击「保存配置」。`);
  }

  const updateModel = (modelId: string, patch: Partial<AiModelEntry>) =>
    setDraft(p => (p ? { ...p, models: p.models.map(m => (m.id === modelId ? { ...m, ...patch } : m)) } : p));
  const removeModel = (modelId: string) =>
    setDraft(p => (p ? { ...p, models: p.models.filter(m => m.id !== modelId) } : p));

  async function handleSetDefault(kind: 'chat' | 'translation', modelId: string) {
    if (!draft || saving) return;
    let nextDraft = draft;
    if (modelId && draft.models.some(m => m.id === modelId)) {
      nextDraft = {
        ...draft, enabled: true,
        models: draft.models.map(m => (m.id === modelId ? { ...m, enabled: true, forChat: kind === 'chat' ? true : m.forChat, forTranslation: kind === 'translation' ? true : m.forTranslation } : m)),
      };
    }
    if ((dirty || nextDraft !== draft) && !(await saveCurrentProvider(nextDraft))) return;
    await runSaving(async () => {
      const updated = await aiClient.setDefaults(kind === 'chat' ? { defaultChat: { providerId: draft.id, modelId } } : { defaultTranslation: { providerId: draft.id, modelId } });
      setConfig(updated);
      setNotice(`已将「${draft.name}${modelId ? ` · ${modelId}` : ''}」设为默认${kind === 'chat' ? '对话模型' : '翻译服务'}。`);
    });
  }

  async function handleChatGptModelChange(slug: string) {
    if (!config || !slug || (config.defaultChat?.providerId === CHATGPT_OAUTH_PROVIDER_ID && config.defaultChat.modelId === slug)) return;
    try { setConfig(await aiClient.setDefaults({ defaultChat: { providerId: CHATGPT_OAUTH_PROVIDER_ID, modelId: slug } })); }
    catch (reason) { setError(String(reason)); }
  }

  const sidebarGroups = useMemo(() => {
    const q = sidebarQuery.trim().toLowerCase();
    const filtered = (config?.providers ?? []).filter(p => !q || p.name.toLowerCase().includes(q) || p.baseUrl.toLowerCase().includes(q) || p.models.some(m => m.id.toLowerCase().includes(q)));
    const isRegularLlm = (p: AiProvider) => p.protocol !== 'chatgpt-oauth' && !isDedicatedTranslationProtocol(p.protocol);
    return {
      enabledLlm: filtered.filter(p => p.enabled && isRegularLlm(p)),
      chatgpt: filtered.filter(p => p.protocol === 'chatgpt-oauth'),
      dedicated: filtered.filter(p => isDedicatedTranslationProtocol(p.protocol)),
      disabledLlm: filtered.filter(p => !p.enabled && isRegularLlm(p)),
    };
  }, [config, sidebarQuery]);

  const visibleModels = useMemo(() => {
    if (!draft) return [];
    const q = modelQuery.trim().toLowerCase();
    return draft.models
      .filter(m => (!onlyEnabledModels || m.enabled) && (!q || m.id.toLowerCase().includes(q) || (m.label?.toLowerCase().includes(q) ?? false)))
      .sort((a, b) => Number(b.enabled) - Number(a.enabled));
  }, [draft, modelQuery, onlyEnabledModels]);

  if (!isTauri()) return <p className="muted">请在 Windows 桌面应用中配置 AI 服务与密钥。</p>;
  if (loadError) return <div><p className="ai-test-error" role="alert">{loadError}</p><button type="button" className="btn-secondary" onClick={() => { void loadConfig(); }}>重新加载配置</button></div>;
  if (!config) return <p className="muted" role="status">正在加载 AI 服务与模型配置…</p>;

  const currentSecretStatus = draft ? secretStatuses[draft.id] : undefined;
  const hasSavedKey = !isNewDraft && !!currentSecretStatus?.available;
  const dedicated = draft ? isDedicatedTranslationProtocol(draft.protocol) : false;
  const needsModel = draft ? protocolRequiresModel(draft.protocol) : false;
  const enabledModelCount = draft ? draft.models.filter(m => m.enabled).length : 0;
  const isChatGptDefault = config.defaultChat?.providerId === CHATGPT_OAUTH_PROVIDER_ID;

  return (
    <div className="ai-providers-shell">
      <ProviderSidebar
        sidebarQuery={sidebarQuery} onQueryChange={setSidebarQuery} sidebarGroups={sidebarGroups}
        secretStatuses={secretStatuses} showPresets={showPresets} selectedId={selectedId}
        saving={saving} providerCount={config.providers.length} onSelectProvider={requestSelectProvider}
        onRequestAdd={() => {
          if (dirty) { setError('请先保存当前服务的更改，或放弃后再添加新服务。'); return; }
          setShowPresets(true); clearFeedback();
        }}
      />

      {showPresets ? (
        <AiProviderPresetsDialog disabled={saving} onSelect={(preset: AiProviderPreset) => activateDraft(createProviderFromPreset(preset), true)} onBack={() => setShowPresets(false)} />
      ) : !draft ? (
        <div className="ai-providers-detail"><p className="muted">请从左侧选择一个 AI 服务，或点击「添加服务」新增配置。</p></div>
      ) : (
        <div className="ai-providers-detail">
          {pendingSwitchId && (
            <div className="ai-inline-confirm" role="alert">
              <p>当前服务有未保存的更改，切换将丢失草稿。</p>
              <button type="button" className="btn-secondary" onClick={() => setPendingSwitchId(null)}>留在此页</button>
              <button type="button" className="btn-danger" onClick={confirmSwitchDiscard}>放弃并切换</button>
            </div>
          )}

          {draft.protocol === 'chatgpt-oauth' ? (
            <>
              <div className="ai-detail-header">
                <h2 className="ai-detail-header-title">ChatGPT 订阅</h2>
                <button type="button" className={isChatGptDefault ? 'ai-mini-btn is-active' : 'btn-secondary'} disabled={saving}
                  onClick={() => { void handleSetDefault('chat', isChatGptDefault ? config.defaultChat!.modelId : ''); }}>
                  {isChatGptDefault ? '当前默认对话服务 ✓' : '设为默认对话服务'}
                </button>
              </div>
              <div className="ai-card">
                <ChatGptSettings model={isChatGptDefault ? config.defaultChat!.modelId : ''} onModel={slug => { void handleChatGptModelChange(slug); }} />
              </div>
              {error && <p className="ai-test-error" role="alert">{error}</p>}
              {notice && <p className="muted" role="status">{notice}</p>}
            </>
          ) : (
            <>
              <div className="ai-detail-header">
                <input className="ai-detail-name-input" aria-label="服务名称" value={draft.name} maxLength={120} disabled={saving}
                  onChange={e => updateDraft({ name: e.target.value })} />
                <label className="ai-detail-toggle">
                  <input type="checkbox" checked={draft.enabled} disabled={saving} onChange={e => updateDraft({ enabled: e.target.checked })} />
                  启用
                </label>
                <button type="button" className="btn-danger" disabled={saving} onClick={() => { if (isNewDraft) void handleDeleteProvider(); else setConfirmDelete(true); }}>
                  <Delete16Regular /> {isNewDraft ? '取消新建' : '删除'}
                </button>
              </div>

              {confirmDelete && (
                <div className="ai-inline-confirm" role="alert">
                  <p>确认删除「{draft.name}」及其保存的 API 密钥？</p>
                  <button type="button" className="btn-secondary" onClick={() => setConfirmDelete(false)}>取消</button>
                  <button type="button" className="btn-danger" disabled={saving} onClick={() => { void handleDeleteProvider(); }}>确认删除</button>
                </div>
              )}

              <ProviderConnectionCard
                draft={draft} dedicated={dedicated} saving={saving} hasSavedKey={hasSavedKey} currentSecretStatus={currentSecretStatus}
                keyInputRef={keyInputRef} keyFocused={keyFocused} sessionOnly={sessionOnly}
                onUpdateDraft={updateDraft} onUpdateCompatibility={updateCompatibility} onUpdateSpecialized={updateSpecialized}
                onDeleteSecret={() => { void handleDeleteSecret(); }} onKeyFocusChange={setKeyFocused}
                onKeyInputChange={filled => { setKeyFilled(filled); clearFeedback(); }} onSessionOnlyChange={setSessionOnly}
              />

              <div className="ai-action-bar">
                <button type="button" className="btn-primary" disabled={saving || (!dirty && !isNewDraft)} onClick={() => { void saveCurrentProvider(); }}>
                  {saving ? '保存中…' : '保存配置'}
                </button>
                {needsModel && (
                  <button type="button" className="btn-secondary" disabled={saving || fetchingModels || !draft.baseUrl.trim()} onClick={() => { void handleFetchModels(); }}>
                    <ArrowSync16Regular /> {fetchingModels ? '拉取中…' : '拉取模型列表'}
                  </button>
                )}
                {!dedicated && (
                  <select aria-label="连通性测试模式" value={testMode} disabled={testingModel !== null}
                    onChange={e => setTestMode(e.target.value as 'chat' | 'translation')} style={{ padding: '5px 8px', borderRadius: 6 }}>
                    <option value="chat">按对话链路测试</option>
                    <option value="translation">按翻译链路测试</option>
                  </select>
                )}
                <button type="button" className="btn-secondary" disabled={saving || testingModel !== null || !draft.baseUrl.trim()} onClick={() => { void handleTestModel(); }}>
                  <Play16Regular /> {testingModel !== null ? '测试中…' : '连通性测试'}
                </button>
                {!needsModel && (
                  <button type="button" className={config.defaultTranslation?.providerId === draft.id ? 'ai-mini-btn is-active' : 'btn-secondary'}
                    disabled={saving} onClick={() => { void handleSetDefault('translation', ''); }}>
                    {config.defaultTranslation?.providerId === draft.id ? '默认翻译服务 ✓' : '设为默认翻译'}
                  </button>
                )}
                <span className="ai-action-bar-spacer" />
                {dirty && <span className="settings-dirty"><i className="dirty-dot" />有未保存更改</span>}
              </div>

              {testResult && (
                <div className="ai-test-result" role="status">
                  连通性测试通过 · 模式：{testResult.mode === 'chat' ? '对话' : '翻译'}（{testResult.streaming ? '流式' : '完整响应'}）
                  {testResult.model ? ` · 模型：${testResult.model}` : ''} · 耗时 {testResult.elapsedMs} ms
                </div>
              )}
              {error && <div className="ai-test-error" role="alert">{error}</div>}
              {notice && <p className="muted" role="status" style={{ marginBottom: 12 }}>{notice}</p>}

              {needsModel && (
                <ProviderModelListCard
                  config={config} draft={draft} dedicated={dedicated} enabledModelCount={enabledModelCount}
                  visibleModels={visibleModels} modelQuery={modelQuery} onModelQueryChange={setModelQuery}
                  manualModelInput={manualModelInput} onManualModelInputChange={setManualModelInput}
                  onlyEnabledModels={onlyEnabledModels} onOnlyEnabledModelsChange={setOnlyEnabledModels}
                  saving={saving} testingModel={testingModel} onAddManualModel={handleAddManualModel}
                  onUpdateModel={updateModel} onRemoveModel={removeModel}
                  onSetDefault={(slot, modelId) => { void handleSetDefault(slot, modelId); }}
                  onTestModel={modelId => { void handleTestModel(modelId); }}
                />
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
