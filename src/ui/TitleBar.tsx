import { isTauri } from '@tauri-apps/api/core';
import { FolderOpen20Regular, PanelLeft20Regular, Settings20Regular, WindowMultiple20Regular } from '@fluentui/react-icons';
import { columns, columnName, type Column, type Workspace } from '../workspace/layout';
import { WindowControls } from './WindowControls';
import { CommandMenu } from './CommandMenu';

const brandIcon = new URL('../../src-tauri/icons/app-icon.svg', import.meta.url).href;

type Props = {
  busy: boolean;
  navigationPressed: boolean;
  workspace: Workspace;
  maximized: Column | null;
  onOpen: () => void;
  onToggleNavigation: () => void;
  onToggleColumn: (column: Column) => void;
  onRestoreMaximized: () => void;
  onResetWorkspace: () => void;
  onOpenSettings: () => void;
  onCloseWindow: () => void;
  onError: (message: string) => void;
};

export function TitleBar({
  busy, navigationPressed, workspace, maximized,
  onOpen, onToggleNavigation, onToggleColumn, onRestoreMaximized,
  onResetWorkspace, onOpenSettings, onCloseWindow, onError,
}: Props) {
  return <div className="workspace-title-bar">
    <div className="workspace-brand">
      <img src={brandIcon} width={21} height={21} alt="" />
      <strong>PDFreader</strong>
    </div>
    <button className="window-command" disabled={busy} title="打开文档 (Ctrl+O)"
      onMouseDown={event => { if (event.button === 0) event.preventDefault(); }} onClick={() => onOpen()}>
      <FolderOpen20Regular />打开
    </button>
    <button id="workspace-navigation-button" className="window-command window-navigation" aria-label="文档导航"
      title="目录、最近文件、笔记与批注" disabled={busy}
      aria-controls={navigationPressed ? 'left-panel' : undefined} aria-pressed={navigationPressed} onClick={onToggleNavigation}>
      <PanelLeft20Regular />
    </button>
    <div className="workspace-drag" data-tauri-drag-region aria-hidden="true" />
    <CommandMenu label="布局" className="workspace-layout-menu" disabled={busy} trigger={<><WindowMultiple20Regular />布局</>}>
        {columns.map(column => <button key={column} type="button"
          disabled={!workspace.collapsed[column] && columns.filter(item => !workspace.collapsed[item]).length === 1}
          onClick={() => onToggleColumn(column)}>
          {workspace.collapsed[column] ? '显示' : '收起'}{columnName[column]}
        </button>)}
        {maximized && <button onClick={onRestoreMaximized}>退出单栏</button>}
        <button onClick={onResetWorkspace}>恢复默认比例</button>
    </CommandMenu>
    <button className="window-command window-settings" aria-label="设置" title="设置" disabled={busy} onClick={onOpenSettings}>
      <Settings20Regular /><span>设置</span>
    </button>
    {isTauri() && <WindowControls busy={busy} onClose={onCloseWindow} onError={onError} />}
  </div>;
}
