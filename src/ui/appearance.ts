export type ColorScheme = 'light' | 'dark';
export type ThemeMode = 'system' | ColorScheme;

export const PALETTES = { neutral: '中性灰', paper: '暖纸', mist: '冷雾蓝' } as const;
export type Palette = keyof typeof PALETTES;
export const DEFAULT_PALETTE: Palette = 'neutral';

export const DENSITIES = { standard: '标准', compact: '紧凑' } as const;
export type Density = keyof typeof DENSITIES;
export const DEFAULT_DENSITY: Density = 'standard';

export function isPalette(value: unknown): value is Palette {
  return typeof value === 'string' && Object.hasOwn(PALETTES, value);
}

export function isDensity(value: unknown): value is Density {
  return typeof value === 'string' && Object.hasOwn(DENSITIES, value);
}

export const ACCENTS = {
  blue: '蓝色', teal: '青绿', violet: '紫色', rose: '玫红', amber: '琥珀',
} as const;
export type Accent = keyof typeof ACCENTS;
export const DEFAULT_ACCENT: Accent = 'blue';

export function isAccent(value: unknown): value is Accent {
  return typeof value === 'string' && Object.hasOwn(ACCENTS, value);
}
