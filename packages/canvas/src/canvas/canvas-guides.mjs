// @ts-check
import { boardBounds } from '../flow/edge-routing.mjs';
import { boardLocalPosition as sharedBoardLocalPosition } from '@miyoo/schema/layout';

// Coordinates are relative to the unscaled canvas content origin.
export const alignWorld = (/** @type {any} */ value) => Math.round(value);
export const boardGrid = 4;
export const boardClearance = 48;
export const boardHeadingHeight = 44;
export const standardColGap = 160;
export const standardRowGap = 120;
const horizontalSnapGaps = [boardClearance, standardColGap];
const verticalSnapGaps = [boardClearance, standardRowGap];

/**
 * 按拖动起点到当前指针的总位移执行 Shift 轴向锁定：
 * - lockAxis 为假时原样返回；
 * - |dx| >= |dy| 锁定水平（dy = 0, axis = 'x'），否则锁定垂直（dx = 0, axis = 'y'）。
 */
export function constrainDragDelta(/** @type {any} */ { dx = 0, dy = 0, lockAxis = false } = {}) {
  const safeDx = Number.isFinite(dx) ? dx : 0;
  const safeDy = Number.isFinite(dy) ? dy : 0;
  if (!lockAxis) return { dx: safeDx, dy: safeDy, axis: null };
  if (Math.abs(safeDx) >= Math.abs(safeDy)) {
    return { dx: safeDx, dy: 0, axis: 'x' };
  }
  return { dx: 0, dy: safeDy, axis: 'y' };
}

export function boardDragPosition(/** @type {any} */ origin, /** @type {any} */ delta, /** @type {any} */ zoom, /** @type {any} */ snap, /** @type {any} */ { lockedAxis = null } = {}) {
  if (delta.x === 0 && delta.y === 0) return { x: origin.x, y: origin.y };
  const align = (/** @type {any} */ value) => snap ? Math.round(value / boardGrid) * boardGrid : value;
  const x = lockedAxis === 'y' ? origin.x : align(origin.x + delta.x / zoom);
  const y = lockedAxis === 'x' ? origin.y : align(origin.y + delta.y / zoom);
  return { x, y };
}

/**
 * 自由拖动时按当前缩放提供轻量磁吸（同排/同列边界对齐 + 标准间距 48/160/120），
 * 仅在垂直交叠轴不重叠时吸边对齐，避免重叠拖动时抢占目标坐标；
 * lockedAxis 为 'x' 时绝不改变 Y，为 'y' 时绝不改变 X。
 */
export function snapBoardDrag(/** @type {any} */ desired, /** @type {any} */ board, /** @type {any} */ others, /** @type {any} */ zoom, /** @type {any} */ snap, /** @type {any} */ { lockedAxis = null } = {}) {
  if (!snap || !others?.length) return { position: desired, spacing: [] };
  const tolerance = Math.min(10, 4 / (zoom > 0 ? zoom : 1));
  const allowX = lockedAxis !== 'y';
  const allowY = lockedAxis !== 'x';
  let bestX = desired.x;
  let distX = Infinity;
  let bestY = desired.y;
  let distY = Infinity;

  const tryX = (/** @type {any} */ candidate) => {
    if (!allowX) return;
    const d = Math.abs(candidate - desired.x);
    if (d <= tolerance && d < distX) {
      distX = d;
      bestX = candidate;
    }
  };
  const tryY = (/** @type {any} */ candidate) => {
    if (!allowY) return;
    const d = Math.abs(candidate - desired.y);
    if (d <= tolerance && d < distY) {
      distY = d;
      bestY = candidate;
    }
  };

  for (const peer of others) {
    const yOverlap = desired.y - boardHeadingHeight < peer.y + peer.h &&
      desired.y + board.h + boardHeadingHeight > peer.y;
    if (yOverlap) {
      for (const gap of horizontalSnapGaps) {
        tryX(peer.x + peer.w + gap);
        tryX(peer.x - board.w - gap);
      }
    } else {
      tryX(peer.x);
      tryX(peer.x + (peer.w - board.w) / 2);
      tryX(peer.x + peer.w - board.w);
    }

    const xOverlap = desired.x < peer.x + peer.w && desired.x + board.w > peer.x;
    if (xOverlap) {
      for (const gap of verticalSnapGaps) {
        tryY(peer.y + peer.h + boardHeadingHeight + gap);
        tryY(peer.y - boardHeadingHeight - board.h - gap);
      }
    } else {
      tryY(peer.y);
      tryY(peer.y + (peer.h - board.h) / 2);
      tryY(peer.y + peer.h - board.h);
    }
  }

  const position = { x: bestX, y: bestY };
  return { position, spacing: boardSpacing({ ...board, ...position }, others) };
}

