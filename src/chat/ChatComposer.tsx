import type { FormEvent, RefObject } from 'react';
import { Add16Regular, Checkmark16Regular, ChevronLeft16Regular, Dismiss16Regular, Send16Filled, Stop16Filled } from '@fluentui/react-icons';
import { ModelSelector, type ModelOption, type ModelSelectorGroup } from '../ai/ModelSelector';
import { CHATGPT_OAUTH_PROVIDER_ID } from '../ai/types';
import { Disclosure } from '../ui/Disclosure';
import { DocumentKindIcon } from '../ui/DocumentKindIcon';
import type { ChatCommand, Material, MaterialMode } from './model';
import { REASONING_EFFORT_LABELS, REASONING_EFFORT_OPTIONS, type ReasoningEffort, type ReasoningEffortSetting } from './reasoning';

export type ChatDocumentChoice = { id: string; name: string; kind: string };
export type ChatPickerMode = 'materials' | 'commands' | 'model' | 'effort' | null;

const PICKER_LABELS = { materials: '资料选择', commands: '可用快捷命令', model: '模型选择', effort: '思考强度' } as const;

type Props = {
  choicesId: string; choicesRef: RefObject<HTMLDivElement | null>; textareaRef: RefObject<HTMLTextAreaElement | null>;
  picker: ChatPickerMode; source: ChatDocumentChoice | null; adding: boolean;
  documents: ChatDocumentChoice[]; matchingDocuments: ChatDocumentChoice[]; matchingCommands: ChatCommand[];
  modelGroups: ModelSelectorGroup[]; selectedProviderId: string; effectiveModelId: string;
  displayedButtonLabel: string; displayedButtonTitle: string;
  availableReasoningEfforts: readonly ReasoningEffort[]; reasoningEffort: ReasoningEffortSetting;
  message: string; loadError: string; saveError: string; allowUnsavedClose: boolean; foreignTurns: number;
  busy: boolean; clearing: boolean; ready: boolean; canSend: boolean;
  approvedRoute: string | null; destinationKey: string; isChatGpt: boolean; selectedGpt: boolean; catalogError: string;
  materials: Material[]; command: ChatCommand | null; draft: string; sendShortcut: 'enter' | 'ctrl-enter';
  onSubmit: (event: FormEvent) => void; onSetPicker: (mode: ChatPickerMode) => void;
  onTogglePicker: (mode: Exclude<ChatPickerMode, null>) => void; onSetSource: (doc: ChatDocumentChoice | null) => void;
  onAddMaterial: (doc: ChatDocumentChoice, mode: MaterialMode) => void; onChooseCommand: (command: ChatCommand) => void;
  onSelectModelOption: (option: ModelOption) => void; onSelectReasoningEffort: (effort: ReasoningEffortSetting) => void;
  onOpenSettings: (providerId?: string) => void; onRetryLoad: () => void; onRetrySave: () => void;
  onAllowUnsavedClose: () => void; onApproveRoute: (checked: boolean) => void;
  onRemoveMaterial: (id: string) => void; onClearCommand: () => void;
  onEditDraft: (value: string) => void; onCancel: () => void; onOpenChatGptUsage: () => void;
};

