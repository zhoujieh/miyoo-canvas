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
};

const finite = value => typeof value === 'number' && Number.isFinite(value);

/**
 * 判断场景图节点是否为可交互的画布 Section 容器（仅 `kind === 'section'`，排除场景分组与 `:ungrouped` 等虚拟节点）。
 */
export function isSectionGroup(item) {
  return Boolean(
    item
    && item.type === 'group'
    && item.kind === 'section'
    && typeof item.id === 'string'
    && item.id
    && !item.id.startsWith(':'),
  );
}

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
 * 计算一组画板加 Section 内边距后的最小包围盒；空列表返回 null。
 * - `includeHeading = true`（默认，兼容旧版无显式尺寸 Section）：顶边额外计入 44px 画板标题带；
 * - `includeHeading = false`（显式 Section 统一口径）：画板本体四边均距 Section 边 100px（44px 标题带落在上边距内）。
 */
export function sectionContentBounds(boards, { includeHeading = true } = {}) {
  if (!Array.isArray(boards) || boards.length === 0) return null;
  const heading = includeHeading ? SECTION_BOARD_HEADING : 0;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const board of boards) {
    if (!board || !finite(board.x) || !finite(board.y) || !finite(board.w) || !finite(board.h)) continue;
    left = Math.min(left, board.x);
    top = Math.min(top, board.y - heading);
    right = Math.max(right, board.x + board.w);
    bottom = Math.max(bottom, board.y + board.h);
  }
  if (!Number.isFinite(left)) return null;
  return {
    x: left - SECTION_PADDING,
    y: top - SECTION_PADDING,
    w: right - left + SECTION_PADDING * 2,
    h: bottom - top + SECTION_PADDING * 2,
  };
}

/**
 * 合并两个矩形为最小外接矩形。
 */
export function unionRects(a, b) {
  if (!a) return b ? { x: b.x, y: b.y, w: b.w, h: b.h } : null;
  if (!b) return { x: a.x, y: a.y, w: a.w, h: a.h };
  const left = Math.min(a.x, b.x);
  const top = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.w, b.x + b.w);
  const bottom = Math.max(a.y + a.h, b.y + b.h);
  return { x: left, y: top, w: right - left, h: bottom - top };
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
 * - 显式 Section：左缘为 `SECTION_PADDING`，顶缘为 `SECTION_TOP_INSET`，右缘为 `w - SECTION_PADDING`（或渲染帧宽度）。
 * - 非显式容器（旧版/隐式分组）：基于容器内现有画板的实际包围盒或渲染帧推算局部 `left / top / width`，
 *   绝不硬回 `x = 0`；空容器返回 `left: null / top: null` 保留 `(0, 0)` 兜底。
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
 * 根据子画板的新位置计算显式 Section 是否需要自动外扩；
 * 旧版（无显式 `w/h`）Section 保持原地动态包裹，返回 `null` 以避免意外改动旧版子板相对坐标。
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
 * 通用 8 向（n/s/e/w 四边 + nw/ne/sw/se 四角）矩形缩放计算：
 * 支持最小/最大尺寸约束、`minBounds` 内容最小包围盒保护以及可选网格吸附。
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
 * 根据拖拽边角手柄与世界坐标位移计算 Section 缩放后的矩形；
 * 受最小尺寸与 `minBounds`（子画板包围盒）约束，避免裁切或遮挡组内画板。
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

/**
 * 判断两个矩形是否相交（含边界接触）。
 */
export function rectsIntersect(a, b) {
  if (!a || !b) return false;
  if (!finite(a.x) || !finite(a.y) || !finite(a.w) || !finite(a.h) || a.w <= 0 || a.h <= 0) return false;
  if (!finite(b.x) || !finite(b.y) || !finite(b.w) || !finite(b.h) || b.w <= 0 || b.h <= 0) return false;
  return a.x <= b.x + b.w
    && a.x + a.w >= b.x
    && a.y <= b.y + b.h
    && a.y + a.h >= b.y;
}

/**
 * 检测自由框选绘制 Section 时应自动纳入该分组的画板：
 * 手绘矩形只要碰到画板（矩形相交，含边界接触）即命中，不再要求包住画板中心或 ≥ 50% 面积。
 */
export function boardsCapturedBySectionRect(boards, sectionRect) {
  if (!Array.isArray(boards) || !sectionRect || !(sectionRect.w > 0) || !(sectionRect.h > 0)) return [];
  const captured = [];
  for (const board of boards) {
    if (!board?.id) continue;
    if (rectsIntersect(sectionRect, board)) {
      captured.push(board);
    }
  }
  return captured;
}

/**
 * 对手绘 Section 碰到的画板按是否已在其他分组内进行分类：
 * - `touched`: 所有与手绘框相交的画板；
 * - `eligible`: 尚未归属任何 Section、可归入新分组的画板；
 * - `blocked`: 已在其他 Section 内、禁止静默抢板的画板；
 * - `blockedSectionIds`: 被阻塞画板所属的去重 Section ID 列表。
 */
