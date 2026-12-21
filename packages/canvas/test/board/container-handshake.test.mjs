import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContainerHandshakeGuard } from '../../src/board/container-handshake.mjs';

test('[业务] container-handshake：预期 App 容器收到 containerBound=false → 禁写快照并单次自动重试防循环（#182）', () => {
  // 一级画板：首次退化触发单次重试并禁止写快照；重试后若恢复绑定则允许快照。
  const primary = createContainerHandshakeGuard({ expectAppContainer: true });
  const first = primary.onHello(false);
  assert.equal(first.degraded, true);
  assert.equal(first.shouldRetry, true);
  assert.equal(first.retriesUsed, 1);
  assert.equal(primary.canCaptureSnapshot, false);

  primary.markReloadStarted();
  const recovered = primary.onHello(true);
  assert.equal(recovered.degraded, false);
  assert.equal(recovered.shouldRetry, false);
  assert.equal(primary.containerBound, true);
  assert.equal(primary.canCaptureSnapshot, true);

  // 二级压栈 LiveLayer（独立守卫）：重试后仍退化则停止重试防循环，保留退化诊断且持续禁写快照。
  const stackedLayer = createContainerHandshakeGuard({ expectAppContainer: true });
  assert.equal(stackedLayer.onHello(false).shouldRetry, true);
  stackedLayer.markReloadStarted();
  const secondFailed = stackedLayer.onHello(false);
  assert.equal(secondFailed.degraded, true);
  assert.equal(secondFailed.shouldRetry, false);
  assert.equal(secondFailed.retryExhausted, true);
  assert.equal(stackedLayer.retriesUsed, 1);
  assert.equal(stackedLayer.canCaptureSnapshot, false);

  // 普通非 App 容器画板收到 containerBound=false 不误判退化、允许正常快照。
  const webBoard = createContainerHandshakeGuard({ expectAppContainer: false });
  const webVerdict = webBoard.onHello(false);
  assert.equal(webVerdict.degraded, false);
  assert.equal(webVerdict.shouldRetry, false);
  assert.equal(webBoard.canCaptureSnapshot, true);
});
