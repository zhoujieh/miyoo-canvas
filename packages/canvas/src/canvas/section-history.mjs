import { createSceneModel, overviewId } from '../workspace/scene-model.mjs';
import {
  collectDirectChildren,
  collectSectionBoards,
  computeSectionExpandItems,
  nodeRectOf,
  planSectionLayoutNodes,
  sectionContentBounds,
  UNGROUPED_ID,
} from './section-model.mjs';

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

async function commitLayout(afterPatch, beforePatch, layoutEtag, patchDocument, message) {
  if (!Object.keys(afterPatch).length) return { layoutDiff: null, layoutWarning: null };
  try {
    const res = await patchDocument('layout', { nodes: afterPatch }, layoutEtag);
    if (res?.ok) return { layoutDiff: { before: beforePatch, after: afterPatch }, layoutWarning: null };
    return { layoutDiff: null, layoutWarning: res };
  } catch {
    return { layoutDiff: null, layoutWarning: { ok: false, diagnostics: [{ level: 'error', message }] } };
  }
}

function ungroupedOrigin(model) {
  const cap = model.scene(overviewId).captions.find(item => item.id === UNGROUPED_ID);
  return { x: cap?.x ?? 0, y: cap?.y ?? 0 };
}

/**
 * 画板属性（如设备尺寸）改动并完成避让后，自动外扩包含变大画板的显式 Section。
 */
