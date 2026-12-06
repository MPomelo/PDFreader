import { isTauri } from '@tauri-apps/api/core';
import { ArrowUpload20Regular } from '@fluentui/react-icons';
import { CitationDialog } from '../citation/CitationDialog';
import { MaterialSourceDialog } from '../chat/MaterialSourceDialog';
import type { Material } from '../chat/model';
import { sourceFor } from '../chat/source-location';
import type { ImageOcrTarget } from '../image/ImagePane';
import { ImageLightbox, type LightboxImage } from '../image/ImageLightbox';
import type { ReaderPreferences } from '../local/repository';
import type { PdfTab } from '../reader/DocumentPane';
import type { LeaveChoice } from '../reader/leave-document';
import { OcrDialog } from '../reader/OcrDialog';
import { PdfRecoveryDialog } from '../reader/PdfRecoveryDialog';
import type { PdfDraft } from '../reader/pdfDrafts';
import type { ReaderAdapter } from '../reader/ReaderAdapter';
import type { EncodingPromptState } from '../reader/useEncodingRetry';
import { DraftRecoveryDialog } from '../text/DraftRecoveryDialog';
import type { TextEncoding } from '../text/document';
import type { DraftSummary, TextDraft } from '../text/drafts';
import { EncodingDialog } from '../text/EncodingDialog';
import type { TranslationExcerpt } from '../translation/TranslationView';
import type { Accent, Density, Palette, ThemeMode } from '../ui/appearance';
import { ConfirmDialogs, type TranslationConflict, type UnsavedPrompt } from '../ui/ConfirmDialogs';
import { SettingsDialog, type SettingsSection } from '../ui/SettingsDialog';
import type { Workspace } from './layout';
import type { DocumentTab } from './useWorkspaceStore';

export type OcrModalState =
  | { kind: 'pdf'; tab: PdfTab; page: number; pane: ReaderAdapter }
  | { kind: 'image'; tabId: string; target: ImageOcrTarget };

type Props = {
  workspace: Workspace;
  activeDocumentKey: string;
  installUpdateDisabled: boolean;
  settingsOpen: boolean;
  settingsSection: SettingsSection;
  settingsProviderId?: string;
  theme: ThemeMode;
  accent: Accent;
  palette: Palette;
  density: Density;
  preferences: ReaderPreferences;
  automatic: boolean;
  recoverableDrafts: DraftSummary[];
  recoverablePdfs: PdfDraft[];
  recoveryOpen: boolean;
  pdfRecoveryOpen: boolean;
  citationTab: DocumentTab | undefined;
  citationAdapter: ReaderAdapter | undefined;
  missingSource: { material: Material; reason: string } | null;
  encodingPrompt: EncodingPromptState | null;
  encodingError: string;
  ocr: OcrModalState | null;
  lightboxImage: LightboxImage | null;
  translationConflict: TranslationConflict | null;
  prompt: UnsavedPrompt | null;
  fallbackIsText: boolean;
  dragging: boolean;
  onClearChat: () => void;
  onInstallUpdate: () => Promise<string | undefined>;
  onCloseSettings: () => void;
  onTheme: (theme: ThemeMode) => void;
  onAccent: (accent: Accent) => void;
  onPalette: (palette: Palette) => void;
  onDensity: (density: Density) => void;
  onPreferences: (value: ReaderPreferences) => void;
  onAutomatic: (value: boolean) => void;
  onOpenRecovery: () => void;
  onOpenPdfRecovery: () => void;
  onCloseRecovery: () => void;
  onClosePdfRecovery: () => void;
  onRecoverTextDraft: (draft: TextDraft) => Promise<boolean>;
  onDiscardTextDraft: (id: string) => Promise<void>;
  onRecoverPdfDraft: (id: string) => Promise<boolean>;
  onDiscardPdfDraft: (id: string) => Promise<void>;
  onUpdateAvailable: (available: boolean) => void;
  onCloseCitation: () => void;
  onChooseCitationSource: () => Promise<void>;
  onCloseMissingSource: () => void;
  onAnswerEncoding: (value: TextEncoding | null) => void;
  onCloseOcr: () => void;
  onRequestTranslation: (docId: string, excerpt?: TranslationExcerpt) => void;
  onEnqueueMaterial: (material: Material) => void;
  onCloseLightbox: () => void;
  onAnswerTranslationConflict: (choice: 'move' | 'locate' | 'cancel') => void;
  onAnswerLeave: (choice: LeaveChoice) => void;
};

