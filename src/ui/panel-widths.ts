export type PanelWidths = { left: number; right: number };
export const DEFAULT_WIDTHS: PanelWidths = { left: 216, right: 340 };
export const WIDTHS_KEY = 'pdfreader.panel-widths.v1';
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, Math.max(min, max)));
export function parseWidths(json: string | null): PanelWidths {
  try {
    const value = JSON.parse(json || 'null');
    return { left: Number.isFinite(value?.left) ? clamp(value.left, 160, 400) : DEFAULT_WIDTHS.left,
      right: Number.isFinite(value?.right) ? clamp(value.right, 280, 720) : DEFAULT_WIDTHS.right };
  } catch { return { ...DEFAULT_WIDTHS }; }
}
export function panelLayout(preferred: PanelWidths, viewport: number, left: boolean, right: boolean, minimumReader = 360) {
  const overlay = viewport <= 1000;
  const leftMax = Math.max(160, Math.min(400, viewport - minimumReader - (right && !overlay ? 280 : 0) - 12));
  const leftWidth = left ? clamp(preferred.left, 160, leftMax) : 0;
  const rightMax = Math.max(280, Math.min(720, overlay ? viewport - 80 : viewport - minimumReader - leftWidth - 12));
  return { left: leftWidth, right: right ? clamp(preferred.right, 280, rightMax) : 0, leftMax, rightMax, overlay };
}
