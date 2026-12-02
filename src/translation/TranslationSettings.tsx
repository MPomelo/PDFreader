import { useEffect, useRef, useState } from 'react';
import { api, bailianRequiresStreaming, connectionBlock, usesServiceLanguages, qwenMtLanguages, QWEN_MT_MODELS, fixedTestText, profileIsReady, RequestGate, translationTarget, translationResponseMode,
  type ApiConfig, type ApiKind, type DisplayResult, type Profile, type ProfileCredential, type ProtocolSettings, type SecretStatus, type TranslationLanguage } from './client';
import { TranslationOutput } from './TranslationOutput';
import { TranslationPresetCatalog } from './TranslationPresetCatalog';
import { newTranslationProfile, profileRoute, profileTestIdentity, qwenMtMigration, PROTOCOL_NAMES, TRANSLATION_PRESETS, type TranslationPreset } from './presets';
import { Disclosure } from '../ui/Disclosure';
import { APP_EVENTS, emitAppEvent } from '../local/events';
import './settings.css';

type TestKind = Exclude<ApiKind, 'translate'>;
export type TranslationDirtyState = { translation: boolean; api: boolean; saving: boolean };

type Props = {
  section: 'translation' | 'api';
  automatic: boolean;
  onAutomatic: (enabled: boolean) => void;
  onDirtyChange?: (state: TranslationDirtyState) => void;
  showMetadata?: boolean;
  showOriginal?: boolean;
};

const prompts = {
  general: '准确翻译为目标语言，保持原文语气与段落，只输出译文。',
  academic: '忠实翻译学术文本，保留公式、引用编号、变量及 Markdown 结构；只输出译文，不补写原文缺失内容。',
  ai: '准确翻译计算机与人工智能论文，注意模型、训练流程、数据集和指标术语；保留数学公式、变量、引用编号，只输出译文。',
};
const commonLanguages = [
  ['zh-Hans', '简体中文'], ['zh-Hant', '繁体中文'], ['en', '英语'], ['ja', '日语'], ['ko', '韩语'],
  ['fr', '法语'], ['de', '德语'], ['es', '西班牙语'], ['pt', '葡萄牙语'], ['it', '意大利语'],
  ['ru', '俄语'], ['ar', '阿拉伯语'],
];
const qwenMtAddresses = [
  ['https://dashscope.aliyuncs.com/compatible-mode/v1', '北京'],
  ['https://dashscope-intl.aliyuncs.com/compatible-mode/v1', '新加坡'],
  ['https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1', '中国香港'],
  ['https://dashscope-us.aliyuncs.com/compatible-mode/v1', '美国弗吉尼亚'],
];
let verifiedThisSession: Record<string, string> = {};

function translationPreferences(config: ApiConfig) {
  const { targetLanguage, prompt, glossary, streaming, answerStyle, timeoutSeconds, maxTokens } = config;
  return { targetLanguage, prompt, glossary, streaming: streaming !== false, answerStyle: answerStyle || 'concise', timeoutSeconds, maxTokens };
}

function serviceSettings(config: ApiConfig) {
  return { activeId: config.activeId, profiles: config.profiles };
}

function activeProfile(config: ApiConfig) {
  return config.profiles.find(item => item.id === config.activeId);
}

function activeSettings(config: ApiConfig) {
  return JSON.stringify([activeProfile(config), translationPreferences(config)]);
}

