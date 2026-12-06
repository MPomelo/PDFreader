import {
  Add16Regular,
  ArrowDownload16Regular,
  Delete16Regular,
  History16Regular,
} from '@fluentui/react-icons';
import type { ConversationSummary } from './model';

type Props = {
  currentConversationId: string;
  showHistory: boolean;
  history: ConversationSummary[];
  confirmDeleteId: string;
  temporary: boolean;
  busy: boolean;
  clearing: boolean;
  ready: boolean;
  hasTurns: boolean;
  onToggleHistory: () => void;
  onToggleTemporary: (checked: boolean) => void;
  onExportMarkdown: () => void;
  onNew: () => void;
  onOpenHistory: (conversation: ConversationSummary) => void;
  onConfirmDeleteChange: (id: string) => void;
  onDeleteHistory: (conversationId: string) => void;
};

export function ChatHeader({
  currentConversationId,
  showHistory,
  history,
  confirmDeleteId,
  temporary,
  busy,
  clearing,
  ready,
  hasTurns,
  onToggleHistory,
  onToggleTemporary,
  onExportMarkdown,
  onNew,
  onOpenHistory,
  onConfirmDeleteChange,
  onDeleteHistory,
}: Props) {
  return (
    <>
      <div className="feature-toolbar chat-header">
        <button
          type="button"
          aria-label="对话历史"
          title="对话历史"
          aria-expanded={showHistory}
          onClick={onToggleHistory}
        >
          <History16Regular />
          <span>对话历史</span>
        </button>
        <label>
          <input
            type="checkbox"
            checked={temporary}
            disabled={busy || clearing || !ready}
            onChange={event => onToggleTemporary(event.target.checked)}
          />
          临时会话
        </label>
        <div className="chat-header-actions">
          {hasTurns && (
            <button
              type="button"
              className="chat-export"
              aria-label="导出 MD"
              title="导出 Markdown"
              onClick={onExportMarkdown}
            >
              <ArrowDownload16Regular />
              <span>导出 MD</span>
            </button>
          )}
          <button type="button" className="chat-new" aria-label="新对话" title="新对话" onClick={onNew}>
            <Add16Regular />
            <span>新对话</span>
          </button>
        </div>
      </div>

      {showHistory && (
        <ul className="chat-history">
          {history.length ? (
            history.map(conversation => {
              const title = conversation.title;
              const confirming = confirmDeleteId === conversation.id;
              return (
                <li className="chat-history-item" key={conversation.id}>
                  <button
                    type="button"
                    className="chat-history-open"
                    title={title}
                    onClick={() => onOpenHistory(conversation)}
                  >
                    <span>{title}</span>
                  </button>
                  {confirming ? (
                    <div className="chat-history-confirm">
                      <button
                        type="button"
                        className="btn-danger"
                        disabled={conversation.id === currentConversationId && busy}
                        onClick={() => onDeleteHistory(conversation.id)}
                      >
                        确认删除
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => onConfirmDeleteChange('')}
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="chat-history-delete"
                      aria-label={`删除 ${title}`}
                      title="删除对话"
                      disabled={conversation.id === currentConversationId && busy}
                      onClick={() => onConfirmDeleteChange(conversation.id)}
                    >
                      <Delete16Regular />
                    </button>
                  )}
                </li>
              );
            })
          ) : (
            <li className="chat-history-empty">暂无对话历史</li>
          )}
        </ul>
      )}
    </>
  );
}
