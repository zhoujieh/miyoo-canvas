// @ts-check
/**
 * 画板工作区「场景导航」领域的纯逻辑函数（零读写副作用）。
 */
import { overviewId } from './scene-model.mjs';

export function sceneFromAddress(search = (typeof window !== 'undefined' && window?.location?.search) || '') {
  const scene = new URLSearchParams(search).get('scene');
  return scene === '.' ? overviewId : scene;
}

/**
 * 解析工作区初始应聚焦的场景分组 ID：
 * URL 地址参数 > 代理接入恢复目标 > 已保存相机场景 > 模型默认分组。
 * @param {{
 *   requestedSceneId?: string | null,
 *   entries?: any[],
 *   resumeBoardId?: string | null,
 *   savedSceneId?: string | null,
 *   model?: any,
 * }} [options]
 */
export function resolveInitialSceneId({
  requestedSceneId = null,
  entries = [],
  resumeBoardId = null,
  savedSceneId = null,
  model = null,
} = {}) {
  if (requestedSceneId && (requestedSceneId === ':overview' || entries.some(entry => entry.id === requestedSceneId))) {
    return requestedSceneId;
  }
  if (resumeBoardId && model) {
    if (savedSceneId && model.scene(savedSceneId)?.boards?.some((/** @type {any} */ item) => item.id === resumeBoardId)) {
      return savedSceneId;
    }
    const groupId = model.groupOf(resumeBoardId);
    if (groupId && entries.some(entry => entry.id === groupId)) {
      return groupId;
    }
  }
  if (savedSceneId && (entries.length === 0 || entries.some(entry => entry.id === savedSceneId))) {
    return savedSceneId;
  }
  return model?.initialGroup;
}

/**
 * 解析场景切换或初始进入时应默认选中的第一块画板 ID。
 * @param {any} scene
 * @param {string | null} [focusBoardId]
 */
export function resolveFirstBoardId(scene, focusBoardId = null) {
  if (focusBoardId && scene?.boards?.some((/** @type {any} */ board) => board.id === focusBoardId)) {
    return focusBoardId;
  }
  return scene?.boards?.[0]?.id;
}

/**
 * 查找 Agent 当前所在画板或场景对应的导航分组条目。
 * @param {any} agent
 * @param {any[]} [entries]
 * @param {any} [model]
 */
export function resolveAgentScene(agent, entries = [], model = null) {
  const targetId = (agent?.boardId ? model?.groupOf(agent.boardId) : null) ?? agent?.sceneId;
  return entries.find(item => item.id === targetId);
}

/**
 * 按场景 ID 查找对应的场景对象（兼容总览场景 ':overview'）。
 * @param {string | null | undefined} targetSceneId
 * @param {any[]} [entries]
 */
export function resolveSceneEntryById(targetSceneId, entries = []) {
  if (!targetSceneId) return null;
  if (targetSceneId === ':overview') return { id: ':overview', title: '全部场景' };
  return (Array.isArray(entries) ? entries : []).find(entry => entry.id === targetSceneId) ?? null;
}

/**
 * 解析撤销/重做后需要切回的目标场景对象（仅切换场景，不触发定位或放大）：
 * - 优先使用命令记录的 sceneScopeId（含 ':overview'）；
 * - 无 sceneScopeId 且焦点画板不在当前场景时，按 model.groupOf(focusBoardId) 定位所属场景；
 * - 若已在目标场景或目标场景不存在，返回 null。
 * @param {{
 *   command?: any,
 *   currentId?: string | null,
 *   entries?: any[],
 *   sceneBoards?: any[],
 *   model?: any,
 * }} [options]
 */
export function resolveRestoreSceneTarget({
  command,
  currentId,
  entries = [],
  sceneBoards = [],
  model = null,
} = {}) {
  const focusBoardId = command?.focusTarget?.boardIds?.[0] ?? null;
  let targetSceneId = command?.sceneScopeId ?? null;
  if (!targetSceneId && focusBoardId && model?.boards?.has?.(focusBoardId)) {
    const inCurrentScene = Array.isArray(sceneBoards) && sceneBoards.some(item => item?.id === focusBoardId);
    if (!inCurrentScene) {
      targetSceneId = model.groupOf?.(focusBoardId) ?? null;
    }
  }
  if (!targetSceneId || targetSceneId === currentId) return null;
  return resolveSceneEntryById(targetSceneId, entries);
}

/** @param {number} start @param {number} size @param {number} min @param {number} max */
function axisLocateOffset(start, size, min, max) {
  if (size > max - min - 24) return (min + max - size) / 2 - start;
  return Math.max(min + 12 - start, Math.min(0, max - 12 - start - size));
}

/**
 * 计算将画板内选中元素完整移入可见视口所需的画布相机平移量。
 * @param {{ elementRect?: any, boardRect?: any, viewport?: any, bounds?: any }} [options]
 */
export function computeElementLocatePan({ elementRect, boardRect, viewport, bounds } = {}) {
  if (!elementRect || !boardRect || !viewport || !viewport.w || !viewport.h || !bounds) {
    return { dx: 0, dy: 0 };
  }
  const { x, y, w, h } = elementRect;
  const left = boardRect.left + x * boardRect.width / viewport.w;
  const top = boardRect.top + y * boardRect.height / viewport.h;
  const width = w * boardRect.width / viewport.w;
  const height = h * boardRect.height / viewport.h;
  return {
    dx: axisLocateOffset(left, width, bounds.left, bounds.right),
    dy: axisLocateOffset(top, height, bounds.top, bounds.bottom),
  };
}

