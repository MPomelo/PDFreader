import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown16Regular, ChevronRight16Regular, Comment20Regular, Dismiss20Regular, ArrowDownload20Regular, Delete20Regular, ImageMultiple20Regular, Note20Regular, TextBulletListLtr20Regular } from '@fluentui/react-icons';
import { MarkdownRenderer } from '../translation/MarkdownRenderer';
import { Disclosure } from '../ui/Disclosure';
import { repository, exportNotes, type Note, type Snapshot } from './repository';
import type { ReaderState } from '../reader/ReaderAdapter';
export type LibraryView = 'outline' | 'thumbnails' | 'annotations' | 'notes';
const titles: Record<LibraryView, string> = { outline: '目录', thumbnails: '页面缩略图', annotations: '批注', notes: '翻译笔记' };

function Outline({ reader, onNavigate }: { reader: ReaderState; onNavigate: (index: number) => void }) {
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set());
  let hiddenLevel: number | undefined;
  return <nav aria-label="文档目录">{reader.outline.map((item, index) => {
    const level = item.level ?? 0;
    const childLevel = reader.outline[index + 1]?.level ?? 0;
    if (hiddenLevel !== undefined && level > hiddenLevel) return null;
    hiddenLevel = undefined;
    const folded = collapsed.has(item.index);
    if (folded) hiddenLevel = level;
    return <div key={item.index} className="outline-row" style={{ paddingInlineStart: Math.min(5, level) * 12 }}>
      {childLevel > level ? <button type="button" className="outline-fold" aria-expanded={!folded}
        aria-label={(folded ? '展开' : '收起') + item.title} onClick={() => setCollapsed(previous => {
          const next = new Set(previous);
          if (next.has(item.index)) next.delete(item.index); else next.add(item.index);
          return next;
        })}>{folded ? <ChevronRight16Regular /> : <ChevronDown16Regular />}</button> : <span className="outline-placeholder" />}
      <button type="button" className="outline-destination" title={item.title}
        aria-current={item.index === reader.outlineIndex ? 'location' : undefined} onClick={() => onNavigate(item.index)}>{item.title}</button>
    </div>;
  })}</nav>;
}
export function LibraryPanel({ view: tab, onView: setTab, snapshot, reader, thumbnails, showNavigationChoices, onClose, onNavigate, onNote, onError }: {
  view: LibraryView; onView: (view: LibraryView) => void; snapshot: Snapshot; reader: ReaderState | null;
  thumbnails: ReactNode; showNavigationChoices: boolean; onClose: () => void; onNavigate: (index: number) => void;
  onNote: (note: Note) => void; onError: (message: string) => void;
}) {
  const [opened, setOpened] = useState<Note | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (opened && !dialog.current?.open) dialog.current?.showModal(); }, [opened]);
  const act = (promise: Promise<unknown>) => { void promise.catch(error => onError(String(error))); };
  async function copy(value: string) { try { await navigator.clipboard.writeText(value); } catch { onError('复制失败，可使用导出 Markdown'); } }
  return <aside className="navigation" aria-label="文档导航面板">
    <div className="navigation-title"><h2>{titles[tab]}</h2>
      <button type="button" aria-label="关闭文档导航" title="关闭文档导航" onClick={onClose}><Dismiss20Regular /></button>
    </div>
    {showNavigationChoices && <div className="library-tabs">
      <div className="library-views" role="tablist" aria-label="本地文档">
        <button role="tab" aria-selected={tab === 'outline'} title="文档目录" onClick={() => setTab('outline')}><TextBulletListLtr20Regular />目录</button>
        <button role="tab" aria-selected={tab === 'thumbnails'} title="页面缩略图" onClick={() => setTab('thumbnails')}><ImageMultiple20Regular />缩略图</button>
        <button role="tab" aria-selected={tab === 'annotations'} title="管理 PDF 批注" onClick={() => setTab('annotations')}><Comment20Regular />批注</button>
        <button role="tab" aria-selected={tab === 'notes'} title="本地翻译笔记" onClick={() => setTab('notes')}><Note20Regular />笔记</button>
      </div>
    </div>}
    {tab === 'outline' && (reader?.outline.length ? <Outline key={reader.documentId} reader={reader} onNavigate={onNavigate} />
      : <div className="navigation-empty"><p className="muted">{reader ? '此文档未包含目录' : '打开 PDF 后查看目录'}</p>
        {reader && <button type="button" className="btn-secondary" onClick={() => setTab('thumbnails')}>查看页面缩略图</button>}</div>)}
    {tab === 'thumbnails' && thumbnails}
    {tab === 'annotations' && <p className="muted">打开 PDF 后查看批注。</p>}
    {tab === 'notes' && <div><button disabled={!snapshot.notes.length} title="导出全部笔记为 Markdown" onClick={() => act(exportNotes(snapshot.notes))}><ArrowDownload20Regular />导出全部笔记</button><p className="muted">{snapshot.notes.length} 条 · 清缓存不会删除笔记</p>{!snapshot.notes.length && <p className="hint">完成翻译后点击“保存为笔记”。</p>}{snapshot.notes.map(note => <article className="library-item" key={note.id}><button title={note.original} onClick={() => { setConfirmDelete(false); setOpened(note); }}>{note.name} · 第 {note.page} 页</button><p className="note-excerpt">{note.original.slice(0,110)}</p><p className="muted">{note.model} · {new Date(note.time).toLocaleDateString()}</p></article>)}</div>}
    {opened && <dialog ref={dialog} className="note-overlay" aria-label="翻译笔记" onCancel={event => { event.preventDefault(); setOpened(null); }}>
      <div className="note-sheet">
        <div className="panel-heading"><h2>{opened.name} · 第 {opened.page} 页</h2>
          <button autoFocus aria-label="关闭笔记" title="关闭笔记" onClick={() => setOpened(null)}><Dismiss20Regular /></button>
        </div>
        <p className="muted">{[opened.service, opened.model, new Date(opened.time).toLocaleString()].filter(Boolean).join(' · ')}</p>
        <Disclosure label="原文"><p className="selection">{opened.originalRaw}</p></Disclosure>
        {opened.outputFormat === 'plain' ? <div className="translation-plain-text">{opened.markdown}</div>
          : <MarkdownRenderer source={opened.markdown} onCopy={value => { void copy(value); }} />}
        <div className="panel-actions">
          <button onClick={() => { onNote(opened); setOpened(null); }}>定位到原文页</button>
          <button onClick={() => { void copy(opened.markdown); }}>{opened.outputFormat === 'plain' ? '复制纯文本' : '复制 Markdown / LaTeX'}</button>
          <button onClick={() => act(exportNotes([opened]))}><ArrowDownload20Regular />导出此笔记</button>
          {confirmDelete ? <>
            <button onClick={() => setConfirmDelete(false)}>取消删除</button>
            <button className="btn-danger" onClick={() => act(repository.deleteNote(opened.id).then(() => {
              setConfirmDelete(false); setOpened(null);
            }))}>确认删除笔记</button>
          </> : <button className="btn-danger" onClick={() => setConfirmDelete(true)}><Delete20Regular />删除笔记</button>}
        </div>
      </div>
    </dialog>}
  </aside>;
}
