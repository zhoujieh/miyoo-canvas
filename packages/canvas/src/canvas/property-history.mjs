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

/**
 * 校验并规划属性面板修改的撤销/重做补丁，同步还原 canvas.json 与避让产生的 layout.json 位移。
 */
export function planPropertyRestore(entry, data, redo = false) {
  if (!entry) return { ok: false, reason: 'missing' };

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

  if (entry.layout) {
    const expectedLayout = redo ? entry.layout.before : entry.layout.after;
    const nodes = data.layout?.nodes ?? {};
    for (const [id, expectedPoint] of Object.entries(expectedLayout)) {
      if (!same(coordinateOf(nodes[id]), expectedPoint)) return { ok: false, reason: 'stale' };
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

  const layoutNodes = entry.layout ? (redo ? entry.layout.after : entry.layout.before) : null;
  return { ok: true, canvasBody, layoutNodes };
}

export function commitPropertyHistory(history, entry, redo, undoneOrder) {
  const { past, future } = history;
  if (redo === undefined) return { past: [...past, entry], future: [] };
  return redo
    ? { past: [...past, entry], future: future.slice(0, -1) }
    : { past: past.slice(0, -1), future: [...future, { ...entry, undone: undoneOrder }] };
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

  let layoutDiff = null;
  let layoutWarning = null;
  if (avoidance.movedIds.length > 0) {
    try {
      const layoutResult = await patchDocument('layout', { nodes: avoidance.after }, layoutEtag);
      if (layoutResult?.ok) layoutDiff = { before: avoidance.before, after: avoidance.after };
      else layoutWarning = layoutResult;
    } catch {
      layoutWarning = { ok: false, diagnostics: [{ level: 'error', message: '无法保存相邻画板避让位置。' }] };
    }
  }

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
