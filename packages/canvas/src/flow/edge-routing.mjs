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

// 优先在对侧画板所在方向留位，减少跨行回连横切同侧端口。
function separatePort(y, height, occupied, toward) {
  const available = candidate => candidate >= 0 && candidate <= height &&
    occupied.every(other => Math.abs(candidate - other) >= 16);
  if (available(y)) return y;
  const wrongSide = candidate => Number(toward * (candidate - y) < 0);
  return [0, height, ...occupied.flatMap(other => [other + 16, other - 16])].filter(available)
    .sort((a, b) => wrongSide(a) - wrongSide(b) || Math.abs(a - y) - Math.abs(b - y) || b - a)[0] ?? y;
}

const anchorSides = ['top', 'right', 'bottom', 'left'];
export const anchorSideThreshold = 80;
const clampValue = (value, low, high) => Math.max(low, Math.min(high, value));
const roundCoord = value => Math.round(value * 100) / 100;

export function boardElementRect(board, measurement) {
  if (!board || !measurement || measurement.status !== 'resolved' || !measurement.rect || !measurement.viewport) return null;
  const { rect, viewport, consumed } = measurement;
  if (!(viewport.w > 0 && viewport.h > 0 && rect.w > 0 && rect.h > 0)) return null;
  const dl = consumed?.left ? 0 : (board.device?.left ?? 0);
  const dt = (consumed?.top ? 0 : (board.device?.top ?? 0)) + (measurement.extraTop ?? 0);
  const dr = consumed?.right ? 0 : (board.device?.right ?? 0);
  const db = consumed?.bottom ? 0 : (board.device?.bottom ?? 0);
  const cw = Math.max(1, board.w - dl - dr), ch = Math.max(1, board.h - dt - db);
  const left = clampValue(dl + (rect.x / viewport.w) * cw, 0, board.w);
  const top = clampValue(dt + (rect.y / viewport.h) * ch, 0, board.h);
  const right = clampValue(dl + ((rect.x + rect.w) / viewport.w) * cw, 0, board.w);
  const bottom = clampValue(dt + ((rect.y + rect.h) / viewport.h) * ch, 0, board.h);
  if (right - left <= 0.5 || bottom - top <= 0.5) return null;
  return { left: roundCoord(left), top: roundCoord(top), right: roundCoord(right), bottom: roundCoord(bottom), w: roundCoord(right - left), h: roundCoord(bottom - top) };
}

export function elementSideMidpoint(rect, side) {
  const cx = (rect.left + rect.right) / 2, cy = (rect.top + rect.bottom) / 2;
  if (side === 'top') return point(cx, rect.top);
  if (side === 'right') return point(rect.right, cy);
  if (side === 'bottom') return point(cx, rect.bottom);
  return point(rect.left, cy);
}

function connectHorizontalApproach(from, to, exitDir) {
  const dx = Math.abs(to.x - from.x), dy = to.y - from.y;
  if (dx < 0.5 && Math.abs(dy) < 0.5) return [[from, from, to, to]];
  if (Math.abs(dy) > 1 && dx >= 14) {
    const stub = Math.min(10, dx * 0.28);
    const pre = point(to.x - exitDir.x * stub, to.y);
    const h = (dx - stub) * 0.5;
    return [
      [from, offset(from, exitDir, h), offset(pre, exitDir, -h), pre],
      [pre, offset(pre, exitDir, stub * 0.33), offset(to, exitDir, -stub * 0.33), to],
    ];
  }
  const h = dx * 0.5;
  return [[from, offset(from, exitDir, h), offset(to, exitDir, -h), to]];
}

