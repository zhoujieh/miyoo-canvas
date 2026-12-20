import { createSceneModel, nodeRectOf } from '@miyoo/schema/layout';
import { commitLayoutOrRollback } from './dual-write.mjs';
import { clearSessionOriginParents, freezeUnplacedScopeNodes } from './section-scope-freeze.mjs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function runAtomicDualWrite(patchDocument, hasLayoutPatch, fn) {
  if (hasLayoutPatch && typeof patchDocument?.withDeferredRefresh === 'function') {
    return patchDocument.withDeferredRefresh(fn);
  }
  return fn();
}

/**
 * 持久化调整左侧场景（groups）顺序到 canvas/canvas.json，并记录撤销/重做历史。
 */
export async function executeReorderGroups({ data, patchDocument, ids, order }) {
  const existing = (data.canvas?.groups ?? []).map(item => item?.id).filter(Boolean);
  if (!Array.isArray(ids) || !ids.length || existing.length < 2) return { ok: true, entry: null };
  const targetSet = new Set(ids);
  if (ids.some(id => !existing.includes(id)) || targetSet.size !== ids.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '场景排序参数无效。' }] } };
  }
  let cursor = 0;
  const afterIds = existing.map(id => (targetSet.has(id) ? ids[cursor++] : id));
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
export function planReorderGroupsRestore(entry, data, redo = false) {
  const currentIds = (data.canvas?.groups ?? []).map(item => item?.id).filter(Boolean);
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

/**
 * 删除分组（连同容器框、组内子页面/画板及关联连线），同步清理 layout.json。
 */
export async function executeDeleteGroup({ data, patchDocument, id, getLayoutEtag, order }) {
  const beforeCanvas = structuredClone(data.canvas);
  const beforeLayout = structuredClone(data.layout);
  const existingNodes = beforeLayout?.nodes ?? {};
  const groupIndex = (beforeCanvas.groups ?? []).findIndex(item => item?.id === id);
  const groupItem = beforeCanvas.groups?.[groupIndex];
  if (!groupItem) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '分组已不存在。' }] } };
  }

  const pages = (beforeCanvas.pages ?? [])
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item?.parent === id);
  const pageIds = new Set(pages.map(entry => entry.item.id));
  const scenes = (beforeCanvas.scenes ?? [])
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item?.parent === id || pageIds.has(item?.parent));
  const sceneIds = new Set(scenes.map(entry => entry.item.id));
  const links = (beforeCanvas.links ?? [])
    .map((item, index) => ({ item, index }))
    .filter(({ item }) =>
      sceneIds.has(item?.from) || sceneIds.has(item?.to)
      || pageIds.has(item?.from) || pageIds.has(item?.to)
      || item?.from === id || item?.to === id,
    );
  const variants = (beforeCanvas.scenes ?? [])
    .filter(item => item && !sceneIds.has(item.id) && sceneIds.has(item.variantOf))
    .map(item => ({ id: item.id, variantOf: item.variantOf }));

  const beforeModel = createSceneModel(data.view ?? beforeCanvas, beforeLayout, data.devices ?? {});
  const beforeNodes = {};
  const afterNodes = {};
  for (const nodeId of [id, ...pageIds, ...sceneIds]) {
    const rect = nodeRectOf(existingNodes[nodeId]);
    if (rect) {
      beforeNodes[nodeId] = rect;
      afterNodes[nodeId] = null;
    }
  }
  // 写前按需固化：删除分组前固化所属父场景及同容器未固化兄弟（顶层时固化未固化场景与未分组画板）
  freezeUnplacedScopeNodes({
    model: beforeModel,
    canvas: beforeCanvas,
    existingNodes,
    scopeParents: new Set([groupItem.parent ?? null]),
    excludeIds: new Set([id, ...pageIds, ...sceneIds]),
    beforeNodes,
    afterNodes,
  });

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
      rollbackBody: {
        op: 'restoreGroup',
        group: { index: groupIndex, item: groupItem },
        ...(pages.length ? { pages } : {}),
        ...(scenes.length ? { scenes } : {}),
        ...(links.length ? { links } : {}),
        ...(variants.length ? { variants } : {}),
      },
      canvasEtag: result.etag ?? null,
      patchDocument,
      failureMessage: '清理分组布局失败',
    });
    if (!layoutOutcome.ok) return layoutOutcome;
    clearSessionOriginParents(id);
    return {
      ok: true,
      result,
      layoutWarning: null,
      entry: {
        kind: 'deleteGroup',
        group: { index: groupIndex, item: groupItem },
        pages,
        scenes,
        links,
        variants,
        layout: layoutOutcome.layoutDiff,
        order,
      },
    };
  });
}

/**
 * 规划 deleteGroup 历史条目的撤销/重做补丁并校验基线。
 */
export function planDeleteGroupRestore(entry, data, redo, layoutNodes) {
  const groups = data.canvas?.groups ?? [];
  const groupIds = new Set(groups.map(item => item?.id).filter(Boolean));
  const id = entry.group?.item?.id;
  if (!id) return { ok: false, reason: 'missing' };
  const redoBody = { op: 'deleteGroup', id };
  const undoBody = {
    op: 'restoreGroup',
    group: entry.group,
    ...(entry.pages?.length ? { pages: entry.pages } : {}),
    ...(entry.scenes?.length ? { scenes: entry.scenes } : {}),
    ...(entry.links?.length ? { links: entry.links } : {}),
    ...(entry.variants?.length ? { variants: entry.variants } : {}),
  };
  if (redo) {
    const current = groups.find(item => item?.id === id);
    if (!current || !same(current, entry.group.item)) return { ok: false, reason: 'stale' };
    return { ok: true, canvasBody: redoBody, rollbackCanvasBody: undoBody, layoutNodes };
  }
  if (groupIds.has(id)) return { ok: false, reason: 'stale' };
  const sceneIds = new Set((data.canvas?.scenes ?? []).map(item => item?.id).filter(Boolean));
  if ((entry.scenes ?? []).some(saved => sceneIds.has(saved?.item?.id))) return { ok: false, reason: 'stale' };
  return { ok: true, canvasBody: undoBody, rollbackCanvasBody: redoBody, layoutNodes };
}
