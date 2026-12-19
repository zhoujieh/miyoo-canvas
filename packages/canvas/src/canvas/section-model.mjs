import { resolveGroupParentForBoards, SECTION_MIN_HEIGHT, SECTION_MIN_WIDTH } from '@miyoo/schema/layout';

export {
  boardsCapturedBySectionRect,
  classifySectionDrawCapture,
  computeSectionExpandItems,
  computeSectionFrame,
  collectDirectChildren,
  collectSectionBoards,
  createSectionId,
  CUSTOM_BOARD_MAX_SIZE,
  CUSTOM_BOARD_MIN_HEIGHT,
  CUSTOM_BOARD_MIN_WIDTH,
  findContainingSection,
  hasExplicitSectionSize,
  isSectionGroup,
  mergeSectionPreview,
  migrateLegacySections,
  nextSectionTitle,
  nodeRectOf,
  planAutoArrange,
  planSectionDrawPreview,
  planSectionLayoutNodes,
  rectsIntersect,
  resizeRect,
  resizeSectionRect,
  resolveContainerPlacementBox,
  resolveDrawnSectionFrame,
  resolveGroupParentForBoards,
  sameRect,
  SECTION_BOARD_HEADING,
  SECTION_DEFAULT_HEIGHT,
  SECTION_DEFAULT_RADIUS,
  SECTION_DEFAULT_WIDTH,
  SECTION_GAP,
  SECTION_MAX_RADIUS,
  SECTION_MIN_HEIGHT,
  SECTION_MIN_RADIUS,
  SECTION_MIN_WIDTH,
  SECTION_PADDING,
  SECTION_TOP_INSET,
  sectionContentBounds,
  sectionParentOrigin,
  UNGROUPED_ID,
  unionRects,
} from '@miyoo/schema/layout';

export const SECTION_CROSS_SCENE_NOTICE = '暂不支持跨场景合并分组。';
export const SECTION_NESTED_NOTICE = '暂不支持嵌套分组，画板已在其他分组内。';
export const SECTION_SKIP_NESTED_NOTICE = '已跳过其他分组内的画板，暂不支持嵌套分组。';
export const SECTION_OVERLAP_NOTICE = '暂不支持嵌套或重叠分组。';

/**
 * 解析手势结束时的指针坐标，区分正常 `pointerup` 与异常 `lostpointercapture`：
 * - `lostpointercapture` 不覆盖已记录的合法 `drag.point`，避免终点被异常拉回 `(0, 0)`；
 * - 正常 `pointerup` 优先使用事件坐标（无效时回退 `drag.point` / `drag.origin`）。
 */
export function resolveSectionDrawPointerPoint(drag, event, { lostCapture = false } = {}) {
  const prev = drag?.point ?? drag?.origin ?? null;
  const x = event?.clientX;
  const y = event?.clientY;
  const valid = typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y);
  if (lostCapture) {
    if (prev) return prev;
    return valid && !(x === 0 && y === 0) ? { x, y } : { x: 0, y: 0 };
  }
  if (!valid) return prev ?? { x: 0, y: 0 };
  return { x, y };
}

/**
 * 判断两个矩形是否严格面积重叠（排除仅边界相贴）。
 */
