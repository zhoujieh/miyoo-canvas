// @ts-check
import { boardAlignment, boardDragPosition, boardLocalPosition, constrainDragDelta, snapBoardDrag } from './canvas-guides.mjs';
import { snapGroupDrag } from './board-selection.mjs';

/**
 * 收集元素列表中引用的项目本地图片资源路径（assets/...）。
 */
export function collectImageAssetSrcs(/** @type {any} */ elements = []) {
  const srcs = new Set();
  for (const el of elements ?? []) {
    if (el?.kind === 'image' && typeof el.src === 'string' && el.src.startsWith('assets/')) {
      srcs.add(el.src);
    }
  }
  return srcs;
}

function collectEntryAssetSrcs(/** @type {any} */ entry, /** @type {any} */ out) {
  if (!entry) return;
  if (entry.kind === 'addElement') {
    if (entry.element?.kind === 'image' && typeof entry.element.src === 'string' && entry.element.src.startsWith('assets/')) {
      out.add(entry.element.src);
    }
    return;
  }
  if (entry.kind === 'deleteElements' || entry.kind === 'deleteMixed' || entry.kind === 'deleteTopLevel' || entry.kind === 'deleteGroup' || entry.kind === 'deleteCategory') {
    for (const saved of [...(entry.elements ?? []), ...(entry.groupElements ?? [])]) {
      const item = saved?.item;
      if (item?.kind === 'image' && typeof item.src === 'string' && item.src.startsWith('assets/')) {
        out.add(item.src);
      }
    }
  }
}

/**
 * 收集属性撤销/重做栈中仍受保护的图片资源路径（撤销删除或重做添加时仍可能恢复）。
 */
export function collectHistoryProtectedAssetSrcs(/** @type {any} */ history) {
  const protectedSrcs = new Set();
  for (const entry of history?.past ?? []) collectEntryAssetSrcs(entry, protectedSrcs);
  for (const entry of history?.future ?? []) collectEntryAssetSrcs(entry, protectedSrcs);
  return protectedSrcs;
}

/**
 * 计算从历史栈中彻底移出、且当前画布不再引用的孤儿图片资源路径。
 */
export function findEvictedAssetSrcs(/** @type {any} */ prevHistory, /** @type {any} */ nextHistory, /** @type {any} */ currentElements = []) {
  const prevProtected = collectHistoryProtectedAssetSrcs(prevHistory);
  if (prevProtected.size === 0) return [];
  const nextProtected = collectHistoryProtectedAssetSrcs(nextHistory);
  const activeSrcs = collectImageAssetSrcs(currentElements);
  const evicted = [];
  for (const src of prevProtected) {
    if (!nextProtected.has(src) && !activeSrcs.has(src)) {
      evicted.push(src);
    }
  }
  return evicted;
}

/**
 * 框选命中检测：返回与世界坐标矩形相交的自由元素 ID 列表。
 */
export function elementsInMarquee(/** @type {any} */ elements, /** @type {any} */ worldRect) {
  if (!Array.isArray(elements) || !worldRect) return [];
  if (worldRect.right <= worldRect.left && worldRect.bottom <= worldRect.top) return [];
  const hits = [];
  for (const el of elements) {
    if (!el?.id) continue;
    if (el.x < worldRect.right && el.x + el.w > worldRect.left &&
        el.y < worldRect.bottom && el.y + el.h > worldRect.top) {
      hits.push(el.id);
    }
  }
  return hits;
}

/**
 * 判断新建草稿对应的持久化元素是否已完整同步并落位。
 */
export function isDraftPersisted(/** @type {any} */ elements, /** @type {any} */ draftId) {
  if (!draftId || !Array.isArray(elements)) return false;
  const persisted = elements.find((/** @type {any} */ el) => el?.id === draftId);
  if (!persisted) return false;
  return !Object.hasOwn(persisted, 'placed') || Boolean(persisted.placed);
}

/**
 * 合并板面拖动预览与自由元素草稿/预览到渲染场景对象。
 */
