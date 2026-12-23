import { computeLayoutAvoidance } from './board-avoidance.mjs';
import { commitLayoutOrRollback, commitLayoutWithRetry, runExtraCanvasSteps, withDeferredDualWrite } from './dual-write.mjs';
import { isSectionHistoryEntry, mergeSectionAutoExpand, planSectionRestore, restoredSectionIds } from './section-history.mjs';
import { executeDeleteLinks, planDeleteLinksRestore } from '../flow/flow-links-model.mjs';
import { executeAddLink, executeAddScene, planAddLinkRestore, planAddSceneRestore } from '../flow/expand-board-model.mjs';
import { sameJson as same } from './shared-utils.mjs';

export { executeAddLink, executeAddScene, executeDeleteLinks };

const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export const targetOf = (canvas, target) => {
  if (!target) return null;
  return target.scene
    ? canvas.scenes?.find(item => item.id === target.scene)
    : canvas.links?.find(item => item.id === target.link);
};

const coordinateOf = node => (node && Number.isFinite(node.x) && Number.isFinite(node.y) ? { x: node.x, y: node.y } : null);

const rectOf = node => (node && Number.isFinite(node.x) && Number.isFinite(node.y)
  ? { x: node.x, y: node.y, ...(Number.isFinite(node.w) ? { w: node.w } : {}), ...(Number.isFinite(node.h) ? { h: node.h } : {}) }
  : null);

function deviceRestoreDiff(nextDevice, currentDevice) {
  if (plainObject(nextDevice) && plainObject(currentDevice)) {
    // 旧设备对象里的未知键会在服务端合并时保留，无需重新送入白名单校验。
    return Object.fromEntries(Object.entries(nextDevice).filter(([key, value]) =>
      key === 'w' || key === 'h' || key.startsWith('x-') || !same(value, currentDevice[key])));
  }
  return nextDevice;
}

function contextRestoreDiff(nextContext, currentContext) {
  if (plainObject(nextContext) && plainObject(currentContext)) {
    const merged = {};
    for (const [key, value] of Object.entries(nextContext)) {
      if (!same(value, currentContext[key])) merged[key] = value;
    }
    for (const key of Object.keys(currentContext)) {
      if (!Object.hasOwn(nextContext, key)) merged[key] = null;
    }
    return merged;
  }
  return nextContext;
}

export function restoredSceneIds(entry, redo = false) {
  if (!entry) return [];
  if (isSectionHistoryEntry(entry)) return restoredSectionIds(entry, redo);
  if (entry.kind === 'batchUpdate') return (entry.items ?? []).map(item => item.id).filter(Boolean);
  if (entry.kind === 'deleteScenes' || entry.kind === 'deleteMixed') {
    return redo ? [] : (entry.scenes ?? []).map(item => item?.item?.id).filter(Boolean);
  }
  if (entry.kind === 'addScene') return redo ? (entry.scene?.id ? [entry.scene.id] : []) : [];
  return entry.target?.scene ? [entry.target.scene] : [];
}

/**
 * 校验并规划属性面板修改的撤销/重做补丁，同步还原 canvas.json 与避让/删除产生的 layout.json 变更。
 */
function defaultsHolderOf(canvas, defaultsGroup) {
  return defaultsGroup ? (canvas?.groups ?? []).find(item => item?.id === defaultsGroup) ?? null : canvas;
}

