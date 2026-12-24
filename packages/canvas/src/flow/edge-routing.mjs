import {
  arrowPathOf, boxNearCorner, buildLabelDistanceCandidates, buildRoundedOrthogonal, clampValue, offset,
  point, pointAtLength, projectPointOntoRoute, roundCoord, sampleRoutePoints, sideNormals, simplifyOrthogonal,
} from './edge-geometry.mjs';
import {
  anchorSideThreshold, boardElementRect, buildAnchorLead, chooseAnchorSide, elementSideMidpoint,
} from './edge-anchor-lead.mjs';

export {
  anchorSideThreshold, arrowPathOf, boardElementRect, buildAnchorLead, buildRoundedOrthogonal,
  chooseAnchorSide, elementSideMidpoint, pointAtLength, projectPointOntoRoute, sampleRoutePoints,
};

const CLEARANCE = 10;
const TITLE_BAND = 44;
const CORRIDOR_MARGIN = 34;
const LANE_SPACING = 22;
const PORT_SPACING = 24;
const MIN_PORT_SPACING = 16;
const CORNER_RADIUS = 24;
const TURN_PENALTY = 64;

export function boardBounds({ x, y, w, h }, margin = 0, heading = TITLE_BAND) {
  return {
    left: x - margin,
    right: x + w + margin,
    top: y - heading - margin,
    bottom: y + h + margin,
  };
}

const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const contains = (a, b) => a.left <= b.left && a.right >= b.right && a.top <= b.top && a.bottom >= b.bottom;

function segmentHitsBox(a, b, box) {
  let enter = 0, exit = 1;
  for (const [axis, low, high] of [['x', box.left, box.right], ['y', box.top, box.bottom]]) {
    const delta = b[axis] - a[axis];
    if (Math.abs(delta) < 1e-6) {
      if (a[axis] <= low || a[axis] >= high) return false;
      continue;
    }
    const first = (low - a[axis]) / delta;
    const last = (high - a[axis]) / delta;
    enter = Math.max(enter, Math.min(first, last));
    exit = Math.min(exit, Math.max(first, last));
  }
  return enter < exit - 1e-6;
}

function segmentHitsBoxes(a, b, boxes) {
  return boxes.some(box => segmentHitsBox(a, b, box));
}

function polylineHitsBoxes(pts, boxes, skipFirst = null, skipLast = null) {
  for (let i = 0; i < pts.length - 1; i++) {
    for (let b = 0; b < boxes.length; b++) {
      if (i === 0 && b === skipFirst) continue;
      if (i === pts.length - 2 && b === skipLast) continue;
      if (segmentHitsBox(pts[i], pts[i + 1], boxes[b])) return true;
    }
  }
  return false;
}

function horizontalGapClear(source, target, boards) {
  const forward = target.x >= source.x + source.w;
  const backward = source.x >= target.x + target.w;
  if (!forward && !backward) return false;
  const left = forward ? source.x + source.w : target.x + target.w;
  const right = forward ? target.x : source.x;
  if (right - left < 16) return false;
  const start = point(forward ? source.x + source.w : source.x, source.y + source.h / 2);
  const end = point(forward ? target.x : target.x + target.w, target.y + target.h / 2);
  const others = boards.filter(b => b.id !== source.id && b.id !== target.id).map(b => boardBounds(b, CLEARANCE));
  for (const frac of [0.5, 0.35, 0.65, 0.25, 0.75]) {
    const midX = left + (right - left) * frac;
    const pts = [start, point(midX, start.y), point(midX, end.y), end];
    if (!polylineHitsBoxes(pts, others)) return true;
  }
  return false;
}

function verticalGapClear(source, target, boards) {
  const below = target.y - TITLE_BAND >= source.y + source.h;
  const above = source.y - TITLE_BAND >= target.y + target.h;
  if (!below && !above) return false;
  const xOverlap = Math.min(source.x + source.w, target.x + target.w) - Math.max(source.x, target.x);
  if (xOverlap <= 0) return false;
  const topEdge = below ? source.y + source.h : target.y + target.h;
  const botEdge = below ? target.y : source.y;
  const midY = (topEdge + botEdge) / 2;
  const start = point(source.x + source.w / 2, below ? source.y + source.h : source.y);
  const end = point(target.x + target.w / 2, below ? target.y : target.y + target.h);
  const others = boards.filter(b => b.id !== source.id && b.id !== target.id).map(b => boardBounds(b, CLEARANCE));
  return !polylineHitsBoxes([start, point(start.x, midY), point(end.x, midY), end], others);
}

/**
 * 评估跨画板上方与下方空旷走廊的基准 Y 及无碰撞状态。
 */
