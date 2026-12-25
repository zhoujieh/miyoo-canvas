/**
 * Figma 风格画布 Section（分组）容器的纯几何与持久化布局辅助模块（前后端共享内核）。
 *
 * 约定：
 * - 每个真实分组（非 `:ungrouped`）作为 layout.json 中 `nodes[groupId]` 的独立节点，
 *   显式保存世界坐标与尺寸 `{ x, y, w, h }`。
 * - Section 内部直接子画板 / 子页面（`parent === groupId`）在 layout.json 中保存相对 Section 原点的坐标。
 * - 尺寸唯一口径：显式保存 `w / h` + 子板超出自动外扩并写回；缺省时按子元素包围盒加内边距兜底，
 *   空分组使用默认最小尺寸。
 * - 兼容旧版 layout.json（无 Section 节点或缺少 `w / h`）：读取时不改动旧版 `group.x / group.y` 原点，
 *   视觉容器通过 `frame` 动态包裹子画板；首次拖动/缩放/迁移时按统一口径物化落盘。
 */

import {
  SECTION_BOARD_HEADING,
  SECTION_DEFAULT_HEIGHT,
  SECTION_DEFAULT_RADIUS,
  SECTION_DEFAULT_WIDTH,
  SECTION_DRAW_MIN_HEIGHT,
  SECTION_DRAW_MIN_WIDTH,
  SECTION_GAP,
  SECTION_MAX_RADIUS,
  SECTION_MIN_HEIGHT,
  SECTION_MIN_RADIUS,
  SECTION_MIN_WIDTH,
  SECTION_PADDING,
  SECTION_TOP_INSET,
  UNGROUPED_ID,
} from './constants.mjs';
import {
  boardsCapturedBySectionRect,
  classifySectionDrawCapture,
  createSectionId,
  findContainingSection,
  isSectionGroup,
  mergeSectionPreview,
  nextSectionTitle,
  planSectionDrawPreview,
  rectsIntersect,
  resolveDrawnSectionFrame,
  resolveGroupParentForBoards,
  sectionContentBounds,
  unionRects,
} from './section-draw.mjs';

export {
  SECTION_BOARD_HEADING,
  SECTION_DEFAULT_HEIGHT,
  SECTION_DEFAULT_RADIUS,
  SECTION_DEFAULT_WIDTH,
  SECTION_DRAW_MIN_HEIGHT,
  SECTION_DRAW_MIN_WIDTH,
  SECTION_GAP,
  SECTION_MAX_RADIUS,
  SECTION_MIN_HEIGHT,
  SECTION_MIN_RADIUS,
  SECTION_MIN_WIDTH,
  SECTION_PADDING,
  SECTION_TOP_INSET,
  UNGROUPED_ID,
  boardsCapturedBySectionRect,
  classifySectionDrawCapture,
  createSectionId,
  findContainingSection,
  isSectionGroup,
  mergeSectionPreview,
  nextSectionTitle,
  planSectionDrawPreview,
  rectsIntersect,
  resolveDrawnSectionFrame,
  resolveGroupParentForBoards,
  sectionContentBounds,
  unionRects,
};

const finite = value => typeof value === 'number' && Number.isFinite(value);

/**
 * 获取 Section 所属父场景的世界坐标原点；顶层 Section 返回 `{ x: 0, y: 0 }`。
 */
export function sectionParentOrigin(model, section) {
  if (!section?.parent) return { x: 0, y: 0 };
  const parent = model?.groups?.get(section.parent) ?? model?.sections?.get(section.parent);
  return {
    x: finite(parent?.x) ? parent.x : 0,
    y: finite(parent?.y) ? parent.y : 0,
  };
}

/**
 * 判断 layout.nodes 条目是否已具备显式 `{ x, y, w, h }` 尺寸。
 */
export function hasExplicitSectionSize(placed) {
  return Boolean(placed && finite(placed.x) && finite(placed.y) && finite(placed.w) && placed.w > 0 && finite(placed.h) && placed.h > 0);
}

/**
 * 提取 layout 节点完整矩形 `{ x, y, w?, h? }`；无效返回 null。
 */
