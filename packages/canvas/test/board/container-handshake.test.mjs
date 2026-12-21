import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContainerHandshakeGuard, shouldExpectAppContainer } from '../../src/board/container-handshake.mjs';

test('[业务] container-handshake：预期 App 容器收到 containerBound=false → 禁写快照并单次自动重试防循环（#182）', () => {
  // 一级画板：首次退化触发单次重试并禁止写快照；重试窗口内重复 HELLO 被忽略；重试后若恢复绑定则允许快照。
  const primary = createContainerHandshakeGuard({ expectAppContainer: true });
  const first = primary.onHello(false);
  assert.equal(first.degraded, true);
  assert.equal(first.shouldRetry, true);
  assert.equal(first.retriesUsed, 1);
  assert.equal(primary.canCaptureSnapshot, false);

  const duplicateInWindow = primary.onHello(false);
  assert.equal(duplicateInWindow.ignored, true);
  assert.equal(duplicateInWindow.shouldRetry, false);
  assert.equal(primary.retriesUsed, 1);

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

  // PC 画板与 CSP sandboxed 帧排除退化误判，不触发重载、允许正常快照。
  const appSource = { container: { kind: 'app' } };
  assert.equal(shouldExpectAppContainer({ device: { isPc: true }, context: { host: 'app-ios' } }, appSource), false);
  assert.equal(shouldExpectAppContainer({ device: { isPc: false }, context: { host: 'app-ios' } }, appSource), true);

  const sandboxedGuard = createContainerHandshakeGuard({ expectAppContainer: true });
  const sandboxedVerdict = sandboxedGuard.onHello(false, { sandboxed: true });
  assert.equal(sandboxedVerdict.degraded, false);
  assert.equal(sandboxedVerdict.shouldRetry, false);
  assert.equal(sandboxedGuard.canCaptureSnapshot, true);

  // 手动 reload / 卸载调用 cancelRetry 彻底取消未触发的重试定时器。
  let retried = 0;
  const cancelGuard = createContainerHandshakeGuard({ expectAppContainer: true });
  assert.equal(cancelGuard.onHello(false).shouldRetry, true);
  cancelGuard.scheduleRetry(() => { retried += 1; }, 20);
  cancelGuard.cancelRetry();
  assert.equal(cancelGuard.retrying, false);
  assert.equal(retried, 0);
});