function evaluateHorizontalCorridors(source, target, boards, elemRect = null) {
  const minX = Math.min(source.x, target.x);
  const maxX = Math.max(source.x + source.w, target.x + target.w);
  const spanBoards = boards.filter(b => b.x + b.w > minX - CLEARANCE && b.x < maxX + CLEARANCE);
  const others = boards.filter(b => b.id !== source.id && b.id !== target.id).map(b => boardBounds(b, CLEARANCE));
  const sx = elemRect ? source.x + (elemRect.left + elemRect.right) / 2 : source.x + source.w / 2;
  const tx = target.x + target.w / 2;

  const findClearY = (dir) => {
    let y = dir === 'top'
      ? Math.min(...spanBoards.map(b => b.y - TITLE_BAND)) - CORRIDOR_MARGIN
      : Math.max(...spanBoards.map(b => b.y + b.h)) + CORRIDOR_MARGIN;
    for (let guard = 0; guard < 12; guard++) {
      const hit = others.find(box => segmentHitsBox(point(sx, y), point(tx, y), box));
      if (!hit) break;
      y = dir === 'top' ? hit.top - CORRIDOR_MARGIN : hit.bottom + CORRIDOR_MARGIN;
    }
    const startPt = point(sx, dir === 'top' ? source.y : source.y + source.h);
    const endPt = point(tx, dir === 'top' ? target.y : target.y + target.h);
    const pts = [startPt, point(sx, y), point(tx, y), endPt];
    const clear = !polylineHitsBoxes(pts, others);
    const elemY = elemRect ? source.y + (elemRect.top + elemRect.bottom) / 2 : source.y + source.h / 2;
    const cost = Math.abs(elemY - y) + Math.abs(endPt.y - y) + (dir === 'top' ? TITLE_BAND * 0.5 : 0);
    return { dir, y: roundCoord(y), clear, cost };
  };

  return { top: findClearY('top'), bottom: findClearY('bottom') };
}

function pickBoardSides(source, target, boards, { elemRect = null, preferCorridor = null } = {}) {
  if (source.id === target.id) {
    return { sourceSide: 'right', targetSide: 'top', back: false, corridor: 'self' };
  }
  const hasOthers = boards && boards.length > 2;
  const horizClear = !hasOthers || horizontalGapClear(source, target, boards);
  const back = target.x + target.w / 2 < source.x + source.w / 2;

  const horizGap = target.x >= source.x + source.w
    ? target.x - (source.x + source.w)
    : (source.x >= target.x + target.w ? source.x - (target.x + target.w) : -1);
  const horizAligned = Math.abs((source.y + source.h / 2) - (target.y + target.h / 2)) < 4;

  if (horizClear && (horizGap >= 16 || (horizGap >= 0 && horizAligned))) {
    return {
      sourceSide: back ? 'left' : 'right',
      targetSide: back ? 'right' : 'left',
      back,
      corridor: null,
    };
  }

  if (verticalGapClear(source, target, boards ?? [source, target])) {
    const below = target.y >= source.y + source.h;
    return {
      sourceSide: below ? 'bottom' : 'top',
      targetSide: below ? 'top' : 'bottom',
      back: false,
      corridor: null,
    };
  }

  // 存在中间挡路画板或水平重叠的跨板场景：优先走画板上方或下方空旷走廊
  if (boards?.length >= 2) {
    const { top, bottom } = evaluateHorizontalCorridors(source, target, boards, elemRect);
    let chosen;
    if (preferCorridor === 'top' && top.clear) chosen = top;
    else if (preferCorridor === 'bottom' && bottom.clear) chosen = bottom;
    else if (top.clear && !bottom.clear) chosen = top;
    else if (bottom.clear && !top.clear) chosen = bottom;
    else chosen = bottom.cost <= top.cost ? bottom : top;
    return {
      sourceSide: chosen.dir,
      targetSide: chosen.dir,
      back,
      corridor: chosen.dir,
      corridorY: chosen.y,
    };
  }

  return {
    sourceSide: back ? 'left' : 'right',
    targetSide: back ? 'right' : 'left',
    back,
    corridor: null,
  };
}

function defaultPortCoord(board, side, anchorPoint) {
  if (side === 'top') return point(board.x + board.w * (anchorPoint?.x ?? 0.5), board.y);
  if (side === 'bottom') return point(board.x + board.w * (anchorPoint?.x ?? 0.5), board.y + board.h);
  if (side === 'left') return point(board.x, board.y + board.h * (anchorPoint?.y ?? 0.5));
  return point(board.x + board.w, board.y + board.h * (anchorPoint?.y ?? 0.5));
}

