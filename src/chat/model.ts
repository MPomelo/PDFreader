import type { TextEncoding, TextKind } from '../text/document';
import type { ReasoningEffort } from './reasoning';

export type Provider = 'openai' | 'anthropic' | 'ollama' | 'chatgpt' | 'compatible';
export type MaterialMode = 'selection' | 'page' | 'document';
export type MaterialSource = { kind: 'pdf' | TextKind; path?: string; revision?: string; encoding?: TextEncoding; offset?: number };
export type Material = { id: string; documentId: string; name: string; text: string; page?: number; line?: number; fingerprint?: string; position?: { x: number; y: number }; source?: MaterialSource };
export type ChatContextUsage = { sent: number; omittedForSize: number; omittedForRoute: number; sharedAcrossRoutes: number };
export type Turn = {
  id: string; prompt: string; materials: Material[]; provider: Provider; model: string;
  text: string; reasoning?: string; reasoningEffort?: ReasoningEffort; state: 'streaming' | 'complete' | 'stopped' | 'failed';
  usage?: Record<string, number>; error?: string; instruction?: string; ollamaPort?: number; chatgptAccount?: string;
  aiProviderId?: string;
  apiProfileId?: string; apiProfileRoute?: string; apiProfileName?: string;
  context?: ChatContextUsage;
};
export type Conversation = { id: string; turns: Turn[]; updated: string };
export type ConversationSummary = { id: string; title: string; updated: string };
export type ChatCommand = { name: string; instruction: string };
export type ChatPreferences = {
  provider: Provider; models: Record<Provider, string>; prompt: string;
  ollamaPort: number; sendShortcut: 'enter' | 'ctrl-enter'; commands: ChatCommand[];
  apiProfileId: string;
};
export type ChatData = { version: 1; conversations: Conversation[]; preferences: ChatPreferences };
export const providerName: Record<Provider, string> = {
  ollama: 'Ollama 本地', chatgpt: 'ChatGPT 订阅', compatible: '第三方 API（OpenAI 兼容）', openai: 'OpenAI API', anthropic: 'Anthropic Claude',
};
export const providers = Object.keys(providerName) as Provider[];
export const defaultChat = (): ChatData => ({ version: 1, conversations: [], preferences: {
  provider: 'openai', models: { openai: 'gpt-5-mini', anthropic: 'claude-sonnet-4-6', ollama: '', chatgpt: '', compatible: '' }, prompt: '',
  ollamaPort: 11434, sendShortcut: 'enter', apiProfileId: '',
  commands: [
    { name: '总结', instruction: '总结问题提到的内容。若附有资料，概括其要点和结论。' },
    { name: '解释', instruction: '用中文逐步解释问题或资料中的概念，必要时给出例子。' },
    { name: '比较', instruction: '比较问题提到的对象或资料，列出共同点、区别和依据。' },
  ],
} });
export const materialMarker = (material: Material) => 'M' + material.id.replaceAll('-', '');
export const conversationName = (conversation: Conversation) => conversation.turns[0]?.prompt.trim().replace(/\s+/g, ' ').slice(0, 55) || 'AI 对话';
export const turnProviderName = (turn: Turn) => turn.apiProfileName || providerName[turn.provider];
const text = (value: unknown, limit: number) => typeof value === 'string' && value.length <= limit;
function validSource(source: MaterialSource | undefined) {
  return source === undefined || !!source && ['pdf', 'markdown', 'txt'].includes(source.kind) &&
    (source.path === undefined || text(source.path, 32768) && !!source.path) &&
    (source.revision === undefined || typeof source.revision === 'string' && /^[a-f0-9]{64}$/.test(source.revision)) &&
    (source.encoding === undefined || ['UTF-8', 'UTF-16LE', 'UTF-16BE', 'GB18030', 'Big5', 'windows-1252'].includes(source.encoding)) &&
    (source.offset === undefined || Number.isSafeInteger(source.offset) && source.offset >= 0);
}
export const validOllamaPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535;
export function validCommands(commands: ChatCommand[]) {
  return Array.isArray(commands) && commands.length <= 20 && new Set(commands.map(command => command?.name)).size === commands.length
    && commands.every(command => command && text(command.name, 24) && /^[^\s/@]+$/u.test(command.name) &&
      text(command.instruction, 4000) && !!command.instruction.trim());
}

