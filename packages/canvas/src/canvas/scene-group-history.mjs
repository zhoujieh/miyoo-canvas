// @ts-check
import { createSceneModel, nodeRectOf } from '@miyoo/schema/layout';
import { commitLayoutOrRollback } from './dual-write.mjs';
import { clearSessionOriginParents, freezeUnplacedScopeNodes } from './section-scope-freeze.mjs';
import { sameJson as same } from '../lib/shared-utils.mjs';

function runAtomicDualWrite(/** @type {any} */ patchDocument, /** @type {any} */ hasLayoutPatch, /** @type {any} */ fn) {
  if (hasLayoutPatch && typeof patchDocument?.withDeferredRefresh === 'function') {
    return patchDocument.withDeferredRefresh(fn);
  }
  return fn();
}

/**
 * 持久化调整左侧场景（groups）顺序到 canvas/canvas.json，并记录撤销/重做历史。
 */
export async function executeReorderGroups(/** @type {any} */ { data, patchDocument, ids, order }) {
  const existing = (data.canvas?.groups ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean);
  if (!Array.isArray(ids) || !ids.length || existing.length < 2) return { ok: true, entry: null };
  const targetSet = new Set(ids);
  if (ids.some((/** @type {any} */ id) => !existing.includes(id)) || targetSet.size !== ids.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '场景排序参数无效。' }] } };
  }
  let cursor = 0;
  const afterIds = existing.map((/** @type {any} */ id) => (targetSet.has(id) ? ids[cursor++] : id));
  if (same(existing, afterIds)) return { ok: true, entry: null };

  let result;
  try {
    result = await patchDocument('canvas', { op: 'reorderGroups', ids }, data.etags?.canvas);
  } catch {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法保存场景顺序，请检查画板服务连接。' }] } };
  }
  if (!result?.ok) return { ok: false, result };
  return {
    ok: true,
    result,
    entry: { kind: 'reorderGroups', beforeIds: existing, afterIds, order },
  };
}

/**
 * 规划 reorderGroups 历史条目的撤销/重做补丁并校验顺序基线。
 */
export function planReorderGroupsRestore(/** @type {any} */ entry, /** @type {any} */ data, redo = false) {
  const currentIds = (data.canvas?.groups ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean);
  const expected = redo ? entry.beforeIds : entry.afterIds;
  if (!Array.isArray(expected) || !same(currentIds, expected)) {
    return { ok: false, reason: 'stale' };
  }
  const target = redo ? entry.afterIds : entry.beforeIds;
  return {
    ok: true,
    canvasBody: { op: 'reorderGroups', ids: target },
    rollbackCanvasBody: { op: 'reorderGroups', ids: expected },
    layoutNodes: null,
  };
}

function collectCascadeGroupIds(/** @type {any} */ groups = [], /** @type {any} */ rootIds) {
  const deletedGroupIds = new Set(Array.isArray(rootIds) ? rootIds : [rootIds]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const group of groups ?? []) {
      if (group?.id && group.parent && deletedGroupIds.has(group.parent) && !deletedGroupIds.has(group.id)) {
        deletedGroupIds.add(group.id);
        expanded = true;
      }
    }
  }
  return deletedGroupIds;
}

function collectCascadeSnapshot(/** @type {any} */ beforeCanvas, /** @type {any} */ deletedGroupIds) {
  const pages = (beforeCanvas.pages ?? [])
    .map((/** @type {any} */ item, /** @type {any} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => deletedGroupIds.has(item?.parent));
  const pageIds = new Set(pages.map((/** @type {any} */ entry) => entry.item.id));
  const scenes = (beforeCanvas.scenes ?? [])
    .map((/** @type {any} */ item, /** @type {any} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => deletedGroupIds.has(item?.parent) || pageIds.has(item?.parent));
  const sceneIds = new Set(scenes.map((/** @type {any} */ entry) => entry.item.id));
  const elements = (beforeCanvas.elements ?? [])
    .map((/** @type {any} */ item, /** @type {any} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => item?.scene && deletedGroupIds.has(item.scene));
  const elementIds = new Set(elements.map((/** @type {any} */ entry) => entry.item.id));
  const links = (beforeCanvas.links ?? [])
    .map((/** @type {any} */ item, /** @type {any} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) =>
      sceneIds.has(item?.from) || sceneIds.has(item?.to)
      || pageIds.has(item?.from) || pageIds.has(item?.to)
      || deletedGroupIds.has(item?.from) || deletedGroupIds.has(item?.to),
    );
  const variants = (beforeCanvas.scenes ?? [])
    .filter((/** @type {any} */ item) => item && !sceneIds.has(item.id) && sceneIds.has(item.variantOf))
    .map((/** @type {any} */ item) => ({ id: item.id, variantOf: item.variantOf }));
  return { pages, pageIds, scenes, sceneIds, elements, elementIds, links, variants };
}

