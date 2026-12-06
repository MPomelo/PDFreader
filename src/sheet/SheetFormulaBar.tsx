type Props = {
  selectionLabel: string;
  activeFormula: string | undefined;
  activeValue: string;
  editingValue: string | null;
  formulaDraft: string | null;
  disabled: boolean;
  onFocus: () => void;
  onChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  onBlur: () => void;
};

export function SheetFormulaBar({
  selectionLabel,
  activeFormula,
  activeValue,
  editingValue,
  formulaDraft,
  disabled,
  onFocus,
  onChange,
  onCommit,
  onCancel,
  onBlur,
}: Props) {
  return (
    <div className="sheet-formula-bar" role="region" aria-label="单元格编辑栏">
      <span className="sheet-cell-badge" title="当前选区">{selectionLabel}</span>
      <span
        className="sheet-fx-tag"
        data-formula={activeFormula ? 'true' : 'false'}
        title={activeFormula ? `公式：${activeFormula}` : '单元格内容'}
      >
        fx
      </span>
      <input
        type="text"
        className="sheet-formula-input"
        aria-label="单元格内容编辑栏"
        disabled={disabled}
        value={formulaDraft !== null ? formulaDraft : (editingValue !== null ? editingValue : activeValue)}
        placeholder={activeFormula ? `值：${activeValue}（公式 ${activeFormula}）` : '双击单元格或在此输入内容…'}
        onFocus={onFocus}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            onCommit();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            onCancel();
          }
        }}
        onBlur={onBlur}
      />
      {activeFormula && (
        <span className="sheet-formula-hint" title={`原公式：${activeFormula}；直接修改将覆盖公式为纯值`}>
          {activeFormula} · 修改将覆盖公式
        </span>
      )}
    </div>
  );
}
