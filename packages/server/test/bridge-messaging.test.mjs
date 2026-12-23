import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installMessagingModule, RAF_SETTLE_FALLBACK_MS } from '../src/bridge/messaging.js';

test('[代理] bridge-messaging：隐藏沙盒帧 rAF 挂起 → 定时器兜底单次上报 STATE 且唤醒后不双发（#212）', async () => {
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedMO = globalThis.MutationObserver;
  const savedRaf = globalThis.requestAnimationFrame;

  const posted = [];
  const listeners = new Map();
  const rafQueue = [];
  const timers = new Map();
  let nextTimerId = 0;
  let route = '/?state=error-http403';

  const parentWin = { postMessage: msg => posted.push(msg) };
  globalThis.window = {
    parent: parentWin,
    top: parentWin,
    origin: 'null',
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    addEventListener: (type, fn) => listeners.set(type, fn),
  };
  globalThis.document = {
    title: 'Sandbox Error State',
    readyState: 'complete',
    documentElement: { scrollWidth: 390, scrollHeight: 844 },
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  globalThis.location = {
    get href() { return 'http://sandbox.local' + route; },
    get pathname() { return '/'; },
    get search() { return route.slice(1); },
    hash: '',
  };
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  // 模拟 Chrome 对 visibility:hidden 跨源/沙盒 OOPIF 挂起 requestAnimationFrame（入队但不自动触发）。
  globalThis.requestAnimationFrame = fn => { rafQueue.push(fn); return rafQueue.length; };

  try {
    const ctx = {
      canvasOrigin: 'http://canvas.local',
      sandboxed: true,
      isPc: false,
      rewriteEnabled: true,
      later: (fn, ms) => {
        const id = ++nextTimerId;
        timers.set(id, { fn, ms });
        return id;
      },
      unlater: id => { timers.delete(id); },
      cleanURL: () => route,
      mountSurface: () => {},
      startNested: () => {},
      publishNavigationState: () => {},
      flushNativeCalls: () => {},
      scheduleStatusSample: () => {},
      refreshLinkAnchors: () => {},
      renderOverlay: () => {},
      repositionSharedOutlines: () => {},
      hasStyleEntries: () => false,
      nestedFrames: new Map(),
      applyContainerSafeAreaUpdate: () => {},
      rewriteDomCssNode: () => {},
    };
    installMessagingModule(ctx);

    const onMessage = listeners.get('message');
    await onMessage({
      source: parentWin,
      origin: 'http://canvas.local',
      data: {
        channel: 'miyoo-bridge/1',
        type: 'init',
        frameId: 'f-sbx',
        token: 'tok-sbx',
        initialSafeArea: { safeArea: { top: 47, right: 0, bottom: 34, left: 0 }, isPc: false },
      },
    });

    assert.equal(posted.filter(m => m.type === 'state').length, 0);
    const fallbackEntries = [...timers.entries()].filter(([, t]) => t.ms === RAF_SETTLE_FALLBACK_MS);
    assert.equal(fallbackEntries.length, 1, '应注册首帧安全区 rAF 挂起兜底定时器');

    // rAF 仍处于挂起状态，触发兜底定时器 → 立即上报首帧 STATE 解除宿主隐藏死锁。
    fallbackEntries[0][1].fn();
    const stateMsgs = posted.filter(m => m.type === 'state');
    assert.equal(stateMsgs.length, 1);
    assert.equal(stateMsgs[0].state.sandboxed, true);
    assert.equal(stateMsgs[0].state.safeAreaReady, true);

    // 宿主揭开 visibility:hidden 后先前积压的 rAF 恢复执行 → 互斥守卫拦截，不得重复上报首帧 STATE。
    while (rafQueue.length) rafQueue.shift()();
    assert.equal(posted.filter(m => m.type === 'state').length, 1);

    // 后续隐藏态下 updatePage() -> publish() 同样在 rAF 挂起时由兜底定时器单次送达。
    route = '/?state=error-no-permission';
    ctx.updatePage();
    assert.equal(posted.filter(m => m.type === 'state').length, 1);
    const pubTimer = [...timers.values()].find(t => t.ms === RAF_SETTLE_FALLBACK_MS);
    assert.ok(pubTimer);
    pubTimer.fn();
    assert.equal(posted.filter(m => m.type === 'state').length, 2);
    assert.equal(posted.filter(m => m.type === 'state')[1].state.route, '/?state=error-no-permission');
    while (rafQueue.length) rafQueue.shift()();
    assert.equal(posted.filter(m => m.type === 'state').length, 2);
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.MutationObserver = savedMO;
    globalThis.requestAnimationFrame = savedRaf;
  }
});
