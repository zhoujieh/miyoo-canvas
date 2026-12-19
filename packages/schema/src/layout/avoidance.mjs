/**
 * 前后端共享局部避让与显式 Section 自动外扩内核。
 */

import {
  BOARD_CLEARANCE,
  BOARD_GRID,
  BOARD_HEADING_HEIGHT,
  STANDARD_COL_GAP,
  STANDARD_ROW_GAP,
  boardBounds,
} from './constants.mjs';
import { boardLocalPosition, createSceneModel } from './scene-model.mjs';
import { computeSectionExpandItems, nodeRectOf } from './section.mjs';

const sameCoordinate = (a, b) => a === b || Boolean(a && b && a.x === b.x && a.y === b.y);

function targetGap(previousGap, clearance, maxGap) {
  if (!Number.isFinite(previousGap) || previousGap < clearance) return clearance;
  return Math.min(maxGap, previousGap);
}

function overlapsWithClearance(a, b, clearance, headingHeight) {
  const expanded = boardBounds(a, clearance, headingHeight);
  const rect = boardBounds(b, 0, headingHeight);
  return expanded.left < rect.right &&
    expanded.right > rect.left &&
    expanded.top < rect.bottom &&
    expanded.bottom > rect.top;
}

/**
 * 局部避让纯算法：当一个或多个画板尺寸变大时，仅顺势推开右侧或下方挡路的邻居，
 * 不重排其他分组或未冲突画板；画板改小时保持邻居原地不动。
 * 返回 { positions, before, movedIds }（positions/before 均以输入坐标系为准）。
 */
export function resolveLocalAvoidance(boards, resized, options = {}) {
  const clearance = options.clearance ?? BOARD_CLEARANCE;
  const headingHeight = options.headingHeight ?? BOARD_HEADING_HEIGHT;
  const maxColGap = options.maxColGap ?? STANDARD_COL_GAP;
  const maxRowGap = options.maxRowGap ?? STANDARD_ROW_GAP;
  const snap = Boolean(options.snap);
  const grid = options.grid ?? BOARD_GRID;

  const resizeById = new Map();
  for (const entry of resized ?? []) {
    if (entry?.id) resizeById.set(entry.id, entry);
  }
  if (!resizeById.size) return { positions: {}, before: {}, movedIds: [] };

  const state = new Map();
  const seeds = [];
  for (const board of boards ?? []) {
    if (!board?.id) continue;
    const nextSize = resizeById.get(board.id);
    const newW = nextSize?.w ?? board.w;
    const newH = nextSize?.h ?? board.h;
    const entry = {
      id: board.id,
      oldX: board.x,
      oldY: board.y,
      oldW: board.w,
      oldH: board.h,
      x: board.x,
      y: board.y,
      w: newW,
      h: newH,
    };
    state.set(board.id, entry);
    if (newW > board.w || newH > board.h) seeds.push(entry);
  }

  if (!seeds.length) return { positions: {}, before: {}, movedIds: [] };

  const align = value => (snap ? Math.ceil(value / grid) * grid : Math.round(value));
  const byOrder = (a, b) => (a.oldY - b.oldY) || (a.oldX - b.oldX);
  const queue = seeds.toSorted(byOrder);
  const queued = new Set(queue.map(item => item.id));
  const orderedPeers = [...state.values()].toSorted(byOrder);

  while (queue.length) {
    const mover = queue.shift();
    queued.delete(mover.id);

    for (const peer of orderedPeers) {
      if (peer.id === mover.id) continue;
      // 位于扩展源严格左侧或上方的画板不会被向右/下生长的画板新增遮挡，保持不动。
      if (peer.oldX + peer.oldW <= mover.oldX || peer.oldY + peer.oldH <= mover.oldY) continue;
      if (overlapsWithClearance(
        { x: mover.oldX, y: mover.oldY, w: mover.oldW, h: mover.oldH },
        { x: peer.oldX, y: peer.oldY, w: peer.oldW, h: peer.oldH },
        0,
        headingHeight,
      ) && byOrder(mover, peer) >= 0) continue;
      if (!overlapsWithClearance(mover, peer, clearance, headingHeight)) continue;

      const wasBelow = peer.oldY >= mover.oldY + mover.oldH;
      const wasRight = peer.oldX >= mover.oldX + mover.oldW;
      const grewDown = mover.y + mover.h > mover.oldY + mover.oldH;

      let nextX = peer.x;
      let nextY = peer.y;
      if (wasBelow && !(wasRight && !grewDown)) {
        const prevGapY = peer.oldY - (mover.oldY + mover.oldH + headingHeight);
        const gapY = targetGap(prevGapY, clearance, maxRowGap);
        nextY = Math.max(peer.y, align(mover.y + mover.h + headingHeight + gapY));
      } else if (wasRight || peer.oldX - mover.oldX >= peer.oldY - mover.oldY) {
        const prevGapX = peer.oldX - (mover.oldX + mover.oldW);
        const gapX = targetGap(prevGapX, clearance, maxColGap);
        nextX = Math.max(peer.x, align(mover.x + mover.w + gapX));
      } else {
        const prevGapY = peer.oldY - (mover.oldY + mover.oldH + headingHeight);
        const gapY = targetGap(prevGapY, clearance, maxRowGap);
        nextY = Math.max(peer.y, align(mover.y + mover.h + headingHeight + gapY));
      }

      if (nextX !== peer.x || nextY !== peer.y) {
        peer.x = nextX;
        peer.y = nextY;
        if (!queued.has(peer.id)) {
          queue.push(peer);
          queued.add(peer.id);
        }
      }
    }
  }

  const positions = {};
  const before = {};
  const movedIds = [];
  for (const entry of state.values()) {
    if (entry.x === entry.oldX && entry.y === entry.oldY) continue;
    positions[entry.id] = { x: entry.x, y: entry.y };
    before[entry.id] = { x: entry.oldX, y: entry.oldY };
    movedIds.push(entry.id);
  }
  return { positions, before, movedIds };
}