export function ChatComposer(p: Props) {
  const { picker, source, choicesRef, textareaRef } = p;
  return (
    <form className="chat-form" onSubmit={p.onSubmit}
      onBlur={e => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) p.onSetPicker(null); }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.keyCode === 229 || !picker) return;
        if (e.key === 'Escape') {
          e.preventDefault(); e.stopPropagation(); p.onSetPicker(null);
          const toggle = e.currentTarget.querySelector<HTMLButtonElement>('.chat-composer-actions [aria-expanded="true"]');
          (e.target !== textareaRef.current && toggle ? toggle : textareaRef.current)?.focus();
        } else if (e.target instanceof HTMLButtonElement && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && picker !== 'model') {
          const buttons = Array.from(choicesRef.current?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? []);
          const index = buttons.indexOf(e.target);
          if (!buttons.length || (index < 0 && e.target.getAttribute('aria-expanded') !== 'true')) return;
          e.preventDefault();
          buttons[e.key === 'ArrowDown' ? (index + 1) % buttons.length : (index <= 0 ? buttons.length - 1 : index - 1)].focus();
        }
      }}>
      {picker && (
        <div className={`chat-picker${picker === 'model' ? ' chat-picker-model' : picker === 'effort' ? ' chat-picker-effort' : ''}`}
          id={p.choicesId} ref={choicesRef} role="group" aria-label={PICKER_LABELS[picker]}>
          {picker === 'materials' && (source ? <>
            <button type="button" className="chat-picker-back" onClick={() => p.onSetSource(null)} title={source.name}>
              <ChevronLeft16Regular />{source.name}
            </button>
            <button type="button" disabled={p.adding} onClick={() => p.onAddMaterial(source, 'selection')}>加入选区</button>
            <button type="button" disabled={p.adding} onClick={() => p.onAddMaterial(source, source.kind === 'pdf' ? 'page' : 'document')}>
              {source.kind === 'pdf' ? '加入当前页' : '加入全文'}
            </button>
          </> : p.matchingDocuments.length ? p.matchingDocuments.map(item => (
            <button type="button" key={item.id} onClick={() => { p.onSetSource(item); textareaRef.current?.focus(); }} title={item.name}>
              <DocumentKindIcon kind={item.kind === 'pdf' || item.kind === 'markdown' || item.kind === 'txt' ? item.kind : 'other'} />
              {item.name}
            </button>
          )) : <p>{p.documents.length ? '没有匹配的文档' : '请先打开文档'}</p>)}

          {picker === 'commands' && (p.matchingCommands.length
            ? p.matchingCommands.map(item => <button type="button" key={item.name} onClick={() => p.onChooseCommand(item)} title={item.instruction}>/{item.name}</button>)
            : <p>没有匹配的快捷命令</p>)}

          {picker === 'model' && (
            <ModelSelector groups={p.modelGroups} selectedProviderId={p.selectedProviderId} selectedModelId={p.effectiveModelId}
              onSelect={p.onSelectModelOption}
              onManage={() => { p.onSetPicker(null); p.onOpenSettings(); }}
              onClose={() => { p.onSetPicker(null); textareaRef.current?.focus(); }} />
          )}

          {picker === 'effort' && REASONING_EFFORT_OPTIONS
            .filter(opt => opt.value === 'default' || p.availableReasoningEfforts.includes(opt.value))
            .map(opt => {
              const selected = opt.value === p.reasoningEffort;
              return (
                <button type="button" key={opt.value} className={`chat-effort-option${selected ? ' is-selected' : ''}`}
                  aria-pressed={selected} onClick={() => p.onSelectReasoningEffort(opt.value)}>
                  <span className="chat-effort-option-main"><span>{opt.label}</span><small>{opt.hint}</small></span>
                  {selected && <Checkmark16Regular />}
                </button>
              );
            })}
        </div>
      )}

      {p.message && <p className="chat-notice" role="status">{p.message}</p>}
      {p.loadError && (
        <div className="chat-notice chat-save-status" role="alert">
          <p>无法读取对话。{p.loadError}</p>
          <button type="button" className="btn-secondary" onClick={p.onRetryLoad}>重试读取对话</button>
        </div>
      )}
      {p.saveError && (
        <div className="chat-notice chat-save-status" role="alert">
          <p>对话保存失败，当前内容仍在这个标签中。{p.saveError}</p>
          <button type="button" className="btn-secondary" disabled={p.busy} onClick={p.onRetrySave}>重试保存对话</button>
          <button type="button" className="btn-secondary" disabled={p.busy || p.allowUnsavedClose} onClick={p.onAllowUnsavedClose}>关闭时放弃未保存内容</button>
        </div>
      )}
      {p.foreignTurns > 0 && !p.busy && (
        <div className="chat-route-notice">
          <p>有 {p.foreignTurns} 轮历史来自其他服务、账户或配置。默认留在本机。</p>
          <label>
            <input type="checkbox" checked={p.approvedRoute === p.destinationKey} onChange={e => p.onApproveRoute(e.target.checked)} />
            本次也允许发送这些历史中的问题、回复和附加片段
          </label>
        </div>
      )}
      {p.isChatGpt && p.catalogError && !p.message && <p className="chat-notice" role="status">{p.catalogError}</p>}

      {!!p.materials.length && (
        <ul className="chat-materials">
          {p.materials.map(item => (
            <li key={item.id}>
              <Disclosure label={item.name + (item.page ? ` · 第 ${item.page} 页` : item.line ? ` · 第 ${item.line} 行` : '')}>
                <p className="selection">{item.text}</p>
              </Disclosure>
              <button type="button" aria-label={`移除资料 ${item.name}`} title="移除资料" onClick={() => p.onRemoveMaterial(item.id)}><Dismiss16Regular /></button>
            </li>
          ))}
        </ul>
      )}
      {p.command && (
        <button type="button" className="chat-command-chip" title="移除快捷命令" onClick={p.onClearCommand}>
          /{p.command.name}<Dismiss16Regular />
        </button>
      )}
      <textarea ref={textareaRef} aria-label="对话输入" placeholder="输入消息…" value={p.draft} rows={3} maxLength={12000}
        onChange={e => p.onEditDraft(e.target.value)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if ((picker === 'materials' || picker === 'commands') && (e.key === 'ArrowDown' || (e.key === 'Enter' && !e.shiftKey))) {
            const first = choicesRef.current?.querySelector<HTMLButtonElement>(source ? 'button:enabled:not(.chat-picker-back)' : 'button:enabled');
            if (first) { e.preventDefault(); if (e.key === 'Enter') first.click(); else first.focus(); return; }
          }
          if (e.key === 'Enter' && !e.shiftKey && (p.sendShortcut === 'enter' || e.ctrlKey || e.metaKey)) {
            e.preventDefault(); e.currentTarget.form?.requestSubmit();
          }
        }} />
      <div className="chat-composer-actions">
        <button className="chat-composer-icon chat-add-material" type="button" aria-label="添加资料" title="添加资料（@）"
          aria-expanded={picker === 'materials'} aria-controls={picker === 'materials' ? p.choicesId : undefined}
          onClick={() => p.onTogglePicker('materials')}><Add16Regular /></button>
        <button type="button" className="chat-model-select" aria-label="选择模型"
          aria-expanded={picker === 'model'} aria-controls={picker === 'model' ? p.choicesId : undefined}
          title={p.displayedButtonTitle} onClick={() => p.onTogglePicker('model')}><span>{p.displayedButtonLabel}</span></button>
        <button type="button"
          className={`chat-effort-select${p.reasoningEffort !== 'default' ? ' is-active' : ''}${!p.availableReasoningEfforts.length ? ' is-readonly' : ''}`}
          aria-label="思考强度" aria-expanded={p.availableReasoningEfforts.length ? picker === 'effort' : undefined}
          aria-controls={p.availableReasoningEfforts.length && picker === 'effort' ? p.choicesId : undefined}
          disabled={!p.availableReasoningEfforts.length}
          title={p.availableReasoningEfforts.length ? `思考强度：${REASONING_EFFORT_LABELS[p.reasoningEffort]}` : '思考强度：Default（当前模型暂不支持手动分级）'}
          onClick={() => { if (p.availableReasoningEfforts.length) p.onTogglePicker('effort'); }}>
          <span>{REASONING_EFFORT_LABELS[p.reasoningEffort]}</span>
        </button>
        {p.busy ? (
          <button className="chat-send chat-stop btn-secondary" type="button" aria-label="停止生成" title="停止生成" onClick={p.onCancel}><Stop16Filled /></button>
        ) : (
          <button type="submit" className="chat-send primary" aria-label="发送"
            title={p.sendShortcut === 'enter' ? '发送（Enter）' : '发送（Ctrl + Enter）'}
            disabled={!p.ready || p.clearing || p.adding || !p.canSend || !p.effectiveModelId}><Send16Filled /></button>
        )}
      </div>
      {p.isChatGpt && (
        <div className="chatgpt-plan">
          <span>{p.selectedGpt ? '正在使用 ChatGPT 订阅' : 'ChatGPT 订阅'}</span>
          {p.selectedGpt
            ? <button type="button" onClick={p.onOpenChatGptUsage}>管理 ChatGPT 用量</button>
            : <button type="button" onClick={() => p.onOpenSettings(CHATGPT_OAUTH_PROVIDER_ID)}>登录 ChatGPT</button>}
        </div>
      )}
    </form>
  );
}
