/**
 * 两步文档写盘（canvas + layout）的 etag 获取、409 自动重试与失败自动回滚辅助模块。
 */

const DEFAULT_MAX_LAYOUT_RETRIES = 2;
const DEFAULT_MAX_ROLLBACK_RETRIES = 1;

export async function resolveLatestEtag({
  getEtag = null,
  patchDocument = null,
  name,
  fallback = null,
  preferFetch = false,
} = {}) {
  if (preferFetch && typeof patchDocument?.fetchLatestEtag === 'function') {
    const fetched = await patchDocument.fetchLatestEtag(name).catch(() => null);
    if (fetched) return fetched;
  }
  const fromGetter = typeof getEtag === 'function' ? getEtag() : null;
  if (fromGetter) return fromGetter;
  if (typeof patchDocument?.getLatestEtag === 'function') {
    const cached = patchDocument.getLatestEtag(name);
    if (cached) return cached;
  }
  if (!preferFetch && typeof patchDocument?.fetchLatestEtag === 'function') {
    const fetched = await patchDocument.fetchLatestEtag(name).catch(() => null);
    if (fetched) return fetched;
  }
  return fallback ?? null;
}

/**
 * 提交 layout.nodes 补丁：
 * - 自动读取最新 layout etag（不再依赖旧闭包）；
 * - 遇 409 / etag 过期时自动拉取最新 layout etag 有限次重试，避免死循环。
 */
export async function commitLayoutWithRetry({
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
export async function rollbackCanvasPatch({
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
 * 执行两步写盘的第 2 步 layout 写入；若 409 重试后仍失败或断网，自动回滚第 1 步 canvas 并返回明确错误提示。
 */
export async function commitLayoutOrRollback({
  afterPatch,
  beforePatch = null,
  initialLayoutEtag = null,
  getLayoutEtag = null,
  rollbackBody = null,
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

  const rollbackOutcome = await rollbackCanvasPatch({
    rollbackBody,
    initialCanvasEtag: canvasEtag,
    getCanvasEtag,
    patchDocument,
  });

  const baseReason = layoutOutcome.result?.status === 409
    ? `${failureMessage}（布局文件版本冲突）`
    : (layoutOutcome.result?.diagnostics?.find(item => item?.level === 'error')?.message ?? failureMessage);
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
