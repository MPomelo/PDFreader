// Keep the native scroll offsets and input behavior. Only the draggable thumb is drawn here.
const root = document.documentElement;
const colors = matchMedia('(forced-colors: active)');
const containers = '#viewerContainer,.cm-scroller,.text-preview,.word-viewport,.sheet-grid-viewport,.folder-scroll,.navigation,.annotation-panel,.translation,.chat-messages,.chat-history,.chat-picker,.chat-materials,.settings-content,.ai-providers-list,.ai-model-selector-list,.welcome,dialog,.note-sheet,.command-popup';
const overlays = new Map();
let frame;
let dragged;
let edgeTarget;

function mode() {
  return colors.matches ? 'system' : (root.dataset.scrollbarMode || 'auto-hide');
}

function inView(node) {
  const rect = node.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 &&
    rect.top < innerHeight && rect.left < innerWidth && !node.closest('[hidden]');
}

function remove(node, record) {
  const { rails, timer, resize } = record;
  clearTimeout(timer);
  resize.disconnect();
  if (dragged?.node === node) dragged = undefined;
  for (const rail of rails) rail.remove();
  overlays.delete(node);
}

function sync(node, record) {
  if (!node.isConnected || !inView(node) || !['always', 'auto-hide'].includes(mode())) {
    remove(node, record);
    return;
  }
  const box = node.getBoundingClientRect();
  for (const [index, axis] of ['vertical', 'horizontal'].entries()) {
    const vertical = index === 0;
    const rail = record.rails[index];
    const total = vertical ? node.scrollHeight : node.scrollWidth;
    const available = vertical ? node.clientHeight : node.clientWidth;
    if (rail.hidden !== (total <= available + 1)) rail.hidden = total <= available + 1;
    if (rail.hidden) continue;
    const size = Math.min(available, Math.max(24, available * available / total));
    const offset = (vertical ? node.scrollTop : Math.abs(node.scrollLeft)) / (total - available) * (available - size);
    rail.dataset.axis = axis;
    rail.style.top = (box.top + node.clientTop + (vertical ? offset : availableFromBottom(node))) + 'px';
    rail.style.left = (box.left + node.clientLeft + (vertical ? node.clientWidth - 11 : offset)) + 'px';
    rail.style[vertical ? 'height' : 'width'] = size + 'px';
    rail.style.setProperty('--offset-scale', String((total - available) / Math.max(1, available - size)));
  }
}

function availableFromBottom(node) {
  return node.clientHeight - 11;
}

function show(node, transient = true) {
  const current = mode();
  if (!node?.matches(containers) || current === 'hidden' || current === 'system' || !inView(node) ||
      (node.scrollHeight <= node.clientHeight + 1 && node.scrollWidth <= node.clientWidth + 1)) return;
  let record = overlays.get(node);
  if (!record) {
    const surface = node.closest('dialog[open], [popover]:popover-open') || document.body;
    const rails = [true, false].map(vertical => {
      const rail = document.createElement('div');
      rail.className = 'overlay-scroll-thumb';
      rail.setAttribute('aria-hidden', 'true');
      rail.addEventListener('pointerdown', event => {
        if (event.button !== 0) return;
        event.preventDefault();
        rail.setPointerCapture(event.pointerId);
        dragged = { node, rail, vertical, initial: vertical ? node.scrollTop : node.scrollLeft, point: vertical ? event.clientY : event.clientX };
        rail.dataset.dragging = '';
      });
      rail.addEventListener('pointermove', event => {
        if (dragged?.rail !== rail) return;
        const point = vertical ? event.clientY : event.clientX;
        const value = dragged.initial + (point - dragged.point) * Number(rail.style.getPropertyValue('--offset-scale'));
        if (vertical) node.scrollTop = value;
        else node.scrollLeft = value;
        sync(node, overlays.get(node));
      });
      rail.addEventListener('lostpointercapture', () => {
        if (dragged?.rail !== rail) return;
        dragged = undefined;
        delete rail.dataset.dragging;
        show(node);
      });
      surface.append(rail);
      return rail;
    });
    const resize = new ResizeObserver(() => {
      const current = overlays.get(node);
      if (current) sync(node, current);
    });
    resize.observe(node);
    record = { rails, timer: undefined, resize };
    overlays.set(node, record);
    requestAnimationFrame(() => {
      if (overlays.get(node) === record) for (const rail of rails) rail.dataset.visible = '';
    });
  }
  clearTimeout(record.timer);
  sync(node, record);
  if (current === 'auto-hide' && transient && edgeTarget !== node && dragged?.node !== node) {
    record.timer = setTimeout(() => {
      for (const rail of record.rails) delete rail.dataset.visible;
      record.timer = setTimeout(() => remove(node, record), 250);
    }, 1200);
  }
}

function refresh() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = undefined;
    root.toggleAttribute('data-overlay-scrollbars', !colors.matches);
    for (const [node, record] of overlays) sync(node, record);
    if (mode() === 'always') document.querySelectorAll(containers).forEach(node => show(node, false));
    else for (const node of overlays.keys()) show(node);
  });
}

document.addEventListener('scroll', event => {
  if (event.target instanceof Element) show(event.target);
  if (overlays.size > 1) for (const [node, record] of overlays) sync(node, record);
}, true);
document.addEventListener('pointermove', event => {
  if (mode() !== 'auto-hide' || dragged || !(event.target instanceof Element)) return;
  const hovered = event.target.closest('.overlay-scroll-thumb');
  const scrollable = hovered ? Array.from(overlays).find(([, record]) => record.rails.includes(hovered))?.[0]
    : event.target.closest(containers);
  const box = scrollable?.getBoundingClientRect();
  const next = box && (hovered || box.right - event.clientX < 14 || box.bottom - event.clientY < 14) ? scrollable : undefined;
  if (next === edgeTarget) return;
  const previous = edgeTarget;
  edgeTarget = next;
  if (previous) show(previous);
  if (next) show(next, false);
}, { passive: true });
document.addEventListener('pointerleave', () => {
  const previous = edgeTarget;
  edgeTarget = undefined;
  if (previous) show(previous);
});
const observer = new MutationObserver(records => {
  if (records.some(record => record.type === 'attributes' ? !record.target.matches('.overlay-scroll-thumb') :
    [...record.addedNodes, ...record.removedNodes].some(node => !(node instanceof Element) || !node.matches('.overlay-scroll-thumb')))) refresh();
});
observer.observe(root, { attributes: true, attributeFilter: ['data-scrollbar-mode', 'class'] });
observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'open', 'data-mode'] });
colors.addEventListener('change', refresh);
window.addEventListener('resize', refresh);
document.addEventListener('toggle', refresh, true);
refresh();