export function planPropertyRestore(entry, data, redo = false) {
  if (!entry) return { ok: false, reason: 'missing' };
  if (isSectionHistoryEntry(entry)) return planSectionRestore(entry, data, redo);
  if (entry.kind === 'deleteLinks') return planDeleteLinksRestore(entry, data, redo);

  if (entry.kind === 'addElement') {
    const id = entry.element?.id;
    if (!id) return { ok: false, reason: 'missing' };
    const existing = (data.canvas?.elements ?? []).find(item => item?.id === id);
    const nodes = data.layout?.nodes ?? {};
    if (redo) {
      if (existing) return { ok: false, reason: 'stale' };
      return {
        ok: true,
        canvasBody: { op: 'restoreElements', elements: [{ index: entry.index ?? 0, item: entry.element }] },
        layoutNodes: entry.layout?.after ?? null,
      };
    }
    if (!existing || !same(existing, entry.element)) return { ok: false, reason: 'stale' };
    if (entry.layout?.after?.[id] && !same(rectOf(nodes[id]), entry.layout.after[id])) {
      return { ok: false, reason: 'stale' };
    }
    return {
      ok: true,
      canvasBody: { op: 'deleteElements', ids: [id] },
      layoutNodes: entry.layout?.before ?? { [id]: null },
    };
  }

  if (entry.kind === 'updateElement') {
    const current = (data.canvas?.elements ?? []).find(item => item?.id === entry.id);
    const expected = redo ? entry.before : entry.after;
    if (!current || Object.entries(expected ?? {}).some(([key, value]) => !same(value, current[key] ?? null))) {
      return { ok: false, reason: 'stale' };
    }
    return {
      ok: true,
      canvasBody: Object.keys(redo ? entry.after : entry.before).length
        ? { op: 'updateElement', id: entry.id, changes: redo ? entry.after : entry.before }
        : null,
      layoutNodes: entry.layout ? (redo ? entry.layout.after : entry.layout.before) : null,
    };
  }

  if (entry.kind === 'deleteElements') {
    if (!Array.isArray(entry.elements) || !entry.elements.length) return { ok: false, reason: 'missing' };
    const elementIds = new Set((data.canvas?.elements ?? []).map(item => item?.id).filter(Boolean));
    const deletedIds = entry.elements.map(item => item?.item?.id).filter(Boolean);
    if (redo) {
      const byId = new Map((data.canvas?.elements ?? []).map(item => [item?.id, item]));
      if (entry.elements.some(saved => !same(byId.get(saved?.item?.id), saved?.item))) {
        return { ok: false, reason: 'stale' };
      }
      return {
        ok: true,
        canvasBody: { op: 'deleteElements', ids: deletedIds },
        layoutNodes: entry.layout?.after ?? null,
      };
    }
    if (deletedIds.some(id => elementIds.has(id))) return { ok: false, reason: 'stale' };
    return {
      ok: true,
      canvasBody: { op: 'restoreElements', elements: entry.elements },
      layoutNodes: entry.layout?.before ?? null,
    };
  }

  if (entry.kind === 'deleteMixed') {
    const hasScenes = Array.isArray(entry.scenes) && entry.scenes.length > 0;
    const hasElements = Array.isArray(entry.elements) && entry.elements.length > 0;
    if (!hasScenes || !hasElements) return { ok: false, reason: 'missing' };
    const sceneIds = new Set((data.canvas?.scenes ?? []).map(item => item?.id).filter(Boolean));
    const linkIds = new Set((data.canvas?.links ?? []).map(item => item?.id).filter(Boolean));
    const elementIds = new Set((data.canvas?.elements ?? []).map(item => item?.id).filter(Boolean));
    const deletedSceneIds = entry.scenes.map(item => item?.item?.id).filter(Boolean);
    const deletedElementIds = entry.elements.map(item => item?.item?.id).filter(Boolean);
    const nodes = data.layout?.nodes ?? {};
    const expectedLayout = redo ? entry.layout?.before : entry.layout?.after;
    for (const [id, expected] of Object.entries(expectedLayout ?? {})) {
      const actual = deletedElementIds.includes(id) ? rectOf(nodes[id]) : coordinateOf(nodes[id]);
      if (!same(actual, expected)) return { ok: false, reason: 'stale' };
    }
    const mixedLayoutNodes = entry.layout ? (redo ? entry.layout.after : entry.layout.before) : null;
    if (redo) {
      const scenesById = new Map((data.canvas?.scenes ?? []).map(item => [item?.id, item]));
      const elementsById = new Map((data.canvas?.elements ?? []).map(item => [item?.id, item]));
      if (entry.scenes.some(saved => !same(scenesById.get(saved?.item?.id), saved?.item))) {
        return { ok: false, reason: 'stale' };
      }
      if (entry.elements.some(saved => !same(elementsById.get(saved?.item?.id), saved?.item))) {
        return { ok: false, reason: 'stale' };
      }
      return {
        ok: true,
        canvasBody: { op: 'deleteMixed', sceneIds: deletedSceneIds, elementIds: deletedElementIds },
        layoutNodes: mixedLayoutNodes,
      };
    }
    if (deletedSceneIds.some(id => sceneIds.has(id))) return { ok: false, reason: 'stale' };
    if (deletedElementIds.some(id => elementIds.has(id))) return { ok: false, reason: 'stale' };
    if ((entry.links ?? []).some(link => linkIds.has(link?.item?.id))) return { ok: false, reason: 'stale' };
    if ((entry.variants ?? []).some(variant => !sceneIds.has(variant.id))) return { ok: false, reason: 'stale' };
    return {
      ok: true,
      canvasBody: {
        op: 'restoreMixed',
        scenes: entry.scenes,
        ...(entry.links?.length ? { links: entry.links } : {}),
        ...(entry.variants?.length ? { variants: entry.variants } : {}),
        elements: entry.elements,
      },
      layoutNodes: mixedLayoutNodes,
    };
  }

  if (entry.layout) {
    const expectedLayout = redo ? entry.layout.before : entry.layout.after;
    const nodes = data.layout?.nodes ?? {};
    for (const [id, expectedPoint] of Object.entries(expectedLayout)) {
      const actual = expectedPoint && (Number.isFinite(expectedPoint.w) || Number.isFinite(expectedPoint.h))
        ? rectOf(nodes[id])
        : coordinateOf(nodes[id]);
      if (!same(actual, expectedPoint)) return { ok: false, reason: 'stale' };
    }
  }
  const layoutNodes = entry.layout ? (redo ? entry.layout.after : entry.layout.before) : null;

  if (entry.kind === 'batchUpdate') {
    if (!Array.isArray(entry.items) || !entry.items.length) return { ok: false, reason: 'missing' };
    const scenes = [];
    for (const item of entry.items) {
      const currentTarget = targetOf(data.canvas ?? {}, { scene: item.id });
      const expectedTarget = redo ? item.before : item.after;
      if (!currentTarget || Object.entries(expectedTarget).some(([key, value]) => !same(value, currentTarget[key] ?? null))) {
        return { ok: false, reason: 'stale' };
      }
      const changes = { ...(redo ? item.after : item.before) };
      if (Object.hasOwn(changes, 'device')) {
        changes.device = deviceRestoreDiff(changes.device, currentTarget.device);
      }
      if (Object.hasOwn(changes, 'context')) {
        changes.context = contextRestoreDiff(changes.context, currentTarget.context);
      }
      if (Object.hasOwn(changes, 'data')) {
        changes.data = contextRestoreDiff(changes.data, currentTarget.data);
      }
      scenes.push({ scene: item.id, changes });
    }
    return { ok: true, canvasBody: { scenes }, layoutNodes };
  }

  if (entry.kind === 'addLink') return planAddLinkRestore(entry, data, redo);
  if (entry.kind === 'addScene') return planAddSceneRestore(entry, data, redo, layoutNodes);

  if (entry.kind === 'deleteScenes') {
    if (!Array.isArray(entry.scenes) || !entry.scenes.length) return { ok: false, reason: 'missing' };
    const sceneIds = new Set((data.canvas?.scenes ?? []).map(item => item?.id).filter(Boolean));
    const linkIds = new Set((data.canvas?.links ?? []).map(item => item?.id).filter(Boolean));
    const deletedIds = entry.scenes.map(item => item?.item?.id).filter(Boolean);
    if (redo) {
      const scenesById = new Map((data.canvas?.scenes ?? []).map(item => [item?.id, item]));
      if (entry.scenes.some(saved => !same(scenesById.get(saved?.item?.id), saved?.item))) {
        return { ok: false, reason: 'stale' };
      }
      return { ok: true, canvasBody: { op: 'deleteScenes', ids: deletedIds }, layoutNodes };
    }
    if (deletedIds.some(id => sceneIds.has(id))) return { ok: false, reason: 'stale' };
    if ((entry.links ?? []).some(link => linkIds.has(link?.item?.id))) return { ok: false, reason: 'stale' };
    if ((entry.variants ?? []).some(variant => !sceneIds.has(variant.id))) return { ok: false, reason: 'stale' };
    return {
      ok: true,
      canvasBody: {
        op: 'restoreScenes',
        scenes: entry.scenes,
        ...(entry.links?.length ? { links: entry.links } : {}),
        ...(entry.variants?.length ? { variants: entry.variants } : {}),
      },
      layoutNodes,
    };
  }

  if (entry.defaults) {
    const expectedDefaults = redo ? entry.defaults.before : entry.defaults.after;
    const defaultsHolder = defaultsHolderOf(data.canvas, entry.defaultsGroup);
    if (entry.defaultsGroup && !defaultsHolder) return { ok: false, reason: 'stale' };
    const currentDefaults = defaultsHolder?.defaults ?? {};
    for (const [key, value] of Object.entries(expectedDefaults)) {
      if (!same(value, currentDefaults[key] ?? null)) return { ok: false, reason: 'stale' };
    }
  }

  let currentTarget = null;
  if (entry.target) {
    currentTarget = targetOf(data.canvas ?? {}, entry.target);
    const expectedTarget = redo ? entry.before : entry.after;
    if (!currentTarget || Object.entries(expectedTarget).some(([key, value]) => !same(value, currentTarget[key] ?? null))) {
      return { ok: false, reason: 'stale' };
    }
  }

  const canvasBody = {};
  if (entry.defaults) {
    const defaultsHolder = defaultsHolderOf(data.canvas, entry.defaultsGroup);
    const nextDefaults = { ...(redo ? entry.defaults.after : entry.defaults.before) };
    if (Object.hasOwn(nextDefaults, 'device')) {
      nextDefaults.device = deviceRestoreDiff(nextDefaults.device, defaultsHolder?.defaults?.device);
    }
    canvasBody.defaults = nextDefaults;
    if (entry.defaultsGroup) canvasBody.defaultsGroup = entry.defaultsGroup;
  }

  if (entry.target) {
    const changes = { ...(redo ? entry.after : entry.before) };
    if (Object.hasOwn(changes, 'device')) changes.device = deviceRestoreDiff(changes.device, currentTarget.device);
    if (Object.hasOwn(changes, 'context')) changes.context = contextRestoreDiff(changes.context, currentTarget.context);
    if (Object.hasOwn(changes, 'data')) changes.data = contextRestoreDiff(changes.data, currentTarget.data);
    Object.assign(canvasBody, entry.target, { changes });
  }

  return { ok: true, canvasBody, layoutNodes };
}