export function edgeEndpoints(source, target, anchor, boards = null) {
  const { sourceSide, targetSide, back, corridor, corridorY } = pickBoardSides(source, target, boards);
  return {
    back,
    sourceSide,
    targetSide,
    corridor,
    corridorY,
    start: defaultPortCoord(source, sourceSide, anchor),
    end: defaultPortCoord(target, targetSide, null),
  };
}

/**
 * 将落在同一画板同一侧边上的多个端口按理想顺序展开，确保相邻端口间隔足够清晰。
 */
function spreadPortsAlongSpan(entries, minPos, maxPos, spacing = PORT_SPACING) {
  if (entries.length <= 1) return;
  const span = Math.max(0, maxPos - minPos);
  const gap = Math.min(spacing, Math.max(MIN_PORT_SPACING, span / Math.max(1, entries.length)));
  // 按目标自然顺序排序，交叉最少
  entries.sort((a, b) => (a.desired - b.desired) || (a.sortKey - b.sortKey) || a.id.localeCompare(b.id));

  // 检查是否已经满足最小间距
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

  // 从重心对称展开，同时保持相对顺序并夹在画板边内
  const mean = entries.reduce((sum, item) => sum + item.desired, 0) / entries.length;
  const totalSpan = gap * (entries.length - 1);
  let start = clampValue(mean - totalSpan / 2, minPos, Math.max(minPos, maxPos - totalSpan));
  for (let i = 0; i < entries.length; i++) {
    entries[i].assigned = roundCoord(clampValue(start + i * gap, minPos, maxPos));
  }
}

function edgeSafeSpan(board, verticalEdge) {
  const pad = verticalEdge ? Math.min(20, board.h * 0.1) : Math.min(24, board.w * 0.12);
  return {
    minPos: (verticalEdge ? board.y : board.x) + pad,
    maxPos: (verticalEdge ? board.y + board.h : board.x + board.w) - pad,
  };
}

function tryAlignParallelTarget(source, target, plan, start, end, boards) {
  if (plan.corridor || source.id === target.id) return false;
  const horiz = (plan.sourceSide === 'right' && plan.targetSide === 'left' && end.x > start.x) ||
    (plan.sourceSide === 'left' && plan.targetSide === 'right' && start.x > end.x);
  const vert = (plan.sourceSide === 'bottom' && plan.targetSide === 'top' && end.y > start.y) ||
    (plan.sourceSide === 'top' && plan.targetSide === 'bottom' && start.y > end.y);
  if (!horiz && !vert) return false;
  const { minPos, maxPos } = edgeSafeSpan(target, horiz);
  const coord = horiz ? start.y : start.x;
  if (coord < minPos || coord > maxPos) return false;
  const candidateEnd = horiz ? point(end.x, coord) : point(coord, end.y);
  const others = boards.filter(b => b.id !== source.id && b.id !== target.id).map(b => boardBounds(b, CLEARANCE));
  if (segmentHitsBoxes(start, candidateEnd, others)) return false;
  if (horiz) end.y = coord;
  else end.x = coord;
  return true;
}

