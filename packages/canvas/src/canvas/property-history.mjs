import { computeLayoutAvoidance } from './board-avoidance.mjs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export const targetOf = (canvas, target) => {
  if (!target) return null;
  return target.scene
    ? canvas.scenes?.find(item => item.id === target.scene)
    : canvas.links?.find(item => item.id === target.link);
};

const coordinateOf = node => (node && Number.isFinite(node.x) && Number.isFinite(node.y)
  ? { x: node.x, y: node.y }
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
  if (entry.kind === 'batchUpdate') {
    return (entry.items ?? []).map(item => item.id).filter(Boolean);
  }
  if (entry.kind === 'deleteScenes') {
    return redo ? [] : (entry.scenes ?? []).map(item => item?.item?.id).filter(Boolean);
  }
  return entry.target?.scene ? [entry.target.scene] : [];
}

/**
 * 校验并规划属性面板修改的撤销/重做补丁，同步还原 canvas.json 与避让/删除产生的 layout.json 变更。
 */
export function planPropertyRestore(entry, data, redo = false) {
  if (!entry) return { ok: false, reason: 'missing' };

  if (entry.layout) {
    const expectedLayout = redo ? entry.layout.before : entry.layout.after;
    const nodes = data.layout?.nodes ?? {};
    for (const [id, expectedPoint] of Object.entries(expectedLayout)) {
      if (!same(coordinateOf(nodes[id]), expectedPoint)) return { ok: false, reason: 'stale' };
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
      scenes.push({ scene: item.id, changes });
    }
    return { ok: true, canvasBody: { scenes }, layoutNodes };
  }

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
    const currentDefaults = data.canvas?.defaults ?? {};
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
    const nextDefaults = { ...(redo ? entry.defaults.after : entry.defaults.before) };
    if (Object.hasOwn(nextDefaults, 'device')) {
      nextDefaults.device = deviceRestoreDiff(nextDefaults.device, data.canvas?.defaults?.device);
    }
    canvasBody.defaults = nextDefaults;
  }

  if (entry.target) {
    const changes = { ...(redo ? entry.after : entry.before) };
    if (Object.hasOwn(changes, 'device')) {
      changes.device = deviceRestoreDiff(changes.device, currentTarget.device);
    }
    if (Object.hasOwn(changes, 'context')) {
      changes.context = contextRestoreDiff(changes.context, currentTarget.context);
    }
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

async function commitLayoutPatch(nodesPatch, beforePatch, layoutEtag, patchDocument, message) {
  let layoutDiff = null;
  let layoutWarning = null;
  if (Object.keys(nodesPatch).length > 0) {
    try {
      const layoutResult = await patchDocument('layout', { nodes: nodesPatch }, layoutEtag);
      if (layoutResult?.ok) layoutDiff = { before: beforePatch, after: nodesPatch };
      else layoutWarning = layoutResult;
    } catch {
      layoutWarning = { ok: false, diagnostics: [{ level: 'error', message }] };
    }
  }
  return { layoutDiff, layoutWarning };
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
  base = {},
  order,
  avoidanceOptions,
}) {
  const beforeCanvas = structuredClone(data.canvas);
  const beforeLayout = structuredClone(data.layout);
  const layoutEtag = data.etags?.layout;
  const beforeDefaults = defaultsPatch
    ? Object.fromEntries(Object.keys(defaultsPatch).map(key => [key, beforeCanvas.defaults?.[key] ?? null]))
    : null;
  const baseTargetItem = target ? (base.item ?? targetOf(beforeCanvas, target) ?? {}) : null;
  const beforeTarget = target && changes
    ? Object.fromEntries(Object.keys(changes).map(key => [key, baseTargetItem[key] ?? null]))
    : null;

  const body = {
    ...(defaultsPatch && { defaults: defaultsPatch }),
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

  const afterDefaults = defaultsPatch
    ? Object.fromEntries(Object.keys(defaultsPatch).map(key => [key, result.data.defaults?.[key] ?? null]))
    : null;
  const savedTarget = target ? targetOf(result.data, target) : null;
  const afterTarget = target && changes
    ? Object.fromEntries(Object.keys(changes).map(key => [key, savedTarget?.[key] ?? null]))
    : null;

  const avoidance = computeLayoutAvoidance({
    beforeCanvas,
    afterCanvas: result.data,
    layout: beforeLayout,
    devices: data.devices,
    options: avoidanceOptions,
  });

  const { layoutDiff, layoutWarning } = await commitLayoutPatch(
    avoidance.after,
    avoidance.before,
    layoutEtag,
    patchDocument,
    '无法保存相邻画板避让位置。',
  );

  const changed = Boolean(
    (defaultsPatch && !same(beforeDefaults, afterDefaults)) ||
    (target && changes && !same(beforeTarget, afterTarget)) ||
    layoutDiff
  );

  const entry = changed
    ? {
        target,
        defaults: defaultsPatch ? { before: beforeDefaults, after: afterDefaults } : null,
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

  const { layoutDiff, layoutWarning } = await commitLayoutPatch(
    avoidance.after,
    avoidance.before,
    layoutEtag,
    patchDocument,
    '无法保存相邻画板避让位置。',
  );

  const entry = items.length > 0 || layoutDiff
    ? { kind: 'batchUpdate', items, layout: layoutDiff, order }
    : null;

  return { ok: true, result, entry, layoutWarning };
}

/**
 * 批量删除多个画板并清理其关联连线与显式布局坐标，生成可一步完整撤销的记录。
 */
export async function executeBatchDelete({ data, patchDocument, ids, order }) {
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
 * 一步还原属性修改及连带发生的局部避让位移。
 */
export async function executePropertyRestore({ entry, data, patchDocument, redo = false }) {
  const plan = planPropertyRestore(entry, data, redo);
  if (!plan.ok) return plan;

  const canvasEtag = data.etags?.canvas;
  const layoutEtag = data.etags?.layout;
  let canvasResult;
  try {
    canvasResult = await patchDocument('canvas', plan.canvasBody, canvasEtag);
  } catch {
    return {
      ok: false,
      reason: 'network',
      result: { ok: false, diagnostics: [{ level: 'error', message: '无法保存画板属性，请检查画板服务连接。' }] },
    };
  }
  if (!canvasResult?.ok) return { ok: false, reason: 'write', result: canvasResult };

  if (plan.layoutNodes) {
    let layoutResult;
    try {
      layoutResult = await patchDocument('layout', { nodes: plan.layoutNodes }, layoutEtag);
    } catch {
      return {
        ok: false,
        reason: 'network',
        partial: true,
        result: { ok: false, diagnostics: [{ level: 'error', message: '无法还原相邻画板位置，请检查画板服务连接。' }] },
      };
    }
    if (!layoutResult?.ok) return { ok: false, reason: 'write', partial: true, result: layoutResult };
  }

  return { ok: true };
}
