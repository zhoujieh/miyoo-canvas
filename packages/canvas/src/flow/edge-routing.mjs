import {
  queryAabb,
} from '@miyoo/schema/layout';
import {
  arrowPathOf,
  buildRoundedOrthogonal,
  clampValue,
  point,
  pointAtLength,
  projectPointOntoRoute,
  roundCoord,
  sampleRoutePoints,
  sideNormals,
} from './edge-geometry.mjs';
import {
  anchorSideThreshold,
  boardElementRect,
  buildAnchorLead,
  chooseAnchorSide,
  elementSideMidpoint,
} from './edge-anchor-lead.mjs';
import {
  boardBounds,
  createBoardSpatialIndex,
  DEFAULT_CLEARANCE,
  firstSegmentHitInSpatialIndex,
  orthogonalAStar,
  polylineHitsSpatialIndex,
  segmentHitsSpatialIndex,
  TITLE_BAND,
} from './orthogonal-astar.mjs';
import { horizontalChords, placeEdgeLabel } from './edge-label-layout.mjs';
import { routeAllEdgesCached } from './edge-routing-cache.mjs';

export {
  anchorSideThreshold,
  arrowPathOf,
  boardBounds,
  boardElementRect,
  buildAnchorLead,
  buildRoundedOrthogonal,
  chooseAnchorSide,
  elementSideMidpoint,
  horizontalChords,
  placeEdgeLabel,
  pointAtLength,
  projectPointOntoRoute,
  sampleRoutePoints,
};

const CLEARANCE = DEFAULT_CLEARANCE;
const CORRIDOR_MARGIN = 34;
const LANE_SPACING = 22;
const PORT_SPACING = 24;
const MIN_PORT_SPACING = 16;
const CORNER_RADIUS = 24;

function buildBoardContext(boards, existingIndex = null) {
  const byId = new Map();
  for (let i = 0; i < boards.length; i++) {
    byId.set(boards[i].id, boards[i]);
  }
  const index = existingIndex ?? createBoardSpatialIndex(boards);
  return { boards, byId, index };
}

function makeExcludePair(idA, idB) {
  return idA === idB ? new Set([idA]) : new Set([idA, idB]);
}

function horizontalGapClear(source, target, ctx) {
  const forward = target.x >= source.x + source.w;
  const backward = source.x >= target.x + target.w;
  if (!forward && !backward) return false;
  const left = forward ? source.x + source.w : target.x + target.w;
  const right = forward ? target.x : source.x;
  if (right - left < 16) return false;
  const start = point(forward ? source.x + source.w : source.x, source.y + source.h / 2);
  const end = point(forward ? target.x : target.x + target.w, target.y + target.h / 2);
  const excludeIds = makeExcludePair(source.id, target.id);
  for (const frac of [0.5, 0.35, 0.65, 0.25, 0.75]) {
    const midX = left + (right - left) * frac;
    const pts = [start, point(midX, start.y), point(midX, end.y), end];
    if (!polylineHitsSpatialIndex(ctx.index, pts, CLEARANCE, { excludeIds })) return true;
  }
  return false;
}

function verticalGapClear(source, target, ctx) {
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
  const excludeIds = makeExcludePair(source.id, target.id);
  return !polylineHitsSpatialIndex(ctx.index, [start, point(start.x, midY), point(end.x, midY), end], CLEARANCE, { excludeIds });
}

/**
 * 评估跨画板上方与下方空旷走廊的基准 Y 及无碰撞状态（基于空间网格局部查询）。
 */