export function buildAnchorLead({ elemRect, side, portY, board, back }) {
  const exitDir = back ? point(-1, 0) : east;
  const portX = back ? 0 : board.w;
  const start = elementSideMidpoint(elemRect, side);
  const cy = (elemRect.top + elemRect.bottom) / 2;
  const topClear = elemRect.top >= 10 ? Math.max(2, elemRect.top - clampValue(elemRect.h * 0.35 + 8, 12, 22)) : Math.max(0, elemRect.top - 4);
  const botClear = board.h - elemRect.bottom >= 10 ? Math.min(board.h - 2, elemRect.bottom + clampValue(elemRect.h * 0.35 + 8, 12, 22)) : Math.min(board.h, elemRect.bottom + 4);
  const defaultPortY = side === 'top' ? topClear : side === 'bottom' ? botClear : cy;
  const port = point(portX, clampValue(portY ?? defaultPortY, 0, board.h));
  const elemExitX = back ? elemRect.left : elemRect.right;
  const exitSpace = back ? elemExitX : board.w - elemExitX;
  const cornerX = back
    ? Math.max(0, elemExitX - clampValue(exitSpace * 0.4, 6, 24))
    : Math.min(board.w, elemExitX + clampValue(exitSpace * 0.4, 6, 24));
  let segments;

  if ((side === 'right' && !back) || (side === 'left' && back)) {
    segments = connectHorizontalApproach(start, port, exitDir);
  } else if (side === 'top' || side === 'bottom') {
    const normalY = side === 'top' ? -1 : 1;
    const clear = side === 'top' ? port.y <= elemRect.top + 0.5 : port.y >= elemRect.bottom - 0.5;
    if (clear) {
      const dx = Math.abs(port.x - start.x), dy = Math.abs(port.y - start.y);
      const stub = dx >= 14 && dy > 1 ? Math.min(10, dx * 0.22) : 0;
      const pre = stub ? point(port.x - exitDir.x * stub, port.y) : port;
      const hy = clampValue(dy * 0.7, 6, 44);
      const c1y = clampValue(start.y + normalY * hy, 0, board.h);
      const c2x = pre.x - exitDir.x * Math.abs(pre.x - start.x) * 0.55;
      segments = [[start, point(start.x, c1y), point(c2x, pre.y), pre]];
      if (stub) segments.push([pre, offset(pre, exitDir, stub * 0.33), offset(port, exitDir, -stub * 0.33), port]);
    } else {
      const laneY = side === 'top' ? topClear : botClear;
      const wp = point(cornerX, laneY);
      const c1y = clampValue(start.y + normalY * Math.max(4, Math.abs(laneY - start.y) * 0.85), 0, board.h);
      const c2x = wp.x - exitDir.x * Math.abs(wp.x - start.x) * 0.5;
      segments = [
        [start, point(start.x, c1y), point(c2x, wp.y), wp],
        ...connectHorizontalApproach(wp, port, exitDir),
      ];
    }
  } else {
    // 起点在背向出口一侧：先沿横向离板内元素，再从上或下外缘绕向出口。
    const oppDir = point(-exitDir.x, 0);
    const backSpace = back ? board.w - elemRect.right : elemRect.left;
    const laneX = back
      ? Math.min(board.w, elemRect.right + clampValue(backSpace * 0.45, 6, 22))
      : Math.max(0, elemRect.left - clampValue(backSpace * 0.45, 6, 22));
    const canTop = elemRect.top >= 12;
    const canBot = board.h - elemRect.bottom >= 12;
    const useTop = canTop && (!canBot || Math.abs(topClear - port.y) <= Math.abs(botClear - port.y));
    const laneY = useTop ? topClear : botClear;
    const wrapDir = useTop ? -1 : 1;
    const apex = point(laneX, (start.y + laneY) / 2);
    const over = point(start.x, laneY);
    const seg1H = Math.abs(apex.x - start.x) * 0.55, seg1V = Math.abs(apex.y - start.y) * 0.55;
    const seg2V = Math.abs(over.y - apex.y) * 0.55, seg2H = Math.abs(over.x - apex.x) * 0.55;
    segments = [
      [start, point(start.x + oppDir.x * seg1H, start.y), point(apex.x, apex.y - wrapDir * seg1V), apex],
      [apex, point(apex.x, apex.y + wrapDir * seg2V), point(over.x - exitDir.x * seg2H, over.y), over],
    ];
    const clearAfterOver = useTop ? port.y <= elemRect.top + 0.5 : port.y >= elemRect.bottom - 0.5;
    if (clearAfterOver) {
      segments.push(...connectHorizontalApproach(over, port, exitDir));
    } else {
      const wp = point(cornerX, laneY);
      const span = Math.abs(wp.x - over.x) * 0.4;
      segments.push([over, offset(over, exitDir, span), offset(wp, exitDir, -span), wp]);
      segments.push(...connectHorizontalApproach(wp, port, exitDir));
    }
  }

  const clampedSegments = segments.map(seg => seg.map(p => point(clampValue(p.x, 0, board.w), clampValue(p.y, 0, board.h))));
  const path = `M ${clampedSegments[0][0].x} ${clampedSegments[0][0].y}` +
    clampedSegments.map(([, a, b, c]) => ` C ${a.x} ${a.y}, ${b.x} ${b.y}, ${c.x} ${c.y}`).join("");
  const length = samplesOf(clampedSegments).at(-1).length;
  return { side, start: clampedSegments[0][0], end: port, segments: clampedSegments, path, length, direction: exitDir };
}

