// @ts-check
import {
  collectDirectChildren,
  collectSectionBoards,
  planSectionLayoutNodes,
  resolveGroupParentForBoards,
  sectionParentOrigin,
} from '@miyoo/schema/layout';
import { boardAlignment, boardDragPosition, constrainDragDelta, snapBoardDrag } from './canvas-guides.mjs';

/** @public */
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
  SECTION_DRAW_MIN_HEIGHT,
  SECTION_DRAW_MIN_WIDTH,
  SECTION_GAP,
/** @public */
  SECTION_MAX_RADIUS,
/** @public */
  SECTION_MIN_HEIGHT,
/** @public */
  SECTION_MIN_RADIUS,
/** @public */
  SECTION_MIN_WIDTH,
  SECTION_PADDING,
  SECTION_TOP_INSET,
  sectionContentBounds,
  sectionParentOrigin,
/** @public */
  UNGROUPED_ID,
/** @public */
  unionRects,
} from '@miyoo/schema/layout';

export const SECTION_CROSS_SCENE_NOTICE = '暂不支持跨场景合并分组。';
export const SECTION_NESTED_NOTICE = '暂不支持嵌套分组，画板已在其他分组内。';
export const SECTION_SKIP_NESTED_NOTICE = '已跳过其他分组内的画板，暂不支持嵌套分组。';

/**
 * 解析手势结束时的指针坐标，区分正常 `pointerup` 与异常 `lostpointercapture`：
 * - `lostpointercapture` 不覆盖已记录的合法 `drag.point`，避免终点被异常拉回 `(0, 0)`；
 * - 正常 `pointerup` 优先使用事件坐标（无效时回退 `drag.point` / `drag.origin`）。
 */
