import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowSync20Regular,
  Chat20Regular,
  Database20Regular,
  Dismiss20Regular,
  Settings20Regular,
  Sparkle20Regular,
  Translate20Regular,
} from '@fluentui/react-icons';
import { AiProvidersSettings } from '../ai/AiProvidersSettings';
import { ChatSettings } from '../chat/ChatSettings';
import type { ReaderPreferences } from '../local/repository';
import { TranslationSettings, type TranslationDirtyState } from '../translation/TranslationSettings';
import type { Accent, Density, Palette, ThemeMode } from './appearance';
import { AppearanceSettingsSection } from './AppearanceSettingsSection';
import { LocalDataSettingsSection } from './LocalDataSettingsSection';
import { UpdatePanel } from './UpdatePanel';

export type SettingsSection =
  | 'general'
  | 'ai-providers'
  | 'translation'
  | 'chat'
  | 'data'
  | 'update';

type DirtySection = 'ai-providers' | 'translation' | 'chat';
type DirtySections = Record<DirtySection, boolean>;
type PendingAction = { type: 'close' } | { type: 'switch'; target: SettingsSection; providerId?: string } | null;

const EMPTY_DIRTY: DirtySections = { 'ai-providers': false, translation: false, chat: false };
const DIRTY_LABELS: Record<DirtySection, string> = {
  'ai-providers': 'AI 服务与模型',
  translation: '翻译偏好',
  chat: '对话偏好',
};