export function chooseAnchorSide({ elemRect, board, target, preferredSide, back, threshold = anchorSideThreshold }) {
  if (anchorSides.includes(preferredSide)) {
    const lead = buildAnchorLead({ elemRect, side: preferredSide, board, back });
    return { side: preferredSide, lead, towardSide: preferredSide };
  }
  const ex = board.x + (elemRect.left + elemRect.right) / 2;
  const ey = board.y + (elemRect.top + elemRect.bottom) / 2;
  const tx = target.x + target.w / 2, ty = target.y + target.h / 2;
  const dx = tx - ex, dy = ty - ey;
  const towardSide = Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : (dy >= 0 ? 'bottom' : 'top');
  const candidates = anchorSides.map(side => ({ side, lead: buildAnchorLead({ elemRect, side, board, back }) }));
  const shortest = candidates.reduce((best, item) => item.lead.length < best.lead.length ? item : best);
  const preferred = candidates.find(item => item.side === towardSide);
  const chosen = preferred.lead.length <= shortest.lead.length + threshold ? preferred : shortest;
  return { side: chosen.side, lead: chosen.lead, towardSide, candidates };
}

export function edgeEndpoints(source, target, anchor) {
  const back = source.id !== target.id && target.x + target.w / 2 < source.x + source.w / 2;
  return {
    back,
    start: point(back ? source.x : source.x + source.w, source.y + source.h * (anchor?.y ?? 0.5)),
    end: point(back ? target.x + target.w : target.x, target.y + target.h / 2),
  };
}

export function allocateEdgeEndpoints(boards, edges, resolvedAnchors = null) {
  const byId = new Map(boards.map(board => [board.id, board]));
  const lookupAnchor = id => resolvedAnchors instanceof Map ? resolvedAnchors.get(id) : resolvedAnchors?.[id];
  const endpoints = edges.map(edge => {
    const source = byId.get(edge.from), target = byId.get(edge.to);
    const base = edgeEndpoints(source, target, edge.anchor?.point);
    const elemRect = boardElementRect(source, lookupAnchor(edge.id));
    if (!elemRect) return { edge, source, target, ...base, elemRect: null, lead: null };
    const { side, lead } = chooseAnchorSide({ elemRect, board: source, target, preferredSide: edge.anchor?.side, back: base.back });
    return {
      edge, source, target, back: base.back,
      start: point(source.x + lead.end.x, source.y + lead.end.y),
      end: base.end,
      elemRect, side, lead,
    };
  });
  const used = new Map();
  function reserve(board, side, port, move, toward = 0) {
    const key = board.id + ":" + side;
    const offsets = used.get(key) ?? [];
    const y = port.y - board.y;
    const offset = move ? separatePort(y, board.h, offsets, toward) : y;
    offsets.push(offset);
    used.set(key, offsets);
    port.y = board.y + offset;
  }
  for (const { source, target, start, end, back, elemRect } of endpoints) {
    if (back || elemRect) continue;
    reserve(source, "right", start, false);
    reserve(target, "left", end, false);
  }
  for (const { source, target, start, end, back, elemRect } of endpoints) {
    if (back || !elemRect) continue;
    const toward = Math.abs(end.y - start.y) > 16 ? Math.sign(end.y - start.y) : 0;
    reserve(source, "right", start, true, toward);
    reserve(target, "left", end, false);
  }
  for (const { source, target, start, end, back } of endpoints) {
    if (!back) continue;
    const toward = Math.abs(end.y - start.y) > 16 ? Math.sign(end.y - start.y) : 0;
    reserve(source, "left", start, true, toward);
    reserve(target, "right", end, true, -toward);
  }
  for (const endpoint of endpoints) {
    if (!endpoint.elemRect) continue;
    const lead = buildAnchorLead({
      elemRect: endpoint.elemRect,
      side: endpoint.side,
      portY: endpoint.start.y - endpoint.source.y,
      board: endpoint.source,
      back: endpoint.back,
    });
    endpoint.lead = { ...lead, worldStart: point(endpoint.source.x + lead.start.x, endpoint.source.y + lead.start.y) };
  }
  return endpoints;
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
  const direction = unit(beforeEnd, end);
  return { segments, path, mode, midpoint, samples, direction, length: samples.at(-1).length };
}

