// @ts-check
import {
  createSpatialGridIndex,
  queryAabb,
  querySegmentCorridor,
} from '@miyoo/schema/layout';
import { clampValue, offset, point, roundCoord, sideNormals, simplifyOrthogonal } from './edge-geometry.mjs';

export const DEFAULT_CLEARANCE = 10;
export const TITLE_BAND = 44;
export const CORRIDOR_MARGIN = 34;
export const TOP_CORRIDOR_MARGIN = 52;
export const LANE_SPACING = 22;
export const TURN_PENALTY = 64;

export function boardBounds(/** @type {any} */ { x, y, w, h }, margin = 0, /** @type {any} */ heading = TITLE_BAND) {
  return {
    left: x - margin,
    right: x + w + margin,
    top: y - heading - margin,
    bottom: y + h + margin,
  };
}

export function segmentHitsBox(/** @type {any} */ a, /** @type {any} */ b, /** @type {any} */ box) {
  let enter = 0;
  let exit = 1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.abs(dx) < 1e-6) {
    if (a.x <= box.left || a.x >= box.right) return false;
  } else {
    const first = (box.left - a.x) / dx;
    const last = (box.right - a.x) / dx;
    enter = Math.max(enter, Math.min(first, last));
    exit = Math.min(exit, Math.max(first, last));
  }
  if (Math.abs(dy) < 1e-6) {
    if (a.y <= box.top || a.y >= box.bottom) return false;
  } else {
    const first = (box.top - a.y) / dy;
    const last = (box.bottom - a.y) / dy;
    enter = Math.max(enter, Math.min(first, last));
    exit = Math.min(exit, Math.max(first, last));
  }
  return enter < exit - 1e-6;
}

export function segmentHitsBoxes(/** @type {any} */ a, /** @type {any} */ b, /** @type {any} */ boxes) {
  for (let i = 0; i < boxes.length; i++) {
    if (segmentHitsBox(a, b, boxes[i])) return true;
  }
  return false;
}

export function boardBoundsOf(/** @type {any} */ board, margin = 0, /** @type {any} */ heading = TITLE_BAND) {
  return {
    minX: board.x - margin,
    minY: board.y - heading - margin,
    maxX: board.x + board.w + margin,
    maxY: board.y + board.h + margin,
  };
}

export function createBoardSpatialIndex(/** @type {any} */ boards, /** @type {any} */ { heading = TITLE_BAND, cellSize = 512 } = {}) {
  return createSpatialGridIndex(boards, {
    cellSize,
    getBounds: (/** @type {any} */ board) => boardBoundsOf(board, 0, heading),
  });
}

export function segmentHitsSpatialIndex(/** @type {any} */ index, /** @type {any} */ a, /** @type {any} */ b, /** @type {any} */ margin = DEFAULT_CLEARANCE, /** @type {any} */ excludeIds = null) {
  const hits = querySegmentCorridor(index, a, b, {
    padding: margin,
    strict: true,
    excludeIds,
  });
  return hits.length > 0;
}

export function firstSegmentHitInSpatialIndex(/** @type {any} */ index, /** @type {any} */ a, /** @type {any} */ b, /** @type {any} */ margin = DEFAULT_CLEARANCE, /** @type {any} */ excludeIds = null) {
  const hits = querySegmentCorridor(index, a, b, {
    padding: margin,
    strict: true,
    excludeIds,
  });
  return hits.length > 0 ? hits[0] : null;
}

export function polylineHitsSpatialIndex(/** @type {any} */ index, /** @type {any} */ pts, /** @type {any} */ margin = DEFAULT_CLEARANCE, /** @type {any} */ {
  excludeIds = null,
  skipFirstId = null,
  skipLastId = null,
} = {}) {
  const lastSeg = pts.length - 2;
  for (let i = 0; i < pts.length - 1; i++) {
    let segExclude = excludeIds;
    if (i === 0 && skipFirstId != null) {
      segExclude = new Set(segExclude ? [...segExclude, skipFirstId] : [skipFirstId]);
    }
    if (i === lastSeg && skipLastId != null) {
      segExclude = new Set(segExclude ? [...segExclude, skipLastId] : [skipLastId]);
    }
    if (segmentHitsSpatialIndex(index, pts[i], pts[i + 1], margin, segExclude)) return true;
  }
  return false;
}

