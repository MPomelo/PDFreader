import { TRANSLATION_FONT_SIZES, UI_FONT_SIZES, type ReaderPreferences } from '../local/repository';
import { ACCENTS, DENSITIES, PALETTES, type Accent, type Density, type Palette, type ThemeMode } from './appearance';
import { scrollbarOptions } from './WorkspaceRail';

type Props = {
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
};

export function AppearanceSettingsSection({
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
}: Props) {
  return (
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
  );
}
