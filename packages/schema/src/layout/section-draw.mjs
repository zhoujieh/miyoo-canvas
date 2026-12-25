/**
 * 画布 Section 手绘框选、命中归属、拖动预览与默认命名辅助（由 section.mjs 统一导出）。
 */

import {
  SECTION_BOARD_HEADING,
  SECTION_DRAW_MIN_HEIGHT,
  SECTION_DRAW_MIN_WIDTH,
  SECTION_PADDING,
  UNGROUPED_ID,
} from './constants.mjs';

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
 * 解析待编组画板在当前视图下的分组父场景归属。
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
