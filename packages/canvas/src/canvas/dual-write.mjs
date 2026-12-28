// @ts-check
/**
 * 两步文档写盘（canvas + layout）的 etag 获取、409 自动重试与失败自动回滚辅助模块。
 */

const DEFAULT_MAX_LAYOUT_RETRIES = 2;
const DEFAULT_MAX_ROLLBACK_RETRIES = 1;

/**
 * 在两步写盘（canvas + layout）期间暂缓中间刷新，待全部写入完成后合并为单次刷新，避免暴露未落位的半提交态。
 */
export function withDeferredDualWrite(/** @type {any} */ patchDocument, /** @type {any} */ hasDualWrite, /** @type {any} */ fn) {
  return hasDualWrite && typeof patchDocument?.withDeferredRefresh === 'function'
    ? patchDocument.withDeferredRefresh(fn)
    : fn();
}

export async function resolveLatestEtag(/** @type {any} */ {
  getEtag = null,
  patchDocument = null,
  name,
  fallback = null,
  preferFetch = false,
} = {}) {
  if (preferFetch && typeof patchDocument?.fetchLatestEtag === 'function') {
    const fetched = await patchDocument.fetchLatestEtag(name).then((/** @type {any} */ v) => v, () => null);
    if (fetched) return fetched;
  }
  if (typeof patchDocument?.getLatestEtag === 'function') {
    const cached = patchDocument.getLatestEtag(name);
    if (cached) return cached;
  }
  const fromGetter = typeof getEtag === 'function' ? getEtag() : null;
  if (fromGetter) return fromGetter;
  if (!preferFetch && typeof patchDocument?.fetchLatestEtag === 'function') {
    const fetched = await patchDocument.fetchLatestEtag(name).then((/** @type {any} */ v) => v, () => null);
    if (fetched) return fetched;
  }
  return fallback ?? null;
}

/**
 * 提交 layout.nodes 补丁：
 * - 自动读取最新 layout etag（不再依赖旧闭包）；
 * - 遇 409 / etag 过期时自动拉取最新 layout etag 有限次重试，避免死循环。
 */
export async function commitLayoutWithRetry(/** @type {any} */ {
  afterPatch,
  beforePatch = null,
  initialEtag = null,
  getLayoutEtag = null,
  patchDocument,
  failureMessage = '保存布局失败。',
  maxRetries = DEFAULT_MAX_LAYOUT_RETRIES,
}) {
  if (!afterPatch || !Object.keys(afterPatch).length) {
    return { ok: true, layoutDiff: null, result: null, reason: null };
  }
  let etag = await resolveLatestEtag({
    getEtag: getLayoutEtag,
    patchDocument,
    name: 'layout',
    fallback: initialEtag,
  });
  let lastResult = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await patchDocument('layout', { nodes: afterPatch }, etag);
      if (res?.ok) {
        return {
          ok: true,
          layoutDiff: beforePatch ? { before: beforePatch, after: afterPatch } : null,
          result: res,
          reason: null,
        };
      }
      lastResult = res ?? { ok: false, diagnostics: [{ level: 'error', message: failureMessage }] };
      if (res?.status !== 409 || attempt >= maxRetries) {
        return { ok: false, layoutDiff: null, result: lastResult, reason: 'write' };
      }
      let nextEtag = typeof res.etag === 'string' && res.etag ? res.etag : null;
      if (!nextEtag || nextEtag === etag) {
        nextEtag = await resolveLatestEtag({
          getEtag: getLayoutEtag,
          patchDocument,
          name: 'layout',
          fallback: null,
          preferFetch: true,
        });
      }
      if (!nextEtag || nextEtag === etag) {
        return { ok: false, layoutDiff: null, result: lastResult, reason: 'write' };
      }
      etag = nextEtag;
    } catch {
      return {
        ok: false,
        layoutDiff: null,
        result: { ok: false, diagnostics: [{ level: 'error', message: failureMessage }] },
        reason: 'network',
      };
    }
  }
  return { ok: false, layoutDiff: null, result: lastResult, reason: 'write' };
}

/**
 * 第 2 步 layout 写入失败后回滚第 1 步 canvas 改动（拉取最新 canvas etag，遇 409 最多重试 1 次）。
 */
export async function rollbackCanvasPatch(/** @type {any} */ {
  rollbackBody,
  initialCanvasEtag = null,
  getCanvasEtag = null,
  patchDocument,
  maxRetries = DEFAULT_MAX_ROLLBACK_RETRIES,
}) {
  if (!rollbackBody) return { ok: false, skipped: true };
  let etag = (typeof initialCanvasEtag === 'string' && initialCanvasEtag)
    ? initialCanvasEtag
    : await resolveLatestEtag({
        getEtag: getCanvasEtag,
        patchDocument,
        name: 'canvas',
        preferFetch: true,
      });

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await patchDocument('canvas', rollbackBody, etag);
      if (res?.ok) return { ok: true, result: res };
      if (res?.status !== 409 || attempt >= maxRetries) {
        return { ok: false, result: res };
      }
      let nextEtag = typeof res.etag === 'string' && res.etag ? res.etag : null;
      if (!nextEtag || nextEtag === etag) {
        nextEtag = await resolveLatestEtag({
          getEtag: getCanvasEtag,
          patchDocument,
          name: 'canvas',
          preferFetch: true,
        });
      }
      if (!nextEtag || nextEtag === etag) return { ok: false, result: res };
      etag = nextEtag;
    } catch {
      return { ok: false, result: null };
    }
  }
  return { ok: false, result: null };
}

/**
 * 按顺序回滚多步 canvas 改动（用于 reparentScenes + x-origin-parents 等组合写盘），
 * 每步串联最新 etag 并返回是否全部回滚成功。
 */
