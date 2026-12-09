const clearance = 24;
const same = (a, b) => a.x === b.x && a.y === b.y;
const length = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const center = board => ({ x: board.x + board.w / 2, y: board.y + board.h / 2 });

function sides(board, toward, anchor) {
  const x = board.x, y = board.y, right = x + board.w, bottom = y + board.h;
  const midX = anchor ? x + board.w * anchor.x : clamp(toward.x, x + board.w / 4, right - board.w / 4);
  const midY = anchor ? y + board.h * anchor.y : clamp(toward.y, y + board.h / 4, bottom - board.h / 4);
  return [
    { point: { x, y: midY }, out: { x: x - clearance, y: midY } },
    { point: { x: right, y: midY }, out: { x: right + clearance, y: midY } },
    { point: { x: midX, y }, out: { x: midX, y: y - clearance } },
    { point: { x: midX, y: bottom }, out: { x: midX, y: bottom + clearance } },
  ];
}

function intersects(a, b, board, trim = 0) {
  const left = board.x - trim, right = board.x + board.w + trim;
  const top = board.y - trim, bottom = board.y + board.h + trim;
  if (a.x === b.x) return a.x > left && a.x < right && Math.min(a.y, b.y) < bottom && Math.max(a.y, b.y) > top;
  return a.y > top && a.y < bottom && Math.min(a.x, b.x) < right && Math.max(a.x, b.x) > left;
}

export function routeEdge(source, target, boards, anchor) {
  const starts = sides(source, center(target), anchor), ends = sides(target, center(source));
  const xs = boards.flatMap(board => [board.x - clearance, board.x + board.w + clearance]);
  const ys = boards.flatMap(board => [board.y - clearance, board.y + board.h + clearance]);
  let best;
  for (const start of starts) for (const end of ends) {
    if (source === target && (same(start.point, end.point) || same(start.out, end.out))) continue;
    const a = start.out, b = end.out;
    const joints = [[{ x: a.x, y: b.y }], [{ x: b.x, y: a.y }],
      ...xs.map(x => [{ x, y: a.y }, { x, y: b.y }]), ...ys.map(y => [{ x: a.x, y }, { x: b.x, y }])];
    for (const joint of joints) {
      const path = [start.point, a, ...joint, b, end.point].filter((point, index, points) => !index || !same(point, points[index - 1]));
      const crossing = new Set();
      let distance = 0;
      for (let index = 1; index < path.length; index++) {
        distance += length(path[index - 1], path[index]);
        for (const board of boards) {
          if ((index === 1 && board === source) || (index === path.length - 1 && board === target)) continue;
          if (intersects(path[index - 1], path[index], board, 2)) crossing.add(board.id);
        }
      }
      const score = distance + path.length * 12 + crossing.size * 100000;
      if (!best || score < best.score) best = { path, score, crossing: [...crossing].filter(id => id !== source.id && id !== target.id) };
    }
  }
  const points = best.path.filter((point, index, path) => {
    if (index === 0 || index === path.length - 1) return true;
    const from = path[index - 1], to = path[index + 1];
    return length(from, point) + length(point, to) !== length(from, to)
      || ((from.x !== point.x || point.x !== to.x) && (from.y !== point.y || point.y !== to.y));
  });
  return { points, crossing: best.crossing };
}

export function roundedEdgePath(points) {
  const start = points[0];
  let path = `M ${start.x} ${start.y}`;
  for (let index = 1; index < points.length - 1; index++) {
    const from = points[index - 1], point = points[index], to = points[index + 1];
    const radius = Math.min(8, length(from, point) / 2, length(point, to) / 2);
    const toward = other => [point.x + radius * Math.sign(other.x - point.x), point.y + radius * Math.sign(other.y - point.y)].join(' ');
    path += ` L ${toward(from)} Q ${point.x} ${point.y} ${toward(to)}`;
  }
  const end = points.at(-1);
  return path + ` L ${end.x} ${end.y}`;
}

export function distributeLabels(routes, boards, zoom) {
  const halfHeight = 12 / zoom, gap = 4 / zoom;
  const placed = new Map();
  const occupied = boards.map(board => ({ x: board.x, y: board.y - 32 / zoom, w: board.w, h: board.h + 32 / zoom }));
  for (const { id, route, label } of routes) {
    if (!label) continue;
    const halfWidth = Math.min(96, Array.from(label).length * 12 + 10) / (2 * zoom);
    const candidates = [];
    for (const [index, end] of route.points.slice(1).entries()) {
      const start = route.points[index];
      for (const fraction of [0.5, 0.25, 0.75, 0.125, 0.875]) {
        const x = start.x + fraction * (end.x - start.x), y = start.y + fraction * (end.y - start.y);
        candidates.push({ x, y, score: length(start, end) * (1 - Math.abs(fraction - 0.5)) });
      }
    }
    const point = candidates.toSorted((a, b) => b.score - a.score).find(({ x, y }) =>
      !occupied.some(board => x - halfWidth - gap < board.x + board.w && x + halfWidth + gap > board.x
        && y - halfHeight - gap < board.y + board.h && y + halfHeight + gap > board.y));
    if (!point) continue;
    occupied.push({ x: point.x - halfWidth, y: point.y - halfHeight, w: halfWidth * 2, h: halfHeight * 2 });
    placed.set(id, point);
  }
  return placed;
}