/**
 * 统一正交路径几何合法性校验：
 * 1. 首段沿 sourceSide 外法向正方向出板；
 * 2. 尾段沿 -targetSide 外法向正方向入板；
 * 3. 全折线零碰撞（仅首段豁免 sourceId、尾段豁免 targetId）。
 */
export function isValidOrthogonalRoute(/** @type {any} */ pts, /** @type {any} */ sourceSide, /** @type {any} */ targetSide, /** @type {any} */ index, /** @type {any} */ margin = DEFAULT_CLEARANCE, /** @type {any} */ sourceId = null, /** @type {any} */ targetId = null) {
  if (!pts || pts.length < 2) return false;
  const sNorm = sideNormals[sourceSide];
  const tNorm = sideNormals[targetSide];
  if (!sNorm || !tNorm) return false;
  const dx0 = pts[1].x - pts[0].x;
  const dy0 = pts[1].y - pts[0].y;
  if (dx0 * sNorm.x + dy0 * sNorm.y <= 0) return false;
  const last = pts.length - 1;
  const dxL = pts[last].x - pts[last - 1].x;
  const dyL = pts[last].y - pts[last - 1].y;
  if (dxL * (-tNorm.x) + dyL * (-tNorm.y) <= 0) return false;
  return !polylineHitsSpatialIndex(index, pts, margin, { skipFirstId: sourceId, skipLastId: targetId });
}

/**
 * 最小二叉堆（Binary Min-Heap）：按 `node.f` 排序，替代 O(N) 线性扫描。
 */
export class BinaryMinHeap {
  constructor() {
    /** @type {any[]} */
    this._items = [];
  }

  get length() {
    return this._items.length;
  }

  push(/** @type {any} */ item) {
    const items = this._items;
    items.push(item);
    let idx = items.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (items[parent].f <= items[idx].f) break;
      const tmp = items[parent];
      items[parent] = items[idx];
      items[idx] = tmp;
      idx = parent;
    }
  }

  pop() {
    const items = this._items;
    if (!items.length) return undefined;
    const top = items[0];
    const last = items.pop();
    if (items.length > 0) {
      items[0] = last;
      let idx = 0;
      const len = items.length;
      while (true) {
        const left = (idx << 1) + 1;
        const right = left + 1;
        let smallest = idx;
        if (left < len && items[left].f < items[smallest].f) smallest = left;
        if (right < len && items[right].f < items[smallest].f) smallest = right;
        if (smallest === idx) break;
        const tmp = items[idx];
        items[idx] = items[smallest];
        items[smallest] = tmp;
        idx = smallest;
      }
    }
    return top;
  }
}

