/**
 * 前后端共享流程排版与新板落位内核（容器感知，无硬编码行宽限制）。
 */

import {
  BOARD_HEADING_HEIGHT,
  STANDARD_COL_GAP,
  STANDARD_ROW_GAP,
} from './constants.mjs';

/**
 * 按声明顺序保留正向边，闭合已有路径的边作为回边。
 */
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
  for (const link of links ?? []) {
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

/**
 * 按正向流程拓扑为一组画板计算整齐坐标（供用户主动自动整理与拓扑布局调用）。
 */
export function flowLayout(
  boards,
  links,
  { x = 0, y = 0, columnGap = STANDARD_COL_GAP, rowGap = STANDARD_ROW_GAP, groupGap = rowGap } = {},
) {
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
    const column = columns.get(board.id) ?? 0;
    widths[column] = Math.max(widths[column] ?? 0, board.w);
    const group = groups.get(board.parent) ?? [];
    group.push(board);
    groups.set(board.parent, group);
  }
  const offsets = widths.map(width => {
    const start = x;
    x += width + Math.max(STANDARD_COL_GAP, columnGap);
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
      for (const id of row) positions.set(id, { x: offsets[columns.get(id) ?? 0], y });
      y += Math.max(...row.map(id => byId.get(id).h)) + BOARD_HEADING_HEIGHT + Math.max(STANDARD_ROW_GAP, rowGap);
    }
    y += Math.max(STANDARD_ROW_GAP, groupGap) - Math.max(STANDARD_ROW_GAP, rowGap);
  }
  return Object.fromEntries(positions);
}

function rectsOverlap(a, b, headingHeight = BOARD_HEADING_HEIGHT) {
  return a.x < b.x + b.w &&
    a.x + a.w > b.x &&
    a.y < b.y + b.h + headingHeight &&
    a.y + a.h + headingHeight > b.y;
}

/**
 * 为新增画板寻找不重叠的容器内落位（输入输出均采用容器局部坐标系）：
 *
 * 优先顺序：
 * 1. 语义相对定位 `after` 指定画板右侧（有阻挡则沿同列向下避让）。
 * 2. 连线来源画板右侧（`links` 中 `link.to === boardId` 的同容器源板，有阻挡则向下避让）。
 * 3. 最近新增兄弟右侧（在所属容器实际宽度内且无遮挡；若其右侧已占，则尝试该行最右端）。
 * 4. 容器现有内容下方（换行左缘与容器左缘对齐，绝不硬回 `x = 0`）。
 *
 * 取消写死的 `MAX_ROW_WIDTH = 2400`：
 * - 显式 Section 容器按其实际内容区边界 `[container.left, container.right]` 换行并左对齐；
 * - 非显式容器若已形成多行布局，以现有兄弟最左/最右缘作为实际行宽与左缘；单行无显式容器宽度时自由向右延伸。
 */
export function findFlowPlacement({
  boardId,
  w,
  h,
  siblings = [],
  links = [],
  after = null,
  container = null,
  colGap = STANDARD_COL_GAP,
  rowGap = STANDARD_ROW_GAP,
  headingHeight = BOARD_HEADING_HEIGHT,
}) {
  const byId = new Map(siblings.map(item => [item.id, item]));
  const collidersAt = (x, y) => siblings.filter(sibling => rectsOverlap({ x, y, w, h }, sibling, headingHeight));

  const placeRightOf = anchor => {
    const candidateX = anchor.x + anchor.w + colGap;
    let candidateY = anchor.y;
    for (let guard = 0; guard < 100; guard++) {
      const hits = collidersAt(candidateX, candidateY);
      if (!hits.length) return { x: candidateX, y: candidateY };
      candidateY = Math.max(...hits.map(hit => hit.y + hit.h)) + headingHeight + rowGap;
    }
    return { x: candidateX, y: candidateY };
  };

  // 空容器：显式 Section 落在内边距起点 (padding, topInset)，非显式容器落在 (left ?? 0, top ?? 0)。
  if (!siblings.length) {
    const startX = Number.isFinite(container?.left) ? container.left : 0;
    const startY = Number.isFinite(container?.top) ? container.top : 0;
    return { x: startX, y: startY };
  }

  // 1. 显式语义相对定位：紧跟指定画板右侧落位。
  if (typeof after === 'string' && after && byId.has(after)) {
    return placeRightOf(byId.get(after));
  }

  // 2. 连线来源画板右侧。
  const incomingLinks = (links ?? []).filter(link => link.to === boardId);
  for (const link of incomingLinks) {
    const source = byId.get(link.from);
    if (!source) continue;
    return placeRightOf(source);
  }

  // 计算所属容器的真实左缘与可用右缘。
  const minX = Math.min(...siblings.map(item => item.x));
  const maxRight = Math.max(...siblings.map(item => item.x + item.w));
  const minY = Math.min(...siblings.map(item => item.y));
  const maxY = Math.max(...siblings.map(item => item.y));
  const isMultiRow = (maxY - minY) >= headingHeight + rowGap;

  const hasExplicitContainer = Boolean(container?.explicit);
  const wrapLeft = hasExplicitContainer && Number.isFinite(container.left)
    ? container.left
    : (Number.isFinite(container?.left) && container.left < minX ? container.left : minX);

  let wrapRight = Infinity;
  if (hasExplicitContainer && Number.isFinite(container.right)) {
    wrapRight = Math.max(container.right, wrapLeft + w);
  } else if (Number.isFinite(container?.right)) {
    wrapRight = Math.max(container.right, wrapLeft + w);
  } else if (isMultiRow) {
    wrapRight = Math.max(maxRight, wrapLeft + w);
  }

  // 3. 最近新增兄弟右侧（siblings 按声明/加入顺序，末尾即最近新增兄弟）。
  const recent = siblings.at(-1);
  const recentNextX = recent.x + recent.w + colGap;
  if (recentNextX + w <= wrapRight && !collidersAt(recentNextX, recent.y).length) {
    return { x: recentNextX, y: recent.y };
  }

  // 若最近兄弟紧右侧被占据，尝试同一视觉行的最右端（不超容器宽度）。
  const recentRowItems = siblings.filter(item => Math.abs(item.y - recent.y) < headingHeight + rowGap);
  if (recentRowItems.length) {
    const rowRightmost = recentRowItems.reduce(
      (best, item) => (item.x + item.w > best.x + best.w ? item : best),
      recentRowItems[0],
    );
    const rowNextX = rowRightmost.x + rowRightmost.w + colGap;
    if (rowNextX + w <= wrapRight && !collidersAt(rowNextX, rowRightmost.y).length) {
      return { x: rowNextX, y: rowRightmost.y };
    }
  }

  // 4. 容器现有内容下方：换行左缘严格对齐所属容器左缘（wrapLeft），不再硬回 x = 0。
  const maxBottom = Math.max(...siblings.map(item => item.y + item.h));
  let wrapY = maxBottom + headingHeight + rowGap;
  let wrapX = wrapLeft;
  for (let guard = 0; guard < 100; guard++) {
    const hits = collidersAt(wrapX, wrapY);
    if (!hits.length) return { x: wrapX, y: wrapY };
    wrapX = Math.max(...hits.map(hit => hit.x + hit.w)) + colGap;
    if (wrapX + w > wrapRight) {
      wrapX = wrapLeft;
      wrapY = Math.max(...hits.map(hit => hit.y + hit.h)) + headingHeight + rowGap;
    }
  }
  return { x: wrapX, y: wrapY };
}
