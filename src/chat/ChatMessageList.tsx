import { memo, useRef, type RefObject } from 'react';
import {
  ArrowClockwise16Regular,
  Copy16Regular,
  Settings16Regular,
} from '@fluentui/react-icons';
import { CHATGPT_OAUTH_PROVIDER_ID } from '../ai/types';
import { MarkdownRenderer } from '../translation/MarkdownRenderer';
import { Disclosure } from '../ui/Disclosure';
import { materialMarker, turnProviderName, type Material, type Turn } from './model';
import { REASONING_EFFORT_LABELS } from './reasoning';

type Handlers = {
  onLocate: (material: Material) => void;
  onCopyReply: (turn: Turn) => void;
  onRetry: (turn: Turn) => void;
  onOpenSettings: (providerId?: string) => void;
};

type Props = {
  logRef: RefObject<HTMLDivElement | null>;
  ready: boolean;
  busy: boolean;
  turns: Turn[];
  selectedProviderId: string;
  copiedReply: string;
  citedMaterials: (text: string) => Material[];
  onScroll: (atBottom: boolean) => void;
  onLocate: (material: Material) => void;
  onCopyReply: (turn: Turn) => void;
  onRetry: (turn: Turn) => void;
  onOpenSettings: (providerId?: string) => void;
};

const ChatTurnItem = memo(function ChatTurnItem({
  turn,
  cited,
  referenceMarkers,
  canRetry,
  copied,
  errorProviderId,
  handlersRef,
}: {
  turn: Turn;
  cited: Material[];
  referenceMarkers: string;
  canRetry: boolean;
  copied: boolean;
  errorProviderId?: string;
  handlersRef: RefObject<Handlers>;
}) {
  return (
    <article className="chat-turn">
      <p className="chat-question">{turn.prompt}</p>
      {turn.materials.map(item => (
        <Disclosure key={item.id} label={item.name}>
          <p className="selection">{item.text}</p>
        </Disclosure>
      ))}
      <div className="chat-model">
        {turnProviderName(turn)} · {turn.model}
        {turn.reasoningEffort && ` · ${REASONING_EFFORT_LABELS[turn.reasoningEffort]}`}
        {turn.state === 'stopped' && ' · 已停止'}
      </div>
      {turn.context &&
        (turn.context.omittedForSize > 0 ||
          turn.context.omittedForRoute > 0 ||
          turn.context.sharedAcrossRoutes > 0) && (
          <p className="chat-model">
            {[
              `携带 ${turn.context.sent} 轮历史`,
              turn.context.omittedForSize > 0 && `${turn.context.omittedForSize} 轮因容量限制留在本机`,
              turn.context.omittedForRoute > 0 && `${turn.context.omittedForRoute} 轮来自其他服务，留在本机`,
              turn.context.sharedAcrossRoutes > 0 && `其中 ${turn.context.sharedAcrossRoutes} 轮来自其他服务`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        )}
      {turn.reasoning && (
        <Disclosure
          className="chat-reasoning"
          label={
            turn.state === 'streaming' && !turn.text
              ? '正在思考…'
              : `思考过程（${turn.reasoning.length} 字）`
          }
        >
          <div className="chat-reasoning-text">{turn.reasoning}</div>
        </Disclosure>
      )}
      {turn.text && (
        <MarkdownRenderer
          source={turn.text}
          pending={turn.state === 'streaming'}
          referenceMarkers={referenceMarkers}
        />
      )}
      {cited.map((item, position) => (
        <button
          type="button"
          className="chat-citation"
          key={item.id}
          onClick={() => handlersRef.current.onLocate(item)}
        >
          <span aria-hidden="true">[{position + 1}]</span> 定位原文 · {item.name}
          {item.page ? ' · 第 ' + item.page + ' 页' : item.line ? ' · 第 ' + item.line + ' 行' : ''}
        </button>
      ))}
      {turn.usage && (
        <p className="chat-model">
          输入 {turn.usage.input_tokens ?? '—'} · 输出 {turn.usage.output_tokens ?? '—'} tokens
        </p>
      )}
      {turn.error && (
        <p className="panel-error" role="alert">
          {turn.error}
        </p>
      )}
      {(turn.text || canRetry || turn.error) && (
        <div className="chat-turn-actions">
          {turn.text && (
            <button
              type="button"
              className="chat-copy"
              onClick={() => handlersRef.current.onCopyReply(turn)}
            >
              <Copy16Regular />
              {copied ? '已复制' : '复制回复'}
            </button>
          )}
          {canRetry && (
            <button
              type="button"
              onClick={() => handlersRef.current.onRetry(turn)}
            >
              <ArrowClockwise16Regular />
              重试
            </button>
          )}
          {turn.error && (
            <button
              type="button"
              onClick={() => handlersRef.current.onOpenSettings(errorProviderId)}
            >
              <Settings16Regular />
              检查服务配置
            </button>
          )}
        </div>
      )}
    </article>
  );
}, (prev, next) =>
  prev.turn === next.turn &&
  prev.canRetry === next.canRetry &&
  prev.copied === next.copied &&
  prev.errorProviderId === next.errorProviderId &&
  prev.referenceMarkers === next.referenceMarkers,
);

export function ChatMessageList({
  logRef,
  ready,
  busy,
  turns,
  selectedProviderId,
  copiedReply,
  citedMaterials,
  onScroll,
  onLocate,
  onCopyReply,
  onRetry,
  onOpenSettings,
}: Props) {
  const handlersRef = useRef<Handlers>({ onLocate, onCopyReply, onRetry, onOpenSettings });
  handlersRef.current = { onLocate, onCopyReply, onRetry, onOpenSettings };

  return (
    <div
      className="chat-messages"
      ref={logRef}
      role="log"
      aria-label="对话消息"
      aria-live={busy ? 'off' : 'polite'}
      onScroll={event => {
        const element = event.currentTarget;
        onScroll(element.scrollHeight - element.scrollTop - element.clientHeight < 28);
      }}
    >
      {ready && !turns.length && (
        <p className="chat-empty">点击 + 或输入 @ 添加打开的文档，输入 / 使用快捷命令。</p>
      )}
      {turns.map((turn, index) => {
        const cited = citedMaterials(turn.text);
        const canRetry = index === turns.length - 1 && ['failed', 'stopped'].includes(turn.state);
        const errorProviderId =
          turn.aiProviderId ??
          (turn.provider === 'chatgpt' ? CHATGPT_OAUTH_PROVIDER_ID : selectedProviderId || undefined);
        return (
          <ChatTurnItem
            key={turn.id}
            turn={turn}
            cited={cited}
            referenceMarkers={cited.map(materialMarker).join(' ')}
            canRetry={canRetry}
            copied={copiedReply === turn.id}
            errorProviderId={errorProviderId}
            handlersRef={handlersRef}
          />
        );
      })}
    </div>
  );
}
