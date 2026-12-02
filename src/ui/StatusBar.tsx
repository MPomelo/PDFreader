import type { TextTab } from '../text/document';
import { useTextCursor } from '../text/cursor-store';

export function StatusBar({ text }: { text: TextTab }) {
  const position = useTextCursor(text.id, text.position);
  return <div className="text-status" aria-label="文本编辑器状态">
    {text.readonlyPreview ? '纯文本 · 只读 · ' : ''}第 {position.line} 行，第 {position.column} 列 · {text.encoding}{text.bom ? ' BOM' : ''} · {text.eol === '\r\n' ? 'CRLF' : text.eol === '\r' ? 'CR' : 'LF'}
  </div>;
}
