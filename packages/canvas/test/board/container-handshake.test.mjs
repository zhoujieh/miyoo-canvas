import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BLANK_RELOAD_FALLBACK_MS,
  createContainerHandshakeGuard,
  createIframeReloader,
  needsBlankBounceForReload,
  shouldExpectAppContainer,
} from '../../src/board/container-handshake.mjs';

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

function createMockIframe(initialSrc, attrSrc = initialSrc) {
  const assignments = [];
  let src = initialSrc;
  let attr = attrSrc;
  return {
    assignments,
    get src() { return src; },
    set src(value) {
      src = value;
      attr = value;
      assignments.push(value);
    },
    getAttribute(name) {
      return name === 'src' ? attr : null;
    },
  };
}

test('[业务] container-handshake：含 #hash 同 URL 重载 → 先切 about:blank 拦截中间 load 再恢复原 URL（#182）', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hashUrl = 'http://demo.127.0.0.1.nip.io:47632/index.html?share_v2=1#/shop_newcode/123';
  const iframe = createMockIframe(hashUrl);
  const reloader = createIframeReloader(iframe, hashUrl);

  assert.equal(needsBlankBounceForReload(iframe, hashUrl), true);
  assert.equal(reloader.reload(), true);
  assert.equal(reloader.reloadingBlank, true);
  assert.deepEqual(iframe.assignments, ['about:blank']);

  // 中间 about:blank 的 load 必须被拦截，不得当作正式加载完成
  assert.equal(reloader.consumeBlankLoad(), true);
  assert.equal(reloader.reloadingBlank, false);
  assert.deepEqual(iframe.assignments, ['about:blank', hashUrl]);

  // 恢复后的正式 load 正常放行；定时器已被清除不再二次赋值
  assert.equal(reloader.consumeBlankLoad(), false);
  t.mock.timers.tick(BLANK_RELOAD_FALLBACK_MS * 2);
  assert.deepEqual(iframe.assignments, ['about:blank', hashUrl]);

  // 模拟某些环境 about:blank 未触发 load，兜底定时器仍须恢复目标 URL
  assert.equal(reloader.reload(), true);
  assert.equal(reloader.reloadingBlank, true);
  t.mock.timers.tick(BLANK_RELOAD_FALLBACK_MS);
  assert.equal(reloader.reloadingBlank, false);
  assert.deepEqual(iframe.assignments, ['about:blank', hashUrl, 'about:blank', hashUrl]);

  // 相对 src 属性匹配同样触发 about:blank 跳转
  const relativeHashUrl = '/index.html#/shop_newcode/123';
  const relIframe = createMockIframe(`http://demo.127.0.0.1.nip.io:47632${relativeHashUrl}`, relativeHashUrl);
  assert.equal(needsBlankBounceForReload(relIframe, relativeHashUrl), true);
});

test('[业务] container-handshake：非 #hash 重载直接赋值，连续 reload 与 close/cancel 清理定时器（#182）', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const plainUrl = 'http://demo.127.0.0.1.nip.io:47632/index.html?share_v2=1';
  const plainIframe = createMockIframe(plainUrl);
  const plainReloader = createIframeReloader(plainIframe, plainUrl);
  assert.equal(plainReloader.reload(), false);
  assert.equal(plainReloader.reloadingBlank, false);
  assert.deepEqual(plainIframe.assignments, [plainUrl]);

  const hashUrl = 'http://demo.127.0.0.1.nip.io:47632/index.html#/orders';
  const diffIframe = createMockIframe('http://demo.127.0.0.1.nip.io:47632/index.html#/home');
  const diffReloader = createIframeReloader(diffIframe, hashUrl);
  assert.equal(diffReloader.reload(), false);
  assert.deepEqual(diffIframe.assignments, [hashUrl]);

  // 连续 reload 清理旧定时器并立即恢复目标 URL
  assert.equal(diffReloader.reload(), true);
  assert.equal(diffReloader.reloadingBlank, true);
  assert.equal(diffReloader.reload(), false);
  assert.equal(diffReloader.reloadingBlank, false);
  assert.deepEqual(diffIframe.assignments, [hashUrl, 'about:blank', hashUrl]);
  t.mock.timers.tick(BLANK_RELOAD_FALLBACK_MS * 2);
  assert.deepEqual(diffIframe.assignments, [hashUrl, 'about:blank', hashUrl]);

  // close/cancel 彻底取消未完成兜底定时器
  assert.equal(diffReloader.reload(), true);
  assert.equal(diffReloader.reloadingBlank, true);
  diffReloader.cancel();
  assert.equal(diffReloader.reloadingBlank, false);
  t.mock.timers.tick(BLANK_RELOAD_FALLBACK_MS * 2);
  assert.deepEqual(diffIframe.assignments, [hashUrl, 'about:blank', hashUrl, 'about:blank']);
});
