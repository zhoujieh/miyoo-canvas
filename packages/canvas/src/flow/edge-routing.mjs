// @ts-check
import {
  arrowPathOf,
  buildRoundedOrthogonal,
  point,
  pointAtLength,
  projectPointOntoRoute,
  roundCoord,
  sampleRoutePoints,
  sideNormals,
  simplifyOrthogonal,
} from './edge-geometry.mjs';
import {
  anchorSideThreshold,
  boardElementRect,
  buildAnchorLead,
  buildPairDirections,
  chooseAnchorSide,
  edgeSafeSpan,
  elementSideMidpoint,
  lookupAnchorFrom,
  spreadSideBuckets,
} from './edge-anchor-lead.mjs';
import {
  boardBounds,
  CORRIDOR_MARGIN,
  createBoardSpatialIndex,
  DEFAULT_CLEARANCE,
  evaluateHorizontalCorridors,
  findSideGapX,
  LANE_SPACING,
  orthogonalAStar,
  polylineHitsSpatialIndex,
  segmentHitsSpatialIndex,
  TITLE_BAND,
  TOP_CORRIDOR_MARGIN,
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
  CORRIDOR_MARGIN,
  elementSideMidpoint,
  horizontalChords,
  LANE_SPACING,
  placeEdgeLabel,
  pointAtLength,
  projectPointOntoRoute,
  sampleRoutePoints,
  TOP_CORRIDOR_MARGIN,
};

const CLEARANCE = DEFAULT_CLEARANCE;
const CORNER_RADIUS = 24;
const MIN_L_LEG = 8;
const BEND_COST = 120;

function buildBoardContext(/** @type {any} */ boards, /** @type {any} */ existingIndex = null) {
  const byId = new Map();
  for (let i = 0; i < boards.length; i++) {
    byId.set(boards[i].id, boards[i]);
  }
  const index = existingIndex ?? createBoardSpatialIndex(boards);
  return { boards, byId, index };
}

function makeExcludePair(/** @type {any} */ idA, /** @type {any} */ idB) {
  return idA === idB ? new Set([idA]) : new Set([idA, idB]);
}

function defaultPortCoord(/** @type {any} */ board, /** @type {any} */ side, /** @type {any} */ anchorPoint) {
  if (side === 'top') return point(board.x + board.w * (anchorPoint?.x ?? 0.5), board.y);
  if (side === 'bottom') return point(board.x + board.w * (anchorPoint?.x ?? 0.5), board.y + board.h);
  if (side === 'left') return point(board.x, board.y + board.h * (anchorPoint?.y ?? 0.5));
  return point(board.x + board.w, board.y + board.h * (anchorPoint?.y ?? 0.5));
}

function polylineMetrics(/** @type {any} */ rawPoints) {
  const pts = simplifyOrthogonal(rawPoints);
  let length = 0;
  let bends = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    length += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
    if (i > 0) {
      const dx1 = pts[i].x - pts[i - 1].x;
      const dy1 = pts[i].y - pts[i - 1].y;
      const dx2 = pts[i + 1].x - pts[i].x;
      const dy2 = pts[i + 1].y - pts[i].y;
      const len1 = Math.hypot(dx1, dy1);
      const len2 = Math.hypot(dx2, dy2);
      if (len1 > 1e-4 && len2 > 1e-4) {
        const cross = Math.abs(dx1 * dy2 - dy1 * dx2) / (len1 * len2);
        if (cross > 0.5) bends += 1;
      }
    }
  }
  return { pts, length, bends };
}

function isHorizontalSide(/** @type {any} */ side) {
  return side === 'left' || side === 'right';
}

function isVerticalSide(/** @type {any} */ side) {
  return side === 'top' || side === 'bottom';
}

