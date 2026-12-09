// Coordinates are relative to the unscaled canvas content origin.
export const alignWorld = value => Math.round(value);
export function guideScreenPosition(guide, camera, titleHeight, dpr = 1, origin = 0) {
  const ratio = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const raw = guide.axis === 'x' ? camera.x + guide.value * camera.zoom : camera.y + titleHeight + guide.value * camera.zoom;
  return Math.round((raw + origin) * ratio) / ratio - origin;
}
export function guideWorldPosition(axis, x, y, camera, titleHeight) {
  return alignWorld(axis === 'x' ? (x - camera.x) / camera.zoom : (y - camera.y - titleHeight) / camera.zoom);
}
export function readGuides(storage, scope, scene) {
  try {
    if (!scope || !scene) return { lines: [], visible: true };
    const data = JSON.parse(storage?.getItem(guideKey(scope, scene)));
    if (!data || !Array.isArray(data.lines)) return { lines: [], visible: true };
    const ids = new Set();
    const lines = data.lines.filter(line => line && typeof line.id === 'string' && line.id && !ids.has(line.id) && (line.axis === 'x' || line.axis === 'y') && Number.isFinite(line.value) && Math.abs(line.value) < 1e7 && ids.add(line.id))
      .map(line => ({ id: line.id, axis: line.axis, value: alignWorld(line.value) }));
    return { lines, visible: typeof data.visible === 'boolean' ? data.visible : true };
  } catch { return { lines: [], visible: true }; }
}
export function guideKey(scope, scene) { return 'miyoo-canvas-guides:' + JSON.stringify([scope, scene]); }
export function writeGuides(storage, scope, scene, state) {
  try { if (scope && scene) storage?.setItem(guideKey(scope, scene), JSON.stringify(state)); } catch { /* Storage is optional. */ }
}
export function contextKind(target) {
  if (target.closest('[data-canvas-controls],[role="menu"],dialog,[popover]')) return 'native';
  if (target.closest('[data-guide-id]')) return 'guide';
  const board = target.closest('[data-board]');
  if (!board) return 'canvas';
  const surface = target.closest('[data-board-surface][data-selected="true"]');
  if (surface && target !== surface && !target.closest('.board-hit-target')) return 'native';
  return 'board';
}
