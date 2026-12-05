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
import { CHATGPT_OAUTH_PROVIDER_ID } from '../ai/types';
import { ChatSettings } from '../chat/ChatSettings';
import { exportNotes, repository, TRANSLATION_FONT_SIZES, UI_FONT_SIZES, type ReaderPreferences } from '../local/repository';
import { TranslationSettings, type TranslationDirtyState } from '../translation/TranslationSettings';
import { ACCENTS, DENSITIES, PALETTES, type Accent, type Density, type Palette, type ThemeMode } from './appearance';
import { UpdatePanel } from './UpdatePanel';
import { scrollbarOptions } from './WorkspaceRail';

export type SettingsSection =
  | 'general'
  | 'ai-providers'
  | 'translation'
  | 'chat'
  | 'data'
  | 'update'
  // 向后兼容旧入口别名，自动路由至「AI 服务与模型」
  | 'api'
  | 'chatgpt'
  | 'chat-api';

type ActiveTab = 'general' | 'ai-providers' | 'translation' | 'chat' | 'data' | 'update';
type DirtySection = 'ai-providers' | 'translation' | 'chat';
type DirtySections = Record<DirtySection, boolean>;
type PendingAction = { type: 'close' } | { type: 'switch'; target: ActiveTab; providerId?: string } | null;

const EMPTY_DIRTY: DirtySections = { 'ai-providers': false, translation: false, chat: false };
const DIRTY_LABELS: Record<DirtySection, string> = {
  'ai-providers': 'AI 服务与模型',
  translation: '翻译偏好',
  chat: '对话偏好',
};

