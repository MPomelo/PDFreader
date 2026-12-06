import { invoke, isTauri } from '@tauri-apps/api/core';
import { defaultChat, validateChatPreferences, validateConversation, type ChatPreferences, type Conversation, type ConversationSummary } from './model';

type HistoryList = { entries: ConversationSummary[]; unreadable: number };

let writes = Promise.resolve();
function write(action: () => Promise<void>) {
  const task = writes.then(action);
  writes = task.catch(() => {});
  return task;
}

export const chatHistory = {
  async preferences() {
    await writes;
    if (!isTauri()) return defaultChat().preferences;
    const stored = await invoke('chat_history_preferences');
    return stored === null ? defaultChat().preferences : validateChatPreferences(stored);
  },
  savePreferences(preferences: ChatPreferences) {
    return write(async () => {
      const validated = validateChatPreferences(preferences);
      if (isTauri()) await invoke('chat_history_save_preferences', { preferences: validated });
    });
  },
  async read(id: string) {
    await writes;
    if (!isTauri()) return null;
    const stored = await invoke('chat_history_read', { id });
    return stored === null ? null : validateConversation(stored);
  },
  async list(): Promise<HistoryList> {
    await writes;
    if (!isTauri()) return { entries: [], unreadable: 0 };
    return invoke('chat_history_list');
  },
  save(conversation: Conversation) {
    return write(async () => {
      validateConversation(conversation);
      if (isTauri()) await invoke('chat_history_save', { conversation });
    });
  },
  delete(ids?: string[], temporary = false) {
    return write(async () => {
      if (isTauri()) await invoke('chat_history_delete', { ids, temporary });
    });
  },
  async releaseTemporarySources(id: string) {
    if (isTauri()) await invoke('chat_history_release_sources', { id });
  },
  flush: () => writes,
};
