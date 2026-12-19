import {
  collectDirectChildren,
  collectSectionBoards,
  computeSectionExpandItems,
  createSceneModel,
  mergeSectionAutoExpand,
  nodeRectOf,
  planSectionLayoutNodes,
  resolveSectionAvoidance,
  sectionContentBounds,
  sectionParentOrigin,
} from '@miyoo/schema/layout';
import {
  clearSessionOriginParents,
  deleteSessionOriginParent,
  freezeUnplacedScopeNodes,
  ORIGIN_PARENTS_FIELD,
  planReparentOriginUpdates,
  readOriginParentMap,
  readPersistedOriginParents,
  serializeOriginParents,
} from './section-scope-freeze.mjs';
import { commitLayoutOrRollback, runExtraCanvasSteps } from './dual-write.mjs';

export { clearSessionOriginParents, mergeSectionAutoExpand, ORIGIN_PARENTS_FIELD };

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const SECTION_HISTORY_KINDS = new Set([
  'addGroup',
  'updateGroup',
  'deleteGroup',
  'dissolveGroup',
  'reparentScenes',
]);

export function isSectionHistoryEntry(entry) {
  return Boolean(entry && SECTION_HISTORY_KINDS.has(entry.kind));
}

export function restoredSectionIds(entry, redo = false) {
  if (!entry) return [];
  if (entry.kind === 'addGroup') return redo ? (entry.group?.id ? [entry.group.id] : []) : (entry.sceneIds ?? []);
  if (entry.kind === 'updateGroup') return entry.id ? [entry.id] : [];
  if (entry.kind === 'deleteGroup') return redo ? [] : (entry.group?.item?.id ? [entry.group.item.id] : []);
  if (entry.kind === 'dissolveGroup') return redo ? (entry.sceneIds ?? []) : (entry.group?.item?.id ? [entry.group.item.id] : []);
  if (entry.kind === 'reparentScenes') return (entry.afterItems ?? []).map(item => item.id).filter(Boolean);
  return [];
}

function withPreservedSize(existingNode, x, y) {
  const prev = nodeRectOf(existingNode);
  return {
    x: Math.round(x),
    y: Math.round(y),
    ...(Number.isFinite(prev?.w) ? { w: prev.w } : {}),
    ...(Number.isFinite(prev?.h) ? { h: prev.h } : {}),
  };
}

function toNodePatch(target, previous) {
  if (!target) return null;
  if (!previous) return target;
  const clearW = Number.isFinite(previous.w) && !Number.isFinite(target.w);
  const clearH = Number.isFinite(previous.h) && !Number.isFinite(target.h);
  if (clearW || clearH) {
    return { ...target, ...(clearW ? { w: null } : {}), ...(clearH ? { h: null } : {}) };
  }
  return target;
}

function layoutPatchForDirection(layoutDiff, redo) {
  if (!layoutDiff) return null;
  const target = redo ? layoutDiff.after : layoutDiff.before;
  const previous = redo ? layoutDiff.before : layoutDiff.after;
  const patch = {};
  for (const [id, value] of Object.entries(target ?? {})) {
    patch[id] = toNodePatch(value, previous?.[id] ?? null);
  }
  return Object.keys(patch).length ? patch : null;
}

function checkLayoutBaseline(layoutDiff, nodes, redo) {
  if (!layoutDiff) return true;
  const expected = redo ? layoutDiff.before : layoutDiff.after;
  for (const [id, expectedRect] of Object.entries(expected ?? {})) {
    if (!same(nodeRectOf(nodes?.[id]), expectedRect)) return false;
  }
  return true;
}

function runAtomicDualWrite(patchDocument, hasLayoutPatch, fn) {
  if (hasLayoutPatch && typeof patchDocument?.withDeferredRefresh === 'function') {
    return patchDocument.withDeferredRefresh(fn);
  }
  return fn();
}

/**
 * 新建空分组或将选中画板打组为 Section，同步写入 Section 节点与子画板相对坐标。
 */
