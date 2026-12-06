import {
  CommentMultiple20Filled, CommentMultiple20Regular, Folder20Filled, Folder20Regular,
  ImageMultiple20Filled, ImageMultiple20Regular,
  Note20Filled, Note20Regular, Settings20Regular, TextBulletListLtr20Filled, TextBulletListLtr20Regular,
  WindowMultiple20Regular,
} from '@fluentui/react-icons';
import { type ReactNode } from 'react';
import { SCROLLBAR_MODES, type ScrollbarMode } from '../local/repository';
import { columns, columnName, type Column, type Workspace } from '../workspace/layout';
import { CommandMenu } from './CommandMenu';

export const navigationViews = {
  outline: { name: '目录', icon: TextBulletListLtr20Regular, filled: TextBulletListLtr20Filled },
  thumbnails: { name: '缩略图', icon: ImageMultiple20Regular, filled: ImageMultiple20Filled },
  annotations: { name: '批注', icon: CommentMultiple20Regular, filled: CommentMultiple20Filled },
  notes: { name: '笔记', icon: Note20Regular, filled: Note20Filled },
};
export type NavigationView = keyof typeof navigationViews;
export type LayoutPreset = 'single' | 'translation' | 'stacked' | 'all';
export const scrollbarOptions = Object.entries(SCROLLBAR_MODES) as [ScrollbarMode, string][];

export function ScrollbarMenu({ scrollbarMode, onScrollbar }: { scrollbarMode: ScrollbarMode; onScrollbar: (mode: ScrollbarMode) => void }) {
  return <CommandMenu label="滚动条显示" trigger={<>滚动条显示</>} closeParent>
    {scrollbarOptions.map(([mode, label]) => <button key={mode} aria-pressed={scrollbarMode === mode} onClick={() => onScrollbar(mode)}>{label}</button>)}
  </CommandMenu>;
}

export function LayoutMenu({ busy, workspace, reading, maximized, nested = false, scrollbarMode,
  onPreset, onToggleColumn, onReset, onRestore, onReading, onScrollbar }: {
  busy: boolean; workspace: Workspace; reading: boolean; maximized: Column | null; nested?: boolean; scrollbarMode: ScrollbarMode;
  onPreset: (preset: LayoutPreset) => void; onToggleColumn: (column: Column) => void;
  onReset: () => void; onRestore: () => void; onReading: () => void; onScrollbar: (mode: ScrollbarMode) => void;
}) {
  return <CommandMenu label={nested ? '布局预设' : '布局'} className="workspace-layout-menu"
    trigger={<><WindowMultiple20Regular />{nested && '布局预设'}</>} disabled={busy} closeParent={nested}>
    <section aria-label="布局预设">
      <button onClick={() => onPreset('single')}>单栏阅读</button>
      <button onClick={() => onPreset('translation')}>原文＋译文</button>
      <button onClick={() => onPreset('stacked')}>上下对照</button>
      <button onClick={() => onPreset('all')}>三栏工作区</button>
    </section>
    <section aria-label="窗格">
      {columns.map(column => <button key={column}
        disabled={!workspace.collapsed[column] && columns.filter(item => !workspace.collapsed[item]).length === 1}
        onClick={() => onToggleColumn(column)}>{workspace.collapsed[column] ? '显示' : '收起'}{columnName[column]}</button>)}
      {maximized && <button onClick={onRestore}>退出单栏</button>}
      <button onClick={onReset}>恢复默认比例</button>
      <button aria-pressed={reading} onClick={onReading}>{reading ? '退出专注阅读' : '专注阅读'}<kbd>Alt+Z</kbd></button>
    </section>
    <ScrollbarMenu scrollbarMode={scrollbarMode} onScrollbar={onScrollbar} />
  </CommandMenu>;
}

export function WorkspaceRail({ selected, folderActive = false, settingsOpen = false, onToggleFolder, busy, pending, updateAvailable, onView, layoutMenu, onSettings }: {
  selected: NavigationView | null; folderActive?: boolean; settingsOpen?: boolean; onToggleFolder?: () => void;
  busy: boolean; pending: boolean; updateAvailable: boolean;
  onView: (view: NavigationView) => void; layoutMenu: ReactNode; onSettings: () => void;
}) {
  const FolderIcon = folderActive ? Folder20Filled : Folder20Regular;
  return <nav className="activity-rail" aria-label="工作区功能">
    {Object.entries(navigationViews).map(([key, view]) => {
      const kind = key as NavigationView;
      const active = selected === kind;
      const Icon = active ? view.filled : view.icon;
      return <button type="button" id={'activity-' + key} key={key} aria-label={view.name} title={view.name}
        aria-pressed={active} aria-controls={active ? 'left-panel' : undefined} disabled={busy} onClick={() => onView(kind)}>
        <Icon />
        {kind === 'annotations' && pending && <span className="dirty-dot" role="img" aria-label="有未导出批注" />}
      </button>;
    })}
    {onToggleFolder && <button type="button" id="activity-folder" aria-label="文件夹" title="文件夹"
      aria-pressed={folderActive} aria-controls={folderActive ? 'folder-panel' : undefined}
      disabled={busy} onClick={onToggleFolder}>
      <FolderIcon />
    </button>}
    <div className="activity-spacer" />
    {layoutMenu}
    <button type="button" aria-label="设置" aria-pressed={settingsOpen} aria-description={updateAvailable ? '有可用更新' : undefined}
      title={updateAvailable ? '设置 · 有可用更新' : '设置 (Ctrl+,)'} disabled={busy} onClick={onSettings}>
      <Settings20Regular />{updateAvailable && <span className="activity-update" />}
    </button>
  </nav>;
}
