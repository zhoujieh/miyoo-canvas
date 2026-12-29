// @ts-check
export function normalizeElementPoint(/** @type {any} */ rect, /** @type {any} */ device) {
  if (!rect || !device || !(device.w > 0) || !(device.h > 0)) return null;
  if (![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite)) return null;
  return {
    x: Math.max(0, Math.min(1, (rect.x + rect.w / 2) / device.w)),
    y: Math.max(0, Math.min(1, (rect.y + rect.h / 2) / device.h)),
  };
}

export function buildStyleDiffChanges(/** @type {any} */ beforeDraft, /** @type {any} */ afterDraft) {
  const afterChanges = Array.isArray(afterDraft?.changes) ? afterDraft.changes : [];
  const beforeChanges = Array.isArray(beforeDraft?.changes) ? beforeDraft.changes : [];
  const beforeByProp = new Map(beforeChanges.map((/** @type {any} */ change) => [change.prop, change]));
  const afterByProp = new Map(afterChanges.map((/** @type {any} */ change) => [change.prop, change]));
  // 不把同一元素上未编辑的旧属性随其它属性一起回写。
  const result = afterChanges.filter((/** @type {any} */ change) => {
    const prev = beforeByProp.get(change.prop);
    return !prev || prev.after !== change.after ||
      (prev.token?.reference ?? prev.token) !== (change.token?.reference ?? change.token);
  }).map((/** @type {any} */ change) => ({
    prop: change.prop,
    label: change.label ?? change.prop,
    before: change.before ?? null,
    after: change.after ?? null,
    token: change.token?.reference ?? change.token ?? null,
  }));

  for (const prev of beforeChanges) {
    if (!afterByProp.has(prev.prop)) {
      result.push({
        prop: prev.prop,
        label: prev.label ?? prev.prop,
        before: prev.before ?? null,
        after: prev.before ?? null,
        token: null,
      });
    }
  }
  return result;
}

export function isAwaitingVerifyItem(/** @type {any} */ item) {
  if (!item || item.removedFromSource || item.legacyResolved) return false;
  if (item.unifiedState) return item.unifiedState === 'awaiting_verify';
  return (item.status === 'done' || item.status === 'replied')
    && !item.hasUnverifiedFollowUp
    && (item.revision ?? 1) <= (item.deliveredRevision ?? 0);
}

/**
 * 追踪修改单各条目进入「待验证（done / replied）」的状态迁移：
 * - 初次加载（loaded 为 false 或首次建立基线）仅记录当前基线，绝不触发刷新；
 * - 此后任意条目从非待验证态新变为待验证时，返回对应条目列表。
 */
export function createDoneItemTracker() {
  let initialized = false;
  let prevDoneById = new Map();

  return function collectNewlyDoneItems(/** @type {any} */ { loaded = true, items = [] } = {}) {
    if (!loaded) return [];
    const nextDoneById = new Map();
    const newlyDoneItems = [];
    for (const item of items) {
      if (!item?.id) continue;
      const doneNow = isAwaitingVerifyItem(item);
      nextDoneById.set(item.id, doneNow);
      if (initialized && doneNow && !prevDoneById.get(item.id)) {
        newlyDoneItems.push(item);
      }
    }
    initialized = true;
    prevDoneById = nextDoneById;
    return newlyDoneItems;
  };
}

/**
 * 追踪修改单各条目进入「待验证（done）」的状态迁移：
 * - 初次加载（loaded 为 false 或首次建立基线）仅记录当前基线，绝不触发刷新；
 * - 此后任意条目从非待验证态（如 pending/notified/acked/queued/processing 或待返修）新变为待验证时，返回对应 sceneId。
 */
export function createDoneSceneTracker() {
  const trackItems = createDoneItemTracker();

  return function collectNewlyDoneScenes(/** @type {any} */ { loaded = true, items = [] } = {}) {
    const newlyDoneItems = trackItems({ loaded, items });
    const newlyDoneScenes = new Set();
    for (const item of newlyDoneItems) {
      if (item.sceneId) newlyDoneScenes.add(item.sceneId);
      for (const sId of item.affectedScenes ?? []) newlyDoneScenes.add(sId);
    }
    return [...newlyDoneScenes];
  };
}

/**
 * 按 sceneId 合并防抖刷新调度器（默认 300ms）：
 * 同一画板短时间内收到多条完成回执只触发一次刷新，不同画板互不干扰。
 */
export function createDebouncedSceneRefresher(/** @type {any} */ onRefreshScene, delayMs = 300) {
  const timers = new Map();
  return {
    schedule(/** @type {any} */ sceneId) {
      if (!sceneId || typeof onRefreshScene !== 'function') return;
      if (timers.has(sceneId)) clearTimeout(timers.get(sceneId));
      const timer = setTimeout(() => {
        timers.delete(sceneId);
        void onRefreshScene(sceneId);
      }, delayMs);
      timers.set(sceneId, timer);
    },
    cancel(/** @type {any} */ sceneId) {
      if (!sceneId) return;
      const timer = timers.get(sceneId);
      if (timer !== undefined) {
        clearTimeout(timer);
        timers.delete(sceneId);
      }
    },
    clear() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
