import { invoke, isTauri } from '@tauri-apps/api/core';
import { conversationName, defaultChat, validateChat, validateChatPreferences, validateConversation, type ChatPreferences, type Conversation, type ConversationSummary } from './model';

type HistoryList = { entries: ConversationSummary[]; unreadable: number };
const prefix = 'pdfreader.chat-v2.';
const prefsKey = prefix + 'preferences';
const readyKey = prefix + 'ready';
const sessionPrefix = prefix + 'session.';
const legacyKey = 'pdfreader.local-v1.chat.';
const sessionKey = (id: string) => sessionPrefix + id;
const sessionKeys = () => Object.keys(localStorage).filter(key => key.startsWith(sessionPrefix));

function browserHistory() {
  if (localStorage.getItem(readyKey) === '1') return;
  const legacy = localStorage.getItem(legacyKey);
  const record = legacy ? JSON.parse(legacy) : null;
  const data = record?.data ? validateChat(record.data) : defaultChat();
  if (new Set(data.conversations.map(item => item.id)).size !== data.conversations.length) throw Error('旧版对话标识重复，原文件已保留。');
  // A failed migration only leaves staged copies. Retry from the old record.
  for (const key of sessionKeys()) localStorage.removeItem(key);
  for (const conversation of data.conversations) localStorage.setItem(sessionKey(conversation.id), JSON.stringify(conversation));
  localStorage.setItem(prefsKey, JSON.stringify(data.preferences));
  localStorage.setItem(readyKey, '1');
}

function browser<T>(work: () => T) {
  browserHistory();
  return work();
}

function browserDelete(ids?: string[]) {
  const raw = localStorage.getItem(legacyKey);
  if (raw) {
    const record = JSON.parse(raw);
    if (record.data) {
      const data = validateChat(record.data);
      const conversations = ids ? data.conversations.filter(item => !ids.includes(item.id)) : [];
      if (conversations.length !== data.conversations.length) {
        localStorage.setItem(legacyKey, JSON.stringify({ ...record, revision: record.revision + 1, data: { ...record.data, conversations } }));
      }
    }
  }
  for (const key of ids?.map(sessionKey) ?? sessionKeys()) localStorage.removeItem(key);
}

let writes = Promise.resolve();
function write(action: () => Promise<void>) {
  const task = writes.then(action);
  writes = task.catch(() => {});
  return task;
}

export const chatHistory = {
  async preferences() {
    await writes;
    const stored = isTauri() ? await invoke('chat_history_preferences') : browser(() => JSON.parse(localStorage.getItem(prefsKey) ?? 'null'));
    return stored === null ? defaultChat().preferences : validateChatPreferences(stored);
  },
  savePreferences(preferences: ChatPreferences) {
    return write(async () => {
      const validated = validateChatPreferences(preferences);
      if (isTauri()) await invoke('chat_history_save_preferences', { preferences: validated });
      else browser(() => localStorage.setItem(prefsKey, JSON.stringify(validated)));
    });
  },
  async read(id: string) {
    await writes;
    const stored = isTauri() ? await invoke('chat_history_read', { id }) : browser(() => JSON.parse(localStorage.getItem(sessionKey(id)) ?? 'null'));
    return stored === null ? null : validateConversation(stored);
  },
  async list(): Promise<HistoryList> {
    await writes;
    if (isTauri()) return invoke('chat_history_list');
    return browser(() => {
      const result: HistoryList = { entries: [], unreadable: 0 };
      for (const key of sessionKeys()) {
        try {
          const record = validateConversation(JSON.parse(localStorage.getItem(key) ?? 'null'));
          result.entries.push({ id: record.id, title: conversationName(record), updated: record.updated });
        } catch { result.unreadable++; }
      }
      result.entries.sort((a, b) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id));
      return result;
    });
  },
  save(conversation: Conversation) {
    return write(async () => {
      validateConversation(conversation);
      if (isTauri()) await invoke('chat_history_save', { conversation });
      else browser(() => localStorage.setItem(sessionKey(conversation.id), JSON.stringify(conversation)));
    });
  },
  delete(ids?: string[], temporary = false) {
    return write(async () => {
      if (isTauri()) await invoke('chat_history_delete', { ids, temporary });
      else browser(() => browserDelete(ids));
    });
  },
  async releaseTemporarySources(id: string) {
    if (isTauri()) await invoke('chat_history_release_sources', { id });
  },
  flush: () => writes,
};
