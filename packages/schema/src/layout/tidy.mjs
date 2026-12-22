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
import { flowLayout } from './placement.mjs';
import { boardLocalPosition } from './scene-model.mjs';
import {
  collectDirectChildren,
  computeSectionExpandItems,
  hasExplicitSectionSize,
  nodeRectOf,
  planSectionLayoutNodes,
  sectionContentBounds,
  sectionParentOrigin,
  unionRects,
} from './section.mjs';

const alignGrid = value => Math.round(value / BOARD_GRID) * BOARD_GRID;

function sameNodeRect(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/**
 * 将一组无连线画板按视觉阅读顺序（行带 y 优先，同行按 x）整理为整齐网格。
 */
function arrangeBoardsGrid(boards, { startX, startY, maxWidth = null, colGap = STANDARD_COL_GAP, rowGap = STANDARD_ROW_GAP }) {
  if (!boards.length) return new Map();
  // 按视觉行聚类：y 差在行高阈值以内归为同一行，保持用户原有大致阅读顺序。
  const sorted = [...boards].sort((a, b) => (a.y - b.y) || (a.x - b.x));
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
 * @param {object} params.model - createSceneModel 生成的场景模型
 * @param {Array} [params.links] - canvas.links 连线数组
 * @param {object} [params.existingNodes] - layout.nodes 现有显式坐标
 * @param {{ kind: 'section', sectionId: string } | { kind: 'selection', boardIds: string[] } | { kind: 'scene', sceneId: string }} params.scope
 * @returns {{ items: Array<{ id: string, before: object|null, after: object }>, movedBoardIds: string[] }}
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
