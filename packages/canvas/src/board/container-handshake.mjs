// @ts-check
import { isAppContainerActive } from '@miyoo/schema/container';

export const DEGRADED_RETRY_DELAY_MS = 180;
export const BLANK_RELOAD_FALLBACK_MS = 50;

export function needsBlankBounceForReload(/** @type {any} */ iframe, /** @type {any} */ targetUrl) {
  if (typeof targetUrl !== 'string' || !targetUrl.includes('#')) return false;
  const currentAttr = typeof iframe?.getAttribute === 'function' ? iframe.getAttribute('src') : null;
  const currentSrc = typeof iframe?.src === 'string' ? iframe.src : '';
  return currentAttr === targetUrl || currentSrc === targetUrl;
}

/**
 * 跨源安全的 iframe 重载控制器：
 * - 当目标 URL 含 #hash 且与当前 iframe.src / src 属性一致时，浏览器会将直接赋值视为同文档 fragment 跳转（NO-OP），
 *   不会重新发起请求也不会触发 load / HELLO；改为先切到 about:blank，待 load（或兜底定时器）后再恢复目标 URL。
 * - 连续 reload() 或 cancel()/close() 时清理旧定时器与中间态，避免竞态与泄漏。
 */
export function createIframeReloader(/** @type {any} */ iframe, /** @type {any} */ targetUrl, /** @type {any} */ { fallbackMs = BLANK_RELOAD_FALLBACK_MS } = {}) {
  let reloadingBlank = false;
  /** @type {any} */
  let blankTimer = null;

  function clearBlankState() {
    if (blankTimer !== null) {
      clearTimeout(blankTimer);
      blankTimer = null;
    }
    reloadingBlank = false;
  }

  function restoreTarget() {
    clearBlankState();
    iframe.src = targetUrl;
  }

  return {
    reload() {
      clearBlankState();
      if (needsBlankBounceForReload(iframe, targetUrl)) {
        reloadingBlank = true;
        iframe.src = 'about:blank';
        blankTimer = setTimeout(restoreTarget, fallbackMs);
        return true;
      }
      iframe.src = targetUrl;
      return false;
    },
    consumeBlankLoad() {
      if (!reloadingBlank) return false;
      restoreTarget();
      return true;
    },
    cancel() {
      clearBlankState();
    },
    get reloadingBlank() {
      return reloadingBlank;
    },
  };
}

export function shouldExpectAppContainer(/** @type {any} */ board, /** @type {any} */ source) {
  return Boolean(isAppContainerActive(source?.container, board?.context) && !board?.device?.isPc);
}

/**
 * 容器握手退化帧状态机（覆盖一级画板与二级压栈 LiveLayer）：
 * - 当预期启用 App 容器但 HELLO 上报 containerBound === false 时，标记为退化帧；
 * - 退化帧禁止写入客户端快照缓存，并自动触发最多 maxRetries（默认 1）次轻量延迟重载；
 * - 重试仍失败则停止重试（防循环）并保留可观测诊断状态。
 */
export function createContainerHandshakeGuard(/** @type {any} */ { expectAppContainer = false, maxRetries = 1 } = {}) {
  const expected = Boolean(expectAppContainer);
  const limit = Number.isFinite(maxRetries) && maxRetries >= 0 ? Math.floor(maxRetries) : 1;
  /** @type {any} */
  let containerBound = null;
  let degraded = false;
  let retrying = false;
  let retriesUsed = 0;
  /** @type {any} */
  let retryTimer = null;

  return {
    onHello(/** @type {any} */ boundValue, /** @type {any} */ { sandboxed = false } = {}) {
      if (retrying) {
        return { degraded: true, shouldRetry: false, ignored: true, retriesUsed, retryExhausted: false };
      }
      containerBound = typeof boundValue === 'boolean' ? boundValue : null;
      if (expected && !sandboxed && containerBound === false) {
        degraded = true;
        if (retriesUsed < limit) {
          retriesUsed += 1;
          retrying = true;
          return { degraded: true, shouldRetry: true, ignored: false, retriesUsed, retryExhausted: false };
        }
        retrying = false;
        return { degraded: true, shouldRetry: false, ignored: false, retriesUsed, retryExhausted: true };
      }
      degraded = false;
      retrying = false;
      return { degraded: false, shouldRetry: false, ignored: false, retriesUsed, retryExhausted: false };
    },
    scheduleRetry(/** @type {any} */ onRetry, /** @type {any} */ delayMs = DEGRADED_RETRY_DELAY_MS) {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        retrying = false;
        onRetry();
      }, delayMs);
    },
    cancelRetry() {
      clearTimeout(retryTimer);
      retryTimer = null;
      retrying = false;
    },
    markReloadStarted() {
      retrying = false;
    },
    get expectAppContainer() { return expected; },
    get containerBound() { return containerBound; },
    get degraded() { return degraded; },
    get retrying() { return retrying; },
    get retriesUsed() { return retriesUsed; },
    get canCaptureSnapshot() { return !degraded && !retrying; },
  };
}
