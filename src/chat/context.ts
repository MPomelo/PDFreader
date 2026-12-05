import { materialMarker, type ChatContextUsage, type Turn } from './model';

// Keep these in step with ChatRequest::body in the Windows backend.
const contextLimit = 192000;
const messageLimit = 161;
export const materialLimit = 32000;
const encoder = new TextEncoder();
type Message = { role: 'user' | 'assistant'; text: string };
type Route = Pick<Turn, 'provider' | 'aiProviderId' | 'apiProfileId' | 'apiProfileRoute' | 'chatgptAccount' | 'ollamaPort'>;

export function routeKey(route: Route) {
  if (route.aiProviderId) {
    if (route.provider === 'chatgpt') return JSON.stringify(['chatgpt', route.chatgptAccount]);
    return JSON.stringify(['ai', route.aiProviderId]);
  }
  switch (route.provider) {
    case 'compatible': return JSON.stringify([route.provider, route.apiProfileId, route.apiProfileRoute]);
    case 'chatgpt': return JSON.stringify([route.provider, route.chatgptAccount]);
    case 'ollama': return JSON.stringify([route.provider, route.ollamaPort ?? 11434]);
    default: return route.provider;
  }
}

const completed = (turn: Turn) => turn.state === 'complete' && !!turn.text.trim();

export function otherRouteTurns(turns: Turn[], route: Route) {
  const key = routeKey(route);
  return turns.filter(turn => completed(turn) && routeKey(turn) !== key).length;
}

function question(turn: Turn): Message {
  // Only the marker and the reviewed excerpt cross the provider boundary.
  const materials = turn.materials.map(material => ({ marker: '[[' + materialMarker(material) + ']]', excerpt: material.text }));
  const prompt = turn.instruction ? turn.instruction + '\n\n' + turn.prompt : turn.prompt;
  return { role: 'user', text: prompt + (materials.length ? '\n\n参考材料：\n' + JSON.stringify(materials) : '') };
}

export function planChatContext(turns: Turn[], current: Turn, shareAcrossRoutes: boolean): { messages: Message[]; usage: ChatContextUsage } | null {
  const latest = question(current);
  let bytes = encoder.encode(latest.text).length;
  if (bytes > contextLimit || current.materials.length > 32 ||
    current.materials.some(material => encoder.encode(material.text).length > materialLimit)) return null;

  const destination = routeKey(current);
  const usage: ChatContextUsage = { sent: 0, omittedForSize: 0, omittedForRoute: 0, sharedAcrossRoutes: 0 };
  const recent: Message[] = [];
  let full = false;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (!completed(turn)) continue;
    const otherRoute = routeKey(turn) !== destination;
    if (otherRoute && !shareAcrossRoutes) { usage.omittedForRoute++; continue; }
    if (!full && recent.length + 3 <= messageLimit) {
      const previous = question(turn);
      const size = encoder.encode(previous.text).length + encoder.encode(turn.text).length;
      if (bytes + size <= contextLimit) {
        recent.push({ role: 'assistant', text: turn.text }, previous);
        bytes += size;
        usage.sent++;
        if (otherRoute) usage.sharedAcrossRoutes++;
        continue;
      }
    }
    full = true;
    usage.omittedForSize++;
  }
  return { messages: [...recent.reverse(), latest], usage };
}
