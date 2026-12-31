// @ts-check
import { groupBounds, normalizeSelection, snapGroupDrag } from './board-selection.mjs';
import { constrainDragDelta } from './canvas-guides.mjs';
import { buildGroupMoveItems } from './free-elements-model.mjs';
import { collectSectionSnapPeers, planMultiSectionMove } from './section-model.mjs';

function sectionIdSetOf(/** @type {any} */ captions) {
  const ids = new Set();
  for (const caption of captions ?? []) {
    if (caption?.type === 'group' && caption.kind === 'section' && caption.id) {
      ids.add(caption.id);
    }
  }
  return ids;
}

function ownerSectionOf(/** @type {any} */ boardId, /** @type {any} */ model, /** @type {any} */ sectionIdSet = null) {
  const owner = model?.sectionOf ? (model.sectionOf(boardId) ?? null) : null;
  if (!owner) return null;
  if (sectionIdSet && !sectionIdSet.has(owner)) return null;
  return owner;
}

/**
 * 计算当前视图的全部顶层对象 ID（全部 Section + 未归组自由画板 + 全部自由元素）。
 * 严禁将 Section 与其内部子画板重复混选（避免父子双重位移）。
 */
export function resolveTopLevelIds(/** @type {any} */ { scene = null, model = null } = {}) {
  const sectionIds = [];
  const sectionIdSet = new Set();
  for (const caption of scene?.captions ?? []) {
    if (caption?.type === 'group' && caption.kind === 'section' && caption.id && !sectionIdSet.has(caption.id)) {
      sectionIdSet.add(caption.id);
      sectionIds.push(caption.id);
    }
  }
  const freeBoardIds = [];
  for (const board of scene?.boards ?? []) {
    if (!board?.id) continue;
    if (!ownerSectionOf(board.id, model, sectionIdSet)) {
      freeBoardIds.push(board.id);
    }
  }
  const elementIds = [];
  for (const element of scene?.elements ?? []) {
    if (element?.id) elementIds.push(element.id);
  }
  return normalizeSelection([...sectionIds, ...freeBoardIds, ...elementIds]);
}

/**
 * 两段式上下文全选（⌘A / Ctrl+A）：
 * - 若当前选区全部落在单个 Section 的子画板内：未选满时仅全选该 Section 内全部画板，
 *   已选满时升级为全选当前视图全部顶层对象；
 * - 其余情形（空白 / 未选 / 选中 Section / 跨分组 / 含自由画板或自由元素）直接全选全部顶层对象。
 */
export function resolveSelectAllIds(/** @type {any} */ { selectedList = [], scene = null, model = null } = {}) {
  const topLevelIds = resolveTopLevelIds({ scene, model });
  if (!scene || !Array.isArray(selectedList) || !selectedList.length) return topLevelIds;

  const sectionIdSet = sectionIdSetOf(scene.captions);
  if (!sectionIdSet.size) return topLevelIds;

  const sceneBoardIdSet = new Set((scene.boards ?? []).map((/** @type {any} */ board) => board?.id).filter(Boolean));
  const selectedOwners = new Set();
  let allBoardsInSection = true;
  for (const id of selectedList) {
    if (!sceneBoardIdSet.has(id)) {
      allBoardsInSection = false;
      break;
    }
    const owner = ownerSectionOf(id, model, sectionIdSet);
    if (!owner) {
      allBoardsInSection = false;
      break;
    }
    selectedOwners.add(owner);
  }

  if (allBoardsInSection && selectedOwners.size === 1) {
    const [targetSectionId] = selectedOwners;
    const sectionBoardIds = (scene.boards ?? [])
      .filter((/** @type {any} */ board) => board?.id && ownerSectionOf(board.id, model, sectionIdSet) === targetSectionId)
      .map((/** @type {any} */ board) => board.id);
    if (sectionBoardIds.length > 0) {
      const currentSet = new Set(selectedList);
      const alreadyFull = sectionBoardIds.length === currentSet.size && sectionBoardIds.every((/** @type {any} */ id) => currentSet.has(id));
      if (!alreadyFull) {
        return normalizeSelection(sectionBoardIds);
      }
    }
  }

  return topLevelIds;
}

/**
 * 拦截并分发画布 ⌘A / Ctrl+A 全选快捷键：
 * - 仅在 preview 模式且画布激活时生效（不改 edit / comment / text / section 模式）；
 * - 输入框 / contenteditable / 自由文本编辑中 / IME 组词 / 任意浮层打开时放行原生全选；
 * - 通过守卫后即使画布为空或长按 repeat 也调用 preventDefault()，避免浏览器默认全选刷蓝。
 */
