// @ts-check
import { createSceneModel, nodeRectOf } from '@miyoo/schema/layout';
import { commitLayoutOrRollback, runExtraCanvasSteps, withDeferredDualWrite } from '../canvas/dual-write.mjs';
import { freezeUnplacedScopeNodes } from '../canvas/section-scope-freeze.mjs';
import { sameJson as same } from '../canvas/shared-utils.mjs';

/** @param {any[]} groups @param {string[]} rootIds */
function collectCascadeGroupIds(groups = [], rootIds) {
  const deletedGroupIds = new Set(rootIds);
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

/** @param {string[]} sceneIds @param {string[]} elementIds */
function buildExtraDeleteBody(sceneIds, elementIds) {
  if (sceneIds.length && elementIds.length) {
    return { op: 'deleteMixed', sceneIds, elementIds };
  }
  if (sceneIds.length) return { op: 'deleteScenes', ids: sceneIds };
  if (elementIds.length) return { op: 'deleteElements', ids: elementIds };
  return null;
}

/** @param {{ scenes?: any[], links?: any[], variants?: any[], elements?: any[] }} params */
function buildExtraRestoreBody({ scenes = [], links = [], variants = [], elements = [] }) {
  if (scenes.length && elements.length) {
    return {
      op: 'restoreMixed',
      scenes,
      ...(links.length ? { links } : {}),
      ...(variants.length ? { variants } : {}),
      elements,
    };
  }
  if (scenes.length) {
    return {
      op: 'restoreScenes',
      scenes,
      ...(links.length ? { links } : {}),
      ...(variants.length ? { variants } : {}),
    };
  }
  if (elements.length) {
    return { op: 'restoreElements', elements };
  }
  return null;
}

/** @param {any} entry */
function buildGroupsRestoreBody(entry) {
  return {
    op: 'restoreGroups',
    groups: entry.groups,
    ...(entry.pages?.length ? { pages: entry.pages } : {}),
    ...(entry.groupScenes?.length ? { scenes: entry.groupScenes } : {}),
    ...(entry.groupLinks?.length ? { links: entry.groupLinks } : {}),
    ...(entry.groupVariants?.length ? { variants: entry.groupVariants } : {}),
    ...(entry.groupElements?.length ? { elements: entry.groupElements } : {}),
  };
}

/** @param {any} layoutDiff @param {any} nodes @param {boolean} redo @param {string[] | null} [frozenLayoutIds] */
function checkLayoutBaseline(layoutDiff, nodes, redo, frozenLayoutIds = null) {
  if (!layoutDiff) return true;
  const frozenSet = frozenLayoutIds?.length ? new Set(frozenLayoutIds) : null;
  const expected = redo ? layoutDiff.before : layoutDiff.after;
  for (const [id, expectedRect] of Object.entries(expected ?? {})) {
    if (frozenSet?.has(id)) continue;
    if (!same(nodeRectOf(nodes?.[id]), expectedRect)) return false;
  }
  return true;
}

/** @param {any} layoutDiff @param {boolean} redo @param {string[] | null} [frozenLayoutIds] */
function layoutPatchForDirection(layoutDiff, redo, frozenLayoutIds = null) {
  if (!layoutDiff) return null;
  const frozenSet = frozenLayoutIds?.length ? new Set(frozenLayoutIds) : null;
  const target = redo ? layoutDiff.after : layoutDiff.before;
  const previous = redo ? layoutDiff.before : layoutDiff.after;
  /** @type {Record<string, any>} */
  const patch = {};
  for (const [id, value] of Object.entries(target ?? {})) {
    if (!redo && frozenSet?.has(id) && value === null) continue;
    if (!value) {
      patch[id] = null;
      continue;
    }
    const prev = previous?.[id] ?? null;
    const clearW = Number.isFinite(prev?.w) && !Number.isFinite(value.w);
    const clearH = Number.isFinite(prev?.h) && !Number.isFinite(value.h);
    patch[id] = clearW || clearH
      ? { ...value, ...(clearW ? { w: null } : {}), ...(clearH ? { h: null } : {}) }
      : value;
  }
  return Object.keys(patch).length ? patch : null;
}

/**
 * 顶层混合删除（多个 Section，或 Section + 自由画板 + 自由元素）：
 * - 复用服务端既有 deleteGroups / deleteMixed / deleteScenes / deleteElements 原子操作；
 * - 自动排除已随 Section 级联删除的子画板/子元素与跨界连线，杜绝重复删除或 422；
 * - 任一步失败自动按逆序回滚，并生成可一步完整撤销/重做的统一历史记录。
 * @param {any} params
 */
export async function executeDeleteTopLevel({
  data,
  patchDocument,
  groupIds = [],
  sceneIds = [],
  elementIds = [],
  getLayoutEtag = null,
  order,
}) {
  const beforeCanvas = structuredClone(data.canvas);
  const beforeLayout = structuredClone(data.layout);
  const existingNodes = beforeLayout?.nodes ?? {};
  const allGroups = beforeCanvas.groups ?? [];
  const existingGroupIds = new Set(allGroups.map((/** @type {any} */ item) => item?.id).filter(Boolean));
  const rootIds = [...new Set((groupIds ?? []).filter((/** @type {any} */ id) => id && existingGroupIds.has(id)))];
  if (!rootIds.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '找不到可删除的分组。' }] } };
  }

  const deletedGroupIds = collectCascadeGroupIds(allGroups, rootIds);
  const groups = allGroups.map((/** @type {any} */ item, /** @type {number} */ index) => ({ item, index })).filter((/** @type {any} */ { item }) => deletedGroupIds.has(item?.id));
  const pages = (beforeCanvas.pages ?? [])
    .map((/** @type {any} */ item, /** @type {number} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => deletedGroupIds.has(item?.parent));
  const pageIds = new Set(pages.map((/** @type {any} */ entry) => entry.item.id));
  const groupScenes = (beforeCanvas.scenes ?? [])
    .map((/** @type {any} */ item, /** @type {number} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => deletedGroupIds.has(item?.parent) || pageIds.has(item?.parent));
  const groupSceneIds = new Set(groupScenes.map((/** @type {any} */ entry) => entry.item.id));
  const groupElements = (beforeCanvas.elements ?? [])
    .map((/** @type {any} */ item, /** @type {number} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => item?.scene && deletedGroupIds.has(item.scene));
  const groupElementIds = new Set(groupElements.map((/** @type {any} */ entry) => entry.item.id));
  const groupLinks = (beforeCanvas.links ?? [])
    .map((/** @type {any} */ item, /** @type {number} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) =>
      groupSceneIds.has(item?.from) || groupSceneIds.has(item?.to)
      || pageIds.has(item?.from) || pageIds.has(item?.to)
      || deletedGroupIds.has(item?.from) || deletedGroupIds.has(item?.to),
    );
  const groupLinkIds = new Set(groupLinks.map((/** @type {any} */ entry) => entry.item.id));
  const groupVariants = (beforeCanvas.scenes ?? [])
    .filter((/** @type {any} */ item) => item && !groupSceneIds.has(item.id) && groupSceneIds.has(item.variantOf))
    .map((/** @type {any} */ item) => ({ id: item.id, variantOf: item.variantOf }));

  const extraSceneIdSet = new Set((sceneIds ?? []).filter((/** @type {any} */ id) => id && !groupSceneIds.has(id)));
  const extraElementIdSet = new Set((elementIds ?? []).filter((/** @type {any} */ id) => id && !groupElementIds.has(id)));
  const afterStep1Scenes = (beforeCanvas.scenes ?? [])
    .filter((/** @type {any} */ item) => !groupSceneIds.has(item?.id))
    .map((/** @type {any} */ item) => {
      if (!item || !groupSceneIds.has(item.variantOf)) return item;
      const copy = { ...item };
      delete copy.variantOf;
      return copy;
    });
  const afterStep1Elements = (beforeCanvas.elements ?? []).filter((/** @type {any} */ item) => !groupElementIds.has(item?.id));
  const afterStep1Links = (beforeCanvas.links ?? []).filter((/** @type {any} */ item) => !groupLinkIds.has(item?.id));

  const scenes = afterStep1Scenes
    .map((/** @type {any} */ item, /** @type {number} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => extraSceneIdSet.has(item?.id));
  const extraSceneIds = scenes.map((/** @type {any} */ entry) => entry.item.id);
  const resolvedExtraSceneIdSet = new Set(extraSceneIds);

  const elements = afterStep1Elements
    .map((/** @type {any} */ item, /** @type {number} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => extraElementIdSet.has(item?.id));
  const extraElementIds = elements.map((/** @type {any} */ entry) => entry.item.id);

  const links = afterStep1Links
    .map((/** @type {any} */ item, /** @type {number} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => resolvedExtraSceneIdSet.has(item?.from) || resolvedExtraSceneIdSet.has(item?.to));
  const variants = afterStep1Scenes
    .filter((/** @type {any} */ item) => item && !resolvedExtraSceneIdSet.has(item.id) && resolvedExtraSceneIdSet.has(item.variantOf))
    .map((/** @type {any} */ item) => ({ id: item.id, variantOf: item.variantOf }));

  const beforeModel = createSceneModel(data.view ?? beforeCanvas, beforeLayout, data.devices ?? {});
  /** @type {Record<string, any>} */
  const beforeNodes = {};
  /** @type {Record<string, any>} */
  const afterNodes = {};
  const deletedNodeIds = new Set([
    ...deletedGroupIds,
    ...pageIds,
    ...groupSceneIds,
    ...groupElementIds,
    ...extraSceneIds,
    ...extraElementIds,
  ]);
  for (const nodeId of deletedNodeIds) {
    const rect = nodeRectOf(existingNodes[nodeId]);
    if (rect) {
      beforeNodes[nodeId] = rect;
      afterNodes[nodeId] = null;
    }
  }
  const rootIdSet = new Set(rootIds);
  const scopeParents = new Set(
    groups.filter((/** @type {any} */ { item }) => rootIdSet.has(item.id)).map((/** @type {any} */ { item }) => item.parent ?? null),
  );
  const frozenLayoutIds = freezeUnplacedScopeNodes(/** @type {any} */ ({
    model: beforeModel,
    canvas: beforeCanvas,
    existingNodes,
    scopeParents,
    excludeIds: deletedNodeIds,
    beforeNodes,
    afterNodes,
  }));

  const entry = {
    kind: 'deleteTopLevel',
    rootIds,
    groups,
    pages,
    groupScenes,
    groupLinks,
    groupVariants,
    ...(groupElements.length ? { groupElements } : {}),
    scenes,
    links,
    variants,
    elements,
    ...(frozenLayoutIds.length ? { frozenLayoutIds } : {}),
    order,
  };
  const groupDeleteBody = { op: 'deleteGroups', ids: rootIds };
  const groupRestoreBody = buildGroupsRestoreBody(entry);
  const extraDeleteBody = buildExtraDeleteBody(extraSceneIds, extraElementIds);
  const extraRestoreBody = buildExtraRestoreBody(entry);

  const hasLayoutPatch = Object.keys(afterNodes).length > 0;
  const hasDeferred = hasLayoutPatch || Boolean(extraDeleteBody);
  return withDeferredDualWrite(patchDocument, hasDeferred, async () => {
    let result;
    try {
      result = await patchDocument('canvas', groupDeleteBody, data.etags?.canvas, hasDeferred ? { deferRefresh: true } : undefined);
    } catch {
      return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法删除选中内容，请检查画板服务连接。' }] } };
    }
    if (!result?.ok) return { ok: false, result };

    let latestCanvasEtag = result.etag ?? null;
    /** @type {any[]} */
    let appliedRollbacks = [groupRestoreBody];
    if (extraDeleteBody) {
      const extraOutcome = await runExtraCanvasSteps(/** @type {any} */ ({
        steps: [{ body: extraDeleteBody, rollbackBody: extraRestoreBody }],
        initialCanvasEtag: latestCanvasEtag,
        fallbackCanvasEtag: data.etags?.canvas,
        appliedRollbacks,
        patchDocument,
        networkErrorPrefix: '无法删除选中画板或自由元素',
        rollbackTargetLabel: '删除选中内容',
      }));
      if (!extraOutcome.ok) return extraOutcome;
      latestCanvasEtag = extraOutcome.canvasEtag;
      appliedRollbacks = extraOutcome.rollbacks;
    }

    const layoutOutcome = await commitLayoutOrRollback(/** @type {any} */ ({
      afterPatch: afterNodes,
      beforePatch: beforeNodes,
      initialLayoutEtag: data.etags?.layout,
      getLayoutEtag,
      rollbackBodies: [...appliedRollbacks].reverse(),
      canvasEtag: latestCanvasEtag,
      patchDocument,
      failureMessage: '清理选中内容布局失败',
      rollbackTargetLabel: '删除选中内容',
    }));
    if (!layoutOutcome.ok) return layoutOutcome;

    return {
      ok: true,
      result,
      layoutWarning: null,
      entry: { ...entry, layout: layoutOutcome.layoutDiff },
    };
  });
}

