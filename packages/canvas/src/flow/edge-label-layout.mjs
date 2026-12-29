// @ts-check
import {
  boxNearCorner,
  buildLabelDistanceCandidates,
  clampValue,
  point,
  pointAtLength,
} from './edge-geometry.mjs';

/**
 * @typedef {import('./edge-geometry.mjs').Box2D} Box2D
 * @typedef {import('./edge-geometry.mjs').Point2D} Point2D
 * @typedef {import('./edge-geometry.mjs').RoundedRoute} RoundedRoute
 */

/** @param {Box2D} a @param {Box2D} b */
const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
/** @param {Box2D} a @param {Box2D} b */
const contains = (a, b) => a.left <= b.left && a.right >= b.right && a.top <= b.top && a.bottom >= b.bottom;

/**
 * @param {RoundedRoute} route
 * @param {number} [length]
 */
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
 * @param {RoundedRoute} route
 * @param {{ width: number, collisionWidth?: number, height: number, allowOffset?: boolean }} size
 * @param {Box2D[]} obstacles
 * @param {Box2D[]} occupied
 * @param {{ labelPosition?: number | null }} [options]
 */
export function placeEdgeLabel(route, { width, collisionWidth = width, height, allowOffset = true }, obstacles, occupied, options = {}) {
  /** @param {Point2D} pt @returns {Box2D} */
  const boxAt = ({ x, y }) => ({
    left: x - collisionWidth / 2,
    right: x + collisionWidth / 2,
    top: y - height / 2,
    bottom: y + height / 2,
  });

  if (typeof options.labelPosition === 'number' && Number.isFinite(options.labelPosition)) {
    const t = clampValue(options.labelPosition, 0, 1);
    const center = pointAtLength(route, t * route.length);
    const fit = { center, box: boxAt(center), t };
    return { rest: fit, active: fit };
  }

  const total = route.length;
  const { preferred, fallback } = buildLabelDistanceCandidates(route, { collisionWidth, height });
  const stepY = height + 6;
  const offsets = allowOffset ? [0, -stepY, stepY, -2 * stepY, 2 * stepY] : [0];
  /** @type {{ center: Point2D, box: Box2D, t: number } | null} */
  let active = null;

  /** @type {Array<[boolean, number[]]>} */
  const passes = [[true, preferred], [false, fallback]];
  for (const [isPreferred, distList] of passes) {
    if (!distList.length) continue;
    for (const shift of offsets) {
      for (const dist of distList) {
        const base = pointAtLength(route, dist);
        const center = point(base.x, base.y + shift);
        const box = boxAt(center);
        if (isPreferred && shift !== 0 && boxNearCorner(box, route.corners)) continue;
        if (obstacles.some((/** @type {any} */ obstacle) => overlaps(box, obstacle))) continue;
        const fit = { center, box, t: total > 0 ? clampValue(dist / total, 0, 1) : 0.5 };
        if (!occupied.some((/** @type {any} */ other) => overlaps(box, other))) return { rest: fit, active: fit };
        if (!active && !occupied.some((/** @type {any} */ other) => contains(other, box) || contains(box, other))) active = fit;
      }
    }
  }
  return { rest: null, active };
}
