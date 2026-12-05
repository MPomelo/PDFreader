import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight16Regular, ChevronDown16Regular, Note20Regular, ScanText20Regular } from '@fluentui/react-icons';
import { aiClient } from '../ai/client';
import { ModelSelector, type ModelOption, type ModelSelectorGroup } from '../ai/ModelSelector';
import {
  isDedicatedTranslationProtocol,
  protocolRequiresModel,
  type AiProvider,
  type AiProvidersConfig,
} from '../ai/types';
import {
  api, connectionBlock, usesServiceLanguages, translationResponseMode, profileIsReady, RequestGate, StreamAccumulator, selectionIdentity, translationTarget,
  type ApiConfig, type ApiResult, type DisplayResult, type Profile, type Protocol, type SecretStatus,
} from './client';
import { APP_EVENTS, onAppEvent } from '../local/events';
import type { ReaderState } from '../reader/ReaderAdapter';
import { TranslationOutput, type ResultExpansion } from './TranslationOutput';
import { repository, cacheKey } from '../local/repository';
import { Disclosure } from '../ui/Disclosure';
import { WebTranslationMenu, copyAndOpenTranslator } from './WebTranslationMenu';
import type { WebTranslator } from './presets';

export type RememberedSelection = {
  documentId: string;
  text: string;
  raw: string;
  rects: ReaderState['selectionRects'];
  anchor?: string;
  page: number;
};

export type TranslationSnapshot = {
  result: DisplayResult | null;
  selection: RememberedSelection | null;
  lastAutomatic: string;
  expansion?: ResultExpansion;
};

export type TranslationExcerpt = { text: string; page: number };

function aiProviderToProfile(provider: AiProvider, modelId: string): Profile {
  const dedicatedProtocol: Protocol | undefined =
    provider.protocol === 'qwen-mt' ||
    provider.protocol === 'google-cloud' ||
    provider.protocol === 'azure' ||
    provider.protocol === 'deepl' ||
    provider.protocol === 'libretranslate' ||
    provider.protocol === 'anthropic'
      ? provider.protocol
      : undefined;
  return {
    id: provider.id,
    name: provider.name,
    provider: provider.presetId === 'deepseek' ? 'deepseek' : provider.presetId === 'mimo' ? 'mimo' : 'custom',
    baseUrl: provider.baseUrl,
    model: modelId,
    auth: provider.auth,
    presetId: provider.presetId,
    specialized: dedicatedProtocol
      ? {
          protocol: dedicatedProtocol,
          sourceLanguage: provider.specialized?.sourceLanguage,
          targetLanguage: provider.specialized?.targetLanguage,
          region: provider.specialized?.region,
        }
      : undefined,
  };
}

type Props = {
  sourceId: string;
  reader: ReaderState | null;
  documentKey: string;
  documentName: string;
  active: boolean;
  automatic: boolean;
  showMetadata?: boolean;
  showOriginal?: boolean;
  translateSignal?: number;
  translateExcerpt?: TranslationExcerpt;
  isSignalConsumed?: (count: number) => boolean;
  onSignalConsumed?: (count: number) => void;
  sourceClosed?: boolean;
  disabled: boolean;
  onSettings: (providerId?: string) => void;
  sourceControl?: ReactNode; temporarySource?: boolean; onLocate?: (page: number) => void;
  onNotes?: () => void; onOcr?: () => void;
  getSnapshot: (sourceId: string) => TranslationSnapshot | undefined;
  onSnapshotChange: (sourceId: string, snapshot: TranslationSnapshot) => void;
};