export function commitPropertyHistory(history, entry, redo, undoneOrder) {
  const { past, future } = history;
  if (redo === undefined) return { past: [...past, entry], future: [] };
  return redo
    ? { past: [...past, entry], future: future.slice(0, -1) }
    : { past: past.slice(0, -1), future: [...future, { ...entry, undone: undoneOrder }] };
}

async function commitLayoutPatch(nodesPatch, beforePatch, layoutEtag, patchDocument, message, getLayoutEtag = null) {
  const outcome = await commitLayoutWithRetry({
    afterPatch: nodesPatch, beforePatch, initialEtag: layoutEtag, getLayoutEtag, patchDocument, failureMessage: message,
  });
  return outcome.ok ? { layoutDiff: outcome.layoutDiff, layoutWarning: null } : { layoutDiff: null, layoutWarning: outcome.result };
}

/**
 * 提交画板属性或全局默认设备变更，并在画板变大时自动计算及写入相邻画板局部避让位移。
 */
export async function executePropertyCommit({
  data,
  patchDocument,
  target = null,
  changes = null,
  defaultsPatch = null,
  defaultsGroup = null,
  base = {},
  order,
  avoidanceOptions,
  nodePositionPatch = null,
  skipAvoidance = false,
  getLayoutEtag = null,
}) {
  const beforeCanvas = structuredClone(data.canvas);
  const beforeLayout = structuredClone(data.layout);
  const layoutEtag = data.etags?.layout;
  const beforeDefaultsHolder = defaultsHolderOf(beforeCanvas, defaultsGroup);
  const beforeDefaults = defaultsPatch
    ? Object.fromEntries(Object.keys(defaultsPatch).map(key => [key, beforeDefaultsHolder?.defaults?.[key] ?? null]))
    : null;
  const baseTargetItem = target ? (base.item ?? targetOf(beforeCanvas, target) ?? {}) : null;
  const beforeTarget = target && changes
    ? Object.fromEntries(Object.keys(changes).map(key => [key, baseTargetItem[key] ?? null]))
    : null;

  const body = {
    ...(defaultsPatch && { defaults: defaultsPatch }),
    ...(defaultsPatch && defaultsGroup && { defaultsGroup }),
    ...(target && changes && { ...target, changes }),
  };

  let result;
  try {
    result = await patchDocument('canvas', body, base.etag ?? data.etags?.canvas);
  } catch {
    return {
      ok: false,
      result: { ok: false, diagnostics: [{ level: 'error', message: '无法保存画板属性，请检查画板服务连接。' }] },
    };
  }
  if (!result?.ok) return { ok: false, result };

  const afterDefaultsHolder = defaultsHolderOf(result.data, defaultsGroup);
  const afterDefaults = defaultsPatch
    ? Object.fromEntries(Object.keys(defaultsPatch).map(key => [key, afterDefaultsHolder?.defaults?.[key] ?? null]))
    : null;
  const savedTarget = target ? targetOf(result.data, target) : null;
  const afterTarget = target && changes
    ? Object.fromEntries(Object.keys(changes).map(key => [key, savedTarget?.[key] ?? null]))
    : null;

  const avoidance = skipAvoidance
    ? { before: {}, after: {} }
    : computeLayoutAvoidance({
        beforeCanvas,
        afterCanvas: result.data,
        layout: beforeLayout,
        devices: data.devices,
        options: avoidanceOptions,
      });

  const baseBeforeNodes = { ...avoidance.before };
  const baseAfterNodes = { ...avoidance.after };
  if (nodePositionPatch?.id && nodePositionPatch.after) {
    baseBeforeNodes[nodePositionPatch.id] = nodePositionPatch.before ?? null;
    baseAfterNodes[nodePositionPatch.id] = nodePositionPatch.after;
  }

  const expanded = mergeSectionAutoExpand({ beforeLayout, afterCanvas: result.data, afterNodes: baseAfterNodes, beforeNodes: baseBeforeNodes, devices: data.devices });
  const { layoutDiff, layoutWarning } = await commitLayoutPatch(expanded.after, expanded.before, layoutEtag, patchDocument, '无法保存相邻画板避让位置。', getLayoutEtag);

  const changed = Boolean(
    (defaultsPatch && !same(beforeDefaults, afterDefaults)) ||
    (target && changes && !same(beforeTarget, afterTarget)) ||
    layoutDiff
  );

  const entry = changed
    ? {
        target,
        defaults: defaultsPatch ? { before: beforeDefaults, after: afterDefaults } : null,
        ...(defaultsPatch && defaultsGroup ? { defaultsGroup } : {}),
        before: beforeTarget,
        after: afterTarget,
        layout: layoutDiff,
        order,
      }
    : null;

  return { ok: true, result, entry, layoutWarning };
}