export function resolveSectionDrawPointerPoint(/** @type {any} */ drag, /** @type {any} */ event, /** @type {any} */ { lostCapture = false } = {}) {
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
export function rectsOverlapStrictly(/** @type {any} */ a, /** @type {any} */ b) {
  if (!a || !b || !(a.w > 0) || !(a.h > 0) || !(b.w > 0) || !(b.h > 0)) return false;
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/**
 * 统一校验并规划建组归属与防嵌套/防跨场景规则（供手绘、⌘G、右键与 workspace-inspector 共用）：
 * - 手绘同时碰到自由画板与已有分组画板时，仅归入自由画板并给出 `warning`；
 * - 选中/命中的画板已在其他分组内（且无可用自由画板）时阻止创建并给出 `message`；
 * - 总览下画板全部属于同一场景时继承原场景为 `parentSceneId`，跨多个场景时阻止混编；
 * - 不再硬拦截与现有分组外框重叠（建组后由局部避让自动推开冲突分组与自由画板）。
 */
export function resolveGroupCreationPlan(/** @type {any} */ {
  boardIds = [],
  model = null,
  activeSceneId = null,
  source = 'select',
  blockedCount = 0,
} = {}) {
  const uniqueIds = [...new Set((boardIds ?? []).filter((/** @type {any} */ id) => id && (!model?.boards || model.boards.has(id))))];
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
 * 解析成组 / 解散分组快捷键动作：
 * - `⌘G` / `Ctrl+G`（`shift: false`）：选中 1 个及以上画板 -> 打组生成 Section；
 * - `⌘⇧G` / `Ctrl+Shift+G`（`shift: true`）：单选 Section -> 解散该分组；
 * - 其余情况返回 null。
 */
export function resolveGroupShortcutAction(/** @type {any} */ { selectedList = [], model = null, shift = false } = {}) {
  if (!model || !Array.isArray(selectedList) || !selectedList.length) return null;
  if (shift) {
    if (selectedList.length === 1 && model.sections?.has?.(selectedList[0])) {
      return { action: 'dissolve', sectionId: selectedList[0] };
    }
    return null;
  }
  const boardIds = selectedList.filter((/** @type {any} */ id) => model.boards?.has?.(id));
  if (boardIds.length >= 1) {
    return { action: 'group', boardIds };
  }
  return null;
}

/**
 * 收集拖动 Section 时的对齐磁吸参考矩形：
 * 当前视图内其他 Section 外框 + 不属于任何 Section 的自由画板。
 * 支持排除单个 Section ID 或一组 Section ID（多选整体拖动时互不磁吸）。
 */
export function collectSectionSnapPeers(/** @type {any} */ model, /** @type {any} */ scene, /** @type {any} */ excludeSectionIds) {
  const excluded = excludeSectionIds instanceof Set
    ? excludeSectionIds
    : Array.isArray(excludeSectionIds)
      ? new Set(excludeSectionIds)
      : excludeSectionIds
        ? new Set([excludeSectionIds])
        : new Set();
  const peers = [];
  for (const caption of scene?.captions ?? []) {
    if (caption?.type === 'group' && caption.kind === 'section' && caption.frame && !excluded.has(caption.id)) {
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
    if (excluded.has(owner)) continue;
    if (owner && model?.sections?.has?.(owner)) continue;
    peers.push({ id: board.id, x: board.x, y: board.y, w: board.w, h: board.h });
  }
  return peers;
}

/**
 * 选中 1 个或多个 Section 按 Enter 时，解析应切换选中的内部全部画板 ID 列表：
 * - 仅当当前选区非空且全部为 Section 时生效；
 * - 收集这些 Section 内的全部画板（去重保序），全部为空分组时返回 null（保持原选区不变）。
 */
export function resolveEnterSectionBoards(/** @type {any} */ { selectedList = [], model = null } = {}) {
  if (!model?.sections || !Array.isArray(selectedList) || !selectedList.length) return null;
  if (!selectedList.every((/** @type {any} */ id) => model.sections.has(id))) return null;
  const seen = new Set();
  const boardIds = [];
  for (const sectionId of selectedList) {
    for (const board of collectSectionBoards(model, sectionId)) {
      if (!board?.id || seen.has(board.id)) continue;
      seen.add(board.id);
      boardIds.push(board.id);
    }
  }
  return boardIds.length > 0 ? boardIds : null;
}

/**
 * 将多个被选中的 Section 按同一位移 delta 整体平移，汇总为单次原子写入的 layout.nodes 补丁列表。
 */
export function planMultiSectionMove(/** @type {any} */ { sections = [], originFrames = null, delta = { x: 0, y: 0 }, model, existingNodes = {} } = {}) {
  if (!Array.isArray(sections) || !sections.length || !model) return [];
  const dx = Math.round(delta?.x ?? 0);
  const dy = Math.round(delta?.y ?? 0);
  if (dx === 0 && dy === 0) return [];
  const itemsById = new Map();
  for (const sec of sections) {
    const liveSection = model.sections?.get(sec.id) ?? sec;
    const baseFrame = originFrames?.get?.(sec.id) ?? originFrames?.[sec.id] ?? sec.frame ?? liveSection?.frame;
    if (!liveSection || !baseFrame) continue;
    const nextFrame = {
      ...baseFrame,
      x: Math.round(baseFrame.x + dx),
      y: Math.round(baseFrame.y + dy),
    };
    const patchItems = planSectionLayoutNodes({
      section: liveSection,
      nextFrame,
      directChildren: collectDirectChildren(model, liveSection.id),
      existingNodes,
      shiftChildrenBy: { x: dx, y: dy },
      parentOrigin: sectionParentOrigin(model, liveSection),
    });
    for (const item of patchItems) {
      itemsById.set(item.id, item);
    }
  }
  return [...itemsById.values()];
}

/**
 * 计算单选或多选 Section 移动时的锁轴位移、磁吸坐标、对齐线与各分组目标 frame。
 */
export function computeSectionMoveDrag(/** @type {any} */ drag) {
  const { dx: rawDx, dy: rawDy, axis: lockedAxis } = constrainDragDelta({
    dx: drag.point.x - drag.origin.x,
    dy: drag.point.y - drag.origin.y,
    lockAxis: Boolean(drag.shift),
  });
  const zoom = drag.zoom > 0 ? drag.zoom : 1;
  const snap = Boolean(drag.snap);
  const anchorFrame = drag.groupFrame ?? drag.originFrame;
  const desired = boardDragPosition(
    { x: anchorFrame.x, y: anchorFrame.y },
    { x: rawDx, y: rawDy },
    zoom,
    snap,
    { lockedAxis },
  );
  const box = { id: drag.section.id, w: anchorFrame.w, h: anchorFrame.h };
  const { position, spacing } = snapBoardDrag(desired, box, drag.peers, zoom, snap, { lockedAxis });
  const nextX = lockedAxis === 'y' ? anchorFrame.x : Math.round(position.x);
  const nextY = lockedAxis === 'x' ? anchorFrame.y : Math.round(position.y);
  const dx = nextX - anchorFrame.x;
  const dy = nextY - anchorFrame.y;
  const alignment = snap
    ? boardAlignment({ ...box, x: nextX, y: nextY }, drag.peers, zoom, { markers: true })
    : null;
  const framesById = drag.sections?.length > 1
    ? Object.fromEntries(drag.sections.map((/** @type {any} */ sec) => {
        const base = drag.originFrames?.get?.(sec.id) ?? sec.frame;
        return [sec.id, { ...base, x: base.x + dx, y: base.y + dy }];
      }))
    : null;
  return {
    frame: { ...drag.originFrame, x: drag.originFrame.x + dx, y: drag.originFrame.y + dy },
    framesById,
    delta: { x: dx, y: dy },
    alignment,
    spacing: snap ? spacing : [],
  };
}