function buildPatternPolyline(/** @type {any} */ plan, /** @type {any} */ start, /** @type {any} */ end, /** @type {any} */ source, /** @type {any} */ _target = undefined) {
  const pattern = plan.routePattern;
  if (pattern === 'self' && source) {
    const lead = 36;
    const topY = source.y - TITLE_BAND - TOP_CORRIDOR_MARGIN;
    const exit = point(start.x + lead, start.y);
    return [start, exit, point(exit.x, topY), point(end.x, topY), end];
  }
  if (pattern === 'straight-h') {
    if (Math.abs(start.y - end.y) < 1) return [start, end];
    const x = Number.isFinite(plan.midX) ? plan.midX : (start.x + end.x) / 2;
    return [start, point(x, start.y), point(x, end.y), end];
  }
  if (pattern === 'z-h') {
    if (Math.abs(start.y - end.y) < 1) return [start, end];
    const x = Number.isFinite(plan.midX) ? plan.midX : (start.x + end.x) / 2;
    return [start, point(x, start.y), point(x, end.y), end];
  }
  if (pattern === 'straight-v') {
    if (Math.abs(start.x - end.x) < 1) return [start, end];
    const y = Number.isFinite(plan.midY) ? plan.midY : (start.y + end.y) / 2;
    return [start, point(start.x, y), point(end.x, y), end];
  }
  if (pattern === 'z-v') {
    if (Math.abs(start.x - end.x) < 1) return [start, end];
    const y = Number.isFinite(plan.midY) ? plan.midY : (start.y + end.y) / 2;
    return [start, point(start.x, y), point(end.x, y), end];
  }
  if (pattern === 'l-hv') {
    return [start, point(end.x, start.y), end];
  }
  if (pattern === 'l-vh') {
    return [start, point(start.x, end.y), end];
  }
  if (pattern === 'corridor-side' && Number.isFinite(plan.corridorY) && Number.isFinite(plan.corridorX1) && Number.isFinite(plan.corridorX2)) {
    return [start, point(plan.corridorX1, start.y), point(plan.corridorX1, plan.corridorY), point(plan.corridorX2, plan.corridorY), point(plan.corridorX2, end.y), end];
  }
  if (pattern === 'corridor-hybrid-s' && Number.isFinite(plan.corridorY) && Number.isFinite(plan.corridorX1)) {
    return [start, point(plan.corridorX1, start.y), point(plan.corridorX1, plan.corridorY), point(end.x, plan.corridorY), end];
  }
  if (pattern === 'corridor-hybrid-t' && Number.isFinite(plan.corridorY) && Number.isFinite(plan.corridorX2)) {
    return [start, point(start.x, plan.corridorY), point(plan.corridorX2, plan.corridorY), point(plan.corridorX2, end.y), end];
  }
  if (pattern === 'corridor-v' || plan.corridor === 'top' || plan.corridor === 'bottom') {
    const dir = plan.corridor ?? plan.sourceSide;
    const baseY = Number.isFinite(plan.corridorY)
      ? plan.corridorY
      : (dir === 'top'
          ? Math.min(source ? source.y - TITLE_BAND : start.y - TITLE_BAND, end.y - TITLE_BAND) - TOP_CORRIDOR_MARGIN
          : Math.max(source ? source.y + source.h : start.y, end.y) + CORRIDOR_MARGIN);
    return [start, point(start.x, baseY), point(end.x, baseY), end];
  }
  if (isHorizontalSide(plan.sourceSide) && isHorizontalSide(plan.targetSide)) {
    const x = Number.isFinite(plan.midX) ? plan.midX : (start.x + end.x) / 2;
    return Math.abs(start.y - end.y) < 1 ? [start, end] : [start, point(x, start.y), point(x, end.y), end];
  }
  const y = Number.isFinite(plan.midY) ? plan.midY : (start.y + end.y) / 2;
  return Math.abs(start.x - end.x) < 1 ? [start, end] : [start, point(start.x, y), point(end.x, y), end];
}

function titleCrossingPenalty(/** @type {any} */ sourceSide, /** @type {any} */ targetSide, /** @type {any} */ routePattern) {
  // 垂直相邻直连/Z 形正对进入，不与走廊/斜向侧出争夺
  if (routePattern === 'straight-v' || routePattern === 'z-v') return 0;
  let penalty = 0;
  if (sourceSide === 'top') penalty += 1;
  if (targetSide === 'top') penalty += 1;
  return penalty;
}

function inBoardCrossSeverity(/** @type {any} */ exitSide, /** @type {any} */ leadLength, /** @type {any} */ source, /** @type {any} */ hasElemRect) {
  if (!hasElemRect) return 0;
  if (isVerticalSide(exitSide)) {
    return leadLength > Math.max(260, source.h * 0.52) ? 1 : 0;
  }
  return leadLength > Math.max(260, source.w * 0.78) ? 1 : 0;
}

function compareCandidateScores(/** @type {any} */ a, /** @type {any} */ b) {
  if (a.collisions !== b.collisions) return a.collisions - b.collisions;
  if (a.titlePenalty !== b.titlePenalty) return a.titlePenalty - b.titlePenalty;
  if (a.corridorPrefRank !== b.corridorPrefRank) return a.corridorPrefRank - b.corridorPrefRank;
  if (a.inBoardSeverity !== b.inBoardSeverity) return a.inBoardSeverity - b.inBoardSeverity;
  const costA = a.totalBends * BEND_COST + a.totalLength;
  const costB = b.totalBends * BEND_COST + b.totalLength;
  const costDiff = costA - costB;
  if (Math.abs(costDiff) > 1e-2) return costDiff;
  if (a.totalBends !== b.totalBends) return a.totalBends - b.totalBends;
  return a.tieBreak - b.tieBreak;
}