/**
 * 批量提交多个画板属性变更（如批量修改设备尺寸），自动触发多画板局部避让并生成单条撤销记录。
 */
export async function executeBatchPropertyCommit({
  data,
  patchDocument,
  updates,
  order,
  avoidanceOptions,
  getLayoutEtag = null,
}) {
  const validUpdates = (updates ?? []).filter(item => item?.scene && item?.changes && Object.keys(item.changes).length > 0);
  if (!validUpdates.length) return { ok: true, entry: null };

  const beforeCanvas = structuredClone(data.canvas);
  const beforeLayout = structuredClone(data.layout);
  const layoutEtag = data.etags?.layout;
  const beforeById = new Map();
  for (const { scene, changes } of validUpdates) {
    const baseItem = targetOf(beforeCanvas, { scene }) ?? {};
    beforeById.set(scene, Object.fromEntries(Object.keys(changes).map(key => [key, baseItem[key] ?? null])));
  }

  let result;
  try {
    result = await patchDocument('canvas', { scenes: validUpdates }, data.etags?.canvas);
  } catch {
    return {
      ok: false,
      result: { ok: false, diagnostics: [{ level: 'error', message: '无法保存批量画板属性，请检查画板服务连接。' }] },
    };
  }
  if (!result?.ok) return { ok: false, result };

  const items = [];
  for (const { scene, changes } of validUpdates) {
    const saved = targetOf(result.data, { scene });
    const after = Object.fromEntries(Object.keys(changes).map(key => [key, saved?.[key] ?? null]));
    const before = beforeById.get(scene) ?? {};
    if (!same(before, after)) items.push({ id: scene, before, after });
  }

  const avoidance = computeLayoutAvoidance({
    beforeCanvas,
    afterCanvas: result.data,
    layout: beforeLayout,
    devices: data.devices,
    options: avoidanceOptions,
  });

  const expanded = mergeSectionAutoExpand({ beforeLayout, afterCanvas: result.data, afterNodes: avoidance.after, beforeNodes: avoidance.before, devices: data.devices });
  const { layoutDiff, layoutWarning } = await commitLayoutPatch(expanded.after, expanded.before, layoutEtag, patchDocument, '无法保存相邻画板避让位置。', getLayoutEtag);

  const entry = items.length > 0 || layoutDiff
    ? { kind: 'batchUpdate', items, layout: layoutDiff, order }
    : null;

  return { ok: true, result, entry, layoutWarning };
}

