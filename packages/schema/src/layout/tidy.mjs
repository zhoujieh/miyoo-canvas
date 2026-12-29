/**
 * 用户主动触发的「自动整理」纯算法（绝不交由 Agent/MCP 自动调用）。
 *
 * 输出可直接交给 `boardMoves.moveNodes(items, etag)` 原子落盘并完整接入 ⌘Z/Ctrl+Z 撤销栈。
 */

import {
  BOARD_GRID,
  BOARD_HEADING_HEIGHT,
  OVERVIEW_ID,
  SECTION_GAP,
  SECTION_MIN_HEIGHT,
  SECTION_MIN_WIDTH,
  SECTION_PADDING,
  SECTION_TOP_INSET,
  STANDARD_COL_GAP,
  STANDARD_ROW_GAP,
  UNGROUPED_ID,
} from './constants.mjs';
import { resolveSectionAvoidance } from './avoidance.mjs';
import { flowLayout } from './placement.mjs';
import { boardLocalPosition, createSceneModel } from './scene-model.mjs';
import {
  collectDirectChildren,
  collectSectionBoards,
  computeSectionExpandItems,
  hasExplicitSectionSize,
  nodeRectOf,
  planSectionLayoutNodes,
  sectionContentBounds,
  sectionParentOrigin,
} from './section.mjs';

/** @param {number} value */
const alignGrid = value => Math.round(value / BOARD_GRID) * BOARD_GRID;

/**
 * @param {any} a
 * @param {any} b
 */