function evaluateHorizontalCorridors(source, target, ctx, elemRect = null) {
  const minX = Math.min(source.x, target.x);
  const maxX = Math.max(source.x + source.w, target.x + target.w);
  const minSpanY = Math.min(source.y - TITLE_BAND, target.y - TITLE_BAND) - 200;
  const maxSpanY = Math.max(source.y + source.h, target.y + target.h) + 200;
  const spanBoards = queryAabb(ctx.index, {
    minX: minX - CLEARANCE,
    minY: minSpanY,
    maxX: maxX + CLEARANCE,
    maxY: maxSpanY,
  }, { strict: true });

  let minTop = Math.min(source.y - TITLE_BAND, target.y - TITLE_BAND);
  let maxBot = Math.max(source.y + source.h, target.y + target.h);
  for (let i = 0; i < spanBoards.length; i++) {
    const b = spanBoards[i];
    if (b.y - TITLE_BAND < minTop) minTop = b.y - TITLE_BAND;
    if (b.y + b.h > maxBot) maxBot = b.y + b.h;
  }

  const excludeIds = makeExcludePair(source.id, target.id);
  const sx = elemRect ? source.x + (elemRect.left + elemRect.right) / 2 : source.x + source.w / 2;
  const tx = target.x + target.w / 2;

  const findClearY = dir => {
    let y = dir === 'top' ? minTop - CORRIDOR_MARGIN : maxBot + CORRIDOR_MARGIN;
    for (let guard = 0; guard < 12; guard++) {
      const hit = firstSegmentHitInSpatialIndex(ctx.index, point(sx, y), point(tx, y), CLEARANCE, excludeIds);
      if (!hit) break;
      const box = boardBounds(hit, CLEARANCE);
      y = dir === 'top' ? box.top - CORRIDOR_MARGIN : box.bottom + CORRIDOR_MARGIN;
    }
    const startPt = point(sx, dir === 'top' ? source.y : source.y + source.h);
    const endPt = point(tx, dir === 'top' ? target.y : target.y + target.h);
    const pts = [startPt, point(sx, y), point(tx, y), endPt];
    const clear = !polylineHitsSpatialIndex(ctx.index, pts, CLEARANCE, { excludeIds });
    const elemY = elemRect ? source.y + (elemRect.top + elemRect.bottom) / 2 : source.y + source.h / 2;
    const cost = Math.abs(elemY - y) + Math.abs(endPt.y - y) + (dir === 'top' ? TITLE_BAND * 0.5 : 0);
    return { dir, y: roundCoord(y), clear, cost };
  };

  return { top: findClearY('top'), bottom: findClearY('bottom') };
}