export function mergePaintedScene(/** @type {any} */ scene, /** @type {any} */ preview, /** @type {any} */ draftElement, /** @type {any} */ elementPreview) {
  const rawElements = scene.elements ?? [];
  const draftPending = Boolean(draftElement && !isDraftPersisted(rawElements, draftElement.id));
  const hasRawDraftId = draftPending && rawElements.some((/** @type {any} */ el) => el?.id === draftElement.id);
  const baseElements = !draftPending
    ? rawElements
    : hasRawDraftId
      ? rawElements.map((/** @type {any} */ el) => (el?.id === draftElement.id ? draftElement : el))
      : [...rawElements, draftElement];
  const previewPos = preview?.positionsById;
  const elPreviewPos = elementPreview?.positionsById;
  const hasElementUpdate = Boolean(
    elementPreview?.id ||
    elPreviewPos ||
    (previewPos && baseElements.some((/** @type {any} */ el) => previewPos[el.id])),
  );
  const elements = hasElementUpdate
    ? baseElements.map((/** @type {any} */ el) => {
        if (elementPreview?.id === el.id) {
          return { ...el, x: elementPreview.x, y: elementPreview.y, w: elementPreview.w, h: elementPreview.h };
        }
        const nextPos = elPreviewPos?.[el.id] ?? previewPos?.[el.id];
        return nextPos ? { ...el, ...nextPos } : el;
      })
    : baseElements;
  const hasBoardUpdate = Boolean(
    preview || (elPreviewPos && scene.boards.some((/** @type {any} */ board) => elPreviewPos[board.id])),
  );
  if (!hasBoardUpdate && elements === scene.elements) return scene;
  return {
    ...scene,
    elements,
    ...(hasBoardUpdate && {
      boards: scene.boards.map((/** @type {any} */ board) => {
        const batchPos = previewPos?.[board.id] ?? elPreviewPos?.[board.id];
        if (batchPos) return { ...board, ...batchPos };
        if (preview && board.id === preview.id) {
          const nextW = Number.isFinite(preview.position?.w) ? preview.position.w : board.w;
          const nextH = Number.isFinite(preview.position?.h) ? preview.position.h : board.h;
          const nextDevice = board.device && (nextW !== board.w || nextH !== board.h)
            ? { ...board.device, w: nextW, h: nextH }
            : board.device;
          return { ...board, ...preview.position, device: nextDevice };
        }
        return board;
      }),
    }),
  };
}

/**
 * 把已有自由文本的乐观编辑覆盖合入渲染场景（消除退出编辑态至落盘同步期间闪回旧文本）。
 */
export function applyPendingTextPatch(/** @type {any} */ scene, /** @type {any} */ patch) {
  if (!patch || !Array.isArray(scene?.elements)) return scene;
  let changed = false;
  const elements = scene.elements.map((/** @type {any} */ el) => {
    if (el?.id !== patch.id) return el;
    changed = true;
    return {
      ...el,
      text: patch.text,
      ...(Number.isFinite(patch.w) ? { w: patch.w } : {}),
      h: patch.h,
    };
  });
  return changed ? { ...scene, elements } : scene;
}

/**
 * 判断已有文本乐观覆盖是否已可安全清除。
 */
export function shouldClearPendingTextPatch(/** @type {any} */ patch, /** @type {any} */ elements = []) {
  if (!patch) return false;
  const persisted = (elements ?? []).find((/** @type {any} */ el) => el?.id === patch.id);
  if (!persisted || patch.settled) return true;
  return persisted.text === patch.text && (persisted.h === patch.h || !Number.isFinite(patch.h));
}

/**
 * 解析多选拖动成员（支持多选自由元素，以及画板 + 自由元素混选）。
 */
export function resolveGroupDragMembers(/** @type {any} */ {
  selectedList = [],
  selectedSet = null,
  triggerId,
  boards = [],
  elements = [],
} = {}) {
  if (!triggerId || !Array.isArray(selectedList) || selectedList.length < 2) return null;
  const inSelection = selectedSet ? selectedSet.has(triggerId) : selectedList.includes(triggerId);
  if (!inSelection) return null;
  const boardById = new Map(boards.map((/** @type {any} */ item) => [item.id, item]));
  const elementById = new Map(elements.map((/** @type {any} */ item) => [item.id, item]));
  const pickedBoards = [];
  const pickedElements = [];
  const seen = new Set();
  for (const id of selectedList) {
    if (seen.has(id)) continue;
    seen.add(id);
    const board = boardById.get(id);
    if (board) { pickedBoards.push(board); continue; }
    const element = elementById.get(id);
    if (element) pickedElements.push(element);
  }
  const items = [...pickedBoards, ...pickedElements];
  if (items.length < 2) return null;
  return {
    boards: pickedBoards,
    elements: pickedElements,
    items,
    movingIds: new Set(items.map((/** @type {any} */ item) => item.id)),
    hasBoards: pickedBoards.length > 0,
    hasElements: pickedElements.length > 0,
  };
}

/**
 * 计算多选自由元素或混选组的刚体平移位移、各节点实时位置、外包围盒对齐线与间距提示。
 */
