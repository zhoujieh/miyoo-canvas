// @ts-check
/**
 * @typedef {{ x: number, y: number }} Point2D
 * @typedef {{ kind: 'line', from: Point2D, to: Point2D, length: number, startDist: number, endDist: number }} LinePrimitive
 * @typedef {{ kind: 'arc', from: Point2D, to: Point2D, corner: Point2D, center: Point2D, radius: number, startAngle: number, deltaAngle: number, sweep: number, length: number, startDist: number, endDist: number }} ArcPrimitive
 * @typedef {LinePrimitive | ArcPrimitive} RoutePrimitive
 * @typedef {{ corner: Point2D, radius: number }} RouteCorner
 * @typedef {{ path: string, primitives: RoutePrimitive[], corners: RouteCorner[], polyline: Point2D[], start: Point2D, end: Point2D, length: number, direction: Point2D }} RoundedRoute
 * @typedef {{ left: number, right: number, top: number, bottom: number }} Box2D
 */
const EPS = 1e-4;

/** @param {number} x @param {number} y @returns {Point2D} */
export const point = (x, y) => ({ x, y });
/** @param {Point2D} a @param {Point2D} b */
export const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
/** @param {Point2D} p @param {Point2D} v @param {number} amount */
export const offset = (p, v, amount) => point(p.x + v.x * amount, p.y + v.y * amount);
/** @param {number} value @param {number} low @param {number} high */
export const clampValue = (value, low, high) => Math.max(low, Math.min(high, value));
/** @param {number} value */
export const roundCoord = value => Math.round(value * 100) / 100;

/** @type {Readonly<Record<string, Point2D>>} */
export const sideNormals = Object.freeze({
  top: point(0, -1),
  right: point(1, 0),
  bottom: point(0, 1),
  left: point(-1, 0),
});

/** @param {Point2D} a @param {Point2D} b */
export function unit(a, b) {
  const length = distance(a, b);
  return length > EPS ? point((b.x - a.x) / length, (b.y - a.y) / length) : point(1, 0);
}

/**
 * 清理折线中的零长度点与共线中间点，保留所有有效拐点。
 * @param {Point2D[] | null | undefined} rawPoints
 * @returns {Point2D[]}
 */
export function simplifyOrthogonal(rawPoints) {
  /** @type {Point2D[]} */
  const cleaned = [];
  for (const pt of rawPoints ?? []) {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    const prev = cleaned.at(-1);
    if (prev && distance(prev, pt) < EPS) continue;
    cleaned.push(point(roundCoord(pt.x), roundCoord(pt.y)));
  }
  if (cleaned.length <= 2) return cleaned;
  const out = [cleaned[0]];
  for (let i = 1; i < cleaned.length - 1; i++) {
    const prev = /** @type {Point2D} */ (out.at(-1));
    const curr = cleaned[i];
    const next = cleaned[i + 1];
    const dx1 = curr.x - prev.x, dy1 = curr.y - prev.y;
    const dx2 = next.x - curr.x, dy2 = next.y - curr.y;
    const cross = dx1 * dy2 - dy1 * dx2;
    const dot = dx1 * dx2 + dy1 * dy2;
    // 同向共线点直接折叠；反向折返保留避免吞掉必要回折。
    if (Math.abs(cross) < 1e-2 && dot > 0) continue;
    out.push(curr);
  }
  const last = /** @type {Point2D} */ (cleaned.at(-1));
  if (distance(/** @type {Point2D} */ (out.at(-1)), last) >= EPS || out.length === 1) out.push(last);
  return out;
}

/**
 * 将正交折线转为带自适应圆角的几何基元与 SVG 路径。
 * 每个拐角的圆角半径按相邻直线段可用长度自动封顶，避免窄缝内打结变形。
 * @param {Point2D[] | null | undefined} rawPoints
 * @param {number} [maxRadius]
 * @param {{ fallbackDirection?: Point2D }} [options]
 * @returns {RoundedRoute}
 */