/**
 * 计算与相邻画板恰好命中标准间距（48/160/120）的轻量间距提示线。
 */
export function boardSpacing(/** @type {any} */ board, /** @type {any} */ others) {
  if (!others?.length) return [];
  const gapEpsilon = 1;
  /** @type {Record<string, any>} */
  const candidates = { left: null, right: null, top: null, bottom: null };

  const pick = (/** @type {any} */ side, /** @type {any} */ dist, /** @type {any} */ guide) => {
    if (!candidates[side] || dist < candidates[side].dist) {
      candidates[side] = { dist, guide };
    }
  };

  for (const peer of others) {
    const yStart = Math.max(board.y, peer.y);
    const yEnd = Math.min(board.y + board.h, peer.y + peer.h);
    if (yEnd > yStart) {
      if (board.x >= peer.x + peer.w) {
        const gap = Math.round(board.x - (peer.x + peer.w));
        if (horizontalSnapGaps.some((/** @type {any} */ target) => Math.abs(gap - target) <= gapEpsilon)) {
          pick('left', gap, {
            id: 'spacing-left', axis: 'x', cross: (yStart + yEnd) / 2,
            from: peer.x + peer.w, to: board.x, label: String(gap),
          });
        }
      } else if (peer.x >= board.x + board.w) {
        const gap = Math.round(peer.x - (board.x + board.w));
        if (horizontalSnapGaps.some((/** @type {any} */ target) => Math.abs(gap - target) <= gapEpsilon)) {
          pick('right', gap, {
            id: 'spacing-right', axis: 'x', cross: (yStart + yEnd) / 2,
            from: board.x + board.w, to: peer.x, label: String(gap),
          });
        }
      }
    }

    const xStart = Math.max(board.x, peer.x);
    const xEnd = Math.min(board.x + board.w, peer.x + peer.w);
    if (xEnd > xStart) {
      if (board.y - boardHeadingHeight >= peer.y + peer.h) {
        const gap = Math.round(board.y - boardHeadingHeight - (peer.y + peer.h));
        if (verticalSnapGaps.some((/** @type {any} */ target) => Math.abs(gap - target) <= gapEpsilon)) {
          pick('top', gap, {
            id: 'spacing-top', axis: 'y', cross: (xStart + xEnd) / 2,
            from: peer.y + peer.h, to: board.y - boardHeadingHeight, label: String(gap),
          });
        }
      } else if (peer.y - boardHeadingHeight >= board.y + board.h) {
        const gap = Math.round(peer.y - boardHeadingHeight - (board.y + board.h));
        if (verticalSnapGaps.some((/** @type {any} */ target) => Math.abs(gap - target) <= gapEpsilon)) {
          pick('bottom', gap, {
            id: 'spacing-bottom', axis: 'y', cross: (xStart + xEnd) / 2,
            from: board.y + board.h, to: peer.y - boardHeadingHeight, label: String(gap),
          });
        }
      }
    }
  }

  return Object.values(candidates).filter(Boolean).map((/** @type {any} */ entry) => entry.guide);
}

export const boardLocalPosition = sharedBoardLocalPosition;

export function boardAlignment(/** @type {any} */ board, /** @type {any} */ others, /** @type {any} */ zoom, /** @type {any} */ { markers = false } = {}) {
  const tolerance = 4 / zoom;
  const bounds = boardBounds(board);
  const axes = [
    ['x', 'top', 'bottom', (/** @type {any} */ rect) => [rect.left, (rect.left + rect.right) / 2, rect.right]],
    ['y', 'left', 'right', (/** @type {any} */ rect) => [rect.top, (rect.top + rect.bottom) / 2, rect.bottom]],
  ];
  return axes.flatMap((/** @type {any} */ [axis, from, to, marks]) => {
    let nearest = Infinity, line;
    const positions = marks(bounds);
    /** @type {Record<string, any>} */
    const b = bounds;
    for (const other of others) {
      /** @type {Record<string, any>} */
      const peer = boardBounds(other);
      for (const value of marks(peer)) {
        const distance = Math.min(...positions.map((/** @type {any} */ mark) => Math.abs(value - mark)));
        if (distance > tolerance || distance >= nearest) continue;
        nearest = distance;
        line = { id: 'alignment-' + axis, axis, value,
          from: Math.min(b[from], peer[from]), to: Math.max(b[to], peer[to]),
          ...(markers && { markers: b[from] <= peer[from] ? [b[to], peer[from]] : [peer[to], b[from]] }) };
      }
    }
    return line ? [line] : [];
  });
}