/**
 * 批量重命名左侧一级分组（原子更新组内所有导航场景的 category，支持 ⌘Z 还原原 category/未分类态）。
 */
export async function executeRenameCategory(/** @type {any} */ { data, patchDocument, items, order }) {
  if (!Array.isArray(items) || !items.length) return { ok: true, entry: null };
  const byId = new Map((data.canvas?.groups ?? []).map((/** @type {any} */ item) => [item?.id, item]));
  const beforeItems = [];
  const afterItems = [];
  for (const entry of items) {
    const target = byId.get(entry?.id);
    if (!target) continue;
    const prev = target.category ?? null;
    const next = entry.category ?? null;
    if (prev === next) continue;
    beforeItems.push({ id: target.id, category: prev });
    afterItems.push({ id: target.id, category: next });
  }
  if (!afterItems.length) return { ok: true, entry: null };
  let result;
  try {
    result = await patchDocument('canvas', { op: 'updateGroupsCategory', items: afterItems }, data.etags?.canvas);
  } catch {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法重命名分组，请检查画板服务连接。' }] } };
  }
  if (!result?.ok) return { ok: false, result };
  return { ok: true, result, entry: { kind: 'renameCategory', beforeItems, afterItems, order } };
}

/**
 * 规划 renameCategory 历史条目的撤销/重做补丁并校验每个场景当前的 category 基线。
 */
export function planRenameCategoryRestore(/** @type {any} */ entry, /** @type {any} */ data, redo = false) {
  const byId = new Map((data.canvas?.groups ?? []).map((/** @type {any} */ item) => [item?.id, item]));
  const expected = redo ? entry.beforeItems : entry.afterItems;
  const target = redo ? entry.afterItems : entry.beforeItems;
  if (!Array.isArray(expected) || !Array.isArray(target) || !expected.length) return { ok: false, reason: 'missing' };
  for (const item of expected) {
    const current = byId.get(item.id);
    if (!current || (current.category ?? null) !== (item.category ?? null)) {
      return { ok: false, reason: 'stale' };
    }
  }
  return {
    ok: true,
    canvasBody: { op: 'updateGroupsCategory', items: target },
    rollbackCanvasBody: { op: 'updateGroupsCategory', items: expected },
    layoutNodes: null,
  };
}

/**
 * 原子跨分组移动单个二级场景（同步更新 category 与 groups[] 顺序，支持一步 ⌘Z 撤销与重做）。
 */
