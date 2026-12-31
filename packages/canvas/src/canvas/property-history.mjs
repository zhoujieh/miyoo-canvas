// @ts-check
import { computeLayoutAvoidance } from './board-avoidance.mjs';
import { commitLayoutOrRollback, commitLayoutWithRetry, runExtraCanvasSteps, withDeferredDualWrite } from './dual-write.mjs';
import { isSectionHistoryEntry, mergeSectionAutoExpand, planSectionRestore, restoredSectionIds } from './section-history.mjs';
import { executeDeleteLinks, planDeleteLinksRestore } from '../flow/flow-links-model.mjs';
import { executeAddLink, executeAddScene, planAddLinkRestore, planAddSceneRestore } from '../flow/expand-board-model.mjs';
import {
  executeAddElement,
  executeDeleteElements,
  executeDeleteMixed,
  executeUpdateElement,
  planElementHistoryRestore,
} from '../history/element-history.mjs';
import {
  executeDeleteTopLevel,
  planDeleteTopLevelRestore,
  restoredTopLevelIds,
} from '../history/top-level-delete.mjs';
import { sameJson as same } from '../lib/shared-utils.mjs';

export { executeAddElement, executeAddLink, executeAddScene, executeDeleteElements, executeDeleteLinks, executeDeleteMixed, executeDeleteTopLevel, executeUpdateElement };