export function allocateEdgeEndpoints(boards, edges, resolvedAnchors = null, { alignParallel = true } = {}) {
  const byId = new Map(boards.map(board => [board.id, board]));
  const lookupAnchor = id => (resolvedAnchors instanceof Map ? resolvedAnchors.get(id) : resolvedAnchors?.[id]);

  // 统计无序画板对之间的双向边，使跨板双向线优先分走上下走廊、相邻双向线自然错开
  const pairDirections = new Map();
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    const key = edge.from < edge.to ? `${edge.from}|${edge.to}` : `${edge.to}|${edge.from}`;
    const set = pairDirections.get(key) ?? new Set();
    set.add(`${edge.from}->${edge.to}`);
    pairDirections.set(key, set);
  }
  const pairCorridorUsed = new Map();

  const endpoints = edges.map((edge, idx) => {
    const source = byId.get(edge.from), target = byId.get(edge.to);
    const elemRect = boardElementRect(source, lookupAnchor(edge.id));
    const pairKey = edge.from < edge.to ? `${edge.from}|${edge.to}` : `${edge.to}|${edge.from}`;
    const isBidirectional = (pairDirections.get(pairKey)?.size ?? 0) > 1;
    let preferCorridor = null;
    if (isBidirectional && pairCorridorUsed.has(pairKey)) {
      preferCorridor = pairCorridorUsed.get(pairKey) === 'top' ? 'bottom' : 'top';
    }

    const plan = pickBoardSides(source, target, boards, { elemRect, preferCorridor });
    if (isBidirectional && (plan.corridor === 'top' || plan.corridor === 'bottom') && !pairCorridorUsed.has(pairKey)) {
      pairCorridorUsed.set(pairKey, plan.corridor);
    }

    let start = defaultPortCoord(source, plan.sourceSide, edge.anchor?.point);
    const end = defaultPortCoord(target, plan.targetSide, null);
    let side = null;
    let lead = null;

    if (elemRect) {
      const picked = chooseAnchorSide({
        elemRect,
        board: source,
        target,
        preferredSide: edge.anchor?.side,
        back: plan.back,
        exitSide: plan.sourceSide,
      });
      side = picked.side;
      lead = picked.lead;
      start = point(source.x + lead.end.x, source.y + lead.end.y);
    }

    // 相邻且平行且无障碍时，将目标端口对齐源起点坐标，避免多余 Z 字折弯
    const alignedParallel = alignParallel && tryAlignParallelTarget(source, target, plan, start, end, boards);

    // 同一对画板直接左右/上下双向互连时，给反向边施加初始偏向使其与正向平行分离
    const biBias = isBidirectional && !plan.corridor ? (plan.back ? 14 : -14) : 0;

    return {
      edge, index: idx, source, target, back: plan.back, sourceSide: plan.sourceSide, targetSide: plan.targetSide,
      corridor: plan.corridor, corridorY: plan.corridorY, isBidirectional, biBias, alignedParallel,
      start, end, elemRect, side, lead,
    };
  });

  // 按 (boardId, side) 分组收集所有进出端口并错开间距
  const sideBuckets = new Map();
  const pushPort = (board, side, item, isSource) => {
    const key = `${board.id}:${side}`;
    const list = sideBuckets.get(key) ?? [];
    const verticalEdge = side === 'left' || side === 'right';
    const pt = isSource ? item.start : item.end;
    const otherPt = isSource ? item.end : item.start;
    const raw = verticalEdge ? pt.y : pt.x;
    const hasCustomAnchor = (isSource || item.alignedParallel) && (Boolean(item.elemRect) || Boolean(item.edge.anchor?.point));
    const desired = hasCustomAnchor ? raw : raw + item.biBias;
    const sortKey = verticalEdge ? otherPt.y : otherPt.x;
    list.push({
      id: `${item.edge.id ?? item.index}:${isSource ? 's' : 't'}`,
      item,
      isSource,
      verticalEdge,
      board,
      desired,
      sortKey,
      assigned: desired,
    });
    sideBuckets.set(key, list);
  };

  for (const item of endpoints) {
    pushPort(item.source, item.sourceSide, item, true);
    pushPort(item.target, item.targetSide, item, false);
  }

  for (const bucket of sideBuckets.values()) {
    const { board, verticalEdge } = bucket[0];
    const { minPos, maxPos } = edgeSafeSpan(board, verticalEdge);
    if (bucket.length === 1) {
      // 单条边保留自身坐标（不强加 biBias，避免无双向时偏移）
      const only = bucket[0];
      const pt = only.isSource ? only.item.start : only.item.end;
      only.assigned = verticalEdge ? pt.y : pt.x;
    } else {
      spreadPortsAlongSpan(bucket, minPos, maxPos, PORT_SPACING);
    }
    for (const entry of bucket) {
      const pt = entry.isSource ? entry.item.start : entry.item.end;
      if (entry.verticalEdge) pt.y = entry.assigned;
      else pt.x = entry.assigned;
    }
  }

  // 用最终错开后的端口坐标重建板内元素锚点引线
  for (const endpoint of endpoints) {
    if (!endpoint.elemRect) continue;
    const lead = buildAnchorLead({
      elemRect: endpoint.elemRect,
      side: endpoint.side,
      portX: endpoint.start.x - endpoint.source.x,
      portY: endpoint.start.y - endpoint.source.y,
      exitSide: endpoint.sourceSide,
      board: endpoint.source,
      back: endpoint.back,
    });
    endpoint.lead = {
      ...lead,
      worldStart: point(endpoint.source.x + lead.start.x, endpoint.source.y + lead.start.y),
    };
  }

  return endpoints;
}

/**
 * 正交 Hanan 网格 A* 寻路：当简单 3 段正交或走廊被多排画板挡住时，
 * 寻找严格横平竖直、拐弯最少、完全绕开所有画板与标题带的路径。
 */