function routeFromSegments(segments, mode, midpoint) {
  const [start] = segments[0];
  const path = `M ${start.x} ${start.y}` + segments.map(([, a, b, c]) =>
    ` C ${a.x} ${a.y}, ${b.x} ${b.y}, ${c.x} ${c.y}`).join("");
  return geometry(segments, path, mode, midpoint);
}

function pointAtLength(route, length) {
  if (length <= 0) return route.segments[0][0];
  let low = 1, high = route.samples.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (route.samples[mid].length < length) low = mid + 1;
    else high = mid;
  }
  const a = route.samples[low - 1], b = route.samples[low];
  const start = a.segment === b.segment ? a.t : 0;
  const fraction = (length - a.length) / (b.length - a.length || 1);
  return subdivide(route.segments[b.segment], start + (b.t - start) * fraction)[0][3];
}

export function horizontalChords(route, length = 1.8 * 2.8 / 0.12) {
  const start = route.segments[0][0], end = route.segments.at(-1)[3];
  const chord = Math.min(length, route.length);
  const outgoing = pointAtLength(route, chord), incoming = pointAtLength(route, route.length - chord);
  const slope = Math.tan(Math.PI / 60);
  return Math.abs(outgoing.y - start.y) <= Math.abs(outgoing.x - start.x) * slope &&
    Math.abs(end.y - incoming.y) <= Math.abs(end.x - incoming.x) * slope;
}

function clearanceAt(port, direction, boxes, own, lead) {
  let available = lead;
  for (const [index, box] of boxes.entries()) {
    if (index === own || port.y <= box.top || port.y >= box.bottom) continue;
    const entry = direction.x > 0 ? box.left - port.x : port.x - box.right;
    const exit = direction.x > 0 ? box.right - port.x : port.x - box.left;
    if (exit > 0) available = Math.min(available, Math.max(0, entry));
  }
  return available;
}

function selfRoute(start, end, board, boards) {
  const lead = 44;
  const top = board.y - titleBand - 16 - lead;
  const exit = offset(start, east, lead), entry = offset(end, east, -lead);
  const ceiling = [point(exit.x, top), point(entry.x, top)];
  const obstacles = boards.map(board => boardBounds(board, clearance));
  for (const tension of [0.32, 0.16, 0.07, 0.025]) {
    const loop = fit([start, exit, ...ceiling, entry, end], tension, east);
    if (!loop.some((curve, index) => obstacles.some((box, obstacle) =>
      !(boards[obstacle] === board && (index === 0 || index === loop.length - 1)) && hitsBoard(curve, box)))) {
      return routeFromSegments(loop, "self", point((start.x + end.x) / 2, top));
    }
  }
  return routeFromSegments(fit([start, exit, ...ceiling, entry, end], 0.025, east), "self", point((start.x + end.x) / 2, top));
}

export function previewEdge({ from, to, start, end, source, back }) {
  const direction = back ? point(-1, 0) : east;
  // 覆盖最低显示箭头的缩放档，采样弦完整落在水平引线上。
  const lead = 1.8 * 2.8 / 0.12 + 1;
  const exit = offset(start, direction, lead), entry = offset(end, direction, -lead);
  const joints = from === to
    ? [exit, point(exit.x, source.y - titleBand - lead), point(entry.x, source.y - titleBand - lead), entry]
    : [exit, entry];
  const segments = fit([start, ...joints, end], 0.2, direction);
  const path = `M ${start.x} ${start.y}` + segments.map(([, a, b, c]) =>
    ` C ${a.x} ${a.y}, ${b.x} ${b.y}, ${c.x} ${c.y}`).join("");
  return { path, mode: "preview", direction };
}

