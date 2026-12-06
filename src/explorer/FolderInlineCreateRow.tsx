import type { MutableRefObject, RefObject } from 'react';
import { DocumentAdd16Regular, FolderAdd16Regular } from '@fluentui/react-icons';
import type { CreateEntryKind } from './ipc';

export type CreateDraftState = {
  kind: CreateEntryKind;
  parentRelativePath: string;
  value: string;
  error: string;
  submitting: boolean;
};

function previewAppendedTxt(raw: string): string | null {
  if (!raw || !raw.trim()) return null;
  if (/[\\/:*?"<>|]/.test(raw) || raw.endsWith('.') || raw.endsWith(' ')) return null;
  const lastDot = raw.lastIndexOf('.');
  if (lastDot <= 0) return `${raw}.txt`;
  return null;
}

type Props = {
  draft: CreateDraftState;
  level: number;
  inputRef: RefObject<HTMLInputElement | null>;
  composingRef: MutableRefObject<boolean>;
  onChangeValue: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
};

export function FolderInlineCreateRow({
  draft,
  level,
  inputRef,
  composingRef,
  onChangeValue,
  onSubmit,
  onCancel,
}: Props) {
  const locationLabel = draft.parentRelativePath ? `${draft.parentRelativePath}/` : '根目录';
  const appended = draft.kind === 'file' ? previewAppendedTxt(draft.value) : null;

  return (
    <div
      className="folder-create-card"
      style={{ marginInlineStart: `${Math.max(0, level - 2) * 10}px` }}
      onClick={event => event.stopPropagation()}
    >
      <div className="folder-create-header">
        <span className="folder-create-icon" aria-hidden="true">
          {draft.kind === 'directory' ? <FolderAdd16Regular /> : <DocumentAdd16Regular />}
        </span>
        <span className="folder-create-location" title={locationLabel}>
          {draft.kind === 'directory' ? '新建文件夹' : '新建文件'} · 位置：{locationLabel}
        </span>
      </div>
      <div className="folder-create-input-row">
        <input
          ref={inputRef}
          type="text"
          className="folder-create-input"
          aria-label={draft.kind === 'directory' ? '新建文件夹名称' : '新建文件名称'}
          placeholder={draft.kind === 'directory' ? '输入文件夹名称' : '输入文件名（默认 .txt，支持 .md）'}
          value={draft.value}
          disabled={draft.submitting}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onChange={event => onChangeValue(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || composingRef.current) return;
            if (event.key === 'Enter') {
              event.preventDefault();
              onSubmit();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              onCancel();
            }
          }}
        />
      </div>
      {appended && <div className="folder-create-preview">将创建为：{appended}</div>}
      {draft.error && (
        <div className="folder-create-error" role="alert">
          {draft.error}
        </div>
      )}
      <div className="folder-create-actions">
        <button type="button" className="btn-soft" disabled={draft.submitting} onClick={onSubmit}>
          {draft.submitting ? '正在创建…' : '创建'}
        </button>
        <button type="button" className="btn-secondary" disabled={draft.submitting} onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  );
}
