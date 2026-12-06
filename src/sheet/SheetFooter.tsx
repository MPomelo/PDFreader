import type { SheetData } from './sheet';

type Props = {
  sheets: SheetData[];
  sheetIndex: number;
  rows: number;
  cols: number;
  formatLabel: string;
  encoding?: string | null;
  isSaveAsOnly: boolean;
  onSwitchSheet: (index: number) => void;
};

export function SheetFooter({
  sheets,
  sheetIndex,
  rows,
  cols,
  formatLabel,
  encoding,
  isSaveAsOnly,
  onSwitchSheet,
}: Props) {
  return (
    <footer className="sheet-footer" role="region" aria-label="工作表切换栏">
      <div className="sheet-tabs" role="tablist" aria-label="工作表列表">
        {sheets.map((item, idx) => (
          <button
            key={`${item.name}-${idx}`}
            type="button"
            role="tab"
            className="sheet-tab-btn"
            aria-selected={idx === sheetIndex}
            onClick={() => onSwitchSheet(idx)}
          >
            {item.name}
          </button>
        ))}
      </div>
      <div className="sheet-footer-meta">
        <span>{rows} 行 × {cols} 列</span>
        <span>{formatLabel}{encoding ? ` · ${encoding}` : ''}{isSaveAsOnly ? ' · 只读' : ''}</span>
      </div>
    </footer>
  );
}
