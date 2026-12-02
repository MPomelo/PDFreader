import {
  ArrowRedo16Regular, ArrowUndo16Regular, Edit16Regular, Eye16Regular, ImageAdd20Regular, LayoutColumnTwo16Regular,
  MoreHorizontal20Regular, Search20Regular, Save20Regular, SaveArrowRight20Regular, Wrench20Regular,
} from '@fluentui/react-icons';
import type { TextMode, TextTab } from './document';
import { CommandMenu } from '../ui/CommandMenu';
import { scrollbarOptions } from '../ui/WorkspaceRail';
import type { ScrollbarMode } from '../local/repository';
import { useToolbarWidth } from '../ui/useToolbarWidth';

const modes = [
  ['edit', '编辑', Edit16Regular], ['split', '左右分栏', LayoutColumnTwo16Regular], ['preview', '预览', Eye16Regular],
] as const;

export function TextToolbar({ tab, busy, attachments, fontSize, scrollbarMode, onScrollbar, onSave, onFind, onUndo, onRedo, onWrap, onMode, onImage, onUtf8, onChangeEncoding }: {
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
  onChangeEncoding?: () => void;
}) {
  const [toolbar, width] = useToolbarWidth();
  const available = width - (fontSize - 12) * 16;
  if (tab.readonlyPreview) {
    const labelled = available >= 360;
    const inlineEncoding = !!onChangeEncoding && available >= 300;
    return <div ref={toolbar} role="toolbar" className="document-toolbar text-toolbar readonly-text-toolbar" aria-label="纯文本只读工具栏">
      <div className="toolbar-group" role="group" aria-label="状态">
        <span className="readonly-badge" role="status">纯文本 · 只读</span>
      </div>
      <div className="toolbar-group" role="group" aria-label="查看">
        <button type="button" disabled={busy} onClick={onFind} aria-label="查找" title="查找 (Ctrl+F)">
          <Search20Regular />{labelled && <span>查找</span>}
        </button>
        {inlineEncoding && <button type="button" disabled={busy} onClick={onChangeEncoding} aria-label="更换编码" title={`当前编码：${tab.encoding}，点击重新选择编码`}>
          <span>更换编码</span>
        </button>}
      </div>
      <div className="toolbar-group utilities-group">
        <CommandMenu label="更多文本操作" disabled={busy} trigger={<MoreHorizontal20Regular />}>
          {onChangeEncoding && !inlineEncoding && <button type="button" onClick={onChangeEncoding}>更换编码（{tab.encoding}）</button>}
          <button type="button" aria-pressed={tab.wrap} onClick={onWrap}>自动换行</button>
          <CommandMenu label="滚动条显示" closeParent trigger={<>滚动条显示</>}>
            {scrollbarOptions.map(([mode, label]) => <button key={mode} aria-pressed={mode === scrollbarMode}
              onClick={() => onScrollbar(mode)}>{label}</button>)}
          </CommandMenu>
        </CommandMenu>
      </div>
    </div>;
  }
  const markdown = tab.kind === 'markdown';
  const labelled = available >= (markdown ? 685 : 450);
  const inlineSaveAs = available >= (markdown ? 450 : 340);
  const inlineHistory = available >= (markdown ? 530 : 390);
  const inlineModes = markdown && available >= 250;
  const insertImage = markdown && attachments;
  const inlineImage = insertImage && available >= 555;
  const saveAs = <button type="button" disabled={busy} onClick={() => onSave(true)} aria-label="另存为" title="另存为 (Ctrl+Shift+S)">
    <SaveArrowRight20Regular />{(labelled || !inlineSaveAs) && <span>另存为</span>}
  </button>;
  const image = <button type="button" disabled={busy} onClick={onImage} aria-label="插入图片" title="插入图片">
    <ImageAdd20Regular />{(labelled || !inlineImage) && <span>插入图片</span>}
  </button>;
  const modeButtons = (showLabels: boolean) => modes.map(([value, label, Icon]) =>
    <button type="button" key={value} disabled={busy} aria-label={label} title={label} aria-pressed={tab.mode === value} onClick={() => onMode(value)}>
      <Icon />{showLabels && <span>{label}</span>}
    </button>);
  return <div ref={toolbar} role="toolbar" className="document-toolbar text-toolbar" aria-label="文本工具栏">
    <div className="toolbar-group" role="group" aria-label="文件">
      <button type="button" disabled={busy} onClick={() => onSave(false)} aria-label="保存" title="保存 (Ctrl+S)">
        <Save20Regular />{labelled && <span>保存</span>}
      </button>
      {inlineSaveAs && saveAs}
    </div>
    <div className="toolbar-group" role="group" aria-label="编辑">
      {inlineHistory && <>
        <button type="button" disabled={busy} aria-label="撤销" title="撤销 (Ctrl+Z)" onClick={onUndo}><ArrowUndo16Regular /></button>
        <button type="button" disabled={busy} aria-label="重做" title="重做 (Ctrl+Y)" onClick={onRedo}><ArrowRedo16Regular /></button>
      </>}
      <button type="button" disabled={busy} onClick={onFind} aria-label="查找替换" title="查找替换 (Ctrl+F)">
        <Search20Regular />{labelled && <span>查找替换</span>}
      </button>
    </div>
    {inlineModes && <div className="toolbar-group" role="group" aria-label="Markdown 显示模式">{modeButtons(labelled)}</div>}
    {inlineImage && <div className="toolbar-group">{image}</div>}
    <div className="toolbar-group utilities-group">
      <CommandMenu label="更多文本操作" disabled={busy} trigger={<MoreHorizontal20Regular />}>
        {!inlineSaveAs && saveAs}
        {insertImage && !inlineImage && image}
        {markdown && !inlineModes && <section aria-label="Markdown 显示模式"><p>视图</p>{modeButtons(true)}</section>}
        <CommandMenu label="文本工具" closeParent trigger={<><Wrench20Regular />文本工具</>}>
          {!inlineHistory && <>
            <button type="button" onClick={onUndo}><ArrowUndo16Regular />撤销</button>
            <button type="button" onClick={onRedo}><ArrowRedo16Regular />重做</button>
          </>}
          <button type="button" aria-pressed={tab.wrap} onClick={onWrap}>自动换行</button>
          {(tab.encoding !== 'UTF-8' || tab.bom) && <button type="button" onClick={onUtf8}>转换为 UTF-8</button>}
          <CommandMenu label="滚动条显示" closeParent trigger={<>滚动条显示</>}>
            {scrollbarOptions.map(([mode, label]) => <button key={mode} aria-pressed={mode === scrollbarMode}
              onClick={() => onScrollbar(mode)}>{label}</button>)}
          </CommandMenu>
        </CommandMenu>
      </CommandMenu>
    </div>
  </div>;
}