export function TranslationView({
  sourceId, reader, documentKey, documentName, active, automatic,
  showMetadata = false, showOriginal = false, translateSignal = 0, translateExcerpt,
  isSignalConsumed, onSignalConsumed, sourceClosed = false, disabled,
  onSettings, getSnapshot, onSnapshotChange, sourceControl, temporarySource, onLocate, onNotes, onOcr,
}: Props) {
  const [config, setConfig] = useState<ApiConfig | null>(null);
  const [aiConfig, setAiConfig] = useState<AiProvidersConfig | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const modelAnchorRef = useRef<HTMLDivElement>(null);
  const [loadError, setLoadError] = useState('');
  const [status, setStatus] = useState<SecretStatus>({ available: false, mode: 'missing' });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');

  const [result, setResult] = useState<DisplayResult | null>(() => getSnapshot(sourceId)?.result ?? null);
  const [live, setLive] = useState<DisplayResult | null>(null);
  const [savedSelection, setSavedSelection] = useState<RememberedSelection | null>(() => getSnapshot(sourceId)?.selection ?? null);
  const [resultExpansion, setResultExpansion] = useState<{ requestId: string; value: ResultExpansion } | null>(() => {
    const snapshot = getSnapshot(sourceId);
    return snapshot?.result && snapshot.expansion ? { requestId: snapshot.result.response.requestId, value: snapshot.expansion } : null;
  });

  const latestResult = useRef<DisplayResult | null>(result);
  const latestLive = useRef<DisplayResult | null>(null);
  const latestSelection = useRef<RememberedSelection | null>(savedSelection);
  const latestExpansion = useRef(resultExpansion);
  const lastAutomatic = useRef(getSnapshot(sourceId)?.lastAutomatic ?? '');
  const activeSourceId = useRef(sourceId);
  const snapshotCallbacks = useRef({ getSnapshot, onSnapshotChange, isSignalConsumed, onSignalConsumed });
  const gate = useRef(new RequestGate(api.cancel));
  const runLock = useRef(false);
  const statusRevision = useRef(0);
  const configRevision = useRef(0);
  const settingsRef = useRef('');
  const runRef = useRef<(retry?: DisplayResult, excerpt?: TranslationExcerpt) => Promise<void>>(async () => {});

  const activeAiSelection = useMemo(() => {
    if (!aiConfig) return null;
    if (aiConfig.defaultTranslation) {
      const p = aiConfig.providers.find(
        item => item.id === aiConfig.defaultTranslation?.providerId && item.enabled && item.protocol !== 'chatgpt-oauth',
      );
      if (p) {
        const modelId = protocolRequiresModel(p.protocol)
          ? aiConfig.defaultTranslation.modelId ||
            p.models.find(m => m.enabled && m.forTranslation)?.id ||
            p.models.find(m => m.enabled)?.id ||
            ''
          : '';
        return { provider: p, modelId };
      }
    }
    for (const p of aiConfig.providers) {
      if (!p.enabled || p.protocol === 'chatgpt-oauth') continue;
      if (!protocolRequiresModel(p.protocol)) return { provider: p, modelId: '' };
      const firstModel = p.models.find(m => m.enabled && m.forTranslation);
      if (firstModel) return { provider: p, modelId: firstModel.id };
    }
    return null;
  }, [aiConfig]);

  const translationModelGroups: ModelSelectorGroup[] = useMemo(() => {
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
      const options: ModelOption[] = p.models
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
      if (options.length > 0) {
        groups.push({
          providerId: p.id,
          providerName: p.name,
          protocol: p.protocol,
          options,
        });
      }
    }
    return groups;
  }, [aiConfig]);

  const activeAiProvider = activeAiSelection?.provider;
  const activeAiModelId = activeAiSelection?.modelId ?? '';
  const profile: Profile | undefined = useMemo(() => {
    if (activeAiProvider) return aiProviderToProfile(activeAiProvider, activeAiModelId);
    return config?.profiles.find(item => item.id === config.activeId);
  }, [activeAiProvider, activeAiModelId, config]);

  const currentConfig = config ? JSON.stringify([config, activeAiProvider?.id ?? '', activeAiModelId, activeAiProvider?.baseUrl ?? '', activeAiProvider?.auth ?? '', activeAiProvider?.streaming ?? true, activeAiProvider?.compatibility ?? null, activeAiProvider?.specialized ?? null]) : '';
  const serviceLanguages = usesServiceLanguages(profile);
  const canTranslate = profileIsReady(profile) && (profile?.auth === 'none' || status.available);
  const effectiveResponseMode = useMemo(() => {
    if (!config || !profile) return 'full' as const;
    if (activeAiProvider) {
      if (isDedicatedTranslationProtocol(activeAiProvider.protocol)) return 'full' as const;
      if (activeAiProvider.compatibility?.forceNonStreaming || !activeAiProvider.streaming) {
        return translationResponseMode({ ...config, streaming: false }, profile);
      }
    }
    return translationResponseMode(config, profile);
  }, [config, profile, activeAiProvider]);
  const documentId = reader?.documentId || '';

  // 纯派生当前有效选区：优先使用实时选区，点击侧栏按钮导致选区折叠时回退到该文档上次选区
  const liveSelection: RememberedSelection | null = reader?.selection
    ? {
        documentId,
        text: reader.selection,
        raw: reader.selectionRaw,
        rects: reader.selectionRects,
        anchor: reader.selectionAnchor,
        page: reader.selectionRects[0]?.page || reader.page,
      }
    : null;
  const effectiveSelection = liveSelection ?? (savedSelection?.documentId === documentId ? savedSelection : null);
  const text = effectiveSelection?.text || '';
  const selectedRaw = effectiveSelection?.raw || text;
  const selectedPage = effectiveSelection?.page || reader?.page || 0;
  const selectionKey = selectionIdentity(text, effectiveSelection?.rects || [], effectiveSelection?.anchor);

  const context = useRef({ sourceId, documentId, text, selectedRaw, selectedPage, rects: effectiveSelection?.rects || [], anchor: effectiveSelection?.anchor, selectionKey });

  function updateResult(value: DisplayResult | null, targetSourceId = activeSourceId.current) {
    latestResult.current = value;
    setResult(value);
    saveSnapshotFor(targetSourceId, value);
  }

  function updateLive(value: DisplayResult | null) {
    latestLive.current = value;
    setLive(value);
  }

  function saveSnapshotFor(targetSourceId: string, overrideResult?: DisplayResult | null) {
    const fallback = latestResult.current ?? (latestLive.current && latestLive.current.outcome !== 'streaming' ? latestLive.current : null);
    const persisted = overrideResult !== undefined ? overrideResult : fallback;
    const expansion = latestExpansion.current;
    snapshotCallbacks.current.onSnapshotChange(targetSourceId, {
      result: persisted,
      selection: latestSelection.current,
      lastAutomatic: lastAutomatic.current,
      expansion: persisted && expansion?.requestId === persisted.response.requestId ? expansion.value : undefined,
    });
  }

  // 在 commit 阶段同步 refs，避免 render 阶段写入 ref
  useLayoutEffect(() => {
    settingsRef.current = currentConfig;
    snapshotCallbacks.current = { getSnapshot, onSnapshotChange, isSignalConsumed, onSignalConsumed };
    context.current = {
      sourceId,
      documentId,
      text,
      selectedRaw,
      selectedPage,
      rects: effectiveSelection?.rects || [],
      anchor: effectiveSelection?.anchor,
      selectionKey,
    };
    if (liveSelection) latestSelection.current = liveSelection;
  });

  // 实时选区变化时持久化到当前文档快照
  useEffect(() => {
    if (!liveSelection) return;
    latestSelection.current = liveSelection;
    setSavedSelection(liveSelection);
    saveSnapshotFor(sourceId);
  }, [sourceId, documentId, liveSelection?.text, liveSelection?.raw, liveSelection?.anchor, liveSelection?.page]);

  // 切换来源文档时：保存旧文档中断快照并恢复目标文档快照
  useLayoutEffect(() => {
    const previousId = activeSourceId.current;
    if (previousId === sourceId) return;
    if (runLock.current || latestLive.current) {
      gate.current.invalidate();
      runLock.current = false;
      const stopped = latestLive.current
        ? { ...latestLive.current, outcome: latestLive.current.outcome === 'streaming' ? 'cancelled' as const : latestLive.current.outcome }
        : latestResult.current;
      saveSnapshotFor(previousId, stopped);
    } else {
      saveSnapshotFor(previousId);
    }
    activeSourceId.current = sourceId;
    const next = snapshotCallbacks.current.getSnapshot(sourceId);
    latestResult.current = next?.result ?? null;
    latestLive.current = null;
    latestSelection.current = next?.selection ?? null;
    latestExpansion.current = next?.result && next.expansion ? { requestId: next.result.response.requestId, value: next.expansion } : null;
    lastAutomatic.current = next?.lastAutomatic ?? '';
    setResult(next?.result ?? null);
    setLive(null);
    setSavedSelection(next?.selection ?? null);
    setResultExpansion(latestExpansion.current);
    setBusy('');
    setError('');
    setNotice('');
  }, [sourceId]);

  async function load() {
    const revision = ++configRevision.current;
    try {
      setLoadError('');
      const [loaded, loadedAi] = await Promise.all([
        api.load(),
        aiClient.loadConfig().catch(() => null),
      ]);
      if (revision === configRevision.current) {
        setConfig(loaded);
        setAiConfig(loadedAi);
      }
    } catch {
      if (revision === configRevision.current) setLoadError('无法读取 API 设置。请检查配置文件，原设置不会被覆盖。');
    }
  }

  useEffect(() => {
    if (api.desktop()) void load();
    const refresh = () => {
      gate.current.invalidate();
      runLock.current = false;
      setConfig(null);
      setBusy('');
      if (latestLive.current?.outcome === 'streaming') {
        const cancelled = { ...latestLive.current, outcome: 'cancelled' as const };
        updateLive(cancelled);
        saveSnapshotFor(activeSourceId.current, cancelled);
      }
      void load();
    };
    const stopApi = onAppEvent(APP_EVENTS.apiSettingsChanged, refresh);
    const stopAi = onAppEvent(APP_EVENTS.aiConfigChanged, refresh);
    return () => {
      stopApi();
      stopAi();
      if (latestLive.current?.outcome === 'streaming') {
        saveSnapshotFor(activeSourceId.current, { ...latestLive.current, outcome: 'cancelled' });
      }
      gate.current.invalidate();
      runLock.current = false;
      ++statusRevision.current;
      ++configRevision.current;
    };
  }, []);

  useEffect(() => {
    if (!modelPickerOpen) return;
    function dismissOutside(event: PointerEvent) {
      if (!modelAnchorRef.current?.contains(event.target as Node)) setModelPickerOpen(false);
    }
    document.addEventListener('pointerdown', dismissOutside);
    return () => document.removeEventListener('pointerdown', dismissOutside);
  }, [modelPickerOpen]);

  useEffect(() => {
    setStatus({ mode: 'missing', available: false });
    const revision = ++statusRevision.current;
    if (!profile || !api.desktop()) return;
    const statusPromise = activeAiProvider
      ? activeAiProvider.auth === 'none'
        ? Promise.resolve<SecretStatus>({ mode: 'missing', available: false })
        : aiClient.secretStatus(activeAiProvider.id)
      : api.status(profile.id);
    void statusPromise
      .then(value => { if (statusRevision.current === revision) setStatus(value); })
      .catch(() => { if (statusRevision.current === revision) setStatus({ mode: 'unavailable', available: false }); });
  }, [currentConfig]);

  async function handleQuickSelectTranslation(option: ModelOption) {
    setModelPickerOpen(false);
    setError('');
    try {
      const updated = await aiClient.setDefaults({
        defaultTranslation: { providerId: option.providerId, modelId: option.modelId },
      });
      setAiConfig(updated);
      setNotice(`已切换翻译引擎为「${option.providerName}${option.modelId ? ` · ${option.displayLabel}` : ''}」。`);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setNotice('已复制。');
      return true;
    } catch {
      setError('复制失败，请选择源码后手动复制。');
      return false;
    }
  }

  async function openWebTranslator(service: WebTranslator) {
    const selection = context.current.text;
    if (!selection.trim() || disabled || sourceClosed) return;
    setError('');
    setNotice('');
    try {
      await copyAndOpenTranslator(selection, service);
      setNotice('选区已复制，请在翻译网页粘贴。');
    } catch (reason) { setError(String(reason)); }
  }

  function cancel() {
    gate.current.invalidate();
    runLock.current = false;
    setBusy('');
    setNotice('已取消请求，保留的内容尚未完成。');
    if (latestLive.current) {
      const cancelled = { ...latestLive.current, outcome: 'cancelled' as const };
      updateLive(cancelled);
      saveSnapshotFor(activeSourceId.current, cancelled);
    }
  }

  async function run(retry?: DisplayResult, excerpt?: TranslationExcerpt) {
    if (!config || !profile || runLock.current) return;
    const blocked = connectionBlock(profile);
    if (blocked) { setError(blocked); return; }
    const source = { ...context.current };
    if (retry) {
      if (retry.response.documentId !== source.documentId) return;
      source.text = retry.original;
    }
    if (excerpt) {
      source.text = source.selectedRaw = excerpt.text;
      source.selectedPage = excerpt.page;
      source.rects = [];
      source.anchor = 'ocr:' + excerpt.page;
    }
    if (!source.text.trim()) return;
    const configSnapshot = settingsRef.current;
    const id = crypto.randomUUID();
    const generation = gate.current.begin(id);
    runLock.current = true;
    setBusy('translate');
    setError('');
    setNotice('');
    latestResult.current = null;
    setResult(null);
    updateLive(null);
    const metadata = {
      original: source.text,
      originalRaw: retry?.originalRaw || source.selectedRaw || source.text,
      page: retry?.page || source.selectedPage,
      test: false,
      service: profile.name,
      domain: serviceLanguages ? '' : config.prompt,
      language: translationTarget(config, profile),
    };
    const request = {
      requestId: id,
      documentId: source.documentId,
      profileId: profile.id,
      aiProviderId: activeAiProvider?.id,
      aiModelId: activeAiProvider ? activeAiModelId : undefined,
      kind: 'translate' as const,
      text: source.text,
    };
    try {
      let response: ApiResult;
      const key = documentKey && !retry ? await cacheKey(documentKey, source.text, source.rects, config, profile, source.anchor) : '';
      if (!gate.current.accepts(generation, id)) return;
      if (key) {
        const cached = await repository.cached(documentKey, key).catch(() => null);
        if (!gate.current.accepts(generation, id)) return;
        if (cached) {
          updateResult({ ...metadata, cached: true, outcome: 'complete', response: { ...cached, requestId: id, documentId: source.documentId } }, source.sourceId);
          updateLive(null);
          return;
        }
      }
      if (effectiveResponseMode === 'stream') {
        const accumulator = new StreamAccumulator();
        updateLive({
          ...metadata,
          outcome: 'streaming',
          response: { requestId: id, documentId: source.documentId, text: '', reasoning: '', model: profile.model, elapsedMs: 0, usage: null, models: [] },
        });
        response = await api.stream(request, chunk => {
          if (!gate.current.accepts(generation, id) || chunk.requestId !== id || chunk.documentId !== source.documentId
            || context.current.documentId !== source.documentId || settingsRef.current !== configSnapshot) return;
          try {
            if (accumulator.push(chunk)) {
              updateLive({
                ...metadata,
                outcome: 'streaming',
                response: { requestId: id, documentId: source.documentId, text: accumulator.text, reasoning: accumulator.reasoning, model: profile.model, elapsedMs: 0, usage: null, models: [] },
              });
            }
          } catch (error) {
            gate.current.invalidate();
            runLock.current = false;
            setBusy('');
            setError(String(error));
            if (latestLive.current) {
              const failed = { ...latestLive.current, outcome: 'error' as const };
              updateLive(failed);
              saveSnapshotFor(source.sourceId, failed);
            }
          }
        }, activeAiProvider ? undefined : profile);
      } else {
        response = await api.request(request, activeAiProvider ? undefined : profile);
      }
      if (!gate.current.accepts(generation, id) || settingsRef.current !== configSnapshot
        || context.current.documentId !== source.documentId || response.requestId !== id || response.documentId !== source.documentId) return;
      updateResult({ response, ...metadata, outcome: 'complete' }, source.sourceId);
      updateLive(null);
      if (key) {
        void repository.cache(documentKey, key, response).catch(() => setNotice('译文已完成，但本地缓存未保存；请查看本地数据提示。'));
      }
    } catch (error) {
      if (gate.current.accepts(generation, id)) {
        setError(String(error));
        if (latestLive.current) {
          const failed = { ...latestLive.current, outcome: 'error' as const };
          updateLive(failed);
          saveSnapshotFor(source.sourceId, failed);
        }
      }
    } finally {
      if (gate.current.accepts(generation, id)) {
        gate.current.finish(generation, id);
        runLock.current = false;
        setBusy('');
      }
    }
  }

  useLayoutEffect(() => {
    runRef.current = run;
  });

  useEffect(() => {
    if (sourceClosed && runLock.current) cancel();
  }, [sourceClosed]);

  useEffect(() => {
    if (!automatic) lastAutomatic.current = '';
  }, [automatic]);

  useEffect(() => {
    if (!translateSignal || disabled || !config || !profile) return;
    if (snapshotCallbacks.current.isSignalConsumed?.(translateSignal)) return;
    snapshotCallbacks.current.onSignalConsumed?.(translateSignal);
    if (runLock.current) cancel();
    void runRef.current(undefined, translateExcerpt);
  }, [translateSignal, translateExcerpt, disabled, config, profile]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.key !== 'Enter' || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable=true]')) return;
      if (active && context.current.text && !disabled) {
        event.preventDefault();
        void runRef.current();
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [disabled, active]);

  useEffect(() => {
    if (!active || !automatic || !api.desktop() || !config || !profile || disabled || !selectionKey || !canTranslate) return;
    const signature = JSON.stringify([documentId, selectionKey, currentConfig]);
    if (signature === lastAutomatic.current) return;
    const timer = setTimeout(() => {
      if (!runLock.current) {
        lastAutomatic.current = signature;
        saveSnapshotFor(activeSourceId.current);
        void runRef.current();
      }
    }, 700);
    return () => clearTimeout(timer);
  }, [active, automatic, documentId, selectionKey, currentConfig, disabled, canTranslate, busy]);

  const displayed = result || live;

  async function saveAsNote() {
    if (!displayed || displayed.outcome !== 'complete' || displayed.test || !documentKey || !config) return;
    try {
      await repository.saveNote({
        id: crypto.randomUUID(),
        fingerprint: documentKey,
        name: documentName,
        page: displayed.page || 1,
        original: displayed.original,
        originalRaw: displayed.originalRaw,
        markdown: displayed.response.text,
        outputFormat: displayed.response.outputFormat,
        model: displayed.response.model,
        service: displayed.service,
        domain: displayed.domain ?? config.prompt,
        language: displayed.language || config.targetLanguage,
        time: new Date().toISOString(),
      });
      setNotice('笔记已保存');
    } catch (error) {
      setError(String(error));
    }
  }

  const quickModelLabel = activeAiProvider
    ? `${activeAiProvider.name}${activeAiModelId ? ` · ${activeAiModelId}` : ''}`
    : profile?.name || '选择翻译模型';

  return <aside className="translation" aria-label="翻译面板">
    <div className="feature-toolbar translation-header">
      <button className="translation-locate" type="button" disabled={!onLocate}
        title={documentName} onClick={() => onLocate?.(displayed?.page || selectedPage)}>
        <ArrowUpRight16Regular /><span>{temporarySource ? '本次来自：' : ''}{documentName}</span><small>第 {displayed?.page || selectedPage} 页</small>
      </button>
      {sourceControl}
      {api.desktop() && aiConfig && (
        <div className="translation-model-anchor" ref={modelAnchorRef}>
          <button
            type="button"
            className="translation-model-trigger"
            aria-label="切换翻译引擎或模型"
            aria-expanded={modelPickerOpen}
            title={`当前翻译：${quickModelLabel}`}
            disabled={!!busy}
            onClick={() => setModelPickerOpen(open => !open)}
          >
            <span>{quickModelLabel}</span>
            <ChevronDown16Regular />
          </button>
          {modelPickerOpen && (
            <div className="translation-model-popover">
              <ModelSelector
                groups={translationModelGroups}
                selectedProviderId={activeAiProvider?.id ?? ''}
                selectedModelId={activeAiModelId}
                searchPlaceholder="搜索翻译模型或引擎…"
                onSelect={option => { void handleQuickSelectTranslation(option); }}
                onManage={pid => {
                  setModelPickerOpen(false);
                  onSettings(pid);
                }}
                onClose={() => setModelPickerOpen(false)}
              />
            </div>
          )}
        </div>
      )}
      {!!text && <WebTranslationMenu disabled={disabled || sourceClosed} onOpen={service => void openWebTranslator(service)} />}
      {onNotes && <button type="button" title="翻译笔记" aria-label="翻译笔记" onClick={onNotes}><Note20Regular /></button>}
    </div>
    {sourceClosed && <p className="translation-source-status" role="status">来源文档已关闭，已保留上次译文结果。</p>}
    {loadError ? <p className="panel-error" role="alert">{loadError}</p>
      : !api.desktop() ? <p className="hint">在桌面版设置中配置翻译服务。</p>
      : !config ? <p className="hint">正在读取设置…</p>
      : !profile ? <div><p className="hint">尚未选择应用内翻译服务。</p><button type="button" onClick={() => onSettings()}>配置翻译服务</button></div>
      : <>
        {!displayed && <>
          {text ? <>
            <Disclosure className="selection-preview" label={`已选 ${text.length} 字 · 第 ${selectedPage} 页`}>
              <p className="selection">{text}</p>
            </Disclosure>
            <button className="primary translate-primary"
              disabled={disabled || !!busy || !canTranslate}
              onMouseDown={event => event.preventDefault()}
              onClick={() => void run()}>翻译选区</button>
            {!canTranslate && <button className="muted" onClick={() => onSettings(activeAiProvider?.id)}>配置翻译服务</button>}
          </> : <div className="translation-empty">
            <p>{reader?.pageHasText === false ? '此页暂无可提取文字' : '选择文字，开始翻译'}</p>
            {reader?.pageHasText === false && onOcr ? <button className="btn-soft" onClick={onOcr}>
              <ScanText20Regular />离线识别本页</button> : <span>Ctrl + Shift + Enter</span>}
          </div>}
        </>}
        {displayed && !!text && displayed.originalRaw !== selectedRaw && <button className="translate-primary"
          disabled={disabled || !!busy || !canTranslate}
          onMouseDown={event => event.preventDefault()}
          onClick={() => { void run(); }}>翻译当前选区</button>}
        {!!busy && <div className="request-actions"><span role="status">翻译中</span><button className="btn-soft" onClick={cancel}>停止</button></div>}
      </>}
    {displayed && <TranslationOutput key={displayed.response.requestId} result={displayed} copy={copy}
      showMetadata={showMetadata} showOriginal={showOriginal}
      expansion={resultExpansion?.requestId === displayed.response.requestId ? resultExpansion.value : undefined}
      onExpansionChange={value => {
        latestExpansion.current = { requestId: displayed.response.requestId, value };
        setResultExpansion(latestExpansion.current);
        saveSnapshotFor(sourceId);
      }}
      saveNote={documentKey && config ? () => { void saveAsNote(); } : undefined}
      retry={() => { void run(displayed); }}
      disabled={disabled || !!busy || !canTranslate} />}
    {error && <div className="panel-error" role="alert">
      <p style={{ margin: 0 }}>{error}</p>
      <button type="button" className="btn-secondary" style={{ marginTop: 6 }} onClick={() => onSettings(activeAiProvider?.id)}>检查服务配置</button>
    </div>}
    {notice && <p className="translation-notice" role="status">{notice}</p>}
  </aside>;
}
