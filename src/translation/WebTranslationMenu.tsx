import { Globe20Regular } from '@fluentui/react-icons';
import { CommandMenu } from '../ui/CommandMenu';
import { api } from './client';

export const WEB_TRANSLATORS = [
  { id: 'google-web', name: 'Google 翻译', url: 'https://translate.google.com/' },
  { id: 'bing-web', name: '必应翻译', url: 'https://www.bing.com/translator' },
] as const;
export type WebTranslator = (typeof WEB_TRANSLATORS)[number];

export async function copyAndOpenTranslator(text: string, service: WebTranslator) {
  try { await navigator.clipboard.writeText(text); }
  catch { throw Error('无法复制到剪贴板。请手动复制文字后打开翻译网页。'); }
  if (api.desktop()) {
    await api.openLink(service.id).catch(() => { throw Error('文字已复制，无法打开系统浏览器。'); });
  } else {
    window.open(service.url, '_blank', 'noopener,noreferrer');
  }
}

export function WebTranslationMenu({ disabled, onOpen }: { disabled?: boolean; onOpen: (service: WebTranslator) => void }) {
  return <CommandMenu label="网页翻译" disabled={disabled} preserveSelection trigger={<><Globe20Regular />网页翻译</>}>
    {WEB_TRANSLATORS.map(service => <button key={service.id} type="button" onClick={() => onOpen(service)}>
      复制选区并打开{service.name}
    </button>)}
  </CommandMenu>;
}
