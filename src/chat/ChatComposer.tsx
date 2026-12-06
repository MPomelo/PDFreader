import type { FormEvent, RefObject } from 'react';
import {
  Add16Regular,
  Checkmark16Regular,
  ChevronLeft16Regular,
  Dismiss16Regular,
  Send16Filled,
  Stop16Filled,
} from '@fluentui/react-icons';
import { ModelSelector, type ModelOption, type ModelSelectorGroup } from '../ai/ModelSelector';
import { CHATGPT_OAUTH_PROVIDER_ID } from '../ai/types';
import { Disclosure } from '../ui/Disclosure';
import { DocumentKindIcon } from '../ui/DocumentKindIcon';
import type { ChatCommand, Material, MaterialMode } from './model';
import {
  REASONING_EFFORT_LABELS,
  REASONING_EFFORT_OPTIONS,
  type ReasoningEffort,
  type ReasoningEffortSetting,
} from './reasoning';

export type ChatDocumentChoice = { id: string; name: string; kind: string };
export type ChatPickerMode = 'materials' | 'commands' | 'model' | 'effort' | null;

type Props = {
  choicesId: string;
  choicesRef: RefObject<HTMLDivElement | null>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  picker: ChatPickerMode;
  source: ChatDocumentChoice | null;
  adding: boolean;
  documents: ChatDocumentChoice[];
  matchingDocuments: ChatDocumentChoice[];
  matchingCommands: ChatCommand[];
  modelGroups: ModelSelectorGroup[];
  selectedProviderId: string;
  effectiveModelId: string;
  displayedButtonLabel: string;
  displayedButtonTitle: string;
  availableReasoningEfforts: readonly ReasoningEffort[];
  reasoningEffort: ReasoningEffortSetting;
  message: string;
  loadError: string;
  saveError: string;
  allowUnsavedClose: boolean;
  foreignTurns: number;
  busy: boolean;
  clearing: boolean;
  ready: boolean;
  canSend: boolean;
  approvedRoute: string | null;
  destinationKey: string;
  isChatGpt: boolean;
  selectedGpt: boolean;
  catalogError: string;
  materials: Material[];
  command: ChatCommand | null;
  draft: string;
  sendShortcut: 'enter' | 'ctrl-enter';
  onSubmit: (event: FormEvent) => void;
  onSetPicker: (mode: ChatPickerMode) => void;
  onTogglePicker: (mode: Exclude<ChatPickerMode, null>) => void;
  onSetSource: (doc: ChatDocumentChoice | null) => void;
  onAddMaterial: (doc: ChatDocumentChoice, mode: MaterialMode) => void;
  onChooseCommand: (command: ChatCommand) => void;
  onSelectModelOption: (option: ModelOption) => void;
  onSelectReasoningEffort: (effort: ReasoningEffortSetting) => void;
  onOpenSettings: (providerId?: string) => void;
  onRetryLoad: () => void;
  onRetrySave: () => void;
  onAllowUnsavedClose: () => void;
  onApproveRoute: (checked: boolean) => void;
  onRemoveMaterial: (id: string) => void;
  onClearCommand: () => void;
  onEditDraft: (value: string) => void;
  onCancel: () => void;
  onOpenChatGptUsage: () => void;
};

