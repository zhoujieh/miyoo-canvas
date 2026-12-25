import {
  createSpatialGridIndex,
  queryAabb,
  querySegmentCorridor,
} from '@miyoo/schema/layout';
import { offset, point, roundCoord, simplifyOrthogonal } from './edge-geometry.mjs';

export const DEFAULT_CLEARANCE = 10;
export const TITLE_BAND = 44;
export const TURN_PENALTY = 64;

export function boardBounds({ x, y, w, h }, margin = 0, heading = TITLE_BAND) {
  return {
    left: x - margin,
    right: x + w + margin,
    top: y - heading - margin,
    bottom: y + h + margin,
  };
}

export function segmentHitsBox(a, b, box) {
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

export function segmentHitsBoxes(a, b, boxes) {
  for (let i = 0; i < boxes.length; i++) {
    if (segmentHitsBox(a, b, boxes[i])) return true;
  }
  return false;
}

export function polylineHitsBoxes(pts, boxes, skipFirst = null, skipLast = null) {
  for (let i = 0; i < pts.length - 1; i++) {
    for (let b = 0; b < boxes.length; b++) {
      if (i === 0 && b === skipFirst) continue;
      if (i === pts.length - 2 && b === skipLast) continue;
      if (segmentHitsBox(pts[i], pts[i + 1], boxes[b])) return true;
    }
  }
  return false;
}

export function boardBoundsOf(board, margin = 0, heading = TITLE_BAND) {
  return {
    minX: board.x - margin,
    minY: board.y - heading - margin,
    maxX: board.x + board.w + margin,
    maxY: board.y + board.h + margin,
  };
}

export function createBoardSpatialIndex(boards, { heading = TITLE_BAND, cellSize = 512 } = {}) {
  return createSpatialGridIndex(boards, {
    cellSize,
    getBounds: board => boardBoundsOf(board, 0, heading),
  });
}

export function segmentHitsSpatialIndex(index, a, b, margin = DEFAULT_CLEARANCE, excludeIds = null) {
  const hits = querySegmentCorridor(index, a, b, {
    padding: margin,
    strict: true,
    excludeIds,
  });
  return hits.length > 0;
}

export function firstSegmentHitInSpatialIndex(index, a, b, margin = DEFAULT_CLEARANCE, excludeIds = null) {
  const hits = querySegmentCorridor(index, a, b, {
    padding: margin,
    strict: true,
    excludeIds,
  });
  return hits.length > 0 ? hits[0] : null;
}

export function polylineHitsSpatialIndex(index, pts, margin = DEFAULT_CLEARANCE, {
  excludeIds = null,
  skipFirstId = null,
  skipLastId = null,
} = {}) {
  const lastSeg = pts.length - 2;
  for (let i = 0; i < pts.length - 1; i++) {
    let segExclude = excludeIds;
    if (i === 0 && skipFirstId != null) {
      segExclude = new Set(excludeIds ? [...excludeIds, skipFirstId] : [skipFirstId]);
    } else if (i === lastSeg && skipLastId != null) {
      segExclude = new Set(excludeIds ? [...excludeIds, skipLastId] : [skipLastId]);
    }
    if (segmentHitsSpatialIndex(index, pts[i], pts[i + 1], margin, segExclude)) return true;
  }
  return false;
}

/**
 * 最小二叉堆（Binary Min-Heap）：按 `node.f` 排序，替代 O(N) 线性扫描。
 */
export class BinaryMinHeap {
  constructor() {
    this._items = [];
  }

  get length() {
    return this._items.length;
  }

  push(item) {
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

function searchHananGrid(start, end, exit, entry, sourceDir, targetDir, localBoxes, localIndex, margin) {
  const xsSet = new Set([roundCoord(exit.x), roundCoord(entry.x), roundCoord((exit.x + entry.x) / 2)]);
  const ysSet = new Set([roundCoord(exit.y), roundCoord(entry.y), roundCoord((exit.y + entry.y) / 2)]);
  for (let i = 0; i < localBoxes.length; i++) {
    const box = localBoxes[i];
    xsSet.add(roundCoord(box.left - margin));
    xsSet.add(roundCoord(box.right + margin));
    ysSet.add(roundCoord(box.top - margin));
    ysSet.add(roundCoord(box.bottom + margin));
  }
  const xs = [...xsSet].sort((a, b) => a - b);
  const ys = [...ysSet].sort((a, b) => a - b);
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
  const encode = (ix, iy, axis) => (ix * yLen + iy) * 2 + axis;

  const distArr = new Float64Array(xs.length * yLen * 2);
  distArr.fill(Infinity);
  const prevArr = new Int32Array(xs.length * yLen * 2);
  prevArr.fill(-1);
  const visited = new Uint8Array(xs.length * yLen * 2);
  const open = new BinaryMinHeap();
  const hCount = xs.length * yLen;
  const hOk = new Uint8Array(hCount); // 0=unknown, 1=ok, 2=blocked
  const vOk = new Uint8Array(hCount);

  const canStepH = (ixLeft, iy) => {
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

  const canStepV = (ix, iyTop) => {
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

  const pushState = (ix, iy, axis, g) => {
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

    if (ix > 0 && canStepH(ix - 1, iy)) {
      const nextG = g + (fromX - xs[ix - 1]) + (axis === 0 ? 0 : TURN_PENALTY);
      const nextKey = encode(ix - 1, iy, 0);
      if (nextG < distArr[nextKey]) {
        prevArr[nextKey] = key;
        pushState(ix - 1, iy, 0, nextG);
      }
    }
    if (ix + 1 < xs.length && canStepH(ix, iy)) {
      const nextG = g + (xs[ix + 1] - fromX) + (axis === 0 ? 0 : TURN_PENALTY);
      const nextKey = encode(ix + 1, iy, 0);
      if (nextG < distArr[nextKey]) {
        prevArr[nextKey] = key;
        pushState(ix + 1, iy, 0, nextG);
      }
    }
    if (iy > 0 && canStepV(ix, iy - 1)) {
      const nextG = g + (fromY - ys[iy - 1]) + (axis === 1 ? 0 : TURN_PENALTY);
      const nextKey = encode(ix, iy - 1, 1);
      if (nextG < distArr[nextKey]) {
        prevArr[nextKey] = key;
        pushState(ix, iy - 1, 1, nextG);
      }
    }
    if (iy + 1 < yLen && canStepV(ix, iy)) {
      const nextG = g + (ys[iy + 1] - fromY) + (axis === 1 ? 0 : TURN_PENALTY);
      const nextKey = encode(ix, iy + 1, 1);
      if (nextG < distArr[nextKey]) {
        prevArr[nextKey] = key;
        pushState(ix, iy + 1, 1, nextG);
      }
    }
  }
  return null;
}

/**
 * 正交 Hanan 网格 A* 寻路（最小二叉堆 + 空间网格窗口裁剪）。
 * 先在起终点局部走廊窗口内搜索；若受阻则扩窗重试，避免百板/千板场景构造全图网格。
 */
export function orthogonalAStar(start, end, sourceDir, targetDir, boxesOrIndex, sourceIdOrIdx, targetIdOrIdx, margin) {
  const leadOut = 20;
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
      const localBoxes = localBoards.map(b => boardBounds(b, margin));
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
        boxes.map((box, idx) => ({ id: idx, left: box.left, top: box.top, right: box.right, bottom: box.bottom })),
        { cellSize: 512, getBounds: b => ({ minX: b.left, minY: b.top, maxX: b.right, maxY: b.bottom }) },
      )
    : null;
  return searchHananGrid(start, end, exit, entry, sourceDir, targetDir, boxes, localIndex, 0);
}