export function buildRoundedOrthogonal(rawPoints, maxRadius = 24, { fallbackDirection = point(1, 0) } = {}) {
  const polyline = simplifyOrthogonal(rawPoints);
  if (polyline.length === 0) {
    const zero = point(0, 0);
    return {
      path: 'M 0 0',
      primitives: [],
      corners: [],
      polyline: [zero],
      start: zero,
      end: zero,
      length: 0,
      direction: fallbackDirection,
    };
  }
  if (polyline.length === 1) {
    const p = polyline[0];
    return {
      path: `M ${p.x} ${p.y}`,
      primitives: [],
      corners: [],
      polyline,
      start: p,
      end: p,
      length: 0,
      direction: fallbackDirection,
    };
  }

  const segCount = polyline.length - 1;
  /** @type {number[]} */
  const segLengths = [];
  for (let i = 0; i < segCount; i++) {
    segLengths.push(distance(polyline[i], polyline[i + 1]));
  }

  // 每段对相邻拐点的最大可用贡献：两端皆为拐点时各占一半，首尾段保留至少 2px 直段确保端口切线垂直。
  /** @type {number[]} */
  const radii = new Array(polyline.length).fill(0);
  /** @type {RouteCorner[]} */
  const corners = [];
  for (let i = 1; i < polyline.length - 1; i++) {
    const prev = polyline[i - 1], curr = polyline[i], next = polyline[i + 1];
    const uIn = unit(prev, curr);
    const uOut = unit(curr, next);
    const cross = uIn.x * uOut.y - uIn.y * uOut.x;
    if (Math.abs(cross) < 0.5) continue; // 非正交转折不强加圆弧
    const prevCap = i === 1 ? Math.max(0, segLengths[0] - 2) : segLengths[i - 1] / 2;
    const nextCap = i === polyline.length - 2 ? Math.max(0, segLengths[segCount - 1] - 2) : segLengths[i] / 2;
    const r = roundCoord(Math.min(maxRadius, prevCap, nextCap));
    if (r >= 0.5) {
      radii[i] = r;
      corners.push({ corner: curr, radius: r });
    }
  }

  /** @type {RoutePrimitive[]} */
  const primitives = [];
  let cursor = polyline[0];
  let totalLength = 0;
  let path = `M ${cursor.x} ${cursor.y}`;

  /** @param {Point2D} to */
  const pushLine = to => {
    const len = distance(cursor, to);
    if (len < EPS) return;
    primitives.push({
      kind: 'line',
      from: cursor,
      to,
      length: len,
      startDist: totalLength,
      endDist: totalLength + len,
    });
    totalLength += len;
    path += ` L ${roundCoord(to.x)} ${roundCoord(to.y)}`;
    cursor = to;
  };

  for (let i = 1; i < polyline.length - 1; i++) {
    const prev = polyline[i - 1], curr = polyline[i], next = polyline[i + 1];
    const r = radii[i];
    if (r < 0.5) {
      pushLine(curr);
      continue;
    }
    const uIn = unit(prev, curr);
    const uOut = unit(curr, next);
    const arcStart = point(roundCoord(curr.x - uIn.x * r), roundCoord(curr.y - uIn.y * r));
    const arcEnd = point(roundCoord(curr.x + uOut.x * r), roundCoord(curr.y + uOut.y * r));
    pushLine(arcStart);

    const cross = uIn.x * uOut.y - uIn.y * uOut.x;
    const sweep = cross > 0 ? 1 : 0;
    // 四分之一圆心 = arcStart + uOut * r
    const center = point(roundCoord(arcStart.x + uOut.x * r), roundCoord(arcStart.y + uOut.y * r));
    const startAngle = Math.atan2(arcStart.y - center.y, arcStart.x - center.x);
    const deltaAngle = sweep === 1 ? Math.PI / 2 : -Math.PI / 2;
    const arcLen = (Math.PI / 2) * r;
    primitives.push({
      kind: 'arc',
      from: arcStart,
      to: arcEnd,
      corner: curr,
      center,
      radius: r,
      startAngle,
      deltaAngle,
      sweep,
      length: arcLen,
      startDist: totalLength,
      endDist: totalLength + arcLen,
    });
    totalLength += arcLen;
    path += ` A ${r} ${r} 0 0 ${sweep} ${arcEnd.x} ${arcEnd.y}`;
    cursor = arcEnd;
  }

  const lastPt = /** @type {Point2D} */ (polyline.at(-1));
  pushLine(lastPt);

  const lastSegStart = /** @type {Point2D} */ (polyline.at(-2));
  const lastSegEnd = lastPt;
  const direction = distance(lastSegStart, lastSegEnd) > EPS
    ? unit(lastSegStart, lastSegEnd)
    : fallbackDirection;

  return {
    path,
    primitives,
    corners,
    polyline,
    start: polyline[0],
    end: lastPt,
    length: totalLength,
    direction,
  };
}

/**
 * 沿正交圆角路径精确求指定弧长处的坐标点。
 * @param {RoundedRoute | null | undefined} route
 * @param {number} targetDist
 * @returns {Point2D}
 */
export function pointAtLength(route, targetDist) {
  const primitives = route?.primitives;
  if (!route || !primitives?.length) return route?.start ?? point(0, 0);
  const s = clampValue(targetDist, 0, route.length);
  for (const prim of primitives) {
    if (s <= prim.endDist + EPS || prim === primitives.at(-1)) {
      const local = clampValue(s - prim.startDist, 0, prim.length);
      const t = prim.length > EPS ? local / prim.length : 0;
      if (prim.kind === 'line') {
        return point(
          prim.from.x + (prim.to.x - prim.from.x) * t,
          prim.from.y + (prim.to.y - prim.from.y) * t,
        );
      }
      const angle = prim.startAngle + prim.deltaAngle * t;
      return point(
        prim.center.x + Math.cos(angle) * prim.radius,
        prim.center.y + Math.sin(angle) * prim.radius,
      );
    }
  }
  return route.end;
}