export function nodeRectOf(node) {
  if (!node || !finite(node.x) || !finite(node.y)) return null;
  return {
    x: node.x,
    y: node.y,
    ...(finite(node.w) && node.w > 0 ? { w: node.w } : {}),
    ...(finite(node.h) && node.h > 0 ? { h: node.h } : {}),
  };
}

/**
 * 计算 Section 的世界坐标渲染矩形 `frame`。
 * - 显式 Section：以 `placed` 为基底，若子画板超出则向外并集扩展。
 * - 旧版 Section（缺节点或缺 `w/h`）：有子画板时按子画板包围盒加内边距；空分组按默认最小尺寸兜底。
 */
export function computeSectionFrame(group, boards, placed) {
  const explicit = hasExplicitSectionSize(placed);
  const content = sectionContentBounds(boards, { includeHeading: !explicit });
  const empty = !content;
  if (explicit) {
    const base = { x: placed.x, y: placed.y, w: placed.w, h: placed.h };
    const merged = content ? unionRects(base, content) : base;
    return { ...merged, empty, explicit: true };
  }
  if (content) {
    return { ...content, empty: false, explicit: false };
  }
  return {
    x: finite(group?.x) ? group.x : 0,
    y: finite(group?.y) ? group.y : 0,
    w: finite(placed?.w) && placed.w > 0 ? placed.w : SECTION_DEFAULT_WIDTH,
    h: finite(placed?.h) && placed.h > 0 ? placed.h : SECTION_DEFAULT_HEIGHT,
    empty: true,
    explicit: false,
  };
}

/**
 * 解析容器在自身局部坐标系下的内容区边界（供落位与换行共享）。
 */
export function resolveContainerPlacementBox(placed, frame = null, { origin = null, siblings = null } = {}) {
  if (hasExplicitSectionSize(placed)) {
    const frameLeft = frame && finite(frame.x) ? frame.x - placed.x : 0;
    const frameTop = frame && finite(frame.y) ? frame.y - placed.y : 0;
    const width = frame && finite(frame.w) && frame.w > 0 ? frame.w : placed.w;
    return {
      explicit: true,
      left: frameLeft + SECTION_PADDING,
      top: frameTop + SECTION_TOP_INSET,
      right: frameLeft + width - SECTION_PADDING,
      width,
      height: frame && finite(frame.h) && frame.h > 0 ? frame.h : placed.h,
    };
  }

  const validSiblings = Array.isArray(siblings)
    ? siblings.filter(item => item && finite(item.x) && finite(item.y) && finite(item.w) && finite(item.h))
    : [];
  if (validSiblings.length > 0) {
    const left = Math.min(...validSiblings.map(item => item.x));
    const top = Math.min(...validSiblings.map(item => item.y));
    const maxRight = Math.max(...validSiblings.map(item => item.x + item.w));
    const maxBottom = Math.max(...validSiblings.map(item => item.y + item.h));
    return {
      explicit: false,
      left,
      top,
      right: null,
      width: maxRight - left,
      height: maxBottom - top,
    };
  }

  if (
    frame && !frame.empty
    && finite(frame.x) && finite(frame.y)
    && finite(frame.w) && frame.w > 0
    && finite(frame.h) && frame.h > 0
  ) {
    const originX = finite(origin?.x) ? origin.x : (finite(placed?.x) ? placed.x : 0);
    const originY = finite(origin?.y) ? origin.y : (finite(placed?.y) ? placed.y : 0);
    return {
      explicit: false,
      left: frame.x - originX + SECTION_PADDING,
      top: frame.y - originY + SECTION_TOP_INSET,
      right: null,
      width: Math.max(0, frame.w - SECTION_PADDING * 2),
      height: Math.max(0, frame.h - SECTION_TOP_INSET - SECTION_PADDING),
    };
  }

  return { explicit: false, left: null, top: null, right: null, width: null, height: null };
}

/**
 * 判断两个矩形几何是否完全一致。
 */
export function sameRect(a, b) {
  return Boolean(a && b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);
}

/**
 * 计算将一个 Section 更新到目标世界矩形 `nextFrame`（且直接子节点保持各自目标世界坐标）所需的
 * `layout.nodes` 变更条目列表 `[{ id, before, after }]`。
 */