function orthogonalAStar(start, end, sourceDir, targetDir, boxes, sourceIdx, targetIdx, margin) {
  const leadOut = 20;
  const exit = offset(start, sourceDir, leadOut);
  const entry = offset(end, targetDir, -leadOut);
  if (boxes.some((box, idx) => idx !== sourceIdx && segmentHitsBox(start, exit, box))) return null;
  if (boxes.some((box, idx) => idx !== targetIdx && segmentHitsBox(entry, end, box))) return null;

  const xsSet = new Set([roundCoord(exit.x), roundCoord(entry.x), roundCoord((exit.x + entry.x) / 2)]);
  const ysSet = new Set([roundCoord(exit.y), roundCoord(entry.y), roundCoord((exit.y + entry.y) / 2)]);
  for (const box of boxes) {
    xsSet.add(roundCoord(box.left - margin));
    xsSet.add(roundCoord(box.right + margin));
    ysSet.add(roundCoord(box.top - margin));
    ysSet.add(roundCoord(box.bottom + margin));
  }
  const xs = [...xsSet].sort((a, b) => a - b);
  const ys = [...ysSet].sort((a, b) => a - b);
  const ixStart = xs.indexOf(roundCoord(exit.x));
  const iyStart = ys.indexOf(roundCoord(exit.y));
  const ixEnd = xs.indexOf(roundCoord(entry.x));
  const iyEnd = ys.indexOf(roundCoord(entry.y));
  if (ixStart < 0 || iyStart < 0 || ixEnd < 0 || iyEnd < 0) return null;

  const startAxis = Math.abs(sourceDir.x) > 0.5 ? 0 : 1; // 0 = H, 1 = V
  const endAxis = Math.abs(targetDir.x) > 0.5 ? 0 : 1;
  const encode = (ix, iy, axis) => (ix * ys.length + iy) * 2 + axis;
  const distMap = new Map();
  const prevMap = new Map();
  const open = [];

  const pushState = (ix, iy, axis, g) => {
    const key = encode(ix, iy, axis);
    if (g >= (distMap.get(key) ?? Infinity)) return;
    distMap.set(key, g);
    const h = Math.abs(xs[ix] - entry.x) + Math.abs(ys[iy] - entry.y) + (axis === endAxis ? 0 : TURN_PENALTY * 0.5);
    open.push({ ix, iy, axis, g, f: g + h, key });
  };
  pushState(ixStart, iyStart, startAxis, 0);

  const visited = new Set();
  const maxExpansions = 4000;
  let expansions = 0;

  while (open.length && expansions++ < maxExpansions) {
    let bestIdx = 0;
    for (let i = 1; i < open.length; i++) {
      if (open[i].f < open[bestIdx].f) bestIdx = i;
    }
    const curr = open.splice(bestIdx, 1)[0];
    if (visited.has(curr.key)) continue;
    visited.add(curr.key);

    if (curr.ix === ixEnd && curr.iy === iyEnd) {
      const mid = [];
      let trace = curr.key;
      while (trace !== undefined) {
        const cell = Math.floor(trace / 2);
        const iy = cell % ys.length;
        const ix = Math.floor(cell / ys.length);
        mid.push(point(xs[ix], ys[iy]));
        trace = prevMap.get(trace);
      }
      mid.reverse();
      return simplifyOrthogonal([start, ...mid, end]);
    }

    const fromPt = point(xs[curr.ix], ys[curr.iy]);
    const neighbors = [
      [curr.ix - 1, curr.iy, 0],
      [curr.ix + 1, curr.iy, 0],
      [curr.ix, curr.iy - 1, 1],
      [curr.ix, curr.iy + 1, 1],
    ];
    for (const [nx, ny, nextAxis] of neighbors) {
      if (nx < 0 || nx >= xs.length || ny < 0 || ny >= ys.length) continue;
      const toPt = point(xs[nx], ys[ny]);
      if (boxes.some(box => segmentHitsBox(fromPt, toPt, box))) continue;
      const stepCost = Math.abs(toPt.x - fromPt.x) + Math.abs(toPt.y - fromPt.y) + (nextAxis === curr.axis ? 0 : TURN_PENALTY);
      const nextKey = encode(nx, ny, nextAxis);
      const nextG = curr.g + stepCost;
      if (nextG < (distMap.get(nextKey) ?? Infinity)) {
        prevMap.set(nextKey, curr.key);
        pushState(nx, ny, nextAxis, nextG);
      }
    }
  }
  return null;
}

function makeRoute(polyline, mode, targetDir, radius = CORNER_RADIUS) {
  const geom = buildRoundedOrthogonal(polyline, radius, { fallbackDirection: targetDir });
  const midpoint = pointAtLength(geom, geom.length / 2);
  return { ...geom, mode, midpoint };
}

function selfRoute(start, end, source, boards, targetDir) {
  const lead = 36;
  const topY = source.y - TITLE_BAND - CORRIDOR_MARGIN;
  const exit = point(start.x + lead, start.y);
  const poly = [start, exit, point(exit.x, topY), point(end.x, topY), end];
  return makeRoute(poly, 'self', targetDir);
}

