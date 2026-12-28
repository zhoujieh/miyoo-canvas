// @ts-check
/**
 * 画板工作区「画板刷新与标注同步抑制」领域的纯逻辑函数（零读写副作用）。
 */

export const ACTIVE_AGENT_ACTIONS = new Set(['thinking', 'editing', 'generating', 'queued']);

/**
 * 向集合中不可变添加画板 ID；已存在时原样返回以保持引用稳定。
 * @param {Set<string>} prevSet
 * @param {string} boardId
 */
export function addBoardIdToSet(prevSet, boardId) {
  if (prevSet.has(boardId)) return prevSet;
  const next = new Set(prevSet);
  next.add(boardId);
  return next;
}

/**
 * 从集合中不可变移除画板 ID；不存在时原样返回以保持引用稳定。
 * @param {Set<string>} prevSet
 * @param {string} boardId
 */
export function removeBoardIdFromSet(prevSet, boardId) {
  if (!prevSet.has(boardId)) return prevSet;
  const next = new Set(prevSet);
  next.delete(boardId);
  return next;
}

/**
 * 汇总在刷新中、Agent 正在处理中或修改单条目已派发/接单时应暂隐标注的画板 ID 集合。
 * @param {{ refreshingBoardIds?: Iterable<string>, agents?: any[], changeItems?: any[] }} [options]
 */
export function collectSuppressedAnnotationBoardIds({
  refreshingBoardIds = [],
  agents = [],
  changeItems = [],
} = {}) {
  const ids = new Set(refreshingBoardIds);
  for (const agent of agents ?? []) {
    if (agent?.boardId && ACTIVE_AGENT_ACTIONS.has(agent.action)) {
      ids.add(agent.boardId);
    }
  }
  for (const item of changeItems ?? []) {
    if (item?.removedFromSource || item?.legacyResolved) continue;
    if ((item?.status === 'notified' || item?.status === 'acked') && (item.sceneId || item.boardId)) {
      ids.add(item.sceneId ?? item.boardId);
    }
  }
  return ids;
}

/**
 * 选择手动刷新当前页的目标画板 ID：
 * 优先当前选中画板，其次当前场景中有已完成待验证条目的画板，最后回退当前场景第一块画板。
 * @param {{ boardId?: string | null, sceneBoards?: any[], changeItems?: any[] }} [options]
 */
export function pickRefreshTargetSceneId({
  boardId = null,
  sceneBoards = [],
  changeItems = [],
} = {}) {
  return boardId
    ?? sceneBoards.find(entry => changeItems.some(item =>
      item.sceneId === entry.id
      && (item.status === 'done' || item.status === 'replied' || item.unifiedState === 'awaiting_verify')))?.id
    ?? sceneBoards[0]?.id;
}

/**
 * 过滤指定画板上除当前条目外仍处于待发送状态的样式草稿，用于完结/删除后裁剪已送达态。
 * @param {any[]} [items]
 * @param {{ sceneId?: string | null, excludedItemId?: string | null }} [options]
 */
export function filterRemainingPendingStyleItems(items = [], { sceneId, excludedItemId = null } = {}) {
  return (items ?? []).filter(entry =>
    entry.kind === 'style'
    && entry.sceneId === sceneId
    && entry.id !== excludedItemId
    && entry.status === 'pending'
    && !(entry.deliveredRevision > 0),
  );
}

/** @param {any} boards @returns {any[]} */
function normalizeBoardEntries(boards) {
  if (!boards) return [];
  if (boards instanceof Map) return [...boards.values()].filter(Boolean);
  if (Array.isArray(boards)) return boards.filter(Boolean);
  return [];
}

/** @param {any} item */
function shouldExpandSameServiceRefresh(item) {
  if (!item) return false;
  if (item.kind === 'comment') return true;
  return item.kind === 'style' && (item.scopeMode === 'rule' || item.scopeMode === 'fallback');
}

