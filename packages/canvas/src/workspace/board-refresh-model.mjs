/**
 * 画板工作区「画板刷新与标注同步抑制」领域的纯逻辑函数（零读写副作用）。
 */

export const ACTIVE_AGENT_ACTIONS = new Set(['thinking', 'editing', 'generating', 'queued']);

/**
 * 向集合中不可变添加画板 ID；已存在时原样返回以保持引用稳定。
 */
export function addBoardIdToSet(prevSet, boardId) {
  if (prevSet.has(boardId)) return prevSet;
  const next = new Set(prevSet);
  next.add(boardId);
  return next;
}

/**
 * 从集合中不可变移除画板 ID；不存在时原样返回以保持引用稳定。
 */
export function removeBoardIdFromSet(prevSet, boardId) {
  if (!prevSet.has(boardId)) return prevSet;
  const next = new Set(prevSet);
  next.delete(boardId);
  return next;
}

/**
 * 汇总在刷新中、Agent 正在处理中或修改单条目已派发/接单时应暂隐标注的画板 ID 集合。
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
