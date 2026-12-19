import { nodeRectOf } from '@miyoo/schema/layout';

/**
 * 合法的 canvas.json 扩展字段（遵循 x-* 规范，schema 与服务端原生允许，无需改协议），
 * 用于持久化编入 Section 前挂在 page 下的画板原页面归属，确保跨刷新解散后回到原页面。
 */
export const ORIGIN_PARENTS_FIELD = 'x-origin-parents';

// 同会话内通过 reparentScenes 拖入已有 Section 的原页面归属运行态映射（groupId -> Map<sceneId, pageId>）。
const sessionOriginParents = new Map();

export function readOriginParentMap(groupId, groupItem = null) {
  const merged = new Map();
  const persisted = groupItem?.[ORIGIN_PARENTS_FIELD];
  if (persisted && typeof persisted === 'object' && !Array.isArray(persisted)) {
    for (const [sceneId, parentId] of Object.entries(persisted)) {
      if (typeof sceneId === 'string' && typeof parentId === 'string' && sceneId && parentId) {
        merged.set(sceneId, parentId);
      }
    }
  }
  const runtime = sessionOriginParents.get(groupId);
  if (runtime) {
    for (const [sceneId, parentId] of runtime.entries()) {
      merged.set(sceneId, parentId);
    }
  }
  return merged;
}

export function setSessionOriginParent(groupId, sceneId, pageId) {
  if (!groupId || !sceneId || !pageId) return;
  let map = sessionOriginParents.get(groupId);
  if (!map) {
    map = new Map();
    sessionOriginParents.set(groupId, map);
  }
  map.set(sceneId, pageId);
}

export function deleteSessionOriginParent(groupId, sceneId) {
  const map = sessionOriginParents.get(groupId);
  if (!map) return;
  map.delete(sceneId);
  if (!map.size) sessionOriginParents.delete(groupId);
}

export function clearSessionOriginParents(groupId) {
  if (groupId === undefined) {
    sessionOriginParents.clear();
    return;
  }
  sessionOriginParents.delete(groupId);
}

function worldOriginOfContainer(model, parentId) {
  if (!parentId) return { x: 0, y: 0 };
  const node = model.groups?.get(parentId)
    ?? model.pages?.get(parentId)
    ?? model.sections?.get(parentId);
  return {
    x: Number.isFinite(node?.x) ? node.x : 0,
    y: Number.isFinite(node?.y) ? node.y : 0,
  };
}

function recordFreezeNode(id, localPos, existingNodes, excludeIds, beforeNodes, afterNodes) {
  if (!id || excludeIds.has(id)) return;
  if (Object.hasOwn(afterNodes, id) || nodeRectOf(existingNodes[id])) return;
  beforeNodes[id] = null;
  afterNodes[id] = { x: Math.round(localPos.x), y: Math.round(localPos.y) };
}

/**
 * 写前按需固化（Freeze-on-Write）：
 * 在分组写盘前，将受影响作用域（父场景自身 + 同容器未固化兄弟；顶层为顶层未固化场景与未分组画板）
 * 的当前渲染局部坐标一并写入 afterNodes（beforeNodes 记为 null），确保无位移且可单步无损撤销。
 */
export function freezeUnplacedScopeNodes({
  model,
  canvas,
  existingNodes,
  scopeParents,
  excludeIds,
  beforeNodes,
  afterNodes,
}) {
  const groupsById = new Map((canvas?.groups ?? []).map(item => [item?.id, item]));
  const pagesById = new Map((canvas?.pages ?? []).map(item => [item?.id, item]));

  const freezeContainerAncestors = containerId => {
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
            );
          }
        }
        curId = group.parent ?? null;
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
          );
        }
        curId = page.parent ?? null;
        continue;
      }
      break;
    }
  };

  for (const scopeParent of scopeParents) {
    if (scopeParent === null || scopeParent === undefined) {
      for (const group of canvas?.groups ?? []) {
        if (!group?.id || group.parent || group.kind === 'section') continue;
        const rendered = model.groups?.get(group.id);
        if (!rendered) continue;
        recordFreezeNode(group.id, { x: rendered.x, y: rendered.y }, existingNodes, excludeIds, beforeNodes, afterNodes);
      }
      for (const page of canvas?.pages ?? []) {
        if (!page?.id || page.parent) continue;
        const rendered = model.pages?.get(page.id);
        if (!rendered) continue;
        recordFreezeNode(page.id, { x: rendered.x, y: rendered.y }, existingNodes, excludeIds, beforeNodes, afterNodes);
      }
      for (const scene of canvas?.scenes ?? []) {
        if (!scene?.id || scene.parent) continue;
        const rendered = model.boards?.get(scene.id);
        if (!rendered) continue;
        recordFreezeNode(scene.id, { x: rendered.x, y: rendered.y }, existingNodes, excludeIds, beforeNodes, afterNodes);
      }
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
      );
    }
  }
}