/**
 * 拖动画板时的轻量正交折线预览（O(1)，无全图障碍搜索，避免卡顿）。
 */
export function previewEdge({ from, to, edge, start, end, source, target, back, sourceSide, targetSide, corridor, corridorY }) {
  const fromId = from ?? edge?.from ?? source?.id;
  const toId = to ?? edge?.to ?? target?.id;
  const isSelf = Boolean(fromId && toId && fromId === toId);
  const sSide = sourceSide ?? (back ? 'left' : 'right');
  const tSide = targetSide ?? (isSelf ? 'top' : (back ? 'right' : 'left'));
  const targetDir = point(-sideNormals[tSide].x, -sideNormals[tSide].y);
  if (isSelf && source) {
    const lead = 36;
    const topY = source.y - TITLE_BAND - CORRIDOR_MARGIN;
    return makeRoute([start, point(start.x + lead, start.y), point(start.x + lead, topY), point(end.x, topY), end], 'preview', targetDir);
  }
  let poly;
  if (corridor === 'top' || (sSide === 'top' && tSide === 'top')) {
    const y = Number.isFinite(corridorY)
      ? corridorY
      : Math.min(source ? source.y - TITLE_BAND : start.y - TITLE_BAND, target ? target.y - TITLE_BAND : end.y - TITLE_BAND) - CORRIDOR_MARGIN;
    poly = [start, point(start.x, y), point(end.x, y), end];
  } else if (corridor === 'bottom' || (sSide === 'bottom' && tSide === 'bottom')) {
    const y = Number.isFinite(corridorY)
      ? corridorY
      : Math.max(source ? source.y + source.h : start.y, target ? target.y + target.h : end.y) + CORRIDOR_MARGIN;
    poly = [start, point(start.x, y), point(end.x, y), end];
  } else if ((sSide === 'right' || sSide === 'left') && (tSide === 'left' || tSide === 'right')) {
    const midX = (start.x + end.x) / 2;
    poly = Math.abs(start.y - end.y) < 1 ? [start, end] : [start, point(midX, start.y), point(midX, end.y), end];
  } else {
    const midY = (start.y + end.y) / 2;
    poly = Math.abs(start.x - end.x) < 1 ? [start, end] : [start, point(start.x, midY), point(end.x, midY), end];
  }
  return makeRoute(poly, 'preview', targetDir);
}