function pickBoardSides(source, target, ctx, { elemRect = null, preferCorridor = null } = {}) {
  if (source.id === target.id) {
    return { sourceSide: 'right', targetSide: 'top', back: false, corridor: 'self' };
  }
  const hasOthers = ctx.boards.length > 2;
  const horizClear = !hasOthers || horizontalGapClear(source, target, ctx);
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

  if (verticalGapClear(source, target, ctx)) {
    const below = target.y >= source.y + source.h;
    return {
      sourceSide: below ? 'bottom' : 'top',
      targetSide: below ? 'top' : 'bottom',
      back: false,
      corridor: null,
    };
  }

  if (ctx.boards.length >= 2) {
    const { top, bottom } = evaluateHorizontalCorridors(source, target, ctx, elemRect);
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
  const list = boards ?? (source.id === target.id ? [source] : [source, target]);
  const ctx = buildBoardContext(list);
  const { sourceSide, targetSide, back, corridor, corridorY } = pickBoardSides(source, target, ctx);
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

function spreadPortsAlongSpan(entries, minPos, maxPos, spacing = PORT_SPACING) {
  if (entries.length <= 1) return;
  const span = Math.max(0, maxPos - minPos);
  const gap = Math.min(spacing, Math.max(MIN_PORT_SPACING, span / Math.max(1, entries.length)));
  entries.sort((a, b) => (a.desired - b.desired) || (a.sortKey - b.sortKey) || a.id.localeCompare(b.id));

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

  const pinnedEntries = entries.filter(e => e.pinned);
  if (pinnedEntries.length > 0 && pinnedEntries.length < entries.length) {
    const pinnedCoords = pinnedEntries.map(e => clampValue(e.desired, minPos, maxPos));
    const pinnedWellSpaced = pinnedCoords.every((c, i) => i === 0 || c - pinnedCoords[i - 1] >= gap - 0.5);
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
            if (taken.every(t => Math.abs(cand - t) >= gap - 0.5)) {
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

  const mean = entries.reduce((sum, item) => sum + item.desired, 0) / entries.length;
  const totalSpan = gap * (entries.length - 1);
  const start = clampValue(mean - totalSpan / 2, minPos, Math.max(minPos, maxPos - totalSpan));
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

function tryAlignParallelTarget(source, target, plan, start, end, ctx) {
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
  const excludeIds = makeExcludePair(source.id, target.id);
  if (segmentHitsSpatialIndex(ctx.index, start, candidateEnd, CLEARANCE, excludeIds)) return false;
  if (horiz) end.y = coord;
  else end.x = coord;
  return true;
}

function lookupAnchorFrom(resolvedAnchors, id) {
  if (!resolvedAnchors) return undefined;
  return resolvedAnchors instanceof Map ? resolvedAnchors.get(id) : resolvedAnchors[id];
}

function computeEndpointItem(edge, idx, source, target, ctx, resolvedAnchors, { alignParallel, pairDirections, pairCorridorUsed }) {
  const elemRect = boardElementRect(source, lookupAnchorFrom(resolvedAnchors, edge.id));
  const pairKey = edge.from < edge.to ? `${edge.from}|${edge.to}` : `${edge.to}|${edge.from}`;
  const isBidirectional = (pairDirections.get(pairKey)?.size ?? 0) > 1;
  let preferCorridor = null;
  if (isBidirectional && pairCorridorUsed.has(pairKey)) {
    preferCorridor = pairCorridorUsed.get(pairKey) === 'top' ? 'bottom' : 'top';
  }

  const plan = pickBoardSides(source, target, ctx, { elemRect, preferCorridor });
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

  const alignedParallel = alignParallel && tryAlignParallelTarget(source, target, plan, start, end, ctx);
  const biBias = isBidirectional && !plan.corridor ? (plan.back ? 14 : -14) : 0;

  return {
    edge,
    index: idx,
    source,
    target,
    back: plan.back,
    sourceSide: plan.sourceSide,
    targetSide: plan.targetSide,
    corridor: plan.corridor,
    corridorY: plan.corridorY,
    isBidirectional,
    biBias,
    alignedParallel,
    start,
    end,
    elemRect,
    side,
    lead,
  };
}

function finalizeBucket(bucket) {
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

function rebuildAnchorLead(endpoint) {
  if (!endpoint.elemRect) return;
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

function spreadSideBuckets(endpoints) {
  const sideBuckets = new Map();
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
  for (const bucket of sideBuckets.values()) {
    for (const entry of bucket) {
      const { item, isSource, verticalEdge } = entry;
      if (!item.alignedParallel || item.corridor || item.source.id === item.target.id) continue;
      const otherKey = isSource ? `${item.target.id}:${item.targetSide}` : `${item.source.id}:${item.sourceSide}`;
      const otherBucket = sideBuckets.get(otherKey);
      const axisAligned = verticalEdge
        ? Math.abs(item.start.y - item.end.y) < 1
        : Math.abs(item.start.x - item.end.x) < 1;
      if (axisAligned && otherBucket?.length === 1) entry.pinned = true;
    }
  }
  for (const bucket of sideBuckets.values()) finalizeBucket(bucket);
  for (let i = 0; i < endpoints.length; i++) rebuildAnchorLead(endpoints[i]);
}

function buildPairDirections(edges) {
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

export function allocateEdgeEndpoints(boards, edges, resolvedAnchors = null, { alignParallel = true } = {}) {
  const ctx = buildBoardContext(boards);
  const pairDirections = buildPairDirections(edges);
  const pairCorridorUsed = new Map();
  const endpoints = edges.map((edge, idx) => computeEndpointItem(
    edge, idx, ctx.byId.get(edge.from), ctx.byId.get(edge.to),
    ctx, resolvedAnchors, { alignParallel, pairDirections, pairCorridorUsed },
  ));
  spreadSideBuckets(endpoints);
  return endpoints;
}

function makeRoute(polyline, mode, targetDir, radius = CORNER_RADIUS) {
  const geom = buildRoundedOrthogonal(polyline, radius, { fallbackDirection: targetDir });
  const midpoint = pointAtLength(geom, geom.length / 2);
  return { ...geom, mode, midpoint };
}

function selfRoute(start, end, source, targetDir) {
  const lead = 36;
  const topY = source.y - TITLE_BAND - CORRIDOR_MARGIN;
  const exit = point(start.x + lead, start.y);
  return makeRoute([start, exit, point(exit.x, topY), point(end.x, topY), end], 'self', targetDir);
}

/**
 * 拖动画板时的轻量正交折线预览（O(1)，无全图障碍搜索）。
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

function routeEdgeWithContext(params, ctx) {
  const {
    from, to, start, end, back = end.x < start.x, sourceSide, targetSide, corridor = null, corridorY, midX, midY,
  } = params;
  const source = ctx.byId.get(from);
  const target = ctx.byId.get(to);
  const sSide = sourceSide ?? (back ? 'left' : 'right');
  const tSide = targetSide ?? (from === to ? 'top' : (back ? 'right' : 'left'));
  const sourceDir = sideNormals[sSide];
  const targetDir = point(-sideNormals[tSide].x, -sideNormals[tSide].y);
  if (from === to && source) return selfRoute(start, end, source, targetDir);

  const excludeIds = makeExcludePair(from, to);

  if (corridor === 'top' || corridor === 'bottom' || (sSide === tSide && (sSide === 'top' || sSide === 'bottom'))) {
    const dir = corridor ?? sSide;
    const baseY = Number.isFinite(corridorY)
      ? corridorY
      : (dir === 'top'
          ? Math.min(source.y - TITLE_BAND, target.y - TITLE_BAND) - CORRIDOR_MARGIN
          : Math.max(source.y + source.h, target.y + target.h) + CORRIDOR_MARGIN);
    const poly = [start, point(start.x, baseY), point(end.x, baseY), end];
    if (!polylineHitsSpatialIndex(ctx.index, poly, CLEARANCE, { excludeIds })) return makeRoute(poly, 'corridor', targetDir);
  }

  if ((sSide === 'right' && tSide === 'left' && end.x > start.x) ||
      (sSide === 'left' && tSide === 'right' && start.x > end.x)) {
    const candidates = Number.isFinite(midX)
      ? [midX, (start.x + end.x) / 2]
      : [(start.x + end.x) / 2, start.x + (end.x - start.x) * 0.35, start.x + (end.x - start.x) * 0.65];
    for (const x of candidates) {
      const poly = Math.abs(start.y - end.y) < 1 ? [start, end] : [start, point(x, start.y), point(x, end.y), end];
      if (!polylineHitsSpatialIndex(ctx.index, poly, CLEARANCE, { excludeIds })) return makeRoute(poly, 'default', targetDir);
    }
  }

  if ((sSide === 'bottom' && tSide === 'top' && end.y > start.y) ||
      (sSide === 'top' && tSide === 'bottom' && start.y > end.y)) {
    const y = Number.isFinite(midY) ? midY : (start.y + end.y) / 2;
    const poly = Math.abs(start.x - end.x) < 1 ? [start, end] : [start, point(start.x, y), point(end.x, y), end];
    if (!polylineHitsSpatialIndex(ctx.index, poly, CLEARANCE, { excludeIds })) return makeRoute(poly, 'default', targetDir);
  }

  if (source && target) {
    const { top, bottom } = evaluateHorizontalCorridors(source, target, ctx);
    const ordered = bottom.cost <= top.cost ? [bottom, top] : [top, bottom];
    for (const cand of ordered) {
      const leadOut = 20;
      const sx = sSide === 'right' ? start.x + leadOut : sSide === 'left' ? start.x - leadOut : start.x;
      const tx = tSide === 'left' ? end.x - leadOut : tSide === 'right' ? end.x + leadOut : end.x;
      const poly = [start, point(sx, start.y), point(sx, cand.y), point(tx, cand.y), point(tx, end.y), end];
      if (!polylineHitsSpatialIndex(ctx.index, poly, CLEARANCE, { skipFirstId: from, skipLastId: to })) {
        return makeRoute(poly, 'routed', targetDir);
      }
    }
  }

  for (const margin of [10, 6, 3]) {
    const found = orthogonalAStar(start, end, sourceDir, targetDir, ctx.index, from, to, margin);
    if (found) return makeRoute(found, 'routed', targetDir);
  }

  const fallbackMidX = (start.x + end.x) / 2;
  return makeRoute([start, point(fallbackMidX, start.y), point(fallbackMidX, end.y), end], 'fallback', targetDir);
}

export function routeEdge(params) {
  return routeEdgeWithContext(params, buildBoardContext(params.boards));
}

const routingHelpers = {
  lookupAnchorFrom,
  buildPairDirections,
  computeEndpointItem,
  spreadSideBuckets,
  finalizeBucket,
  rebuildAnchorLead,
  previewEdge,
  routeEdgeWithContext,
};

/**
 * 批量路由整个场景的全部连线：
 * - 基于 `@miyoo/schema/layout` 空间网格索引 + 最小二叉堆 A*；
 * - 帧间签名缓存 + 脏边局部增量重算，单板拖动仅重算端点相连及走廊命中边；
 * - `moving: true` 拖动预览帧走 O(deg(v)) 轻量折线快路径。
 */
export function routeAllEdges(boards, edges, resolvedAnchors = null, { moving = false } = {}) {
  if (!edges.length) return [];
  return routeAllEdgesCached(boards, edges, resolvedAnchors, Boolean(moving), routingHelpers);
}