export async function executeMoveSceneToCategory(/** @type {any} */ { data, patchDocument, id, category, ids, order }) {
  const groups = data.canvas?.groups ?? [];
  const target = groups.find((/** @type {any} */ item) => item?.id === id);
  if (!target) return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '目标场景不存在。' }] } };
  const existingIds = groups.map((/** @type {any} */ item) => item?.id).filter(Boolean);
  const beforeCategory = target.category ?? null;
  const afterCategory = category ?? null;
  let afterIds = existingIds;
  if (Array.isArray(ids) && ids.length) {
    const targetSet = new Set(ids);
    if (ids.some((/** @type {any} */ gid) => !existingIds.includes(gid)) || targetSet.size !== ids.length) {
      return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '场景排序参数无效。' }] } };
    }
    let cursor = 0;
    afterIds = existingIds.map((/** @type {any} */ gid) => (targetSet.has(gid) ? ids[cursor++] : gid));
  }
  if (beforeCategory === afterCategory && same(existingIds, afterIds)) return { ok: true, entry: null };

  let result;
  try {
    result = await patchDocument(
      'canvas',
      { op: 'moveSceneToCategory', id, category: afterCategory, ...(Array.isArray(ids) && ids.length ? { ids } : {}) },
      data.etags?.canvas,
    );
  } catch {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法移动场景，请检查画板服务连接。' }] } };
  }
  if (!result?.ok) return { ok: false, result };
  return {
    ok: true,
    result,
    entry: { kind: 'moveSceneToCategory', id, beforeCategory, afterCategory, beforeIds: existingIds, afterIds, order },
  };
}

/**
 * 规划 moveSceneToCategory 历史条目的撤销/重做补丁并校验 category 与顺序基线。
 */
export function planMoveSceneToCategoryRestore(/** @type {any} */ entry, /** @type {any} */ data, redo = false) {
  const groups = data.canvas?.groups ?? [];
  const current = groups.find((/** @type {any} */ item) => item?.id === entry.id);
  const currentIds = groups.map((/** @type {any} */ item) => item?.id).filter(Boolean);
  const expectedCat = redo ? entry.beforeCategory : entry.afterCategory;
  const targetCat = redo ? entry.afterCategory : entry.beforeCategory;
  const expectedIds = redo ? entry.beforeIds : entry.afterIds;
  const targetIds = redo ? entry.afterIds : entry.beforeIds;
  if (!current || (current.category ?? null) !== (expectedCat ?? null) || !same(currentIds, expectedIds)) {
    return { ok: false, reason: 'stale' };
  }
  return {
    ok: true,
    canvasBody: { op: 'moveSceneToCategory', id: entry.id, category: targetCat ?? null, ids: targetIds },
    rollbackCanvasBody: { op: 'moveSceneToCategory', id: entry.id, category: expectedCat ?? null, ids: expectedIds },
    layoutNodes: null,
  };
}

/**
 * 整组删除左侧一级分组（原子级联清理组内全部场景、子 Section、画板/页面、连线、归属自由元素与布局节点）。
 */