/**
 * 批量删除多个画板并清理其关联连线与显式布局坐标，生成可一步完整撤销的记录。
 */
export async function executeBatchDelete({ data, patchDocument, ids, order, getLayoutEtag = null }) {
  const uniqueIds = [...new Set((ids ?? []).filter(Boolean))];
  if (!uniqueIds.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '请选择要删除的画板。' }] } };
  }

  const beforeCanvas = structuredClone(data.canvas);
  const beforeLayout = structuredClone(data.layout);
  const layoutEtag = data.etags?.layout;
  const idSet = new Set(uniqueIds);

  const scenes = (beforeCanvas.scenes ?? [])
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => idSet.has(item?.id));
  if (!scenes.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '找不到可删除的画板。' }] } };
  }

  const links = (beforeCanvas.links ?? [])
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => idSet.has(item?.from) || idSet.has(item?.to));
  const variants = (beforeCanvas.scenes ?? [])
    .filter(item => item && !idSet.has(item.id) && idSet.has(item.variantOf))
    .map(item => ({ id: item.id, variantOf: item.variantOf }));

  const beforeNodes = {};
  const afterNodes = {};
  const existingNodes = beforeLayout?.nodes ?? {};
  for (const { item } of scenes) {
    const coord = coordinateOf(existingNodes[item.id]);
    if (coord) {
      beforeNodes[item.id] = coord;
      afterNodes[item.id] = null;
    }
  }

  let result;
  try {
    result = await patchDocument('canvas', { op: 'deleteScenes', ids: scenes.map(entry => entry.item.id) }, data.etags?.canvas);
  } catch {
    return {
      ok: false,
      result: { ok: false, diagnostics: [{ level: 'error', message: '无法删除画板，请检查画板服务连接。' }] },
    };
  }
  if (!result?.ok) return { ok: false, result };

  const { layoutDiff, layoutWarning } = await commitLayoutPatch(
    afterNodes,
    beforeNodes,
    layoutEtag,
    patchDocument,
    '画板已删除，但清理布局坐标失败。',
    getLayoutEtag,
  );

  const entry = {
    kind: 'deleteScenes',
    scenes,
    links,
    variants,
    layout: layoutDiff,
    order,
  };

  return { ok: true, result, entry, layoutWarning };
}