export function planSectionLayoutNodes({
  section,
  nextFrame,
  directChildren = [],
  existingNodes = {},
  shiftChildrenBy = { x: 0, y: 0 },
  alwaysIncludeIds = null,
  parentOrigin = { x: 0, y: 0 },
}) {
  const items = [];
  const oldNode = existingNodes[section.id];
  const beforeSection = nodeRectOf(oldNode);
  const originOffsetX = finite(parentOrigin?.x) ? parentOrigin.x : 0;
  const originOffsetY = finite(parentOrigin?.y) ? parentOrigin.y : 0;
  const afterWorld = {
    x: Math.round(nextFrame.x),
    y: Math.round(nextFrame.y),
    w: Math.max(SECTION_DRAW_MIN_WIDTH, Math.round(nextFrame.w)),
    h: Math.max(SECTION_DRAW_MIN_HEIGHT, Math.round(nextFrame.h)),
  };
  const afterSection = {
    x: Math.round(afterWorld.x - originOffsetX),
    y: Math.round(afterWorld.y - originOffsetY),
    w: afterWorld.w,
    h: afterWorld.h,
  };
  const oldOriginX = finite(section.x) ? section.x : 0;
  const oldOriginY = finite(section.y) ? section.y : 0;
  const isPureTranslate = hasExplicitSectionSize(oldNode)
    && Math.round(originOffsetX + oldNode.x) === Math.round(oldOriginX)
    && Math.round(originOffsetY + oldNode.y) === Math.round(oldOriginY)
    && afterWorld.x - Math.round(oldOriginX) === Math.round(shiftChildrenBy.x)
    && afterWorld.y - Math.round(oldOriginY) === Math.round(shiftChildrenBy.y);

  items.push({ id: section.id, before: beforeSection, after: afterSection });

  if (!isPureTranslate) {
    const dx = Math.round(shiftChildrenBy.x);
    const dy = Math.round(shiftChildrenBy.y);
    for (const child of directChildren) {
      if (!child?.id || !finite(child.x) || !finite(child.y)) continue;
      const targetWorldX = child.x + dx;
      const targetWorldY = child.y + dy;
      const nextLocal = {
        x: Math.round(targetWorldX - afterWorld.x),
        y: Math.round(targetWorldY - afterWorld.y),
      };
      const existingChild = nodeRectOf(existingNodes[child.id]);
      const forceInclude = Boolean(alwaysIncludeIds?.has?.(child.id));
      if (!forceInclude && existingChild && existingChild.x === nextLocal.x && existingChild.y === nextLocal.y) continue;
      items.push({
        id: child.id,
        before: existingChild,
        after: existingChild?.w || existingChild?.h
          ? { ...existingChild, ...nextLocal }
          : nextLocal,
      });
    }
  }
  return items;
}

/**
 * 批量将旧版 layout.json（缺少 Section 节点或缺少 `w / h`）平滑迁移为显式 Section 节点与相对子坐标。
 */
export function migrateLegacySections(canvas, layout, model) {
  const existingNodes = layout?.nodes ?? {};
  const nodesPatch = {};
  const beforePatch = {};
  const migratedIds = [];

  for (const group of canvas?.groups ?? []) {
    if (!group?.id || hasExplicitSectionSize(existingNodes[group.id])) continue;
    const section = model.sections?.get(group.id);
    if (!section?.frame) continue;
    const directChildren = collectDirectChildren(model, group.id);
    const items = planSectionLayoutNodes({
      section,
      nextFrame: section.frame,
      directChildren,
      existingNodes,
      parentOrigin: sectionParentOrigin(model, section),
    });
    for (const item of items) {
      if (!Object.hasOwn(beforePatch, item.id)) beforePatch[item.id] = item.before;
      nodesPatch[item.id] = item.after;
    }
    migratedIds.push(group.id);
  }
  return { nodesPatch, beforePatch, migratedIds };
}

/**
 * 收集归属指定 Section（`parent === sectionId`）的直接子节点（画板与页面），含世界坐标。
 */
export function collectDirectChildren(model, sectionId) {
  const list = [];
  for (const board of model.boards?.values() ?? []) {
    if (board.parent === sectionId) list.push(board);
  }
  for (const page of model.pages?.values() ?? []) {
    if (page.parent === sectionId) list.push(page);
  }
  return list;
}

/**
 * 收集指定 Section 内全部后代画板（含经 page 间接归属的画板），支持按 `overrides` 替换移动/缩放后的画板几何。
 */
