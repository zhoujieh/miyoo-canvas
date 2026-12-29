import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMessagingModule, RAF_SETTLE_FALLBACK_MS } from '../src/bridge/messaging.js';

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
    const messaging = createMessagingModule(ctx, ctx, {
      container: {
        flushNativeCalls: ctx.flushNativeCalls,
        scheduleStatusSample: ctx.scheduleStatusSample,
        applyContainerSafeAreaUpdate: ctx.applyContainerSafeAreaUpdate,
        rewriteDomCssNode: ctx.rewriteDomCssNode,
      },
      styles: {
        repositionSharedOutlines: ctx.repositionSharedOutlines,
        hasStyleEntries: ctx.hasStyleEntries,
      },
      nested: { startNested: ctx.startNested, nestedFrames: ctx.nestedFrames },
      anchors: { refreshLinkAnchors: ctx.refreshLinkAnchors },
      selection: { mountSurface: ctx.mountSurface, renderOverlay: ctx.renderOverlay },
      navigation: { publishNavigationState: ctx.publishNavigationState },
    });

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
    messaging.updatePage();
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

test('[代理] bridge-messaging：html 与 body 均透明时上报 transparentBackground，有背景色或背景图时不上报（#215）', async () => {
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedRaf = globalThis.requestAnimationFrame;
  const savedGetComputedStyle = globalThis.getComputedStyle;

  const posted = [];
  const listeners = new Map();
  const timers = new Map();
  let nextTimerId = 0;
  let rootStyle = { backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none' };
  let bodyStyle = { backgroundColor: 'transparent', backgroundImage: 'none' };
  let route = '/t1';

  const parentWin = { postMessage: msg => posted.push(msg) };
  const rootEl = { scrollWidth: 390, scrollHeight: 844 };
  const bodyEl = {};
  globalThis.window = {
    parent: parentWin,
    top: parentWin,
    origin: 'http://app.local',
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    addEventListener: (type, fn) => listeners.set(type, fn),
  };
  globalThis.document = {
    title: 'Transparent Bg Check',
    readyState: 'complete',
    documentElement: rootEl,
    body: bodyEl,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  globalThis.location = {
    get href() { return 'http://app.local' + route; },
    get pathname() { return route; },
    search: '',
    hash: '',
  };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.getComputedStyle = el => (el === bodyEl ? bodyStyle : rootStyle);

  try {
    const ctx = {
      canvasOrigin: 'http://canvas.local',
      sandboxed: false,
      later: (fn, ms) => { const id = ++nextTimerId; timers.set(id, { fn, ms }); return id; },
      unlater: id => { timers.delete(id); },
      cleanURL: () => route,
      mountSurface: () => {},
      publishNavigationState: () => {},
      flushNativeCalls: () => {},
      scheduleStatusSample: () => {},
      refreshLinkAnchors: () => {},
      renderOverlay: () => {},
      repositionSharedOutlines: () => {},
      hasStyleEntries: () => false,
      nestedFrames: new Map(),
      binding: { frameId: 'f-bg', token: 'tok-bg' },
    };
    const messaging = createMessagingModule(ctx, ctx, {
      container: { flushNativeCalls: ctx.flushNativeCalls, scheduleStatusSample: ctx.scheduleStatusSample },
      styles: { repositionSharedOutlines: ctx.repositionSharedOutlines, hasStyleEntries: ctx.hasStyleEntries },
      nested: { nestedFrames: ctx.nestedFrames },
      anchors: { refreshLinkAnchors: ctx.refreshLinkAnchors },
      selection: { mountSurface: ctx.mountSurface, renderOverlay: ctx.renderOverlay },
      navigation: { publishNavigationState: ctx.publishNavigationState },
    });

    const flush = () => {
      const entry = [...timers.values()].find(t => t.ms === RAF_SETTLE_FALLBACK_MS);
      entry?.fn();
    };

    messaging.updatePage();
    flush();
    assert.equal(posted.at(-1).state.transparentBackground, true);

    route = '/t2';
    bodyStyle = { backgroundColor: 'rgb(18, 18, 20)', backgroundImage: 'none' };
    messaging.updatePage();
    flush();
    assert.equal(posted.at(-1).state.transparentBackground, undefined);

    route = '/t3';
    bodyStyle = { backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'linear-gradient(#000, #111)' };
    messaging.updatePage();
    flush();
    assert.equal(posted.at(-1).state.transparentBackground, undefined);
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.requestAnimationFrame = savedRaf;
    globalThis.getComputedStyle = savedGetComputedStyle;
  }
});

test('[代理] bridge-selection：iframe 内非输入态纯 Tab 拦截并转发 toggle-panels，输入态/Shift+Tab/模态框放行（#216）', async () => {
  const { createSelectionModule } = await import('../src/bridge/selection.js');
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedCancelRaf = globalThis.cancelAnimationFrame;
  const keyListeners = [];
  const signals = [];
  const blocked = [];
  let hasDialog = false;

  globalThis.cancelAnimationFrame = () => {};

  globalThis.window = {
    innerWidth: 390,
    innerHeight: 844,
    addEventListener: (type, fn) => { if (type === 'keydown') keyListeners.push(fn); },
  };
  globalThis.document = {
    documentElement: { dataset: {}, matches: () => true, removeAttribute: () => {}, setAttribute: () => {} },
    body: {},
    querySelector: sel => (sel === 'dialog[open]' && hasDialog ? {} : null),
    addEventListener: () => {},
    elementsFromPoint: () => [],
  };

  try {
    const ctx = {
      miyooOverlaySelector: '[data-miyoo-overlay]',
      canvas: true,
      channel: 'miyoo-bridge/1',
      canvasInteractive: true,
      canvasTool: 'preview',
      space: false,
      hostSpace: false,
      host: {},
      canvasMetrics: { x: 0, y: 0, sx: 1, sy: 1, dpr: 1 },
      nestedFrames: new Map(),
      block: ev => { blocked.push(ev); ev.preventDefault(); },
      signal: (type, payload) => signals.push({ type, payload }),
      renderOverlay: () => {},
      clearSharedOutlines: () => {},
      setSpaceOverlay: () => {},
    };
    createSelectionModule(ctx, ctx, {
      signal: ctx.signal,
      clearSharedOutlines: ctx.clearSharedOutlines,
      getNestedFrames: () => ctx.nestedFrames,
      nestedPost: () => {},
    });

    const makeEv = (key, { tag = 'DIV', type = '', role = '', expanded = '', shiftKey = false, metaKey = false, ctrlKey = false, isComposing = false } = {}) => {
      let prevented = false;
      const target = {
        tagName: tag,
        localName: tag.toLowerCase(),
        type,
        isContentEditable: false,
        getAttribute: name => (name === 'type' ? type : name === 'role' ? role : name === 'aria-expanded' ? expanded : null),
        matches: sel => sel.split(',').some(p => {
          const c = p.trim();
          return c === tag.toLowerCase() || (role && c === `[role="${role}"]`);
        }),
        closest: sel => (target.matches(sel) ? target : null),
      };
      return {
        key,
        isTrusted: true,
        repeat: false,
        isComposing,
        ctrlKey,
        metaKey,
        altKey: false,
        shiftKey,
        target,
        composedPath: () => [target],
        get defaultPrevented() { return prevented; },
        preventDefault() { prevented = true; },
      };
    };

    for (const opts of [
      { tag: 'DIV' },
      { tag: 'INPUT', type: 'checkbox' },
      { tag: 'INPUT', type: 'radio' },
      { tag: 'SELECT' },
      { tag: 'BUTTON', role: 'combobox', expanded: 'false' },
    ]) {
      const ev = makeEv('Tab', opts);
      for (const fn of keyListeners) fn(ev);
      assert.equal(ev.defaultPrevented, true, JSON.stringify(opts));
    }
    assert.equal(signals.filter(s => s.type === 'shortcut' && s.payload?.key === 'toggle-panels').length, 5);

    for (const opts of [
      { tag: 'INPUT', type: 'text' },
      { tag: 'TEXTAREA' },
      { tag: 'BUTTON', role: 'combobox', expanded: 'true' },
    ]) {
      const ev = makeEv('Tab', opts);
      for (const fn of keyListeners) fn(ev);
      assert.equal(ev.defaultPrevented, false, JSON.stringify(opts));
    }

    const shiftTab = makeEv('Tab', { shiftKey: true });
    for (const fn of keyListeners) fn(shiftTab);
    assert.equal(shiftTab.defaultPrevented, false);

    const composingTab = makeEv('Tab', { isComposing: true });
    for (const fn of keyListeners) fn(composingTab);
    assert.equal(composingTab.defaultPrevented, false);

    const cmdDot = makeEv('.', { metaKey: true });
    for (const fn of keyListeners) fn(cmdDot);
    const ctrlDot = makeEv('.', { ctrlKey: true });
    for (const fn of keyListeners) fn(ctrlDot);
    assert.equal(signals.filter(s => s.type === 'shortcut' && s.payload?.key === 'toggle-overlays').length, 2);
    assert.equal(signals.filter(s => s.type === 'shortcut' && s.payload?.key === 'toggle-panels').length, 5);

    hasDialog = true;
    const dialogTab = makeEv('Tab');
    for (const fn of keyListeners) fn(dialogTab);
    assert.equal(dialogTab.defaultPrevented, false);

    const dialogCmdDot = makeEv('.', { metaKey: true });
    for (const fn of keyListeners) fn(dialogCmdDot);
    assert.equal(signals.filter(s => s.type === 'shortcut' && s.payload?.key === 'toggle-overlays').length, 2);

    assert.equal(signals.length, 7);
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.cancelAnimationFrame = savedCancelRaf;
  }
});

test('[代理] bridge-messaging：收敛 MutationObserver 过滤无效 characterData 与浮层自身变更（D7-2）', async () => {
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedMO = globalThis.MutationObserver;
  const savedRaf = globalThis.requestAnimationFrame;

  const observers = [];
  const listeners = new Map();
  let statusSamples = 0;
  let rewriteCalls = 0;
  let notifyCalls = 0;
  const parentWin = { postMessage: () => {} };

  globalThis.window = {
    parent: parentWin,
    top: parentWin,
    origin: 'http://app.local',
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    addEventListener: (type, fn) => listeners.set(type, fn),
  };
  globalThis.document = {
    title: 'Observer Convergence',
    readyState: 'complete',
    documentElement: { scrollWidth: 390, scrollHeight: 844 },
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  globalThis.location = { href: 'http://app.local/home', pathname: '/home', search: '', hash: '' };
  globalThis.MutationObserver = class {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      observers.push(this);
    }
    observe(target, opts) { this.observed.push({ target, opts }); }
    disconnect() {}
  };
  globalThis.requestAnimationFrame = () => 1;

  try {
    const ctx = {
      canvasOrigin: 'http://canvas.local',
      sandboxed: false,
      isPc: false,
      rewriteEnabled: true,
      miyooOverlaySelector: '[data-miyoo-overlay],[data-miyoo-vscroll]',
      currentSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      later: () => 0,
      unlater: () => {},
      cleanURL: () => '/home',
      mountSurface: () => {},
      startNested: () => {},
      publishNavigationState: () => {},
      flushNativeCalls: () => {},
      scheduleStatusSample: () => { statusSamples += 1; },
      refreshLinkAnchors: () => {},
      renderOverlay: () => {},
      repositionSharedOutlines: () => {},
      hasStyleEntries: () => false,
      nestedFrames: new Map(),
      rewriteDomCssNode: () => { rewriteCalls += 1; },
      notifySnapshotMutations: () => { notifyCalls += 1; },
    };
    createMessagingModule(ctx, ctx, {
      container: {
        flushNativeCalls: ctx.flushNativeCalls,
        scheduleStatusSample: ctx.scheduleStatusSample,
        rewriteDomCssNode: ctx.rewriteDomCssNode,
      },
      styles: {
        repositionSharedOutlines: ctx.repositionSharedOutlines,
        hasStyleEntries: ctx.hasStyleEntries,
      },
      snapshot: { notifySnapshotMutations: ctx.notifySnapshotMutations },
      nested: { startNested: ctx.startNested, nestedFrames: ctx.nestedFrames },
      anchors: { refreshLinkAnchors: ctx.refreshLinkAnchors },
      selection: { mountSurface: ctx.mountSurface, renderOverlay: ctx.renderOverlay },
      navigation: { publishNavigationState: ctx.publishNavigationState },
    });
    assert.equal(observers.length, 1);
    const { opts } = observers[0].observed[0];
    assert.equal(opts.characterData, false);
    assert.ok(Array.isArray(opts.attributeFilter) && opts.attributeFilter.includes('style'));
    assert.ok(!opts.attributeFilter.includes('aria-label'));

    await listeners.get('message')({
      source: parentWin,
      origin: 'http://canvas.local',
      data: { channel: 'miyoo-bridge/1', type: 'init', frameId: 'f-mo', token: 'tok-mo' },
    });
    statusSamples = 0;
    rewriteCalls = 0;
    notifyCalls = 0;

    const overlayEl = { nodeType: 1, closest: () => ({}) };
    const textParent = { nodeType: 1, localName: 'span', closest: () => null };
    const styleParent = { nodeType: 1, localName: 'style', closest: () => null };
    const normalEl = { nodeType: 1, localName: 'div', closest: () => null };

    // 浮层自身变更 + 非 style 文本变更均不触发 updatePage 与 rewriteDomCssNode
    observers[0].cb([
      { type: 'attributes', attributeName: 'style', target: overlayEl },
      { type: 'characterData', target: { parentElement: textParent } },
      { type: 'attributes', attributeName: 'data-random', target: normalEl },
    ]);
    assert.equal(statusSamples, 0);
    assert.equal(rewriteCalls, 0);
    assert.equal(notifyCalls, 1);

    // style 属性变更触发改写与 updatePage
    observers[0].cb([{ type: 'attributes', attributeName: 'style', target: normalEl }]);
    assert.equal(rewriteCalls, 1);
    assert.equal(statusSamples, 1);

    // <style> 标签内文本变更触发改写与 updatePage
    observers[0].cb([{ type: 'characterData', target: { parentElement: styleParent } }]);
    assert.equal(rewriteCalls, 2);
    assert.equal(statusSamples, 2);
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.MutationObserver = savedMO;
    globalThis.requestAnimationFrame = savedRaf;
  }
});