export async function executeDeleteCategory(/** @type {any} */ { data, patchDocument, ids, activeSceneId = null, getLayoutEtag, order }) {
  const rootIds = [...new Set((ids ?? []).filter(Boolean))];
  if (!rootIds.length) return { ok: true, entry: null };
  const beforeCanvas = structuredClone(data.canvas);
  const beforeLayout = structuredClone(data.layout);
  const existingNodes = beforeLayout?.nodes ?? {};
  const allGroups = beforeCanvas.groups ?? [];
  const rootSet = new Set(rootIds);
  if (rootIds.some((/** @type {any} */ id) => !allGroups.some((/** @type {any} */ item) => item?.id === id))) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '分组内部分场景已不存在。' }] } };
  }

  const deletedGroupIds = collectCascadeGroupIds(allGroups, rootIds);
  const groups = allGroups.map((/** @type {any} */ item, /** @type {any} */ index) => ({ item, index })).filter((/** @type {any} */ { item }) => deletedGroupIds.has(item?.id));
  const snap = collectCascadeSnapshot(beforeCanvas, deletedGroupIds);
  const beforeModel = createSceneModel(data.view ?? beforeCanvas, beforeLayout, data.devices ?? {});
  const beforeNodes = /** @type {Record<string, any>} */ ({});
  const afterNodes = /** @type {Record<string, any>} */ ({});
  const deletedNodeIds = new Set([...deletedGroupIds, ...snap.pageIds, ...snap.sceneIds, ...snap.elementIds]);
  for (const nodeId of deletedNodeIds) {
    const rect = nodeRectOf(existingNodes[nodeId]);
    if (rect) {
      beforeNodes[nodeId] = rect;
      afterNodes[nodeId] = null;
    }
  }
  const scopeParents = new Set(groups.filter((/** @type {any} */ { item }) => rootSet.has(item.id)).map((/** @type {any} */ { item }) => item.parent ?? null));
  const frozenLayoutIds = freezeUnplacedScopeNodes({
    model: beforeModel,
    canvas: beforeCanvas,
    existingNodes,
    scopeParents,
    excludeIds: deletedNodeIds,
    beforeNodes,
    afterNodes,
  });

  const rollbackBody = {
    op: 'restoreGroups',
    groups,
    ...(snap.pages.length ? { pages: snap.pages } : {}),
    ...(snap.scenes.length ? { scenes: snap.scenes } : {}),
    ...(snap.links.length ? { links: snap.links } : {}),
    ...(snap.variants.length ? { variants: snap.variants } : {}),
    ...(snap.elements.length ? { elements: snap.elements } : {}),
  };

  const hasLayoutPatch = Object.keys(afterNodes).length > 0;
  return runAtomicDualWrite(patchDocument, hasLayoutPatch, async () => {
    let result;
    try {
      result = await patchDocument(
        'canvas',
        { op: 'deleteGroups', ids: rootIds },
        data.etags?.canvas,
        hasLayoutPatch ? { deferRefresh: true } : undefined,
      );
    } catch {
      return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法删除分组，请检查画板服务连接。' }] } };
    }
    if (!result?.ok) return { ok: false, result };
    const layoutOutcome = await commitLayoutOrRollback({
      afterPatch: afterNodes,
      beforePatch: beforeNodes,
      initialLayoutEtag: data.etags?.layout,
      getLayoutEtag,
      rollbackBody,
      canvasEtag: result.etag ?? null,
      patchDocument,
      failureMessage: '清理分组布局失败',
    });
    if (!layoutOutcome.ok) return layoutOutcome;
    for (const groupId of deletedGroupIds) clearSessionOriginParents(groupId);
    return {
      ok: true,
      result,
      layoutWarning: null,
      entry: {
        kind: 'deleteCategory',
        rootIds,
        groups,
        activeSceneId: activeSceneId && deletedGroupIds.has(activeSceneId) ? activeSceneId : null,
        pages: snap.pages,
        scenes: snap.scenes,
        links: snap.links,
        variants: snap.variants,
        ...(snap.elements.length ? { elements: snap.elements } : {}),
        layout: layoutOutcome.layoutDiff,
        ...(frozenLayoutIds.length ? { frozenLayoutIds } : {}),
        order,
      },
    };
  });
}

/**
 * 规划 deleteCategory 历史条目的撤销/重做补丁并校验基线。
 */