function isValidLShape(/** @type {any} */ sourceSide, /** @type {any} */ targetSide, /** @type {any} */ start, /** @type {any} */ end) {
  if (isHorizontalSide(sourceSide) && isVerticalSide(targetSide)) {
    const hOk = sourceSide === 'right' ? end.x - start.x >= MIN_L_LEG : start.x - end.x >= MIN_L_LEG;
    const vOk = targetSide === 'top' ? end.y - start.y >= MIN_L_LEG : start.y - end.y >= MIN_L_LEG;
    return hOk && vOk ? 'l-hv' : null;
  }
  if (isVerticalSide(sourceSide) && isHorizontalSide(targetSide)) {
    const vOk = sourceSide === 'bottom' ? end.y - start.y >= MIN_L_LEG : start.y - end.y >= MIN_L_LEG;
    const hOk = targetSide === 'left' ? end.x - start.x >= MIN_L_LEG : start.x - end.x >= MIN_L_LEG;
    return vOk && hOk ? 'l-vh' : null;
  }
  return null;
}

/**
 * 单一全链路统一候选评估器：
 * 联合评估 `(elemSide, sourceSide, targetSide, routePattern)`，覆盖：
 * - 水平直连/Z 形、垂直直连/Z 形
 * - 8 种斜向 1 弯 L 形
 * - 上/下走廊：板外间隙侧出侧入 (`corridor-side`)、垂直直出直入 (`corridor-v`)、单侧混合 (`corridor-hybrid-*`)
 */
