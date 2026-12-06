import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  DEFAULT_READER_PREFERENCES,
  repository,
  type Layout,
  type ReaderPreferences,
  type ScrollbarMode,
} from '../local/repository';
import {
  DEFAULT_ACCENT,
  DEFAULT_DENSITY,
  DEFAULT_PALETTE,
  type Accent,
  type ColorScheme,
  type Density,
  type Palette,
  type ThemeMode,
} from '../ui/appearance';
import {
  DEFAULT_FOLDER_WIDTH,
  DEFAULT_WIDTHS,
  FOLDER_WIDTH_KEY,
  MIN_FOLDER_WIDTH,
  MIN_LEFT_WIDTH,
  WIDTHS_KEY,
  parseFolderWidth,
  parseWidths,
} from '../ui/panel-widths';

const systemColorScheme = window.matchMedia('(prefers-color-scheme: dark)');

/**
 * 管理主题、强调色、调色板、界面密度、阅读器偏好、窗口宽度以及抽屉模式状态与持久化。
 */
export function useAppearanceAndLayout(onError: (message: string) => void) {
  const [left, setLeft] = useState(false);
  const [folderOpen, setFolderOpen] = useState(false);
  const [drawer, setDrawer] = useState<'left' | 'right' | 'folder' | null>('right');
  const [reading, setReading] = useState(false);
  const [theme, setTheme] = useState<ThemeMode>('system');
  const [systemTheme, setSystemTheme] = useState<ColorScheme>(() => (systemColorScheme.matches ? 'dark' : 'light'));
  const [accent, setAccent] = useState<Accent>(DEFAULT_ACCENT);
  const [palette, setPalette] = useState<Palette>(DEFAULT_PALETTE);
  const [density, setDensity] = useState<Density>(DEFAULT_DENSITY);
  const [localReady, setLocalReady] = useState(false);
  const [preferences, setPreferences] = useState<ReaderPreferences>(DEFAULT_READER_PREFERENCES);
  const [viewport, setViewport] = useState(window.innerWidth);
  const [preferredWidths, setPreferredWidths] = useState(() => {
    try {
      return parseWidths(localStorage.getItem(WIDTHS_KEY));
    } catch {
      return DEFAULT_WIDTHS;
    }
  });
  const [preferredFolderWidth, setPreferredFolderWidth] = useState(() => {
    try {
      return parseFolderWidth(localStorage.getItem(FOLDER_WIDTH_KEY));
    } catch {
      return DEFAULT_FOLDER_WIDTH;
    }
  });

  const colorScheme: ColorScheme = theme === 'system' ? systemTheme : theme;
  const leftDrawer = viewport < 1150;
  const narrow = viewport <= 780;
  const layout: Layout = {
    left,
    reading,
    leftWidth: preferredWidths.left,
    rightWidth: preferredWidths.right,
    theme,
    accent,
    palette,
    density,
  };

  const prefsRef = useRef(preferences);
  const layoutRef = useRef(layout);
  const lastViewport = useRef(window.innerWidth);

  useLayoutEffect(() => {
    prefsRef.current = preferences;
    layoutRef.current = layout;
  });

  function applyLayout(value: Layout) {
    setLeft(value.left);
    setReading(value.reading);
    setTheme(value.theme);
    setAccent(value.accent ?? DEFAULT_ACCENT);
    setPalette(value.palette ?? DEFAULT_PALETTE);
    setDensity(value.density ?? DEFAULT_DENSITY);
    setPreferredWidths(previous => ({ ...previous, left: value.leftWidth, right: value.rightWidth }));
  }

  function initLocalAppearance(bookLayout: Layout, bookPreferences: Partial<ReaderPreferences> | undefined) {
    applyLayout(bookLayout);
    const nextPreferences = { ...DEFAULT_READER_PREFERENCES, ...bookPreferences };
    setPreferences(nextPreferences);
    prefsRef.current = nextPreferences;
    setLocalReady(true);
  }

  async function changePreferences(value: ReaderPreferences) {
    setPreferences(value);
    prefsRef.current = value;
    try {
      await repository.savePreferences(value);
    } catch (error) {
      onError(String(error));
    }
  }

  function setScrollbarMode(mode: ScrollbarMode) {
    void changePreferences({ ...prefsRef.current, scrollbarMode: mode });
  }

  function resizeNavigation(value: number, leftMax: number) {
    setPreferredWidths(previous => ({ ...previous, left: Math.max(MIN_LEFT_WIDTH, Math.min(leftMax, value)) }));
  }

  function resizeFolder(value: number, folderMax: number) {
    setPreferredFolderWidth(Math.max(MIN_FOLDER_WIDTH, Math.min(folderMax, value)));
  }

  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  useEffect(() => {
    const change = () => setSystemTheme(systemColorScheme.matches ? 'dark' : 'light');
    systemColorScheme.addEventListener('change', change);
    change();
    return () => systemColorScheme.removeEventListener('change', change);
  }, []);

  useEffect(() => {
    Object.assign(document.documentElement.dataset, {
      theme: colorScheme,
      accent,
      palette,
      density,
      scrollbarMode: preferences.scrollbarMode,
    });
  }, [colorScheme, accent, palette, density, preferences.scrollbarMode]);

  useEffect(() => {
    const { style } = document.documentElement;
    style.setProperty('--ui-font-size', preferences.uiFontSize + 'px');
    style.setProperty('--translation-font-size', preferences.translationFontSize + 'px');
  }, [preferences.uiFontSize, preferences.translationFontSize]);

  useEffect(() => {
    try {
      localStorage.setItem(WIDTHS_KEY, JSON.stringify(preferredWidths));
    } catch {}
  }, [preferredWidths]);

  useEffect(() => {
    try {
      localStorage.setItem(FOLDER_WIDTH_KEY, String(preferredFolderWidth));
    } catch {}
  }, [preferredFolderWidth]);

  useEffect(() => {
    if (!localReady) return;
    const timer = setTimeout(() => {
      void repository.saveLayout(layoutRef.current).catch(() => {});
    }, 400);
    return () => clearTimeout(timer);
  }, [localReady, left, reading, preferredWidths.left, preferredWidths.right, theme, accent, palette, density]);

  return {
    left,
    setLeft,
    folderOpen,
    setFolderOpen,
    drawer,
    setDrawer,
    reading,
    setReading,
    theme,
    setTheme,
    colorScheme,
    accent,
    setAccent,
    palette,
    setPalette,
    density,
    setDensity,
    localReady,
    preferences,
    prefsRef,
    viewport,
    lastViewport,
    leftDrawer,
    narrow,
    preferredWidths,
    preferredFolderWidth,
    layout,
    layoutRef,
    initLocalAppearance,
    changePreferences,
    setScrollbarMode,
    resizeNavigation,
    resizeFolder,
  };
}