export function TranslationSettings({
  section, automatic, onAutomatic, onDirtyChange, showMetadata = false, showOriginal = false,
}: Props) {
  const [config, setConfig] = useState<ApiConfig | null>(null);
  const [savedConfig, setSavedConfig] = useState<ApiConfig | null>(null);
  const [editingId, setEditingId] = useState('');
  const [catalog, setCatalog] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [statuses, setStatuses] = useState<Record<string, SecretStatus>>({});
  const [verified, setVerified] = useState(() => verifiedThisSession);
  const [pendingProof, setPendingProof] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState<TestKind | ''>('');
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<DisplayResult | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [languages, setLanguages] = useState<TranslationLanguage[]>([]);
  const [keyFilled, setKeyFilled] = useState(false);
  const [sessionOnly, setSessionOnly] = useState(false);
  const [credentialRevision, setCredentialRevision] = useState(0);
  const [ollamaModelsRoute, setOllamaModelsRoute] = useState('');
  const keyInput = useRef<HTMLInputElement>(null);
  const gate = useRef(new RequestGate(api.cancel));
  const mounted = useRef(false);

  const profile = config?.profiles.find(item => item.id === editingId);
  const savedProfile = savedConfig?.profiles.find(item => item.id === editingId);
  const route = profile ? profileRoute(profile) : '';
  const savedRoute = savedProfile ? profileRoute(savedProfile) : '';
  const pendingCredential = !!profile && profile.auth !== 'none' && keyFilled;
  const translationDirty = !!config && !!savedConfig && JSON.stringify(translationPreferences(config)) !== JSON.stringify(translationPreferences(savedConfig));
  const apiDirty = !!config && !!savedConfig && (JSON.stringify(serviceSettings(config)) !== JSON.stringify(serviceSettings(savedConfig)) || pendingCredential);
  const dirty = translationDirty || apiDirty;
  const status = statuses[route];
  const canReuseKey = route === savedRoute && !!status?.available;
  const blocked = profile ? connectionBlock(profile) : '';
  const canConnect = !!profile && !blocked && (profile.auth === 'none' || canReuseKey || pendingCredential);
  const isOllama = profile?.presetId === 'ollama-local';
  const specialized = profile?.specialized;
  const serviceLanguages = usesServiceLanguages(profile);
  const qwenMt = specialized?.protocol === 'qwen-mt';
  const qwenLanguages = qwenMt ? qwenMtLanguages(profile?.model || '') : [];
  const migration = profile && config ? qwenMtMigration(profile, config.targetLanguage) : undefined;
  const migrating = qwenMt && !!savedProfile && !savedProfile.specialized;
  const needsNewKey = qwenMt && !!savedProfile && route !== savedRoute;
  const saveBlocked = qwenMt && (!profileIsReady(profile) || needsNewKey && !pendingCredential);
  const libre = specialized?.protocol === 'libretranslate';
  const disabledTest = !canConnect || !profileIsReady(profile) || !!busy;
  const preset = TRANSLATION_PRESETS.find(item => item.id === (profile?.presetId || profile?.provider));
  const activeService = savedConfig ? activeProfile(savedConfig) : undefined;
  const serviceLanguagesActive = usesServiceLanguages(activeService);

  useEffect(() => {
    onDirtyChange?.({ translation: translationDirty, api: apiDirty, saving });
  }, [translationDirty, apiDirty, saving, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.({ translation: false, api: false, saving: false }), [onDirtyChange]);
  useEffect(() => { verifiedThisSession = verified; }, [verified]);

  async function load() {
    setLoadError('');
    try {
      const loaded = await api.load();
      if (!mounted.current) return;
      setConfig(loaded);
      setSavedConfig(loaded);
      setEditingId(loaded.activeId || loaded.profiles[0]?.id || '');
    } catch {
      if (mounted.current) setLoadError('无法读取 API 设置。请检查配置文件，原设置不会被覆盖。');
    }
  }

  useEffect(() => {
    mounted.current = true;
    if (api.desktop()) void load();
    return () => {
      mounted.current = false;
      gate.current.invalidate();
    };
  }, []);

  useEffect(() => {
    if (!savedConfig) return;
    let live = true;
    const authenticated = savedConfig.profiles.filter(item => item.auth !== 'none');
    void Promise.all(authenticated.map(async item => {
      const value = await api.status(item.id).catch((): SecretStatus => ({ available: false, mode: 'unavailable' }));
      return [profileRoute(item), value] as const;
    })).then(values => { if (live) setStatuses(Object.fromEntries(values)); });
    return () => { live = false; };
  }, [savedConfig, credentialRevision]);

  function cancelTest() {
    gate.current.invalidate();
    setBusy('');
  }

  function clearCredential() {
    if (keyInput.current) keyInput.current.value = '';
    setKeyFilled(false);
    setSessionOnly(false);
    setPendingProof('');
  }

  function edit(next: ApiConfig) {
    cancelTest();
    setResult(null);
    setConfirmDelete(false);
    setError('');
    setNotice('');
    setConfig(next);
  }

  function selectProfile(id: string) {
    cancelTest();
    clearCredential();
    setConfirmDelete(false);
    setEditingId(id);
    setResult(null);
    setModels([]);
    setLanguages([]);
    setOllamaModelsRoute('');
    setError('');
    setNotice('');
  }

  function editProfile(patch: Partial<Profile>) {
    if (!config || !profile) return;
    const nextProfile = { ...profile, ...patch };
    if (profileRoute(nextProfile) !== route) {
      clearCredential();
      setModels([]);
      setLanguages([]);
      setOllamaModelsRoute('');
    }
    setPendingProof('');
    edit({ ...config, profiles: config.profiles.map(item => item.id === editingId ? nextProfile : item) });
  }

  function editProtocol(patch: Partial<ProtocolSettings>) {
    if (specialized) editProfile({ specialized: { ...specialized, ...patch } });
  }

  function editPreference(patch: Partial<ApiConfig>) {
    if (config) edit({ ...config, ...patch });
  }

  function add(preset: TranslationPreset) {
    if (!config || config.profiles.length >= 12) return;
    const added = newTranslationProfile(preset);
    if (!added) return;
    selectProfile(added.id);
    setCatalog(false);
    edit({ ...config, profiles: [...config.profiles, added] });
  }

  function discardServiceDraft() {
    if (!config || !savedConfig) return;
    edit({ ...config, ...serviceSettings(savedConfig) });
    selectProfile(savedProfile?.id || savedConfig.activeId || savedConfig.profiles[0]?.id || '');
  }

  async function save(next: ApiConfig, message: string, credential?: ProfileCredential) {
    if (!savedConfig || saving || busy) return;
    setSaving(true);
    setError('');
    setNotice('');
    const proof = pendingProof;
    const before = activeProfile(savedConfig);
    const after = activeProfile(next);
    const routeChanged = before && after ? profileTestIdentity(before, savedConfig) !== profileTestIdentity(after, next) : before !== after;
    const activeCredential = credential && credential.profileId === next.activeId;
    try {
      const warning = await api.save(next, credential);
      if (!mounted.current) return;
      setSavedConfig(next);
      setConfig(next);
      clearCredential();
      setConfirmDelete(false);
      if (credential && profile) {
        const identity = profileTestIdentity(profile, next);
        setVerified(previous => ({ ...previous, [profile.id]: !warning && proof === identity ? identity : '' }));
        setStatuses(previous => ({ ...previous, [profileRoute(profile)]: { available: false, mode: 'missing' } }));
      }
      if (!next.profiles.some(item => item.id === editingId)) {
        setVerified(previous => Object.fromEntries(next.profiles.map(item => [item.id, previous[item.id] || ''])));
        selectProfile(next.activeId || next.profiles[0]?.id || '');
      }
      if (warning) setError(warning);
      else setNotice(message);
      if (routeChanged || activeCredential) onAutomatic(false);
      if (activeSettings(savedConfig) !== activeSettings(next) || activeCredential) emitAppEvent(APP_EVENTS.apiSettingsChanged);
    } catch (reason) {
      if (mounted.current) setError(String(reason));
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  function saveDraft() {
    if (!config || !dirty || saveBlocked) return;
    const key = pendingCredential ? keyInput.current?.value.trim() : '';
    const credential = key && profile ? { profileId: profile.id, key, sessionOnly } : undefined;
    void save(config, '设置已保存。', credential);
  }

  async function deleteKey() {
    if (!profile || !savedProfile || route !== savedRoute || apiDirty || busy || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await api.deleteKey(profile.id, profile);
      if (mounted.current) setNotice('此配置对应的密钥已删除。');
    } catch (reason) {
      if (mounted.current) setError(String(reason));
    } finally {
      if (mounted.current) {
        setVerified(previous => ({ ...previous, [profile.id]: '' }));
        setCredentialRevision(value => value + 1);
        setSaving(false);
        if (profile.id === savedConfig?.activeId) {
          onAutomatic(false);
          emitAppEvent(APP_EVENTS.apiSettingsChanged);
        }
      }
    }
  }

  async function run(kind: TestKind) {
    const listing = kind === 'languages' || kind === 'models';
    if (!profile || !savedConfig || busy || saving || blocked || kind !== 'languages' && !canConnect ||
      !listing && !profileIsReady(profile)) return;
    const id = crypto.randomUUID();
    const generation = gate.current.begin(id);
    const key = profile.auth === 'none' || kind === 'languages' ? '' : keyInput.current?.value.trim();
    setBusy(kind);
    setError('');
    setNotice('');
    if (!listing) {
      setResult(null);
      setPendingProof('');
      setVerified(previous => ({ ...previous, [profile.id]: '' }));
    }
    try {
      const response = await api.testProfile(profile, kind, id, key || undefined);
      if (!gate.current.accepts(generation, id) || response.requestId !== id || response.documentId !== '') return;
      if (kind === 'models') {
        setModels(response.models);
        if (isOllama) setOllamaModelsRoute(route);
        setNotice(response.models.length ? '已读取 ' + response.models.length + ' 个模型。' :
          isOllama ? '当前没有已下载的本地模型。' : '模型列表为空，请手填模型。');
      } else if (kind === 'languages') {
        setLanguages(response.languages || []);
        setNotice(`已读取 ${response.languages?.length || 0} 种实例语言。`);
      } else {
        const mode = response.responseMode;
        if (!mode || mode !== translationResponseMode(savedConfig, profile)) throw Error('翻译响应模式已变更，请重新读取设置并测试。');
        const identity = profileTestIdentity(profile, savedConfig, mode);
        const original = fixedTestText(profile, kind);
        setResult({ response, original, originalRaw: original, page: 0, test: true, testKind: kind, outcome: 'complete',
          service: profile.name, language: translationTarget(savedConfig, profile) });
        if (key) setPendingProof(identity);
        else setVerified(previous => ({ ...previous, [profile.id]: identity }));
        setNotice(mode === 'stream' ? '流式测试通过。' : '完整响应测试通过。');
      }
    } catch (reason) {
      if (gate.current.accepts(generation, id)) setError(String(reason));
    } finally {
      if (gate.current.accepts(generation, id)) {
        gate.current.finish(generation, id);
        setBusy('');
      }
    }
  }

  async function openPreset(value: TranslationPreset) {
    setError('');
    try { await api.openLink(value.id); }
    catch (reason) { if (mounted.current) setError(String(reason)); }
  }

  async function copy(value: string) {
    try { await navigator.clipboard.writeText(value); setNotice('已复制。'); return true; }
    catch { setError('复制失败，请选择源码后手动复制。'); return false; }
  }

  function serviceStatus(item: Profile) {
    const blocked = connectionBlock(item);
    if (blocked) return blocked;
    if (!profileIsReady(item) || item.auth !== 'none' && !statuses[profileRoute(item)]?.available) return '待设置';
    if (savedConfig && verified[item.id] === profileTestIdentity(item, savedConfig)) {
      return translationResponseMode(savedConfig, item) === 'stream' ? '流式测试通过' : '完整响应测试通过';
    }
    if (item.presetId === 'ollama-local') return '待验证本地模型';
    return '已配置';
  }

  if (!api.desktop()) return <p className="hint">桌面版支持服务配置。</p>;
  if (loadError) return <div><p role="alert">{loadError}</p><button type="button" className="btn-secondary" onClick={() => void load()}>重新读取设置</button></div>;
  if (!config || !savedConfig) return <p role="status">正在读取设置…</p>;

  return <section className="translation-settings">
    <div hidden={section !== 'api'}>
      <h2>翻译配置</h2>
      {catalog ? <TranslationPresetCatalog full={savedConfig.profiles.length >= 12} onSelect={add}
        onOpen={value => void openPreset(value)} onBack={() => { setCatalog(false); setError(''); }} /> : <>
        <p>当前服务 <strong>{activeProfile(savedConfig)?.name || '尚未选择'}</strong></p>
        <button type="button" className="btn-secondary" disabled={apiDirty || saving || !!busy}
          onClick={() => { setCatalog(true); setError(''); setNotice(''); }}>添加服务</button>
        <h3>已配置服务</h3>
        {!savedConfig.profiles.length && <p className="muted">请先添加服务。</p>}
        <ul className="translation-service-list" aria-label="已配置服务">
          {savedConfig.profiles.map(item => <li key={item.id}>
            <button type="button" aria-pressed={item.id === editingId}
              disabled={saving || !!busy || apiDirty && item.id !== editingId}
              onClick={() => { if (item.id !== editingId) selectProfile(item.id); }}>
              {item.name}<span>{serviceStatus(item)}{savedConfig.activeId === item.id ? ' · 当前' : ''}</span>
            </button>
          </li>)}
        </ul>
        {profile && <>
          <fieldset className="api-settings" disabled={saving}>
            <legend>{savedProfile ? '编辑服务配置' : '新建服务配置'}</legend>
            {preset && <p className="muted">{preset.details}</p>}
            {blocked && <p className="muted">{blocked}</p>}
            {migration && <button type="button" onClick={() => editProfile(migration)}>切换到 Qwen-MT 专用协议</button>}
            {migrating && <p className="muted">请核对迁移后的地址、模型和语言，并填写该地址的百炼密钥。</p>}
            {needsNewKey && !migrating && <p className="muted">请填写适用于新地址的密钥。</p>}
            <label className="field">配置名称<input value={profile.name} maxLength={80} onChange={event => editProfile({ name: event.target.value })} /></label>
            {specialized && <p className="muted">{PROTOCOL_NAMES[specialized.protocol]}</p>}
            <label className="field">Base URL<input type="url" list={qwenMt ? 'qwen-mt-addresses' : undefined}
              readOnly={!!specialized && !libre && !qwenMt && specialized.protocol !== 'azure'} value={profile.baseUrl}
              onChange={event => editProfile({ baseUrl: event.target.value })} spellCheck={false} /></label>
            {qwenMt && <>
              <datalist id="qwen-mt-addresses">{qwenMtAddresses.map(([url, region]) => <option key={url} value={url} label={region} />)}</datalist>
              <label className="field">鉴权<input value="Authorization: Bearer" readOnly /></label>
              <label className="field">模型<select aria-label="模型" value={profile.model} onChange={event => editProfile({ model: event.target.value })}>
                {QWEN_MT_MODELS.map(model => <option key={model} value={model}>{model}</option>)}
              </select></label>
              <div className="compact-fields">
                <label className="field">源语言<select aria-label="源语言" value={specialized.sourceLanguage || 'auto'}
                  onChange={event => editProtocol({ sourceLanguage: event.target.value })}>
                  <option value="auto">自动检测</option>
                  {specialized.sourceLanguage && specialized.sourceLanguage !== 'auto' && !qwenLanguages.some(language => language.code === specialized.sourceLanguage) &&
                    <option value={specialized.sourceLanguage} disabled>当前模型不支持原选语言</option>}
                  {qwenLanguages.map(language => <option key={language.code} value={language.code}>{language.label || language.name}</option>)}
                </select></label>
                <label className="field">目标语言<select aria-label="目标语言" value={specialized.targetLanguage || ''}
                  onChange={event => editProtocol({ targetLanguage: event.target.value })}>
                  {!specialized.targetLanguage && <option value="" disabled>选择目标语言</option>}
                  {specialized.targetLanguage && !qwenLanguages.some(language => language.code === specialized.targetLanguage) &&
                    <option value={specialized.targetLanguage} disabled>当前模型不支持原选语言</option>}
                  {qwenLanguages.map(language => <option key={language.code} value={language.code}>{language.label || language.name}</option>)}
                </select></label>
              </div>
            </>}
            {!isOllama && !specialized && <label className="field">鉴权
              <select aria-label="鉴权" value={profile.auth} onChange={event => editProfile({ auth: event.target.value as Profile['auth'] })}>
                <option value="bearer">Authorization: Bearer</option><option value="api-key">api-key</option><option value="none">不使用密钥</option>
              </select>
            </label>}
            {libre && <label className="field">鉴权<select aria-label="鉴权" value={profile.auth}
              onChange={event => editProfile({ auth: event.target.value as Profile['auth'] })}>
              <option value="none">不使用密钥</option><option value="libre-key">实例 API 密钥</option>
            </select></label>}
            {specialized?.protocol === 'azure' && <label className="field">Azure 资源区域<input value={specialized.region || ''}
              onChange={event => editProtocol({ region: event.target.value })} maxLength={40} placeholder="例如 eastasia，全局资源可留空" spellCheck={false} /></label>}
            {serviceLanguages && !qwenMt && specialized && <>
              <div className="compact-fields">
                <label className="field">源语言<input list="translation-language-codes" value={specialized.sourceLanguage || ''} maxLength={24}
                  onChange={event => editProtocol({ sourceLanguage: event.target.value })} placeholder="留空自动检测" spellCheck={false} /></label>
                <label className="field">目标语言<input list="translation-language-codes" value={specialized.targetLanguage || ''} maxLength={24}
                  onChange={event => editProtocol({ targetLanguage: event.target.value })} placeholder="填写语言代码" spellCheck={false} /></label>
                <datalist id="translation-language-codes">
                  {(languages.length ? languages.map(item => [item.code, item.name]) : commonLanguages)
                    .map(([code, name]) => <option key={code} value={code} label={name} />)}
                </datalist>
              </div>
              {libre && <div className="panel-actions"><button type="button" className="btn-secondary" disabled={!profile.baseUrl.trim() || !!busy}
                onClick={() => void run('languages')}>读取语言列表</button></div>}
              <p className="muted">可填写服务支持的语言代码，例如 zh-Hans、zh-Hant 或 en。译文以纯文本显示。</p>
            </>}
            {isOllama && <p className="muted">仅回环地址。读取本机模型列表后选择模型。</p>}
            {!serviceLanguages && <label className="field">模型
              {isOllama && ollamaModelsRoute === route ? <select aria-label="模型" value={profile.model} onChange={event => editProfile({ model: event.target.value })}>
                <option value="">选择已下载的模型</option>
                {profile.model && !models.includes(profile.model) && <option value={profile.model} disabled>{profile.model}（未列出）</option>}
                {models.map(id => <option key={id} value={id}>{id}</option>)}
              </select> : <input aria-label="模型" list="api-models" value={profile.model} disabled={isOllama} maxLength={256}
                onChange={event => editProfile({ model: event.target.value })} placeholder={isOllama ? '请先读取本机模型' : '选择或填写服务提供的模型名称'} spellCheck={false} />}
              <datalist id="api-models">{models.map(id => <option key={id} value={id} />)}</datalist>
            </label>}
            {bailianRequiresStreaming(profile) && <p className="muted">此百炼模型使用流式响应。</p>}
            {profile.auth !== 'none' && <fieldset className="key-settings">
              <legend>API 密钥</legend>
              <p className="muted">{canReuseKey ? status?.mode === 'session' ? '已配置会话密钥。' : '已配置 Windows 凭据。' :
                status?.mode === 'unavailable' ? 'Windows 凭据管理器不可用。可填写密钥并选择仅本次会话。' :
                  '此配置与地址尚无可用密钥。可填写密钥后测试，保存设置时提交。'}</p>
              <label className="field">输入新密钥<input ref={keyInput} type="password" autoComplete="off" spellCheck={false} disabled={!!blocked}
                onChange={event => {
                  setKeyFilled(!!event.target.value.trim());
                  setPendingProof('');
                  setVerified(previous => ({ ...previous, [profile.id]: '' }));
                  cancelTest();
                  setResult(null);
                  setError('');
                  setNotice('');
                }} /></label>
              <label className="checkbox"><input type="checkbox" checked={sessionOnly}
                onChange={event => setSessionOnly(event.target.checked)} />仅本次会话</label>
              {canReuseKey && <button type="button" className="btn-danger" disabled={apiDirty || !!busy} onClick={() => void deleteKey()}>删除密钥</button>}
            </fieldset>}
            <div className="panel-actions">
              {!serviceLanguages && <button type="button" className="btn-secondary" disabled={!canConnect || !!busy} onClick={() => void run('models')}>读取模型列表</button>}
              <button type="button" className="btn-secondary" disabled={disabledTest} onClick={() => void run('test')}>测试连接（发送固定短句）</button>
              {!serviceLanguages && <button type="button" className="btn-secondary" disabled={disabledTest} onClick={() => void run('math-test')}>测试公式（固定样例）</button>}
            </div>
            <p className="muted">连接测试只发送固定样例。在线服务可能产生费用，失败后可手动重试。</p>
          </fieldset>
          <div className="panel-actions settings-save-bar">
            {dirty && <span className="settings-dirty"><i className="dirty-dot" />有未保存更改</span>}
            {apiDirty && <button type="button" className="btn-secondary" disabled={saving} onClick={discardServiceDraft}>放弃服务更改</button>}
            {savedProfile && <>
              <button type="button" className="btn-secondary"
                disabled={dirty || saving || savedConfig.activeId === profile.id || disabledTest}
                onClick={() => void save({ ...config, activeId: profile.id }, '已设为当前服务。')}>设为当前服务</button>
              <button type="button" className="btn-danger" disabled={dirty || saving || !!busy}
                onClick={() => setConfirmDelete(true)}>删除服务配置</button>
            </>}
            <button type="button" className="btn-primary" disabled={!dirty || saving || !!busy || saveBlocked} onClick={saveDraft}>{migrating ? '确认迁移' : '保存配置'}</button>
          </div>
          {confirmDelete && <div role="alert">
            <p>删除「{profile.name}」及其密钥？{savedConfig.activeId === profile.id && '删除后请另选当前服务。'}</p>
            <button type="button" disabled={saving} onClick={() => setConfirmDelete(false)}>保留服务</button>
            <button type="button" className="btn-danger" disabled={saving} onClick={() => void save({
              ...config, activeId: config.activeId === profile.id ? '' : config.activeId,
              profiles: config.profiles.filter(item => item.id !== profile.id),
            }, '服务配置已删除。')}>确认删除服务</button>
          </div>}
        </>}
      </>}
    </div>
    {section === 'translation' && <>
      <h2>翻译偏好</h2>
      <fieldset className="api-settings" disabled={saving}>
        {serviceLanguagesActive ? <p>在「翻译配置」中设置当前服务的源语言和目标语言。</p> : <>
        <label className="field">目标语言<input value={config.targetLanguage} maxLength={50} onChange={event => editPreference({ targetLanguage: event.target.value })} /></label>
        <div className="translation-preferences">
          {bailianRequiresStreaming(activeService) ? <p className="muted">当前百炼模型使用流式响应。</p> :
            <label className="checkbox"><input type="checkbox" checked={config.streaming !== false} onChange={event => editPreference({ streaming: event.target.checked })} />流式输出</label>}
          <label>回答样式 <select aria-label="回答样式" value={config.answerStyle || 'concise'} onChange={event => editPreference({ answerStyle: event.target.value as 'concise' | 'detailed' })}>
            <option value="concise">普通译文</option><option value="detailed">长回答与术语说明</option>
          </select></label>
        </div>
        </>}
        <label className="checkbox"><input type="checkbox" checked={automatic} onChange={event => onAutomatic(event.target.checked)} />选中文字后自动翻译（仅本次运行，可能产生费用）</label>
        <p className="muted">Ctrl+Shift+Enter 翻译选区。切换当前服务后可重新启用自动翻译。</p>
        {!serviceLanguagesActive && <Disclosure label="提示词与术语">
          <div className="prompt-presets">
            {([['general', '通用'], ['academic', '学术'], ['ai', '计算机 / AI']] as const).map(([id, label]) => (
              <button type="button" className="btn-secondary" key={id} onClick={() => editPreference({ prompt: prompts[id] })}>{label}</button>
            ))}
          </div>
          <label className="field">翻译要求<textarea rows={5} value={config.prompt} maxLength={6000} onChange={event => editPreference({ prompt: event.target.value })} /></label>
          <label className="field">术语表（每行 原词=译法）<textarea rows={4} value={config.glossary} maxLength={6000} placeholder="segmentation=分割" onChange={event => editPreference({ glossary: event.target.value })} /></label>
        </Disclosure>}
        <div className="compact-fields">
          <label className="field">超时（秒）<input type="number" min={5} max={180} value={config.timeoutSeconds} onChange={event => editPreference({ timeoutSeconds: Number(event.target.value) })} /></label>
          {!serviceLanguagesActive && <label className="field">输出 token 上限<input type="number" min={128} max={32768} value={config.maxTokens} onChange={event => editPreference({ maxTokens: Number(event.target.value) })} /></label>}
        </div>
      </fieldset>
      <div className="panel-actions settings-save-bar">
        {dirty && <span className="settings-dirty"><i className="dirty-dot" />有未保存更改</span>}
        <button type="button" className="btn-primary" disabled={!dirty || saving || !!busy || saveBlocked} onClick={saveDraft}>保存设置</button>
      </div>
    </>}
    {!!busy && <div role="status" className="panel-actions"><span>{busy === 'models' ? '正在读取模型…' : busy === 'languages' ? '正在读取语言…' : '正在测试…'}</span>
      <button type="button" className="btn-secondary" onClick={() => { cancelTest(); setNotice('已取消请求。'); }}>取消测试</button></div>}
    {section === 'api' && !catalog && result && <TranslationOutput key={result.response.requestId} result={result} copy={copy}
      showMetadata={showMetadata} showOriginal={showOriginal} retry={() => void run(result.testKind || 'test')} disabled={!canConnect || !!busy || saving} />}
    {error && <p className="panel-error" role="alert">{error}</p>}
    {notice && <p className="muted" role="status">{notice}</p>}
  </section>;
}