function selectUnifiedRoutePlan(/** @type {any} */ source, /** @type {any} */ target, /** @type {any} */ ctx, /** @type {any} */ {
  elemRect = null,
  preferredSide = undefined,
  anchorPoint = undefined,
  preferCorridor = null,
  alignParallel = true,
} = {}) {
  if (source.id === target.id) {
    const start = defaultPortCoord(source, 'right', anchorPoint);
    const end = defaultPortCoord(target, 'top', null);
    let side = null;
    let lead = null;
    if (elemRect) {
      const picked = chooseAnchorSide({ elemRect, board: source, target, preferredSide, back: false, exitSide: 'right' });
      side = picked.side;
      lead = picked.lead;
    }
    return {
      sourceSide: 'right',
      targetSide: 'top',
      back: false,
      corridor: 'self',
      corridorY: undefined,
      corridorX1: undefined,
      corridorX2: undefined,
      midX: undefined,
      midY: undefined,
      routePattern: 'self',
      alignedParallel: false,
      start: lead ? point(source.x + lead.end.x, source.y + lead.end.y) : start,
      end,
      side,
      lead,
    };
  }

  const back = target.x + target.w / 2 < source.x + source.w / 2;
  const excludeIds = makeExcludePair(source.id, target.id);
  const horizGap = target.x >= source.x + source.w
    ? target.x - (source.x + source.w)
    : (source.x >= target.x + target.w ? source.x - (target.x + target.w) : -1);
  const vertGap = target.y - TITLE_BAND >= source.y + source.h
    ? target.y - (source.y + source.h)
    : (source.y - TITLE_BAND >= target.y + target.h ? source.y - (target.y + target.h) : -1);
  const yOverlap = Math.min(source.y + source.h, target.y + target.h) - Math.max(source.y, target.y);
  const xOverlap = Math.min(source.x + source.w, target.x + target.w) - Math.max(source.x, target.x);
  const sameHorizBand = horizGap >= 0 && yOverlap > 0;
  const sameVertBand = vertGap >= 0 && xOverlap > 0;
  const isDiagonal = !sameHorizBand && !sameVertBand && horizGap >= 0 && vertGap >= 0;
  const horizAligned = Math.abs((source.y + source.h / 2) - (target.y + target.h / 2)) < 4;

  const leadCache = new Map();
  const getSourceEndpoint = (/** @type {any} */ sSide) => {
    if (leadCache.has(sSide)) return leadCache.get(sSide);
    const sBack = sSide === 'left' || (isVerticalSide(sSide) && back);
    let result;
    if (elemRect) {
      const picked = chooseAnchorSide({ elemRect, board: source, target, preferredSide, back: sBack, exitSide: sSide });
      result = {
        start: point(source.x + picked.lead.end.x, source.y + picked.lead.end.y),
        side: picked.side,
        lead: picked.lead,
      };
    } else {
      result = {
        start: defaultPortCoord(source, sSide, anchorPoint),
        side: null,
        lead: null,
      };
    }
    leadCache.set(sSide, result);
    return result;
  };

  /** @type {any[]} */
  const candidates = [];
  let tieCounter = 0;

  const pushCandidate = (/** @type {any} */ spec, /** @type {any} */ pts, /** @type {any} */ hitOpts = { excludeIds }) => {
    const srcInfo = getSourceEndpoint(spec.sourceSide);
    const { length: outerLen, bends: outerBends } = polylineMetrics(pts);
    const collisions = polylineHitsSpatialIndex(ctx.index, pts, CLEARANCE, hitOpts) ? 1 : 0;
    const titlePenalty = titleCrossingPenalty(spec.sourceSide, spec.targetSide, spec.routePattern);
    const corridorPrefRank = preferCorridor
      ? (spec.corridor === preferCorridor ? 0 : 1)
      : 0;
    const inBoardLength = srcInfo.lead ? srcInfo.lead.length : 0;
    const leadBends = srcInfo.lead ? srcInfo.lead.corners.length : 0;
    const inBoardSeverity = inBoardCrossSeverity(spec.sourceSide, inBoardLength, source, Boolean(elemRect));
    candidates.push({
      ...spec,
      back: isHorizontalSide(spec.sourceSide) ? spec.sourceSide === 'left' : back,
      side: srcInfo.side,
      lead: srcInfo.lead,
      collisions,
      titlePenalty,
      corridorPrefRank,
      inBoardSeverity,
      totalBends: leadBends + outerBends,
      totalLength: inBoardLength + outerLen,
      tieBreak: spec.tiePriority ?? tieCounter++,
    });
  };

  // 1) 水平相邻直连 / Z 形候选
  if (horizGap >= 16 || (horizGap >= 0 && horizAligned)) {
    const sSide = back ? 'left' : 'right';
    const tSide = back ? 'right' : 'left';
    const srcInfo = getSourceEndpoint(sSide);
    const start = srcInfo.start;
    const end = defaultPortCoord(target, tSide, null);
    const canAlign = alignParallel && (() => {
      const { minPos, maxPos } = edgeSafeSpan(target, true);
      if (start.y < minPos || start.y > maxPos) return false;
      return !segmentHitsSpatialIndex(ctx.index, start, point(end.x, start.y), CLEARANCE, excludeIds);
    })();
    if (canAlign) {
      const alignedEnd = point(end.x, start.y);
      pushCandidate({
        sourceSide: sSide, targetSide: tSide, corridor: null,
        routePattern: 'straight-h', alignedParallel: true, start, end: alignedEnd, tiePriority: 0,
      }, [start, alignedEnd], { excludeIds });
    } else if (Math.abs(start.y - end.y) < 1 && !segmentHitsSpatialIndex(ctx.index, start, end, CLEARANCE, excludeIds)) {
      pushCandidate({
        sourceSide: sSide, targetSide: tSide, corridor: null,
        routePattern: 'straight-h', alignedParallel: false, start, end, tiePriority: 0,
      }, [start, end], { excludeIds });
    } else {
      const left = back ? target.x + target.w : source.x + source.w;
      const right = back ? source.x : target.x;
      let chosenMid = roundCoord((left + right) / 2);
      let foundClear = false;
      for (const frac of [0.5, 0.35, 0.65, 0.25, 0.75]) {
        const candX = roundCoord(left + (right - left) * frac);
        const poly = [start, point(candX, start.y), point(candX, end.y), end];
        if (!polylineHitsSpatialIndex(ctx.index, poly, CLEARANCE, { excludeIds })) {
          chosenMid = candX;
          foundClear = true;
          break;
        }
      }
      if (foundClear || horizGap >= 16) {
        pushCandidate({
          sourceSide: sSide, targetSide: tSide, corridor: null,
          routePattern: 'z-h', midX: chosenMid, alignedParallel: false, start, end, tiePriority: 5,
        }, [start, point(chosenMid, start.y), point(chosenMid, end.y), end], { excludeIds });
      }
    }
  }

  // 2) 垂直相邻直连 / Z 形候选
  if (sameVertBand) {
    const below = target.y - TITLE_BAND >= source.y + source.h;
    const sSide = below ? 'bottom' : 'top';
    const tSide = below ? 'top' : 'bottom';
    const srcInfo = getSourceEndpoint(sSide);
    const start = srcInfo.start;
    const end = defaultPortCoord(target, tSide, null);
    const canAlign = alignParallel && (() => {
      const { minPos, maxPos } = edgeSafeSpan(target, false);
      if (start.x < minPos || start.x > maxPos) return false;
      return !segmentHitsSpatialIndex(ctx.index, start, point(start.x, end.y), CLEARANCE, excludeIds);
    })();
    if (canAlign) {
      const alignedEnd = point(start.x, end.y);
      pushCandidate({
        sourceSide: sSide, targetSide: tSide, corridor: null,
        routePattern: 'straight-v', alignedParallel: true, start, end: alignedEnd, tiePriority: 1,
      }, [start, alignedEnd], { excludeIds });
    } else if (Math.abs(start.x - end.x) < 1 && !segmentHitsSpatialIndex(ctx.index, start, end, CLEARANCE, excludeIds)) {
      pushCandidate({
        sourceSide: sSide, targetSide: tSide, corridor: null,
        routePattern: 'straight-v', alignedParallel: false, start, end, tiePriority: 1,
      }, [start, end], { excludeIds });
    } else {
      const midY = roundCoord(((below ? source.y + source.h : target.y + target.h) + (below ? target.y : source.y)) / 2);
      pushCandidate({
        sourceSide: sSide, targetSide: tSide, corridor: null,
        routePattern: 'z-v', midY, alignedParallel: false, start, end, tiePriority: 6,
      }, [start, point(start.x, midY), point(end.x, midY), end], { excludeIds });
    }
  }

  // 3) 斜向 4 象限全部 8 种 1 弯 L 形候选（仅当两板不在同行或同列正对带内）
  if (isDiagonal) {
    const lPairs = [
      ['bottom', 'left'],
      ['bottom', 'right'],
      ['right', 'bottom'],
      ['left', 'bottom'],
      ['right', 'top'],
      ['left', 'top'],
      ['top', 'left'],
      ['top', 'right'],
    ];
    for (const [sSide, tSide] of lPairs) {
      const srcInfo = getSourceEndpoint(sSide);
      const start = srcInfo.start;
      const end = defaultPortCoord(target, tSide, null);
      const pattern = isValidLShape(sSide, tSide, start, end);
      if (!pattern) continue;
      const mid = pattern === 'l-hv' ? point(end.x, start.y) : point(start.x, end.y);
      pushCandidate({
        sourceSide: sSide, targetSide: tSide, corridor: null,
        routePattern: pattern, alignedParallel: false, start, end, tiePriority: 10,
      }, [start, mid, end], { skipFirstId: source.id, skipLastId: target.id });
    }
  }

  // 4) 跨板绕行走廊候选（top / bottom：side->corridor->side、vertical->corridor->vertical、hybrid）
  const baseCorridors = evaluateHorizontalCorridors(source, target, ctx, { elemRect });
  const sideToTarget = back ? 'left' : 'right';
  const targetFromSource = back ? 'right' : 'left';
  const sideExitSrc = getSourceEndpoint(sideToTarget).start;
  const sideEntryTgt = defaultPortCoord(target, targetFromSource, null);

  for (const dir of /** @type {const} */ (['bottom', 'top'])) {
    const baseY = baseCorridors[dir].y;
    const vSrc = getSourceEndpoint(dir).start;
    const vEnd = defaultPortCoord(target, dir, null);

    // 4a. 垂直直出直入走廊（bottom->bottom 无标题穿越；top->top 穿越两侧标题带会被强惩罚）
    const refinedV = evaluateHorizontalCorridors(source, target, ctx, { x1: vSrc.x, x2: vEnd.x, elemRect })[dir];
    pushCandidate({
      sourceSide: dir, targetSide: dir, corridor: dir, corridorY: refinedV.y,
      routePattern: 'corridor-v', alignedParallel: false, start: vSrc, end: vEnd,
      tiePriority: dir === 'bottom' ? 20 : 40,
    }, [vSrc, point(vSrc.x, refinedV.y), point(vEnd.x, refinedV.y), vEnd], { excludeIds });

    // 4b. 侧出间隙爬升 -> 上/下走廊 -> 间隙下探 -> 侧入目标（零标题带穿越！）
    const gapX1 = findSideGapX(source, sideToTarget, sideExitSrc.y, baseY, ctx);
    const gapX2 = findSideGapX(target, targetFromSource, sideEntryTgt.y, baseY, ctx);
    if (gapX1 !== null && gapX2 !== null) {
      const refinedS = evaluateHorizontalCorridors(source, target, ctx, { x1: gapX1, x2: gapX2, elemRect })[dir];
      const poly = [
        sideExitSrc,
        point(gapX1, sideExitSrc.y),
        point(gapX1, refinedS.y),
        point(gapX2, refinedS.y),
        point(gapX2, sideEntryTgt.y),
        sideEntryTgt,
      ];
      pushCandidate({
        sourceSide: sideToTarget, targetSide: targetFromSource, corridor: dir,
        corridorY: refinedS.y, corridorX1: gapX1, corridorX2: gapX2,
        routePattern: 'corridor-side', alignedParallel: false, start: sideExitSrc, end: sideEntryTgt,
        tiePriority: dir === 'top' ? 25 : 30,
      }, poly, { skipFirstId: source.id, skipLastId: target.id });
    }

    // 4c. 混合走廊：一端侧出/侧入避标题，另一端直出/直入（单侧间隙受阻时兜底）
    if (gapX1 !== null) {
      const refinedHS = evaluateHorizontalCorridors(source, target, ctx, { x1: gapX1, x2: vEnd.x, elemRect })[dir];
      const poly = [sideExitSrc, point(gapX1, sideExitSrc.y), point(gapX1, refinedHS.y), point(vEnd.x, refinedHS.y), vEnd];
      pushCandidate({
        sourceSide: sideToTarget, targetSide: dir, corridor: dir,
        corridorY: refinedHS.y, corridorX1: gapX1,
        routePattern: 'corridor-hybrid-s', alignedParallel: false, start: sideExitSrc, end: vEnd,
        tiePriority: 35,
      }, poly, { skipFirstId: source.id, skipLastId: target.id });
    }
    if (gapX2 !== null) {
      const refinedHT = evaluateHorizontalCorridors(source, target, ctx, { x1: vSrc.x, x2: gapX2, elemRect })[dir];
      const poly = [vSrc, point(vSrc.x, refinedHT.y), point(gapX2, refinedHT.y), point(gapX2, sideEntryTgt.y), sideEntryTgt];
      pushCandidate({
        sourceSide: dir, targetSide: targetFromSource, corridor: dir,
        corridorY: refinedHT.y, corridorX2: gapX2,
        routePattern: 'corridor-hybrid-t', alignedParallel: false, start: vSrc, end: sideEntryTgt,
        tiePriority: 36,
      }, poly, { skipFirstId: source.id, skipLastId: target.id });
    }
  }

  candidates.sort(compareCandidateScores);
  return candidates[0];
}