export function validateChatPreferences(value: unknown): ChatPreferences {
  const stored = value as ChatPreferences;
  const defaults = defaultChat().preferences;
  const preferences = {
    ...defaults, ...stored, models: { ...stored?.models,
      ollama: stored?.models?.ollama ?? defaults.models.ollama, chatgpt: stored?.models?.chatgpt ?? defaults.models.chatgpt,
      compatible: stored?.models?.compatible ?? defaults.models.compatible,
    },
  };
  const validPreferences = stored && providers.includes(preferences.provider) &&
    providers.every(provider => text(preferences.models[provider], 256)) && text(preferences.prompt, 4000) && text(preferences.apiProfileId, 80) &&
    validOllamaPort(preferences.ollamaPort) && ['enter', 'ctrl-enter'].includes(preferences.sendShortcut) && validCommands(preferences.commands);
  if (!validPreferences) throw Error('对话设置数据损坏，原文件保留。');
  return preferences;
}

export function validateConversation(value: unknown): Conversation {
  const item = value as Conversation;
  const valid = item && text(item.id, 128) && text(item.updated, 50) && Array.isArray(item.turns) &&
      item.turns.every(turn => turn && text(turn.id, 128) && text(turn.prompt, 192000) &&
      text(turn.text, 2 * 1024 * 1024) &&
      (turn.reasoning === undefined || text(turn.reasoning, 2 * 1024 * 1024)) &&
      (turn.reasoningEffort === undefined || ['low', 'medium', 'high'].includes(turn.reasoningEffort)) &&
      text(turn.model, 256) && providers.includes(turn.provider) &&
      (turn.aiProviderId === undefined || text(turn.aiProviderId, 80)) &&
      (turn.instruction === undefined || text(turn.instruction, 4000)) &&
      (turn.ollamaPort === undefined || validOllamaPort(turn.ollamaPort)) &&
      (turn.chatgptAccount === undefined || text(turn.chatgptAccount, 256)) &&
      (turn.apiProfileId === undefined || text(turn.apiProfileId, 80)) &&
      (turn.apiProfileRoute === undefined || typeof turn.apiProfileRoute === 'string' && /^[a-f0-9]{64}$/.test(turn.apiProfileRoute)) &&
      (turn.apiProfileName === undefined || text(turn.apiProfileName, 160)) &&
      (turn.context === undefined || !!turn.context && [turn.context.sent, turn.context.omittedForSize, turn.context.omittedForRoute, turn.context.sharedAcrossRoutes]
        .every(value => Number.isSafeInteger(value) && value >= 0)) &&
      ['complete', 'streaming', 'stopped', 'failed'].includes(turn.state) && Array.isArray(turn.materials) &&
      turn.materials.length <= 32 && turn.materials.every(material => material && typeof material.id === 'string' && /^[a-f0-9-]{36}$/.test(material.id) &&
        text(material.documentId, 128) && validSource(material.source) && (material.position === undefined || material.position &&
          [material.position.x, material.position.y].every(value => Number.isFinite(value) && value >= 0 && value <= 1)) && text(material.text, 192000) && text(material.name, 1000) &&
        [material.page, material.line].every(position => position === undefined || Number.isSafeInteger(position) && position > 0)));
  if (!valid) throw Error('对话历史数据损坏，原文件保留。');
  return item;
}

export function validateChat(value: unknown): ChatData {
  const data = value as ChatData;
  if (data?.version !== 1 || !Array.isArray(data.conversations)) throw Error('对话历史数据损坏，原文件保留。');
  return { ...data, preferences: validateChatPreferences(data.preferences), conversations: data.conversations.map(validateConversation) };
}