/**
 * 撤销/重做顶层混合删除后应恢复选中的对象 ID（撤销恢复全部顶层对象，重做清空）。
 * @param {any} entry
 * @param {boolean} [redo]
 */
export function restoredTopLevelIds(entry, redo = false) {
  if (!entry || redo) return [];
  return [
    ...(entry.rootIds ?? []),
    ...(entry.scenes ?? []).map((/** @type {any} */ saved) => saved?.item?.id),
    ...(entry.elements ?? []).map((/** @type {any} */ saved) => saved?.item?.id),
  ].filter(Boolean);
}

/**
 * 规划 deleteTopLevel 历史条目的撤销/重做补丁并执行严格陈旧性校验。
 * @param {any} entry
 * @param {any} data
 * @param {boolean} [redo]
 */
export function planDeleteTopLevelRestore(entry, data, redo = false) {
  const rootIds = entry?.rootIds ?? [];
  const groups = entry?.groups ?? [];
  if (!rootIds.length || !groups.length) return { ok: false, reason: 'missing' };

  const nodes = data.layout?.nodes ?? {};
  if (!checkLayoutBaseline(entry.layout, nodes, redo, entry.frozenLayoutIds)) {
    return { ok: false, reason: 'stale' };
  }
  const layoutNodes = layoutPatchForDirection(entry.layout, redo, entry.frozenLayoutIds);

  const existingGroups = data.canvas?.groups ?? [];
  const groupById = new Map(existingGroups.map((/** @type {any} */ item) => [item?.id, item]));
  const existingScenes = data.canvas?.scenes ?? [];
  const sceneById = new Map(existingScenes.map((/** @type {any} */ item) => [item?.id, item]));
  const existingElements = data.canvas?.elements ?? [];
  const elementById = new Map(existingElements.map((/** @type {any} */ item) => [item?.id, item]));
  const linkIds = new Set((data.canvas?.links ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));

  const extraSceneIds = (entry.scenes ?? []).map((/** @type {any} */ saved) => saved?.item?.id).filter(Boolean);
  const extraElementIds = (entry.elements ?? []).map((/** @type {any} */ saved) => saved?.item?.id).filter(Boolean);
  const groupDeleteBody = { op: 'deleteGroups', ids: rootIds };
  const groupRestoreBody = buildGroupsRestoreBody(entry);
  const extraDeleteBody = buildExtraDeleteBody(extraSceneIds, extraElementIds);
  const extraRestoreBody = buildExtraRestoreBody(entry);

  if (redo) {
    const groupVariantById = new Map((entry.groupVariants ?? []).map((/** @type {any} */ v) => [v.id, v.variantOf]));
    for (const saved of groups) {
      const current = groupById.get(saved?.item?.id);
      if (!current || !same(current, saved.item)) return { ok: false, reason: 'stale' };
    }
    for (const saved of entry.scenes ?? []) {
      const current = sceneById.get(saved?.item?.id);
      const restoredVariantOf = groupVariantById.get(saved?.item?.id);
      const expected = restoredVariantOf && !saved.item.variantOf
        ? { ...saved.item, variantOf: restoredVariantOf }
        : saved.item;
      if (!current || !same(current, expected)) return { ok: false, reason: 'stale' };
    }
    for (const saved of entry.elements ?? []) {
      const current = elementById.get(saved?.item?.id);
      if (!current || !same(current, saved.item)) return { ok: false, reason: 'stale' };
    }
    return {
      ok: true,
      canvasBody: groupDeleteBody,
      rollbackCanvasBody: groupRestoreBody,
      ...(extraDeleteBody ? { extraCanvasBodies: [{ body: extraDeleteBody, rollbackBody: extraRestoreBody }] } : {}),
      layoutNodes,
    };
  }

  if (groups.some((/** @type {any} */ saved) => groupById.has(saved?.item?.id))) return { ok: false, reason: 'stale' };
  if ((entry.groupScenes ?? []).some((/** @type {any} */ saved) => sceneById.has(saved?.item?.id))) return { ok: false, reason: 'stale' };
  if ((entry.scenes ?? []).some((/** @type {any} */ saved) => sceneById.has(saved?.item?.id))) return { ok: false, reason: 'stale' };
  if ((entry.groupElements ?? []).some((/** @type {any} */ saved) => elementById.has(saved?.item?.id))) return { ok: false, reason: 'stale' };
  if ((entry.elements ?? []).some((/** @type {any} */ saved) => elementById.has(saved?.item?.id))) return { ok: false, reason: 'stale' };
  if ([...(entry.groupLinks ?? []), ...(entry.links ?? [])].some((/** @type {any} */ saved) => linkIds.has(saved?.item?.id))) {
    return { ok: false, reason: 'stale' };
  }
  const willRestoreSceneIds = new Set([
    ...extraSceneIds,
    ...(entry.groupScenes ?? []).map((/** @type {any} */ saved) => saved?.item?.id).filter(Boolean),
  ]);
  const allVariants = [...(entry.variants ?? []), ...(entry.groupVariants ?? [])];
  if (allVariants.some((/** @type {any} */ variant) => !sceneById.has(variant.id) && !willRestoreSceneIds.has(variant.id))) {
    return { ok: false, reason: 'stale' };
  }

  if (extraRestoreBody) {
    return {
      ok: true,
      canvasBody: extraRestoreBody,
      rollbackCanvasBody: extraDeleteBody,
      extraCanvasBodies: [{ body: groupRestoreBody, rollbackBody: groupDeleteBody }],
      layoutNodes,
    };
  }
  return {
    ok: true,
    canvasBody: groupRestoreBody,
    rollbackCanvasBody: groupDeleteBody,
    layoutNodes,
  };
}