function searchHananGrid(/** @type {any} */ start, /** @type {any} */ end, /** @type {any} */ exit, /** @type {any} */ entry, /** @type {any} */ sourceDir, /** @type {any} */ targetDir, /** @type {any} */ localBoxes, /** @type {any} */ localIndex, /** @type {any} */ margin) {
  const gridOffset = margin > 0 ? 1 : 0;
  const xsSet = new Set([roundCoord(exit.x), roundCoord(entry.x), roundCoord((exit.x + entry.x) / 2)]);
  const ysSet = new Set([roundCoord(exit.y), roundCoord(entry.y), roundCoord((exit.y + entry.y) / 2)]);
  for (let i = 0; i < localBoxes.length; i++) {
    const box = localBoxes[i];
    xsSet.add(roundCoord(box.left - gridOffset));
    xsSet.add(roundCoord(box.right + gridOffset));
    ysSet.add(roundCoord(box.top - gridOffset));
    ysSet.add(roundCoord(box.bottom + gridOffset));
  }
  const xs = [...xsSet].sort((/** @type {any} */ a, /** @type {any} */ b) => a - b);
  const ys = [...ysSet].sort((/** @type {any} */ a, /** @type {any} */ b) => a - b);
  const yLen = ys.length;
  const rxStart = roundCoord(exit.x);
  const ryStart = roundCoord(exit.y);
  const rxEnd = roundCoord(entry.x);
  const ryEnd = roundCoord(entry.y);
  const ixStart = xs.indexOf(rxStart);
  const iyStart = ys.indexOf(ryStart);
  const ixEnd = xs.indexOf(rxEnd);
  const iyEnd = ys.indexOf(ryEnd);
  if (ixStart < 0 || iyStart < 0 || ixEnd < 0 || iyEnd < 0) return null;

  const startAxis = Math.abs(sourceDir.x) > 0.5 ? 0 : 1;
  const endAxis = Math.abs(targetDir.x) > 0.5 ? 0 : 1;
  const encode = (/** @type {any} */ ix, /** @type {any} */ iy, /** @type {any} */ axis) => (ix * yLen + iy) * 2 + axis;

  const distArr = new Float64Array(xs.length * yLen * 2);
  distArr.fill(Infinity);
  const prevArr = new Int32Array(xs.length * yLen * 2);
  prevArr.fill(-1);
  const visited = new Uint8Array(xs.length * yLen * 2);
  const open = new BinaryMinHeap();
  const hCount = xs.length * yLen;
  const hOk = new Uint8Array(hCount); // 0=unknown, 1=ok, 2=blocked
  const vOk = new Uint8Array(hCount);

  const canStepH = (/** @type {any} */ ixLeft, /** @type {any} */ iy) => {
    const idx = ixLeft * yLen + iy;
    const state = hOk[idx];
    if (state !== 0) return state === 1;
    const ax = xs[ixLeft];
    const bx = xs[ixLeft + 1];
    const ay = ys[iy];
    const blocked = localIndex
      ? querySegmentCorridor(localIndex, { x: ax, y: ay }, { x: bx, y: ay }, { padding: margin, strict: true }).length > 0
      : segmentHitsBoxes({ x: ax, y: ay }, { x: bx, y: ay }, localBoxes);
    hOk[idx] = blocked ? 2 : 1;
    return !blocked;
  };

  const canStepV = (/** @type {any} */ ix, /** @type {any} */ iyTop) => {
    const idx = ix * yLen + iyTop;
    const state = vOk[idx];
    if (state !== 0) return state === 1;
    const ax = xs[ix];
    const ay = ys[iyTop];
    const by = ys[iyTop + 1];
    const blocked = localIndex
      ? querySegmentCorridor(localIndex, { x: ax, y: ay }, { x: ax, y: by }, { padding: margin, strict: true }).length > 0
      : segmentHitsBoxes({ x: ax, y: ay }, { x: ax, y: by }, localBoxes);
    vOk[idx] = blocked ? 2 : 1;
    return !blocked;
  };

  const pushState = (/** @type {any} */ ix, /** @type {any} */ iy, /** @type {any} */ axis, /** @type {any} */ g) => {
    const key = encode(ix, iy, axis);
    if (g >= distArr[key]) return;
    distArr[key] = g;
    const h = Math.abs(xs[ix] - entry.x) + Math.abs(ys[iy] - entry.y) + (axis === endAxis ? 0 : TURN_PENALTY * 0.5);
    open.push({ ix, iy, axis, g, f: g + h, key });
  };
  pushState(ixStart, iyStart, startAxis, 0);

  const maxExpansions = 4000;
  let expansions = 0;

  while (open.length && expansions++ < maxExpansions) {
    const curr = open.pop();
    if (visited[curr.key]) continue;
    visited[curr.key] = 1;

    if (curr.ix === ixEnd && curr.iy === iyEnd) {
      const mid = [];
      let trace = curr.key;
      while (trace !== -1) {
        const cell = trace >> 1;
        const iy = cell % yLen;
        const ix = (cell / yLen) | 0;
        mid.push(point(xs[ix], ys[iy]));
        trace = prevArr[trace];
      }
      mid.reverse();
      return simplifyOrthogonal([start, ...mid, end]);
    }

    const { ix, iy, axis, g, key } = curr;
    const fromX = xs[ix];
    const fromY = ys[iy];
    const atStart = ix === ixStart && iy === iyStart;
    const tryStep = (/** @type {number} */ nIx, /** @type {number} */ nIy, /** @type {number} */ stepAxis, /** @type {number} */ cost, /** @type {number} */ stepDx, /** @type {number} */ stepDy) => {
      if (atStart && stepDx * sourceDir.x + stepDy * sourceDir.y < -0.5) return;
      if (nIx === ixEnd && nIy === iyEnd && stepDx * targetDir.x + stepDy * targetDir.y < -0.5) return;
      const nextG = g + cost + (axis === stepAxis ? 0 : TURN_PENALTY);
      const nextKey = encode(nIx, nIy, stepAxis);
      if (nextG < distArr[nextKey]) { prevArr[nextKey] = key; pushState(nIx, nIy, stepAxis, nextG); }
    };
    if (ix > 0 && canStepH(ix - 1, iy)) tryStep(ix - 1, iy, 0, fromX - xs[ix - 1], -1, 0);
    if (ix + 1 < xs.length && canStepH(ix, iy)) tryStep(ix + 1, iy, 0, xs[ix + 1] - fromX, 1, 0);
    if (iy > 0 && canStepV(ix, iy - 1)) tryStep(ix, iy - 1, 1, fromY - ys[iy - 1], 0, -1);
    if (iy + 1 < yLen && canStepV(ix, iy)) tryStep(ix, iy + 1, 1, ys[iy + 1] - fromY, 0, 1);
  }
  return null;
}