/**
 * 结合画布场景模型，按父容器分组计算改尺寸后的局部避让补丁，
 * 并映射为 layout.json nodes 的局部坐标 diff（含未显式定位板的 null 回滚）。
 */
export function computeLayoutAvoidance({ beforeCanvas, afterCanvas, layout, devices = {}, options = {} }) {
  const beforeModel = createSceneModel(beforeCanvas, layout, devices);
  const afterModel = createSceneModel(afterCanvas, layout, devices);
  const nodes = layout?.nodes ?? {};

  const beforeContainers = new Map();
  const resizedByContainer = new Map();

  for (const [id, beforeBoard] of beforeModel.boards.entries()) {
    const afterBoard = afterModel.boards.get(id);
    if (!afterBoard) continue;
    const containerKey = beforeBoard.parent ?? ':root';
    if (!beforeContainers.has(containerKey)) beforeContainers.set(containerKey, []);
    beforeContainers.get(containerKey).push({
      id,
      x: beforeBoard.x,
      y: beforeBoard.y,
      w: beforeBoard.w,
      h: beforeBoard.h,
    });
    if (afterBoard.w !== beforeBoard.w || afterBoard.h !== beforeBoard.h) {
      if (!resizedByContainer.has(containerKey)) resizedByContainer.set(containerKey, []);
      resizedByContainer.get(containerKey).push({ id, w: afterBoard.w, h: afterBoard.h });
    }
  }

  const afterPatch = {};
  const beforePatch = {};
  const movedIds = [];

  for (const [containerKey, resized] of resizedByContainer.entries()) {
    const groupBoards = beforeContainers.get(containerKey) ?? [];
    const hasExplicitPosition = groupBoards.some(item => (
      Object.hasOwn(nodes, item.id) && nodes[item.id] && Number.isFinite(nodes[item.id].x) && Number.isFinite(nodes[item.id].y)
    ));
    // 容器内全部画板均为自动流式排布时，afterModel 会按最新尺寸重排，避免把自动排布画板钉死到 layout.json。
    if (!hasExplicitPosition) continue;
    const result = resolveLocalAvoidance(groupBoards, resized, options);
    for (const id of result.movedIds) {
      const board = beforeModel.boards.get(id);
      const localAfter = boardLocalPosition(beforeModel, board, result.positions[id]);
      const existing = Object.hasOwn(nodes, id) && nodes[id] && Number.isFinite(nodes[id].x) && Number.isFinite(nodes[id].y)
        ? { x: nodes[id].x, y: nodes[id].y }
        : null;
      if (sameCoordinate(existing, localAfter)) continue;
      afterPatch[id] = localAfter;
      beforePatch[id] = existing;
      movedIds.push(id);
    }
  }

  return { after: afterPatch, before: beforePatch, movedIds };
}

/**
 * 画板新增、移动或改尺寸避让后，自动外扩包含越界子画板的显式 Section。
 * 供前端画布属性提交与 MCP 落位共同调用，保证 Section 尺寸唯一口径。
 */
export function mergeSectionAutoExpand({ beforeLayout, afterCanvas, afterNodes, beforeNodes, devices = {} }) {
  const existingNodes = beforeLayout?.nodes ?? {};
  const mergedNodes = { ...existingNodes };
  for (const [id, val] of Object.entries(afterNodes ?? {})) {
    if (val === null) delete mergedNodes[id];
    else mergedNodes[id] = { ...mergedNodes[id], ...val };
  }
  const model = createSceneModel(afterCanvas, { ...beforeLayout, nodes: mergedNodes }, devices);
  const nextAfter = { ...(afterNodes ?? {}) };
  const nextBefore = { ...(beforeNodes ?? {}) };
  for (const section of model.sections?.values() ?? []) {
    const items = computeSectionExpandItems({ section, model, existingNodes: mergedNodes });
    if (!items) continue;
    for (const item of items) {
      if (!Object.hasOwn(nextBefore, item.id)) nextBefore[item.id] = nodeRectOf(existingNodes[item.id]);
      nextAfter[item.id] = item.after;
    }
  }
  return { after: nextAfter, before: nextBefore };
}