function normalizeTab(section: SettingsSection): ActiveTab {
  if (section === 'api' || section === 'chatgpt' || section === 'chat-api') return 'ai-providers';
  return section;
}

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
  const [section, setSection] = useState<ActiveTab>(() => normalizeTab(initialSection));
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
      setSection(normalizeTab(initialSection));
      setFocusedProviderId(
        initialProviderId ?? (initialSection === 'chatgpt' ? CHATGPT_OAUTH_PROVIDER_ID : undefined),
      );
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

  function requestSection(target: ActiveTab, providerId?: string) {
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

  const categories: readonly { id: ActiveTab; label: string; icon: React.ReactNode }[] = [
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
              <section>
                <h2>外观与阅读</h2>
                <p className="settings-auto-save">修改即时生效并自动保存</p>
                <label className="field">
                  界面主题
                  <select
                    aria-label="界面主题"
                    value={theme}
                    onChange={event => onTheme(event.target.value as ThemeMode)}
                  >
                    <option value="system">跟随系统</option>
                    <option value="light">浅色</option>
                    <option value="dark">深色</option>
                  </select>
                </label>
                <fieldset className="appearance-picker">
                  <legend>底色</legend>
                  {(Object.keys(PALETTES) as Palette[]).map(value => (
                    <label key={value}>
                      <input
                        type="radio"
                        name="palette"
                        checked={palette === value}
                        onChange={() => onPalette(value)}
                      />
                      <span className="palette-preview" data-palette={value} aria-hidden="true">
                        <i />
                        <i />
                        <i />
                      </span>
                      {PALETTES[value]}
                    </label>
                  ))}
                </fieldset>
                <fieldset className="appearance-picker scrollbar-options">
                  <legend>滚动条显示</legend>
                  {scrollbarOptions.map(([mode, label]) => (
                    <label key={mode}>
                      <input
                        type="radio"
                        name="scrollbar-mode"
                        checked={preferences.scrollbarMode === mode}
                        onChange={() => onPreferences({ ...preferences, scrollbarMode: mode })}
                      />
                      {label}
                      {mode === 'auto-hide' ? '（推荐）' : ''}
                    </label>
                  ))}
                </fieldset>
                <fieldset className="accent-picker">
                  <legend>强调色</legend>
                  {(Object.keys(ACCENTS) as Accent[]).map(color => (
                    <label key={color}>
                      <input
                        type="radio"
                        name="accent"
                        checked={accent === color}
                        onChange={() => onAccent(color)}
                      />
                      <span className="accent-swatch" data-accent={color} aria-hidden="true" />
                      {ACCENTS[color]}
                    </label>
                  ))}
                </fieldset>
                <fieldset className="appearance-picker">
                  <legend>界面密度</legend>
                  {(Object.keys(DENSITIES) as Density[]).map(value => (
                    <label key={value}>
                      <input
                        type="radio"
                        name="density"
                        checked={density === value}
                        onChange={() => onDensity(value)}
                      />
                      <span className="density-preview" data-preview-density={value} aria-hidden="true">
                        <i />
                        <i />
                      </span>
                      {DENSITIES[value]}
                    </label>
                  ))}
                </fieldset>
                <div className="compact-fields">
                  <label className="field">
                    界面字号
                    <select
                      aria-label="界面字号"
                      value={preferences.uiFontSize}
                      onChange={event =>
                        onPreferences({ ...preferences, uiFontSize: Number(event.target.value) })
                      }
                    >
                      {UI_FONT_SIZES.map(size => (
                        <option key={size} value={size}>
                          {size} px
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    译文字号
                    <select
                      aria-label="译文字号"
                      value={preferences.translationFontSize}
                      onChange={event =>
                        onPreferences({
                          ...preferences,
                          translationFontSize: Number(event.target.value),
                        })
                      }
                    >
                      {TRANSLATION_FONT_SIZES.map(size => (
                        <option key={size} value={size}>
                          {size} px
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="field">
                  首次打开时的缩放
                  <select
                    aria-label="首次打开时的缩放"
                    value={preferences.defaultZoom}
                    onChange={event =>
                      onPreferences({ ...preferences, defaultZoom: event.target.value })
                    }
                  >
                    <option value="auto">自动</option>
                    <option value="page-width">适合页宽</option>
                    <option value="page-fit">适合页面</option>
                    <option value="1">100%</option>
                    <option value="1.25">125%</option>
                    <option value="1.5">150%</option>
                    <option value="2">200%</option>
                  </select>
                </label>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={preferences.restoreProgress}
                    onChange={event =>
                      onPreferences({ ...preferences, restoreProgress: event.target.checked })
                    }
                  />
                  恢复上次阅读进度
                </label>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={preferences.selectionPopup}
                    onChange={event =>
                      onPreferences({ ...preferences, selectionPopup: event.target.checked })
                    }
                  />
                  拖选结束后显示操作栏
                </label>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={preferences.showOriginal}
                    onChange={event =>
                      onPreferences({ ...preferences, showOriginal: event.target.checked })
                    }
                  />
                  译文中默认展开原文
                </label>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={preferences.showMetadata}
                    onChange={event =>
                      onPreferences({ ...preferences, showMetadata: event.target.checked })
                    }
                  />
                  直接显示模型、耗时与用量
                </label>
                <fieldset className="appearance-picker settings-workspace-group">
                  <legend>工作区</legend>
                  <label className="checkbox">
                    <input
                      type="checkbox"
                      checked={preferences.folderFollowActiveDocument}
                      onChange={event =>
                        onPreferences({
                          ...preferences,
                          folderFollowActiveDocument: event.target.checked,
                        })
                      }
                    />
                    文件夹面板跟随当前文档
                  </label>
                  <label className="checkbox">
                    <input
                      type="checkbox"
                      checked={!preferences.showLineNumbers}
                      onChange={event =>
                        onPreferences({ ...preferences, showLineNumbers: !event.target.checked })
                      }
                    />
                    隐藏编辑器行数条
                  </label>
                </fieldset>
              </section>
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
                section="translation"
                automatic={automatic}
                onAutomatic={onAutomatic}
                showMetadata={preferences.showMetadata}
                showOriginal={preferences.showOriginal}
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
              <section>
                <h2>本地数据</h2>
                <p className="muted">缓存与笔记分开保存。清理缓存不会删除笔记。</p>
                <div className="data-actions">
                  <button
                    type="button"
                    className="btn-danger"
                    disabled={!documentKey}
                    onClick={() => {
                      void dataAction(() => repository.clearCache(documentKey), '当前文档缓存已清理');
                    }}
                  >
                    清理当前文档缓存
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => {
                      void dataAction(() => exportNotes(repository.snapshot.notes), '笔记导出操作已完成');
                    }}
                  >
                    导出全部笔记
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={!onRecoverDrafts}
                    onClick={onRecoverDrafts}
                  >
                    恢复文本草稿
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={!onRecoverPdfs}
                    onClick={onRecoverPdfs}
                  >
                    恢复 PDF 批注
                  </button>
                </div>
                <p className="muted">最近文件与笔记可在顶部左侧“文档导航”面板中管理。</p>
              </section>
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