export function routeEdge({
  from,
  to,
  start,
  end,
  boards,
  back = end.x < start.x,
  sourceSide,
  targetSide,
  corridor = null,
  corridorY,
  midX,
  midY,
}) {
  const sourceIdx = boards.findIndex(b => b.id === from);
  const targetIdx = boards.findIndex(b => b.id === to);
  const source = boards[sourceIdx];
  const target = boards[targetIdx];
  const sSide = sourceSide ?? (back ? 'left' : 'right');
  const tSide = targetSide ?? (from === to ? 'top' : (back ? 'right' : 'left'));
  const sourceDir = sideNormals[sSide];
  const targetDir = point(-sideNormals[tSide].x, -sideNormals[tSide].y);

  if (from === to && source) return selfRoute(start, end, source, boards, targetDir);

  const collisionBoxes = boards.map(b => boardBounds(b, CLEARANCE));
  const otherBoxes = boards.filter(b => b.id !== from && b.id !== to).map(b => boardBounds(b, CLEARANCE));

  // 1. 跨画板上方或下方空旷走廊（优先）
  if (corridor === 'top' || corridor === 'bottom' || (sSide === tSide && (sSide === 'top' || sSide === 'bottom'))) {
    const dir = corridor ?? sSide;
    const baseY = Number.isFinite(corridorY)
      ? corridorY
      : (dir === 'top'
          ? Math.min(source.y - TITLE_BAND, target.y - TITLE_BAND) - CORRIDOR_MARGIN
          : Math.max(source.y + source.h, target.y + target.h) + CORRIDOR_MARGIN);
    const poly = [start, point(start.x, baseY), point(end.x, baseY), end];
    if (!polylineHitsBoxes(poly, otherBoxes)) {
      return makeRoute(poly, 'corridor', targetDir);
    }
  }

  // 2. 水平直连 / 正交 Z 形
  if ((sSide === 'right' && tSide === 'left' && end.x > start.x) ||
      (sSide === 'left' && tSide === 'right' && start.x > end.x)) {
    const candidates = Number.isFinite(midX)
      ? [midX, (start.x + end.x) / 2]
      : [(start.x + end.x) / 2, start.x + (end.x - start.x) * 0.35, start.x + (end.x - start.x) * 0.65];
    for (const x of candidates) {
      const poly = Math.abs(start.y - end.y) < 1
        ? [start, end]
        : [start, point(x, start.y), point(x, end.y), end];
      if (!polylineHitsBoxes(poly, otherBoxes)) {
        return makeRoute(poly, 'default', targetDir);
      }
    }
  }

  // 3. 垂直直连 / 正交 Z 形
  if ((sSide === 'bottom' && tSide === 'top' && end.y > start.y) ||
      (sSide === 'top' && tSide === 'bottom' && start.y > end.y)) {
    const y = Number.isFinite(midY) ? midY : (start.y + end.y) / 2;
    const poly = Math.abs(start.x - end.x) < 1
      ? [start, end]
      : [start, point(start.x, y), point(end.x, y), end];
    if (!polylineHitsBoxes(poly, otherBoxes)) {
      return makeRoute(poly, 'default', targetDir);
    }
  }

  // 4. 尝试自动切换到上方/下方空旷走廊（即使调用方单独调 routeEdge 未传 corridor）
  if (source && target) {
    const { top, bottom } = evaluateHorizontalCorridors(source, target, boards);
    const ordered = bottom.cost <= top.cost ? [bottom, top] : [top, bottom];
    for (const cand of ordered) {
      const leadOut = 20;
      const sx = sSide === 'right' ? start.x + leadOut : sSide === 'left' ? start.x - leadOut : start.x;
      const tx = tSide === 'left' ? end.x - leadOut : tSide === 'right' ? end.x + leadOut : end.x;
      const poly = [start, point(sx, start.y), point(sx, cand.y), point(tx, cand.y), point(tx, end.y), end];
      if (!polylineHitsBoxes(poly, collisionBoxes, sourceIdx, targetIdx)) {
        return makeRoute(poly, 'routed', targetDir);
      }
    }
  }

  // 5. 多障碍正交网格 A* 寻路兜底
  for (const margin of [10, 6, 3]) {
    const searchBoxes = boards.map(b => boardBounds(b, margin));
    const found = orthogonalAStar(start, end, sourceDir, targetDir, searchBoxes, sourceIdx, targetIdx, margin);
    if (found) return makeRoute(found, 'routed', targetDir);
  }

  // 6. 极窄缝重叠退化：仍保证横平竖直自适应圆角
  const fallbackMidX = (start.x + end.x) / 2;
  const fallbackPoly = [start, point(fallbackMidX, start.y), point(fallbackMidX, end.y), end];
  return makeRoute(fallbackPoly, 'fallback', targetDir);
}

/**
 * 批量路由整个场景的全部连线：统一分配端口错开、同通道垂直转折错开与上下走廊分层轨道。
 */
export function routeAllEdges(boards, edges, resolvedAnchors = null, { moving = false } = {}) {
  const endpoints = allocateEdgeEndpoints(boards, edges, resolvedAnchors, { alignParallel: !moving });
  if (moving) {
    return endpoints.map(ep => ({
      ...ep,
      route: previewEdge({
        ...ep,
        from: ep.edge.from,
        to: ep.edge.to,
      }),
    }));
  }

  // 1. 水平相邻通道内的多条 Z 形边错开 midX，避免竖直线段重合
  const verticalChannels = new Map();
  for (const ep of endpoints) {
    if (ep.corridor || ep.source === ep.target) continue;
    if ((ep.sourceSide === 'right' && ep.targetSide === 'left') ||
        (ep.sourceSide === 'left' && ep.targetSide === 'right')) {
      const lowX = Math.min(ep.start.x, ep.end.x);
      const highX = Math.max(ep.start.x, ep.end.x);
      if (highX - lowX < 24 || Math.abs(ep.start.y - ep.end.y) < 1) continue;
      const bucketKey = `${Math.round(lowX / 40)}:${Math.round(highX / 40)}`;
      const list = verticalChannels.get(bucketKey) ?? [];
      list.push(ep);
      verticalChannels.set(bucketKey, list);
    }
  }
  for (const group of verticalChannels.values()) {
    if (group.length <= 1) continue;
    group.sort((a, b) => (a.start.y - b.start.y) || (a.end.y - b.end.y));
    const lowX = Math.max(...group.map(ep => Math.min(ep.start.x, ep.end.x))) + 18;
    const highX = Math.min(...group.map(ep => Math.max(ep.start.x, ep.end.x))) - 18;
    const avail = Math.max(0, highX - lowX);
    const step = Math.min(LANE_SPACING, avail / Math.max(1, group.length));
    const center = (lowX + highX) / 2;
    const total = step * (group.length - 1);
    group.forEach((ep, i) => {
      ep.midX = roundCoord(clampValue(center - total / 2 + i * step, lowX, highX));
    });
  }

  // 2. 上方/下方水平走廊内的多条跨板边按跨度短在内、长在外分配不同轨道高度
  for (const dir of ['top', 'bottom']) {
    const group = endpoints.filter(ep => ep.corridor === dir);
    if (group.length <= 1) continue;
    // 短跨度优先占内层轨道，减少长跨度与短跨度竖直段交叉
    group.sort((a, b) => Math.abs(a.end.x - a.start.x) - Math.abs(b.end.x - b.start.x));
    const lanes = [];
    for (const ep of group) {
      const minX = Math.min(ep.start.x, ep.end.x) - 12;
      const maxX = Math.max(ep.start.x, ep.end.x) + 12;
      let laneIndex = 0;
      while (laneIndex < lanes.length) {
        const occupiedSpans = lanes[laneIndex];
        if (!occupiedSpans.some(span => minX < span.maxX && maxX > span.minX)) break;
        laneIndex += 1;
      }
      lanes[laneIndex] ??= [];
      lanes[laneIndex].push({ minX, maxX });
      const base = Number.isFinite(ep.corridorY)
        ? ep.corridorY
        : (dir === 'top'
            ? Math.min(ep.source.y - TITLE_BAND, ep.target.y - TITLE_BAND) - CORRIDOR_MARGIN
            : Math.max(ep.source.y + ep.source.h, ep.target.y + ep.target.h) + CORRIDOR_MARGIN);
      ep.corridorY = roundCoord(dir === 'top' ? base - laneIndex * LANE_SPACING : base + laneIndex * LANE_SPACING);
    }
  }

  return endpoints.map(ep => ({
    ...ep,
    route: routeEdge({
      from: ep.edge.from,
      to: ep.edge.to,
      start: ep.start,
      end: ep.end,
      boards,
      back: ep.back,
      sourceSide: ep.sourceSide,
      targetSide: ep.targetSide,
      corridor: ep.corridor,
      corridorY: ep.corridorY,
      midX: ep.midX,
      midY: ep.midY,
    }),
  }));
}