/**
 * 将任意世界坐标点正交投影到整条路径上，返回最近点与归一化弧长比例 t ∈ [0, 1]。
 * @param {RoundedRoute | null | undefined} route
 * @param {Point2D | null | undefined} target
 */
export function projectPointOntoRoute(route, target) {
  const primitives = route?.primitives;
  if (!route || !primitives?.length || !target) {
    const fallback = route?.start ?? point(0, 0);
    return { t: 0, distAlong: 0, point: fallback, distance: target ? distance(fallback, target) : 0 };
  }
  let best = { t: 0, distAlong: 0, point: route.start, distance: Infinity };

  for (const prim of primitives) {
    let candidatePoint;
    let localDist;
    if (prim.kind === 'line') {
      const dx = prim.to.x - prim.from.x;
      const dy = prim.to.y - prim.from.y;
      const lenSq = dx * dx + dy * dy;
      const frac = lenSq > EPS ? clampValue(((target.x - prim.from.x) * dx + (target.y - prim.from.y) * dy) / lenSq, 0, 1) : 0;
      candidatePoint = point(prim.from.x + dx * frac, prim.from.y + dy * frac);
      localDist = frac * prim.length;
    } else {
      const rawAngle = Math.atan2(target.y - prim.center.y, target.x - prim.center.x);
      let delta = rawAngle - prim.startAngle;
      while (delta <= -Math.PI) delta += Math.PI * 2;
      while (delta > Math.PI) delta -= Math.PI * 2;
      const frac = prim.deltaAngle > 0
        ? clampValue(delta / prim.deltaAngle, 0, 1)
        : clampValue(delta / prim.deltaAngle, 0, 1);
      // 角度落在背向象限时，比较两端点距离更可靠
      const clampedAngle = prim.startAngle + prim.deltaAngle * frac;
      const onArc = point(
        prim.center.x + Math.cos(clampedAngle) * prim.radius,
        prim.center.y + Math.sin(clampedAngle) * prim.radius,
      );
      const dArc = distance(onArc, target);
      const dStart = distance(prim.from, target);
      const dEnd = distance(prim.to, target);
      if (dStart <= dArc && dStart <= dEnd) {
        candidatePoint = prim.from;
        localDist = 0;
      } else if (dEnd <= dArc) {
        candidatePoint = prim.to;
        localDist = prim.length;
      } else {
        candidatePoint = onArc;
        localDist = frac * prim.length;
      }
    }
    const dist = distance(candidatePoint, target);
    if (dist < best.distance) {
      const distAlong = prim.startDist + localDist;
      best = {
        t: route.length > EPS ? clampValue(distAlong / route.length, 0, 1) : 0,
        distAlong,
        point: candidatePoint,
        distance: dist,
      };
    }
  }
  return best;
}

/**
 * 按步长采样整条路径的几何点，供避障检验与测试使用。
 * @param {RoundedRoute | null | undefined} route
 * @param {number} [step]
 * @returns {Point2D[]}
 */
export function sampleRoutePoints(route, step = 6) {
  if (!route || !route.primitives?.length) return route?.start ? [route.start] : [];
  const pts = [route.start];
  for (const prim of route.primitives) {
    const count = Math.max(2, Math.ceil(prim.length / step));
    for (let i = 1; i <= count; i++) {
      const t = i / count;
      if (prim.kind === 'line') {
        pts.push(point(
          prim.from.x + (prim.to.x - prim.from.x) * t,
          prim.from.y + (prim.to.y - prim.from.y) * t,
        ));
      } else {
        const angle = prim.startAngle + prim.deltaAngle * t;
        pts.push(point(
          prim.center.x + Math.cos(angle) * prim.radius,
          prim.center.y + Math.sin(angle) * prim.radius,
        ));
      }
    }
  }
  return pts;
}

/**
 * @param {Point2D} end
 * @param {Point2D} direction
 * @param {number} size
 */
export function arrowPathOf(end, direction, size) {
  const back = offset(end, direction, -size * 1.8);
  const normal = point(direction.y, -direction.x);
  const first = offset(back, normal, size);
  const last = offset(back, normal, -size);
  return `M ${roundCoord(first.x)} ${roundCoord(first.y)} L ${roundCoord(end.x)} ${roundCoord(end.y)} ${roundCoord(last.x)} ${roundCoord(last.y)}`;
}

const LABEL_CORNER_MARGIN = 12;
const LABEL_ENDPOINT_MARGIN = 14;
const LABEL_START_BREATHING = 8;
const LABEL_SCAN_STEP = 10;