export function classifySectionDrawCapture(boards, sectionRect, { model = null, sectionOf = null } = {}) {
  const touched = boardsCapturedBySectionRect(boards, sectionRect);
  const resolveSection = typeof sectionOf === 'function'
    ? sectionOf
    : (id => model?.sectionOf?.(id) ?? null);
  const eligible = [];
  const blocked = [];
  const blockedSectionSet = new Set();
  for (const board of touched) {
    const ownerSection = resolveSection(board.id);
    if (ownerSection) {
      blocked.push(board);
      blockedSectionSet.add(ownerSection);
    } else {
      eligible.push(board);
    }
  }
  return {
    touched,
    eligible,
    blocked,
    blockedSectionIds: [...blockedSectionSet],
  };
}

/**
 * 单一真相计算手绘 Section 的最终世界坐标落盘框 `frame`：
 * - 空框按手绘最小尺寸 `SECTION_DRAW_MIN_WIDTH × SECTION_DRAW_MIN_HEIGHT` 保底；
 * - 命中画板时画板原地不动，外框按原始手绘框与命中画板包围盒取并集（不提前套用空框最小尺寸保底）；
 * - `contentOnly: true`（混合碰板）时仅包裹命中画板包围盒。
 */
export function resolveDrawnSectionFrame(
  worldRect,
  capturedBoards = [],
  { minW = SECTION_DRAW_MIN_WIDTH, minH = SECTION_DRAW_MIN_HEIGHT, contentOnly = false } = {},
) {
  if (!worldRect || !finite(worldRect.x) || !finite(worldRect.y) || !finite(worldRect.w) || !finite(worldRect.h)) {
    return null;
  }
  const content = sectionContentBounds(capturedBoards, { includeHeading: false });
  if (contentOnly && content) {
    return {
      x: Math.round(content.x),
      y: Math.round(content.y),
      w: Math.round(content.w),
      h: Math.round(content.h),
    };
  }
  if (content) {
    const rawFrame = {
      x: Math.round(worldRect.x),
      y: Math.round(worldRect.y),
      w: Math.max(0, Math.round(worldRect.w)),
      h: Math.max(0, Math.round(worldRect.h)),
    };
    const merged = unionRects(rawFrame, content);
    return {
      x: Math.round(merged.x),
      y: Math.round(merged.y),
      w: Math.round(merged.w),
      h: Math.round(merged.h),
    };
  }
  return {
    x: Math.round(worldRect.x),
    y: Math.round(worldRect.y),
    w: Math.max(minW, Math.round(worldRect.w)),
    h: Math.max(minH, Math.round(worldRect.h)),
  };
}

/**
 * 手绘 Section 松手落盘统一规划纯函数：
 * 直接使用原始手绘矩形 `worldRect` 进行碰板分类，返回最终落盘框 `frame`、将被归入的 `captured` 画板以及已在其他分组内的 `blocked` 画板。
 * - 空框按 `SECTION_DRAW_MIN_WIDTH × SECTION_DRAW_MIN_HEIGHT` 保底；
 * - 混合碰板（同时碰到已有分组内画板与自由画板）时仅包裹自由画板，不并入伸入已有分组的原始 `worldRect`。
 */
export function planSectionDrawPreview({
  boards = [],
  worldRect = null,
  model = null,
  sectionOf = null,
  minW = SECTION_DRAW_MIN_WIDTH,
  minH = SECTION_DRAW_MIN_HEIGHT,
} = {}) {
  const capture = classifySectionDrawCapture(boards, worldRect, { model, sectionOf });
  const hasMixedBlocked = capture.blocked.length > 0 && capture.eligible.length > 0;
  const frame = resolveDrawnSectionFrame(worldRect, capture.eligible, {
    minW,
    minH,
    contentOnly: hasMixedBlocked,
  });
  return {
    frame,
    captured: capture.eligible,
    capturedIds: capture.eligible.map(board => board.id),
    blocked: capture.blocked,
    blockedIds: capture.blocked.map(board => board.id),
    blockedSectionIds: capture.blockedSectionIds,
    touched: capture.touched,
  };
}

/**
 * 解析待编组画板在当前视图下的分组父场景归属：
 * - 画板全部属于同一场景 S -> 继承 `parentSceneId: S`（总览里成组不偷画板）；
 * - 画板全部为顶层未分组画板 -> `parentSceneId: null`；
 * - 画板跨多个不同场景（或混杂顶层与场景画板）-> `{ ok: false, reason: 'cross-scene', conflictSceneIds }`；
 * - 空列表按 `activeSceneId` 判定（真实场景归该场景，总览返回 `null`）。
 */