export async function executeAddGroup({
  data,
  patchDocument,
  group,
  frame,
  sceneIds = [],
  getLayoutEtag,
  order,
}) {
  const beforeCanvas = structuredClone(data.canvas);
  const beforeLayout = structuredClone(data.layout);
  const existingNodes = beforeLayout?.nodes ?? {};
  const model = createSceneModel(data.view ?? beforeCanvas, beforeLayout, data.devices ?? {});
  const uniqueSceneIds = [...new Set((sceneIds ?? []).filter(Boolean))];
  const sceneById = new Map((beforeCanvas.scenes ?? []).map(item => [item.id, item]));
  const pageIdSet = new Set((beforeCanvas.pages ?? []).map(item => item?.id).filter(Boolean));
  const beforeSceneParents = [];
  const originParentMap = readPersistedOriginParents(group);
  const afterNodes = {};
  const beforeNodes = {};
  const scopeParents = new Set([group.parent ?? null]);

  const targetFrame = {
    x: Math.round(frame.x),
    y: Math.round(frame.y),
    w: Math.round(frame.w),
    h: Math.round(frame.h),
  };
  const parentOrigin = sectionParentOrigin(model, group);
  beforeNodes[group.id] = nodeRectOf(existingNodes[group.id]);
  afterNodes[group.id] = {
    x: Math.round(targetFrame.x - parentOrigin.x),
    y: Math.round(targetFrame.y - parentOrigin.y),
    w: targetFrame.w,
    h: targetFrame.h,
  };

  for (const id of uniqueSceneIds) {
    const scene = sceneById.get(id);
    const board = model.boards.get(id);
    if (!scene || !board) continue;
    const prevParent = scene.parent ?? null;
    beforeSceneParents.push({ id, parent: prevParent });
    scopeParents.add(prevParent);
    if (prevParent && pageIdSet.has(prevParent)) {
      originParentMap.set(id, prevParent);
    }
    beforeNodes[id] = nodeRectOf(existingNodes[id]);
    afterNodes[id] = withPreservedSize(existingNodes[id], board.x - targetFrame.x, board.y - targetFrame.y);
  }

  // 写前按需固化：父场景自身 + 同容器（及来源容器）未固化兄弟
  freezeUnplacedScopeNodes({
    model,
    canvas: beforeCanvas,
    existingNodes,
    scopeParents,
    excludeIds: new Set([group.id, ...uniqueSceneIds]),
    beforeNodes,
    afterNodes,
  });

  const serializedOriginParents = serializeOriginParents(originParentMap);
  const persistedGroup = serializedOriginParents
    ? { ...group, [ORIGIN_PARENTS_FIELD]: serializedOriginParents }
    : group;

  // 自动生成分组时执行同容器外框重叠局部避让，并并入同一次写盘与撤销记录。
  const afterCanvas = structuredClone(beforeCanvas);
  afterCanvas.groups = [...(afterCanvas.groups ?? []), persistedGroup];
  if (uniqueSceneIds.length) {
    const memberSet = new Set(uniqueSceneIds);
    for (const scene of afterCanvas.scenes ?? []) {
      if (memberSet.has(scene?.id)) scene.parent = persistedGroup.id;
    }
  }
  const mergedNodes = { ...existingNodes };
  for (const [id, val] of Object.entries(afterNodes)) {
    if (val === null) delete mergedNodes[id];
    else mergedNodes[id] = { ...mergedNodes[id], ...val };
  }
  const afterModel = createSceneModel(afterCanvas, { ...beforeLayout, nodes: mergedNodes }, data.devices ?? {});
  resolveSectionAvoidance({
    model: afterModel,
    existingNodes: mergedNodes,
    originalNodes: existingNodes,
    seedSectionIds: [persistedGroup.id],
    beforeNodes,
    afterNodes,
  });

  const hasLayoutPatch = Object.keys(afterNodes).length > 0;
  return runAtomicDualWrite(patchDocument, hasLayoutPatch, async () => {
    let result;
    try {
      result = await patchDocument('canvas', {
        op: 'addGroup',
        group: persistedGroup,
        ...(uniqueSceneIds.length ? { sceneIds: uniqueSceneIds } : {}),
      }, data.etags?.canvas, hasLayoutPatch ? { deferRefresh: true } : undefined);
    } catch {
      return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法创建分组，请检查画板服务连接。' }] } };
    }
    if (!result?.ok) return { ok: false, result };

    const layoutOutcome = await commitLayoutOrRollback({
      afterPatch: afterNodes,
      beforePatch: beforeNodes,
      initialLayoutEtag: data.etags?.layout,
      getLayoutEtag,
      rollbackBody: {
        op: 'dissolveGroup',
        id: persistedGroup.id,
        ...(beforeSceneParents.length ? { sceneParents: beforeSceneParents } : {}),
      },
      canvasEtag: result.etag ?? null,
      patchDocument,
      failureMessage: '保存分组布局失败',
    });
    if (!layoutOutcome.ok) return layoutOutcome;
    return {
      ok: true,
      result,
      layoutWarning: null,
      entry: {
        kind: 'addGroup',
        group: structuredClone(persistedGroup),
        sceneIds: uniqueSceneIds,
        beforeSceneParents,
        layout: layoutOutcome.layoutDiff,
        order,
      },
    };
  });
}