export function SettingsDialog({
  open,
  initialSection,
  initialProviderId,
  onClose,
  theme,
  onTheme,
  accent,
  onAccent,
  palette,
  onPalette,
  density,
  onDensity,
  preferences,
  onPreferences,
  automatic,
  onAutomatic,
  documentKey,
  onClearChat,
  onInstallUpdate,
  installUpdateDisabled,
  onRecoverDrafts,
  onRecoverPdfs,
  onUpdateAvailable,
}: {
  open: boolean;
  initialSection: SettingsSection;
  initialProviderId?: string;
  onClose: () => void;
  theme: ThemeMode;
  onTheme: (theme: ThemeMode) => void;
  accent: Accent;
  onAccent: (accent: Accent) => void;
  palette: Palette;
  onPalette: (palette: Palette) => void;
  density: Density;
  onDensity: (density: Density) => void;
  preferences: ReaderPreferences;
  onPreferences: (preferences: ReaderPreferences) => void;
  automatic: boolean;
  onAutomatic: (enabled: boolean) => void;
  documentKey: string;
  onClearChat: () => void;
  onInstallUpdate: () => Promise<string | void>;
  installUpdateDisabled: boolean;
  onRecoverDrafts?: () => void;
  onRecoverPdfs?: () => void;
  onUpdateAvailable?: (available: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [focusedProviderId, setFocusedProviderId] = useState<string | undefined>(initialProviderId);
  const [dirtySections, setDirtySections] = useState<DirtySections>(EMPTY_DIRTY);
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);
  const [translationSaving, setTranslationSaving] = useState(false);
  const [resetVersion, setResetVersion] = useState(0);
  const [notice, setNotice] = useState('');

  const dirtyList = (Object.keys(DIRTY_LABELS) as DirtySection[]).filter(key => dirtySections[key]);
  const hasDirty = dirtyList.length > 0;
  const dirtySummary = dirtyList.map(key => DIRTY_LABELS[key]).join('、');

  useEffect(() => {
    if (open) {
      setSection(initialSection);
      setFocusedProviderId(initialProviderId);
      setPendingAction(null);
      setDirtySections(EMPTY_DIRTY);
      setNotice('');
      dialog.current?.showModal();
    } else {
      setFocusedProviderId(undefined);
      dialog.current?.close();
    }
  }, [open, initialSection, initialProviderId]);

  useEffect(() => {
    if (open && content.current) content.current.scrollTop = 0;
  }, [open, section]);

  useEffect(() => {
    if (!hasDirty) setPendingAction(null);
  }, [hasDirty]);

  const handleAiProvidersDirty = useCallback((dirty: boolean) => {
    setDirtySections(previous => (previous['ai-providers'] === dirty ? previous : { ...previous, 'ai-providers': dirty }));
  }, []);

  const handleTranslationDirty = useCallback((state: TranslationDirtyState) => {
    setTranslationSaving(state.saving);
    setDirtySections(previous => (previous.translation === state.translation ? previous : { ...previous, translation: state.translation }));
  }, []);

  const handleChatDirty = useCallback((dirty: boolean) => {
    setDirtySections(previous => (previous.chat === dirty ? previous : { ...previous, chat: dirty }));
  }, []);

  function requestClose() {
    if (translationSaving) return;
    if (hasDirty) setPendingAction({ type: 'close' });
    else onClose();
  }

  function requestSection(target: SettingsSection, providerId?: string) {
    if (translationSaving) return;
    if (target === section && (!providerId || providerId === focusedProviderId)) {
      setPendingAction(null);
      return;
    }
    if (hasDirty) {
      setPendingAction({ type: 'switch', target, providerId });
      return;
    }
    setFocusedProviderId(providerId);
    setSection(target);
  }

  function confirmDiscard() {
    if (!pendingAction) return;
    const action = pendingAction;
    setResetVersion(value => value + 1);
    setDirtySections(EMPTY_DIRTY);
    setPendingAction(null);
    if (action.type === 'close') onClose();
    else {
      setFocusedProviderId(action.providerId);
      setSection(action.target);
    }
  }

  async function dataAction(action: () => Promise<unknown>, message: string) {
    try {
      const result = await action();
      setNotice(result === null ? '已取消导出' : message);
    } catch (error) {
      setNotice(String(error));
    }
  }

  const categories: readonly { id: SettingsSection; label: string; icon: React.ReactNode }[] = [
    { id: 'general', label: '外观与阅读', icon: <Settings20Regular /> },
    { id: 'ai-providers', label: 'AI 服务与模型', icon: <Sparkle20Regular /> },
    { id: 'translation', label: '翻译偏好', icon: <Translate20Regular /> },
    { id: 'chat', label: '对话偏好', icon: <Chat20Regular /> },
    { id: 'data', label: '本地数据', icon: <Database20Regular /> },
    { id: 'update', label: '关于与更新', icon: <ArrowSync20Regular /> },
  ];

  const isWide = section === 'ai-providers';

  return (
    <dialog
      ref={dialog}
      className={`settings-dialog${isWide ? ' settings-dialog-wide' : ''}`}
      aria-labelledby="settings-title"
      onCancel={event => {
        event.preventDefault();
        requestClose();
      }}
    >
      <header className="settings-title">
        <h1 id="settings-title">设置</h1>
        <button
          type="button"
          autoFocus
          aria-label="关闭设置"
          title="关闭设置"
          disabled={translationSaving}
          onClick={requestClose}
        >
          <Dismiss20Regular />
        </button>
      </header>
      {open && (
        <div className="settings-body">
          <nav className="settings-nav" aria-label="设置分类">
            {categories.map(category => (
              <button
                type="button"
                key={category.id}
                aria-pressed={section === category.id}
                disabled={translationSaving}
                onClick={() => requestSection(category.id)}
              >
                {category.icon}
                {category.label}
              </button>
            ))}
          </nav>
          <div
            className={`settings-content${isWide ? ' settings-content-flush' : ''}`}
            ref={content}
          >
            {section === 'general' && (
              <AppearanceSettingsSection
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
              />
            )}

            {section === 'ai-providers' && (
              <AiProvidersSettings
                key={resetVersion}
                initialProviderId={focusedProviderId}
                onDirtyChange={handleAiProvidersDirty}
              />
            )}

            {section === 'translation' && (
              <TranslationSettings
                key={resetVersion}
                automatic={automatic}
                onAutomatic={onAutomatic}
                onDirtyChange={handleTranslationDirty}
                onOpenAiProviders={providerId => requestSection('ai-providers', providerId)}
              />
            )}

            {section === 'chat' && (
              <ChatSettings
                key={resetVersion}
                onClear={onClearChat}
                onDirtyChange={handleChatDirty}
                onOpenAiProviders={providerId => requestSection('ai-providers', providerId)}
              />
            )}

            {section === 'update' && (
              <>
                <h2>PDFreader</h2>
                <UpdatePanel
                  onInstall={onInstallUpdate}
                  installDisabled={installUpdateDisabled || hasDirty}
                  unsavedSettings={hasDirty}
                  onAvailability={onUpdateAvailable}
                />
              </>
            )}

            {section === 'data' && (
              <LocalDataSettingsSection
                documentKey={documentKey}
                onRecoverDrafts={onRecoverDrafts}
                onRecoverPdfs={onRecoverPdfs}
                onDataAction={dataAction}
              />
            )}
            {notice && (
              <p className="settings-notice" role="status">
                {notice}
              </p>
            )}
          </div>
        </div>
      )}
      {pendingAction && (
        <div className="settings-confirm" role="alert">
          <p>当前有未保存的设置更改（{dirtySummary}）。</p>
          <button type="button" className="btn-secondary" onClick={() => setPendingAction(null)}>
            继续编辑
          </button>
          <button type="button" className="btn-danger" onClick={confirmDiscard}>
            {pendingAction.type === 'close' ? '放弃未保存设置并关闭' : '放弃更改并切换'}
          </button>
        </div>
      )}
    </dialog>
  );
}