export function mergeSectionAutoExpand({ beforeLayout, afterCanvas, afterNodes, beforeNodes, devices = {} }) {
  const existingNodes = beforeLayout?.nodes ?? {};
  const mergedNodes = { ...existingNodes };
  for (const [id, val] of Object.entries(afterNodes ?? {})) {
    if (val === null) delete mergedNodes[id];
    else mergedNodes[id] = { ...mergedNodes[id], ...val };
  }
  const model = createSceneModel(afterCanvas, { ...beforeLayout, nodes: mergedNodes }, devices);
  const nextAfter = { ...(afterNodes ?? {}) };
  const nextBefore = { ...(beforeNodes ?? {}) };
  for (const section of model.sections?.values() ?? []) {
    const items = computeSectionExpandItems({ section, model, existingNodes: mergedNodes });
    if (!items) continue;
    for (const item of items) {
      if (!Object.hasOwn(nextBefore, item.id)) nextBefore[item.id] = nodeRectOf(existingNodes[item.id]);
      nextAfter[item.id] = item.after;
    }
  }
  return { after: nextAfter, before: nextBefore };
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
  const beforeSceneParents = [];
  const afterNodes = {};
  const beforeNodes = {};

  const targetFrame = {
    x: Math.round(frame.x),
    y: Math.round(frame.y),
    w: Math.round(frame.w),
    h: Math.round(frame.h),
  };
  beforeNodes[group.id] = nodeRectOf(existingNodes[group.id]);
  afterNodes[group.id] = targetFrame;

  for (const id of uniqueSceneIds) {
    const scene = sceneById.get(id);
    const board = model.boards.get(id);
    if (!scene || !board) continue;
    beforeSceneParents.push({ id, parent: scene.parent ?? null });
    beforeNodes[id] = nodeRectOf(existingNodes[id]);
    afterNodes[id] = {
      x: Math.round(board.x - targetFrame.x),
      y: Math.round(board.y - targetFrame.y),
    };
  }

  let result;
  try {
    result = await patchDocument('canvas', {
      op: 'addGroup',
      group,
      ...(uniqueSceneIds.length ? { sceneIds: uniqueSceneIds } : {}),
    }, data.etags?.canvas);
  } catch {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法创建分组，请检查画板服务连接。' }] } };
  }
  if (!result?.ok) return { ok: false, result };

  const layoutEtag = getLayoutEtag?.() ?? data.etags?.layout;
  const { layoutDiff, layoutWarning } = await commitLayout(
    afterNodes, beforeNodes, layoutEtag, patchDocument, '分组已创建，但保存布局失败。',
  );
  return {
    ok: true,
    result,
    layoutWarning,
    entry: {
      kind: 'addGroup',
      group: structuredClone(group),
      sceneIds: uniqueSceneIds,
      beforeSceneParents,
      layout: layoutDiff,
      order,
    },
  };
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

  const beforeNodes = {};
  const afterNodes = {};
  for (const nodeId of [id, ...pageIds, ...sceneIds]) {
    const rect = nodeRectOf(existingNodes[nodeId]);
    if (rect) {
      beforeNodes[nodeId] = rect;
      afterNodes[nodeId] = null;
    }
  }

  let result;
  try {
    result = await patchDocument('canvas', { op: 'deleteGroup', id }, data.etags?.canvas);
  } catch {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法删除分组，请检查画板服务连接。' }] } };
  }
  if (!result?.ok) return { ok: false, result };

  const layoutEtag = getLayoutEtag?.() ?? data.etags?.layout;
  const { layoutDiff, layoutWarning } = await commitLayout(
    afterNodes, beforeNodes, layoutEtag, patchDocument, '分组已删除，但清理布局失败。',
  );
  return {
    ok: true,
    result,
    layoutWarning,
    entry: {
      kind: 'deleteGroup',
      group: { index: groupIndex, item: groupItem },
      pages,
      scenes,
      links,
      variants,
      layout: layoutDiff,
      order,
    },
  };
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

  // 模拟解散后的画布，定位 :ungrouped 容器原点以保持子元素世界坐标不变。
  const simCanvas = structuredClone(data.view ?? beforeCanvas);
  simCanvas.groups = (simCanvas.groups ?? []).filter(item => item?.id !== id);
  for (const page of simCanvas.pages ?? []) if (page.parent === id) delete page.parent;
  for (const scene of simCanvas.scenes ?? []) if (scene.parent === id) delete scene.parent;
  const simNodes = { ...existingNodes };
  delete simNodes[id];
  const simModel = createSceneModel(simCanvas, { ...beforeLayout, nodes: simNodes }, devices);
  const origin = ungroupedOrigin(simModel);

  const beforeNodes = {};
  const afterNodes = {};
  const groupRect = nodeRectOf(existingNodes[id]);
  if (groupRect) {
    beforeNodes[id] = groupRect;
    afterNodes[id] = null;
  }
  for (const childId of [...sceneIds, ...pageIds]) {
    const world = beforeModel.boards.get(childId) ?? beforeModel.pages?.get(childId);
    if (!world) continue;
    beforeNodes[childId] = nodeRectOf(existingNodes[childId]);
    afterNodes[childId] = {
      x: Math.round(world.x - origin.x),
      y: Math.round(world.y - origin.y),
    };
  }

  let result;
  try {
    result = await patchDocument('canvas', { op: 'dissolveGroup', id }, data.etags?.canvas);
  } catch {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法解散分组，请检查画板服务连接。' }] } };
  }
  if (!result?.ok) return { ok: false, result };

  const layoutEtag = getLayoutEtag?.() ?? data.etags?.layout;
  const { layoutDiff, layoutWarning } = await commitLayout(
    afterNodes, beforeNodes, layoutEtag, patchDocument, '分组已解散，但同步画板坐标失败。',
  );
  return {
    ok: true,
    result,
    layoutWarning,
    entry: {
      kind: 'dissolveGroup',
      group: { index: groupIndex, item: groupItem },
      sceneIds,
      pageIds,
      layout: layoutDiff,
      order,
    },
  };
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
  const simCanvas = structuredClone(data.view ?? beforeCanvas);
  const simSceneById = new Map((simCanvas.scenes ?? []).map(item => [item.id, item]));
  const affectedSections = new Map();

  for (const move of moves) {
    const scene = sceneById.get(move.id);
    if (!scene) continue;
    const prevParent = scene.parent ?? null;
    const nextParent = move.parent ?? null;
    beforeItems.push({ id: move.id, parent: prevParent });
    afterItems.push({ id: move.id, parent: nextParent });
    const simScene = simSceneById.get(move.id);
    if (simScene) {
      if (nextParent) simScene.parent = nextParent;
      else delete simScene.parent;
    }
    if (nextParent) {
      const list = affectedSections.get(nextParent) ?? [];
      list.push(move);
      affectedSections.set(nextParent, list);
    }
  }
  if (!afterItems.length) return { ok: true, entry: null };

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
    });
    for (const item of plan) {
      beforeNodes[item.id] = item.before;
      afterNodes[item.id] = item.after;
    }
    sectionOrigins.set(sectionId, { x: Math.round(nextFrame.x), y: Math.round(nextFrame.y) });
  }

  // 若有画板移出到未分组，先模拟目标模型以获取 :ungrouped 原点。
  let looseOrigin = null;
  if (moves.some(move => !move.parent)) {
    const simNodes = { ...existingNodes };
    for (const [id, val] of Object.entries(afterNodes)) simNodes[id] = val;
    const simModel = createSceneModel(simCanvas, { ...beforeLayout, nodes: simNodes }, devices);
    looseOrigin = ungroupedOrigin(simModel);
  }

  for (const move of moves) {
    const origin = move.parent ? (sectionOrigins.get(move.parent) ?? { x: 0, y: 0 }) : looseOrigin;
    beforeNodes[move.id] = nodeRectOf(existingNodes[move.id]);
    afterNodes[move.id] = {
      x: Math.round(move.world.x - origin.x),
      y: Math.round(move.world.y - origin.y),
    };
  }

  let result;
  try {
    result = await patchDocument('canvas', { op: 'reparentScenes', items: afterItems }, data.etags?.canvas);
  } catch {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '无法更新画板分组归属，请检查画板服务连接。' }] } };
  }
  if (!result?.ok) return { ok: false, result };

  const layoutEtag = getLayoutEtag?.() ?? data.etags?.layout;
  const { layoutDiff, layoutWarning } = await commitLayout(
    afterNodes, beforeNodes, layoutEtag, patchDocument, '画板分组已更新，但同步坐标失败。',
  );
  return {
    ok: true,
    result,
    layoutWarning,
    entry: {
      kind: 'reparentScenes',
      beforeItems,
      afterItems,
      layout: layoutDiff,
      order,
    },
  };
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
    if (redo) {
      if (groupIds.has(id)) return { ok: false, reason: 'stale' };
      return {
        ok: true,
        canvasBody: {
          op: 'addGroup',
          group: entry.group,
          ...(entry.sceneIds?.length ? { sceneIds: entry.sceneIds } : {}),
        },
        layoutNodes,
      };
    }
    const existing = groups.find(item => item?.id === id);
    if (!existing || !same(existing, entry.group)) return { ok: false, reason: 'stale' };
    return {
      ok: true,
      canvasBody: {
        op: 'dissolveGroup',
        id,
        ...(entry.beforeSceneParents?.length ? { sceneParents: entry.beforeSceneParents } : {}),
      },
      layoutNodes,
    };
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
    if (redo) {
      const current = groups.find(item => item?.id === id);
      if (!current || !same(current, entry.group.item)) return { ok: false, reason: 'stale' };
      return { ok: true, canvasBody: { op: 'deleteGroup', id }, layoutNodes };
    }
    if (groupIds.has(id)) return { ok: false, reason: 'stale' };
    const sceneIds = new Set((data.canvas?.scenes ?? []).map(item => item?.id).filter(Boolean));
    if ((entry.scenes ?? []).some(saved => sceneIds.has(saved?.item?.id))) return { ok: false, reason: 'stale' };
    return {
      ok: true,
      canvasBody: {
        op: 'restoreGroup',
        group: entry.group,
        ...(entry.pages?.length ? { pages: entry.pages } : {}),
        ...(entry.scenes?.length ? { scenes: entry.scenes } : {}),
        ...(entry.links?.length ? { links: entry.links } : {}),
        ...(entry.variants?.length ? { variants: entry.variants } : {}),
      },
      layoutNodes,
    };
  }

  if (entry.kind === 'dissolveGroup') {
    const id = entry.group?.item?.id;
    if (!id) return { ok: false, reason: 'missing' };
    if (redo) {
      if (!groupIds.has(id)) return { ok: false, reason: 'stale' };
      return { ok: true, canvasBody: { op: 'dissolveGroup', id }, layoutNodes };
    }
    if (groupIds.has(id)) return { ok: false, reason: 'stale' };
    return {
      ok: true,
      canvasBody: {
        op: 'addGroup',
        group: entry.group.item,
        index: entry.group.index,
        ...(entry.sceneIds?.length ? { sceneIds: entry.sceneIds } : {}),
        ...(entry.pageIds?.length ? { pageIds: entry.pageIds } : {}),
      },
      layoutNodes,
    };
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
    return {
      ok: true,
      canvasBody: { op: 'reparentScenes', items: redo ? entry.afterItems : entry.beforeItems },
      layoutNodes,
    };
  }

  return { ok: false, reason: 'missing' };
}