/**
 * 更新分组标题或类型。
 */
export async function executeUpdateGroup({ data, patchDocument, id, changes, order }) {
  const current = (data.canvas?.groups ?? []).find(item => item?.id === id);
  if (!current) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '分组已不存在。' }] } };
  }
  const before = Object.fromEntries(Object.keys(changes).map(key => [key, current[key] ?? null]));
  const after = Object.fromEntries(Object.entries(changes).map(([key, val]) => [key, val ?? null]));
  if (same(before, after)) return { ok: true, entry: null };

  let result;
  try {
    result = await patchDocument('canvas', { op: 'updateGroup', id, changes }, data.etags?.canvas);
  } catch {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法更新分组，请检查画板服务连接。' }] } };
  }
  if (!result?.ok) return { ok: false, result };
  return {
    ok: true,
    result,
    entry: { kind: 'updateGroup', id, before, after, order },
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
 * 解散分组：仅移除 Section 外框，组内直接子画板/子页面保持原世界坐标留在画布上（转为未分组）。
 */
export async function executeDissolveGroup({ data, patchDocument, id, getLayoutEtag, order }) {
  const beforeCanvas = structuredClone(data.canvas);
  const beforeLayout = structuredClone(data.layout);
  const existingNodes = beforeLayout?.nodes ?? {};
  const devices = data.devices ?? {};
  const groupIndex = (beforeCanvas.groups ?? []).findIndex(item => item?.id === id);
  const groupItem = beforeCanvas.groups?.[groupIndex];
  if (!groupItem) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '分组已不存在。' }] } };
  }

  const beforeModel = createSceneModel(data.view ?? beforeCanvas, beforeLayout, devices);
  const directScenes = (beforeCanvas.scenes ?? []).filter(item => item?.parent === id);
  const directPages = (beforeCanvas.pages ?? []).filter(item => item?.parent === id);
  const sceneIds = directScenes.map(item => item.id);
  const pageIds = directPages.map(item => item.id);
  const pagesById = new Map((beforeCanvas.pages ?? []).map(item => [item?.id, item]));
  const originParentMap = readOriginParentMap(id, groupItem);

  const beforeNodes = {};
  const afterNodes = {};
  const groupRect = nodeRectOf(existingNodes[id]);
  if (groupRect) {
    beforeNodes[id] = groupRect;
    afterNodes[id] = null;
  }

  // 解散后子元素优先回到原归属页面（若原页面仍存在），否则回到 groupItem.parent（父场景或顶层 `:ungrouped`），
  // 均按目标父容器世界原点换算局部坐标以保持原世界坐标严格不变。
  const parentOrigin = sectionParentOrigin(beforeModel, groupItem);
  const restoreSceneParents = [];
  const scopeParents = new Set([groupItem.parent ?? null]);

  for (const scene of directScenes) {
    const world = beforeModel.boards.get(scene.id);
    if (!world) continue;
    const originPageId = originParentMap.get(scene.id);
    const originPage = originPageId && pagesById.has(originPageId)
      ? beforeModel.pages?.get(originPageId)
      : null;
    let targetOrigin = parentOrigin;
    if (originPage) {
      restoreSceneParents.push({ id: scene.id, parent: originPageId });
      scopeParents.add(originPageId);
      targetOrigin = { x: originPage.x, y: originPage.y };
    }
    beforeNodes[scene.id] = nodeRectOf(existingNodes[scene.id]);
    afterNodes[scene.id] = withPreservedSize(existingNodes[scene.id], world.x - targetOrigin.x, world.y - targetOrigin.y);
  }
  for (const page of directPages) {
    const world = beforeModel.pages?.get(page.id);
    if (!world) continue;
    beforeNodes[page.id] = nodeRectOf(existingNodes[page.id]);
    afterNodes[page.id] = withPreservedSize(existingNodes[page.id], world.x - parentOrigin.x, world.y - parentOrigin.y);
  }

  // 写前按需固化：父场景自身 + 同容器（及目标恢复页面）未固化兄弟，防止解散后兄弟重排错乱（R5）
  freezeUnplacedScopeNodes({
    model: beforeModel,
    canvas: beforeCanvas,
    existingNodes,
    scopeParents,
    excludeIds: new Set([id, ...sceneIds, ...pageIds]),
    beforeNodes,
    afterNodes,
  });

  const hasLayoutPatch = Object.keys(afterNodes).length > 0;
  return runAtomicDualWrite(patchDocument, hasLayoutPatch, async () => {
    let result;
    try {
      result = await patchDocument(
        'canvas',
        {
          op: 'dissolveGroup',
          id,
          ...(restoreSceneParents.length ? { sceneParents: restoreSceneParents } : {}),
        },
        data.etags?.canvas,
        hasLayoutPatch ? { deferRefresh: true } : undefined,
      );
    } catch {
      return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法解散分组，请检查画板服务连接。' }] } };
    }
    if (!result?.ok) return { ok: false, result };

    const layoutOutcome = await commitLayoutOrRollback({
      afterPatch: afterNodes,
      beforePatch: beforeNodes,
      initialLayoutEtag: data.etags?.layout,
      getLayoutEtag,
      rollbackBody: {
        op: 'addGroup',
        group: groupItem,
        index: groupIndex,
        ...(sceneIds.length ? { sceneIds } : {}),
        ...(pageIds.length ? { pageIds } : {}),
      },
      canvasEtag: result.etag ?? null,
      patchDocument,
      failureMessage: '同步解散画板坐标失败',
    });
    if (!layoutOutcome.ok) return layoutOutcome;
    clearSessionOriginParents(id);
    return {
      ok: true,
      result,
      layoutWarning: null,
      entry: {
        kind: 'dissolveGroup',
        group: { index: groupIndex, item: groupItem },
        sceneIds,
        pageIds,
        ...(restoreSceneParents.length ? { afterSceneParents: restoreSceneParents } : {}),
        layout: layoutOutcome.layoutDiff,
        order,
      },
    };
  });
}

