// @ts-check
import {
  buildRoundedOrthogonal,
  clampValue,
  point,
  roundCoord,
  sideNormals,
} from './edge-geometry.mjs';

const LEAD_CORNER_RADIUS = 14;
export const ANCHOR_SIDES = ['top', 'right', 'bottom', 'left'];
/** @type {Record<string, string>} */
export const OPPOSITE_SIDE = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };
export const anchorSideThreshold = 100;

/**
 * @param {any} board
 * @param {any} measurement
 */
export function boardElementRect(board, measurement) {
  if (!board || !measurement || measurement.status !== 'resolved' || !measurement.rect || !measurement.viewport) return null;
  const { rect, viewport } = measurement;
  if (!(viewport.w > 0 && viewport.h > 0 && rect.w > 0 && rect.h > 0)) return null;
  const cw = Math.max(1, board.w), ch = Math.max(1, board.h);
  const left = clampValue((rect.x / viewport.w) * cw, 0, board.w);
  const top = clampValue((rect.y / viewport.h) * ch, 0, board.h);
  const right = clampValue(((rect.x + rect.w) / viewport.w) * cw, 0, board.w);
  const bottom = clampValue(((rect.y + rect.h) / viewport.h) * ch, 0, board.h);
  if (right - left <= 0.5 || bottom - top <= 0.5) return null;
  return {
    left: roundCoord(left),
    top: roundCoord(top),
    right: roundCoord(right),
    bottom: roundCoord(bottom),
    w: roundCoord(right - left),
    h: roundCoord(bottom - top),
  };
}

/**
 * @param {{ left: number, right: number, top: number, bottom: number }} rect
 * @param {string} side
 */
export function elementSideMidpoint(rect, side) {
  const cx = (rect.left + rect.right) / 2, cy = (rect.top + rect.bottom) / 2;
  if (side === 'top') return point(cx, rect.top);
  if (side === 'right') return point(rect.right, cy);
  if (side === 'bottom') return point(cx, rect.bottom);
  return point(rect.left, cy);
}

/**
 * 构造源画板内从页面元素外缘中点到画板出口边缘的正交大圆角引线。
 * 全程横平竖直、不穿过元素本体、垂直于元素边出发并垂直于画板出口边穿出。
 * @param {{ elemRect: any, side: string, portY?: number | null, portX?: number | null, exitSide?: string | null, board: any, back?: boolean }} params
 */