function sameNodeRect(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/**
 * 将一组无连线画板按视觉阅读顺序（行带 y 优先，同行按 x）整理为整齐网格。
 * @param {any[]} boards
 * @param {{ startX: number, startY: number, maxWidth?: number | null, colGap?: number, rowGap?: number }} options
 */
function arrangeBoardsGrid(boards, { startX, startY, maxWidth = null, colGap = STANDARD_COL_GAP, rowGap = STANDARD_ROW_GAP }) {
  if (!boards.length) return new Map();
  // 按视觉行聚类：y 差在行高阈值以内归为同一行，保持用户原有大致阅读顺序。
  const sorted = [...boards].sort((a, b) => (a.y - b.y) || (a.x - b.x));
  /** @type {Array<{ anchorY: number, minH: number, items: any[] }>} */
  const visualRows = [];
  for (const board of sorted) {
    const currentRow = visualRows.at(-1);
    if (!currentRow || Math.abs(board.y - currentRow.anchorY) >= Math.min(board.h, currentRow.minH) * 0.5) {
      visualRows.push({ anchorY: board.y, minH: board.h, items: [board] });
    } else {
      currentRow.items.push(board);
      currentRow.minH = Math.min(currentRow.minH, board.h);
    }
  }
  const ordered = visualRows.flatMap(row => row.items.sort((a, b) => a.x - b.x));

  const positions = new Map();
  const maxCols = maxWidth
    ? Infinity
    : (ordered.length <= 4 ? ordered.length : Math.ceil(Math.sqrt(ordered.length)));

  let cursorX = startX;
  let cursorY = startY;
  let rowHeight = 0;
  let colCount = 0;

  for (const board of ordered) {
    const exceedsWidth = Boolean(maxWidth && colCount > 0 && (cursorX - startX + board.w > maxWidth));
    const exceedsCols = colCount >= maxCols;
    if (colCount > 0 && (exceedsWidth || exceedsCols)) {
      cursorX = startX;
      cursorY = alignGrid(cursorY + rowHeight + BOARD_HEADING_HEIGHT + rowGap);
      rowHeight = 0;
      colCount = 0;
    }
    positions.set(board.id, { x: alignGrid(cursorX), y: alignGrid(cursorY) });
    cursorX = alignGrid(cursorX + board.w + colGap);
    rowHeight = Math.max(rowHeight, board.h);
    colCount += 1;
  }
  return positions;
}

/**
 * 为一组画板计算整理后的坐标（有内部连线走正向拓扑 flowLayout，无内部连线走整齐网格）。
 * @param {any[]} boards
 * @param {any[]} links
 * @param {{ startX: number, startY: number, maxWidth?: number | null, colGap?: number, rowGap?: number }} options
 */
function arrangeBoardSet(boards, links, { startX, startY, maxWidth = null, colGap = STANDARD_COL_GAP, rowGap = STANDARD_ROW_GAP }) {
  if (!boards.length) return new Map();
  const idSet = new Set(boards.map(board => board.id));
  const internalLinks = (links ?? []).filter(link => idSet.has(link.from) && idSet.has(link.to) && link.from !== link.to);
  if (internalLinks.length > 0) {
    const normalized = boards.map(board => ({ id: board.id, parent: ':tidy', w: board.w, h: board.h }));
    const raw = flowLayout(normalized, internalLinks, {
      x: alignGrid(startX),
      y: alignGrid(startY),
      columnGap: colGap,
      rowGap,
    });
    return new Map(Object.entries(raw).map(([id, pos]) => [id, { x: alignGrid(pos.x), y: alignGrid(pos.y) }]));
  }
  return arrangeBoardsGrid(boards, { startX: alignGrid(startX), startY: alignGrid(startY), maxWidth, colGap, rowGap });
}

/**
 * @param {string} id
 * @param {{ x: number, y: number }} nextPos
 * @param {Record<string, any>} existingNodes
 */
function buildNodeItem(id, nextPos, existingNodes) {
  const before = nodeRectOf(existingNodes[id]);
  const after = before?.w || before?.h
    ? { ...before, x: Math.round(nextPos.x), y: Math.round(nextPos.y) }
    : { x: Math.round(nextPos.x), y: Math.round(nextPos.y) };
  if (sameNodeRect(before, after)) return null;
  return { id, before, after };
}

/**
 * 整理单个 Section 内的全部直接子画板，并在显式 Section 时同步对齐/扩展其容器边界。
 * @param {{ sectionId: string, model: any, links: any[], existingNodes: Record<string, any>, colGap: number, rowGap: number }} params
 */
function planSectionArrange({ sectionId, model, links, existingNodes, colGap, rowGap }) {
  const section = model.sections?.get(sectionId);
  if (!section) return { items: [], movedBoardIds: [], nextFrame: null };

  const directBoards = [...(model.boards?.values() ?? [])].filter(board => board.parent === sectionId);
  if (!directBoards.length) return { items: [], movedBoardIds: [], nextFrame: section.frame ?? null };

  const explicit = hasExplicitSectionSize(existingNodes[sectionId]);
  const startX = explicit ? SECTION_PADDING : 0;
  const startY = explicit ? SECTION_TOP_INSET : 0;
  const usableWidth = explicit && existingNodes[sectionId].w > SECTION_PADDING * 2 + Math.max(...directBoards.map(b => b.w)) * 2
    ? existingNodes[sectionId].w - SECTION_PADDING * 2
    : null;

  const arrangedLocal = arrangeBoardSet(directBoards, links, {
    startX,
    startY,
    maxWidth: usableWidth,
    colGap,
    rowGap,
  });

  const itemsById = new Map();
  const movedBoardIds = [];
  const arrangedWorldBoards = [];

  for (const board of directBoards) {
    const localPos = arrangedLocal.get(board.id);
    if (!localPos) continue;
    const item = buildNodeItem(board.id, localPos, existingNodes);
    if (item) {
      itemsById.set(board.id, item);
      movedBoardIds.push(board.id);
    }
    arrangedWorldBoards.push({
      ...board,
      x: section.x + localPos.x,
      y: section.y + localPos.y,
    });
  }

  let nextFrame = section.frame ?? null;
  if (explicit) {
    // 同步收集间接后代画板（如 page 子板）确保外框完整包裹全部组内画板。
    const allBoards = [
      ...arrangedWorldBoards,
      ...[...(model.boards?.values() ?? [])].filter(b => {
        const owner = model.sectionOf ? model.sectionOf(b.id) : model.groupOf(b.id);
        return owner === sectionId && b.parent !== sectionId;
      }),
    ];
    const content = sectionContentBounds(allBoards, { includeHeading: false });
    if (content) {
      const parentOrigin = sectionParentOrigin(model, section);
      const localOriginX = existingNodes[sectionId].x;
      const localOriginY = existingNodes[sectionId].y;
      const worldOriginX = parentOrigin.x + localOriginX;
      const worldOriginY = parentOrigin.y + localOriginY;
      const targetW = Math.max(SECTION_MIN_WIDTH, Math.round(Math.max(content.x + content.w - worldOriginX, content.w)));
      const targetH = Math.max(SECTION_MIN_HEIGHT, Math.round(Math.max(content.y + content.h - worldOriginY, content.h)));
      const beforeSec = nodeRectOf(existingNodes[sectionId]);
      const afterSec = { x: localOriginX, y: localOriginY, w: targetW, h: targetH };
      nextFrame = { x: worldOriginX, y: worldOriginY, w: targetW, h: targetH };
      if (!sameNodeRect(beforeSec, afterSec)) {
        itemsById.set(sectionId, { id: sectionId, before: beforeSec, after: afterSec });
      }
    }
  } else {
    const content = sectionContentBounds(arrangedWorldBoards, { includeHeading: true });
    if (content) nextFrame = content;
  }

  return { items: [...itemsById.values()], movedBoardIds, nextFrame };
}

/**
 * 规划用户主动触发的「自动整理」布局补丁。
 *
 * @param {object} params
 * @param {any} params.model - createSceneModel 生成的场景模型
 * @param {any[]} [params.links] - canvas.links 连线数组
 * @param {Record<string, any>} [params.existingNodes] - layout.nodes 现有显式坐标
 * @param {{ kind: 'section', sectionId: string } | { kind: 'sections', sectionIds: string[] } | { kind: 'selection', boardIds: string[] } | { kind: 'scene', sceneId: string }} params.scope
 * @param {number} [params.colGap]
 * @param {number} [params.rowGap]
 * @returns {{ items: Array<{ id: string, before: any, after: any }>, movedBoardIds: string[] }}
 */
export function planAutoArrange({
  model,
  links = [],
  existingNodes = {},
  scope,
  colGap = STANDARD_COL_GAP,
  rowGap = STANDARD_ROW_GAP,
}) {
  if (!model || !scope) return { items: [], movedBoardIds: [] };

  // 1. 按指定 Section 整理。
  if (scope.kind === 'section' && scope.sectionId) {
    const { items, movedBoardIds } = planSectionArrange({
      sectionId: scope.sectionId,
      model,
      links,
      existingNodes,
      colGap,
      rowGap,
    });
    return { items, movedBoardIds };
  }

  // 1b. 多选 ≥2 个 Section：作为刚体锚定选区左上角整齐排开（不动内部画板坐标与容器尺寸，未选中对象不动）。
  if (scope.kind === 'sections') {
    const uniqueIds = [...new Set(scope.sectionIds ?? [])];
    const selectedSections = uniqueIds
      .map(id => model.sections?.get(id))
      .filter(sec => sec?.frame);
    if (selectedSections.length < 2) return { items: [], movedBoardIds: [] };

    const originX = alignGrid(Math.min(...selectedSections.map(sec => sec.frame.x)));
    const originY = alignGrid(Math.min(...selectedSections.map(sec => sec.frame.y)));
    const orderedSections = [...selectedSections].sort((a, b) => (a.frame.y - b.frame.y) || (a.frame.x - b.frame.x));
    const itemsById = new Map();
    let cursorY = originY;

    for (const section of orderedSections) {
      const frame = section.frame;
      const targetWorldX = originX;
      const targetWorldY = alignGrid(cursorY);
      const explicit = hasExplicitSectionSize(existingNodes[section.id]);
      if (explicit) {
        const parentOrigin = sectionParentOrigin(model, section);
        /** @type {any} */
        const beforeSec = nodeRectOf(existingNodes[section.id]);
        const afterSec = {
          x: Math.round(targetWorldX - parentOrigin.x),
          y: Math.round(targetWorldY - parentOrigin.y),
          w: Math.round(beforeSec.w),
          h: Math.round(beforeSec.h),
        };
        if (!sameNodeRect(beforeSec, afterSec)) {
          itemsById.set(section.id, { id: section.id, before: beforeSec, after: afterSec });
        }
      } else {
        const dx = Math.round(targetWorldX - frame.x);
        const dy = Math.round(targetWorldY - frame.y);
        if (dx !== 0 || dy !== 0) {
          const patchItems = planSectionLayoutNodes({
            section,
            nextFrame: { x: targetWorldX, y: targetWorldY, w: Math.round(frame.w), h: Math.round(frame.h) },
            directChildren: collectDirectChildren(model, section.id),
            existingNodes,
            shiftChildrenBy: { x: dx, y: dy },
            parentOrigin: sectionParentOrigin(model, section),
          });
          for (const item of patchItems) {
            if (!sameNodeRect(item.before, item.after)) {
              itemsById.set(item.id, item);
            }
          }
        }
      }
      cursorY = targetWorldY + Math.round(frame.h) + SECTION_GAP;
    }

    return { items: [...itemsById.values()], movedBoardIds: [] };
  }

  // 2. 按多选画板范围整理（锚定选区左上角，支持跨容器并自动外扩显式 Section）。
  if (scope.kind === 'selection') {
    const uniqueIds = [...new Set(scope.boardIds ?? [])];
    const selectedBoards = uniqueIds.map(id => model.boards?.get(id)).filter(Boolean);
    if (selectedBoards.length < 2) return { items: [], movedBoardIds: [] };

    const originX = alignGrid(Math.min(...selectedBoards.map(board => board.x)));
    const originY = alignGrid(Math.min(...selectedBoards.map(board => board.y)));
    const arrangedWorld = arrangeBoardSet(selectedBoards, links, {
      startX: originX,
      startY: originY,
      colGap,
      rowGap,
    });

    const itemsById = new Map();
    const movedBoardIds = [];
    const worldOverrides = new Map();
    const touchedSections = new Set();

    for (const board of selectedBoards) {
      const worldPos = arrangedWorld.get(board.id);
      if (!worldPos) continue;
      worldOverrides.set(board.id, worldPos);
      const localPos = boardLocalPosition(model, board, worldPos);
      const item = buildNodeItem(board.id, localPos, existingNodes);
      if (item) {
        itemsById.set(board.id, item);
        movedBoardIds.push(board.id);
      }
      const sid = model.sectionOf ? model.sectionOf(board.id) : model.groupOf(board.id);
      if (sid && model.sections?.has(sid)) touchedSections.add(sid);
    }

    // 若整理后的选中画板超出其所属显式 Section，同步外扩该 Section。
    for (const sectionId of touchedSections) {
      const section = model.sections.get(sectionId);
      const expandItems = computeSectionExpandItems({
        section,
        model,
        existingNodes,
        boardOverrides: worldOverrides,
      });
      if (!expandItems) continue;
      for (const item of expandItems) {
        if (!sameNodeRect(item.before, item.after)) {
          itemsById.set(item.id, item);
        }
      }
    }

    return { items: [...itemsById.values()], movedBoardIds };
  }

  // 3. 按当前场景视图整理（单个 Section、未分组或总览）。
  if (scope.kind === 'scene' && scope.sceneId) {
    if (model.sections?.has(scope.sceneId)) {
      const { items, movedBoardIds } = planSectionArrange({
        sectionId: scope.sceneId,
        model,
        links,
        existingNodes,
        colGap,
        rowGap,
      });
      return { items, movedBoardIds };
    }

    if (scope.sceneId === UNGROUPED_ID) {
      const ungroupedBoards = [...(model.boards?.values() ?? [])].filter(board => !board.parent);
      if (!ungroupedBoards.length) return { items: [], movedBoardIds: [] };
      const arranged = arrangeBoardSet(ungroupedBoards, links, { startX: 0, startY: 0, colGap, rowGap });
      const items = [];
      const movedBoardIds = [];
      for (const board of ungroupedBoards) {
        const localPos = arranged.get(board.id);
        if (!localPos) continue;
        const item = buildNodeItem(board.id, localPos, existingNodes);
        if (item) {
          items.push(item);
          movedBoardIds.push(board.id);
        }
      }
      return { items, movedBoardIds };
    }

    if (scope.sceneId === OVERVIEW_ID || model.groups?.has(scope.sceneId)) {
      const isOverview = scope.sceneId === OVERVIEW_ID;
      const parentGroup = isOverview ? null : model.groups.get(scope.sceneId);
      const parentOriginY = Number.isFinite(parentGroup?.y) ? parentGroup.y : 0;
      const itemsById = new Map();
      const movedBoardIds = [];
      const sections = [...(model.sections?.values() ?? [])].filter(sec => (
        isOverview ? !sec.parent : sec.parent === scope.sceneId
      ));
      let nextSectionY = 0;

      // 将每个 Section 当作刚体纵向整齐排开（统一留出 SECTION_GAP = 320px 净距），完全不动其内部画板坐标与容器尺寸。
      const orderedSections = [...sections].sort((a, b) => (a.frame.y - b.frame.y) || (a.frame.x - b.frame.x));
      let hasExplicitOrPlaced = false;
      for (const section of orderedSections) {
        const explicit = hasExplicitSectionSize(existingNodes[section.id]);
        const frame = section.frame;
        if (explicit && frame) {
          const targetY = alignGrid(nextSectionY);
          /** @type {any} */
          const beforeSec = nodeRectOf(existingNodes[section.id]);
          const afterSec = { x: 0, y: targetY, w: Math.round(beforeSec.w), h: Math.round(beforeSec.h) };
          if (!sameNodeRect(beforeSec, afterSec)) {
            itemsById.set(section.id, { id: section.id, before: beforeSec, after: afterSec });
          }
          nextSectionY = targetY + Math.round(frame.h) + SECTION_GAP;
          hasExplicitOrPlaced = true;
        } else if (frame) {
          const localBottom = frame.y + frame.h - parentOriginY;
          nextSectionY = Math.max(nextSectionY, localBottom + SECTION_GAP);
          hasExplicitOrPlaced = true;
        }
      }

      const freeBoards = [...(model.boards?.values() ?? [])].filter(board => (
        isOverview ? !board.parent : board.parent === scope.sceneId
      ));
      if (freeBoards.length) {
        const startY = hasExplicitOrPlaced ? alignGrid(nextSectionY) : 0;
        const arranged = arrangeBoardSet(freeBoards, links, { startX: 0, startY, colGap, rowGap });
        for (const board of freeBoards) {
          const localPos = arranged.get(board.id);
          if (!localPos) continue;
          const item = buildNodeItem(board.id, localPos, existingNodes);
          if (item) {
            itemsById.set(board.id, item);
            movedBoardIds.push(board.id);
          }
        }
      }

      return { items: [...itemsById.values()], movedBoardIds };
    }
  }

  return { items: [], movedBoardIds: [] };
}

/** @param {any} frame */
function roundFrame(frame) {
  if (!frame) return null;
  return {
    x: Math.round(frame.x),
    y: Math.round(frame.y),
    w: Math.round(frame.w),
    h: Math.round(frame.h),
  };
}

/**
 * @param {any[]} items
 * @param {{ workingNodes: Record<string, any>, beforeNodes: Record<string, any>, afterNodes: Record<string, any>, originalNodes: Record<string, any> }} state
 */
function applyPlannedItems(items, { workingNodes, beforeNodes, afterNodes, originalNodes }) {
  for (const item of items) {
    if (!Object.hasOwn(beforeNodes, item.id)) {
      beforeNodes[item.id] = nodeRectOf(originalNodes[item.id]);
    }
    afterNodes[item.id] = item.after;
    workingNodes[item.id] = item.after;
  }
}

/**
 * 显式重排或收紧一个或多个 Section（内部画板重排或保持原位，四周按 100px 收紧外框，并在必要时联动兄弟 Section 避让）。
 *
 * - `fitOnly: false`（默认）：复用 `planAutoArrange({ scope: { kind: 'section', sectionId } })` 重排内部画板并收紧外框；
 * - `fitOnly: true`：不动内部画板相对坐标与世界位置，仅按内容包围盒 + 100px 四周内边距收紧外框。
 * - 不破坏其他未指定 Section 的内部相对排布。
 * @param {{ canvas?: any, layout?: any, devices?: Record<string, any>, sectionIds?: string[], fitOnly?: boolean, colGap?: number, rowGap?: number }} [params]
 */
export function planArrangeSections({
  canvas = {},
  layout = { nodes: {} },
  devices = {},
  sectionIds = [],
  fitOnly = false,
  colGap = STANDARD_COL_GAP,
  rowGap = STANDARD_ROW_GAP,
} = {}) {
  const uniqueIds = [...new Set((sectionIds ?? []).filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))];
  if (!uniqueIds.length) {
    throw new Error('请至少指定一个 sectionId 或 sectionIds');
  }

  const originalNodes = layout?.nodes ?? {};
  const initialModel = createSceneModel(canvas, layout, devices);
  const groupById = new Map((canvas?.groups ?? []).map(/** @param {any} group */ group => [group.id, group]));
  const pageIds = new Set((canvas?.pages ?? []).map(/** @param {any} page */ page => page.id));
  const boardIds = new Set((canvas?.scenes ?? []).map(/** @param {any} scene */ scene => scene.id));
  const linkIds = new Set((canvas?.links ?? []).map(/** @param {any} link */ link => link.id));

  for (const id of uniqueIds) {
    if (!initialModel.sections?.has(id)) {
      if (groupById.has(id)) {
        throw new Error(`节点「${id}」是顶层导航场景，不是分组 Section（kind: "section"）`);
      }
      if (boardIds.has(id)) throw new Error(`节点「${id}」是画板，不是分组 Section`);
      if (pageIds.has(id)) throw new Error(`节点「${id}」是页面，不是分组 Section`);
      if (linkIds.has(id)) throw new Error(`节点「${id}」是连线，不是分组 Section`);
      throw new Error(`找不到分组 Section：${id}`);
    }
    const boards = collectSectionBoards(initialModel, id);
    if (!boards.length) {
      throw new Error(`分组 Section「${id}」为空，没有可重排或收紧的画板`);
    }
  }

  const workingNodes = Object.fromEntries(
    Object.entries(originalNodes).map(([id, value]) => [id, value ? { ...value } : value]),
  );
  /** @type {Record<string, any>} */
  const beforeNodes = {};
  /** @type {Record<string, any>} */
  const afterNodes = {};
  const sectionMeta = [];

  for (const id of uniqueIds) {
    const curModel = createSceneModel(canvas, { ...layout, nodes: workingNodes }, devices);
    const section = curModel.sections.get(id);
    const beforeFrame = roundFrame(section?.frame);
    let movedBoardCount = 0;

    if (!fitOnly) {
      const arranged = planAutoArrange({
        model: curModel,
        links: canvas?.links ?? [],
        existingNodes: workingNodes,
        scope: { kind: 'section', sectionId: id },
        colGap,
        rowGap,
      });
      movedBoardCount = arranged.movedBoardIds.length;
      applyPlannedItems(arranged.items, { workingNodes, beforeNodes, afterNodes, originalNodes });

      // 旧版无显式 w/h 的 Section：重排后按 100px 四周内边距物化显式外框节点。
      if (!hasExplicitSectionSize(workingNodes[id])) {
        const postModel = createSceneModel(canvas, { ...layout, nodes: workingNodes }, devices);
        const postSection = postModel.sections.get(id);
        const content = sectionContentBounds(collectSectionBoards(postModel, id), { includeHeading: false });
        if (postSection && content) {
          const nextFrame = {
            x: Math.round(content.x),
            y: Math.round(content.y),
            w: Math.max(SECTION_MIN_WIDTH, Math.round(content.w)),
            h: Math.max(SECTION_MIN_HEIGHT, Math.round(content.h)),
          };
          const materializeItems = planSectionLayoutNodes({
            section: postSection,
            nextFrame,
            directChildren: collectDirectChildren(postModel, id),
            existingNodes: workingNodes,
            parentOrigin: sectionParentOrigin(postModel, postSection),
          });
          applyPlannedItems(materializeItems, { workingNodes, beforeNodes, afterNodes, originalNodes });
        }
      }
    } else {
      const allBoards = collectSectionBoards(curModel, id);
      const content = sectionContentBounds(allBoards, { includeHeading: false });
      if (section && content) {
        const nextFrame = {
          x: Math.round(content.x),
          y: Math.round(content.y),
          w: Math.max(SECTION_MIN_WIDTH, Math.round(content.w)),
          h: Math.max(SECTION_MIN_HEIGHT, Math.round(content.h)),
        };
        const fitItems = planSectionLayoutNodes({
          section,
          nextFrame,
          directChildren: collectDirectChildren(curModel, id),
          existingNodes: workingNodes,
          parentOrigin: sectionParentOrigin(curModel, section),
        });
        const filtered = fitItems.filter(item => !sameNodeRect(nodeRectOf(workingNodes[item.id]), item.after));
        applyPlannedItems(filtered, { workingNodes, beforeNodes, afterNodes, originalNodes });
      }
    }

    sectionMeta.push({ sectionId: id, title: section?.title ?? id, beforeFrame, movedBoardCount });
  }

  const postArrangeModel = createSceneModel(canvas, { ...layout, nodes: workingNodes }, devices);
  const avoidanceSeedIds = sectionMeta
    .filter(meta => {
      const before = meta.beforeFrame;
      const after = roundFrame(postArrangeModel.sections.get(meta.sectionId)?.frame);
      if (!before || !after) return false;
      return (
        after.x < before.x
        || after.y < before.y
        || after.x + after.w > before.x + before.w
        || after.y + after.h > before.y + before.h
      );
    })
    .map(meta => meta.sectionId);
  const avoidance = avoidanceSeedIds.length
    ? resolveSectionAvoidance({
        model: postArrangeModel,
        canvas,
        existingNodes: workingNodes,
        originalNodes,
        seedSectionIds: avoidanceSeedIds,
        beforeNodes,
        afterNodes,
      })
    : { movedIds: [] };

  const finalNodes = { ...workingNodes };
  for (const [id, value] of Object.entries(afterNodes)) {
    finalNodes[id] = value;
  }
  const finalModel = createSceneModel(canvas, { ...layout, nodes: finalNodes }, devices);
  const targetSet = new Set(uniqueIds);

  const sections = sectionMeta.map(meta => {
    const finalFrame = roundFrame(finalModel.sections.get(meta.sectionId)?.frame);
    const resized = Boolean(
      meta.beforeFrame && finalFrame
      && (meta.beforeFrame.w !== finalFrame.w || meta.beforeFrame.h !== finalFrame.h),
    );
    return {
      sectionId: meta.sectionId,
      title: meta.title,
      movedBoardCount: meta.movedBoardCount,
      beforeFrame: meta.beforeFrame,
      frame: finalFrame,
      resized,
    };
  });

  const avoidedSections = (avoidance.movedIds ?? [])
    .filter(id => !targetSet.has(id) && finalModel.sections?.has(id))
    .map(id => {
      const sec = finalModel.sections.get(id);
      return {
        sectionId: id,
        title: sec?.title ?? id,
        frame: roundFrame(sec?.frame),
      };
    });

  return {
    fitOnly: Boolean(fitOnly),
    changed: Object.keys(afterNodes).length > 0,
    totalMovedBoards: sections.reduce((sum, item) => sum + item.movedBoardCount, 0),
    sections,
    avoidedSections,
    before: beforeNodes,
    after: afterNodes,
    nodes: finalNodes,
  };
}
