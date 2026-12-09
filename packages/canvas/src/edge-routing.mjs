const clearance = 48;
// 35% 概览的竖向通道仍留至少 16 个视口像素。
const boardMargin = 46;
const headingReserve = 68;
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
    { point: { x: midX, y: bottom }, out: { x: midX, y: bottom + clearance } },
  ];
}

function intersects(a, b, board, trim = 0) {
  const left = board.x - trim, right = board.x + board.w + trim;
  const top = board.y - trim, bottom = board.y + board.h + trim;
  if (a.x === b.x) return a.x > left && a.x < right && Math.min(a.y, b.y) < bottom && Math.max(a.y, b.y) > top;
  return a.y > top && a.y < bottom && Math.min(a.x, b.x) < right && Math.max(a.x, b.x) > left;
}

function sharing(a, b, c, d) {
  if (a.y === b.y && c.y === d.y && a.y === c.y) {
    return Math.max(0, Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) - Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)));
  }
  return 0;
}

function nearBoardSide(a, b, board) {
  const vertical = a.x === b.x;
  const start = vertical ? board.y : board.x;
  const end = start + (vertical ? board.h : board.w);
  const along = vertical ? [a.y, b.y] : [a.x, b.x];
  if (Math.max(...along) <= start || Math.min(...along) >= end) return false;
  const edge = vertical ? board.x : board.y;
  const far = edge + (vertical ? board.w : board.h);
  const position = vertical ? a.x : a.y;
  return Math.min(Math.abs(position - edge), Math.abs(position - far)) < boardMargin;
}

function verticalChannels(boards) {
  return boards.flatMap(left => boards.flatMap(right => {
    const start = left.x + left.w;
    const top = Math.max(left.y, right.y), bottom = Math.min(left.y + left.h, right.y + right.h);
    if (right.x - start < 2 * boardMargin || top >= bottom) return [];
    return [{ x: (right.x + start) / 2, start, end: right.x, top, bottom }];
  }));
}

export function routeEdge(source, target, boards, anchor, prior = []) {
  const starts = sides(source, center(target), anchor), ends = sides(target, center(source));
  const obstacles = boards.map(board => ({ ...board, y: board.y - headingReserve, h: board.h + headingReserve }));
  const channels = verticalChannels(boards);
  const xs = [...new Set([...channels.map(channel => channel.x),
    ...obstacles.flatMap(board => [board.x - clearance, board.x + board.w + clearance])])];
  const ys = obstacles.flatMap(board => [board.y - clearance, board.y + board.h + clearance]);
  const occupied = prior.flatMap(route => route.points.slice(1).map((point, index) => [route.points[index], point]));
  for (const [a, b] of occupied) if (a.y === b.y) ys.push(a.y - 12, a.y + 12);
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
      let shared = 0;
      let nearSide = 0;
      let fromCenter = 0;
      for (let index = 1; index < path.length; index++) {
        const from = path[index - 1], to = path[index];
        distance += length(from, to);
        for (const board of boards) if (nearBoardSide(from, to, board)) nearSide++;
        if (from.x === to.x) {
          const channel = channels.filter(lane => from.x > lane.start && from.x < lane.end
            && Math.min(from.y, to.y) < lane.bottom && Math.max(from.y, to.y) > lane.top)
            .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
          if (channel) fromCenter += Math.abs(from.x - channel.x);
        }
        for (const board of obstacles) {
          if ((index === 1 && board.id === source.id) || (index === path.length - 1 && board.id === target.id)) continue;
          if (intersects(path[index - 1], path[index], board, 2)) crossing.add(board.id);
        }
        // 同一端点可以保留短接头，其余水平段优先占用独立通道。
        if (index > 1 && index < path.length - 1) {
          for (const [a, b] of occupied) shared += sharing(path[index - 1], path[index], a, b);
        }
      }
      const score = distance + path.length * 12 + crossing.size * 100000 + nearSide * 20000 + shared * 30 + fromCenter * 3;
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
  const segments = routes.flatMap(({ id, route }) => route.points.slice(1).map((point, index) =>
    ({ id, from: route.points[index], to: point })));
  for (const { id, route, label } of routes) {
    if (!label) continue;
    const halfWidth = Math.min(96, Array.from(label).length * 12 + 10) / (2 * zoom);
    const candidates = [];
    for (const [index, end] of route.points.slice(1).entries()) {
      const start = route.points[index];
      for (const fraction of [0.5, 0.25, 0.75, 0.125, 0.875]) {
        const x = start.x + fraction * (end.x - start.x), y = start.y + fraction * (end.y - start.y);
        const minLead = (start.y === end.y ? halfWidth : halfHeight) + 4;
        if (Math.min(length(start, { x, y }), length(end, { x, y })) < minLead) continue;
        candidates.push({ x, y, score: length(start, end) * (1 - Math.abs(fraction - 0.5)) });
      }
    }
    const point = candidates.toSorted((a, b) => b.score - a.score).find(({ x, y }) => {
      const box = { x: x - halfWidth - gap, y: y - halfHeight - gap, w: 2 * (halfWidth + gap), h: 2 * (halfHeight + gap) };
      return !occupied.some(board => box.x < board.x + board.w && box.x + box.w > board.x
        && box.y < board.y + board.h && box.y + box.h > board.y)
        && !segments.some(segment => segment.id !== id && intersects(segment.from, segment.to, box, 2));
    });
    if (!point) continue;
    occupied.push({ x: point.x - halfWidth, y: point.y - halfHeight, w: halfWidth * 2, h: halfHeight * 2 });
    placed.set(id, point);
  }
  return placed;
}
