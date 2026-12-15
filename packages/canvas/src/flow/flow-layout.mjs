// 按声明顺序保留正向边，闭合已有路径的边作为回边。
export function flowDirections(boards, links) {
  const outgoing = new Map(boards.map(({ id }) => [id, new Set()]));
  const incoming = new Map(boards.map(({ id }) => [id, new Set()]));
  const backward = new Set();
  function reaches(from, to) {
    const pending = [from];
    const seen = new Set();
    while (pending.length) {
      const next = pending.pop();
      if (next === to) return true;
      if (seen.has(next)) continue;
      seen.add(next);
      pending.push(...outgoing.get(next));
    }
    return false;
  }
  for (const link of links) {
    const { from, to } = link;
    if (from === to || !outgoing.has(from) || !outgoing.has(to)) continue;
    if (reaches(to, from)) {
      backward.add(link);
      continue;
    }
    outgoing.get(from).add(to);
    incoming.get(to).add(from);
  }
  return { incoming, outgoing, backward };
}

export function flowLayout(boards, links, { x = 0, y = 0, columnGap = 160, rowGap = 120, groupGap = rowGap } = {}) {
  const { incoming, outgoing } = flowDirections(boards, links);
  const columns = new Map();
  const remaining = new Map(boards.map(({ id }) => [id, incoming.get(id).size]));
  const roots = boards.filter(({ id }) => remaining.get(id) === 0).map(({ id }) => id);
  const ready = [...roots];
  for (const id of ready) {
    const depth = columns.get(id) ?? 0;
    columns.set(id, depth);
    for (const next of outgoing.get(id)) {
      columns.set(next, Math.max(columns.get(next) ?? 0, depth + 1));
      remaining.set(next, remaining.get(next) - 1);
      if (remaining.get(next) === 0) ready.push(next);
    }
  }
  const widths = [];
  const groups = new Map();
  const byId = new Map(boards.map(board => [board.id, board]));
  for (const board of boards) {
    const column = columns.get(board.id);
    widths[column] = Math.max(widths[column] ?? 0, board.w);
    const group = groups.get(board.parent) ?? [];
    group.push(board);
    groups.set(board.parent, group);
  }
  const offsets = widths.map(width => {
    const start = x;
    x += width + Math.max(160, columnGap);
    return start;
  });

  const positions = new Map();
  for (const group of groups.values()) {
    const rows = [];
    const parent = id => incoming.get(id).values().next().value;
    function trace(id) {
      const row = [];
      const branches = [];
      while (id !== undefined) {
        row.push(id);
        const [first, ...rest] = outgoing.get(id);
        const follows = next => parent(next) === id && byId.get(next).parent === byId.get(id).parent;
        for (const next of rest.filter(follows)) branches.push(next);
        id = first !== undefined && follows(first) ? first : undefined;
      }
      rows.push(row);
      for (const branch of branches) trace(branch);
    }
    for (const { id, parent: groupId } of group) {
      const before = parent(id);
      if (before === undefined || byId.get(before).parent !== groupId) trace(id);
    }
    for (const row of rows) {
      for (const id of row) positions.set(id, { x: offsets[columns.get(id)], y });
      y += Math.max(...row.map(id => byId.get(id).h)) + 44 + Math.max(120, rowGap);
    }
    y += Math.max(120, groupGap) - Math.max(120, rowGap);
  }
  return Object.fromEntries(positions);
}

function rectsOverlap(a, b, headingHeight = 44) {
  return a.x < b.x + b.w &&
    a.x + a.w > b.x &&
    a.y < b.y + b.h + headingHeight &&
    a.y + a.h + headingHeight > b.y;
}

/**
 * 为新增画板寻找不重叠的流程空位：同一流程优先摆在源板/当前行右侧，遇分支或阻挡往下新开一行，超行宽则换行。
 */
export function findFlowPlacement({
  boardId,
  w,
  h,
  siblings = [],
  links = [],
  colGap = 160,
  rowGap = 120,
  headingHeight = 44,
  maxRowWidth = 2400,
}) {
  const byId = new Map(siblings.map(item => [item.id, item]));
  const collidersAt = (x, y) => siblings.filter(sibling => rectsOverlap({ x, y, w, h }, sibling, headingHeight));

  const incomingLinks = (links ?? []).filter(link => link.to === boardId);
  for (const link of incomingLinks) {
    const source = byId.get(link.from);
    if (!source) continue;
    const candidateX = source.x + source.w + colGap;
    let candidateY = source.y;
    for (let guard = 0; guard < 100; guard++) {
      const hits = collidersAt(candidateX, candidateY);
      if (!hits.length) return { x: candidateX, y: candidateY };
      candidateY = Math.max(...hits.map(hit => hit.y + hit.h)) + headingHeight + rowGap;
    }
  }

  if (!siblings.length) return { x: 0, y: 0 };

  const maxRowY = Math.max(...siblings.map(item => item.y));
  const rowItems = siblings.filter(item => Math.abs(item.y - maxRowY) < headingHeight + rowGap);
  const baseRowY = Math.min(...rowItems.map(item => item.y));
  const rightmost = rowItems.reduce((best, item) => (item.x + item.w > best.x + best.w ? item : best), rowItems[0]);

  const nextX = rightmost.x + rightmost.w + colGap;
  if (nextX + w <= maxRowWidth && !collidersAt(nextX, baseRowY).length) {
    return { x: nextX, y: baseRowY };
  }

  const maxBottom = Math.max(...siblings.map(item => item.y + item.h));
  let wrapY = maxBottom + headingHeight + rowGap;
  let wrapX = 0;
  for (let guard = 0; guard < 100; guard++) {
    const hits = collidersAt(wrapX, wrapY);
    if (!hits.length) return { x: wrapX, y: wrapY };
    wrapX = Math.max(...hits.map(hit => hit.x + hit.w)) + colGap;
    if (wrapX + w > maxRowWidth) {
      wrapX = 0;
      wrapY = Math.max(...hits.map(hit => hit.y + hit.h)) + headingHeight + rowGap;
    }
  }
  return { x: wrapX, y: wrapY };
}
