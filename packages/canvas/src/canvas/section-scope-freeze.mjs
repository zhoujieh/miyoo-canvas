// @ts-check
import { nodeRectOf } from '@miyoo/schema/layout';

/**
 * 合法的 canvas.json 扩展字段（遵循 x-* 规范，schema 与服务端原生允许，无需改协议），
 * 用于持久化编入 Section 前挂在 page 下的画板原页面归属，确保跨刷新解散后回到原页面。
 */
export const ORIGIN_PARENTS_FIELD = 'x-origin-parents';

// 同会话内通过 reparentScenes 拖入已有 Section 的原页面归属运行态映射（groupId -> Map<sceneId, pageId>）。
const sessionOriginParents = new Map();

/**
 * 读取 groupItem 上持久化的原页面归属映射：
 * - 新格式为固定属性名对象数组 `[{ id, parent }]`（避免动态画板 ID 作为 JSON key 触发凭据校验）；
 * - 兼容读取旧版 `{ [sceneId]: pageId }` 对象格式。
 */
export function readPersistedOriginParents(/** @type {any} */ groupItem = null) {
  const map = new Map();
  const persisted = groupItem?.[ORIGIN_PARENTS_FIELD];
  if (Array.isArray(persisted)) {
    for (const entry of persisted) {
      if (typeof entry?.id === 'string' && typeof entry?.parent === 'string' && entry.id && entry.parent) {
        map.set(entry.id, entry.parent);
      }
    }
  } else if (persisted && typeof persisted === 'object') {
    for (const [sceneId, parentId] of Object.entries(persisted)) {
      if (typeof sceneId === 'string' && typeof parentId === 'string' && sceneId && parentId) {
        map.set(sceneId, parentId);
      }
    }
  }
  return map;
}

/**
 * 将原页面归属 Map 序列化为固定属性名的对象数组 `[{ id, parent }]`（空映射返回 null 以便删键）。
 */
export function serializeOriginParents(/** @type {any} */ map) {
  if (!map || !(map instanceof Map) || map.size === 0) return null;
  return [...map.entries()]
    .filter((/** @type {any} */ [id, parent]) => typeof id === 'string' && typeof parent === 'string' && id && parent)
    .sort((/** @type {any} */ [a], /** @type {any} */ [b]) => a.localeCompare(b))
    .map((/** @type {any} */ [id, parent]) => ({ id, parent }));
}

export function readOriginParentMap(/** @type {any} */ groupId, /** @type {any} */ groupItem = null) {
  const merged = readPersistedOriginParents(groupItem);
  const runtime = sessionOriginParents.get(groupId);
  if (runtime) {
    for (const [sceneId, parentId] of runtime.entries()) {
      merged.set(sceneId, parentId);
    }
  }
  return merged;
}

/**
 * 根据 reparentScenes 迁移列表计算各 Section 需要持久化的 `x-origin-parents` 增量补丁（对象数组或 null）。
 */
export function planReparentOriginUpdates(/** @type {any} */ { moves, sceneById, groupsById, pageIdSet, same }) {
  const pendingOriginOps = [];
  const originMapByGroup = new Map();
  const ensureOriginMap = (/** @type {any} */ groupId) => {
    let map = originMapByGroup.get(groupId);
    if (!map) {
      map = readOriginParentMap(groupId, groupsById.get(groupId));
      originMapByGroup.set(groupId, map);
    }
    return map;
  };
  for (const move of moves) {
    const scene = sceneById.get(move.id);
    if (!scene) continue;
    const prevParent = scene.parent ?? null;
    const nextParent = move.parent ?? null;
    if (prevParent === nextParent) continue;
    const prevGroup = prevParent ? groupsById.get(prevParent) : null;
    const nextGroup = nextParent ? groupsById.get(nextParent) : null;
    if (nextGroup?.kind === 'section') {
      if (prevParent && pageIdSet.has(prevParent)) {
        ensureOriginMap(nextParent).set(move.id, prevParent);
        pendingOriginOps.push({ groupId: nextParent, sceneId: move.id });
      } else if (prevGroup?.kind === 'section') {
        const carried = ensureOriginMap(prevParent).get(move.id);
        if (carried) {
          ensureOriginMap(nextParent).set(move.id, carried);
          pendingOriginOps.push({ groupId: nextParent, sceneId: move.id });
        }
      }
    }
    if (prevGroup?.kind === 'section') {
      ensureOriginMap(prevParent).delete(move.id);
      pendingOriginOps.push({ groupId: prevParent, sceneId: move.id });
    }
  }
  const originGroupUpdates = [];
  for (const [groupId, map] of originMapByGroup.entries()) {
    const groupItem = groupsById.get(groupId);
    if (!groupItem) continue;
    const rawBefore = groupItem[ORIGIN_PARENTS_FIELD] ?? null;
    const after = serializeOriginParents(map);
    if (!same(rawBefore, after)) originGroupUpdates.push({ id: groupId, before: rawBefore, after });
  }
  return { originGroupUpdates, pendingOriginOps };
}

export function deleteSessionOriginParent(/** @type {any} */ groupId, /** @type {any} */ sceneId) {
  const map = sessionOriginParents.get(groupId);
  if (!map) return;
  map.delete(sceneId);
  if (!map.size) sessionOriginParents.delete(groupId);
}

export function clearSessionOriginParents(/** @type {any} */ groupId) {
  if (groupId === undefined) {
    sessionOriginParents.clear();
    return;
  }
  sessionOriginParents.delete(groupId);
}

