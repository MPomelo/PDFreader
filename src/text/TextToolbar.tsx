import {
  Edit16Regular, Eye16Regular, ImageAdd20Regular, LayoutColumnTwo16Regular,
  MoreHorizontal20Regular, Search20Regular, Save20Regular, Wrench20Regular,
} from '@fluentui/react-icons';
import type { ReactNode } from 'react';
import type { TextMode, TextTab } from './document';
import { CommandMenu } from '../ui/CommandMenu';
import { scrollbarOptions } from '../ui/WorkspaceRail';
import type { ScrollbarMode } from '../local/repository';
import { useToolbarWidth } from '../ui/useToolbarWidth';

const modes: [TextMode, string][] = [['edit', '编辑'], ['preview', '预览'], ['split', '左右分栏']];
const compactModes: [TextMode, string, ReactNode][] = [
  ['edit', '编辑', <Edit16Regular key="edit" />],
  ['split', '分栏', <LayoutColumnTwo16Regular key="split" />],
  ['preview', '预览', <Eye16Regular key="preview" />],
];

export function TextToolbar({ tab, busy, attachments, fontSize, scrollbarMode, onScrollbar, onSave, onFind, onUndo, onRedo, onWrap, onMode, onImage, onUtf8 }: {
  tab: TextTab;
  busy: boolean;
  attachments: boolean;
  fontSize: number;
  scrollbarMode: ScrollbarMode;
  onScrollbar: (mode: ScrollbarMode) => void;
  onSave: (saveAs: boolean) => void;
  onFind: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onWrap: () => void;
  onMode: (mode: TextMode) => void;
  onImage: () => void;
  onUtf8: () => void;
}) {
  const [toolbar, width] = useToolbarWidth();
  const full = width >= (tab.kind === 'markdown' ? 530 : 310) + (fontSize - 12) * 20;
  const showModes = full || width >= 260;
  const tools = <>
    <div className="toolbar-group">
      <button type="button" disabled={busy} onClick={() => onSave(true)} title="另存为 (Ctrl+Shift+S)">另存为</button>
      <CommandMenu label="文本工具" disabled={busy} trigger={<><Wrench20Regular />文本</>}>
          <button type="button" disabled={busy} onClick={onUndo}>撤销</button>
          <button type="button" disabled={busy} onClick={onRedo}>重做</button>
          <button type="button" disabled={busy} aria-pressed={tab.wrap} onClick={onWrap}>自动换行</button>
          {(tab.encoding !== 'UTF-8' || tab.bom) && <button type="button" disabled={busy} onClick={onUtf8}>转换为 UTF-8</button>}
          <CommandMenu label="滚动条显示" closeParent trigger={<>滚动条显示</>}>
            {scrollbarOptions.map(([mode, label]) => <button key={mode} aria-pressed={mode === scrollbarMode}
              onClick={() => onScrollbar(mode)}>{label}</button>)}
          </CommandMenu>
      </CommandMenu>
    </div>
  </>;
  const modeControls = tab.kind === 'markdown' && (full
    ? <div className="toolbar-group text-modes" role="group" aria-label="Markdown 显示模式">
      {modes.map(([value, label]) => <button type="button" key={value} disabled={busy} aria-pressed={tab.mode === value} onClick={() => onMode(value)}>{label}</button>)}
    </div>
    : <div className="toolbar-group" role="group" aria-label="Markdown 视图切换">
      {compactModes.map(([value, label, icon]) => (
        <button type="button" key={value} disabled={busy} aria-label={label} title={label} aria-pressed={tab.mode === value} onClick={() => onMode(value)}>
          {icon}
        </button>
      ))}
    </div>);
  const image = tab.kind === 'markdown' && attachments &&
    <button type="button" disabled={busy} onClick={onImage}><ImageAdd20Regular />插入图片</button>;
  return <div ref={toolbar} role="toolbar" className="document-toolbar text-toolbar" aria-label="文本工具栏">
    <div className="toolbar-group">
      <button type="button" disabled={busy} onClick={() => onSave(false)} aria-label="保存" title="保存 (Ctrl+S)"><Save20Regular />{full && '保存'}</button>
      <button type="button" disabled={busy} onClick={onFind} aria-label="查找替换" title="查找替换 (Ctrl+F)"><Search20Regular />{full && '查找替换'}</button>
    </div>
    {full && tools}
    {showModes && modeControls}
    {full ? image && <div className="toolbar-group">{image}</div> : <div className="toolbar-group utilities-group">
      <CommandMenu label="更多文本操作" popupClassName="compact-document-popup" disabled={busy}
        trigger={<MoreHorizontal20Regular />}>
        {tools}
        {!showModes && modeControls}
        {image && <div className="toolbar-group">{image}</div>}
      </CommandMenu>
    </div>}
  </div>;
}