export function resolveGroupParentForBoards({ boardIds = [], model = null, activeSceneId = null } = {}) {
  const isRealScene = id => Boolean(
    typeof id === 'string' && id && !id.startsWith(':') && !model?.sections?.has?.(id),
  );
  const uniqueIds = [...new Set((boardIds ?? []).filter(Boolean))];
  if (!uniqueIds.length) {
    return {
      ok: true,
      parentSceneId: isRealScene(activeSceneId) ? activeSceneId : null,
      conflictSceneIds: [],
    };
  }
  const ownerSet = new Set();
  for (const id of uniqueIds) {
    const groupId = model?.groupOf?.(id) ?? null;
    ownerSet.add(isRealScene(groupId) ? groupId : null);
  }
  if (ownerSet.size > 1) {
    return {
      ok: false,
      reason: 'cross-scene',
      parentSceneId: null,
      conflictSceneIds: [...ownerSet].map(item => item ?? UNGROUPED_ID),
    };
  }
  const [onlyOwner] = ownerSet;
  return {
    ok: true,
    parentSceneId: onlyOwner ?? null,
    conflictSceneIds: [],
  };
}

/**
 * 命中检测：按画板中心点判断所属目标 Section（重叠时优先面积最小者）；不在任何 Section 内返回 null（未分组）。
 */
export function findContainingSection(boardRect, sections, excludeId = null) {
  if (!boardRect || !sections) return null;
  const cx = boardRect.x + (boardRect.w ?? 0) / 2;
  const cy = boardRect.y + (boardRect.h ?? 0) / 2;
  let best = null;
  let bestArea = Infinity;
  const list = sections instanceof Map ? sections.values() : sections;
  for (const section of list) {
    if (!section?.id || section.id === excludeId || !section.frame) continue;
    if (section.type === 'group' && !isSectionGroup(section)) continue;
    const { x, y, w, h } = section.frame;
    if (cx >= x && cx <= x + w && cy >= y && cy <= y + h) {
      const area = w * h;
      if (area < bestArea) {
        bestArea = area;
        best = section;
      }
    }
  }
  return best;
}

/**
 * 合并 Section 拖动/缩放预览到渲染场景（支持单/多 Section 实时平移及其全部后代画板，连线同步跟随）。
 */
export function mergeSectionPreview(scene, sectionPreview, model) {
  if (!sectionPreview) return scene;
  const { id, frame, framesById, ids, delta, dropTargetId } = sectionPreview;
  const dx = delta?.x ?? 0;
  const dy = delta?.y ?? 0;
  const movedSet = ids instanceof Set
    ? ids
    : Array.isArray(ids)
      ? new Set(ids)
      : framesById instanceof Map
        ? new Set(framesById.keys())
        : framesById && typeof framesById === 'object'
          ? new Set(Object.keys(framesById))
          : id
            ? new Set([id])
            : new Set();
  const frameOf = captionId => {
    if (framesById instanceof Map) return framesById.get(captionId) ?? null;
    if (framesById && typeof framesById === 'object' && Object.hasOwn(framesById, captionId)) {
      return framesById[captionId];
    }
    return captionId === id ? frame : null;
  };
  const inSection = nodeId => movedSet.has(model?.sectionOf ? model.sectionOf(nodeId) : model?.groupOf?.(nodeId));
  const captions = (scene.captions ?? []).map(caption => {
    const nextFrame = frameOf(caption.id);
    if (nextFrame) {
      return { ...caption, frame: { ...caption.frame, ...nextFrame } };
    }
    if (caption.id === dropTargetId) {
      return { ...caption, dropTarget: true };
    }
    if ((dx || dy) && caption.type === 'page' && inSection(caption.id)) {
      return { ...caption, x: caption.x + dx, y: caption.y + dy };
    }
    return caption;
  });
  const boards = (dx || dy)
    ? (scene.boards ?? []).map(board => (inSection(board.id)
        ? { ...board, x: board.x + dx, y: board.y + dy }
        : board))
    : scene.boards;
  return { ...scene, captions, boards };
}

/**
 * 生成符合 schema ID 规则（`^[a-z][a-z0-9_-]{1,63}$`）且不与现有 ID 冲突的 Section ID。
 */
export function createSectionId(existingIds = new Set(), prefix = 'section') {
  const taken = existingIds instanceof Set ? existingIds : new Set(existingIds);
  for (let attempt = 0; attempt < 100; attempt++) {
    const raw = typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 10)
      : Math.random().toString(36).slice(2, 12);
    const candidate = `${prefix}-${raw}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${prefix}-${Date.now().toString(36)}`;
}

/**
 * 生成不重复的默认分组标题（如「新分组」「新分组 2」）。
 */
export function nextSectionTitle(groups = []) {
  const titles = new Set((groups ?? []).map(group => String(group?.title ?? '').trim()).filter(Boolean));
  if (!titles.has('新分组')) return '新分组';
  for (let index = 2; index < 1000; index++) {
    const candidate = `新分组 ${index}`;
    if (!titles.has(candidate)) return candidate;
  }
  return '新分组';
}