export function rectsOverlapStrictly(a, b) {
  if (!a || !b || !(a.w > 0) || !(a.h > 0) || !(b.w > 0) || !(b.h > 0)) return false;
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/**
 * 统一校验并规划建组归属与防嵌套/防跨场景规则（供手绘、⌘⇧G、右键与 workspace-inspector 共用）：
 * - 手绘同时碰到自由画板与已有分组画板时，仅归入自由画板并给出 `warning`；
 * - 选中/命中的画板已在其他分组内（且无可用自由画板）时阻止创建并给出 `message`；
 * - 总览下画板全部属于同一场景时继承原场景为 `parentSceneId`，跨多个场景时阻止混编；
 * - 手绘空框与现有分组严格重叠时阻止生成嵌套/重叠分组。
 */
export function resolveGroupCreationPlan({
  boardIds = [],
  model = null,
  activeSceneId = null,
  source = 'select',
  worldRect = null,
  frame = null,
  blockedCount = 0,
  existingSections = null,
} = {}) {
  const uniqueIds = [...new Set((boardIds ?? []).filter(id => id && (!model?.boards || model.boards.has(id))))];
  const eligibleIds = [];
  const blockedIds = [];
  for (const id of uniqueIds) {
    const ownerSection = model?.sectionOf ? (model.sectionOf(id) ?? null) : null;
    if (ownerSection) blockedIds.push(id);
    else eligibleIds.push(id);
  }
  const totalBlocked = blockedIds.length + Math.max(0, Number(blockedCount) || 0);

  if (source === 'draw') {
    if (!eligibleIds.length && totalBlocked > 0) {
      return { ok: false, reason: 'nested', message: SECTION_NESTED_NOTICE, boardIds: [], parentSceneId: null, warning: null };
    }
    const checkRect = frame ?? (worldRect
      ? {
          x: Math.round(worldRect.x),
          y: Math.round(worldRect.y),
          w: Math.max(SECTION_MIN_WIDTH, Math.round(worldRect.w)),
          h: Math.max(SECTION_MIN_HEIGHT, Math.round(worldRect.h)),
        }
      : null);
    if (checkRect && Array.isArray(existingSections) && existingSections.length > 0) {
      const overlaps = existingSections.some(sec => sec?.frame && rectsOverlapStrictly(checkRect, sec.frame));
      if (overlaps) {
        return { ok: false, reason: 'overlap', message: SECTION_OVERLAP_NOTICE, boardIds: [], parentSceneId: null, warning: null };
      }
    }
  } else if (blockedIds.length > 0) {
    return { ok: false, reason: 'nested', message: SECTION_NESTED_NOTICE, boardIds: [], parentSceneId: null, warning: null };
  }

  const ownership = resolveGroupParentForBoards({ boardIds: eligibleIds, model, activeSceneId });
  if (!ownership.ok) {
    return {
      ok: false,
      reason: ownership.reason,
      message: SECTION_CROSS_SCENE_NOTICE,
      boardIds: [],
      parentSceneId: null,
      warning: null,
    };
  }

  const warning = source === 'draw' && eligibleIds.length > 0 && totalBlocked > 0
    ? SECTION_SKIP_NESTED_NOTICE
    : null;
  return {
    ok: true,
    reason: null,
    message: null,
    boardIds: eligibleIds,
    parentSceneId: ownership.parentSceneId ?? null,
    warning,
  };
}

/**
 * 解析 ⌘⇧G / Ctrl+Shift+G 智能成组/解散分组动作：
 * - 单选 Section -> 解散该分组；
 * - 选中 1 个及以上画板（且非单选 Section）-> 打组生成 Section；
 * - 其余情况返回 null。
 */
export function resolveGroupShortcutAction({ selectedList = [], model = null } = {}) {
  if (!model || !Array.isArray(selectedList) || !selectedList.length) return null;
  if (selectedList.length === 1 && model.sections?.has?.(selectedList[0])) {
    return { action: 'dissolve', sectionId: selectedList[0] };
  }
  const boardIds = selectedList.filter(id => model.boards?.has?.(id));
  if (boardIds.length >= 1) {
    return { action: 'group', boardIds };
  }
  return null;
}

/**
 * 收集拖动 Section 时的对齐磁吸参考矩形：
 * 当前视图内其他 Section 外框 + 不属于任何 Section 的自由画板。
 */
export function collectSectionSnapPeers(model, scene, sectionId) {
  const peers = [];
  for (const caption of scene?.captions ?? []) {
    if (caption?.type === 'group' && caption.kind === 'section' && caption.frame && caption.id !== sectionId) {
      peers.push({
        id: caption.id,
        x: caption.frame.x,
        y: caption.frame.y,
        w: caption.frame.w,
        h: caption.frame.h,
      });
    }
  }
  for (const board of scene?.boards ?? []) {
    const owner = model?.sectionOf ? model.sectionOf(board.id) : model?.groupOf?.(board.id);
    if (owner === sectionId) continue;
    if (owner && model?.sections?.has?.(owner)) continue;
    peers.push({ id: board.id, x: board.x, y: board.y, w: board.w, h: board.h });
  }
  return peers;
}