export async function rollbackCanvasSequence(/** @type {any} */ {
  rollbackBodies = [],
  initialCanvasEtag = null,
  getCanvasEtag = null,
  patchDocument,
  maxRetries = DEFAULT_MAX_ROLLBACK_RETRIES,
}) {
  const steps = (rollbackBodies ?? []).filter(Boolean);
  if (!steps.length) return { ok: false, skipped: true };
  let etag = initialCanvasEtag;
  let allOk = true;
  let lastResult = null;
  for (const rollbackBody of steps) {
    const outcome = await rollbackCanvasPatch({
      rollbackBody,
      initialCanvasEtag: etag,
      getCanvasEtag,
      patchDocument,
      maxRetries,
    });
    if (!outcome.ok) allOk = false;
    if (outcome.result?.etag) etag = outcome.result.etag;
    lastResult = outcome.result ?? lastResult;
  }
  return { ok: allOk, result: lastResult };
}

/**
 * 顺序执行附加 canvas 写盘步骤（如 reparentScenes 后同步更新 x-origin-parents）；
 * 任一步失败时按逆序回滚已生效的 canvas 步骤。
 */
export async function runExtraCanvasSteps(/** @type {any} */ {
  steps = [],
  initialCanvasEtag = null,
  fallbackCanvasEtag = null,
  appliedRollbacks = [],
  patchDocument,
  networkErrorPrefix = '无法更新分组原归属',
  rollbackTargetLabel = '改动',
}) {
  let canvasEtag = initialCanvasEtag;
  const rollbacks = [...appliedRollbacks];
  for (const step of steps) {
    let extraResult;
    try {
      extraResult = await patchDocument('canvas', step.body, canvasEtag ?? fallbackCanvasEtag, { deferRefresh: true });
    } catch {
      const rb = rollbacks.length
        ? await rollbackCanvasSequence({ rollbackBodies: [...rollbacks].reverse(), initialCanvasEtag: canvasEtag, patchDocument })
        : { ok: false };
      return {
        ok: false,
        reason: 'network',
        rolledBack: Boolean(rb.ok),
        partial: !rb.ok,
        canvasEtag,
        rollbacks,
        result: {
          ok: false,
          diagnostics: [{
            level: 'error',
            message: rb.ok
              ? `${networkErrorPrefix}，已自动回滚${rollbackTargetLabel}，请重试。`
              : `${networkErrorPrefix}，且自动回滚失败，请刷新画布核对状态。`,
          }],
        },
      };
    }
    if (!extraResult?.ok) {
      const rb = rollbacks.length
        ? await rollbackCanvasSequence({ rollbackBodies: [...rollbacks].reverse(), initialCanvasEtag: extraResult?.etag ?? canvasEtag, patchDocument })
        : { ok: false };
      return {
        ok: false,
        reason: 'write',
        rolledBack: Boolean(rb.ok),
        partial: !rb.ok,
        canvasEtag: extraResult?.etag ?? canvasEtag,
        rollbacks,
        result: extraResult,
      };
    }
    canvasEtag = extraResult.etag ?? canvasEtag;
    if (step.rollbackBody) rollbacks.push(step.rollbackBody);
  }
  return { ok: true, canvasEtag, rollbacks };
}

/**
 * 执行两步写盘的第 2 步 layout 写入；若 409 重试后仍失败或断网，自动回滚第 1 步（或多步）canvas 并返回明确错误提示。
 */
export async function commitLayoutOrRollback(/** @type {any} */ {
  afterPatch,
  beforePatch = null,
  initialLayoutEtag = null,
  getLayoutEtag = null,
  rollbackBody = null,
  rollbackBodies = null,
  canvasEtag = null,
  getCanvasEtag = null,
  patchDocument,
  failureMessage = '保存布局失败',
  rollbackTargetLabel = '分组改动',
  maxLayoutRetries = DEFAULT_MAX_LAYOUT_RETRIES,
}) {
  const layoutOutcome = await commitLayoutWithRetry({
    afterPatch,
    beforePatch,
    initialEtag: initialLayoutEtag,
    getLayoutEtag,
    patchDocument,
    failureMessage,
    maxRetries: maxLayoutRetries,
  });
  if (layoutOutcome.ok) {
    return { ok: true, layoutDiff: layoutOutcome.layoutDiff, layoutResult: layoutOutcome.result };
  }

  const rollbackOutcome = Array.isArray(rollbackBodies) && rollbackBodies.length > 0
    ? await rollbackCanvasSequence({
        rollbackBodies,
        initialCanvasEtag: canvasEtag,
        getCanvasEtag,
        patchDocument,
      })
    : await rollbackCanvasPatch({
        rollbackBody,
        initialCanvasEtag: canvasEtag,
        getCanvasEtag,
        patchDocument,
      });

  const baseReason = layoutOutcome.result?.status === 409
    ? `${failureMessage}（布局文件版本冲突）`
    : (layoutOutcome.result?.diagnostics?.find((/** @type {any} */ item) => item?.level === 'error')?.message ?? failureMessage);
  const cleanReason = String(baseReason).replace(/[。！!]+$/, '');
  const message = rollbackOutcome.ok
    ? `${cleanReason}，已自动回滚${rollbackTargetLabel}，请重试。`
    : `${cleanReason}，且自动回滚失败，请刷新画布核对状态。`;

  return {
    ok: false,
    reason: layoutOutcome.reason ?? 'write',
    rolledBack: Boolean(rollbackOutcome.ok),
    partial: !rollbackOutcome.ok,
    result: {
      ok: false,
      layoutStatus: layoutOutcome.result?.status ?? null,
      diagnostics: [{ level: 'error', message }],
    },
  };
}
