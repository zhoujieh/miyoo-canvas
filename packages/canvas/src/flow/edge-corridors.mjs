// @ts-check
import { clampValue, point, roundCoord } from './edge-geometry.mjs';
import { edgeSafeSpan } from './edge-anchor-lead.mjs';
import {
  boardBounds,
  DEFAULT_CLEARANCE,
  evaluateHorizontalCorridors,
  evaluateVerticalCorridors,
  findSideGapX,
  firstSegmentHitInSpatialIndex,
  TITLE_BAND,
} from './orthogonal-astar.mjs';

/**
 * 评估不同排之间（上排底边与下排标题顶之间净距 >= DEFAULT_CLEARANCE * 2 + 4）的安全横向走廊。
 * @param {any} source
 * @param {any} target
 * @param {any} ctx
 * @param {{ x1?: number | null, x2?: number | null, elemRect?: any }} [opts]
 * @returns {Array<{ dir: 'inter', y: number, clear: true }>}
 */
export function evaluateInterRowCorridors(source, target, ctx, { x1 = null, x2 = null, elemRect = null } = {}) {
  const upper = source.y + source.h / 2 <= target.y + target.h / 2 ? source : target;
  const lower = upper === source ? target : source;
  const upperBottom = upper.y + upper.h;
  const lowerTitleTop = lower.y - TITLE_BAND;
  if (lowerTitleTop - upperBottom < DEFAULT_CLEARANCE * 2 + 4) return [];

  const sx = x1 ?? (elemRect ? source.x + (elemRect.left + elemRect.right) / 2 : source.x + source.w / 2);
  const tx = x2 ?? (target.x + target.w / 2);
  const minY = upperBottom + DEFAULT_CLEARANCE + 1;
  const maxY = lowerTitleTop - DEFAULT_CLEARANCE - 1;
  const midY = roundCoord((upperBottom + lowerTitleTop) / 2);
  const excludeIds = source.id === target.id ? new Set([source.id]) : new Set([source.id, target.id]);

  const candidates = [midY];
  const seen = new Set();
  for (let i = 0; i < candidates.length && i < 12; i++) {
    const y = roundCoord(candidates[i]);
    if (seen.has(y) || y < minY || y > maxY) continue;
    seen.add(y);
    const hit = firstSegmentHitInSpatialIndex(ctx.index, point(sx, y), point(tx, y), DEFAULT_CLEARANCE, excludeIds);
    if (!hit) return [{ dir: 'inter', y, clear: true }];
    const box = boardBounds(hit, DEFAULT_CLEARANCE);
    candidates.push(box.top - 2, box.bottom + 2);
  }
  return [];
}

/**
 * @param {any} board
 * @param {string} side
 * @param {any} anchorPoint
 */
export function defaultPortCoord(board, side, anchorPoint) {
  if (side === 'top') return point(board.x + board.w * (anchorPoint?.x ?? 0.5), board.y);
  if (side === 'bottom') return point(board.x + board.w * (anchorPoint?.x ?? 0.5), board.y + board.h);
  if (side === 'left') return point(board.x, board.y + board.h * (anchorPoint?.y ?? 0.5));
  return point(board.x + board.w, board.y + board.h * (anchorPoint?.y ?? 0.5));
}

/**
 * @param {any} target
 * @param {string} side
 * @param {number} refCoord
 */
export function clampedTargetPortCoord(target, side, refCoord) {
  const isVertEdge = side === 'left' || side === 'right';
  const { minPos, maxPos } = edgeSafeSpan(target, isVertEdge);
  if (refCoord >= minPos && refCoord <= maxPos) return defaultPortCoord(target, side, null);
  const span = Math.max(0, maxPos - minPos);
  const inset = Math.min(80, span * 0.2);
  const lo = minPos + inset;
  const hi = maxPos - inset;
  const clamped = lo <= hi ? clampValue(refCoord, lo, hi) : (minPos + maxPos) / 2;
  if (side === 'left') return point(target.x, roundCoord(clamped));
  if (side === 'right') return point(target.x + target.w, roundCoord(clamped));
  if (side === 'top') return point(roundCoord(clamped), target.y);
  return point(roundCoord(clamped), target.y + target.h);
}

export function appendVerticalCorridorCandidates(/** @type {any} */ { source, target, ctx, elemRect, getSourceEndpoint, pushCandidate }) {
  for (const dir of /** @type {const} */ (['right', 'left'])) {
    const hSrc = getSourceEndpoint(dir).start;
    const hEnd = clampedTargetPortCoord(target, dir, hSrc.y);
    const refinedH = evaluateVerticalCorridors(source, target, ctx, { y1: hSrc.y, y2: hEnd.y, elemRect })[dir];
    pushCandidate({
      sourceSide: dir, targetSide: dir, corridor: dir, corridorX: refinedH.x,
      routePattern: 'corridor-h', alignedParallel: false, start: hSrc, end: hEnd,
      tiePriority: dir === 'right' ? 18 : 22,
    }, [hSrc, point(refinedH.x, hSrc.y), point(refinedH.x, hEnd.y), hEnd], { skipFirstId: source.id, skipLastId: target.id });
  }
}