/**
 * 正交 Hanan 网格 A* 寻路（最小二叉堆 + 空间网格窗口裁剪）。
 * 先在起终点局部走廊窗口内搜索；若受阻则扩窗重试，避免百板/千板场景构造全图网格。
 */
export function orthogonalAStar(/** @type {any} */ start, /** @type {any} */ end, /** @type {any} */ sourceDir, /** @type {any} */ targetDir, /** @type {any} */ boxesOrIndex, /** @type {any} */ sourceIdOrIdx, /** @type {any} */ targetIdOrIdx, /** @type {any} */ margin, /** @type {any} */ { leadOut = 20 } = {}) {
  const exit = offset(start, sourceDir, leadOut);
  const entry = offset(end, targetDir, -leadOut);
  const isSpatial = Boolean(boxesOrIndex && boxesOrIndex.cells && boxesOrIndex.entries);

  if (isSpatial) {
    const excludeSrc = sourceIdOrIdx != null ? new Set([sourceIdOrIdx]) : null;
    const excludeTgt = targetIdOrIdx != null ? new Set([targetIdOrIdx]) : null;
    if (segmentHitsSpatialIndex(boxesOrIndex, start, exit, margin, excludeSrc)) return null;
    if (segmentHitsSpatialIndex(boxesOrIndex, entry, end, margin, excludeTgt)) return null;

    const minX = Math.min(exit.x, entry.x);
    const maxX = Math.max(exit.x, entry.x);
    const minY = Math.min(exit.y, entry.y);
    const maxY = Math.max(exit.y, entry.y);

    for (const pad of [480, 1400]) {
      const localBoards = queryAabb(boxesOrIndex, {
        minX: minX - pad,
        minY: minY - pad,
        maxX: maxX + pad,
        maxY: maxY + pad,
      });
      const localBoxes = localBoards.map((/** @type {any} */ b) => boardBounds(b, margin));
      const localIndex = localBoards.length > 16 ? createBoardSpatialIndex(localBoards) : null;
      const found = searchHananGrid(start, end, exit, entry, sourceDir, targetDir, localBoxes, localIndex, margin);
      if (found) return found;
    }
    return null;
  }

  const boxes = boxesOrIndex;
  for (let i = 0; i < boxes.length; i++) {
    if (i !== sourceIdOrIdx && segmentHitsBox(start, exit, boxes[i])) return null;
    if (i !== targetIdOrIdx && segmentHitsBox(entry, end, boxes[i])) return null;
  }
  const localIndex = boxes.length > 16
    ? createSpatialGridIndex(
        boxes.map((/** @type {any} */ box, /** @type {any} */ idx) => ({ id: idx, left: box.left, top: box.top, right: box.right, bottom: box.bottom })),
        { cellSize: 512, getBounds: (/** @type {any} */ b) => ({ minX: b.left, minY: b.top, maxX: b.right, maxY: b.bottom }) },
      )
    : null;
  return searchHananGrid(start, end, exit, entry, sourceDir, targetDir, boxes, localIndex, 0);
}

/**
 * 在画板左/右侧外找一条垂直爬升/下探间隙 X，保证垂直段严格落在画板及相邻障碍之外。
 */
