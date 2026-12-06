import { Add16Regular, Copy16Regular, Delete16Regular, Search20Regular } from '@fluentui/react-icons';
import type { ScrollbarMode } from '../local/repository';
import { CommandMenu } from '../ui/CommandMenu';
import { FloatingActionDock } from '../ui/FloatingActionDock';
import { scrollbarOptions } from '../ui/WorkspaceRail';
import { isDelimitedFormat, type SheetTab } from './sheet';

type Props = {
  tab: SheetTab;
  busy: boolean;
  footerOffset: number;
  formatLabel: string;
  isSaveAsOnly: boolean;
  statusSubtitle: string;
  editingBlocked: boolean;
  canDeleteCurrentRow: boolean;
  currentRowNumber: number;
  scrollbarMode: ScrollbarMode;
  onOpenFind: () => void;
  onAppendRow: () => void;
  onInsertRowAbove: () => void;
  onDeleteCurrentRow: () => void;
  onCopySelection: (mode: 'markdown' | 'csv') => void;
  onChangeEncoding?: () => void;
  onScrollbar: (mode: ScrollbarMode) => void;
};

export function SheetDock({
  tab,
  busy,
  footerOffset,
  formatLabel,
  isSaveAsOnly,
  statusSubtitle,
  editingBlocked,
  canDeleteCurrentRow,
  currentRowNumber,
  scrollbarMode,
  onOpenFind,
  onAppendRow,
  onInsertRowAbove,
  onDeleteCurrentRow,
  onCopySelection,
  onChangeEncoding,
  onScrollbar,
}: Props) {
  return (
    <FloatingActionDock
      label="表格操作"
      disabled={busy}
      footerOffset={footerOffset}
      badge={
        <div className="floating-dock-meta">
          <strong>{formatLabel} · {isSaveAsOnly ? '受保护只读' : '可编辑'}</strong>
          <span>{statusSubtitle}</span>
        </div>
      }
    >
      <button type="button" disabled={busy} onClick={onOpenFind}>
        <Search20Regular /><span>查找</span><kbd>Ctrl+F</kbd>
      </button>
      {!editingBlocked && (
        <section aria-label="行操作">
          <button type="button" disabled={busy} onClick={onAppendRow}>
            <Add16Regular /><span>末尾新增行</span>
          </button>
          <button type="button" disabled={busy} onClick={onInsertRowAbove}>
            <Add16Regular /><span>在当前行上方插入行</span>
          </button>
          <button
            type="button"
            disabled={busy || !canDeleteCurrentRow}
            onClick={onDeleteCurrentRow}
          >
            <Delete16Regular /><span>删除当前行（第 {currentRowNumber} 行）</span>
          </button>
        </section>
      )}
      <section aria-label="复制选区">
        <button type="button" disabled={busy} onClick={() => onCopySelection('markdown')}>
          <Copy16Regular /><span>复制选区为 Markdown</span>
        </button>
        <button type="button" disabled={busy} onClick={() => onCopySelection('csv')}>
          <Copy16Regular /><span>复制选区为 CSV</span>
        </button>
      </section>
      <section aria-label="显示与编码">
        {isDelimitedFormat(tab.format) && onChangeEncoding && (
          <button
            type="button"
            disabled={busy || Boolean(tab.dirty)}
            title={tab.dirty ? '请先保存当前修改后再切换编码' : '使用其他字符编码重新读取此表格'}
            onClick={onChangeEncoding}
          >
            <span>切换编码</span><kbd>{tab.encoding ?? 'UTF-8'}</kbd>
          </button>
        )}
        <CommandMenu label="滚动条显示" closeParent trigger={<>滚动条显示</>}>
          {scrollbarOptions.map(([mode, label]) => (
            <button
              key={mode}
              aria-pressed={mode === scrollbarMode}
              onClick={() => onScrollbar(mode)}
            >
              {label}
            </button>
          ))}
        </CommandMenu>
      </section>
    </FloatingActionDock>
  );
}