export function planDeleteCategoryRestore(/** @type {any} */ entry, /** @type {any} */ data, /** @type {any} */ redo, /** @type {any} */ layoutNodes) {
  const existingGroups = data.canvas?.groups ?? [];
  const groupById = new Map(existingGroups.map((/** @type {any} */ item) => [item?.id, item]));
  const rootIds = entry.rootIds ?? [];
  const groups = entry.groups ?? [];
  if (!rootIds.length || !groups.length) return { ok: false, reason: 'missing' };
  const redoBody = { op: 'deleteGroups', ids: rootIds };
  const undoBody = {
    op: 'restoreGroups',
    groups,
    ...(entry.pages?.length ? { pages: entry.pages } : {}),
    ...(entry.scenes?.length ? { scenes: entry.scenes } : {}),
    ...(entry.links?.length ? { links: entry.links } : {}),
    ...(entry.variants?.length ? { variants: entry.variants } : {}),
    ...(entry.elements?.length ? { elements: entry.elements } : {}),
  };
  if (redo) {
    for (const saved of groups) {
      const current = groupById.get(saved?.item?.id);
      if (!current || !same(current, saved.item)) return { ok: false, reason: 'stale' };
    }
    return { ok: true, canvasBody: redoBody, rollbackCanvasBody: undoBody, layoutNodes };
  }
  if (groups.some((/** @type {any} */ saved) => groupById.has(saved?.item?.id))) return { ok: false, reason: 'stale' };
  const sceneIds = new Set((data.canvas?.scenes ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
  if ((entry.scenes ?? []).some((/** @type {any} */ saved) => sceneIds.has(saved?.item?.id))) return { ok: false, reason: 'stale' };
  const elementIds = new Set((data.canvas?.elements ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
  if ((entry.elements ?? []).some((/** @type {any} */ saved) => elementIds.has(saved?.item?.id))) return { ok: false, reason: 'stale' };
  return { ok: true, canvasBody: undoBody, rollbackCanvasBody: redoBody, layoutNodes };
}

/**
 * 删除分组（连同子 Section、组内子页面/画板、归属自由元素及关联连线），同步清理 layout.json。
 */
export async function executeDeleteGroup(/** @type {any} */ { data, patchDocument, id, getLayoutEtag, order }) {
  const beforeCanvas = structuredClone(data.canvas);
  const beforeLayout = structuredClone(data.layout);
  const existingNodes = beforeLayout?.nodes ?? {};
  const groupIndex = (beforeCanvas.groups ?? []).findIndex((/** @type {any} */ item) => item?.id === id);
  const groupItem = beforeCanvas.groups?.[groupIndex];
  if (!groupItem) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '分组已不存在。' }] } };
  }

  const deletedGroupIds = collectCascadeGroupIds(beforeCanvas.groups, id);
  const subGroups = (beforeCanvas.groups ?? [])
    .map((/** @type {any} */ item, /** @type {any} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => item?.id !== id && deletedGroupIds.has(item?.id));
  const pages = (beforeCanvas.pages ?? [])
    .map((/** @type {any} */ item, /** @type {any} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => deletedGroupIds.has(item?.parent));
  const pageIds = new Set(pages.map((/** @type {any} */ entry) => entry.item.id));
  const scenes = (beforeCanvas.scenes ?? [])
    .map((/** @type {any} */ item, /** @type {any} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => deletedGroupIds.has(item?.parent) || pageIds.has(item?.parent));
  const sceneIds = new Set(scenes.map((/** @type {any} */ entry) => entry.item.id));
  const elements = (beforeCanvas.elements ?? [])
    .map((/** @type {any} */ item, /** @type {any} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => item?.scene && deletedGroupIds.has(item.scene));
  const elementIds = new Set(elements.map((/** @type {any} */ entry) => entry.item.id));
  const links = (beforeCanvas.links ?? [])
    .map((/** @type {any} */ item, /** @type {any} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) =>
      sceneIds.has(item?.from) || sceneIds.has(item?.to)
      || pageIds.has(item?.from) || pageIds.has(item?.to)
      || deletedGroupIds.has(item?.from) || deletedGroupIds.has(item?.to),
    );
  const variants = (beforeCanvas.scenes ?? [])
    .filter((/** @type {any} */ item) => item && !sceneIds.has(item.id) && sceneIds.has(item.variantOf))
    .map((/** @type {any} */ item) => ({ id: item.id, variantOf: item.variantOf }));

  const beforeModel = createSceneModel(data.view ?? beforeCanvas, beforeLayout, data.devices ?? {});
  const beforeNodes = /** @type {Record<string, any>} */ ({});
  const afterNodes = /** @type {Record<string, any>} */ ({});
  const deletedNodeIds = new Set([...deletedGroupIds, ...pageIds, ...sceneIds, ...elementIds]);
  for (const nodeId of deletedNodeIds) {
    const rect = nodeRectOf(existingNodes[nodeId]);
    if (rect) {
      beforeNodes[nodeId] = rect;
      afterNodes[nodeId] = null;
    }
  }
  // 写前按需固化：删除分组前固化所属父场景及同容器未固化兄弟（顶层时固化未固化场景与未分组画板）
  const frozenLayoutIds = freezeUnplacedScopeNodes({
    model: beforeModel,
    canvas: beforeCanvas,
    existingNodes,
    scopeParents: new Set([groupItem.parent ?? null]),
    excludeIds: deletedNodeIds,
    beforeNodes,
    afterNodes,
  });

  const rollbackBody = {
    op: 'restoreGroup',
    group: { index: groupIndex, item: groupItem },
    ...(subGroups.length ? { subGroups } : {}),
    ...(pages.length ? { pages } : {}),
    ...(scenes.length ? { scenes } : {}),
    ...(links.length ? { links } : {}),
    ...(variants.length ? { variants } : {}),
    ...(elements.length ? { elements } : {}),
  };

  const hasLayoutPatch = Object.keys(afterNodes).length > 0;
  return runAtomicDualWrite(patchDocument, hasLayoutPatch, async () => {
    let result;
    try {
      result = await patchDocument(
        'canvas',
        { op: 'deleteGroup', id },
        data.etags?.canvas,
        hasLayoutPatch ? { deferRefresh: true } : undefined,
      );
    } catch {
      return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法删除分组，请检查画板服务连接。' }] } };
    }
    if (!result?.ok) return { ok: false, result };

    const layoutOutcome = await commitLayoutOrRollback({
      afterPatch: afterNodes,
      beforePatch: beforeNodes,
      initialLayoutEtag: data.etags?.layout,
      getLayoutEtag,
      rollbackBody,
      canvasEtag: result.etag ?? null,
      patchDocument,
      failureMessage: '清理分组布局失败',
    });
    if (!layoutOutcome.ok) return layoutOutcome;
    for (const groupId of deletedGroupIds) clearSessionOriginParents(groupId);
    return {
      ok: true,
      result,
      layoutWarning: null,
      entry: {
        kind: 'deleteGroup',
        group: { index: groupIndex, item: groupItem },
        ...(subGroups.length ? { subGroups } : {}),
        pages,
        scenes,
        links,
        variants,
        ...(elements.length ? { elements } : {}),
        layout: layoutOutcome.layoutDiff,
        ...(frozenLayoutIds.length ? { frozenLayoutIds } : {}),
        order,
      },
    };
  });
}

