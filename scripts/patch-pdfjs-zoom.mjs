// Apply to the pinned PDF.js 6.5.438 build after the other local patches.
import { readFileSync, writeFileSync } from 'node:fs';

const marker = '// PDFreader zoom patch';
function patch(path, apply) {
  let source = readFileSync(path, 'utf8');
  if (!source.includes('pdfjsVersion = 6.5.438')) throw Error(`Unexpected PDF.js version: ${path}`);
  if (source.includes(marker)) return;
  apply((before, after) => {
    if (source.split(before).length !== 2) throw Error(`Patch context mismatch in ${path}: ${before.slice(0, 90)}`);
    source = source.replace(before, () => after);
  });
  writeFileSync(path, `${source}\n${marker}\n`);
}

patch('public/pdfjs/web/viewer.mjs', replace => {
  replace('const DEFAULT_SCALE_DELTA = 1.1;\nconst MIN_SCALE = 0.1;\nconst MAX_SCALE = 25.0;',
    'const ZOOM_STEP_PERCENT = 10;\nconst MIN_SCALE = 0.1;\nconst MAX_SCALE = 2;');

  // Use the same limits for gestures, presets, numeric input, and PDF destinations.
  replace('    this._currentScaleValue = newValue.toString();\n    if (this.#isSameScale(newScale)) {', `    newScale = MathClamp(newScale, MIN_SCALE, MAX_SCALE);
    const scaleValue = (preset ? newValue : newScale).toString();
    const modeChanged = this._currentScaleValue !== scaleValue;
    this._currentScaleValue = scaleValue;
    if (this.#isSameScale(newScale)) {`);
  replace('      if (preset) {\n        this.eventBus.dispatch("scalechanging", {',
    '      if (preset || modeChanged) {\n        this.eventBus.dispatch("scalechanging", {');
  replace('          presetValue: newValue\n        });', '          presetValue: preset ? newValue : undefined\n        });');
  replace('    this.clearSelection();\n    this.viewer.style.setProperty("--scale-factor",',
    '    this.eventBus.dispatch("pdfreaderbeforescalechange", { source: this });\n    this.clearSelection();\n    this.viewer.style.setProperty("--scale-factor",');

  replace(`      const delta = steps > 0 ? (/* inlined export .DEFAULT_SCALE_DELTA */1.1) : 1 / (/* inlined export .DEFAULT_SCALE_DELTA */1.1);
      const round = steps > 0 ? Math.ceil : Math.floor;
      steps = Math.abs(steps);
      do {
        newScale = round((newScale * delta).toFixed(2) * 10) / 10;
      } while (--steps > 0);
    }
    newScale = MathClamp(newScale, (/* inlined export .MIN_SCALE */0.1), (/* inlined export .MAX_SCALE */25));`,
    `      newScale = (Math.round(newScale * 100) + steps * ZOOM_STEP_PERCENT) / 100;
      // The numeric setter treats a nonpositive value as a preset name.
      newScale = Math.max(MIN_SCALE, newScale);
    }`);
  replace('opts.zoomOut.disabled = pageScale <= (/* inlined export .MIN_SCALE */0.1);', 'opts.zoomOut.disabled = pageScale <= MIN_SCALE;');
  replace('opts.zoomIn.disabled = pageScale >= (/* inlined export .MAX_SCALE */25);', 'opts.zoomIn.disabled = pageScale >= MAX_SCALE;');
  replace('MathClamp(previousScale * factor * this[prop], (/* inlined export .MIN_SCALE */0.1), (/* inlined export .MAX_SCALE */25))',
    'MathClamp(previousScale * factor * this[prop], MIN_SCALE, MAX_SCALE)');
});

patch('public/pdfjs/build/pdf.mjs', replace => {
  // Ink's editor margin contributes to its serialized rectangle. Keep the
  // normalized bounds on zoom while updating dimensions for later edits.
  replace(`  onScaleChanging() {
    if (!this.parent) {
      return;
    }
    const bbox = this._drawOutlines.updateParentDimensions(this.parentDimensions, this.parent.scale);`,
    `  onScaleChanging(keepPageBounds = false) {
    if (!this.parent) {
      return;
    }
    const bbox = this._drawOutlines.updateParentDimensions(this.parentDimensions, this.parent.scale, keepPageBounds);`);
  replace(`  updateParentDimensions([width, height], scale) {
    const [oldMarginX, oldMarginY] = this.#getMarginComponents();
    this.#parentWidth = width;
    this.#parentHeight = height;
    this.#parentScale = scale;
    const [newMarginX, newMarginY] = this.#getMarginComponents();`,
    `  updateParentDimensions([width, height], scale, keepPageBounds = false) {
    const [oldMarginX, oldMarginY] = this.#getMarginComponents();
    if (keepPageBounds) {
      this.#innerMargin *= scale / this.#parentScale;
    }
    this.#parentWidth = width;
    this.#parentHeight = height;
    this.#parentScale = scale;
    if (keepPageBounds) {
      return null;
    }
    const [newMarginX, newMarginY] = this.#getMarginComponents();`);
  replace(`    super.onScaleChanging();
    const {
      _drawId,
      _drawingOptions,
      parent
    } = this;
    _drawingOptions.updateSVGProperty("stroke-width");`,
    `    super.onScaleChanging(true);
    const {
      _drawId,
      _drawingOptions,
      parent
    } = this;
    _drawingOptions.updateSVGProperty("stroke-width");`);
});
