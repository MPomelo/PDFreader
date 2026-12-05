import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { SecretStatus } from '../translation/client';

export const SAVED_SECRET_MASK = '••••••••••••••••';

export type PendingSecret = { key: string; sessionOnly: boolean };

export type ApiKeyFieldProps = {
  /** 切换服务或配置时用于自动清空密码输入框 */
  resetKey: string;
  status: SecretStatus | null;
  statusPrefix?: string;
  statusSuffix?: string;
  missingText?: string;
  unavailableText?: string;
  legend?: string;
  inputLabel?: string;
  inputPlaceholder?: string;
  sessionOnlyLabel?: string;
  saveLabel?: string;
  deleteLabel?: string;
  disabled?: boolean;
  deleteDisabled?: boolean;
  extraActions?: ReactNode;
  feedback?: string;
  /** 通知父组件当前是否有未单独点击保存的输入密钥，便于“一次性保存”一并提交 */
  onPendingChange?: (pending: PendingSecret | null) => void;
  onSave: (key: string, sessionOnly: boolean) => Promise<void> | void;
  onDelete: () => Promise<void> | void;
};

function describeStatus(status: SecretStatus | null, missingText: string, unavailableText: string) {
  if (status?.available) {
    return status.mode === 'session' ? '已配置 · 仅本次会话' : '已配置 · Windows 凭据管理器';
  }
  if (status?.mode === 'unavailable') return unavailableText;
  return missingText;
}

export function ApiKeyField({
  resetKey,
  status,
  statusPrefix = '',
  statusSuffix = '',
  missingText = '尚未配置可用密钥。',
  unavailableText = '凭据管理器不可用，可选择仅本次会话。',
  legend = 'API 密钥',
  inputLabel = 'API 密钥',
  inputPlaceholder,
  sessionOnlyLabel = '仅本次会话（不保存本次密钥）',
  saveLabel = '保存密钥',
  deleteLabel = '删除密钥',
  disabled = false,
  deleteDisabled = false,
  extraActions,
  feedback,
  onPendingChange,
  onSave,
  onDelete,
}: ApiKeyFieldProps) {
  const [sessionOnly, setSessionOnly] = useState(false);
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const hasSaved = !!status?.available;

  useEffect(() => {
    if (inputRef.current) inputRef.current.value = '';
    setFocused(false);
    onPendingChange?.(null);
  }, [resetKey]);

  function reportPending(nextSessionOnly = sessionOnly) {
    const trimmed = inputRef.current?.value.trim() ?? '';
    onPendingChange?.(trimmed ? { key: trimmed, sessionOnly: nextSessionOnly } : null);
  }

  async function handleSave() {
    const input = inputRef.current;
    const value = input?.value ?? '';
    try {
      await onSave(value, sessionOnly);
    } finally {
      if (input) input.value = '';
      onPendingChange?.(null);
    }
  }

  const statusText = describeStatus(status, missingText, unavailableText);
  // 仅用固定长度圆点 placeholder 做视觉提示，不在 DOM value 中存放任何真实密钥或长度信息。
  const effectivePlaceholder = hasSaved
    ? (focused ? '已保存密钥，输入新内容可覆盖' : SAVED_SECRET_MASK)
    : inputPlaceholder;

  return <fieldset className="key-settings">
    <legend>{legend}</legend>
    <p className="muted">{statusPrefix}{statusText}{statusSuffix}</p>
    <label className="field">
      {inputLabel}
      <input
        ref={inputRef}
        type="password"
        className={hasSaved ? 'secret-saved' : undefined}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        placeholder={effectivePlaceholder}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={() => reportPending()}
      />
    </label>
    <label className="checkbox">
      <input
        type="checkbox"
        checked={sessionOnly}
        disabled={disabled}
        onChange={event => {
          const checked = event.target.checked;
          setSessionOnly(checked);
          reportPending(checked);
        }}
      />
      {sessionOnlyLabel}
    </label>
    <div className="panel-actions">
      <button type="button" className="btn-secondary" disabled={disabled} onClick={() => { void handleSave(); }}>{saveLabel}</button>
      <button type="button" className="btn-danger" disabled={disabled || deleteDisabled} onClick={() => { void onDelete(); }}>{deleteLabel}</button>
      {extraActions}
    </div>
    {feedback && <p className="muted" role="status">{feedback}</p>}
  </fieldset>;
}
