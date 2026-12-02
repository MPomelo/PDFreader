export type PanelWidths = { left: number; right: number };
export const DEFAULT_WIDTHS: PanelWidths = { left: 216, right: 340 };
export const MIN_LEFT_WIDTH = 120;
export const MIN_FOLDER_WIDTH = 140;
export const DEFAULT_FOLDER_WIDTH = 240;
export const WIDTHS_KEY = 'pdfreader.panel-widths.v1';
export const FOLDER_WIDTH_KEY = 'pdfreader.folder-width.v1';
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, Math.max(min, max)));
export function parseWidths(json: string | null): PanelWidths {
  try {
    const value = JSON.parse(json || 'null');
    return {
      left: Number.isFinite(value?.left) ? clamp(value.left, MIN_LEFT_WIDTH, 400) : DEFAULT_WIDTHS.left,
      right: Number.isFinite(value?.right) ? clamp(value.right, 280, 720) : DEFAULT_WIDTHS.right,
    };
  } catch { return { ...DEFAULT_WIDTHS }; }
}
export function parseFolderWidth(raw: string | null): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? clamp(value, MIN_FOLDER_WIDTH, 380) : DEFAULT_FOLDER_WIDTH;
}
export function panelLayout(preferred: PanelWidths, viewport: number, left: boolean, right: boolean, minimumReader = 360) {
  const overlay = viewport <= 1000;
  const leftMax = Math.max(MIN_LEFT_WIDTH, Math.min(400, viewport - minimumReader - (right && !overlay ? 280 : 0) - 12));
  const leftWidth = left ? clamp(preferred.left, MIN_LEFT_WIDTH, leftMax) : 0;
  const rightMax = Math.max(280, Math.min(720, overlay ? viewport - 80 : viewport - minimumReader - leftWidth - 12));
  return { left: leftWidth, right: right ? clamp(preferred.right, 280, rightMax) : 0, leftMax, rightMax, overlay };
}