export function buildAnchorLead({ elemRect, side, portY, portX, exitSide, board, back }) {
  const resolvedExit = exitSide ?? (back ? 'left' : 'right');
  const exitDir = sideNormals[resolvedExit] ?? sideNormals.right;
  const start = elementSideMidpoint(elemRect, side);
  const cx = (elemRect.left + elemRect.right) / 2;
  const cy = (elemRect.top + elemRect.bottom) / 2;

  const topClear = elemRect.top >= 10
    ? Math.max(2, elemRect.top - clampValue(elemRect.h * 0.35 + 8, 10, 20))
    : Math.max(0, elemRect.top - 4);
  const botClear = board.h - elemRect.bottom >= 10
    ? Math.min(board.h - 2, elemRect.bottom + clampValue(elemRect.h * 0.35 + 8, 10, 20))
    : Math.min(board.h, elemRect.bottom + 4);
  const leftClear = elemRect.left >= 10
    ? Math.max(2, elemRect.left - clampValue(elemRect.w * 0.25 + 8, 10, 20))
    : Math.max(0, elemRect.left - 4);
  const rightClear = board.w - elemRect.right >= 10
    ? Math.min(board.w - 2, elemRect.right + clampValue(elemRect.w * 0.25 + 8, 10, 20))
    : Math.min(board.w, elemRect.right + 4);

  let port;
  let pts;
  if (resolvedExit === 'right' || resolvedExit === 'left') {
    const isLeft = resolvedExit === 'left';
    const edgeX = isLeft ? 0 : board.w;
    const defaultY = side === 'top' ? topClear : side === 'bottom' ? botClear : cy;
    port = point(edgeX, clampValue(portY ?? defaultY, 0, board.h));
    const exitSpace = isLeft ? elemRect.left : board.w - elemRect.right;
    const cornerX = isLeft
      ? Math.max(2, elemRect.left - clampValue(exitSpace * 0.45, 6, 24))
      : Math.min(board.w - 2, elemRect.right + clampValue(exitSpace * 0.45, 6, 24));

    if (side === resolvedExit) {
      if (Math.abs(port.y - start.y) < 1) {
        pts = [start, port];
      } else {
        const midX = isLeft
          ? clampValue((start.x + port.x) / 2, port.x + 4, start.x - 4)
          : clampValue((start.x + port.x) / 2, start.x + 4, port.x - 4);
        pts = [start, point(midX, start.y), point(midX, port.y), port];
      }
    } else if (side === 'top' || side === 'bottom') {
      const clear = side === 'top' ? port.y <= elemRect.top - 0.5 : port.y >= elemRect.bottom + 0.5;
      if (clear) {
        pts = [start, point(start.x, port.y), port];
      } else {
        const laneY = side === 'top' ? topClear : botClear;
        pts = [start, point(start.x, laneY), point(cornerX, laneY), point(cornerX, port.y), port];
      }
    } else {
      const laneX = isLeft ? rightClear : leftClear;
      const canTop = elemRect.top >= 10;
      const canBot = board.h - elemRect.bottom >= 10;
      const useTop = canTop && (!canBot || Math.abs(topClear - port.y) <= Math.abs(botClear - port.y));
      const laneY = useTop ? topClear : botClear;
      const clearAfter = useTop ? port.y <= elemRect.top - 0.5 : port.y >= elemRect.bottom + 0.5;
      pts = clearAfter
        ? [start, point(laneX, start.y), point(laneX, port.y), port]
        : [start, point(laneX, start.y), point(laneX, laneY), point(cornerX, laneY), point(cornerX, port.y), port];
    }
  } else {
    const isTop = resolvedExit === 'top';
    const edgeY = isTop ? 0 : board.h;
    const defaultX = side === 'left' ? leftClear : side === 'right' ? rightClear : cx;
    port = point(clampValue(portX ?? defaultX, 0, board.w), edgeY);
    const exitSpace = isTop ? elemRect.top : board.h - elemRect.bottom;
    const cornerY = isTop
      ? Math.max(2, elemRect.top - clampValue(exitSpace * 0.45, 6, 24))
      : Math.min(board.h - 2, elemRect.bottom + clampValue(exitSpace * 0.45, 6, 24));

    if (side === resolvedExit) {
      if (Math.abs(port.x - start.x) < 1) {
        pts = [start, port];
      } else {
        const midY = isTop
          ? clampValue((start.y + port.y) / 2, port.y + 4, start.y - 4)
          : clampValue((start.y + port.y) / 2, start.y + 4, port.y - 4);
        pts = [start, point(start.x, midY), point(port.x, midY), port];
      }
    } else if (side === 'left' || side === 'right') {
      const clear = side === 'left' ? port.x <= elemRect.left - 0.5 : port.x >= elemRect.right + 0.5;
      if (clear) {
        pts = [start, point(port.x, start.y), port];
      } else {
        const laneX = side === 'left' ? leftClear : rightClear;
        pts = [start, point(laneX, start.y), point(laneX, cornerY), point(port.x, cornerY), port];
      }
    } else {
      const laneY = isTop ? botClear : topClear;
      const canLeft = elemRect.left >= 10;
      const canRight = board.w - elemRect.right >= 10;
      const useLeft = canLeft && (!canRight || Math.abs(leftClear - port.x) <= Math.abs(rightClear - port.x));
      const laneX = useLeft ? leftClear : rightClear;
      const clearAfter = useLeft ? port.x <= elemRect.left - 0.5 : port.x >= elemRect.right + 0.5;
      pts = clearAfter
        ? [start, point(start.x, laneY), point(port.x, laneY), port]
        : [start, point(start.x, laneY), point(laneX, laneY), point(laneX, cornerY), point(port.x, cornerY), port];
    }
  }

  const clamped = pts.map((/** @type {any} */ p) => point(roundCoord(clampValue(p.x, 0, board.w)), roundCoord(clampValue(p.y, 0, board.h))));
  const geom = buildRoundedOrthogonal(clamped, LEAD_CORNER_RADIUS, { fallbackDirection: exitDir });
  return {
    side,
    exitSide: resolvedExit,
    start: geom.start,
    end: geom.end,
    polyline: geom.polyline,
    primitives: geom.primitives,
    corners: geom.corners,
    path: geom.path,
    length: geom.length,
    direction: exitDir,
  };
}

/**
 * @param {{ elemRect: any, board: any, target: any, preferredSide?: string, back?: boolean, exitSide?: string, outerTurnDir?: string | null, threshold?: number }} params
 */
