// @ts-check
import { commitLayoutOrRollback, commitLayoutWithRetry, withDeferredDualWrite } from '../canvas/dual-write.mjs';
import { sameJson as same } from '../canvas/shared-utils.mjs';
import { coordinateOf, rectOf } from './footprint.mjs';

/** @param {any} params */
async function commitAtomicLayout({ afterPatch, beforePatch, layoutEtag, canvasEtag, rollbackBody, patchDocument, getLayoutEtag, failureMessage, rollbackTargetLabel = '画布改动' }) {
  if (!afterPatch || !Object.keys(afterPatch).length) return { ok: true, layoutDiff: null };
  return commitLayoutOrRollback(/** @type {any} */ ({
    afterPatch, beforePatch, initialLayoutEtag: layoutEtag, getLayoutEtag,
    rollbackBody, canvasEtag, patchDocument, failureMessage, rollbackTargetLabel,
  }));
}

/**
 * @param {any} entry
 * @param {any} data
 * @param {boolean} [redo]
 */
export function planElementHistoryRestore(entry, data, redo = false) {
  if (entry.kind === 'addElement') {
    const id = entry.element?.id;
    if (!id) return { ok: false, reason: 'missing' };
    const existing = (data.canvas?.elements ?? []).find((/** @type {any} */ item) => item?.id === id);
    const nodes = data.layout?.nodes ?? {};
    if (redo) {
      if (existing) return { ok: false, reason: 'stale' };
      return {
        ok: true,
        canvasBody: { op: 'restoreElements', elements: [{ index: entry.index ?? 0, item: entry.element }] },
        rollbackCanvasBody: { op: 'deleteElements', ids: [id] },
        layoutNodes: entry.layout?.after ?? null,
      };
    }
    if (!existing || !same(existing, entry.element)) return { ok: false, reason: 'stale' };
    if (entry.layout?.after?.[id] && !same(rectOf(nodes[id]), rectOf(entry.layout.after[id]))) {
      return { ok: false, reason: 'stale' };
    }
    return {
      ok: true,
      canvasBody: { op: 'deleteElements', ids: [id] },
      rollbackCanvasBody: { op: 'restoreElements', elements: [{ index: entry.index ?? 0, item: entry.element }] },
      layoutNodes: entry.layout?.before ?? { [id]: null },
    };
  }

  if (entry.kind === 'updateElement') {
    const current = (data.canvas?.elements ?? []).find((/** @type {any} */ item) => item?.id === entry.id);
    const expected = redo ? entry.before : entry.after;
    if (!current || Object.entries(expected ?? {}).some(([key, value]) => !same(value, current[key] ?? null))) {
      return { ok: false, reason: 'stale' };
    }
    if (entry.layout) {
      const expectedLayout = redo ? entry.layout.before : entry.layout.after;
      const nodes = data.layout?.nodes ?? {};
      for (const [nodeId, expectedPatch] of Object.entries(expectedLayout ?? {})) {
        const actualRect = /** @type {Record<string, any> | null} */ (rectOf(nodes[nodeId]));
        for (const [dim, val] of Object.entries(expectedPatch ?? {})) {
          if (!same(val ?? null, actualRect?.[dim] ?? null)) {
            return { ok: false, reason: 'stale' };
          }
        }
      }
    }
    const targetChanges = redo ? entry.after : entry.before;
    const rollbackChanges = redo ? entry.before : entry.after;
    return {
      ok: true,
      canvasBody: Object.keys(targetChanges ?? {}).length
        ? { op: 'updateElement', id: entry.id, changes: targetChanges }
        : null,
      rollbackCanvasBody: Object.keys(rollbackChanges ?? {}).length
        ? { op: 'updateElement', id: entry.id, changes: rollbackChanges }
        : null,
      layoutNodes: entry.layout ? (redo ? entry.layout.after : entry.layout.before) : null,
    };
  }

  if (entry.kind === 'deleteElements') {
    if (!Array.isArray(entry.elements) || !entry.elements.length) return { ok: false, reason: 'missing' };
    const elementIds = new Set((data.canvas?.elements ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
    const deletedIds = entry.elements.map((/** @type {any} */ item) => item?.item?.id).filter(Boolean);
    if (redo) {
      const byId = new Map((data.canvas?.elements ?? []).map((/** @type {any} */ item) => [item?.id, item]));
      if (entry.elements.some((/** @type {any} */ saved) => !same(byId.get(saved?.item?.id), saved?.item))) {
        return { ok: false, reason: 'stale' };
      }
      return {
        ok: true,
        canvasBody: { op: 'deleteElements', ids: deletedIds },
        rollbackCanvasBody: { op: 'restoreElements', elements: entry.elements },
        layoutNodes: entry.layout?.after ?? null,
      };
    }
    if (deletedIds.some((/** @type {any} */ id) => elementIds.has(id))) return { ok: false, reason: 'stale' };
    return {
      ok: true,
      canvasBody: { op: 'restoreElements', elements: entry.elements },
      rollbackCanvasBody: { op: 'deleteElements', ids: deletedIds },
      layoutNodes: entry.layout?.before ?? null,
    };
  }

  if (entry.kind === 'deleteMixed') {
    const hasScenes = Array.isArray(entry.scenes) && entry.scenes.length > 0;
    const hasElements = Array.isArray(entry.elements) && entry.elements.length > 0;
    if (!hasScenes || !hasElements) return { ok: false, reason: 'missing' };
    const sceneIds = new Set((data.canvas?.scenes ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
    const linkIds = new Set((data.canvas?.links ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
    const elementIds = new Set((data.canvas?.elements ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
    const deletedSceneIds = entry.scenes.map((/** @type {any} */ item) => item?.item?.id).filter(Boolean);
    const deletedElementIds = entry.elements.map((/** @type {any} */ item) => item?.item?.id).filter(Boolean);
    const nodes = data.layout?.nodes ?? {};
    const expectedLayout = redo ? entry.layout?.before : entry.layout?.after;
    for (const [id, expected] of Object.entries(expectedLayout ?? {})) {
      const actual = deletedElementIds.includes(id) ? rectOf(nodes[id]) : coordinateOf(nodes[id]);
      if (!same(actual, expected)) return { ok: false, reason: 'stale' };
    }
    const mixedLayoutNodes = entry.layout ? (redo ? entry.layout.after : entry.layout.before) : null;
    const restoreBody = {
      op: 'restoreMixed',
      scenes: entry.scenes,
      ...(entry.links?.length ? { links: entry.links } : {}),
      ...(entry.variants?.length ? { variants: entry.variants } : {}),
      elements: entry.elements,
    };
    const deleteBody = { op: 'deleteMixed', sceneIds: deletedSceneIds, elementIds: deletedElementIds };
    if (redo) {
      const scenesById = new Map((data.canvas?.scenes ?? []).map((/** @type {any} */ item) => [item?.id, item]));
      const elementsById = new Map((data.canvas?.elements ?? []).map((/** @type {any} */ item) => [item?.id, item]));
      if (entry.scenes.some((/** @type {any} */ saved) => !same(scenesById.get(saved?.item?.id), saved?.item))) {
        return { ok: false, reason: 'stale' };
      }
      if (entry.elements.some((/** @type {any} */ saved) => !same(elementsById.get(saved?.item?.id), saved?.item))) {
        return { ok: false, reason: 'stale' };
      }
      return { ok: true, canvasBody: deleteBody, rollbackCanvasBody: restoreBody, layoutNodes: mixedLayoutNodes };
    }
    if (deletedSceneIds.some((/** @type {any} */ id) => sceneIds.has(id))) return { ok: false, reason: 'stale' };
    if (deletedElementIds.some((/** @type {any} */ id) => elementIds.has(id))) return { ok: false, reason: 'stale' };
    if ((entry.links ?? []).some((/** @type {any} */ link) => linkIds.has(link?.item?.id))) return { ok: false, reason: 'stale' };
    if ((entry.variants ?? []).some((/** @type {any} */ variant) => !sceneIds.has(variant.id))) return { ok: false, reason: 'stale' };
    return { ok: true, canvasBody: restoreBody, rollbackCanvasBody: deleteBody, layoutNodes: mixedLayoutNodes };
  }

  return null;
}

/** @param {any} params */
export async function executeAddElement({ data, patchDocument, element, rect, order, getLayoutEtag = null }) {
  const index = (data.canvas?.elements ?? []).length;
  const hasLayout = Boolean(rect);
  return withDeferredDualWrite(patchDocument, hasLayout, async () => {
    const result = await patchDocument('canvas', { op: 'addElement', element }, data.etags?.canvas, hasLayout ? { deferRefresh: true } : undefined);
    if (!result?.ok) return { ok: false, result };
    const layoutPatch = rect ? { [element.id]: rect } : {};
    const layoutOutcome = await commitAtomicLayout({
      afterPatch: layoutPatch,
      beforePatch: rect ? { [element.id]: null } : {},
      layoutEtag: data.etags?.layout,
      canvasEtag: result.etag ?? null,
      rollbackBody: { op: 'deleteElements', ids: [element.id] },
      patchDocument,
      getLayoutEtag,
      failureMessage: '保存自由元素位置尺寸失败',
      rollbackTargetLabel: '创建自由元素',
    });
    if (!layoutOutcome.ok) return layoutOutcome;
    return {
      ok: true, result, layoutWarning: null,
      entry: { kind: 'addElement', element, index, layout: layoutOutcome.layoutDiff, order },
    };
  });
}

/** @param {any} params */
export async function executeUpdateElement({ data, patchDocument, id, changes = {}, layoutPatch = null, order, getLayoutEtag = null }) {
  const current = (data.canvas?.elements ?? []).find((/** @type {any} */ item) => item?.id === id);
  if (!current) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '目标元素不存在。' }] } };
  }
  const before = Object.fromEntries(Object.keys(changes).map(key => [key, current[key] ?? null]));
  const after = Object.fromEntries(Object.keys(changes).map(key => [key, changes[key] ?? null]));
  const hasCanvasChange = !same(before, after);

  const existingNode = /** @type {Record<string, any> | null} */ (rectOf(data.layout?.nodes?.[id]));
  /** @type {Record<string, any>} */
  const nextLayout = {};
  /** @type {Record<string, any>} */
  const prevLayout = {};
  if (layoutPatch && typeof layoutPatch === 'object') {
    for (const [key, value] of Object.entries(layoutPatch)) {
      if (!Number.isFinite(value)) continue;
      const curVal = existingNode?.[key] ?? null;
      if (curVal !== value) {
        nextLayout[key] = value;
        prevLayout[key] = curVal;
      }
    }
  }
  const hasLayoutChange = Object.keys(nextLayout).length > 0;
  if (!hasCanvasChange && !hasLayoutChange) return { ok: true, entry: null };

  const hasDualWrite = hasCanvasChange && hasLayoutChange;
  return withDeferredDualWrite(patchDocument, hasDualWrite, async () => {
    /** @type {any} */
    let result = { ok: true };
    if (hasCanvasChange) {
      result = await patchDocument('canvas', { op: 'updateElement', id, changes }, data.etags?.canvas, hasDualWrite ? { deferRefresh: true } : undefined);
      if (!result?.ok) return { ok: false, result };
    }
    let layoutDiff = null;
    if (hasLayoutChange) {
      const layoutOutcome = hasCanvasChange
        ? await commitAtomicLayout({
            afterPatch: { [id]: nextLayout },
            beforePatch: { [id]: prevLayout },
            layoutEtag: data.etags?.layout,
            canvasEtag: result.etag ?? null,
            rollbackBody: { op: 'updateElement', id, changes: before },
            patchDocument,
            getLayoutEtag,
            failureMessage: '同步元素布局尺寸失败',
            rollbackTargetLabel: '更新元素内容',
          })
        : await commitLayoutWithRetry(/** @type {any} */ ({
            afterPatch: { [id]: nextLayout },
            beforePatch: { [id]: prevLayout },
            initialEtag: data.etags?.layout,
            getLayoutEtag,
            patchDocument,
            failureMessage: '同步元素布局尺寸失败',
          }));
      if (!layoutOutcome.ok) return layoutOutcome;
      layoutDiff = layoutOutcome.layoutDiff;
    }
    return {
      ok: true, result, layoutWarning: null,
      entry: { kind: 'updateElement', id, before, after, ...(layoutDiff ? { layout: layoutDiff } : {}), order },
    };
  });
}

/** @param {any} params */
export async function executeDeleteElements({ data, patchDocument, ids, order, getLayoutEtag = null }) {
  const uniqueIds = [...new Set((ids ?? []).filter(Boolean))];
  if (!uniqueIds.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '请选择要删除的元素。' }] } };
  }
  const idSet = new Set(uniqueIds);
  const elements = (data.canvas?.elements ?? [])
    .map((/** @type {any} */ item, /** @type {number} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => idSet.has(item?.id));
  if (!elements.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '找不到可删除的元素。' }] } };
  }
  /** @type {Record<string, any>} */
  const beforeNodes = {};
  /** @type {Record<string, any>} */
  const afterNodes = {};
  const existingNodes = data.layout?.nodes ?? {};
  for (const { item } of elements) {
    const rect = rectOf(existingNodes[item.id]);
    if (rect) {
      beforeNodes[item.id] = rect;
      afterNodes[item.id] = null;
    }
  }
  const hasLayout = Object.keys(afterNodes).length > 0;
  return withDeferredDualWrite(patchDocument, hasLayout, async () => {
    const result = await patchDocument('canvas', { op: 'deleteElements', ids: elements.map((/** @type {any} */ e) => e.item.id) }, data.etags?.canvas, hasLayout ? { deferRefresh: true } : undefined);
    if (!result?.ok) return { ok: false, result };
    const layoutOutcome = await commitAtomicLayout({
      afterPatch: afterNodes,
      beforePatch: beforeNodes,
      layoutEtag: data.etags?.layout,
      canvasEtag: result.etag ?? null,
      rollbackBody: { op: 'restoreElements', elements },
      patchDocument,
      getLayoutEtag,
      failureMessage: '清理元素布局坐标失败',
      rollbackTargetLabel: '删除元素',
    });
    if (!layoutOutcome.ok) return layoutOutcome;
    return { ok: true, result, layoutWarning: null, entry: { kind: 'deleteElements', elements, layout: layoutOutcome.layoutDiff, order } };
  });
}

/** @param {any} params */
export async function executeDeleteMixed({ data, patchDocument, sceneIds, elementIds, order, getLayoutEtag = null }) {
  const uniqueSceneIds = [...new Set((sceneIds ?? []).filter(Boolean))];
  const uniqueElementIds = [...new Set((elementIds ?? []).filter(Boolean))];
  if (!uniqueSceneIds.length || !uniqueElementIds.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '请选择要删除的画板与自由元素。' }] } };
  }
  const beforeCanvas = structuredClone(data.canvas);
  const beforeLayout = structuredClone(data.layout);
  const layoutEtag = data.etags?.layout;
  const sceneIdSet = new Set(uniqueSceneIds);
  const elementIdSet = new Set(uniqueElementIds);

  const scenes = (beforeCanvas.scenes ?? [])
    .map((/** @type {any} */ item, /** @type {number} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => sceneIdSet.has(item?.id));
  const elements = (beforeCanvas.elements ?? [])
    .map((/** @type {any} */ item, /** @type {number} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => elementIdSet.has(item?.id));
  if (!scenes.length || !elements.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '找不到可删除的画板或自由元素。' }] } };
  }

  const links = (beforeCanvas.links ?? [])
    .map((/** @type {any} */ item, /** @type {number} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => sceneIdSet.has(item?.from) || sceneIdSet.has(item?.to));
  const variants = (beforeCanvas.scenes ?? [])
    .filter((/** @type {any} */ item) => item && !sceneIdSet.has(item.id) && sceneIdSet.has(item.variantOf))
    .map((/** @type {any} */ item) => ({ id: item.id, variantOf: item.variantOf }));

  /** @type {Record<string, any>} */
  const beforeNodes = {};
  /** @type {Record<string, any>} */
  const afterNodes = {};
  const existingNodes = beforeLayout?.nodes ?? {};
  for (const { item } of scenes) {
    const coord = coordinateOf(existingNodes[item.id]);
    if (coord) { beforeNodes[item.id] = coord; afterNodes[item.id] = null; }
  }
  for (const { item } of elements) {
    const rect = rectOf(existingNodes[item.id]);
    if (rect) { beforeNodes[item.id] = rect; afterNodes[item.id] = null; }
  }

  const hasLayout = Object.keys(afterNodes).length > 0;
  return withDeferredDualWrite(patchDocument, hasLayout, async () => {
    let result;
    try {
      result = await patchDocument('canvas', {
        op: 'deleteMixed',
        sceneIds: scenes.map((/** @type {any} */ entry) => entry.item.id),
        elementIds: elements.map((/** @type {any} */ entry) => entry.item.id),
      }, data.etags?.canvas, hasLayout ? { deferRefresh: true } : undefined);
    } catch {
      return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法删除选中内容，请检查画板服务连接。' }] } };
    }
    if (!result?.ok) return { ok: false, result };
    const layoutOutcome = await commitAtomicLayout({
      afterPatch: afterNodes,
      beforePatch: beforeNodes,
      layoutEtag,
      canvasEtag: result.etag ?? null,
      rollbackBody: {
        op: 'restoreMixed',
        scenes,
        ...(links.length ? { links } : {}),
        ...(variants.length ? { variants } : {}),
        elements,
      },
      patchDocument,
      getLayoutEtag,
      failureMessage: '清理选中内容布局坐标失败',
      rollbackTargetLabel: '删除选中内容',
    });
    if (!layoutOutcome.ok) return layoutOutcome;
    return { ok: true, result, layoutWarning: null, entry: { kind: 'deleteMixed', scenes, links, variants, elements, layout: layoutOutcome.layoutDiff, order } };
  });
}