const plainObject = (/** @type {any} */ value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export const targetOf = (/** @type {any} */ canvas, /** @type {any} */ target) => {
  if (!target) return null;
  return target.scene
    ? canvas.scenes?.find((/** @type {any} */ item) => item.id === target.scene)
    : canvas.links?.find((/** @type {any} */ item) => item.id === target.link);
};

const coordinateOf = (/** @type {any} */ node) => (node && Number.isFinite(node.x) && Number.isFinite(node.y) ? { x: node.x, y: node.y } : null);

const rectOf = (/** @type {any} */ node) => (node && Number.isFinite(node.x) && Number.isFinite(node.y)
  ? { x: node.x, y: node.y, ...(Number.isFinite(node.w) ? { w: node.w } : {}), ...(Number.isFinite(node.h) ? { h: node.h } : {}) }
  : null);

function deviceRestoreDiff(/** @type {any} */ nextDevice, /** @type {any} */ currentDevice) {
  if (plainObject(nextDevice) && plainObject(currentDevice)) {
    // 旧设备对象里的未知键会在服务端合并时保留，无需重新送入白名单校验。
    return Object.fromEntries(Object.entries(nextDevice).filter((/** @type {any} */ [key, value]) =>
      key === 'w' || key === 'h' || key.startsWith('x-') || !same(value, currentDevice[key])));
  }
  return nextDevice;
}

function contextRestoreDiff(/** @type {any} */ nextContext, /** @type {any} */ currentContext) {
  if (plainObject(nextContext) && plainObject(currentContext)) {
    const merged = /** @type {Record<string, any>} */ ({});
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

export function restoredSceneIds(/** @type {any} */ entry, redo = false) {
  if (!entry) return [];
  if (isSectionHistoryEntry(entry)) return restoredSectionIds(entry, redo);
  if (entry.kind === 'deleteTopLevel') return restoredTopLevelIds(entry, redo);
  if (entry.kind === 'batchUpdate') return (entry.items ?? []).map((/** @type {any} */ item) => item.id).filter(Boolean);
  if (entry.kind === 'deleteScenes' || entry.kind === 'deleteMixed') {
    return redo ? [] : (entry.scenes ?? []).map((/** @type {any} */ item) => item?.item?.id).filter(Boolean);
  }
  if (entry.kind === 'addScene') return redo ? (entry.scene?.id ? [entry.scene.id] : []) : [];
  return entry.target?.scene ? [entry.target.scene] : [];
}

/**
 * 校验并规划属性面板修改的撤销/重做补丁，同步还原 canvas.json 与避让/删除产生的 layout.json 变更。
 */
function defaultsHolderOf(/** @type {any} */ canvas, /** @type {any} */ defaultsGroup) {
  return defaultsGroup ? (canvas?.groups ?? []).find((/** @type {any} */ item) => item?.id === defaultsGroup) ?? null : canvas;
}

export function planPropertyRestore(/** @type {any} */ entry, /** @type {any} */ data, redo = false) {
  if (!entry) return { ok: false, reason: 'missing' };
  if (isSectionHistoryEntry(entry)) return planSectionRestore(entry, data, redo);
  if (entry.kind === 'deleteTopLevel') return planDeleteTopLevelRestore(entry, data, redo);
  if (entry.kind === 'deleteLinks') return planDeleteLinksRestore(entry, data, redo);
  const elementPlan = planElementHistoryRestore(entry, data, redo);
  if (elementPlan) return elementPlan;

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
      if (!currentTarget || Object.entries(expectedTarget).some((/** @type {any} */ [key, value]) => !same(value, currentTarget[key] ?? null))) {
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
    const sceneIds = new Set((data.canvas?.scenes ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
    const linkIds = new Set((data.canvas?.links ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
    const deletedIds = entry.scenes.map((/** @type {any} */ item) => item?.item?.id).filter(Boolean);
    if (redo) {
      const scenesById = new Map((data.canvas?.scenes ?? []).map((/** @type {any} */ item) => [item?.id, item]));
      if (entry.scenes.some((/** @type {any} */ saved) => !same(scenesById.get(saved?.item?.id), saved?.item))) {
        return { ok: false, reason: 'stale' };
      }
      return { ok: true, canvasBody: { op: 'deleteScenes', ids: deletedIds }, layoutNodes };
    }
    if (deletedIds.some((/** @type {any} */ id) => sceneIds.has(id))) return { ok: false, reason: 'stale' };
    if ((entry.links ?? []).some((/** @type {any} */ link) => linkIds.has(link?.item?.id))) return { ok: false, reason: 'stale' };
    if ((entry.variants ?? []).some((/** @type {any} */ variant) => !sceneIds.has(variant.id))) return { ok: false, reason: 'stale' };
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

  /** @type {any} */
  let currentTarget = null;
  if (entry.target) {
    currentTarget = targetOf(data.canvas ?? {}, entry.target);
    const expectedTarget = redo ? entry.before : entry.after;
    if (!currentTarget || Object.entries(expectedTarget).some((/** @type {any} */ [key, value]) => !same(value, currentTarget[key] ?? null))) {
      return { ok: false, reason: 'stale' };
    }
  }

  const canvasBody = /** @type {Record<string, any>} */ ({});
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

export function commitPropertyHistory(/** @type {any} */ history, /** @type {any} */ entry, /** @type {any} */ redo, /** @type {any} */ undoneOrder) {
  const { past, future } = history;
  if (redo === undefined) return { past: [...past, entry], future: [] };
  return redo
    ? { past: [...past, entry], future: future.slice(0, -1) }
    : { past: past.slice(0, -1), future: [...future, { ...entry, undone: undoneOrder }] };
}

async function commitAtomicLayout(/** @type {any} */ {
  afterPatch,
  beforePatch,
  layoutEtag,
  canvasEtag,
  rollbackBody,
  patchDocument,
  getLayoutEtag,
  failureMessage,
  rollbackTargetLabel = '画布改动',
}) {
  if (!afterPatch || !Object.keys(afterPatch).length) {
    return { ok: true, layoutDiff: null };
  }
  return commitLayoutOrRollback({
    afterPatch,
    beforePatch,
    initialLayoutEtag: layoutEtag,
    getLayoutEtag,
    rollbackBody,
    canvasEtag,
    patchDocument,
    failureMessage,
    rollbackTargetLabel,
  });
}

/**
 * 提交画板属性或全局默认设备变更，并在画板变大时自动计算及写入相邻画板局部避让位移。
 */
export async function executePropertyCommit(/** @type {any} */ {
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
    ? Object.fromEntries(Object.keys(defaultsPatch).map((/** @type {any} */ key) => [key, beforeDefaultsHolder?.defaults?.[key] ?? null]))
    : null;
  const baseTargetItem = target ? (base.item ?? targetOf(beforeCanvas, target) ?? {}) : null;
  const beforeTarget = target && changes
    ? Object.fromEntries(Object.keys(changes).map((/** @type {any} */ key) => [key, baseTargetItem[key] ?? null]))
    : null;

  const body = {
    ...(defaultsPatch && { defaults: defaultsPatch }),
    ...(defaultsPatch && defaultsGroup && { defaultsGroup }),
    ...(target && changes && { ...target, changes }),
  };

  return withDeferredDualWrite(patchDocument, true, async () => {
    let result;
    try {
      result = await patchDocument('canvas', body, base.etag ?? data.etags?.canvas, { deferRefresh: true });
    } catch {
      return {
        ok: false,
        result: { ok: false, diagnostics: [{ level: 'error', message: '无法保存画板属性，请检查画板服务连接。' }] },
      };
    }
    if (!result?.ok) return { ok: false, result };

    const afterDefaultsHolder = defaultsHolderOf(result.data, defaultsGroup);
    const afterDefaults = defaultsPatch
      ? Object.fromEntries(Object.keys(defaultsPatch).map((/** @type {any} */ key) => [key, afterDefaultsHolder?.defaults?.[key] ?? null]))
      : null;
    const savedTarget = target ? targetOf(result.data, target) : null;
    const afterTarget = target && changes
      ? Object.fromEntries(Object.keys(changes).map((/** @type {any} */ key) => [key, savedTarget?.[key] ?? null]))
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
    const rollbackBody = {
      ...(beforeDefaults && { defaults: beforeDefaults }),
      ...(beforeDefaults && defaultsGroup && { defaultsGroup }),
      ...(target && beforeTarget && { ...target, changes: beforeTarget }),
    };
    const layoutOutcome = await commitAtomicLayout({
      afterPatch: expanded.after,
      beforePatch: expanded.before,
      layoutEtag,
      canvasEtag: result.etag ?? null,
      rollbackBody,
      patchDocument,
      getLayoutEtag,
      failureMessage: '无法保存相邻画板避让位置',
      rollbackTargetLabel: '属性修改',
    });
    if (!layoutOutcome.ok) return layoutOutcome;

    const layoutDiff = layoutOutcome.layoutDiff;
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

    return { ok: true, result, entry, layoutWarning: null };
  });
}

/**
 * 批量提交多个画板属性变更（如批量修改设备尺寸），自动触发多画板局部避让并生成单条撤销记录。
 */
export async function executeBatchPropertyCommit(/** @type {any} */ {
  data,
  patchDocument,
  updates,
  order,
  avoidanceOptions,
  getLayoutEtag = null,
}) {
  const validUpdates = (updates ?? []).filter((/** @type {any} */ item) => item?.scene && item?.changes && Object.keys(item.changes).length > 0);
  if (!validUpdates.length) return { ok: true, entry: null };

  const beforeCanvas = structuredClone(data.canvas);
  const beforeLayout = structuredClone(data.layout);
  const layoutEtag = data.etags?.layout;
  const beforeById = new Map();
  for (const { scene, changes } of validUpdates) {
    const baseItem = targetOf(beforeCanvas, { scene }) ?? {};
    beforeById.set(scene, Object.fromEntries(Object.keys(changes).map((/** @type {any} */ key) => [key, baseItem[key] ?? null])));
  }

  return withDeferredDualWrite(patchDocument, true, async () => {
    let result;
    try {
      result = await patchDocument('canvas', { scenes: validUpdates }, data.etags?.canvas, { deferRefresh: true });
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
      const after = Object.fromEntries(Object.keys(changes).map((/** @type {any} */ key) => [key, saved?.[key] ?? null]));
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
    const layoutOutcome = await commitAtomicLayout({
      afterPatch: expanded.after,
      beforePatch: expanded.before,
      layoutEtag,
      canvasEtag: result.etag ?? null,
      rollbackBody: { scenes: validUpdates.map((/** @type {any} */ { scene }) => ({ scene, changes: beforeById.get(scene) ?? {} })) },
      patchDocument,
      getLayoutEtag,
      failureMessage: '无法保存相邻画板避让位置',
      rollbackTargetLabel: '批量属性修改',
    });
    if (!layoutOutcome.ok) return layoutOutcome;

    const layoutDiff = layoutOutcome.layoutDiff;
    const entry = items.length > 0 || layoutDiff
      ? { kind: 'batchUpdate', items, layout: layoutDiff, order }
      : null;

    return { ok: true, result, entry, layoutWarning: null };
  });
}

/**
 * 批量删除多个画板并清理其关联连线与显式布局坐标，生成可一步完整撤销的记录。
 */
export async function executeBatchDelete(/** @type {any} */ { data, patchDocument, ids, order, getLayoutEtag = null }) {
  const uniqueIds = [...new Set((ids ?? []).filter(Boolean))];
  if (!uniqueIds.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '请选择要删除的画板。' }] } };
  }

  const beforeCanvas = structuredClone(data.canvas);
  const beforeLayout = structuredClone(data.layout);
  const layoutEtag = data.etags?.layout;
  const idSet = new Set(uniqueIds);

  const scenes = (beforeCanvas.scenes ?? [])
    .map((/** @type {any} */ item, /** @type {any} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => idSet.has(item?.id));
  if (!scenes.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '找不到可删除的画板。' }] } };
  }

  const links = (beforeCanvas.links ?? [])
    .map((/** @type {any} */ item, /** @type {any} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => idSet.has(item?.from) || idSet.has(item?.to));
  const variants = (beforeCanvas.scenes ?? [])
    .filter((/** @type {any} */ item) => item && !idSet.has(item.id) && idSet.has(item.variantOf))
    .map((/** @type {any} */ item) => ({ id: item.id, variantOf: item.variantOf }));

  const beforeNodes = /** @type {Record<string, any>} */ ({});
  const afterNodes = /** @type {Record<string, any>} */ ({});
  const existingNodes = beforeLayout?.nodes ?? {};
  for (const { item } of scenes) {
    const coord = coordinateOf(existingNodes[item.id]);
    if (coord) {
      beforeNodes[item.id] = coord;
      afterNodes[item.id] = null;
    }
  }

  const hasLayout = Object.keys(afterNodes).length > 0;
  return withDeferredDualWrite(patchDocument, hasLayout, async () => {
    let result;
    try {
      result = await patchDocument(
        'canvas',
        { op: 'deleteScenes', ids: scenes.map((/** @type {any} */ entry) => entry.item.id) },
        data.etags?.canvas,
        hasLayout ? { deferRefresh: true } : undefined,
      );
    } catch {
      return {
        ok: false,
        result: { ok: false, diagnostics: [{ level: 'error', message: '无法删除画板，请检查画板服务连接。' }] },
      };
    }
    if (!result?.ok) return { ok: false, result };

    const layoutOutcome = await commitAtomicLayout({
      afterPatch: afterNodes,
      beforePatch: beforeNodes,
      layoutEtag,
      canvasEtag: result.etag ?? null,
      rollbackBody: {
        op: 'restoreScenes',
        scenes,
        ...(links.length ? { links } : {}),
        ...(variants.length ? { variants } : {}),
      },
      patchDocument,
      getLayoutEtag,
      failureMessage: '清理画板布局坐标失败',
      rollbackTargetLabel: '删除画板',
    });
    if (!layoutOutcome.ok) return layoutOutcome;

    return {
      ok: true,
      result,
      entry: { kind: 'deleteScenes', scenes, links, variants, layout: layoutOutcome.layoutDiff, order },
      layoutWarning: null,
    };
  });
}

/**
 * 一步还原属性修改及连带发生的局部避让位移；写 layout 时改用最新 layout etag，支持 409 重试与分组失败回滚。
 */
export async function executePropertyRestore(/** @type {any} */ { entry, data, patchDocument, redo = false, getLayoutEtag = null }) {
  /** @type {any} */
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
      /** @type {any} */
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