export function appendHorizontalCorridorCandidates(/** @type {any} */ { source, target, ctx, back, elemRect, getSourceEndpoint, pushCandidate }) {
  const baseCorridors = evaluateHorizontalCorridors(source, target, ctx, { elemRect });
  const sideToTarget = back ? 'left' : 'right';
  const targetFromSource = back ? 'right' : 'left';
  const targetSideX = targetFromSource === 'left' ? target.x : target.x + target.w;

  for (const dir of /** @type {const} */ (['bottom', 'top'])) {
    const baseY = baseCorridors[dir].y;
    const vSrc = getSourceEndpoint(dir, dir).start;
    const vEnd = defaultPortCoord(target, dir, null);
    const sideExitSrc = getSourceEndpoint(sideToTarget, dir).start;
    const sideEntryTgt = clampedTargetPortCoord(target, targetFromSource, baseY);

    // 4a. 垂直直出直入走廊（bottom->bottom 无标题穿越；top->top 穿越两侧标题带会被强惩罚）
    const refinedV = evaluateHorizontalCorridors(source, target, ctx, { x1: vSrc.x, x2: vEnd.x, elemRect })[dir];
    pushCandidate({
      sourceSide: dir, targetSide: dir, corridor: dir, corridorY: refinedV.y,
      routePattern: 'corridor-v', alignedParallel: false, start: vSrc, end: vEnd,
      outerTurnDir: dir, tiePriority: dir === 'bottom' ? 20 : 40,
    }, [vSrc, point(vSrc.x, refinedV.y), point(vEnd.x, refinedV.y), vEnd], { skipFirstId: source.id, skipLastId: target.id });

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
        outerTurnDir: dir, tiePriority: dir === 'top' ? 25 : 30,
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
        outerTurnDir: dir, tiePriority: 35,
      }, poly, { skipFirstId: source.id, skipLastId: target.id });
    }
    if (gapX2 !== null) {
      const refinedHT = evaluateHorizontalCorridors(source, target, ctx, { x1: vSrc.x, x2: gapX2, elemRect })[dir];
      const poly = [vSrc, point(vSrc.x, refinedHT.y), point(gapX2, refinedHT.y), point(gapX2, sideEntryTgt.y), sideEntryTgt];
      pushCandidate({
        sourceSide: dir, targetSide: targetFromSource, corridor: dir,
        corridorY: refinedHT.y, corridorX2: gapX2,
        routePattern: 'corridor-hybrid-t', alignedParallel: false, start: vSrc, end: sideEntryTgt,
        outerTurnDir: dir, tiePriority: 36,
      }, poly, { skipFirstId: source.id, skipLastId: target.id });
    }
  }

  // 4d. 排间横向走廊（多排斜向跨板、存在水平跨度时走上排底边与下排标题顶之间安全通道）
  const hasHorizSpan = target.x >= source.x + source.w || source.x >= target.x + target.w;
  if (!hasHorizSpan) return;
  const goingDown = source.y + source.h / 2 <= target.y + target.h / 2;
  const interTurnDir = goingDown ? 'bottom' : 'top';
  const interEntryDir = goingDown ? 'top' : 'bottom';
  const interSideSrc = getSourceEndpoint(sideToTarget, interTurnDir).start;
  const interVertSrc = getSourceEndpoint(interTurnDir, interTurnDir).start;
  const interVertEnd = defaultPortCoord(target, interEntryDir, null);
  const interRows = evaluateInterRowCorridors(source, target, ctx, { x1: interSideSrc.x, x2: targetSideX, elemRect });
  for (const row of interRows) {
    const interSideTgt = clampedTargetPortCoord(target, targetFromSource, row.y);
    const gapX1 = findSideGapX(source, sideToTarget, interSideSrc.y, row.y, ctx);
    const gapX2 = findSideGapX(target, targetFromSource, interSideTgt.y, row.y, ctx);
    if (gapX1 !== null && gapX2 !== null) {
      const refined = evaluateInterRowCorridors(source, target, ctx, { x1: gapX1, x2: gapX2, elemRect })[0];
      if (refined) {
        const poly = [interSideSrc, point(gapX1, interSideSrc.y), point(gapX1, refined.y), point(gapX2, refined.y), point(gapX2, interSideTgt.y), interSideTgt];
        pushCandidate({
          sourceSide: sideToTarget, targetSide: targetFromSource, corridor: 'inter',
          corridorY: refined.y, corridorX1: gapX1, corridorX2: gapX2,
          routePattern: 'corridor-side', alignedParallel: false, start: interSideSrc, end: interSideTgt,
          outerTurnDir: interTurnDir, tiePriority: 24,
        }, poly, { skipFirstId: source.id, skipLastId: target.id });
      }
    }
    if (gapX1 !== null) {
      const refined = evaluateInterRowCorridors(source, target, ctx, { x1: gapX1, x2: interVertEnd.x, elemRect })[0];
      if (refined) {
        const poly = [interSideSrc, point(gapX1, interSideSrc.y), point(gapX1, refined.y), point(interVertEnd.x, refined.y), interVertEnd];
        pushCandidate({
          sourceSide: sideToTarget, targetSide: interEntryDir, corridor: 'inter',
          corridorY: refined.y, corridorX1: gapX1,
          routePattern: 'corridor-hybrid-s', alignedParallel: false, start: interSideSrc, end: interVertEnd,
          outerTurnDir: interTurnDir, tiePriority: 26,
        }, poly, { skipFirstId: source.id, skipLastId: target.id });
      }
    }
    if (gapX2 !== null) {
      const refined = evaluateInterRowCorridors(source, target, ctx, { x1: interVertSrc.x, x2: gapX2, elemRect })[0];
      if (refined) {
        const poly = [interVertSrc, point(interVertSrc.x, refined.y), point(gapX2, refined.y), point(gapX2, interSideTgt.y), interSideTgt];
        pushCandidate({
          sourceSide: interTurnDir, targetSide: targetFromSource, corridor: 'inter',
          corridorY: refined.y, corridorX2: gapX2,
          routePattern: 'corridor-hybrid-t', alignedParallel: false, start: interVertSrc, end: interSideTgt,
          outerTurnDir: interTurnDir, tiePriority: 25,
        }, poly, { skipFirstId: source.id, skipLastId: target.id });
      }
    }
  }
}
