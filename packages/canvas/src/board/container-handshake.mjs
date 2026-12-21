import { isAppContainerActive } from '@miyoo/schema/container';

export const DEGRADED_RETRY_DELAY_MS = 180;

export function shouldExpectAppContainer(board, source) {
  return Boolean(isAppContainerActive(source?.container, board?.context) && !board?.device?.isPc);
}

/**
 * 容器握手退化帧状态机（覆盖一级画板与二级压栈 LiveLayer）：
 * - 当预期启用 App 容器但 HELLO 上报 containerBound === false 时，标记为退化帧；
 * - 退化帧禁止写入客户端快照缓存，并自动触发最多 maxRetries（默认 1）次轻量延迟重载；
 * - 重试仍失败则停止重试（防循环）并保留可观测诊断状态。
 */
export function createContainerHandshakeGuard({ expectAppContainer = false, maxRetries = 1 } = {}) {
  const expected = Boolean(expectAppContainer);
  const limit = Number.isFinite(maxRetries) && maxRetries >= 0 ? Math.floor(maxRetries) : 1;
  let containerBound = null;
  let degraded = false;
  let retrying = false;
  let retriesUsed = 0;
  let retryTimer = null;

  return {
    onHello(boundValue, { sandboxed = false } = {}) {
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
    scheduleRetry(onRetry, delayMs = DEGRADED_RETRY_DELAY_MS) {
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