/**
 * 批量变更画板的分组归属（拖入/拖出 Section），保持目标世界坐标不变并自动外扩目标 Section。
 * `moves`: `[{ id, parent, world: { x, y } }]`（`parent` 为 null 表示未分组）。
 */
export async function executeReparentScenes({ data, patchDocument, moves, getLayoutEtag, order }) {
  if (!Array.isArray(moves) || !moves.length) return { ok: true, entry: null };
  const beforeCanvas = structuredClone(data.canvas);
  const beforeLayout = structuredClone(data.layout);
  const existingNodes = beforeLayout?.nodes ?? {};
  const devices = data.devices ?? {};
  const beforeModel = createSceneModel(data.view ?? beforeCanvas, beforeLayout, devices);
  const sceneById = new Map((beforeCanvas.scenes ?? []).map(item => [item.id, item]));

  const beforeItems = [];
  const afterItems = [];
  const affectedSections = new Map();
  const scopeParents = new Set();
  const groupsById = new Map((beforeCanvas.groups ?? []).map(item => [item?.id, item]));
  const pageIdSet = new Set((beforeCanvas.pages ?? []).map(item => item?.id).filter(Boolean));
  for (const move of moves) {
    const scene = sceneById.get(move.id);
    if (!scene) continue;
    const prevParent = scene.parent ?? null;
    const nextParent = move.parent ?? null;
    beforeItems.push({ id: move.id, parent: prevParent });
    afterItems.push({ id: move.id, parent: nextParent });
    scopeParents.add(prevParent);
    scopeParents.add(nextParent);
    const prevGroup = prevParent ? groupsById.get(prevParent) : null;
    const nextGroup = nextParent ? groupsById.get(nextParent) : null;
    if (prevGroup?.kind === 'section') scopeParents.add(prevGroup.parent ?? null);
    if (nextGroup?.kind === 'section') scopeParents.add(nextGroup.parent ?? null);
    if (nextParent) {
      const list = affectedSections.get(nextParent) ?? [];
      list.push(move);
      affectedSections.set(nextParent, list);
    }
  }
  if (!afterItems.length) return { ok: true, entry: null };
  const { originGroupUpdates, pendingOriginOps } = planReparentOriginUpdates({
    moves, sceneById, groupsById, pageIdSet, same,
  });

  const beforeNodes = {};
  const afterNodes = {};

  // 先对目标 Section 计算是否需要外扩（含即将移入的画板）。
  const sectionOrigins = new Map();
  for (const [sectionId, incoming] of affectedSections.entries()) {
    const section = beforeModel.sections?.get(sectionId);
    if (!section?.frame) continue;
    const incomingBoards = incoming
      .map(move => {
        const board = beforeModel.boards.get(move.id);
        return board ? { ...board, x: move.world.x, y: move.world.y } : null;
      })
      .filter(Boolean);
    const movingIds = new Set(incoming.map(move => move.id));
    const existingBoards = collectSectionBoards(beforeModel, sectionId).filter(b => !movingIds.has(b.id));
    const allBoards = [...existingBoards, ...incomingBoards];
    const content = sectionContentBounds(allBoards);
    const currentFrame = section.frame;
    const left = Math.min(currentFrame.x, content.x);
    const top = Math.min(currentFrame.y, content.y);
    const right = Math.max(currentFrame.x + currentFrame.w, content.x + content.w);
    const bottom = Math.max(currentFrame.y + currentFrame.h, content.y + content.h);
    const nextFrame = { x: left, y: top, w: right - left, h: bottom - top };
    const plan = planSectionLayoutNodes({
      section,
      nextFrame,
      directChildren: collectDirectChildren(beforeModel, sectionId),
      existingNodes,
      parentOrigin: sectionParentOrigin(beforeModel, section),
    });
    for (const item of plan) {
      beforeNodes[item.id] = item.before;
      afterNodes[item.id] = item.after;
    }
    sectionOrigins.set(sectionId, { x: Math.round(nextFrame.x), y: Math.round(nextFrame.y) });
  }

  // 按目标父容器（外扩后 Section / 父场景 / Page / 顶层原点）写入局部坐标，拖入拖出均不产生坐标漂移。
  for (const move of moves) {
    let origin = { x: 0, y: 0 };
    if (move.parent) {
      const targetParent = sectionOrigins.get(move.parent)
        ?? beforeModel.sections?.get(move.parent)
        ?? beforeModel.groups?.get(move.parent)
        ?? beforeModel.pages?.get(move.parent);
      if (targetParent) origin = { x: targetParent.x ?? 0, y: targetParent.y ?? 0 };
    }
    beforeNodes[move.id] = nodeRectOf(existingNodes[move.id]);
    afterNodes[move.id] = withPreservedSize(existingNodes[move.id], move.world.x - origin.x, move.world.y - origin.y);
  }

  // 写前按需固化：来源与目标容器（及所属父场景）中尚未落盘的节点
  freezeUnplacedScopeNodes({
    model: beforeModel,
    canvas: beforeCanvas,
    existingNodes,
    scopeParents,
    excludeIds: new Set(Object.keys(afterNodes)),
    beforeNodes,
    afterNodes,
  });

  const hasLayoutPatch = Object.keys(afterNodes).length > 0;
  const hasDeferred = hasLayoutPatch || originGroupUpdates.length > 0;
  return runAtomicDualWrite(patchDocument, hasDeferred, async () => {
    let result;
    try {
      result = await patchDocument(
        'canvas',
        { op: 'reparentScenes', items: afterItems },
        data.etags?.canvas,
        hasDeferred ? { deferRefresh: true } : undefined,
      );
    } catch {
      return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法更新画板分组归属，请检查画板服务连接。' }] } };
    }
    if (!result?.ok) return { ok: false, result };

    let latestCanvasEtag = result.etag ?? null;
    let appliedRollbacks = [{ op: 'reparentScenes', items: beforeItems }];
    if (originGroupUpdates.length > 0) {
      const originOutcome = await runExtraCanvasSteps({
        steps: originGroupUpdates.map(update => ({
          body: { op: 'updateGroup', id: update.id, changes: { [ORIGIN_PARENTS_FIELD]: update.after } },
          rollbackBody: { op: 'updateGroup', id: update.id, changes: { [ORIGIN_PARENTS_FIELD]: update.before } },
        })),
        initialCanvasEtag: latestCanvasEtag,
        fallbackCanvasEtag: data.etags?.canvas,
        appliedRollbacks,
        patchDocument,
        networkErrorPrefix: '同步分组原归属失败',
        rollbackTargetLabel: '分组改动',
      });
      if (!originOutcome.ok) return originOutcome;
      latestCanvasEtag = originOutcome.canvasEtag;
      appliedRollbacks = originOutcome.rollbacks;
    }

    const layoutOutcome = await commitLayoutOrRollback({
      afterPatch: afterNodes,
      beforePatch: beforeNodes,
      initialLayoutEtag: data.etags?.layout,
      getLayoutEtag,
      rollbackBodies: [...appliedRollbacks].reverse(),
      canvasEtag: latestCanvasEtag,
      patchDocument,
      failureMessage: '同步画板分组坐标失败',
    });
    if (!layoutOutcome.ok) return layoutOutcome;
    for (const op of pendingOriginOps) {
      deleteSessionOriginParent(op.groupId, op.sceneId);
    }
    return {
      ok: true,
      result,
      layoutWarning: null,
      entry: {
        kind: 'reparentScenes',
        beforeItems,
        afterItems,
        ...(originGroupUpdates.length ? { originGroupUpdates } : {}),
        layout: layoutOutcome.layoutDiff,
        order,
      },
    };
  });
}

