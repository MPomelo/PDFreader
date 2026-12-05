import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { PdfTab } from '../reader/DocumentPane';
import { TranslationView, type TranslationExcerpt, type TranslationSnapshot } from '../translation/TranslationView';

type SourceRecord = Pick<PdfTab, 'id' | 'name' | 'fingerprint' | 'state'>;

export function WorkspaceTranslation({ sourceId, configuredSource, pdfs, visible, focusedPdf, automatic, signal, showMetadata, showOriginal,
  onSettings, disabled, sourceControl, onLocate, onNotes, onOcr }: {
  sourceId: string; pdfs: PdfTab[]; visible: boolean; focusedPdf: string; automatic: boolean;
  configuredSource?: string; sourceControl?: ReactNode;
  signal?: { pdf: string; count: number; excerpt?: TranslationExcerpt }; showMetadata: boolean; showOriginal: boolean;
  onSettings: (providerId?: string) => void; disabled: boolean; onLocate: (id: string, page: number) => void; onNotes: () => void;
  onOcr?: (id: string) => void;
}) {
  // 按文档 ID 在内存 Map 中缓存上次译文与选区快照，避免挂载多个隐藏译文实例
  const snapshotsRef = useRef(new Map<string, TranslationSnapshot>());
  const consumedSignalRef = useRef(0);
  const [lastSource, setLastSource] = useState<SourceRecord | null>(null);
  const [requestSource, setRequestSource] = useState<{ id: string; configured?: string; sourceId: string } | null>(null);
  const signalCount = useRef(0);
  useEffect(() => {
    if (!signal || signal.count === signalCount.current) return;
    signalCount.current = signal.count;
    setRequestSource({ id: signal.pdf, configured: configuredSource, sourceId });
  }, [signal, configuredSource, sourceId]);
  const temporaryId = requestSource?.configured === configuredSource && requestSource?.sourceId === sourceId
    ? requestSource?.id : undefined;

  const current = pdfs.find(pdf => pdf.id === (temporaryId ?? sourceId) && pdf.state) ?? null;
  const activeSource: SourceRecord | null = current
    ? { id: current.id, name: current.name, fingerprint: current.fingerprint, state: current.state }
    : lastSource;

  useEffect(() => {
    if (current && current.state) {
      setLastSource({ id: current.id, name: current.name, fingerprint: current.fingerprint, state: current.state });
    }
  }, [current]);

  useEffect(() => {
    const openIds = new Set(pdfs.map(pdf => pdf.id));
    const keepId = current?.id ?? lastSource?.id ?? '';
    for (const id of snapshotsRef.current.keys()) {
      if (!openIds.has(id) && id !== keepId) snapshotsRef.current.delete(id);
    }
  }, [pdfs, current?.id, lastSource?.id]);

  const getSnapshot = useCallback((id: string) => snapshotsRef.current.get(id), []);
  const saveSnapshot = useCallback((id: string, snapshot: TranslationSnapshot) => {
    if (id) snapshotsRef.current.set(id, snapshot);
  }, []);
  const isSignalConsumed = useCallback((count: number) => count <= consumedSignalRef.current, []);
  const markSignalConsumed = useCallback((count: number) => {
    consumedSignalRef.current = Math.max(consumedSignalRef.current, count);
  }, []);

  const sourceClosed = activeSource ? !pdfs.some(pdf => pdf.id === activeSource.id) : false;

  return <>
    {!activeSource && <div className="feature-toolbar workspace-feature-header">{sourceControl}
      <p className="translation-source-status" role="status">请打开 PDF 或切换来源。</p></div>}
    {activeSource && <div className="tab-translation" hidden={!visible}>
      <TranslationView
        sourceId={activeSource.id}
        reader={activeSource.state}
        documentKey={activeSource.fingerprint}
        documentName={activeSource.name}
        active={visible && current?.id === activeSource.id && focusedPdf === activeSource.id}
        automatic={automatic}
        showMetadata={showMetadata}
        showOriginal={showOriginal}
        translateSignal={signal?.pdf === activeSource.id ? signal.count : 0}
        translateExcerpt={signal?.pdf === activeSource.id ? signal.excerpt : undefined}
        isSignalConsumed={isSignalConsumed}
        onSignalConsumed={markSignalConsumed}
        sourceClosed={sourceClosed}
        disabled={disabled || current?.id !== activeSource.id}
        onSettings={onSettings}
        sourceControl={sourceControl}
        temporarySource={!!temporaryId && temporaryId !== sourceId}
        onLocate={sourceClosed ? undefined : page => onLocate(activeSource.id, page)}
        onNotes={onNotes}
        onOcr={onOcr && !sourceClosed ? () => onOcr(activeSource.id) : undefined}
        getSnapshot={getSnapshot}
        onSnapshotChange={saveSnapshot}
      />
    </div>}
  </>;
}
