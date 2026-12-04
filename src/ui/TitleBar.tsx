import { isTauri } from '@tauri-apps/api/core';
import {
  ArrowRedo16Regular, ArrowUndo16Regular, ChevronDown16Regular, Folder16Regular, FolderOpen16Regular,
  Navigation16Regular, PanelLeft20Regular, Print16Regular, SaveArrowRight20Regular, Save16Regular,
} from '@fluentui/react-icons';
import { useState, type ReactNode } from 'react';
import type { Recent } from '../local/repository';
import type { DocumentKind } from '../workspace/document-kind';
import { WindowControls } from './WindowControls';
import { CommandMenu } from './CommandMenu';
import { DocumentKindIcon } from './DocumentKindIcon';
import { displayPath } from './display-path';

type Props = {
  busy: boolean;
  navigationPressed: boolean;
  kind?: DocumentKind;
  canSave: boolean;
  canSaveAs: boolean;
  canPrint: boolean;
  canInspectPdf: boolean;
  undo: boolean;
  redo: boolean;
  recents: Recent[];
  layoutMenu: ReactNode;
  canOpenCurrentFolder?: boolean;
  onOpen: () => void;
  onOpenFolder?: () => void;
  onOpenCurrentFolder?: () => void;
  onNew: (kind: 'markdown' | 'txt') => void;
  onRecent: (recent: Recent) => void;
  onClearRecents: () => void;
  onSave: (asCopy?: boolean) => void;
  onPrint: () => void;
  onUndoRedo: (command: 'undo' | 'redo') => void;
  onProperties: () => void;
  onCitation: () => void;
  onToggleNavigation: () => void;
  onOpenSettings: () => void;
  onCloseWindow: () => void;
  onError: (message: string) => void;
};

