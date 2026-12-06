import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { aiClient } from '../ai/client';
import type { ModelOption } from '../ai/ModelSelector';
import {
  CHATGPT_OAUTH_PROVIDER_ID,
  isDedicatedTranslationProtocol,
  type AiProtocol,
  type AiProvider,
  type AiProvidersConfig,
} from '../ai/types';
import { buildChatModelGroups } from '../ai/useAiProvidersConfig';
import { APP_EVENTS, onAppEvent } from '../local/events';
import { downloadBlob } from '../ui/format';
import { useOutsideDismiss } from '../ui/useOutsideDismiss';
import { ChatComposer, type ChatPickerMode } from './ChatComposer';
import { ChatHeader } from './ChatHeader';
import { ChatMessageList } from './ChatMessageList';
import {
  availableReasoningEfforts,
  type ReasoningEffortSetting,
} from './reasoning';
import {
  activeAccount,
  openChatGptUsage,
  readChatGptModels,
  readChatGptStatus,
  selectChatGptModel,
  type ChatGptCatalog,
} from './chatgpt';
import { materialLimit, otherRouteTurns, planChatContext, routeKey } from './context';
import { chatHistory } from './history';
import {
  defaultChat,
  materialMarker,
  turnProviderName,
  type ChatCommand,
  type ConversationSummary,
  type Material,
  type MaterialMode,
  type MaterialSource,
  type Provider,
  type Turn,
} from './model';
import './chat.css';

export type { Material } from './model';
type Chunk = { requestId: string; sessionId: string; sequence: number; text: string; reasoning?: string };
type Result = { text: string; reasoning?: string; model: string; usage: Record<string, number> | null };
type DocumentChoice = { id: string; name: string; kind: string };
export type StopChat = (closing?: boolean) => Promise<void>;

function protocolToLegacyProvider(protocol: AiProtocol): Provider {
  switch (protocol) {
    case 'chatgpt-oauth':
      return 'chatgpt';
    case 'openai-responses':
      return 'openai';
    case 'anthropic':
      return 'anthropic';
    case 'ollama':
      return 'ollama';
    default:
      return 'compatible';
  }
}

function markdownExport(turns: Turn[]) {
  // 导出 Markdown 仅包含正式正文与引用资料，不混入思考过程 reasoning。
  return (
    '# PDFreader 对话\n\n' +
    turns
      .map(turn => {
        const sources = turn.materials
          .map(
            item =>
              `- ${materialMarker(item)} · ${item.name.replace(/[\r\n]/g, ' ')}${
                item.page ? ' · 第 ' + item.page + ' 页' : item.line ? ' · 第 ' + item.line + ' 行' : ''
              }\n\n${item.text
                .split('\n')
                .map(line => '> ' + line)
                .join('\n')}`,
          )
          .join('\n\n');
        return `## 问题\n\n${turn.prompt}\n\n${sources}\n\n## ${turnProviderName(turn)} · ${turn.model}\n\n${turn.text}`;
      })
      .join('\n\n---\n\n')
  );
}