/**
 * 计算新进入 awaiting_verify（done / replied）条目触发的自动刷新目标：
 * - 始终包含条目的 sceneId 与 affectedScenes；
 * - 若条目为 comment 或共享样式（rule / fallback），解析其 serviceId（优先 item.serviceId，回退画板 source.service）：
 *   1) 当前场景（sceneBoards）中同 serviceId 的画板纳入静默刷新（refreshBoardIds）；
 *   2) 项目内其他场景（allBoards）中同 serviceId 的画板仅使缩略图缓存失效（invalidateSnapshotBoardIds）。
 * @param {{ newlyDoneItems?: any[], sceneBoards?: any, allBoards?: any }} [options]
 */
export function collectAutoRefreshTargets({
  newlyDoneItems = [],
  sceneBoards = [],
  allBoards = null,
} = {}) {
  const currentBoards = normalizeBoardEntries(sceneBoards);
  const projectBoards = normalizeBoardEntries(allBoards);
  /** @type {Map<string, any>} */
  const boardById = new Map();
  for (const entry of projectBoards) {
    if (entry?.id) boardById.set(entry.id, entry);
  }
  for (const entry of currentBoards) {
    if (entry?.id) boardById.set(entry.id, entry);
  }

  const currentSceneBoardIds = new Set(currentBoards.map(entry => entry.id).filter(Boolean));
  /** @type {Set<string>} */
  const refreshBoardIds = new Set();
  /** @type {Set<string>} */
  const invalidateSnapshotBoardIds = new Set();
  /** @type {Set<string>} */
  const affectedServiceIds = new Set();

  for (const item of newlyDoneItems ?? []) {
    if (!item) continue;
    if (item.sceneId) refreshBoardIds.add(item.sceneId);
    for (const sId of item.affectedScenes ?? []) {
      if (sId) refreshBoardIds.add(sId);
    }
    if (shouldExpandSameServiceRefresh(item)) {
      const explicitServiceId = typeof item.serviceId === 'string' && item.serviceId.trim()
        ? item.serviceId.trim()
        : null;
      const boardServiceId = item.sceneId ? (boardById.get(item.sceneId)?.source?.service ?? null) : null;
      const serviceId = explicitServiceId ?? boardServiceId;
      if (serviceId) affectedServiceIds.add(serviceId);
    }
  }

  if (affectedServiceIds.size > 0) {
    for (const entry of currentBoards) {
      if (entry?.id && entry.source?.service && affectedServiceIds.has(entry.source.service)) {
        refreshBoardIds.add(entry.id);
      }
    }
    for (const entry of boardById.values()) {
      if (!entry?.id || currentSceneBoardIds.has(entry.id) || refreshBoardIds.has(entry.id)) continue;
      if (entry.source?.service && affectedServiceIds.has(entry.source.service)) {
        invalidateSnapshotBoardIds.add(entry.id);
      }
    }
  }

  return {
    refreshBoardIds: [...refreshBoardIds],
    invalidateSnapshotBoardIds: [...invalidateSnapshotBoardIds],
  };
}

/**
 * 收集「刷新当前场景画板」的目标：
 * - 当前场景内已挂载就绪的画板（bridges.get(id)?.ready）纳入静默刷新（refreshBoardIds）；
 * - 当前场景内未挂载/未就绪的画板纳入缩略图缓存失效（invalidateSnapshotBoardIds）；
 * - 不触及无关场景。
 * @param {{ sceneBoards?: any, bridges?: any }} [options]
 */
export function collectCurrentSceneRefreshTargets({
  sceneBoards = [],
  bridges = null,
} = {}) {
  const refreshBoardIds = new Set();
  const invalidateSnapshotBoardIds = new Set();
  for (const entry of normalizeBoardEntries(sceneBoards)) {
    if (!entry?.id) continue;
    if (bridges?.get?.(entry.id)?.ready) {
      refreshBoardIds.add(entry.id);
    } else {
      invalidateSnapshotBoardIds.add(entry.id);
    }
  }
  return {
    refreshBoardIds: [...refreshBoardIds],
    invalidateSnapshotBoardIds: [...invalidateSnapshotBoardIds],
  };
}