export function findSideGapX(/** @type {any} */ board, /** @type {any} */ side, /** @type {any} */ yA, /** @type {any} */ yB, /** @type {any} */ ctx, /** @type {any} */ margin = DEFAULT_CLEARANCE) {
  if (side !== 'left' && side !== 'right') return null;
  const minY = Math.min(yA, yB) - margin;
  const maxY = Math.max(yA, yB) + margin;
  const isRight = side === 'right';
  const edgeX = isRight ? board.x + board.w : board.x;
  const searchSpan = 96;
  const nearby = queryAabb(ctx.index, {
    minX: isRight ? edgeX : edgeX - searchSpan,
    minY,
    maxX: isRight ? edgeX + searchSpan : edgeX,
    maxY,
  }, { strict: true, excludeIds: new Set([board.id]) });

  let nearestEdge = null;
  for (let i = 0; i < nearby.length; i++) {
    const b = nearby[i];
    if (isRight) {
      if (b.x + b.w <= edgeX) continue;
      if (b.x < edgeX) return null;
      if (nearestEdge === null || b.x < nearestEdge) nearestEdge = b.x;
    } else {
      const right = b.x + b.w;
      if (b.x >= edgeX) continue;
      if (right > edgeX) return null;
      if (nearestEdge === null || right > nearestEdge) nearestEdge = right;
    }
  }

  if (nearestEdge === null) {
    return roundCoord(isRight ? edgeX + 40 : edgeX - 40);
  }
  const gapWidth = isRight ? nearestEdge - edgeX : edgeX - nearestEdge;
  if (gapWidth < margin * 2 + 2) return null;
  const step = clampValue(gapWidth / 2, margin + 1, 48);
  return roundCoord(isRight ? edgeX + step : edgeX - step);
}

/**
 * 评估跨画板上方与下方空旷走廊的基准 Y 及无碰撞状态（基于空间网格局部查询）。
 * 顶部走廊 Y 严格高于所有跨越画板的 `board.y - TITLE_BAND - TOP_CORRIDOR_MARGIN`。
 */
export function evaluateHorizontalCorridors(/** @type {any} */ source, /** @type {any} */ target, /** @type {any} */ ctx, /** @type {any} */ { x1 = null, x2 = null, elemRect = null } = {}) {
  const sx = x1 ?? (elemRect ? source.x + (elemRect.left + elemRect.right) / 2 : source.x + source.w / 2);
  const tx = x2 ?? (target.x + target.w / 2);
  const minX = Math.min(source.x, target.x, sx, tx);
  const maxX = Math.max(source.x + source.w, target.x + target.w, sx, tx);
  const minSpanY = Math.min(source.y - TITLE_BAND, target.y - TITLE_BAND) - 200;
  const maxSpanY = Math.max(source.y + source.h, target.y + target.h) + 200;
  const spanBoards = queryAabb(ctx.index, {
    minX: minX - DEFAULT_CLEARANCE,
    minY: minSpanY,
    maxX: maxX + DEFAULT_CLEARANCE,
    maxY: maxSpanY,
  }, { strict: true });

  let minTop = Math.min(source.y - TITLE_BAND, target.y - TITLE_BAND);
  let maxBot = Math.max(source.y + source.h, target.y + target.h);
  for (let i = 0; i < spanBoards.length; i++) {
    const b = spanBoards[i];
    if (b.y - TITLE_BAND < minTop) minTop = b.y - TITLE_BAND;
    if (b.y + b.h > maxBot) maxBot = b.y + b.h;
  }

  const excludeIds = source.id === target.id ? new Set([source.id]) : new Set([source.id, target.id]);
  const findClearY = (/** @type {any} */ dir) => {
    const margin = dir === 'top' ? TOP_CORRIDOR_MARGIN : CORRIDOR_MARGIN;
    let y = dir === 'top' ? minTop - margin : maxBot + margin;
    for (let guard = 0; guard < 12; guard++) {
      const hit = firstSegmentHitInSpatialIndex(ctx.index, point(sx, y), point(tx, y), DEFAULT_CLEARANCE, excludeIds);
      if (!hit) break;
      const box = boardBounds(hit, DEFAULT_CLEARANCE);
      y = dir === 'top' ? box.top - margin : box.bottom + margin;
    }
    const startPt = point(sx, dir === 'top' ? source.y : source.y + source.h);
    const endPt = point(tx, dir === 'top' ? target.y : target.y + target.h);
    const pts = [startPt, point(sx, y), point(tx, y), endPt];
    const clear = !polylineHitsSpatialIndex(ctx.index, pts, DEFAULT_CLEARANCE, { skipFirstId: source.id, skipLastId: target.id });
    return { dir, y: roundCoord(y), clear };
  };

  return { top: findClearY('top'), bottom: findClearY('bottom') };
}