export function WorkspaceModals({
  workspace,
  activeDocumentKey,
  installUpdateDisabled,
  settingsOpen,
  settingsSection,
  settingsProviderId,
  theme,
  accent,
  palette,
  density,
  preferences,
  automatic,
  recoverableDrafts,
  recoverablePdfs,
  recoveryOpen,
  pdfRecoveryOpen,
  citationTab,
  citationAdapter,
  missingSource,
  encodingPrompt,
  encodingError,
  ocr,
  lightboxImage,
  translationConflict,
  prompt,
  fallbackIsText,
  dragging,
  onClearChat,
  onInstallUpdate,
  onCloseSettings,
  onTheme,
  onAccent,
  onPalette,
  onDensity,
  onPreferences,
  onAutomatic,
  onOpenRecovery,
  onOpenPdfRecovery,
  onCloseRecovery,
  onClosePdfRecovery,
  onRecoverTextDraft,
  onDiscardTextDraft,
  onRecoverPdfDraft,
  onDiscardPdfDraft,
  onUpdateAvailable,
  onCloseCitation,
  onChooseCitationSource,
  onCloseMissingSource,
  onAnswerEncoding,
  onCloseOcr,
  onRequestTranslation,
  onEnqueueMaterial,
  onCloseLightbox,
  onAnswerTranslationConflict,
  onAnswerLeave,
}: Props) {
  return (
    <>
      <SettingsDialog
        onClearChat={onClearChat}
        onInstallUpdate={onInstallUpdate}
        installUpdateDisabled={installUpdateDisabled}
        open={settingsOpen}
        initialSection={settingsSection}
        initialProviderId={settingsProviderId}
        onClose={onCloseSettings}
        theme={theme}
        onTheme={onTheme}
        accent={accent}
        onAccent={onAccent}
        palette={palette}
        onPalette={onPalette}
        density={density}
        onDensity={onDensity}
        preferences={preferences}
        onPreferences={onPreferences}
        automatic={automatic}
        onAutomatic={onAutomatic}
        onRecoverDrafts={recoverableDrafts.length ? onOpenRecovery : undefined}
        onRecoverPdfs={recoverablePdfs.length ? onOpenPdfRecovery : undefined}
        onUpdateAvailable={onUpdateAvailable}
        documentKey={activeDocumentKey}
      />
      {citationTab && citationAdapter && (
        <CitationDialog
          key={citationTab.id}
          documentName={citationTab.name}
          adapter={citationAdapter}
          onClose={onCloseCitation}
        />
      )}
      {missingSource && (
        <MaterialSourceDialog
          material={missingSource.material}
          reason={missingSource.reason}
          onChoose={onChooseCitationSource}
          onClose={onCloseMissingSource}
        />
      )}
      {encodingPrompt && (
        <EncodingDialog
          name={encodingPrompt.name}
          initialEncoding={encodingPrompt.initialEncoding}
          reason={encodingPrompt.reason}
          error={encodingError}
          onAnswer={onAnswerEncoding}
        />
      )}
      {recoveryOpen && (
        <DraftRecoveryDialog
          drafts={recoverableDrafts}
          onRestore={onRecoverTextDraft}
          onDiscard={onDiscardTextDraft}
          onClose={onCloseRecovery}
        />
      )}
      {pdfRecoveryOpen && (
        <PdfRecoveryDialog
          drafts={recoverablePdfs}
          onRestore={onRecoverPdfDraft}
          onDiscard={onDiscardPdfDraft}
          onClose={onClosePdfRecovery}
        />
      )}
      {ocr && (
        ocr.kind === 'pdf' ? (
          <OcrDialog
            name={ocr.tab.name}
            pane={ocr.pane}
            page={ocr.page}
            onClose={onCloseOcr}
            onTranslate={text => onRequestTranslation(ocr.tab.id, { text, page: ocr.page })}
            onAsk={text =>
              onEnqueueMaterial({
                id: crypto.randomUUID(),
                documentId: ocr.tab.id,
                fingerprint: ocr.tab.fingerprint,
                name: ocr.tab.name,
                page: ocr.page,
                text,
                source: sourceFor(ocr.tab),
              })
            }
          />
        ) : (
          <OcrDialog
            name={ocr.target.name}
            source={{ title: '离线识别图片文字', subtitle: ocr.target.subtitle, raster: ocr.target.raster }}
            onClose={onCloseOcr}
            onTranslate={text => onRequestTranslation(ocr.tabId, { text, page: 1 })}
            onAsk={text =>
              onEnqueueMaterial({
                id: crypto.randomUUID(),
                documentId: ocr.tabId,
                name: ocr.target.name,
                text,
              })
            }
          />
        )
      )}
      <ImageLightbox image={lightboxImage} onClose={onCloseLightbox} />
      <ConfirmDialogs
        workspace={workspace}
        translationConflict={translationConflict}
        onAnswerTranslationConflict={onAnswerTranslationConflict}
        prompt={prompt}
        fallbackIsText={fallbackIsText}
        onAnswerLeave={onAnswerLeave}
      />
      {dragging && !isTauri() && (
        <div className="drop-target">
          <ArrowUpload20Regular />松开以在新标签打开文档或图片
        </div>
      )}
    </>
  );
}
