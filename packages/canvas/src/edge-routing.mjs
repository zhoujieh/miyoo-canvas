const clearance = 8;
const titleBand = 44;
const limit = 2.5;
const point = (x, y) => ({ x, y });
const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
const mix = (a, b, t) => point(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
const offset = (p, v, amount) => point(p.x + v.x * amount, p.y + v.y * amount);
const east = point(1, 0);

export function boardBounds({ x, y, w, h }, margin = 0, heading = titleBand) {
  return { left: x - margin, right: x + w + margin, top: y - heading - margin, bottom: y + h + margin };
}

const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const contains = (a, b) => a.left <= b.left && a.right >= b.right && a.top <= b.top && a.bottom >= b.bottom;
const hull = points => ({
  left: Math.min(...points.map(p => p.x)), right: Math.max(...points.map(p => p.x)),
  top: Math.min(...points.map(p => p.y)), bottom: Math.max(...points.map(p => p.y)),
});

function subdivide([a, b, c, d], t) {
  const ab = mix(a, b, t), bc = mix(b, c, t), cd = mix(c, d, t);
  const abc = mix(ab, bc, t), bcd = mix(bc, cd, t);
  const mid = mix(abc, bcd, t);
  return [[a, ab, abc, mid], [mid, bcd, cd, d]];
}

// 凸包可证明整段曲线安全；边界附近继续二分，直到确认或保守地判为相交。
function hitsBoard(curve, box, depth = 0) {
  const bounds = hull(curve);
  if (!overlaps(bounds, box)) return false;
  if (contains(box, bounds) || depth === 12) return true;
  return subdivide(curve, 0.5).some(half => hitsBoard(half, box, depth + 1));
}

function segmentHits(a, b, box) {
  let enter = 0, exit = 1;
  for (const [axis, low, high] of [['x', box.left, box.right], ['y', box.top, box.bottom]]) {
    const delta = b[axis] - a[axis];
    if (!delta) {
      if (a[axis] <= low || a[axis] >= high) return false;
      continue;
    }
    const first = (low - a[axis]) / delta, last = (high - a[axis]) / delta;
    enter = Math.max(enter, Math.min(first, last));
    exit = Math.min(exit, Math.max(first, last));
  }
  return enter < exit;
}

function shortestPath(start, end, boxes, budget) {
  const corners = boxes.flatMap(box => [
    point(box.left, box.top), point(box.right, box.top),
    point(box.left, box.bottom), point(box.right, box.bottom),
  ]).filter(p => distance(start, p) + distance(p, end) <= budget);
  const vertices = [start, end, ...corners];
  const cost = vertices.map(() => Infinity);
  const previous = [];
  const visited = new Set();
  cost[0] = 0;
  // 欧氏距离是余程的下界，用它优先展开最有希望的可见顶点。
  while (true) {
    let current = -1, best = Infinity;
    for (const [index, vertex] of vertices.entries()) {
      const estimate = cost[index] + distance(vertex, end);
      if (!visited.has(index) && estimate < best) {
        current = index;
        best = estimate;
      }
    }
    if (current === -1 || best > budget) return null;
    if (current === 1) {
      const path = [];
      for (let index = current; index !== undefined; index = previous[index]) path.push(vertices[index]);
      return path.reverse();
    }
    visited.add(current);
    for (const [index, next] of vertices.entries()) {
      if (visited.has(index)) continue;
      const length = cost[current] + distance(vertices[current], next);
      if (length >= cost[index] || length > budget || boxes.some(box => segmentHits(vertices[current], next, box))) continue;
      cost[index] = length;
      previous[index] = current;
    }
  }
}

function unit(a, b) {
  const length = distance(a, b);
  return length ? point((b.x - a.x) / length, (b.y - a.y) / length) : east;
}

// 互连优先下移。锚点已留出间距时保持原高度。
function separatePort(y, height, occupied) {
  if (occupied.length === 0) return y;
  const available = candidate => candidate >= 0 && candidate <= height &&
    occupied.every(other => Math.abs(candidate - other) >= 16);
  if (available(y)) return y;
  return occupied.flatMap(other => [other + 16, other - 16])
    .filter(available).sort((a, b) => Math.abs(a - y) - Math.abs(b - y))[0] ?? y;
}

export function edgeEndpoints(source, target, anchor, reverseEdges = []) {
  const back = source.id !== target.id && target.x + target.w / 2 < source.x + source.w / 2;
  const startY = source.h * (anchor?.y ?? 0.5);
  const endY = target.h / 2;
  return {
    back,
    start: point(back ? source.x : source.x + source.w,
      source.y + (back && reverseEdges.length ? separatePort(startY, source.h, [source.h / 2]) : startY)),
    end: point(back ? target.x + target.w : target.x,
      target.y + (back ? separatePort(endY, target.h, reverseEdges.map(edge => target.h * (edge.anchor?.point?.y ?? 0.5))) : endY)),
  };
}

export function arrowPathOf(end, direction, size) {
  const back = offset(end, direction, -size * 1.8);
  const normal = point(direction.y, -direction.x);
  const first = offset(back, normal, size), last = offset(back, normal, -size);
  return `M ${first.x} ${first.y} L ${end.x} ${end.y} ${last.x} ${last.y}`;
}

function fit(points, tension, direction) {
  const tangents = points.map((p, index) => {
    const before = points[index - 1], after = points[index + 1];
    // 端口与出入口短线保持水平，其他点使用前后方向的角平分线。
    if (index < 2 || index >= points.length - 2) return direction;
    const incoming = unit(before, p), outgoing = unit(p, after);
    return unit(point(0, 0), point(incoming.x + outgoing.x, incoming.y + outgoing.y));
  });
  return points.slice(1).map((end, index) => {
    const start = points[index];
    const length = distance(start, end) * tension;
    return [start, offset(start, tangents[index], length), offset(end, tangents[index + 1], -length), end];
  });
}

function samplesOf(segments) {
  const samples = [{ segment: 0, t: 0, length: 0 }];
  function sample(curve, budget, segment, from, to) {
    const [a, b, c, d] = curve;
    const arc = distance(a, b) + distance(b, c) + distance(c, d);
    const chord = distance(a, d);
    if (arc <= 8 || (arc - chord <= budget && arc <= 16)) {
      samples.push({ segment, t: to, length: samples.at(-1).length + (arc + chord) / 2 });
      return;
    }
    const [first, second] = subdivide(curve, 0.5);
    const middle = (from + to) / 2;
    sample(first, budget / 2, segment, from, middle);
    sample(second, budget / 2, segment, middle, to);
  }
  segments.forEach((curve, index) => sample(curve, 0.05 / segments.length, index, 0, 1));
  return samples;
}

function geometry(segments, path, mode, midpoint) {
  const samples = samplesOf(segments);
  const [, , beforeEnd, end] = segments.at(-1);
  const direction = mode === "self" ? east : unit(beforeEnd, end);
  return { segments, path, mode, midpoint, samples, direction, length: samples.at(-1).length };
}

export function routeEdge({ from, to, start, end, boards, back = end.x < start.x, sharedEntry = false }) {
  const { x: sx, y: sy } = start, { x: tx, y: ty } = end;
  const self = from === to;
  const handle = (tx - sx) * 0.46;
  const bend = self ? 144 : 0;
  const path = `M ${sx} ${sy} C ${sx + (self ? 72 : handle)} ${sy - bend}, ${tx - (self ? 72 : handle)} ${ty - bend}, ${tx} ${ty}`;
  const curve = [start, point(sx + (self ? 72 : handle), sy - bend), point(tx - (self ? 72 : handle), ty - bend), end];
  const original = geometry([curve], path, self ? 'self' : 'default', point((sx + tx) / 2, (sy + ty) / 2 - 0.75 * bend));
  if (self) return original;

  const boxes = boards.map(board => boardBounds(board, clearance));
  const direction = back ? point(-1, 0) : east;
  if ((!sharedEntry || sy === ty) && direction.x * (tx - sx) > 0 &&
      !boards.some(({ id }, index) => id !== from && id !== to && hitsBoard(curve, boxes[index]))) {
    return original;
  }
  const budget = back ? 2 * distance(start, end) : limit * original.length;
  const lead = Math.max(16, Math.min(40, Math.abs(tx - sx) * 0.3));
  const exit = offset(start, direction, lead), entry = offset(end, direction, -lead);
  for (const reserve of [12, 4, 1]) {
    const search = boards.map(board => boardBounds(board, clearance + reserve));
    const middle = shortestPath(exit, entry, search, budget - 2 * lead);
    if (!middle) continue;
    const polyline = [start, ...middle, end];
    for (const tension of [0.32, 0.16, 0.07, 0.025]) {
      const segments = fit(polyline, tension, direction);
      if (segments.some((segment, index) => boards.some(({ id }, box) =>
        !(index === 0 && id === from) && !(index === segments.length - 1 && id === to) &&
        hitsBoard(segment, boxes[box])))) continue;
      const routedPath = `M ${sx} ${sy}` + segments.map(([, a, b, c]) =>
        ` C ${a.x} ${a.y}, ${b.x} ${b.y}, ${c.x} ${c.y}`).join('');
      const routed = geometry(segments, routedPath, 'routed');
      if (routed.length <= budget) return routed;
    }
  }
  return { ...original, mode: 'fallback' };
}

export function placeEdgeLabel(route, { width, height }, obstacles, occupied) {
  const boxAt = ({ x, y }) => ({
    left: x - width / 2, right: x + width / 2, top: y - height / 2, bottom: y + height / 2,
  });
  const middle = route.length / 2;
  function at(length) {
    if (length <= 0) return route.segments[0][0];
    let low = 1, high = route.samples.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (route.samples[mid].length < length) low = mid + 1;
      else high = mid;
    }
    const a = route.samples[low - 1], b = route.samples[low];
    const start = a.segment === b.segment ? a.t : 0;
    const fraction = (length - a.length) / (b.length - a.length);
    const t = start + (b.t - start) * fraction;
    return subdivide(route.segments[b.segment], t)[0][3];
  }
  let active = null;
  const steps = Math.ceil(middle / 4);
  for (let step = 0; step <= steps; step++) {
    const delta = Math.min(middle, step * 4);
    const candidates = step === 0 ? [route.midpoint ?? at(middle)] : [at(middle - delta), at(middle + delta)];
    for (const center of candidates) {
      const box = boxAt(center);
      if (obstacles.some(obstacle => overlaps(box, obstacle))) continue;
      const fit = { center, box };
      if (!occupied.some(other => overlaps(box, other))) return { rest: fit, active: fit };
      if (!active && !occupied.some(other => contains(other, box) || contains(box, other))) active = fit;
    }
  }
  return { rest: null, active };
}