/**
 * 过滤并规整左侧场景菜单的可见分组：
 * - 忽略空分组；
 * - 未显式指定标题或标记为 flat 的分组以一级平铺展示，不渲染折叠分类头。
 * @param {any[]} [groups]
 */
export function resolveVisibleNavGroups(groups = []) {
  if (!Array.isArray(groups)) return [];
  return groups
    .filter(group => (group?.items?.length ?? 0) > 0)
    .map(group => ({
      ...group,
      flat: Boolean(group.flat || !group.title),
    }));
}

/**
 * 解析左侧场景项双击原位改名的提交结果：
 * 空串或纯空格自动复原为原名称（不提交、不报错）；与原名相同时不提交；否则提交去首尾空格后的新名称。
 * @param {unknown} draft
 * @param {string} [originalTitle]
 */
export function resolveInlineRename(draft, originalTitle = '') {
  const original = String(originalTitle ?? '');
  const trimmed = String(draft ?? '').trim();
  if (!trimmed || trimmed === original) {
    return { commit: false, value: original };
  }
  return { commit: true, value: trimmed };
}

/**
 * 生成左侧「新建场景」默认标题：优先使用「新场景」，重名时依次递增「新场景 2」「新场景 3」…
 * @param {any[]} [groups]
 */
export function nextSceneTitle(groups = []) {
  const used = new Set(
    (Array.isArray(groups) ? groups : [])
      .map(group => String(group?.title ?? '').trim())
      .filter(Boolean),
  );
  if (!used.has('新场景')) return '新场景';
  let index = 2;
  while (used.has(`新场景 ${index}`)) index += 1;
  return `新场景 ${index}`;
}

/**
 * 生成左侧「新建分组」默认标题：优先使用「新分组」，重名时依次递增「新分组 2」「新分组 3」…
 * @param {any[]} [navigation]
 */
export function nextCategoryTitle(navigation = []) {
  const used = new Set(
    (Array.isArray(navigation) ? navigation : [])
      .map(group => String(group?.title ?? '').trim())
      .filter(Boolean),
  );
  used.add('场景');
  if (!used.has('新分组')) return '新分组';
  let index = 2;
  while (used.has(`新分组 ${index}`)) index += 1;
  return `新分组 ${index}`;
}

/**
 * 根据当前激活场景计算新建场景的目标 category、kind 与插入 groups[] 的末尾索引。
 * @param {any[]} [navigation]
 * @param {any[]} [allGroups]
 * @param {string | null} [activeSceneId]
 */
export function resolveNewScenePlacement(navigation = [], allGroups = [], activeSceneId = null) {
  const navList = Array.isArray(navigation) ? navigation : [];
  const groups = Array.isArray(allGroups) ? allGroups : [];
  const activeBucket = navList.find(bucket => (bucket?.items ?? []).some((/** @type {any} */ item) => item?.id === activeSceneId))
    ?? navList[0]
    ?? null;
  if (!activeBucket) return { category: null, kind: 'free', index: groups.length };
  let category = null;
  let kind = 'free';
  if (activeBucket.id && activeBucket.id.startsWith('category:') && activeBucket.title) {
    category = activeBucket.title;
  } else if (activeBucket.id === 'flow' || activeBucket.id === 'state') {
    kind = activeBucket.id;
  }
  const memberIds = new Set((activeBucket.items ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
  let lastIdx = -1;
  for (let i = 0; i < groups.length; i++) {
    if (memberIds.has(groups[i]?.id)) lastIdx = i;
  }
  return { category, kind, index: lastIdx >= 0 ? lastIdx + 1 : groups.length };
}

/**
 * 按左侧菜单当前顺序计算删除场景后的就近切换目标：
 * 优先紧挨着的下一个场景；若删除的是最后一个则切到紧挨着的上一个；无剩余场景时返回 null。
 * @param {any[]} [entries]
 * @param {string} [deletedId]
 */
export function resolveNeighborSceneAfterDelete(entries = [], deletedId) {
  const navEntries = (Array.isArray(entries) ? entries : []).filter(item => item?.id && !String(item.id).startsWith(':'));
  const index = navEntries.findIndex(item => item.id === deletedId);
  if (index < 0) return navEntries[0] ?? null;
  if (index + 1 < navEntries.length) return navEntries[index + 1];
  if (index - 1 >= 0) return navEntries[index - 1];
  return null;
}

/**
 * 判定是否展示全空场景引导遮罩：仅在无左侧导航场景、且画布没有任何未分组画板/Section/自由元素时返回 true。
 * @param {any} [entries]
 * @param {any} [model]
 */
export function shouldShowEmptyScenesGuide(entries = [], model = null) {
  const sizeOf = (/** @type {any} */ value) => (value instanceof Map || value instanceof Set ? value.size : (Array.isArray(value) ? value.length : 0));
  return sizeOf(entries) === 0
    && sizeOf(model?.boards) === 0
    && sizeOf(model?.sections) === 0
    && sizeOf(model?.elements) === 0;
}