/**
 * 评估纵向跨画板左侧与右侧外垂直走廊的基准 X 及无碰撞状态（基于空间网格局部查询）。
 */
export function evaluateVerticalCorridors(/** @type {any} */ source, /** @type {any} */ target, /** @type {any} */ ctx, /** @type {any} */ { y1 = null, y2 = null, elemRect = null } = {}) {
  const sy = y1 ?? (elemRect ? source.y + (elemRect.top + elemRect.bottom) / 2 : source.y + source.h / 2);
  const ty = y2 ?? (target.y + target.h / 2);
  const minY = Math.min(source.y - TITLE_BAND, target.y - TITLE_BAND, sy, ty);
  const maxY = Math.max(source.y + source.h, target.y + target.h, sy, ty);
  const spanBoards = queryAabb(ctx.index, {
    minX: Math.min(source.x, target.x) - DEFAULT_CLEARANCE,
    minY: minY - DEFAULT_CLEARANCE,
    maxX: Math.max(source.x + source.w, target.x + target.w) + DEFAULT_CLEARANCE,
    maxY: maxY + DEFAULT_CLEARANCE,
  }, { strict: true });

  let colLeft = Math.min(source.x, target.x);
  let colRight = Math.max(source.x + source.w, target.x + target.w);
  for (let i = 0; i < spanBoards.length; i++) {
    const b = spanBoards[i];
    if (b.x < colLeft) colLeft = b.x;
    if (b.x + b.w > colRight) colRight = b.x + b.w;
  }

  const excludeIds = source.id === target.id ? new Set([source.id]) : new Set([source.id, target.id]);
  const searchSpan = 160;
  const findClearX = (/** @type {any} */ dir) => {
    const isRight = dir === 'right';
    const edgeX = isRight ? colRight : colLeft;
    const nearby = queryAabb(ctx.index, {
      minX: isRight ? edgeX : edgeX - searchSpan,
      minY: minY - DEFAULT_CLEARANCE,
      maxX: isRight ? edgeX + searchSpan : edgeX,
      maxY: maxY + DEFAULT_CLEARANCE,
    }, { strict: true, excludeIds });

    let nearestEdge = null;
    for (let i = 0; i < nearby.length; i++) {
      const b = nearby[i];
      if (isRight) {
        if (b.x + b.w <= edgeX || b.x < edgeX) continue;
        if (nearestEdge === null || b.x < nearestEdge) nearestEdge = b.x;
      } else {
        const right = b.x + b.w;
        if (b.x >= edgeX || right > edgeX) continue;
        if (nearestEdge === null || right > nearestEdge) nearestEdge = right;
      }
    }

    let x;
    if (nearestEdge === null) {
      x = isRight ? edgeX + CORRIDOR_MARGIN : edgeX - CORRIDOR_MARGIN;
    } else {
      const gapWidth = isRight ? nearestEdge - edgeX : edgeX - nearestEdge;
      if (gapWidth >= DEFAULT_CLEARANCE * 2 + 2) {
        const step = clampValue(gapWidth / 2, DEFAULT_CLEARANCE + 1, 48);
        x = isRight ? edgeX + step : edgeX - step;
      } else {
        x = isRight ? edgeX + CORRIDOR_MARGIN : edgeX - CORRIDOR_MARGIN;
      }
    }

    for (let guard = 0; guard < 12; guard++) {
      const hit = firstSegmentHitInSpatialIndex(ctx.index, point(x, sy), point(x, ty), DEFAULT_CLEARANCE, excludeIds);
      if (!hit) break;
      const box = boardBounds(hit, DEFAULT_CLEARANCE);
      x = isRight ? box.right + CORRIDOR_MARGIN : box.left - CORRIDOR_MARGIN;
    }
    const startPt = point(isRight ? source.x + source.w : source.x, sy);
    const endPt = point(isRight ? target.x + target.w : target.x, ty);
    const pts = [startPt, point(x, sy), point(x, ty), endPt];
    const clear = !polylineHitsSpatialIndex(ctx.index, pts, DEFAULT_CLEARANCE, { skipFirstId: source.id, skipLastId: target.id });
    return { dir, x: roundCoord(x), clear };
  };

  return { left: findClearX('left'), right: findClearX('right') };
}

