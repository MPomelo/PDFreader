import type { RefObject } from 'react';
import { AI_PROTOCOL_LABELS, AUTH_MODE_LABELS, suggestV1BaseUrl } from './presets';
import {
  SAVED_SECRET_MASK,
  type AiProtocol,
  type AiProvider,
  type AuthMode,
  type SecretStatus,
  type SystemRoleMode,
} from './types';
import { qwenMtLanguages, QWEN_MT_MODELS } from '../translation/client';
import { Disclosure } from '../ui/Disclosure';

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

type Props = {
  draft: AiProvider;
  dedicated: boolean;
  saving: boolean;
  hasSavedKey: boolean;
  currentSecretStatus: SecretStatus | undefined;
  keyInputRef: RefObject<HTMLInputElement | null>;
  keyFocused: boolean;
  sessionOnly: boolean;
  onUpdateDraft: (patch: Partial<AiProvider>) => void;
  onUpdateCompatibility: (patch: Partial<NonNullable<AiProvider['compatibility']>>) => void;
  onUpdateSpecialized: (patch: Partial<NonNullable<AiProvider['specialized']>>) => void;
  onDeleteSecret: () => void;
  onKeyFocusChange: (focused: boolean) => void;
  onKeyInputChange: (filled: boolean) => void;
  onSessionOnlyChange: (checked: boolean) => void;
};

export function ProviderConnectionCard({
  draft,
  dedicated,
  saving,
  hasSavedKey,
  currentSecretStatus,
  keyInputRef,
  keyFocused,
  sessionOnly,
  onUpdateDraft,
  onUpdateCompatibility,
  onUpdateSpecialized,
  onDeleteSecret,
  onKeyFocusChange,
  onKeyInputChange,
  onSessionOnlyChange,
}: Props) {
  const v1Suggestion = suggestV1BaseUrl(draft.baseUrl, draft.protocol);
  const qwenLanguages =
    draft.protocol === 'qwen-mt'
      ? qwenMtLanguages(draft.models.find(m => m.enabled)?.id || QWEN_MT_MODELS[0])
      : [];

  return (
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
                onUpdateDraft({ protocol: nextProto, auth: nextAuth });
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
              onChange={event => onUpdateDraft({ auth: event.target.value as AuthMode })}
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
          onChange={event => onUpdateDraft({ baseUrl: event.target.value })}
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
            onClick={() => onUpdateDraft({ baseUrl: v1Suggestion })}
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
            onChange={event => onUpdateSpecialized({ region: event.target.value })}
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
              onChange={event => onUpdateSpecialized({ sourceLanguage: event.target.value })}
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
              onChange={event => onUpdateSpecialized({ targetLanguage: event.target.value })}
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
                onChange={event => onUpdateSpecialized({ sourceLanguage: event.target.value })}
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
                onChange={event => onUpdateSpecialized({ targetLanguage: event.target.value })}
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
                onClick={onDeleteSecret}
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
              onFocus={() => onKeyFocusChange(true)}
              onBlur={() => onKeyFocusChange(false)}
              onChange={event => onKeyInputChange(!!event.target.value.trim())}
            />
          </label>
          <div className="ai-key-row">
            <label className="checkbox">
              <input
                type="checkbox"
                checked={sessionOnly}
                disabled={saving}
                onChange={event => onSessionOnlyChange(event.target.checked)}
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
                onChange={event => onUpdateDraft({ streaming: event.target.checked })}
              />
              启用流式输出（SSE）
            </label>
            <label className="checkbox" style={{ margin: '8px 0' }}>
              <input
                type="checkbox"
                checked={!!draft.compatibility?.forceNonStreaming}
                disabled={saving}
                onChange={event =>
                  onUpdateCompatibility({ forceNonStreaming: event.target.checked || undefined })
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
                      onUpdateCompatibility({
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
                      onUpdateCompatibility({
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
  );
}