/**
 * 规划分组历史条目的撤销/重做补丁，并执行陈旧性校验。
 */
export function planSectionRestore(entry, data, redo = false) {
  const groups = data.canvas?.groups ?? [];
  const groupIds = new Set(groups.map(item => item?.id).filter(Boolean));
  const nodes = data.layout?.nodes ?? {};
  if (!checkLayoutBaseline(entry.layout, nodes, redo)) return { ok: false, reason: 'stale' };
  const layoutNodes = layoutPatchForDirection(entry.layout, redo);

  if (entry.kind === 'addGroup') {
    const id = entry.group?.id;
    if (!id) return { ok: false, reason: 'missing' };
    const redoBody = {
      op: 'addGroup',
      group: entry.group,
      ...(entry.sceneIds?.length ? { sceneIds: entry.sceneIds } : {}),
    };
    const undoBody = {
      op: 'dissolveGroup',
      id,
      ...(entry.beforeSceneParents?.length ? { sceneParents: entry.beforeSceneParents } : {}),
    };
    if (redo) {
      if (groupIds.has(id)) return { ok: false, reason: 'stale' };
      return { ok: true, canvasBody: redoBody, rollbackCanvasBody: undoBody, layoutNodes };
    }
    const existing = groups.find(item => item?.id === id);
    if (!existing || !same(existing, entry.group)) return { ok: false, reason: 'stale' };
    return { ok: true, canvasBody: undoBody, rollbackCanvasBody: redoBody, layoutNodes };
  }

  if (entry.kind === 'updateGroup') {
    const current = groups.find(item => item?.id === entry.id);
    const expected = redo ? entry.before : entry.after;
    if (!current || Object.entries(expected ?? {}).some(([key, val]) => !same(val, current[key] ?? null))) {
      return { ok: false, reason: 'stale' };
    }
    return {
      ok: true,
      canvasBody: { op: 'updateGroup', id: entry.id, changes: redo ? entry.after : entry.before },
      layoutNodes: null,
    };
  }

  if (entry.kind === 'deleteGroup') {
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

  if (entry.kind === 'dissolveGroup') {
    const id = entry.group?.item?.id;
    if (!id) return { ok: false, reason: 'missing' };
    const redoBody = {
      op: 'dissolveGroup',
      id,
      ...(entry.afterSceneParents?.length ? { sceneParents: entry.afterSceneParents } : {}),
    };
    const undoBody = {
      op: 'addGroup',
      group: entry.group.item,
      index: entry.group.index,
      ...(entry.sceneIds?.length ? { sceneIds: entry.sceneIds } : {}),
      ...(entry.pageIds?.length ? { pageIds: entry.pageIds } : {}),
    };
    if (redo) {
      if (!groupIds.has(id)) return { ok: false, reason: 'stale' };
      return { ok: true, canvasBody: redoBody, rollbackCanvasBody: undoBody, layoutNodes };
    }
    if (groupIds.has(id)) return { ok: false, reason: 'stale' };
    return { ok: true, canvasBody: undoBody, rollbackCanvasBody: redoBody, layoutNodes };
  }

  if (entry.kind === 'reparentScenes') {
    const scenesById = new Map((data.canvas?.scenes ?? []).map(item => [item?.id, item]));
    const expectedItems = redo ? entry.beforeItems : entry.afterItems;
    for (const item of expectedItems ?? []) {
      const current = scenesById.get(item.id);
      if (!current || (current.parent ?? null) !== (item.parent ?? null)) {
        return { ok: false, reason: 'stale' };
      }
    }
    const groupsById = new Map(groups.map(item => [item?.id, item]));
    const extraCanvasBodies = [];
    for (const update of entry.originGroupUpdates ?? []) {
      const currentGroup = groupsById.get(update.id);
      const expectedOrigin = redo ? update.before : update.after;
      if (!currentGroup || !same(currentGroup[ORIGIN_PARENTS_FIELD] ?? null, expectedOrigin)) {
        return { ok: false, reason: 'stale' };
      }
      extraCanvasBodies.push({
        body: {
          op: 'updateGroup',
          id: update.id,
          changes: { [ORIGIN_PARENTS_FIELD]: redo ? update.after : update.before },
        },
        rollbackBody: {
          op: 'updateGroup',
          id: update.id,
          changes: { [ORIGIN_PARENTS_FIELD]: redo ? update.before : update.after },
        },
      });
    }
    const redoBody = { op: 'reparentScenes', items: entry.afterItems };
    const undoBody = { op: 'reparentScenes', items: entry.beforeItems };
    return {
      ok: true,
      canvasBody: redo ? redoBody : undoBody,
      rollbackCanvasBody: redo ? undoBody : redoBody,
      ...(extraCanvasBodies.length ? { extraCanvasBodies } : {}),
      layoutNodes,
    };
  }

  return { ok: false, reason: 'missing' };
}