export function buildPatternPolyline(/** @type {any} */ plan, /** @type {any} */ start, /** @type {any} */ end, /** @type {any} */ source, /** @type {any} */ _target = undefined) {
  const pattern = plan.routePattern;
  if (pattern === 'self' && source) {
    const lead = 36;
    const topY = source.y - TITLE_BAND - TOP_CORRIDOR_MARGIN;
    const exit = point(start.x + lead, start.y);
    return [start, exit, point(exit.x, topY), point(end.x, topY), end];
  }
  if (pattern === 'straight-h' || pattern === 'z-h') {
    if (Math.abs(start.y - end.y) < 1) return [start, end];
    const x = Number.isFinite(plan.midX) ? plan.midX : (start.x + end.x) / 2;
    return [start, point(x, start.y), point(x, end.y), end];
  }
  if (pattern === 'straight-v' || pattern === 'z-v') {
    if (Math.abs(start.x - end.x) < 1) return [start, end];
    const y = Number.isFinite(plan.midY) ? plan.midY : (start.y + end.y) / 2;
    return [start, point(start.x, y), point(end.x, y), end];
  }
  if (pattern === 'l-hv') return [start, point(end.x, start.y), end];
  if (pattern === 'l-vh') return [start, point(start.x, end.y), end];
  if (pattern === 'corridor-side' && Number.isFinite(plan.corridorY) && Number.isFinite(plan.corridorX1) && Number.isFinite(plan.corridorX2)) {
    return [start, point(plan.corridorX1, start.y), point(plan.corridorX1, plan.corridorY), point(plan.corridorX2, plan.corridorY), point(plan.corridorX2, end.y), end];
  }
  if (pattern === 'corridor-hybrid-s' && Number.isFinite(plan.corridorY) && Number.isFinite(plan.corridorX1)) {
    return [start, point(plan.corridorX1, start.y), point(plan.corridorX1, plan.corridorY), point(end.x, plan.corridorY), end];
  }
  if (pattern === 'corridor-hybrid-t' && Number.isFinite(plan.corridorY) && Number.isFinite(plan.corridorX2)) {
    return [start, point(start.x, plan.corridorY), point(plan.corridorX2, plan.corridorY), point(plan.corridorX2, end.y), end];
  }
  if (pattern === 'corridor-h' || plan.corridor === 'left' || plan.corridor === 'right') {
    const dir = plan.corridor ?? plan.sourceSide;
    const baseX = Number.isFinite(plan.corridorX)
      ? plan.corridorX
      : (dir === 'left'
          ? Math.min(source ? source.x : start.x, end.x) - CORRIDOR_MARGIN
          : Math.max(source ? source.x + source.w : start.x, end.x) + CORRIDOR_MARGIN);
    return [start, point(baseX, start.y), point(baseX, end.y), end];
  }
  if (pattern === 'corridor-v' || plan.corridor === 'top' || plan.corridor === 'bottom' || plan.corridor === 'inter') {
    const dir = plan.corridor ?? plan.sourceSide;
    const baseY = Number.isFinite(plan.corridorY)
      ? plan.corridorY
      : (dir === 'top'
          ? Math.min(source ? source.y - TITLE_BAND : start.y - TITLE_BAND, end.y - TITLE_BAND) - TOP_CORRIDOR_MARGIN
          : Math.max(source ? source.y + source.h : start.y, end.y) + CORRIDOR_MARGIN);
    return [start, point(start.x, baseY), point(end.x, baseY), end];
  }
  if (plan.sourceSide === 'left' || plan.sourceSide === 'right') {
    if (plan.targetSide === 'left' || plan.targetSide === 'right') {
      const x = Number.isFinite(plan.midX) ? plan.midX : (start.x + end.x) / 2;
      return Math.abs(start.y - end.y) < 1 ? [start, end] : [start, point(x, start.y), point(x, end.y), end];
    }
  }
  const y = Number.isFinite(plan.midY) ? plan.midY : (start.y + end.y) / 2;
  return Math.abs(start.x - end.x) < 1 ? [start, end] : [start, point(start.x, y), point(end.x, y), end];
}