/**
 * 规划 deleteGroup 历史条目的撤销/重做补丁并校验基线。
 */
export function planDeleteGroupRestore(/** @type {any} */ entry, /** @type {any} */ data, /** @type {any} */ redo, /** @type {any} */ layoutNodes) {
  const groups = data.canvas?.groups ?? [];
  const groupIds = new Set(groups.map((/** @type {any} */ item) => item?.id).filter(Boolean));
  const id = entry.group?.item?.id;
  if (!id) return { ok: false, reason: 'missing' };
  const redoBody = { op: 'deleteGroup', id };
  const undoBody = {
    op: 'restoreGroup',
    group: entry.group,
    ...(entry.subGroups?.length ? { subGroups: entry.subGroups } : {}),
    ...(entry.pages?.length ? { pages: entry.pages } : {}),
    ...(entry.scenes?.length ? { scenes: entry.scenes } : {}),
    ...(entry.links?.length ? { links: entry.links } : {}),
    ...(entry.variants?.length ? { variants: entry.variants } : {}),
    ...(entry.elements?.length ? { elements: entry.elements } : {}),
  };
  if (redo) {
    const current = groups.find((/** @type {any} */ item) => item?.id === id);
    if (!current || !same(current, entry.group.item)) return { ok: false, reason: 'stale' };
    return { ok: true, canvasBody: redoBody, rollbackCanvasBody: undoBody, layoutNodes };
  }
  if (groupIds.has(id)) return { ok: false, reason: 'stale' };
  if ((entry.subGroups ?? []).some((/** @type {any} */ saved) => groupIds.has(saved?.item?.id))) return { ok: false, reason: 'stale' };
  const sceneIds = new Set((data.canvas?.scenes ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
  if ((entry.scenes ?? []).some((/** @type {any} */ saved) => sceneIds.has(saved?.item?.id))) return { ok: false, reason: 'stale' };
  const elementIds = new Set((data.canvas?.elements ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
  if ((entry.elements ?? []).some((/** @type {any} */ saved) => elementIds.has(saved?.item?.id))) return { ok: false, reason: 'stale' };
  return { ok: true, canvasBody: undoBody, rollbackCanvasBody: redoBody, layoutNodes };
}