// 每个障碍矩形在位置坐标中对应一个禁区。最近的可放点落在禁区边、
// 边的交点，或它们向禁区外取整的栅格点上。
export function nearestBoardPosition(/** @type {any} */ desired, /** @type {any} */ board, /** @type {any} */ others, /** @type {any} */ snap) {
  const bounds = boardBounds({ ...board, x: 0, y: 0 });
  const forbidden = others.map((/** @type {any} */ other) => {
    const rect = boardBounds(other, boardClearance);
    return { left: rect.left - bounds.right, right: rect.right - bounds.left,
      top: rect.top - bounds.bottom, bottom: rect.bottom - bounds.top };
  });
  const fits = (/** @type {any} */ x, /** @type {any} */ y) => !forbidden.some((/** @type {any} */ rect) => x > rect.left && x < rect.right && y > rect.top && y < rect.bottom);
  if (fits(desired.x, desired.y)) return desired;
  const edge = (/** @type {any} */ value, /** @type {any} */ round) => snap ? round(value / boardGrid) * boardGrid : value;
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

export const sameBoardPosition = (/** @type {any} */ left, /** @type {any} */ right) => left === right ||
  Boolean(left && right && left.x === right.x && left.y === right.y);

export function setBoardMove(/** @type {any} */ history, /** @type {any} */ entry, /** @type {any} */ redo, /** @type {any} */ order) {
  const { past, future } = history;
  if (redo === undefined) return { past: [...past, entry], future: [] };
  return redo ? { past: [...past, entry], future: future.slice(0, -1) }
    : { past: past.slice(0, -1), future: [...future, { ...entry, undone: order }] };
}
export function guideScreenPosition(/** @type {any} */ guide, /** @type {any} */ camera, /** @type {any} */ titleHeight, dpr = 1, origin = 0) {
  const ratio = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const raw = guide.axis === 'x' ? camera.x + guide.value * camera.zoom : camera.y + titleHeight + guide.value * camera.zoom;
  return Math.round((raw + origin) * ratio) / ratio - origin;
}
export function guideWorldPosition(/** @type {any} */ axis, /** @type {any} */ x, /** @type {any} */ y, /** @type {any} */ camera, /** @type {any} */ titleHeight) {
  return alignWorld(axis === 'x' ? (x - camera.x) / camera.zoom : (y - camera.y - titleHeight) / camera.zoom);
}
export function readGuides(/** @type {any} */ storage, /** @type {any} */ scope, /** @type {any} */ scene) {
  try {
    if (!scope || !scene) return { lines: [], visible: true };
    const data = JSON.parse(storage?.getItem(guideKey(scope, scene)));
    if (!data || !Array.isArray(data.lines)) return { lines: [], visible: true };
    const ids = new Set();
    const lines = data.lines.filter((/** @type {any} */ line) => line && typeof line.id === 'string' && line.id && !ids.has(line.id) && (line.axis === 'x' || line.axis === 'y') && Number.isFinite(line.value) && Math.abs(line.value) < 1e7 && ids.add(line.id))
      .map((/** @type {any} */ line) => ({ id: line.id, axis: line.axis, value: alignWorld(line.value) }));
    return { lines, visible: typeof data.visible === 'boolean' ? data.visible : true };
  } catch { return { lines: [], visible: true }; }
}
export function guideKey(/** @type {any} */ scope, /** @type {any} */ scene) { return 'miyoo-canvas-guides:' + JSON.stringify([scope, scene]); }
export function writeGuides(/** @type {any} */ storage, /** @type {any} */ scope, /** @type {any} */ scene, /** @type {any} */ state) {
  try { if (scope && scene) storage?.setItem(guideKey(scope, scene), JSON.stringify(state)); } catch { /* Storage is optional. */ }
}
export function contextKind(/** @type {any} */ target) {
  if (target.closest('[data-canvas-controls],[role="menu"],dialog,[popover]')) return 'native';
  if (target.closest('[data-guide-id]')) return 'guide';
  const board = target.closest('[data-board]');
  if (!board) return 'canvas';
  const surface = target.closest('[data-board-surface][data-selected="true"]');
  if (
    surface
    && target !== surface
    && !target.closest('.board-hit-target,.device-native-live,.device-surface-tree-overlay,.board-image')
  ) return 'native';
  return 'board';
}