export function ChatComposer({
  choicesId,
  choicesRef,
  textareaRef,
  picker,
  source,
  adding,
  documents,
  matchingDocuments,
  matchingCommands,
  modelGroups,
  selectedProviderId,
  effectiveModelId,
  displayedButtonLabel,
  displayedButtonTitle,
  availableReasoningEfforts,
  reasoningEffort,
  message,
  loadError,
  saveError,
  allowUnsavedClose,
  foreignTurns,
  busy,
  clearing,
  ready,
  canSend,
  approvedRoute,
  destinationKey,
  isChatGpt,
  selectedGpt,
  catalogError,
  materials,
  command,
  draft,
  sendShortcut,
  onSubmit,
  onSetPicker,
  onTogglePicker,
  onSetSource,
  onAddMaterial,
  onChooseCommand,
  onSelectModelOption,
  onSelectReasoningEffort,
  onOpenSettings,
  onRetryLoad,
  onRetrySave,
  onAllowUnsavedClose,
  onApproveRoute,
  onRemoveMaterial,
  onClearCommand,
  onEditDraft,
  onCancel,
  onOpenChatGptUsage,
}: Props) {
  return (
    <form
      className="chat-form"
      onSubmit={onSubmit}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
          onSetPicker(null);
        }
      }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229 || !picker) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onSetPicker(null);
          const toggle = event.currentTarget.querySelector<HTMLButtonElement>(
            '.chat-composer-actions [aria-expanded="true"]',
          );
          if (event.target !== textareaRef.current && toggle) toggle.focus();
          else textareaRef.current?.focus();
        } else if (
          event.target instanceof HTMLButtonElement &&
          (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
          picker !== 'model'
        ) {
          const buttons = Array.from(
            choicesRef.current?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? [],
          );
          if (!buttons.length) return;
          const index = buttons.indexOf(event.target);
          if (index < 0 && event.target.getAttribute('aria-expanded') !== 'true') return;
          event.preventDefault();
          const next =
            event.key === 'ArrowDown'
              ? (index + 1) % buttons.length
              : index <= 0
                ? buttons.length - 1
                : index - 1;
          buttons[next].focus();
        }
      }}
    >
      {picker && (
        <div
          className={`chat-picker${picker === 'model' ? ' chat-picker-model' : picker === 'effort' ? ' chat-picker-effort' : ''}`}
          id={choicesId}
          ref={choicesRef}
          role="group"
          aria-label={
            {
              materials: '资料选择',
              commands: '可用快捷命令',
              model: '模型选择',
              effort: '思考强度',
            }[picker]
          }
        >
          {picker === 'materials' &&
            (source ? (
              <>
                <button
                  type="button"
                  className="chat-picker-back"
                  onClick={() => onSetSource(null)}
                  title={source.name}
                >
                  <ChevronLeft16Regular />
                  {source.name}
                </button>
                <button
                  type="button"
                  disabled={adding}
                  onClick={() => onAddMaterial(source, 'selection')}
                >
                  加入选区
                </button>
                {source.kind === 'pdf' ? (
                  <button
                    type="button"
                    disabled={adding}
                    onClick={() => onAddMaterial(source, 'page')}
                  >
                    加入当前页
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={adding}
                    onClick={() => onAddMaterial(source, 'document')}
                  >
                    加入全文
                  </button>
                )}
              </>
            ) : matchingDocuments.length ? (
              matchingDocuments.map(item => (
                <button
                  type="button"
                  key={item.id}
                  onClick={() => {
                    onSetSource(item);
                    textareaRef.current?.focus();
                  }}
                  title={item.name}
                >
                  <DocumentKindIcon
                    kind={
                      item.kind === 'pdf' || item.kind === 'markdown' || item.kind === 'txt'
                        ? item.kind
                        : 'other'
                    }
                  />
                  {item.name}
                </button>
              ))
            ) : (
              <p>{documents.length ? '没有匹配的文档' : '请先打开文档'}</p>
            ))}
          {picker === 'commands' &&
            (matchingCommands.length ? (
              matchingCommands.map(item => (
                <button
                  type="button"
                  key={item.name}
                  onClick={() => onChooseCommand(item)}
                  title={item.instruction}
                >
                  /{item.name}
                </button>
              ))
            ) : (
              <p>没有匹配的快捷命令</p>
            ))}
          {picker === 'model' && (
            <ModelSelector
              groups={modelGroups}
              selectedProviderId={selectedProviderId}
              selectedModelId={effectiveModelId}
              onSelect={onSelectModelOption}
              onManage={() => {
                onSetPicker(null);
                onOpenSettings();
              }}
              onClose={() => {
                onSetPicker(null);
                textareaRef.current?.focus();
              }}
            />
          )}
          {picker === 'effort' &&
            REASONING_EFFORT_OPTIONS.filter(
              option => option.value === 'default' || availableReasoningEfforts.includes(option.value),
            ).map(option => {
              const selected = option.value === reasoningEffort;
              return (
                <button
                  type="button"
                  key={option.value}
                  className={`chat-effort-option${selected ? ' is-selected' : ''}`}
                  aria-pressed={selected}
                  onClick={() => onSelectReasoningEffort(option.value)}
                >
                  <span className="chat-effort-option-main">
                    <span>{option.label}</span>
                    <small>{option.hint}</small>
                  </span>
                  {selected && <Checkmark16Regular />}
                </button>
              );
            })}
        </div>
      )}

      {message && (
        <p className="chat-notice" role="status">
          {message}
        </p>
      )}
      {loadError && (
        <div className="chat-notice chat-save-status" role="alert">
          <p>无法读取对话。{loadError}</p>
          <button type="button" className="btn-secondary" onClick={onRetryLoad}>
            重试读取对话
          </button>
        </div>
      )}
      {saveError && (
        <div className="chat-notice chat-save-status" role="alert">
          <p>对话保存失败，当前内容仍在这个标签中。{saveError}</p>
          <button type="button" className="btn-secondary" disabled={busy} onClick={onRetrySave}>
            重试保存对话
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={busy || allowUnsavedClose}
            onClick={onAllowUnsavedClose}
          >
            关闭时放弃未保存内容
          </button>
        </div>
      )}
      {foreignTurns > 0 && !busy && (
        <div className="chat-route-notice">
          <p>有 {foreignTurns} 轮历史来自其他服务、账户或配置。默认留在本机。</p>
          <label>
            <input
              type="checkbox"
              checked={approvedRoute === destinationKey}
              onChange={event => onApproveRoute(event.target.checked)}
            />
            本次也允许发送这些历史中的问题、回复和附加片段
          </label>
        </div>
      )}
      {isChatGpt && catalogError && !message && (
        <p className="chat-notice" role="status">
          {catalogError}
        </p>
      )}
      {!!materials.length && (
        <ul className="chat-materials">
          {materials.map(item => (
            <li key={item.id}>
              <Disclosure
                label={
                  item.name +
                  (item.page ? ' · 第 ' + item.page + ' 页' : item.line ? ' · 第 ' + item.line + ' 行' : '')
                }
              >
                <p className="selection">{item.text}</p>
              </Disclosure>
              <button
                type="button"
                aria-label={`移除资料 ${item.name}`}
                title="移除资料"
                onClick={() => onRemoveMaterial(item.id)}
              >
                <Dismiss16Regular />
              </button>
            </li>
          ))}
        </ul>
      )}
      {command && (
        <button
          type="button"
          className="chat-command-chip"
          title="移除快捷命令"
          onClick={onClearCommand}
        >
          /{command.name}
          <Dismiss16Regular />
        </button>
      )}
      <textarea
        ref={textareaRef}
        aria-label="对话输入"
        placeholder="输入消息…"
        value={draft}
        rows={3}
        maxLength={12000}
        onChange={event => onEditDraft(event.target.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (
            (picker === 'materials' || picker === 'commands') &&
            (event.key === 'ArrowDown' || (event.key === 'Enter' && !event.shiftKey))
          ) {
            const first = choicesRef.current?.querySelector<HTMLButtonElement>(
              source ? 'button:enabled:not(.chat-picker-back)' : 'button:enabled',
            );
            if (first) {
              event.preventDefault();
              if (event.key === 'Enter') first.click();
              else first.focus();
              return;
            }
          }
          if (
            event.key === 'Enter' &&
            !event.shiftKey &&
            (sendShortcut === 'enter' || event.ctrlKey || event.metaKey)
          ) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
      />
      <div className="chat-composer-actions">
        <button
          className="chat-composer-icon chat-add-material"
          type="button"
          aria-label="添加资料"
          title="添加资料（@）"
          aria-expanded={picker === 'materials'}
          aria-controls={picker === 'materials' ? choicesId : undefined}
          onClick={() => onTogglePicker('materials')}
        >
          <Add16Regular />
        </button>
        <button
          type="button"
          className="chat-model-select"
          aria-label="选择模型"
          aria-expanded={picker === 'model'}
          aria-controls={picker === 'model' ? choicesId : undefined}
          title={displayedButtonTitle}
          onClick={() => onTogglePicker('model')}
        >
          <span>{displayedButtonLabel}</span>
        </button>
        <button
          type="button"
          className={`chat-effort-select${reasoningEffort !== 'default' ? ' is-active' : ''}${
            !availableReasoningEfforts.length ? ' is-readonly' : ''
          }`}
          aria-label="思考强度"
          aria-expanded={availableReasoningEfforts.length ? picker === 'effort' : undefined}
          aria-controls={availableReasoningEfforts.length && picker === 'effort' ? choicesId : undefined}
          disabled={!availableReasoningEfforts.length}
          title={
            availableReasoningEfforts.length
              ? `思考强度：${REASONING_EFFORT_LABELS[reasoningEffort]}`
              : '思考强度：Default（当前模型暂不支持手动分级）'
          }
          onClick={() => {
            if (availableReasoningEfforts.length) onTogglePicker('effort');
          }}
        >
          <span>{REASONING_EFFORT_LABELS[reasoningEffort]}</span>
        </button>
        {busy ? (
          <button
            className="chat-send chat-stop btn-secondary"
            type="button"
            aria-label="停止生成"
            title="停止生成"
            onClick={onCancel}
          >
            <Stop16Filled />
          </button>
        ) : (
          <button
            type="submit"
            className="chat-send primary"
            aria-label="发送"
            title={sendShortcut === 'enter' ? '发送（Enter）' : '发送（Ctrl + Enter）'}
            disabled={!ready || clearing || adding || !canSend || !effectiveModelId}
          >
            <Send16Filled />
          </button>
        )}
      </div>
      {isChatGpt && (
        <div className="chatgpt-plan">
          <span>{selectedGpt ? '正在使用 ChatGPT 订阅' : 'ChatGPT 订阅'}</span>
          {selectedGpt ? (
            <button type="button" onClick={onOpenChatGptUsage}>
              管理 ChatGPT 用量
            </button>
          ) : (
            <button type="button" onClick={() => onOpenSettings(CHATGPT_OAUTH_PROVIDER_ID)}>
              登录 ChatGPT
            </button>
          )}
        </div>
      )}
    </form>
  );
}
