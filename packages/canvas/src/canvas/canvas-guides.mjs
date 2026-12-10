import { boardBounds } from '../flow/edge-routing.mjs';
import { overviewId } from '../workspace/scene-model.mjs';

// Coordinates are relative to the unscaled canvas content origin.
export const alignWorld = value => Math.round(value);
export const boardGrid = 4;
export const boardClearance = 48;

export function boardDragPosition(origin, delta, zoom, snap) {
  if (delta.x === 0 && delta.y === 0) return { x: origin.x, y: origin.y };
  const align = value => snap ? Math.round(value / boardGrid) * boardGrid : value;
  return { x: align(origin.x + delta.x / zoom), y: align(origin.y + delta.y / zoom) };
}

export function boardLocalPosition(model, board, position) {
  const group = model.groupOf(board.id);
  const parentId = board.parent ?? group;
  const parent = model.scene(group).captions.find(caption => caption.id === parentId) ??
    model.scene(overviewId).captions.find(caption => caption.id === parentId);
  return { x: position.x - (parent?.x ?? 0), y: position.y - (parent?.y ?? 0) };
}

export function boardAlignment(board, others, zoom, { markers = false } = {}) {
  const tolerance = 4 / zoom;
  const bounds = boardBounds(board);
  const axes = [
    ['x', 'top', 'bottom', rect => [rect.left, (rect.left + rect.right) / 2, rect.right]],
    ['y', 'left', 'right', rect => [rect.top, (rect.top + rect.bottom) / 2, rect.bottom]],
  ];
  return axes.flatMap(([axis, from, to, marks]) => {
    let nearest = Infinity, line;
    const positions = marks(bounds);
    for (const other of others) {
      const peer = boardBounds(other);
      for (const value of marks(peer)) {
        const distance = Math.min(...positions.map(mark => Math.abs(value - mark)));
        if (distance > tolerance || distance >= nearest) continue;
        nearest = distance;
        line = { id: 'alignment-' + axis, axis, value,
          from: Math.min(bounds[from], peer[from]), to: Math.max(bounds[to], peer[to]),
          ...(markers && { markers: bounds[from] <= peer[from] ? [bounds[to], peer[from]] : [peer[to], bounds[from]] }) };
      }
    }
    return line ? [line] : [];
  });
}

// 每个障碍矩形在位置坐标中对应一个禁区。最近的可放点落在禁区边、
// 边的交点，或它们向禁区外取整的栅格点上。
export function nearestBoardPosition(desired, board, others, snap) {
  const bounds = boardBounds({ ...board, x: 0, y: 0 });
  const forbidden = others.map(other => {
    const rect = boardBounds(other, boardClearance);
    return { left: rect.left - bounds.right, right: rect.right - bounds.left,
      top: rect.top - bounds.bottom, bottom: rect.bottom - bounds.top };
  });
  const fits = (x, y) => !forbidden.some(rect => x > rect.left && x < rect.right && y > rect.top && y < rect.bottom);
  if (fits(desired.x, desired.y)) return desired;
  const edge = (value, round) => snap ? round(value / boardGrid) * boardGrid : value;
  const xs = new Set([desired.x]), ys = new Set([desired.y]);
  for (const { left, right, top, bottom } of forbidden) {
    xs.add(edge(left, Math.floor)).add(edge(right, Math.ceil));
    ys.add(edge(top, Math.floor)).add(edge(bottom, Math.ceil));
  }
  let best, distance = Infinity;
  for (const x of xs) {
    for (const y of ys) {
      const next = Math.hypot(x - desired.x, y - desired.y);
      if (next < distance && fits(x, y)) { best = { x, y }; distance = next; }
    }
  }
  return best;
}

export const sameBoardPosition = (left, right) => left === right ||
  Boolean(left && right && left.x === right.x && left.y === right.y);

export function setBoardMove(history, entry, redo, order) {
  const { past, future } = history;
  if (redo === undefined) return { past: [...past, entry], future: [] };
  return redo ? { past: [...past, entry], future: future.slice(0, -1) }
    : { past: past.slice(0, -1), future: [...future, { ...entry, undone: order }] };
}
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