/**
 * 创建自由元素并写入画布与布局坐标，生成可撤销记录。
 */
export async function executeAddElement({ data, patchDocument, element, rect, order, getLayoutEtag = null }) {
  const index = (data.canvas?.elements ?? []).length;
  const hasLayout = Boolean(rect);
  return withDeferredDualWrite(patchDocument, hasLayout, async () => {
    const result = await patchDocument('canvas', { op: 'addElement', element }, data.etags?.canvas, hasLayout ? { deferRefresh: true } : undefined);
    if (!result?.ok) return { ok: false, result };
    const layoutPatch = { [element.id]: rect };
    const { layoutDiff, layoutWarning } = await commitLayoutPatch(
      layoutPatch, { [element.id]: null }, data.etags?.layout, patchDocument, '自由元素已创建，但保存位置尺寸失败。', getLayoutEtag,
    );
    return {
      ok: true, result, layoutWarning,
      entry: { kind: 'addElement', element, index, layout: layoutDiff ?? { before: { [element.id]: null }, after: layoutPatch }, order },
    };
  });
}

/**
 * 更新自由元素内容（如文本）并同步更新其自动布局尺寸（如高度 h），生成可一步撤销的记录。
 */
export async function executeUpdateElement({ data, patchDocument, id, changes = {}, layoutPatch = null, order, getLayoutEtag = null }) {
  const current = (data.canvas?.elements ?? []).find(item => item?.id === id);
  if (!current) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '目标元素不存在。' }] } };
  }
  const before = Object.fromEntries(Object.keys(changes).map(key => [key, current[key] ?? null]));
  const after = Object.fromEntries(Object.keys(changes).map(key => [key, changes[key] ?? null]));
  const hasCanvasChange = !same(before, after);

  const existingNode = rectOf(data.layout?.nodes?.[id]);
  const nextLayout = {};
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
    let result = { ok: true };
    if (hasCanvasChange) {
      result = await patchDocument('canvas', { op: 'updateElement', id, changes }, data.etags?.canvas, hasDualWrite ? { deferRefresh: true } : undefined);
      if (!result?.ok) return { ok: false, result };
    }
    let layoutDiff = null;
    let layoutWarning = null;
    if (hasLayoutChange) {
      const committed = await commitLayoutPatch(
        { [id]: nextLayout }, { [id]: prevLayout }, data.etags?.layout, patchDocument, '元素内容已更新，但同步布局尺寸失败。', getLayoutEtag,
      );
      layoutDiff = committed.layoutDiff;
      layoutWarning = committed.layoutWarning;
    }
    return {
      ok: true, result, layoutWarning,
      entry: { kind: 'updateElement', id, before, after, ...(layoutDiff ? { layout: layoutDiff } : {}), order },
    };
  });
}

