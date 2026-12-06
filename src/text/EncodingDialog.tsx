import { useEffect, useState } from 'react';
import { encodings, type TextEncoding } from './document';
import { ModalDialog } from '../ui/ModalDialog';

export function EncodingDialog({
  name, error, initialEncoding = 'GB18030', reason, onAnswer,
}: {
  name: string; error: string; initialEncoding?: TextEncoding; reason?: string;
  onAnswer: (encoding: TextEncoding | null) => void;
}) {
  const [encoding, setEncoding] = useState<TextEncoding>(initialEncoding);
  useEffect(() => { setEncoding(initialEncoding); }, [initialEncoding, name]);
  return (
    <ModalDialog className="unsaved-dialog text-encoding-dialog" titleId="encoding-title" title="选择文件编码" onClose={() => onAnswer(null)}>
      <form onSubmit={event => { event.preventDefault(); onAnswer(encoding); }}>
        <p>{reason || `无法按 UTF-8 读取“${name}”。请选择该文件使用的编码。`}</p>
        {error && <p role="alert">{error}</p>}
        <label>文件编码<select value={encoding} onChange={event => setEncoding(event.target.value as TextEncoding)}>
          {encodings.map(value => <option key={value}>{value}</option>)}
        </select></label>
        <div className="dialog-actions">
          <button type="button" className="btn-secondary" onClick={() => onAnswer(null)}>取消</button>
          <button type="submit" className="btn-primary">打开</button>
        </div>
      </form>
    </ModalDialog>
  );
}