export function edgeEndpoints(/** @type {any} */ source, /** @type {any} */ target, /** @type {any} */ anchor, /** @type {any} */ boards = null) {
  const list = boards ?? (source.id === target.id ? [source] : [source, target]);
  const ctx = buildBoardContext(list);
  const plan = selectUnifiedRoutePlan(source, target, ctx, { anchorPoint: anchor });
  return {
    back: plan.back,
    sourceSide: plan.sourceSide,
    targetSide: plan.targetSide,
    corridor: plan.corridor,
    corridorY: plan.corridorY,
    corridorX1: plan.corridorX1,
    corridorX2: plan.corridorX2,
    routePattern: plan.routePattern,
    start: plan.start,
    end: plan.end,
  };
}

function computeEndpointItem(/** @type {any} */ edge, /** @type {any} */ idx, /** @type {any} */ source, /** @type {any} */ target, /** @type {any} */ ctx, /** @type {any} */ resolvedAnchors, /** @type {any} */ { alignParallel, pairDirections, pairCorridorUsed }) {
  const elemRect = boardElementRect(source, lookupAnchorFrom(resolvedAnchors, edge.id));
  const pairKey = edge.from < edge.to ? `${edge.from}|${edge.to}` : `${edge.to}|${edge.from}`;
  const isBidirectional = (pairDirections.get(pairKey)?.size ?? 0) > 1;
  let preferCorridor = null;
  if (isBidirectional && pairCorridorUsed.has(pairKey)) {
    preferCorridor = pairCorridorUsed.get(pairKey) === 'top' ? 'bottom' : 'top';
  }

  const plan = selectUnifiedRoutePlan(source, target, ctx, {
    elemRect,
    preferredSide: edge.anchor?.side,
    anchorPoint: edge.anchor?.point,
    preferCorridor,
    alignParallel,
  });
  if (isBidirectional && (plan.corridor === 'top' || plan.corridor === 'bottom') && !pairCorridorUsed.has(pairKey)) {
    pairCorridorUsed.set(pairKey, plan.corridor);
  }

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
    corridorX1: plan.corridorX1,
    corridorX2: plan.corridorX2,
    midX: plan.midX,
    midY: plan.midY,
    routePattern: plan.routePattern,
    isBidirectional,
    biBias,
    alignedParallel: Boolean(plan.alignedParallel),
    start: plan.start,
    end: plan.end,
    elemRect,
    side: plan.side,
    lead: plan.lead,
  };
}

