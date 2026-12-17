import {
  buildRoundedOrthogonal,
  clampValue,
  point,
  roundCoord,
  sideNormals,
} from './edge-geometry.mjs';

const LEAD_CORNER_RADIUS = 14;
const ANCHOR_SIDES = ['top', 'right', 'bottom', 'left'];
export const anchorSideThreshold = 100;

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

  const clamped = pts.map(p => point(roundCoord(clampValue(p.x, 0, board.w)), roundCoord(clampValue(p.y, 0, board.h))));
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

export function chooseAnchorSide({ elemRect, board, target, preferredSide, back, exitSide, threshold = anchorSideThreshold }) {
  if (ANCHOR_SIDES.includes(preferredSide)) {
    const lead = buildAnchorLead({ elemRect, side: preferredSide, board, back, exitSide });
    return { side: preferredSide, lead, towardSide: preferredSide };
  }
  const ex = board.x + (elemRect.left + elemRect.right) / 2;
  const ey = board.y + (elemRect.top + elemRect.bottom) / 2;
  const tx = target.x + target.w / 2, ty = target.y + target.h / 2;
  const dx = tx - ex, dy = ty - ey;
  const towardSide = (exitSide === 'top' || exitSide === 'bottom')
    ? exitSide
    : (Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : (dy >= 0 ? 'bottom' : 'top'));
  const candidates = ANCHOR_SIDES.map(side => ({ side, lead: buildAnchorLead({ elemRect, side, board, back, exitSide }) }));
  const shortest = candidates.reduce((best, item) => (item.lead.length < best.lead.length ? item : best));
  const preferred = candidates.find(item => item.side === towardSide);
  const chosen = preferred.lead.length <= shortest.lead.length + threshold ? preferred : shortest;
  return { side: chosen.side, lead: chosen.lead, towardSide, candidates };
}