export function routeEdge({ from, to, start, end, boards, back = end.x < start.x, sharedEntry = false }) {
  if (from === to) return selfRoute(start, end, boards.find(board => board.id === from), boards);
  const { x: sx, y: sy } = start, { x: tx, y: ty } = end;
  const handle = (tx - sx) * 0.46;
  const curve = [start, point(sx + handle, sy), point(tx - handle, ty), end];
  const original = routeFromSegments([curve], "default", point((sx + tx) / 2, (sy + ty) / 2));
  const direction = back ? point(-1, 0) : east;
  const boxes = boards.map(board => boardBounds(board, clearance));
  const unobstructed = direction.x * (tx - sx) > 0 &&
    !boards.some(({ id }, index) => id !== from && id !== to && hitsBoard(curve, boxes[index]));
  if (unobstructed && (!sharedEntry || sy === ty) && horizontalChords(original)) return original;

  const budget = back ? 2 * distance(start, end) : limit * original.length;
  const lead = Math.max(16, Math.min(40, Math.abs(tx - sx) * 0.3));
  const source = boards.findIndex(board => board.id === from), target = boards.findIndex(board => board.id === to);
  const reverse = point(-direction.x, 0);
  for (const [margin, reserve] of [[8, 12], [8, 4], [8, 1], [4, 1], [1, 1]]) {
    const search = boards.map(board => boardBounds(board, margin + reserve));
    const collision = boards.map(board => boardBounds(board, margin));
    const departureGap = clearanceAt(start, direction, search, source, lead);
    const arrivalGap = clearanceAt(end, reverse, search, target, lead);
    const out = departureGap;
    const into = arrivalGap;
    // 窄缝容不下整段引线时，在实际缝宽内建图；不把节点落到障碍物内。
    if (departureGap <= margin + reserve || arrivalGap <= margin + reserve) continue;
    const exit = offset(start, direction, out), entry = offset(end, reverse, into);
    const middle = shortestPath(exit, entry, search, budget - out - into);
    if (!middle) continue;
    const polyline = [start, ...middle, end];
    for (const tension of [0.32, 0.16, 0.07, 0.025, 0.01, 0.004]) {
      const segments = fit(polyline, tension, direction);
      if (segments.some((segment, index) => collision.some((box, board) =>
        !(index === 0 && board === source) && !(index === segments.length - 1 && board === target) &&
        hitsBoard(segment, box)))) continue;
      const routed = routeFromSegments(segments, "routed");
      if (routed.length <= budget) return routed;
    }
  }
  return { ...original, mode: "fallback" };
}

export function placeEdgeLabel(route, { width, collisionWidth = width, height, allowOffset = false }, obstacles, occupied) {
  const boxAt = ({ x, y }) => ({
    left: x - collisionWidth / 2, right: x + collisionWidth / 2, top: y - height / 2, bottom: y + height / 2,
  });
  const middle = route.length / 2;
  let active = null;
  const steps = Math.ceil(middle / 4);
  const offsets = allowOffset ? [0, -height, height, -2 * height, 2 * height] : [0];
  for (const shift of offsets) {
    for (let step = 0; step <= steps; step++) {
      const delta = Math.min(middle, step * 4);
      const candidates = step === 0 ? [route.midpoint ?? pointAtLength(route, middle)]
        : [pointAtLength(route, middle - delta), pointAtLength(route, middle + delta)];
      for (const position of candidates) {
        const center = point(position.x, position.y + shift);
        const box = boxAt(center);
        if (obstacles.some(obstacle => overlaps(box, obstacle))) continue;
        const fit = { center, box };
        if (!occupied.some(other => overlaps(box, other))) return { rest: fit, active: fit };
        if (!active && !occupied.some(other => contains(other, box) || contains(box, other))) active = fit;
      }
    }
  }
  return { rest: null, active };
}