export function computeGroupDragPosition(/** @type {any} */ {
  items = [],
  primary,
  origin,
  point,
  peers = [],
  zoom = 1,
  snap = true,
  shift = false,
} = {}) {
  const { dx, dy, axis: lockedAxis } = constrainDragDelta({
    dx: point.x - origin.x,
    dy: point.y - origin.y,
    lockAxis: Boolean(shift),
  });
  const result = snapGroupDrag(items, primary, { x: dx, y: dy }, peers, zoom, snap, { lockedAxis });
  return { ...result, lockedAxis };
}

/**
 * 构建 moveNodes 所需的原子移动条目。
 */
export function createBuildGroupMoveItems(/** @type {any} */ isFixedWidthText) {
  return function buildGroupMoveItems(/** @type {any} */ {
    boards = [],
    elements = [],
    delta,
    beforeById = {},
    model = null,
  } = {}) {
    if (!delta || (delta.x === 0 && delta.y === 0)) return [];
    const items = [];
    for (const board of boards) {
      const before = beforeById?.[board.id] ?? null;
      const targetWorld = { x: board.x + delta.x, y: board.y + delta.y };
      const localPos = model ? boardLocalPosition(model, board, targetWorld) : targetWorld;
      const after = {
        x: localPos.x,
        y: localPos.y,
        ...(Number.isFinite(before?.w) ? { w: before.w } : {}),
        ...(Number.isFinite(before?.h) ? { h: before.h } : {}),
      };
      items.push({ id: board.id, before, after });
    }
    for (const element of elements) {
      const isAutoText = element.kind === 'text' && !isFixedWidthText(element);
      const fallbackBefore = isAutoText
        ? { x: element.x, y: element.y, h: element.h }
        : { x: element.x, y: element.y, w: element.w, h: element.h };
      const before = beforeById?.[element.id] ?? fallbackBefore;
      const after = {
        x: element.x + delta.x,
        y: element.y + delta.y,
        ...(Number.isFinite(before.w) ? { w: before.w } : {}),
        ...(Number.isFinite(before.h) ? { h: before.h } : {}),
      };
      items.push({ id: element.id, before, after });
    }
    return items;
  };
}

/**
 * 计算自由元素拖动时的锁轴位移、磁吸坐标、对齐线与间距提示。
 */
export function computeFreeElementMovePosition(/** @type {any} */ element, /** @type {any} */ origin, /** @type {any} */ point, /** @type {any} */ peers, /** @type {any} */ zoom, /** @type {any} */ { snap = true, shift = false } = {}) {
  const { dx, dy, axis: lockedAxis } = constrainDragDelta({
    dx: point.x - origin.x,
    dy: point.y - origin.y,
    lockAxis: Boolean(shift),
  });
  const grid = boardDragPosition(element, { x: dx, y: dy }, zoom, snap, { lockedAxis });
  const { position, spacing } = snapBoardDrag(grid, element, peers, zoom, snap, { lockedAxis });
  const alignment = snap ? boardAlignment({ ...element, ...position }, peers, zoom, { markers: true }) : null;
  return { position, alignment, spacing: snap ? spacing : [], lockedAxis };
}

/**
 * 计算画布当前有效选中列表。
 */
export function resolveEffectiveSelection(/** @type {any} */ {
  selectedList = [],
  draftId = null,
  draftSelected = false,
  marqueeSelection = null,
  sectionDrawIds = null,
} = {}) {
  if (marqueeSelection) return marqueeSelection;
  if (sectionDrawIds) return sectionDrawIds;
  if (draftId && draftSelected && selectedList.length === 0) {
    return [draftId];
  }
  return selectedList;
}

const previewEditingOutsideIgnoreSelector = '[data-canvas-controls], [data-element], [data-board], [data-section], button, a, input, textarea, select, [contenteditable]';
const textModeEditingOutsideIgnoreSelector = '[data-canvas-controls], [data-element], textarea';

/**
 * 判断文本编辑态下点击画布空白区域是否应直接触发失焦提交并拦截画布手势。
 */
export function shouldBlurEditorOnCanvasPointerDown(/** @type {any} */ {
  canEditCanvas = true,
  space = false,
  isPrimary = true,
  button = 0,
  editingElementId = null,
  mode = 'preview',
  target = null,
} = {}) {
  if (!canEditCanvas || space || !isPrimary || button !== 0 || !editingElementId) return false;
  const selector = mode === 'text' ? textModeEditingOutsideIgnoreSelector : previewEditingOutsideIgnoreSelector;
  return !target?.closest?.(selector);
}