export function dispatchCanvasSelectAllKeydown(/** @type {any} */ event, /** @type {any} */ {
  active = false,
  mode = 'preview',
  isEditing = false,
  isFreeTextEditing = false,
  isComposing = false,
  hasOpenLayer = false,
  selectedList = [],
  scene = null,
  model = null,
  onSelectAll = null,
} = {}) {
  if (!active || mode !== 'preview') return false;
  if (!event || event.defaultPrevented || event.altKey || event.shiftKey) return false;
  if (Boolean(event.metaKey) === Boolean(event.ctrlKey)) return false;
  if (String(event.key ?? '').toLowerCase() !== 'a') return false;
  if (isComposing || isEditing || isFreeTextEditing || hasOpenLayer) return false;
  event.preventDefault();
  if (event.repeat) return true;
  const nextIds = resolveSelectAllIds({ selectedList, scene, model });
  onSelectAll?.(nextIds);
  return true;
}

/**
 * 解析顶层混合选区整组拖动成员（支持 Section + 自由画板 + 自由元素任意组合）：
 * - 自动排除已选中 Section 内部的子画板，避免父子双重位移；
 * - 仅当起拖节点属于当前多选且顶层成员数 >= 2 时返回成组信息。
 */
export function resolveTopLevelDragMembers(/** @type {any} */ {
  selectedList = [],
  selectedSet = null,
  triggerId,
  model = null,
  scene = null,
  boards = null,
  elements = null,
} = {}) {
  if (!triggerId || !Array.isArray(selectedList) || selectedList.length < 2) return null;
  const inSelection = selectedSet ? selectedSet.has(triggerId) : selectedList.includes(triggerId);
  if (!inSelection) return null;

  const allBoards = boards ?? scene?.boards ?? [];
  const allElements = elements ?? scene?.elements ?? [];
  const boardById = new Map(allBoards.map((/** @type {any} */ item) => [item.id, item]));
  const elementById = new Map(allElements.map((/** @type {any} */ item) => [item.id, item]));
  const sectionById = new Map();
  for (const caption of scene?.captions ?? []) {
    if (caption?.type === 'group' && caption.kind === 'section' && caption.id && caption.frame) {
      sectionById.set(caption.id, model?.sections?.get?.(caption.id) ?? caption);
    }
  }
  if (model?.sections?.values) {
    for (const sec of model.sections.values()) {
      if (sec?.id && sec.frame && !sectionById.has(sec.id)) sectionById.set(sec.id, sec);
    }
  }

  const pickedSections = [];
  const sectionIds = new Set();
  const seen = new Set();
  for (const id of selectedList) {
    if (seen.has(id)) continue;
    const sec = sectionById.get(id);
    if (sec?.frame) {
      seen.add(id);
      sectionIds.add(id);
      pickedSections.push(sec);
    }
  }

  const pickedBoards = [];
  const pickedElements = [];
  for (const id of selectedList) {
    if (seen.has(id)) continue;
    seen.add(id);
    const board = boardById.get(id);
    if (board) {
      if (sectionIds.size > 0 && ownerSectionOf(board.id, model, sectionIds)) continue;
      pickedBoards.push(board);
      continue;
    }
    const element = elementById.get(id);
    if (element) pickedElements.push(element);
  }

  const sectionItems = pickedSections.map((/** @type {any} */ sec) => ({ id: sec.id, ...sec.frame }));
  const items = [...sectionItems, ...pickedBoards, ...pickedElements];
  if (items.length < 2) return null;

  const extraItems = [...pickedBoards, ...pickedElements];
  const movingIds = new Set(items.map((/** @type {any} */ item) => item.id));
  const extraMovingIds = new Set(extraItems.map((/** @type {any} */ item) => item.id));
  const originFrames = new Map(pickedSections.map((/** @type {any} */ sec) => [sec.id, { ...sec.frame }]));
  const basePeers = pickedSections.length > 0
    ? collectSectionSnapPeers(model, scene, sectionIds)
    : allBoards;
  const peers = [
    ...basePeers.filter((/** @type {any} */ item) => !movingIds.has(item.id)),
    ...allElements.filter((/** @type {any} */ item) => !movingIds.has(item.id)),
  ];

  return {
    sections: pickedSections,
    sectionIds,
    originFrames,
    groupFrame: groupBounds(items),
    boards: pickedBoards,
    elements: pickedElements,
    items,
    extraItems,
    movingIds,
    extraMovingIds,
    peers,
    hasSections: pickedSections.length > 0,
    hasBoards: pickedBoards.length > 0,
    hasElements: pickedElements.length > 0,
    hasMixedTopLevel: pickedSections.length > 0 && extraItems.length > 0,
  };
}