export function horizontalChords(route, length = 18) {
  const start = route.start;
  const end = route.end;
  const chord = Math.min(length, route.length / 2);
  if (chord <= 0.5) return true;
  const outgoing = pointAtLength(route, chord);
  const incoming = pointAtLength(route, route.length - chord);
  const slope = Math.tan(Math.PI / 60);
  const startHoriz = Math.abs(outgoing.y - start.y) <= Math.abs(outgoing.x - start.x) * slope;
  const endHoriz = Math.abs(end.y - incoming.y) <= Math.abs(end.x - incoming.x) * slope;
  return startHoriz && endHoriz;
}

/**
 * 计算连线文字标签位置：
 * - 若传入自定义 labelPosition（0..1），严格贴合对应沿线弧长比例；
 * - 否则优先在离入口画板（起点）最近且可完整容纳标签的安全直线段靠近起点一侧落位，
 *   绝不压画板与拐角圆弧；仅当全部安全直线段放不下或受阻时才退回 fallback 兜底。
 */
export function placeEdgeLabel(route, { width, collisionWidth = width, height, allowOffset = true }, obstacles, occupied, options = {}) {
  const boxAt = ({ x, y }) => ({
    left: x - collisionWidth / 2,
    right: x + collisionWidth / 2,
    top: y - height / 2,
    bottom: y + height / 2,
  });

  if (Number.isFinite(options.labelPosition)) {
    const t = clampValue(options.labelPosition, 0, 1);
    const center = pointAtLength(route, t * route.length);
    const fit = { center, box: boxAt(center), t };
    return { rest: fit, active: fit };
  }

  const total = route.length;
  const { preferred, fallback } = buildLabelDistanceCandidates(route, { collisionWidth, height });
  const stepY = height + 6;
  const offsets = allowOffset ? [0, -stepY, stepY, -2 * stepY, 2 * stepY] : [0];
  let active = null;

  for (const [isPreferred, distList] of [[true, preferred], [false, fallback]]) {
    if (!distList.length) continue;
    for (const shift of offsets) {
      for (const dist of distList) {
        const base = pointAtLength(route, dist);
        const center = point(base.x, base.y + shift);
        const box = boxAt(center);
        if (isPreferred && shift !== 0 && boxNearCorner(box, route.corners)) continue;
        if (obstacles.some(obstacle => overlaps(box, obstacle))) continue;
        const fit = { center, box, t: total > 0 ? clampValue(dist / total, 0, 1) : 0.5 };
        if (!occupied.some(other => overlaps(box, other))) return { rest: fit, active: fit };
        if (!active && !occupied.some(other => contains(other, box) || contains(box, other))) active = fit;
      }
    }
  }
  return { rest: null, active };
}