export function TitleBar({
  busy, navigationPressed, kind, canSave, canSaveAs, canPrint, canInspectPdf, undo, redo, recents, layoutMenu,
  canOpenCurrentFolder, onOpen, onOpenFolder, onOpenCurrentFolder, onNew, onRecent, onClearRecents, onSave, onPrint, onUndoRedo, onProperties,
  onCitation, onToggleNavigation, onOpenSettings, onCloseWindow, onError,
}: Props) {
  const [clearRecents, setClearRecents] = useState(false);
  const saveLabel = kind === 'pdf' ? '导出 PDF 副本' : '保存';
  const saveIcon = kind === 'pdf' ? <SaveArrowRight20Regular /> : <Save16Regular />;
  const saveTitle = !canSave && canSaveAs
    ? '当前格式为只读，请通过下拉菜单“另存为”导出副本'
    : `${saveLabel} (Ctrl+S)`;
  const hasFolderActions = Boolean(onOpenFolder || onOpenCurrentFolder);
  return <header className="workspace-title-bar">
    <CommandMenu label="文件" className="workspace-file-menu" popupClassName="command-menu workspace-file-popup"
      disabled={busy} trigger={<><Navigation16Regular /><span>文件</span></>}>
      <section aria-label="新建与打开">
        <button onClick={() => onOpen()}><FolderOpen16Regular />打开文档<kbd>Ctrl+O</kbd></button>
        {onOpenFolder && <button onClick={onOpenFolder}><Folder16Regular />打开文件夹…</button>}
        {onOpenCurrentFolder && <button disabled={!canOpenCurrentFolder}
          title={canOpenCurrentFolder ? '打开当前文档所在的文件夹' : '当前标签没有本地磁盘路径'}
          onClick={onOpenCurrentFolder}>打开当前文件所在文件夹</button>}
        <button onClick={() => onNew('markdown')}><DocumentKindIcon kind="markdown" />新建 Markdown</button>
        <button onClick={() => onNew('txt')}><DocumentKindIcon kind="txt" />新建 TXT</button>
        <CommandMenu label="最近打开的文件" popupClassName="command-menu recent-file-popup" keepOpen
          trigger={<span>最近打开的文件</span>}>
          {recents.length ? recents.map(recent => <button key={recent.fingerprint} title={displayPath(recent.path)}
            onClick={event => { event.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover(); onRecent(recent); }}>
            <span>{recent.name}<small>第 {recent.page} 页 · {displayPath(recent.path)}</small></span>
          </button>) : <p>暂无最近文件</p>}
          {!!recents.length && (clearRecents ? <div className="recent-clear">
            <button onClick={() => setClearRecents(false)}>取消</button><button className="btn-danger" onClick={() => { onClearRecents(); setClearRecents(false); }}>确认清空</button>
          </div> : <button onClick={() => setClearRecents(true)}>清空历史记录</button>)}
        </CommandMenu>
      </section>
      <section aria-label="保存与输出">
        <button disabled={!canSave} onClick={() => onSave()}>{saveIcon}{saveLabel}<kbd>Ctrl+S</kbd></button>
        <button disabled={!canSaveAs} onClick={() => onSave(true)}><SaveArrowRight20Regular />另存为<kbd>Ctrl+Shift+S</kbd></button>
        <button disabled={!canPrint} onClick={onPrint}><Print16Regular />打印<kbd>Ctrl+P</kbd></button>
      </section>
      <section aria-label="文档信息">
        <button disabled={!canInspectPdf} onClick={onProperties}>文档属性</button>
        <button disabled={!canInspectPdf} onClick={onCitation}>生成引文</button>
      </section>
      <section aria-label="窗口与偏好">
        {layoutMenu}
        <button onClick={onOpenSettings}>偏好设置<kbd>Ctrl+,</kbd></button>
        {isTauri() && <button onClick={onCloseWindow}>退出应用<kbd>Alt+F4</kbd></button>}
      </section>
    </CommandMenu>
    <div className="quick-access" role="group" aria-label="快速访问">
      <div className="quick-split" role="group" aria-label="打开操作">
        <button aria-label="打开" title="打开文档 (Ctrl+O)" disabled={busy}
          onMouseDown={event => { if (event.button === 0) event.preventDefault(); }} onClick={() => onOpen()}><FolderOpen16Regular /></button>
        {hasFolderActions && <CommandMenu label="更多打开选项" title="打开文档或文件夹" className="quick-split-menu"
          popupClassName="command-menu quick-split-popup" disabled={busy} trigger={<ChevronDown16Regular />}>
          <button onClick={() => onOpen()}><FolderOpen16Regular />打开文档<kbd>Ctrl+O</kbd></button>
          {onOpenFolder && <button onClick={onOpenFolder}><Folder16Regular />打开文件夹…</button>}
          {onOpenCurrentFolder && <button disabled={!canOpenCurrentFolder}
            title={canOpenCurrentFolder ? '打开当前文档所在的文件夹' : '当前标签没有本地磁盘路径'}
            onClick={onOpenCurrentFolder}>打开当前文件所在文件夹</button>}
        </CommandMenu>}
      </div>
      <div className="quick-split" role="group" aria-label="保存操作">
        <button aria-label={saveLabel} title={saveTitle} disabled={busy || !canSave} onClick={() => onSave()}>{saveIcon}</button>
        <CommandMenu label="更多保存选项" title="保存或另存为" className="quick-split-menu"
          popupClassName="command-menu quick-split-popup" disabled={busy || (!canSave && !canSaveAs)} trigger={<ChevronDown16Regular />}>
          <button disabled={!canSave} onClick={() => onSave()}>{saveIcon}{saveLabel}<kbd>Ctrl+S</kbd></button>
          <button disabled={!canSaveAs} onClick={() => onSave(true)}><SaveArrowRight20Regular />另存为<kbd>Ctrl+Shift+S</kbd></button>
        </CommandMenu>
      </div>
      <button aria-label="快速打印" title="打印 (Ctrl+P)" disabled={busy || !canPrint} onClick={onPrint}><Print16Regular /></button>
    </div>
    <div className="quick-access quick-history" role="group" aria-label="编辑历史">
      <button aria-label="快速撤销" title="撤销 (Ctrl+Z)" disabled={busy || !undo} onClick={() => onUndoRedo('undo')}><ArrowUndo16Regular /></button>
      <button aria-label="快速重做" title="重做 (Ctrl+Y)" disabled={busy || !redo} onClick={() => onUndoRedo('redo')}><ArrowRedo16Regular /></button>
    </div>
    <button id="workspace-navigation-button" className="window-command window-navigation" aria-label="文档导航"
      title="文档导航" disabled={busy} aria-controls={navigationPressed ? 'left-panel' : undefined}
      aria-pressed={navigationPressed} onClick={onToggleNavigation}><PanelLeft20Regular /></button>
    <div className="workspace-drag" data-tauri-drag-region aria-hidden="true" />
    {isTauri() && <WindowControls busy={busy} onClose={onCloseWindow} onError={onError} />}
  </header>;
}