/**
 * 判断候选标签包围盒是否侵入任一拐角圆弧区域。
 * @param {Box2D} box
 * @param {RouteCorner[] | null | undefined} corners
 */
export function boxNearCorner(box, corners) {
  for (const { corner, radius } of corners ?? []) {
    const pad = Math.max(radius, 8);
    if (
      box.left < corner.x + pad &&
      box.right > corner.x - pad &&
      box.top < corner.y + pad &&
      box.bottom > corner.y - pad
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 为连线文字标签生成候选沿线弧长序列：
 * - 先识别所有正交直线段，扣除两端拐角圆弧与端点安全边距，筛选出可完整容纳标签的安全直线段；
 * - 在所有安全直线段中按离入口画板（dist = 0）由近及远排序，每段内优先取靠近起点一侧的安全位置；
 * - 仅在所有安全直线段均放不下或受阻时，回退至次优直线段与全路径扫描兜底。
 * @param {RoundedRoute | null | undefined} route
 * @param {{ collisionWidth?: number, height?: number }} [options]
 */
export function buildLabelDistanceCandidates(route, { collisionWidth = 0, height = 0 } = {}) {
  const total = route?.length ?? 0;
  if (total <= EPS) return { preferred: [0], fallback: [0] };

  const primitives = route?.primitives ?? [];
  /** @type {{ prim: LinePrimitive, safeStart: number, safeEnd: number, usable: number }[]} */
  const safeSegments = [];
  /** @type {{ prim: LinePrimitive, safeStart: number, safeEnd: number, usable: number }[]} */
  const unsafeSegments = [];

  for (let i = 0; i < primitives.length; i++) {
    const prim = primitives[i];
    if (prim.kind !== 'line' || prim.length <= EPS) continue;
    const horizontal = Math.abs(prim.to.x - prim.from.x) >= Math.abs(prim.to.y - prim.from.y);
    const axisSpan = horizontal ? collisionWidth : height;
    const cornerBefore = i > 0;
    const cornerAfter = i < primitives.length - 1;
    const startMargin = cornerBefore ? LABEL_CORNER_MARGIN : LABEL_ENDPOINT_MARGIN;
    const endMargin = cornerAfter ? LABEL_CORNER_MARGIN : LABEL_ENDPOINT_MARGIN;
    const segSafeLen = prim.length - startMargin - endMargin;
    const fits = segSafeLen >= axisSpan - EPS;
    const safeStart = prim.startDist + startMargin + axisSpan / 2;
    const safeEnd = Math.max(safeStart, prim.endDist - endMargin - axisSpan / 2);
    const seg = { prim, safeStart, safeEnd, usable: segSafeLen - axisSpan };
    if (fits) {
      safeSegments.push(seg);
    } else {
      unsafeSegments.push(seg);
    }
  }

  // 安全直线段按离入口画板（dist = 0）由近及远排序
  safeSegments.sort((/** @type {any} */ a, /** @type {any} */ b) => a.prim.startDist - b.prim.startDist);
  // 兜底直线段优先余量最接近可容纳者，余量相近时优先离起点更近者
  unsafeSegments.sort((/** @type {any} */ a, /** @type {any} */ b) => {
    const diff = b.usable - a.usable;
    return Math.abs(diff) > EPS ? diff : a.prim.startDist - b.prim.startDist;
  });

  const preferred = [];
  for (const seg of safeSegments) {
    const usable = Math.max(0, seg.safeEnd - seg.safeStart);
    const anchor = seg.safeStart + Math.min(LABEL_START_BREATHING, usable / 2);
    preferred.push(anchor);
    if (anchor - seg.safeStart > EPS) {
      preferred.push(seg.safeStart);
    }
    for (let dist = anchor + LABEL_SCAN_STEP; dist < seg.safeEnd - EPS; dist += LABEL_SCAN_STEP) {
      preferred.push(dist);
    }
    if (seg.safeEnd - anchor > EPS) {
      preferred.push(seg.safeEnd);
    }
  }

  const fallback = [];
  for (const seg of unsafeSegments) {
    fallback.push((seg.prim.startDist + seg.prim.endDist) / 2);
  }

  const minMargin = Math.min(total * 0.25, Math.max(collisionWidth / 2 + 12, 24));
  const midTotal = total / 2;
  fallback.push(midTotal);
  const maxReach = Math.max(midTotal, total - minMargin);
  for (let d = LABEL_SCAN_STEP; midTotal + d <= maxReach || midTotal - d >= minMargin; d += LABEL_SCAN_STEP) {
    if (midTotal - d >= minMargin) fallback.push(midTotal - d);
    if (midTotal + d <= maxReach) fallback.push(midTotal + d);
  }

  return { preferred, fallback };
}