function rebuildAnchorLead(/** @type {any} */ endpoint) {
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

export function allocateEdgeEndpoints(/** @type {any} */ boards, /** @type {any} */ edges, /** @type {any} */ resolvedAnchors = null, /** @type {any} */ { alignParallel = true } = {}) {
  const ctx = buildBoardContext(boards);
  const pairDirections = buildPairDirections(edges);
  const pairCorridorUsed = new Map();
  const endpoints = edges.map((/** @type {any} */ edge, /** @type {any} */ idx) => computeEndpointItem(
    edge, idx, ctx.byId.get(edge.from), ctx.byId.get(edge.to),
    ctx, resolvedAnchors, { alignParallel, pairDirections, pairCorridorUsed },
  ));
  spreadSideBuckets(endpoints, rebuildAnchorLead);
  return endpoints;
}

function makeRoute(/** @type {any} */ polyline, /** @type {any} */ mode, /** @type {any} */ targetDir, /** @type {any} */ radius = CORNER_RADIUS) {
  const geom = buildRoundedOrthogonal(polyline, radius, { fallbackDirection: targetDir });
  const midpoint = pointAtLength(geom, geom.length / 2);
  return { ...geom, mode, midpoint };
}

/**
 * 拖动画板时的轻量正交折线预览（O(1)，与静态路由共用同一套选边与 pattern 构线逻辑）。
 */
export function previewEdge(/** @type {any} */ params) {
  const {
    from, to, edge, start, end, source, target, back,
    sourceSide, targetSide, corridor, corridorY, corridorX1, corridorX2,
    midX, midY, routePattern,
  } = params;
  const fromId = from ?? edge?.from ?? source?.id;
  const toId = to ?? edge?.to ?? target?.id;
  const isSelf = Boolean(fromId && toId && fromId === toId);
  const sSide = sourceSide ?? (back ? 'left' : 'right');
  const tSide = targetSide ?? (isSelf ? 'top' : (back ? 'right' : 'left'));
  const targetDir = point(-sideNormals[tSide].x, -sideNormals[tSide].y);
  const plan = {
    sourceSide: sSide,
    targetSide: tSide,
    corridor: isSelf ? 'self' : (corridor ?? null),
    corridorY,
    corridorX1,
    corridorX2,
    midX,
    midY,
    routePattern: isSelf ? 'self' : routePattern,
  };
  const poly = buildPatternPolyline(plan, start, end, source, target);
  return makeRoute(poly, 'preview', targetDir);
}

function routeEdgeWithContext(/** @type {any} */ params, /** @type {any} */ ctx) {
  const {
    from, to, start, end, back = end.x < start.x,
    sourceSide, targetSide, corridor = null, corridorY, corridorX1, corridorX2,
    midX, midY, routePattern,
  } = params;
  const source = ctx.byId.get(from);
  const target = ctx.byId.get(to);
  const sSide = sourceSide ?? (back ? 'left' : 'right');
  const tSide = targetSide ?? (from === to ? 'top' : (back ? 'right' : 'left'));
  const sourceDir = sideNormals[sSide];
  const targetDir = point(-sideNormals[tSide].x, -sideNormals[tSide].y);
  if (from === to && source) {
    return makeRoute(buildPatternPolyline({ routePattern: 'self' }, start, end, source, target), 'self', targetDir);
  }

  const excludeIds = makeExcludePair(from, to);

  // 1) 优先按统一选型确定的 routePattern 构建并校验零碰撞
  if (routePattern && routePattern !== 'self') {
    const poly = buildPatternPolyline(
      { sourceSide: sSide, targetSide: tSide, corridor, corridorY, corridorX1, corridorX2, midX, midY, routePattern },
      start, end, source, target,
    );
    const hitOpts = (routePattern === 'corridor-side' || routePattern === 'corridor-hybrid-s' ||
      routePattern === 'corridor-hybrid-t' || routePattern === 'l-hv' || routePattern === 'l-vh')
      ? { skipFirstId: from, skipLastId: to }
      : { excludeIds };
    if (!polylineHitsSpatialIndex(ctx.index, poly, CLEARANCE, hitOpts)) {
      const mode = corridor === 'top' || corridor === 'bottom' ? 'corridor' : 'default';
      return makeRoute(poly, mode, targetDir);
    }
  }

  // 2) 直接调用 routeEdge（未传 routePattern）或端口分散后重新校验常用结构化模式
  if (corridor === 'top' || corridor === 'bottom' || (sSide === tSide && isVerticalSide(sSide))) {
    const dir = corridor ?? sSide;
    const baseY = Number.isFinite(corridorY)
      ? corridorY
      : (dir === 'top'
          ? Math.min(source.y - TITLE_BAND, target.y - TITLE_BAND) - TOP_CORRIDOR_MARGIN
          : Math.max(source.y + source.h, target.y + target.h) + CORRIDOR_MARGIN);
    if (isHorizontalSide(sSide) && isHorizontalSide(tSide) && source && target) {
      const gx1 = Number.isFinite(corridorX1) ? corridorX1 : findSideGapX(source, sSide, start.y, baseY, ctx);
      const gx2 = Number.isFinite(corridorX2) ? corridorX2 : findSideGapX(target, tSide, end.y, baseY, ctx);
      if (gx1 !== null && gx2 !== null) {
        const poly = [start, point(gx1, start.y), point(gx1, baseY), point(gx2, baseY), point(gx2, end.y), end];
        if (!polylineHitsSpatialIndex(ctx.index, poly, CLEARANCE, { skipFirstId: from, skipLastId: to })) {
          return makeRoute(poly, 'corridor', targetDir);
        }
      }
    }
    const poly = [start, point(start.x, baseY), point(end.x, baseY), end];
    if (!polylineHitsSpatialIndex(ctx.index, poly, CLEARANCE, { excludeIds })) {
      return makeRoute(poly, 'corridor', targetDir);
    }
  }

  const lPattern = isValidLShape(sSide, tSide, start, end);
  if (lPattern) {
    const mid = lPattern === 'l-hv' ? point(end.x, start.y) : point(start.x, end.y);
    const poly = [start, mid, end];
    if (!polylineHitsSpatialIndex(ctx.index, poly, CLEARANCE, { skipFirstId: from, skipLastId: to })) {
      return makeRoute(poly, 'default', targetDir);
    }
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

  // 3) 走廊备选兜底（先 bottom 再 top，均优先从板外间隙进出）
  if (source && target) {
    const { top, bottom } = evaluateHorizontalCorridors(source, target, ctx);
    for (const cand of [bottom, top]) {
      const gx1 = isHorizontalSide(sSide) ? findSideGapX(source, sSide, start.y, cand.y, ctx) : start.x;
      const gx2 = isHorizontalSide(tSide) ? findSideGapX(target, tSide, end.y, cand.y, ctx) : end.x;
      if (gx1 === null || gx2 === null) continue;
      const poly = [start, point(gx1, start.y), point(gx1, cand.y), point(gx2, cand.y), point(gx2, end.y), end];
      if (!polylineHitsSpatialIndex(ctx.index, poly, CLEARANCE, { skipFirstId: from, skipLastId: to })) {
        return makeRoute(poly, 'routed', targetDir);
      }
    }
  }

  // 4) 高密度多障碍正交 Hanan 网格 A* 兜底
  for (const margin of [10, 6, 3]) {
    const leadOptions = margin <= 6 ? [20, 12] : [20];
    for (const leadOut of leadOptions) {
      const found = orthogonalAStar(start, end, sourceDir, targetDir, ctx.index, from, to, margin, { leadOut });
      if (found) return makeRoute(found, 'routed', targetDir);
    }
  }

  const fallbackMidX = (start.x + end.x) / 2;
  return makeRoute([start, point(fallbackMidX, start.y), point(fallbackMidX, end.y), end], 'fallback', targetDir);
}

export function routeEdge(/** @type {any} */ params) {
  return routeEdgeWithContext(params, buildBoardContext(params.boards));
}

const routingHelpers = {
  computeEndpointItem,
  rebuildAnchorLead,
  previewEdge,
  routeEdgeWithContext,
};

/**
 * 批量路由整个场景的全部连线：
 * - 单一全链路统一候选评估模型（元素出线 + 板内引线 + 板外正交路由 + 目标入口）；
 * - 基于 `@miyoo/schema/layout` 空间网格索引 + 最小二叉堆 A*；
 * - 帧间签名缓存 + 脏边局部增量重算，`moving: true` 与静止态共用选边/走廊/分道确保松手不跳变。
 */
export function routeAllEdges(/** @type {any} */ boards, /** @type {any} */ edges, /** @type {any} */ resolvedAnchors = null, /** @type {any} */ { moving = false } = {}) {
  if (!edges.length) return [];
  return routeAllEdgesCached(boards, edges, resolvedAnchors, Boolean(moving), routingHelpers);
}