/**
 * 计算顶层混合选区刚体平移时的锁轴位移、对齐线、间距提示以及各对象预览位置。
 */
export function computeTopLevelDragPosition(/** @type {any} */ {
  items = [],
  sections = [],
  originFrames = null,
  extraItems = null,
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
  const anchor = primary?.frame ? { id: primary.id, ...primary.frame } : primary;
  const { delta, positionsById, alignment, spacing } = snapGroupDrag(
    items,
    anchor,
    { x: dx, y: dy },
    peers,
    zoom,
    snap,
    { lockedAxis },
  );
  const framesById = sections.length > 0
    ? Object.fromEntries(sections.map((/** @type {any} */ sec) => {
        const base = originFrames?.get?.(sec.id) ?? originFrames?.[sec.id] ?? sec.frame;
        return [sec.id, { ...base, x: base.x + delta.x, y: base.y + delta.y }];
      }))
    : null;
  const sectionIds = sections.length > 0 ? new Set(sections.map((/** @type {any} */ sec) => sec.id)) : null;
  const extraPositionsById = Array.isArray(extraItems) && extraItems.length > 0
    ? Object.fromEntries(extraItems.map((/** @type {any} */ item) => [item.id, { x: item.x + delta.x, y: item.y + delta.y }]))
    : null;
  const sectionPreview = sections.length > 0
    ? { id: sections[0].id, ids: sectionIds, framesById, delta, moving: true }
    : null;
  return {
    delta,
    positionsById,
    extraPositionsById,
    framesById,
    frame: framesById && primary?.id ? framesById[primary.id] : null,
    sectionIds,
    sectionPreview,
    alignment,
    spacing,
    lockedAxis,
  };
}

/**
 * 构建顶层混合选区（Section + 自由画板 + 自由元素）的原子 layout.nodes 变更列表（按 ID 去重）。
 */
export function buildTopLevelMoveItems(/** @type {any} */ {
  sections = [],
  originFrames = null,
  boards = [],
  elements = [],
  delta,
  beforeById = {},
  model = null,
  existingNodes = {},
} = {}) {
  if (!delta || (delta.x === 0 && delta.y === 0)) return [];
  const itemsById = new Map();
  if (sections.length > 0) {
    const sectionItems = planMultiSectionMove({
      sections,
      originFrames,
      delta,
      model,
      existingNodes,
    });
    for (const item of sectionItems) itemsById.set(item.id, item);
  }
  const extraItems = buildGroupMoveItems({
    boards,
    elements,
    delta,
    beforeById,
    model,
  });
  for (const item of extraItems) {
    if (!itemsById.has(item.id)) itemsById.set(item.id, item);
  }
  return [...itemsById.values()];
}

export function applySelectAll(/** @type {any} */ {
  nextIds,
  currentIds = [],
  sameSelection = null,
  clearDraftSelection = null,
  leaveReview = null,
  clearGuideSelection = null,
  clearLinkSelection = null,
  select = null,
} = {}) {
  clearDraftSelection?.();
  leaveReview?.();
  clearGuideSelection?.();
  clearLinkSelection?.();
  const isSame = typeof sameSelection === 'function'
    ? sameSelection(currentIds, nextIds)
    : (Array.isArray(currentIds) && Array.isArray(nextIds) && currentIds.length === nextIds.length && currentIds.every((/** @type {any} */ id, /** @type {any} */ i) => id === nextIds[i]));
  if (!isSame) select?.(nextIds, true);
}

/**
 * 将自由画板与自由元素的实时位移预览合入场景对象（供 Section 拖动带动混选成员时复用）。
 */
export function applyExtraPositionsPreview(/** @type {any} */ scene, /** @type {any} */ positionsById) {
  if (!scene || !positionsById) return scene;
  const hasBoardUpdate = Boolean(scene.boards?.some((/** @type {any} */ board) => positionsById[board.id]));
  const hasElementUpdate = Boolean(scene.elements?.some((/** @type {any} */ el) => positionsById[el.id]));
  if (!hasBoardUpdate && !hasElementUpdate) return scene;
  return {
    ...scene,
    ...(hasBoardUpdate && {
      boards: scene.boards.map((/** @type {any} */ board) => (positionsById[board.id] ? { ...board, ...positionsById[board.id] } : board)),
    }),
    ...(hasElementUpdate && {
      elements: scene.elements.map((/** @type {any} */ el) => (positionsById[el.id] ? { ...el, ...positionsById[el.id] } : el)),
    }),
  };
}

export { resolveCanvasProps } from './canvas-bags.mjs';
