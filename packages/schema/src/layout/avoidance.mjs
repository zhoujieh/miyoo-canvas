/**
 * 前后端共享局部避让与显式 Section 自动外扩内核。
 */

import {
  BOARD_CLEARANCE,
  BOARD_GRID,
  BOARD_HEADING_HEIGHT,
  SECTION_GAP,
  STANDARD_COL_GAP,
  STANDARD_ROW_GAP,
  boardBounds,
} from './constants.mjs';
import { boardLocalPosition, createSceneModel } from './scene-model.mjs';
import {
  collectDirectChildren,
  computeSectionExpandItems,
  nodeRectOf,
  planSectionLayoutNodes,
  sectionParentOrigin,
} from './section.mjs';

/**
 * @param {any} a
 * @param {any} b
 */
const sameCoordinate = (a, b) => a === b || Boolean(a && b && a.x === b.x && a.y === b.y);

/**
 * @param {number} previousGap
 * @param {number} clearance
 * @param {number} maxGap
 */
function targetGap(previousGap, clearance, maxGap) {
  if (!Number.isFinite(previousGap) || previousGap < clearance) return clearance;
  return Math.min(maxGap, previousGap);
}

/**
 * @param {{ x: number, y: number, w: number, h: number }} a
 * @param {{ x: number, y: number, w: number, h: number }} b
 * @param {number} clearance
 * @param {number} headingHeight
 */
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
 * @param {any[]} boards
 * @param {any[]} resized
 * @param {{ clearance?: number, headingHeight?: number, maxColGap?: number, maxRowGap?: number, snap?: boolean, grid?: number }} [options]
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
  if (!resizeById.size) return { positions: /** @type {Record<string, any>} */ ({}), before: /** @type {Record<string, any>} */ ({}), movedIds: /** @type {string[]} */ ([]) };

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

  if (!seeds.length) return { positions: /** @type {Record<string, any>} */ ({}), before: /** @type {Record<string, any>} */ ({}), movedIds: /** @type {string[]} */ ([]) };

  /** @param {number} value */
  const align = value => (snap ? Math.ceil(value / grid) * grid : Math.round(value));
  /** @param {any} a @param {any} b */
  const byOrder = (a, b) => (a.oldY - b.oldY) || (a.oldX - b.oldX);
  const queue = seeds.toSorted(byOrder);
  const queued = new Set(queue.map(item => item.id));
  const orderedPeers = [...state.values()].toSorted(byOrder);

  while (queue.length) {
    /** @type {any} */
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

  /** @type {Record<string, any>} */
  const positions = {};
  /** @type {Record<string, any>} */
  const before = {};
  /** @type {string[]} */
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
 * @param {{ beforeCanvas: any, afterCanvas: any, layout: any, devices?: Record<string, any>, options?: any }} params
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

  /** @type {Record<string, any>} */
  const afterPatch = {};
  /** @type {Record<string, any>} */
  const beforePatch = {};
  /** @type {string[]} */
  const movedIds = [];

  for (const [containerKey, resized] of resizedByContainer.entries()) {
    const groupBoards = beforeContainers.get(containerKey) ?? [];
    const hasExplicitPosition = groupBoards.some(/** @param {any} item */ item => (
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
 * @param {any} model
 * @param {any} board
 */
function ownerContainerOfBoard(model, board) {
  let cur = board?.parent ?? null;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (model?.sections?.has?.(cur)) return undefined;
    const group = model?.groups?.get?.(cur);
    if (group && group.kind !== 'section') return group.id;
    const page = model?.pages?.get?.(cur);
    if (page) {
      cur = page.parent ?? null;
      continue;
    }
    break;
  }
  return null;
}

/**
 * 分组局部避让纯算法：仅在自动生成分组或组内画板变大触发分组自动外扩时调用。
 * 在同容器（同一父场景或顶层 `:overview`）内，将发生重叠（含安全距 `BOARD_CLEARANCE`）的
 * 右侧/下方对象顺势推开（推开分组时连同其全部子画板/子页面整体平移），支持级联推开右侧/下方邻居；
 * 不冲突对象 0px 位移，并保留原有 `w/h`。
 * 直接将避让补丁合入传入的 `beforeNodes` / `afterNodes`，返回 `{ movedIds, before, after }`。
 * @param {{ model: any, canvas?: any, existingNodes?: Record<string, any>, originalNodes?: Record<string, any>, seedSectionIds?: string[], beforeNodes?: Record<string, any>, afterNodes?: Record<string, any>, options?: any }} params
 */
export function resolveSectionAvoidance({
  model,
  canvas: _canvas,
  existingNodes = {},
  originalNodes = existingNodes,
  seedSectionIds = [],
  beforeNodes = {},
  afterNodes = {},
  options = {},
}) {
  const seedSet = new Set((seedSectionIds ?? []).filter(id => id && model?.sections?.has?.(id)));
  if (!seedSet.size) return { movedIds: /** @type {string[]} */ ([]), before: beforeNodes, after: afterNodes };

  const clearance = options.clearance ?? BOARD_CLEARANCE;
  const headingHeight = options.headingHeight ?? BOARD_HEADING_HEIGHT;
  const snap = Boolean(options.snap);
  const grid = options.grid ?? BOARD_GRID;
  /** @param {number} value */
  const align = value => (snap ? Math.ceil(value / grid) * grid : Math.round(value));

  const containers = new Set();
  for (const id of seedSet) {
    const sec = model.sections.get(id);
    containers.add(sec?.parent ?? null);
  }

  /** @param {any} a @param {any} b */
  const byOrder = (a, b) => (a.oldY - b.oldY) || (a.oldX - b.oldX) || ((a.isSeed ? 1 : 0) - (b.isSeed ? 1 : 0)) || a.id.localeCompare(b.id);
  /** @type {string[]} */
  const movedIds = [];

  for (const containerKey of containers) {
    const items = [];
    const byId = new Map();
    const seedQueue = [];

    for (const section of model.sections?.values?.() ?? []) {
      if ((section.parent ?? null) !== containerKey || !section.frame) continue;
      const isSeed = seedSet.has(section.id);
      const origRect = nodeRectOf(originalNodes?.[section.id]);
      const parentOrigin = sectionParentOrigin(model, section);
      const prevX = origRect ? parentOrigin.x + origRect.x : section.frame.x;
      const prevY = origRect ? parentOrigin.y + origRect.y : section.frame.y;
      const prevW = origRect?.w ?? section.frame.w;
      const prevH = origRect?.h ?? section.frame.h;
      const entry = {
        id: section.id,
        kind: 'section',
        isSeed,
        prevX,
        prevY,
        prevW,
        prevH,
        oldX: section.frame.x,
        oldY: section.frame.y,
        oldW: section.frame.w,
        oldH: section.frame.h,
        x: section.frame.x,
        y: section.frame.y,
        w: section.frame.w,
        h: section.frame.h,
      };
      items.push(entry);
      byId.set(entry.id, entry);
      if (isSeed) seedQueue.push(entry);
    }

    for (const board of model.boards?.values?.() ?? []) {
      const owner = ownerContainerOfBoard(model, board);
      if (owner !== containerKey) continue;
      const entry = {
        id: board.id,
        kind: 'board',
        isSeed: false,
        prevX: board.x,
        prevY: board.y,
        prevW: board.w,
        prevH: board.h,
        oldX: board.x,
        oldY: board.y,
        oldW: board.w,
        oldH: board.h,
        x: board.x,
        y: board.y,
        w: board.w,
        h: board.h,
      };
      items.push(entry);
      byId.set(entry.id, entry);
    }

    if (items.length < 2 || !seedQueue.length) continue;

    const queue = seedQueue.toSorted(byOrder);
    const queued = new Set(queue.map(item => item.id));
    const ordered = items.toSorted(byOrder);
    const maxSteps = items.length * items.length * 4 + 64;
    let steps = 0;

    while (queue.length && steps++ < maxSteps) {
      /** @type {any} */
      const current = queue.shift();
      queued.delete(current.id);

      for (const other of ordered) {
        if (other.id === current.id) continue;
        const anchor = byOrder(current, other) <= 0 ? current : other;
        const pushed = anchor === current ? other : current;

        const bothSections = anchor.kind === 'section' && pushed.kind === 'section';
        const overlapX = Math.min(anchor.x + anchor.w, pushed.x + pushed.w) - Math.max(anchor.x, pushed.x);
        const wasAbove = anchor.prevY + anchor.prevH <= pushed.prevY;
        const wasLeft = anchor.prevX + anchor.prevW <= pushed.prevX;
        const anchorGrewDown = anchor.y + anchor.h > anchor.prevY + anchor.prevH;
        const forceVertical = bothSections && overlapX > 0 && (
          (wasAbove && !wasLeft)
          || (!wasLeft && pushed.oldY > anchor.oldY && overlapX >= Math.min(anchor.w, pushed.w) * 0.5)
        );
        const forceHorizontal = bothSections && wasLeft && !wasAbove;

        const minGapY = headingHeight + clearance;
        const origGapY = pushed.prevY - (anchor.prevY + anchor.prevH);
        const gapY = bothSections && wasAbove
          ? Math.max(minGapY, Math.min(SECTION_GAP, origGapY))
          : minGapY;
        const origGapX = pushed.prevX - (anchor.prevX + anchor.prevW);
        const gapX = bothSections && wasLeft
          ? Math.max(clearance, Math.min(SECTION_GAP, origGapX))
          : clearance;

        const overlapped = overlapsWithClearance(anchor, pushed, clearance, headingHeight);
        const verticalPassed = forceVertical && wasAbove && anchorGrewDown && pushed.y < align(anchor.y + anchor.h + gapY);
        if (!overlapped && !verticalPassed) continue;

        const dxNeed = Math.max(0, align(anchor.x + anchor.w + gapX) - pushed.x);
        const dyNeed = Math.max(0, align(anchor.y + anchor.h + gapY) - pushed.y);
        if (dxNeed === 0 && dyNeed === 0) continue;

        if (forceVertical || (!forceHorizontal && dyNeed < dxNeed)) {
          pushed.y += dyNeed;
        } else {
          pushed.x += dxNeed;
        }
        if (!queued.has(pushed.id)) {
          queue.push(pushed);
          queued.add(pushed.id);
        }
        // 若被推开的不是 current，则继续以最新位置检查 current 的其他邻居（current 本身坐标未变无需重入队）。
      }
    }

    for (const entry of ordered) {
      const dx = entry.x - entry.oldX;
      const dy = entry.y - entry.oldY;
      if (dx === 0 && dy === 0) continue;
      movedIds.push(entry.id);

      if (entry.kind === 'section') {
        const peerSection = model.sections.get(entry.id);
        const patchItems = planSectionLayoutNodes({
          section: peerSection,
          nextFrame: { x: entry.x, y: entry.y, w: entry.oldW, h: entry.oldH },
          directChildren: collectDirectChildren(model, entry.id),
          existingNodes,
          shiftChildrenBy: { x: dx, y: dy },
          parentOrigin: sectionParentOrigin(model, peerSection),
        });
        for (const item of patchItems) {
          if (!Object.hasOwn(beforeNodes, item.id)) {
            beforeNodes[item.id] = nodeRectOf(originalNodes[item.id]);
          }
          afterNodes[item.id] = item.after;
        }
      } else {
        const board = model.boards.get(entry.id);
        if (!board) continue;
        const localAfter = boardLocalPosition(model, board, { x: entry.x, y: entry.y });
        /** @type {any} */
        const prev = nodeRectOf(existingNodes[entry.id]);
        if (!Object.hasOwn(beforeNodes, entry.id)) {
          beforeNodes[entry.id] = nodeRectOf(originalNodes[entry.id]);
        }
        afterNodes[entry.id] = {
          x: Math.round(localAfter.x),
          y: Math.round(localAfter.y),
          ...(Number.isFinite(prev?.w) ? { w: prev.w } : {}),
          ...(Number.isFinite(prev?.h) ? { h: prev.h } : {}),
        };
      }
    }
  }

  return { movedIds, before: beforeNodes, after: afterNodes };
}

/**
 * 画板新增、移动或改尺寸避让后，自动外扩包含越界子画板的显式 Section，
 * 并仅对本次实际发生尺寸外扩的 Section 触发同容器局部避让（不波及未外扩分组与不冲突对象）。
 * 供前端画布属性提交与 MCP 落位共同调用，保证 Section 尺寸与避让唯一口径。
 * @param {{ beforeLayout?: any, afterCanvas?: any, afterNodes?: Record<string, any>, beforeNodes?: Record<string, any>, devices?: Record<string, any> }} params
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
  const expandedSectionIds = [];
  for (const section of model.sections?.values() ?? []) {
    const items = computeSectionExpandItems({ section, model, existingNodes: mergedNodes });
    if (!items) continue;
    expandedSectionIds.push(section.id);
    for (const item of items) {
      if (!Object.hasOwn(nextBefore, item.id)) nextBefore[item.id] = nodeRectOf(existingNodes[item.id]);
      nextAfter[item.id] = item.after;
      mergedNodes[item.id] = { ...mergedNodes[item.id], ...item.after };
    }
  }
  if (expandedSectionIds.length > 0) {
    const expandedModel = createSceneModel(afterCanvas, { ...beforeLayout, nodes: mergedNodes }, devices);
    resolveSectionAvoidance({
      model: expandedModel,
      existingNodes: mergedNodes,
      originalNodes: existingNodes,
      seedSectionIds: expandedSectionIds,
      beforeNodes: nextBefore,
      afterNodes: nextAfter,
    });
  }
  return { after: nextAfter, before: nextBefore };
}