/**
 * 批量删除自由元素并清理其布局坐标，生成可一步完整撤销的记录。
 */
export async function executeDeleteElements({ data, patchDocument, ids, order, getLayoutEtag = null }) {
  const uniqueIds = [...new Set((ids ?? []).filter(Boolean))];
  if (!uniqueIds.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '请选择要删除的元素。' }] } };
  }
  const idSet = new Set(uniqueIds);
  const elements = (data.canvas?.elements ?? [])
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => idSet.has(item?.id));
  if (!elements.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '找不到可删除的元素。' }] } };
  }
  const beforeNodes = {};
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
    const result = await patchDocument('canvas', { op: 'deleteElements', ids: elements.map(e => e.item.id) }, data.etags?.canvas, hasLayout ? { deferRefresh: true } : undefined);
    if (!result?.ok) return { ok: false, result };
    const { layoutDiff, layoutWarning } = await commitLayoutPatch(
      afterNodes, beforeNodes, data.etags?.layout, patchDocument, '元素已删除，但清理布局坐标失败。', getLayoutEtag,
    );
    return { ok: true, result, layoutWarning, entry: { kind: 'deleteElements', elements, layout: layoutDiff, order } };
  });
}

/**
 * 原子删除选中的多个画板与自由元素，生成一条可一步完整撤销/重做的历史记录。
 */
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
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => sceneIdSet.has(item?.id));
  const elements = (beforeCanvas.elements ?? [])
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => elementIdSet.has(item?.id));
  if (!scenes.length || !elements.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '找不到可删除的画板或自由元素。' }] } };
  }

  const links = (beforeCanvas.links ?? [])
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => sceneIdSet.has(item?.from) || sceneIdSet.has(item?.to));
  const variants = (beforeCanvas.scenes ?? [])
    .filter(item => item && !sceneIdSet.has(item.id) && sceneIdSet.has(item.variantOf))
    .map(item => ({ id: item.id, variantOf: item.variantOf }));

  const beforeNodes = {};
  const afterNodes = {};
  const existingNodes = beforeLayout?.nodes ?? {};
  for (const { item } of scenes) {
    const coord = coordinateOf(existingNodes[item.id]);
    if (coord) {
      beforeNodes[item.id] = coord;
      afterNodes[item.id] = null;
    }
  }
  for (const { item } of elements) {
    const rect = rectOf(existingNodes[item.id]);
    if (rect) {
      beforeNodes[item.id] = rect;
      afterNodes[item.id] = null;
    }
  }

  const hasLayout = Object.keys(afterNodes).length > 0;
  return withDeferredDualWrite(patchDocument, hasLayout, async () => {
    let result;
    try {
      result = await patchDocument('canvas', {
        op: 'deleteMixed',
        sceneIds: scenes.map(entry => entry.item.id),
        elementIds: elements.map(entry => entry.item.id),
      }, data.etags?.canvas, hasLayout ? { deferRefresh: true } : undefined);
    } catch {
      return {
        ok: false,
        result: { ok: false, diagnostics: [{ level: 'error', message: '无法删除选中内容，请检查画板服务连接。' }] },
      };
    }
    if (!result?.ok) return { ok: false, result };
    const { layoutDiff, layoutWarning } = await commitLayoutPatch(
      afterNodes, beforeNodes, layoutEtag, patchDocument, '选中内容已删除，但清理布局坐标失败。', getLayoutEtag,
    );
    return { ok: true, result, layoutWarning, entry: { kind: 'deleteMixed', scenes, links, variants, elements, layout: layoutDiff, order } };
  });
}