export function collectSectionBoards(model, sectionId, overrides = null) {
  const list = [];
  for (const board of model.boards?.values() ?? []) {
    const owner = model.sectionOf ? model.sectionOf(board.id) : model.groupOf(board.id);
    if (owner !== sectionId) continue;
    const override = overrides instanceof Map ? overrides.get(board.id) : overrides?.[board.id];
    list.push(override ? { ...board, ...override } : board);
  }
  return list;
}

/**
 * 根据子画板的新位置计算显式 Section 是否需要自动外扩。
 */
export function computeSectionExpandItems({ section, model, existingNodes = {}, boardOverrides = null }) {
  if (!section || !hasExplicitSectionSize(existingNodes[section.id])) return null;
  const boards = collectSectionBoards(model, section.id, boardOverrides);
  const content = sectionContentBounds(boards, { includeHeading: false });
  if (!content) return null;
  const parentOrigin = sectionParentOrigin(model, section);
  const current = {
    x: parentOrigin.x + existingNodes[section.id].x,
    y: parentOrigin.y + existingNodes[section.id].y,
    w: existingNodes[section.id].w,
    h: existingNodes[section.id].h,
  };
  const expanded = unionRects(current, content);
  if (sameRect(current, expanded)) return null;
  const directChildren = collectDirectChildren(model, section.id).map(child => {
    const override = boardOverrides instanceof Map ? boardOverrides.get(child.id) : boardOverrides?.[child.id];
    return override ? { ...child, ...override } : child;
  });
  const overrideIds = boardOverrides instanceof Map
    ? new Set(boardOverrides.keys())
    : boardOverrides ? new Set(Object.keys(boardOverrides)) : null;
  return planSectionLayoutNodes({
    section,
    nextFrame: expanded,
    directChildren,
    existingNodes,
    alwaysIncludeIds: overrideIds,
    parentOrigin,
  });
}

/**
 * 通用 8 向（n/s/e/w 四边 + nw/ne/sw/se 四角）矩形缩放计算。
 */
export function resizeRect(
  origin,
  handle,
  delta,
  { minW = 24, minH = 24, maxW = Infinity, maxH = Infinity, minBounds = null, grid = 4, snap = true } = {},
) {
  const align = value => (snap ? Math.round(value / grid) * grid : Math.round(value));
  const dx = align(delta.x);
  const dy = align(delta.y);
  let left = origin.x;
  let top = origin.y;
  let right = origin.x + origin.w;
  let bottom = origin.y + origin.h;

  if (handle.includes('w')) left += dx;
  if (handle.includes('e')) right += dx;
  if (handle.includes('n')) top += dy;
  if (handle.includes('s')) bottom += dy;

  if (minBounds) {
    const minLeft = Math.floor(minBounds.x);
    const minTop = Math.floor(minBounds.y);
    const minRight = Math.ceil(minBounds.x + minBounds.w);
    const minBottom = Math.ceil(minBounds.y + minBounds.h);
    if (handle.includes('w')) left = Math.min(left, minLeft);
    if (handle.includes('e')) right = Math.max(right, minRight);
    if (handle.includes('n')) top = Math.min(top, minTop);
    if (handle.includes('s')) bottom = Math.max(bottom, minBottom);
  }

  if (right - left < minW) {
    if (handle.includes('w')) left = right - minW;
    else right = left + minW;
  } else if (right - left > maxW) {
    if (handle.includes('w')) left = right - maxW;
    else right = left + maxW;
  }

  if (bottom - top < minH) {
    if (handle.includes('n')) top = bottom - minH;
    else bottom = top + minH;
  } else if (bottom - top > maxH) {
    if (handle.includes('n')) top = bottom - maxH;
    else bottom = top + maxH;
  }

  return { x: left, y: top, w: right - left, h: bottom - top };
}

/**
 * 根据拖拽边角手柄与世界坐标位移计算 Section 缩放后的矩形。
 */
export function resizeSectionRect(origin, handle, delta, minBounds = null, { grid = 4, snap = true } = {}) {
  return resizeRect(origin, handle, delta, {
    minW: SECTION_DRAW_MIN_WIDTH,
    minH: SECTION_DRAW_MIN_HEIGHT,
    minBounds,
    grid,
    snap,
  });
}