export function ChatPane({
  id,
  visible,
  incoming,
  onReceive,
  onTemporary,
  documents,
  getMaterial,
  onLocate,
  onOpenHistory,
  onDeleteHistory,
  onNew,
  onSettings,
  clearRevision,
  stopRegistration,
}: {
  id: string;
  visible: boolean;
  incoming?: Material[];
  onReceive: () => void;
  onTemporary: (temporary: boolean) => void;
  documents: DocumentChoice[];
  getMaterial: (id: string, mode: MaterialMode) => Promise<Material>;
  onLocate: (id: string, material: Material, remember: (source: MaterialSource) => void) => Promise<void>;
  onOpenHistory: (conversation: ConversationSummary) => void;
  onDeleteHistory: (id: string) => Promise<void>;
  clearRevision: number;
  stopRegistration: (id: string, stop: StopChat | null) => void;
  onNew: () => void;
  onSettings: (providerId?: string) => void;
}) {
  const [preferences, setPreferences] = useState(defaultChat().preferences);
  const [aiConfig, setAiConfig] = useState<AiProvidersConfig | null>(null);
  const [selectedProviderId, setSelectedProviderId] = useState('');
  const [selectedModelId, setSelectedModelId] = useState('');
  const [catalog, setCatalog] = useState<ChatGptCatalog | null>(null);
  const [catalogError, setCatalogError] = useState('');
  const [ollamaLiveModels, setOllamaLiveModels] = useState<Record<string, string[]>>({});
  const [draft, setDraft] = useState('');
  const [materials, setMaterials] = useState<Material[]>([]);
  const [picker, setPicker] = useState<ChatPickerMode>(null);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffortSetting>('default');
  const [source, setSource] = useState<DocumentChoice | null>(null);
  const [query, setQuery] = useState('');
  const [command, setCommand] = useState<ChatCommand | null>(null);
  const [adding, setAdding] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const choices = useRef<HTMLDivElement>(null);
  const choicesId = useId();
  const chosenModel = useRef(false);
  const log = useRef<HTMLDivElement>(null);
  const followReply = useRef(true);
  const [turns, setTurns] = useState<Turn[]>([]);
  const turnsRef = useRef<Turn[]>([]);
  const pending = useRef('');
  const clearedAt = useRef(clearRevision);
  const alive = useRef(true);
  const [temporary, setTemporary] = useState(false),
    temp = useRef(false);
  const [message, setMessage] = useState('');
  const [copiedReply, setCopiedReply] = useState('');
  useEffect(() => {
    if (!copiedReply) return;
    const timer = setTimeout(() => setCopiedReply(''), 2000);
    return () => clearTimeout(timer);
  }, [copiedReply]);
  const [history, setHistory] = useState<ConversationSummary[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState('');
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [clearing, setClearing] = useState(false);
  const [approvedRoute, setApprovedRoute] = useState<string | null>(null);
  const [saveError, setSaveError] = useState('');
  const saveFailed = useRef(false);
  const saveAttempt = useRef(0);
  const allowUnsavedClose = useRef(false);

  const busy = turns.at(-1)?.state === 'streaming';
  const canSend = !!(draft.trim() || command);

  const activeProvider: AiProvider | undefined = useMemo(
    () => aiConfig?.providers.find(p => p.id === selectedProviderId),
    [aiConfig, selectedProviderId],
  );
  const isChatGpt = activeProvider?.protocol === 'chatgpt-oauth';
  const selectedGpt = isChatGpt ? selectChatGptModel(catalog, selectedModelId) : undefined;
  const effectiveModelId = isChatGpt ? selectedGpt?.slug ?? '' : selectedModelId.trim();
  const effectiveLegacyProvider: Provider = activeProvider
    ? protocolToLegacyProvider(activeProvider.protocol)
    : 'compatible';

  const displayedButtonLabel = useMemo(() => {
    if (!activeProvider) return '选择模型';
    if (isChatGpt) {
      return selectedGpt ? selectedGpt.name : '选择模型';
    }
    const modelEntry = activeProvider.models.find(m => m.id === selectedModelId);
    const modelLabel = modelEntry?.label || selectedModelId;
    return modelLabel || '选择模型';
  }, [activeProvider, isChatGpt, selectedGpt, selectedModelId]);

  const displayedButtonTitle = useMemo(() => {
    if (!activeProvider) return '选择模型';
    if (isChatGpt) {
      return selectedGpt ? `ChatGPT · ${selectedGpt.name}` : 'ChatGPT 订阅';
    }
    const modelEntry = activeProvider.models.find(m => m.id === selectedModelId);
    const modelLabel = modelEntry?.label || selectedModelId;
    return modelLabel ? `${activeProvider.name} · ${modelLabel}` : activeProvider.name;
  }, [activeProvider, isChatGpt, selectedGpt, selectedModelId]);

  const availableEfforts = useMemo(
    () =>
      availableReasoningEfforts(
        activeProvider,
        effectiveModelId,
        isChatGpt ? selectedGpt?.reasoningEfforts : undefined,
      ),
    [activeProvider, effectiveModelId, isChatGpt, selectedGpt?.reasoningEfforts],
  );
  const effectiveReasoningEffort: ReasoningEffortSetting =
    reasoningEffort !== 'default' && availableEfforts.includes(reasoningEffort)
      ? reasoningEffort
      : 'default';

  const modelGroups = useMemo(
    () =>
      buildChatModelGroups(aiConfig, {
        chatgptModels: catalog?.models ?? [],
        chatgptError: catalogError,
        ollamaLiveModels,
        onOpenSettings: providerId => {
          setPicker(null);
          onSettings(providerId);
        },
      }),
    [aiConfig, catalog, catalogError, ollamaLiveModels, onSettings],
  );

  const destination = {
    provider: effectiveLegacyProvider,
    aiProviderId: activeProvider?.id,
    chatgptAccount: isChatGpt ? catalog?.accountId : undefined,
    ollamaPort: preferences.ollamaPort,
  };
  const destinationKey = routeKey(destination);
  const foreignTurns = otherRouteTurns(turns, destination);
  const matchingDocuments = documents.filter(document =>
    document.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
  );
  const matchingCommands = preferences.commands.filter(item =>
    item.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
  );
  const references = new Map(
    turns.flatMap(turn => turn.materials).map(material => [materialMarker(material), material]),
  );

  function citedMaterials(text: string) {
    const markers = new Set([...text.matchAll(/\[\[(M[a-f0-9]{32})\]\]/g)].map(match => match[1]));
    return [...markers].flatMap(marker => references.get(marker) ?? []);
  }

  function update(next: Turn[]) {
    turnsRef.current = next;
    if (alive.current) setTurns(next);
  }

  async function persist(next = turnsRef.current) {
    if (temp.current || !next.length) return true;
    const attempt = ++saveAttempt.current;
    try {
      await chatHistory.save({ id, turns: next, updated: new Date().toISOString() });
      if (attempt === saveAttempt.current) {
        saveFailed.current = false;
        if (alive.current) setSaveError('');
      }
      return true;
    } catch (error) {
      if (attempt === saveAttempt.current) {
        saveFailed.current = true;
        if (alive.current) setSaveError(String(error));
      }
      return false;
    }
  }

  function locate(material: Material) {
    void onLocate(id, material, source => {
      if (!alive.current || !turnsRef.current.some(turn => turn.materials.some(item => item.id === material.id)))
        return;
      const next = turnsRef.current.map(turn => ({
        ...turn,
        materials: turn.materials.map(item => (item.id === material.id ? { ...item, source } : item)),
      }));
      update(next);
      void persist(next);
    }).catch(error => setMessage(String(error)));
  }

  async function cancel() {
    const requestId = pending.current;
    if (!requestId) return;
    pending.current = '';
    const next = turnsRef.current.map(turn =>
      turn.state === 'streaming' ? { ...turn, state: 'stopped' as const } : turn,
    );
    update(next);
    await Promise.all([invoke('api_cancel', { requestId }).catch(() => {}), persist(next)]);
  }

  const stop = useRef<StopChat>(cancel);
  stop.current = async closing => {
    await cancel();
    if (!closing) return;
    await chatHistory.flush();
    if (saveFailed.current && !allowUnsavedClose.current && !(await persist())) {
      throw Error('本次对话仍未保存。请在对话中重试保存、导出，或选择关闭时放弃未保存内容。');
    }
  };

  useEffect(() => {
    if (!followReply.current) return;
    const frame = requestAnimationFrame(() => {
      if (followReply.current && log.current) log.current.scrollTop = log.current.scrollHeight;
    });
    return () => cancelAnimationFrame(frame);
  }, [turns]);

  function applyInitialSelection(cfg: AiProvidersConfig | null, restoredTurns: Turn[]) {
    if (!cfg) return;
    const last = restoredTurns.at(-1);
    if (last) {
      if (last.aiProviderId && cfg.providers.some(p => p.id === last.aiProviderId)) {
        setSelectedProviderId(last.aiProviderId);
        setSelectedModelId(last.model);
        return;
      }
      if (last.provider === 'chatgpt') {
        setSelectedProviderId(CHATGPT_OAUTH_PROVIDER_ID);
        setSelectedModelId(last.model);
        return;
      }
      if (last.apiProfileId && cfg.providers.some(p => p.id === last.apiProfileId)) {
        setSelectedProviderId(last.apiProfileId);
        setSelectedModelId(last.model);
        return;
      }
    }
    if (cfg.defaultChat && cfg.providers.some(p => p.id === cfg.defaultChat?.providerId && p.enabled)) {
      setSelectedProviderId(cfg.defaultChat.providerId);
      setSelectedModelId(cfg.defaultChat.modelId);
      return;
    }
    for (const p of cfg.providers) {
      if (!p.enabled || isDedicatedTranslationProtocol(p.protocol)) continue;
      if (p.protocol === 'chatgpt-oauth') {
        setSelectedProviderId(p.id);
        setSelectedModelId('');
        return;
      }
      const firstModel = p.models.find(m => m.enabled && m.forChat);
      if (firstModel) {
        setSelectedProviderId(p.id);
        setSelectedModelId(firstModel.id);
        return;
      }
    }
  }

  useEffect(() => {
    alive.current = true;
    stopRegistration(id, closing => stop.current(closing));
    void Promise.allSettled([
      chatHistory.read(id),
      chatHistory.preferences(),
      isTauri() ? aiClient.loadConfig() : Promise.resolve(null),
    ]).then(([conversation, savedPreferences, loadedAi]) => {
      if (!alive.current) return;
      const initial = conversation.status === 'fulfilled' ? conversation.value : null;
      const prefs = savedPreferences.status === 'fulfilled' ? savedPreferences.value : defaultChat().preferences;
      const cfg = loadedAi.status === 'fulfilled' ? loadedAi.value : null;
      setLoadError(conversation.status === 'rejected' ? String(conversation.reason) : '');
      if (savedPreferences.status === 'rejected' && conversation.status === 'fulfilled') {
        setMessage(String(savedPreferences.reason));
      }
      const restored = (initial?.turns ?? []).map(turn =>
        turn.state === 'streaming' ? { ...turn, state: 'stopped' as const } : turn,
      );
      update(restored);
      setPreferences(prefs);
      setAiConfig(cfg);
      applyInitialSelection(cfg, restored);
      setReady(conversation.status === 'fulfilled');
    });

    const refreshPrefs = () => {
      void chatHistory
        .preferences()
        .then(prefs => {
          if (alive.current) setPreferences(prefs);
        })
        .catch(() => {});
    };
    const refreshAi = () => {
      if (!isTauri()) return;
      void aiClient
        .loadConfig()
        .then(cfg => {
          if (!alive.current) return;
          setAiConfig(cfg);
          if (!turnsRef.current.length && !chosenModel.current) {
            applyInitialSelection(cfg, []);
          }
        })
        .catch(() => {});
    };
    const stopPrefs = onAppEvent(APP_EVENTS.chatPreferencesChanged, refreshPrefs);
    const stopAi = onAppEvent(APP_EVENTS.aiConfigChanged, refreshAi);
    return () => {
      alive.current = false;
      stopRegistration(id, null);
      stopPrefs();
      stopAi();
      void stop.current();
      if (temp.current) void chatHistory.releaseTemporarySources(id).catch(() => {});
    };
  }, [id, loadAttempt]);

  useEffect(() => setApprovedRoute(null), [destinationKey]);

  // 加载 ChatGPT 订阅实时目录（只要配置中启用了 chatgpt-oauth 即可在下拉列表中直接展示）
  const chatGptEnabled = !!aiConfig?.providers.some(p => p.protocol === 'chatgpt-oauth' && p.enabled);
  useEffect(() => {
    if (!chatGptEnabled || !visible || !isTauri()) return;
    let current = true;
    let generation = 0;
    const read = async () => {
      const request = ++generation;
      setCatalogError('');
      try {
        const account = activeAccount(await readChatGptStatus());
        if (!current || generation !== request) return;
        if (!account?.connected) {
          setCatalog(null);
          setCatalogError('未登录 ChatGPT 订阅');
          return;
        }
        if (!account.planEnabled) {
          setCatalog(null);
          setCatalogError('请授权使用 ChatGPT 订阅');
          return;
        }
        const result = await readChatGptModels(account.id);
        if (current && generation === request && result.accountId === account.id) {
          setCatalog(result);
          if (!result.models.length) setCatalogError('当前账户没有可用的 ChatGPT 模型');
        }
      } catch (error) {
        if (current && generation === request) {
          setCatalog(null);
          setCatalogError(error instanceof Error ? error.message : String(error));
        }
      }
    };
    void read();
    const stopSession = onAppEvent(APP_EVENTS.chatgptSessionChanged, () => {
      void read();
    });
    return () => {
      current = false;
      stopSession();
    };
  }, [chatGptEnabled, visible]);

  // 后台探测已启用的本地 Ollama 模型
  const ollamaProviderIds = useMemo(
    () =>
      (aiConfig?.providers ?? [])
        .filter(p => p.protocol === 'ollama' && p.enabled)
        .map(p => p.id)
        .join(','),
    [aiConfig],
  );
  useEffect(() => {
    if (!ollamaProviderIds || !visible || !isTauri()) return;
    let current = true;
    const ids = ollamaProviderIds.split(',').filter(Boolean);
    for (const pid of ids) {
      void aiClient
        .fetchModels(pid)
        .then(models => {
          if (current) setOllamaLiveModels(prev => ({ ...prev, [pid]: models }));
        })
        .catch(() => {});
    }
    return () => {
      current = false;
    };
  }, [ollamaProviderIds, visible]);

  useEffect(() => {
    setReasoningEffort('default');
  }, [id]);

  useEffect(() => {
    if (!availableEfforts.length && picker === 'effort') setPicker(null);
  }, [availableEfforts.length, picker]);

  useEffect(() => {
    if (clearedAt.current === clearRevision) return;
    clearedAt.current = clearRevision;
    saveAttempt.current++;
    saveFailed.current = false;
    allowUnsavedClose.current = false;
    setSaveError('');
    update([]);
    setHistory([]);
    setMaterials([]);
    setDraft('');
    setCommand(null);
    setPicker(null);
    setReasoningEffort('default');
  }, [clearRevision]);

  useEffect(() => {
    if (!incoming?.length) return;
    setMaterials(previous => [
      ...previous,
      ...incoming.filter(item => !previous.some(existing => existing.id === item.id)),
    ]);
    onReceive();
  }, [incoming]);

  async function run(turn: Turn, previous: Turn[], shareAcrossRoutes = false) {
    if (pending.current || !ready) return;
    setMessage('');
    if (!isTauri()) {
      setMessage('请在 Windows 桌面应用发送 AI 请求。');
      return;
    }
    const context = planChatContext(previous, turn, shareAcrossRoutes);
    if (!context) {
      setMessage('本次问题和资料超出容量上限。请缩短问题、移除资料或缩小选区。');
      return;
    }
    if (!turn.model.trim()) {
      setMessage('请先选择对话模型。');
      return;
    }
    const requestId = crypto.randomUUID();
    const next = [...previous, { ...turn, context: context.usage }];
    allowUnsavedClose.current = false;
    followReply.current = true;
    pending.current = requestId;
    update(next);
    await persist(next);
    if (pending.current !== requestId) return;
    let sequence = 0;
    let bufferedText = '';
    let bufferedReasoning = '';
    let flushFrame = 0;
    const flushStreamBuffer = () => {
      flushFrame = 0;
      if (!bufferedText && !bufferedReasoning) return;
      const textDelta = bufferedText;
      const reasoningDelta = bufferedReasoning;
      bufferedText = '';
      bufferedReasoning = '';
      if (pending.current !== requestId) return;
      update(
        turnsRef.current.map(item =>
          item.id === turn.id
            ? {
                ...item,
                text: item.text + textDelta,
                reasoning: reasoningDelta
                  ? (item.reasoning ?? '') + reasoningDelta
                  : item.reasoning,
              }
            : item,
        ),
      );
    };
    const onChunk = new Channel<Chunk>(chunk => {
      if (
        pending.current !== requestId ||
        chunk.requestId !== requestId ||
        chunk.sessionId !== id ||
        chunk.sequence <= sequence
      )
        return;
      sequence = chunk.sequence;
      if (chunk.text) bufferedText += chunk.text;
      if (chunk.reasoning) bufferedReasoning += chunk.reasoning;
      if (!flushFrame) flushFrame = requestAnimationFrame(flushStreamBuffer);
    });
    try {
      const result = await invoke<Result>('chat_request', {
        request: {
          requestId,
          sessionId: id,
          provider: turn.provider,
          aiProviderId: turn.aiProviderId,
          model: turn.model,
          prompt: preferences.prompt,
          messages: context.messages,
          ollamaPort: turn.provider === 'ollama' ? turn.ollamaPort ?? preferences.ollamaPort : undefined,
          chatgptAccount: turn.provider === 'chatgpt' ? turn.chatgptAccount : undefined,
          apiProfileId: turn.apiProfileId,
          apiProfileRoute: turn.apiProfileRoute,
          reasoningEffort: turn.reasoningEffort,
        },
        onChunk,
      });
      if (flushFrame) { cancelAnimationFrame(flushFrame); flushFrame = 0; }
      bufferedText = '';
      bufferedReasoning = '';
      if (pending.current !== requestId) return;
      update(
        turnsRef.current.map(item =>
          item.id === turn.id
            ? {
                ...item,
                text: result.text,
                reasoning: result.reasoning || item.reasoning,
                model: result.model,
                usage: result.usage ?? undefined,
                state: 'complete',
              }
            : item,
        ),
      );
    } catch (error) {
      if (flushFrame) { cancelAnimationFrame(flushFrame); flushStreamBuffer(); }
      if (pending.current !== requestId) return;
      update(
        turnsRef.current.map(item =>
          item.id === turn.id ? { ...item, state: 'failed', error: String(error) } : item,
        ),
      );
    } finally {
      if (pending.current === requestId) {
        pending.current = '';
        await persist();
      }
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSend || pending.current || adding) return;
    if (!activeProvider) {
      setMessage('请先选择对话模型，或前往「AI 服务与模型」添加配置。');
      return;
    }
    if (isChatGpt && (!selectedGpt || !catalog)) {
      setMessage(catalogError || '正在读取 ChatGPT 模型，请稍候。');
      return;
    }
    if (
      isChatGpt &&
      turnsRef.current.some(turn => turn.chatgptAccount && turn.chatgptAccount !== catalog?.accountId)
    ) {
      setMessage('此对话包含另一 ChatGPT 账户的历史。请新建对话，或切回原账户。');
      return;
    }
    if (!effectiveModelId) {
      setMessage('请先从模型列表中选择一个已启用的对话模型。');
      return;
    }

    void run(
      {
        id: crypto.randomUUID(),
        prompt: draft.trim() || command!.name,
        instruction: command?.instruction,
        materials: [...materials],
        provider: effectiveLegacyProvider,
        aiProviderId: activeProvider.id,
        apiProfileName: activeProvider.name,
        model: effectiveModelId,
        reasoningEffort:
          effectiveReasoningEffort !== 'default' ? effectiveReasoningEffort : undefined,
        text: '',
        state: 'streaming',
        chatgptAccount: isChatGpt ? catalog?.accountId : undefined,
      },
      turnsRef.current,
      approvedRoute === destinationKey,
    );
    if (pending.current) {
      setDraft('');
      setMaterials([]);
      setCommand(null);
      setPicker(null);
      setApprovedRoute(null);
    }
  }

  function handleSelectModelOption(option: ModelOption) {
    chosenModel.current = true;
    setSelectedProviderId(option.providerId);
    setSelectedModelId(option.modelId);
    setPicker(null);
    setMessage('');
    textarea.current?.focus();
  }

  function editDraft(value: string) {
    setDraft(value);
    const mention = value.match(/(?:^|\s)@([^\s@]*)$/u);
    const slash = !command && value.match(/^\/([^\s/]*)$/u);
    setSource(null);
    setQuery(mention?.[1] ?? (slash ? slash[1] : ''));
    setPicker(mention ? 'materials' : slash ? 'commands' : null);
  }

  function togglePicker(next: typeof picker) {
    setSource(null);
    setQuery('');
    setPicker(picker === next ? null : next);
  }

  useEffect(() => {
    if (picker && !visible) setPicker(null);
  }, [picker, visible]);

  const getPickerForm = useCallback(() => textarea.current?.form, []);
  const dismissPicker = useCallback(() => setPicker(null), []);
  useOutsideDismiss(getPickerForm, Boolean(picker && visible), dismissPicker);

  function chooseCommand(next: ChatCommand) {
    setCommand(next);
    setPicker(null);
    setDraft(value => value.replace(/^\/[^\s/]*$/u, ''));
    textarea.current?.focus();
  }

  async function add(document: DocumentChoice, mode: MaterialMode) {
    const revision = clearedAt.current;
    setAdding(true);
    try {
      const material = await getMaterial(document.id, mode);
      if (!alive.current || clearedAt.current !== revision) return;
      if (new TextEncoder().encode(material.text).length > materialLimit) {
        throw Error('资料太长，请缩小选区后再添加。');
      }
      setMaterials(previous =>
        previous.some(
          item =>
            item.documentId === material.documentId &&
            item.page === material.page &&
            item.line === material.line &&
            item.text === material.text,
        )
          ? previous
          : [...previous, material],
      );
      setDraft(value => value.replace(/(^|\s)@[^\s@]*$/u, '$1'));
      setPicker(null);
      setSource(null);
      setMessage('');
      textarea.current?.focus();
    } catch (error) {
      if (alive.current && clearedAt.current === revision) setMessage(String(error));
    } finally {
      if (alive.current) setAdding(false);
    }
  }

  async function toggleTemporary(value: boolean) {
    setClearing(true);
    try {
      if (value) {
        await chatHistory.delete([id], true);
        saveAttempt.current++;
        saveFailed.current = false;
        allowUnsavedClose.current = false;
        setSaveError('');
      }
      temp.current = value;
      setTemporary(value);
      onTemporary(value);
      if (!value) await persist();
    } catch (error) {
      setMessage(String(error));
    } finally {
      setClearing(false);
    }
  }

  async function list() {
    try {
      const { entries, unreadable } = await chatHistory.list();
      setHistory(entries);
      if (unreadable) setMessage(`有 ${unreadable} 份对话摘要无法读取，原文件已保留。`);
      setConfirmDeleteId('');
      setShowHistory(!showHistory);
    } catch (error) {
      setMessage(String(error));
    }
  }

  async function exportMarkdown() {
    try {
      const markdown = markdownExport(turnsRef.current);
      if (isTauri()) await invoke('export_chat', { markdown });
      else downloadBlob(new Blob([markdown], { type: 'text/markdown' }), 'PDFreader-对话.md');
    } catch (error) {
      setMessage(String(error));
    }
  }

  return (
    <div className="chat-pane">
      <ChatHeader
        currentConversationId={id}
        showHistory={showHistory}
        history={history}
        confirmDeleteId={confirmDeleteId}
        temporary={temporary}
        busy={busy}
        clearing={clearing}
        ready={ready}
        hasTurns={turns.length > 0}
        onToggleHistory={() => { void list(); }}
        onToggleTemporary={checked => { void toggleTemporary(checked); }}
        onExportMarkdown={() => { void exportMarkdown(); }}
        onNew={onNew}
        onOpenHistory={conversation => {
          onOpenHistory(conversation);
          setConfirmDeleteId('');
          setShowHistory(false);
        }}
        onConfirmDeleteChange={setConfirmDeleteId}
        onDeleteHistory={conversationId => {
          void onDeleteHistory(conversationId)
            .then(() => {
              setConfirmDeleteId('');
              setHistory(items => items.filter(item => item.id !== conversationId));
              if (conversationId === id) update([]);
            })
            .catch(error => setMessage(String(error)));
        }}
      />

      <ChatMessageList
        logRef={log}
        ready={ready}
        busy={busy}
        turns={turns}
        selectedProviderId={selectedProviderId}
        copiedReply={copiedReply}
        citedMaterials={citedMaterials}
        onScroll={atBottom => { followReply.current = atBottom; }}
        onLocate={locate}
        onCopyReply={turn => {
          void navigator.clipboard
            .writeText(turn.text)
            .then(() => setCopiedReply(turn.id))
            .catch(error => setMessage(String(error)));
        }}
        onRetry={turn => {
          const latestProvider = aiConfig?.providers.find(
            p => p.id === (turn.aiProviderId ?? selectedProviderId),
          );
          void run(
            {
              ...turn,
              id: crypto.randomUUID(),
              text: '',
              reasoning: undefined,
              error: undefined,
              usage: undefined,
              state: 'streaming',
              aiProviderId: latestProvider?.id ?? turn.aiProviderId,
              apiProfileName: latestProvider?.name ?? turn.apiProfileName,
            },
            turnsRef.current.slice(0, -1),
          );
        }}
        onOpenSettings={onSettings}
      />

      <ChatComposer
        choicesId={choicesId}
        choicesRef={choices}
        textareaRef={textarea}
        picker={picker}
        source={source}
        adding={adding}
        documents={documents}
        matchingDocuments={matchingDocuments}
        matchingCommands={matchingCommands}
        modelGroups={modelGroups}
        selectedProviderId={selectedProviderId}
        effectiveModelId={effectiveModelId}
        displayedButtonLabel={displayedButtonLabel}
        displayedButtonTitle={displayedButtonTitle}
        availableReasoningEfforts={availableEfforts}
        reasoningEffort={effectiveReasoningEffort}
        message={message}
        loadError={loadError}
        saveError={saveError}
        allowUnsavedClose={allowUnsavedClose.current}
        foreignTurns={foreignTurns}
        busy={busy}
        clearing={clearing}
        ready={ready}
        canSend={canSend}
        approvedRoute={approvedRoute}
        destinationKey={destinationKey}
        isChatGpt={isChatGpt}
        selectedGpt={Boolean(selectedGpt)}
        catalogError={catalogError}
        materials={materials}
        command={command}
        draft={draft}
        sendShortcut={preferences.sendShortcut}
        onSubmit={submit}
        onSetPicker={setPicker}
        onTogglePicker={togglePicker}
        onSetSource={setSource}
        onAddMaterial={(doc, mode) => { void add(doc, mode); }}
        onChooseCommand={chooseCommand}
        onSelectModelOption={handleSelectModelOption}
        onSelectReasoningEffort={next => {
          setReasoningEffort(next);
          setPicker(null);
          textarea.current?.focus();
        }}
        onOpenSettings={onSettings}
        onRetryLoad={() => {
          setLoadError('');
          setLoadAttempt(value => value + 1);
        }}
        onRetrySave={() => { void persist(); }}
        onAllowUnsavedClose={() => {
          allowUnsavedClose.current = true;
          setSaveError(value => value + ' 已允许关闭时放弃未保存内容。');
        }}
        onApproveRoute={checked => setApprovedRoute(checked ? destinationKey : null)}
        onRemoveMaterial={materialId => {
          setMaterials(previous => previous.filter(material => material.id !== materialId));
        }}
        onClearCommand={() => setCommand(null)}
        onEditDraft={editDraft}
        onCancel={() => { void cancel(); }}
        onOpenChatGptUsage={() => {
          void openChatGptUsage().catch(error => setMessage(String(error)));
        }}
      />
    </div>
  );
}