/**
 * 一步还原属性修改及连带发生的局部避让位移；写 layout 时改用最新 layout etag，支持 409 重试与分组失败回滚。
 */
export async function executePropertyRestore({ entry, data, patchDocument, redo = false, getLayoutEtag = null }) {
  const plan = planPropertyRestore(entry, data, redo);
  if (!plan.ok) return plan;
  const extraBodies = plan.extraCanvasBodies ?? [];
  const hasDualWrite = Boolean(plan.canvasBody && (plan.layoutNodes || extraBodies.length > 0));
  const run = async () => {
    let canvasEtag = null;
    let appliedRollbacks = [];
    if (plan.canvasBody) {
      let canvasResult;
      try {
        canvasResult = await patchDocument('canvas', plan.canvasBody, data.etags?.canvas, hasDualWrite ? { deferRefresh: true } : undefined);
      } catch {
        return { ok: false, reason: 'network', result: { ok: false, diagnostics: [{ level: 'error', message: '无法保存画板属性，请检查画板服务连接。' }] } };
      }
      if (!canvasResult?.ok) return { ok: false, reason: 'write', result: canvasResult };
      canvasEtag = canvasResult.etag ?? null;
      if (plan.rollbackCanvasBody) appliedRollbacks.push(plan.rollbackCanvasBody);
    }
    if (extraBodies.length > 0) {
      const extraOutcome = await runExtraCanvasSteps({
        steps: extraBodies, initialCanvasEtag: canvasEtag, fallbackCanvasEtag: data.etags?.canvas,
        appliedRollbacks, patchDocument, networkErrorPrefix: '无法更新分组原归属', rollbackTargetLabel: '撤销/重做改动',
      });
      if (!extraOutcome.ok) return extraOutcome;
      canvasEtag = extraOutcome.canvasEtag;
      appliedRollbacks = extraOutcome.rollbacks;
    }
    if (plan.layoutNodes) {
      const outcome = appliedRollbacks.length > 0
        ? await commitLayoutOrRollback({
            afterPatch: plan.layoutNodes, initialLayoutEtag: data.etags?.layout, getLayoutEtag,
            rollbackBodies: [...appliedRollbacks].reverse(), canvasEtag, patchDocument,
            failureMessage: '无法还原布局坐标', rollbackTargetLabel: '撤销/重做改动',
          })
        : await commitLayoutWithRetry({
            afterPatch: plan.layoutNodes, initialEtag: data.etags?.layout, getLayoutEtag, patchDocument,
            failureMessage: '无法还原相邻画板位置，请检查画板服务连接。',
          });
      if (!outcome.ok) return { ...outcome, partial: outcome.partial ?? true };
    }
    return { ok: true };
  };
  return withDeferredDualWrite(patchDocument, hasDualWrite, run);
}