export function chooseAnchorSide({ elemRect, board, target, preferredSide, back, exitSide, outerTurnDir = null, threshold = anchorSideThreshold }) {
  const resolvedExit = exitSide ?? (back ? 'left' : 'right');
  const ex = board.x + (elemRect.left + elemRect.right) / 2;
  const ey = board.y + (elemRect.top + elemRect.bottom) / 2;
  const tx = target.x + target.w / 2, ty = target.y + target.h / 2;
  const dx = tx - ex, dy = ty - ey;
  const towardSide = (resolvedExit === 'top' || resolvedExit === 'bottom')
    ? resolvedExit
    : (Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : (dy >= 0 ? 'bottom' : 'top'));

  const candidates = ANCHOR_SIDES.map((/** @type {any} */ side) => ({
    side,
    lead: buildAnchorLead({ elemRect, side, board, back, exitSide: resolvedExit }),
  }));

  // 严格按「转弯最少优先」排序：转弯数 -> 与出口侧一致 -> 朝向目标 -> 引线长度
  const sorted = [...candidates].sort((/** @type {any} */ a, /** @type {any} */ b) => {
    const bendDiff = a.lead.corners.length - b.lead.corners.length;
    if (bendDiff !== 0) return bendDiff;
    const aExit = a.side === resolvedExit ? 0 : 1;
    const bExit = b.side === resolvedExit ? 0 : 1;
    if (aExit !== bExit) return aExit - bExit;
    const aToward = a.side === towardSide ? 0 : 1;
    const bToward = b.side === towardSide ? 0 : 1;
    if (aToward !== bToward) return aToward - bToward;
    return a.lead.length - b.lead.length;
  });

  const best = sorted[0];
  let chosen = best;
  if (preferredSide && ANCHOR_SIDES.includes(preferredSide)) {
    const pref = candidates.find((/** @type {any} */ item) => item.side === preferredSide);
    if (pref) {
      const extraBends = pref.lead.corners.length - best.lead.corners.length;
      const opposesOuterTurn = outerTurnDir != null && preferredSide === OPPOSITE_SIDE[outerTurnDir];
      // 仅当显式 preferredSide 不会比最优侧多出 >= 2 个折返弯、不与出口侧 180° 反向且不与板外首拐 180° 反向时才尊重
      if (extraBends < 2 && preferredSide !== OPPOSITE_SIDE[resolvedExit] && !opposesOuterTurn) {
        chosen = pref;
      }
    }
  }
  void threshold;
  return { side: chosen.side, lead: chosen.lead, towardSide, candidates };
}

const PORT_SPACING = 24;
const MIN_PORT_SPACING = 16;

/**
 * @param {any} board
 * @param {boolean} verticalEdge
 */
export function edgeSafeSpan(board, verticalEdge) {
  const pad = verticalEdge ? Math.min(20, board.h * 0.1) : Math.min(24, board.w * 0.12);
  return {
    minPos: (verticalEdge ? board.y : board.x) + pad,
    maxPos: (verticalEdge ? board.y + board.h : board.x + board.w) - pad,
  };
}

/**
 * @param {any} resolvedAnchors
 * @param {string} id
 */
export function lookupAnchorFrom(resolvedAnchors, id) {
  if (!resolvedAnchors) return undefined;
  return resolvedAnchors instanceof Map ? resolvedAnchors.get(id) : resolvedAnchors[id];
}

/**
 * @param {any[]} edges
 */
export function buildPairDirections(edges) {
  /** @type {Map<string, Set<string>>} */
  const pairDirections = new Map();
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    if (edge.from === edge.to) continue;
    const key = edge.from < edge.to ? `${edge.from}|${edge.to}` : `${edge.to}|${edge.from}`;
    let set = pairDirections.get(key);
    if (!set) {
      set = new Set();
      pairDirections.set(key, set);
    }
    set.add(`${edge.from}->${edge.to}`);
  }
  return pairDirections;
}

/**
 * @param {any[]} entries
 * @param {number} minPos
 * @param {number} maxPos
 * @param {number} [spacing]
 */
function spreadPortsAlongSpan(entries, minPos, maxPos, spacing = PORT_SPACING) {
  if (entries.length <= 1) return;
  const span = Math.max(0, maxPos - minPos);
  const gap = Math.min(spacing, Math.max(MIN_PORT_SPACING, span / Math.max(1, entries.length)));
  entries.sort((/** @type {any} */ a, /** @type {any} */ b) => (a.desired - b.desired) || (a.sortKey - b.sortKey) || a.id.localeCompare(b.id));

  let conflict = false;
  for (let i = 1; i < entries.length; i++) {
    if (entries[i].desired - entries[i - 1].desired < gap - 0.5) {
      conflict = true;
      break;
    }
  }
  if (!conflict) {
    for (const entry of entries) entry.assigned = clampValue(entry.desired, minPos, maxPos);
    return;
  }

  const pinnedEntries = entries.filter((/** @type {any} */ e) => e.pinned);
  if (pinnedEntries.length > 0 && pinnedEntries.length < entries.length) {
    const pinnedCoords = pinnedEntries.map((/** @type {any} */ e) => clampValue(e.desired, minPos, maxPos));
    const pinnedWellSpaced = pinnedCoords.every((/** @type {any} */ c, /** @type {any} */ i) => i === 0 || c - pinnedCoords[i - 1] >= gap - 0.5);
    if (pinnedWellSpaced) {
      const taken = [...pinnedCoords];
      for (const entry of entries) {
        if (entry.pinned) {
          entry.assigned = roundCoord(clampValue(entry.desired, minPos, maxPos));
          continue;
        }
        const base = clampValue(entry.desired, minPos, maxPos);
        const preferDown = entry.sortKey >= entry.desired;
        let chosen = null;
        const dirs = preferDown ? [1, -1] : [-1, 1];
        for (const dir of dirs) {
          for (let step = 0; step <= taken.length + 1; step++) {
            const cand = roundCoord(base + dir * step * gap);
            if (cand < minPos || cand > maxPos) break;
            if (taken.every((/** @type {any} */ t) => Math.abs(cand - t) >= gap - 0.5)) {
              chosen = cand;
              break;
            }
          }
          if (chosen !== null) break;
        }
        entry.assigned = chosen ?? roundCoord(base);
        taken.push(entry.assigned);
      }
      return;
    }
  }

  const mean = entries.reduce((/** @type {any} */ sum, /** @type {any} */ item) => sum + item.desired, 0) / entries.length;
  const totalSpan = gap * (entries.length - 1);
  const start = clampValue(mean - totalSpan / 2, minPos, Math.max(minPos, maxPos - totalSpan));
  for (let i = 0; i < entries.length; i++) {
    entries[i].assigned = roundCoord(clampValue(start + i * gap, minPos, maxPos));
  }
}

