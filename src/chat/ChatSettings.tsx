import { useEffect, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { aiClient } from '../ai/client';
import type { AiProvidersConfig } from '../ai/types';
import { APP_EVENTS, emitAppEvent, onAppEvent } from '../local/events';
import { chatHistory } from './history';
import { defaultChat, validCommands, type ChatCommand, type ChatPreferences } from './model';

const sections = ['常规', '快捷命令'] as const;

function chatSnapshot(preferences: ChatPreferences) {
  return JSON.stringify({
    sendShortcut: preferences.sendShortcut,
    prompt: preferences.prompt,
    commands: preferences.commands,
  });
}

export function ChatSettings({
  onClear,
  onDirtyChange,
  onOpenAiProviders,
}: {
  onClear: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenAiProviders?: (providerId?: string) => void;
}) {
  const [section, setSection] = useState<(typeof sections)[number]>('常规');
  const [preferences, setPreferences] = useState(defaultChat().preferences);
  const [savedSnapshot, setSavedSnapshot] = useState('');
  const [aiConfig, setAiConfig] = useState<AiProvidersConfig | null>(null);
  const [notice, setNotice] = useState('');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);

  const dirty = ready && savedSnapshot !== '' && chatSnapshot(preferences) !== savedSnapshot;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  useEffect(() => {
    void chatHistory
      .preferences()
      .then(loaded => {
        setPreferences(loaded);
        setSavedSnapshot(chatSnapshot(loaded));
        setReady(true);
      })
      .catch(error => setNotice(String(error)));
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    const loadAi = () => {
      void aiClient
        .loadConfig()
        .then(cfg => {
          if (active) setAiConfig(cfg);
        })
        .catch(() => {});
    };
    loadAi();
    const stop = onAppEvent(APP_EVENTS.aiConfigChanged, loadAi);
    return () => {
      active = false;
      stop();
    };
  }, []);

  async function save() {
    const next: ChatPreferences = {
      ...preferences,
      commands: preferences.commands.map(command => ({
        name: command.name.trim(),
        instruction: command.instruction.trim(),
      })),
    };
    if (!validCommands(next.commands)) {
      setSection('快捷命令');
      setNotice('命令名称须唯一，且不能包含空格、/ 或 @。每条命令都需要填写提示词。');
      return;
    }
    setBusy(true);
    try {
      await chatHistory.savePreferences(next);
      setPreferences(next);
      setSavedSnapshot(chatSnapshot(next));
      emitAppEvent(APP_EVENTS.chatPreferencesChanged);
      setNotice('已保存对话偏好设置。');
    } catch (error) {
      setNotice(String(error));
    } finally {
      setBusy(false);
    }
  }

  function changeCommand(index: number, patch: Partial<ChatCommand>) {
    setPreferences(previous => ({
      ...previous,
      commands: previous.commands.map((command, position) =>
        position === index ? { ...command, ...patch } : command,
      ),
    }));
  }

  const defaultProvider = aiConfig?.defaultChat
    ? aiConfig.providers.find(p => p.id === aiConfig.defaultChat?.providerId)
    : null;
  const defaultSummary = defaultProvider
    ? `${defaultProvider.name}${aiConfig?.defaultChat?.modelId ? ` · ${aiConfig.defaultChat.modelId}` : ''}`
    : '尚未设置默认对话模型';

  return (
    <section className="chat-settings">
      <h2>对话偏好</h2>
      {onOpenAiProviders && (
        <div className="ai-route-summary-banner">
          <span>
            当前默认对话模型：<strong>{defaultSummary}</strong>
          </span>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => onOpenAiProviders(defaultProvider?.id)}
          >
            前往「AI 服务与模型」管理
          </button>
        </div>
      )}
      <nav className="chat-settings-nav" aria-label="对话偏好分类">
        {sections.map(item => (
          <button
            type="button"
            key={item}
            aria-current={section === item ? 'page' : undefined}
            disabled={busy}
            onClick={() => {
              setSection(item);
              setNotice('');
            }}
          >
            {item}
          </button>
        ))}
      </nav>
      <fieldset className="chat-settings-fields" disabled={!ready || busy}>
        {section === '常规' && (
          <>
            <label className="field">
              发送快捷键
              <select
                aria-label="发送快捷键"
                value={preferences.sendShortcut}
                onChange={event =>
                  setPreferences({
                    ...preferences,
                    sendShortcut: event.target.value as ChatPreferences['sendShortcut'],
                  })
                }
              >
                <option value="enter">Enter 发送，Shift + Enter 换行</option>
                <option value="ctrl-enter">Ctrl + Enter 发送，Enter 换行</option>
              </select>
            </label>
            <label className="field">
              系统提示词
              <textarea
                maxLength={4000}
                rows={4}
                placeholder="可选：为所有对话附加统一的回答风格或学科背景要求"
                value={preferences.prompt}
                onChange={event => setPreferences({ ...preferences, prompt: event.target.value })}
              />
            </label>
            <h3>本地对话历史</h3>
            {confirm ? (
              <div className="chat-settings-actions">
                <button
                  type="button"
                  className="btn-danger"
                  onClick={() => {
                    setConfirm(false);
                    onClear();
                  }}
                >
                  确认清空历史
                </button>
                <button type="button" className="btn-secondary" onClick={() => setConfirm(false)}>
                  取消
                </button>
              </div>
            ) : (
              <button type="button" className="btn-danger" onClick={() => setConfirm(true)}>
                清空 AI 历史
              </button>
            )}
          </>
        )}
        {section === '快捷命令' && (
          <>
            <p className="muted">在对话输入框开头输入 /，可选择已保存的快捷命令。</p>
            {preferences.commands.map((command, index) => (
              <div className="chat-command-settings" key={index}>
                <label className="field">
                  命令名称
                  <input
                    maxLength={24}
                    value={command.name}
                    onChange={event => changeCommand(index, { name: event.target.value })}
                  />
                </label>
                <label className="field">
                  命令提示词
                  <textarea
                    maxLength={4000}
                    rows={2}
                    value={command.instruction}
                    onChange={event => changeCommand(index, { instruction: event.target.value })}
                  />
                </label>
                <button
                  type="button"
                  className="btn-danger"
                  onClick={() =>
                    setPreferences({
                      ...preferences,
                      commands: preferences.commands.filter((_, position) => position !== index),
                    })
                  }
                >
                  删除命令
                </button>
              </div>
            ))}
            <button
              type="button"
              className="btn-secondary"
              disabled={preferences.commands.length >= 20}
              onClick={() =>
                setPreferences({
                  ...preferences,
                  commands: [...preferences.commands, { name: '', instruction: '' }],
                })
              }
            >
              添加命令
            </button>
          </>
        )}
      </fieldset>
      <div className="chat-settings-save">
        <button
          type="button"
          className="btn-primary"
          disabled={!ready || busy || !dirty}
          onClick={() => {
            void save();
          }}
        >
          保存对话偏好
        </button>
        {notice && <p role="status">{notice}</p>}
      </div>
    </section>
  );
}