function worldOriginOfContainer(/** @type {any} */ model, /** @type {any} */ parentId) {
  if (!parentId) return { x: 0, y: 0 };
  const node = model.groups?.get(parentId)
    ?? model.pages?.get(parentId)
    ?? model.sections?.get(parentId);
  return {
    x: Number.isFinite(node?.x) ? node.x : 0,
    y: Number.isFinite(node?.y) ? node.y : 0,
  };
}

function recordFreezeNode(/** @type {any} */ id, /** @type {any} */ localPos, /** @type {any} */ existingNodes, /** @type {any} */ excludeIds, /** @type {any} */ beforeNodes, /** @type {any} */ afterNodes, /** @type {any} */ frozenIds) {
  if (!id || excludeIds.has(id)) return;
  if (Object.hasOwn(afterNodes, id) || nodeRectOf(existingNodes[id])) return;
  beforeNodes[id] = null;
  afterNodes[id] = { x: Math.round(localPos.x), y: Math.round(localPos.y) };
  frozenIds?.push(id);
}

/**
 * 写前按需固化（Freeze-on-Write）：
 * 在分组写盘前，将受影响作用域（父场景自身 + 同容器未固化兄弟；顶层为顶层未固化场景与未分组画板）
 * 的当前渲染局部坐标一并写入 afterNodes（beforeNodes 记为 null），并返回被动固化节点 ID 列表（frozenLayoutIds）。
 */
export function freezeUnplacedScopeNodes(/** @type {any} */ {
  model,
  canvas,
  existingNodes,
  scopeParents,
  excludeIds,
  beforeNodes,
  afterNodes,
}) {
  /** @type {any[]} */
  const frozenIds = [];
  const groupsById = new Map((canvas?.groups ?? []).map((/** @type {any} */ item) => [item?.id, item]));
  const pagesById = new Map((canvas?.pages ?? []).map((/** @type {any} */ item) => [item?.id, item]));

  let touchesRoot = false;
  const freezeRootScope = () => {
    for (const group of canvas?.groups ?? []) {
      if (!group?.id || group.parent || group.kind === 'section') continue;
      const rendered = model.groups?.get(group.id);
      if (!rendered) continue;
      recordFreezeNode(group.id, { x: rendered.x, y: rendered.y }, existingNodes, excludeIds, beforeNodes, afterNodes, frozenIds);
    }
    for (const page of canvas?.pages ?? []) {
      if (!page?.id || page.parent) continue;
      const rendered = model.pages?.get(page.id);
      if (!rendered) continue;
      recordFreezeNode(page.id, { x: rendered.x, y: rendered.y }, existingNodes, excludeIds, beforeNodes, afterNodes, frozenIds);
    }
    for (const scene of canvas?.scenes ?? []) {
      if (!scene?.id || scene.parent) continue;
      const rendered = model.boards?.get(scene.id);
      if (!rendered) continue;
      recordFreezeNode(scene.id, { x: rendered.x, y: rendered.y }, existingNodes, excludeIds, beforeNodes, afterNodes, frozenIds);
    }
  };

  const freezeContainerAncestors = (/** @type {any} */ containerId) => {
    let curId = containerId;
    const seen = new Set();
    while (curId && !seen.has(curId)) {
      seen.add(curId);
      const group = groupsById.get(curId);
      if (group) {
        if (group.kind !== 'section') {
          const rendered = model.groups?.get(curId);
          if (rendered) {
            const parentOrigin = worldOriginOfContainer(model, group.parent ?? null);
            recordFreezeNode(
              curId,
              { x: rendered.x - parentOrigin.x, y: rendered.y - parentOrigin.y },
              existingNodes,
              excludeIds,
              beforeNodes,
              afterNodes,
              frozenIds,
            );
          }
        }
        curId = group.parent ?? null;
        if (!curId) touchesRoot = true;
        continue;
      }
      const page = pagesById.get(curId);
      if (page) {
        const rendered = model.pages?.get(curId);
        if (rendered) {
          const parentOrigin = worldOriginOfContainer(model, page.parent ?? null);
          recordFreezeNode(
            curId,
            { x: rendered.x - parentOrigin.x, y: rendered.y - parentOrigin.y },
            existingNodes,
            excludeIds,
            beforeNodes,
            afterNodes,
            frozenIds,
          );
        }
        curId = page.parent ?? null;
        if (!curId) touchesRoot = true;
        continue;
      }
      break;
    }
  };

  for (const scopeParent of scopeParents) {
    if (scopeParent === null || scopeParent === undefined) {
      touchesRoot = true;
      continue;
    }

    freezeContainerAncestors(scopeParent);
    const origin = worldOriginOfContainer(model, scopeParent);
    for (const page of canvas?.pages ?? []) {
      if (!page?.id || page.parent !== scopeParent) continue;
      const rendered = model.pages?.get(page.id);
      if (!rendered) continue;
      recordFreezeNode(
        page.id,
        { x: rendered.x - origin.x, y: rendered.y - origin.y },
        existingNodes,
        excludeIds,
        beforeNodes,
        afterNodes,
        frozenIds,
      );
    }
    for (const scene of canvas?.scenes ?? []) {
      if (!scene?.id || scene.parent !== scopeParent) continue;
      const rendered = model.boards?.get(scene.id);
      if (!rendered) continue;
      recordFreezeNode(
        scene.id,
        { x: rendered.x - origin.x, y: rendered.y - origin.y },
        existingNodes,
        excludeIds,
        beforeNodes,
        afterNodes,
        frozenIds,
      );
    }
  }

  if (touchesRoot) {
    freezeRootScope();
  }
  return frozenIds;
}