/** @param {any[]} bucket */
export function finalizeBucket(bucket) {
  const { board, verticalEdge } = bucket[0];
  const { minPos, maxPos } = edgeSafeSpan(board, verticalEdge);
  if (bucket.length === 1) {
    const only = bucket[0];
    const pt = only.isSource ? only.item.start : only.item.end;
    only.assigned = verticalEdge ? pt.y : pt.x;
  } else {
    spreadPortsAlongSpan(bucket, minPos, maxPos, PORT_SPACING);
  }
  for (let i = 0; i < bucket.length; i++) {
    const entry = bucket[i];
    const pt = entry.isSource ? entry.item.start : entry.item.end;
    if (entry.verticalEdge) pt.y = entry.assigned;
    else pt.x = entry.assigned;
  }
}

/**
 * @param {Map<string, any[]>} sideBuckets
 * @param {(key: string) => number} [getOtherBucketSize]
 */
export function markPinnedBucketEntries(sideBuckets, getOtherBucketSize = (key) => sideBuckets.get(key)?.length ?? 0) {
  for (const bucket of sideBuckets.values()) {
    for (const entry of bucket) {
      const { item, isSource, verticalEdge } = entry;
      if (!item.alignedParallel || item.corridor || item.source.id === item.target.id) continue;
      const otherKey = isSource ? `${item.target.id}:${item.targetSide}` : `${item.source.id}:${item.sourceSide}`;
      const axisAligned = verticalEdge
        ? Math.abs(item.start.y - item.end.y) < 1
        : Math.abs(item.start.x - item.end.x) < 1;
      if (axisAligned && getOtherBucketSize(otherKey) === 1) entry.pinned = true;
    }
  }
}

/**
 * @param {any[]} endpoints
 * @param {(item: any) => void} rebuildAnchorLead
 */
export function spreadSideBuckets(endpoints, rebuildAnchorLead) {
  /** @type {Map<string, any[]>} */
  const sideBuckets = new Map();
  /** @param {any} board @param {string} side @param {any} item @param {boolean} isSource */
  const pushPort = (board, side, item, isSource) => {
    const key = `${board.id}:${side}`;
    let list = sideBuckets.get(key);
    if (!list) {
      list = [];
      sideBuckets.set(key, list);
    }
    const verticalEdge = side === 'left' || side === 'right';
    const pt = isSource ? item.start : item.end;
    const otherPt = isSource ? item.end : item.start;
    const raw = verticalEdge ? pt.y : pt.x;
    const hasCustomAnchor = (isSource || item.alignedParallel) && (Boolean(item.elemRect) || Boolean(item.edge.anchor?.point));
    list.push({
      id: `${item.edge.id ?? item.index}:${isSource ? 's' : 't'}`,
      item,
      isSource,
      verticalEdge,
      board,
      desired: hasCustomAnchor ? raw : raw + item.biBias,
      sortKey: verticalEdge ? otherPt.y : otherPt.x,
      assigned: raw,
    });
  };
  for (let i = 0; i < endpoints.length; i++) {
    const item = endpoints[i];
    pushPort(item.source, item.sourceSide, item, true);
    pushPort(item.target, item.targetSide, item, false);
  }
  markPinnedBucketEntries(sideBuckets);
  for (const bucket of sideBuckets.values()) finalizeBucket(bucket);
  for (let i = 0; i < endpoints.length; i++) rebuildAnchorLead(endpoints[i]);
}
