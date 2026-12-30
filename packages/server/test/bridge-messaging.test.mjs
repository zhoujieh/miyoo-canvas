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

    // 1. preview 态：仅非交互元素（如普通 DIV）且无浮层时冒泡转发 toggle-panels；交互元素一律零抢键
    const plainDivTab = makeEv('Tab', { tag: 'DIV' });
    for (const fn of keyListeners) fn(plainDivTab);
    assert.equal(plainDivTab.defaultPrevented, true);
    assert.equal(signals.filter(s => s.type === 'shortcut' && s.payload?.key === 'toggle-panels').length, 1);

    for (const opts of [
      { tag: 'BUTTON' },
      { tag: 'INPUT', type: 'checkbox' },
      { tag: 'INPUT', type: 'radio' },
      { tag: 'SELECT' },
      { tag: 'BUTTON', role: 'combobox', expanded: 'false' },
      { tag: 'DIV', role: 'button' },
      { tag: 'DIV', role: 'tab' },
    ]) {
      const ev = makeEv('Tab', opts);
      for (const fn of keyListeners) fn(ev);
      assert.equal(ev.defaultPrevented, false, JSON.stringify(opts));
    }
    assert.equal(signals.filter(s => s.type === 'shortcut' && s.payload?.key === 'toggle-panels').length, 1);

    // 2. edit 态：非文本输入控件保持捕获接管 toggle-panels，文本输入框仍放行
    ctx.canvasTool = 'edit';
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
    assert.equal(signals.filter(s => s.type === 'shortcut' && s.payload?.key === 'toggle-panels').length, 6);
    ctx.canvasTool = 'preview';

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
    assert.equal(signals.filter(s => s.type === 'shortcut' && s.payload?.key === 'toggle-panels').length, 6);

    hasDialog = true;
    const dialogTab = makeEv('Tab');
    for (const fn of keyListeners) fn(dialogTab);
    assert.equal(dialogTab.defaultPrevented, false);

    const dialogCmdDot = makeEv('.', { metaKey: true });
    for (const fn of keyListeners) fn(dialogCmdDot);
    assert.equal(signals.filter(s => s.type === 'shortcut' && s.payload?.key === 'toggle-overlays').length, 2);

    assert.equal(signals.length, 8);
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
  const rafQueue = [];
  globalThis.requestAnimationFrame = fn => { rafQueue.push(fn); return rafQueue.length; };
  const flushRaf = () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const fn of batch) fn();
  };

  try {
    let nestedScans = 0;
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
    const { createNestedModule } = await import('../src/bridge/nested.js');
    const nestedMod = createNestedModule(
      { bridgeURL: null, sandboxed: false, rewriteEnabled: true, cleanURL: () => '/home' },
      ctx,
      { scheduleAnchors: () => {} },
    );
    globalThis.document.querySelectorAll = sel => {
      if (sel === 'iframe') { nestedScans += 1; return []; }
      return [];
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
      nested: nestedMod,
      anchors: { refreshLinkAnchors: ctx.refreshLinkAnchors },
      selection: { mountSurface: ctx.mountSurface, renderOverlay: ctx.renderOverlay },
      navigation: { publishNavigationState: ctx.publishNavigationState },
    });
    assert.equal(observers.length, 0, 'INIT 前不提前挂载根观察器');

    await listeners.get('message')({
      source: parentWin,
      origin: 'http://canvas.local',
      data: { channel: 'miyoo-bridge/1', type: 'init', frameId: 'f-mo', token: 'tok-mo' },
    });
    flushRaf();
    assert.equal(observers.length, 1, '三套观察器合一后仅挂载 1 个共享根观察器');
    const { opts } = observers[0].observed[0];
    assert.equal(opts.characterData, false);
    assert.ok(Array.isArray(opts.attributeFilter) && opts.attributeFilter.includes('style'));
    assert.ok(!opts.attributeFilter.includes('aria-label'));

    statusSamples = 0;
    rewriteCalls = 0;
    notifyCalls = 0;
    nestedScans = 0;

    const overlayEl = { nodeType: 1, closest: () => ({}) };
    const textParent = { nodeType: 1, localName: 'span', closest: () => null };
    const styleParent = { nodeType: 1, localName: 'style', closest: () => null };
    const normalEl = { nodeType: 1, localName: 'div', closest: () => null, querySelector: () => null };
    const iframeEl = { nodeType: 1, tagName: 'IFRAME', localName: 'iframe', closest: () => null };

    // 浮层自身变更 + 非 style 文本变更均不触发 updatePage 与 rewriteDomCssNode
    observers[0].cb([
      { type: 'attributes', attributeName: 'style', target: overlayEl },
      { type: 'characterData', target: { parentElement: textParent } },
      { type: 'attributes', attributeName: 'data-random', target: normalEl },
    ]);
    await Promise.resolve();
    flushRaf();
    assert.equal(statusSamples, 0);
    assert.equal(rewriteCalls, 0);
    assert.equal(notifyCalls, 1);

    // 普通 DIV 增删不触发 scanNested，同帧多次 style 变更在微任务与单帧 rAF 内合并执行
    observers[0].cb([
      { type: 'childList', target: normalEl, addedNodes: [normalEl], removedNodes: [] },
      { type: 'attributes', attributeName: 'style', target: normalEl },
      { type: 'attributes', attributeName: 'style', target: normalEl },
    ]);
    await Promise.resolve();
    assert.equal(rewriteCalls, 1, '同节点多次 style 变更在单个微任务中去重批处理');
    assert.equal(nestedScans, 0, '非 iframe 节点增删不得触发 scanNested');
    assert.equal(statusSamples, 0, 'updatePage 置脏位等待单帧 rAF 合并');
    flushRaf();
    assert.equal(statusSamples, 1, '单帧 rAF 合并执行 1 次状态刷新');

    // 新增 IFRAME 节点才触发 scanNested，<style> 标签内文本变更正常改写
    observers[0].cb([
      { type: 'childList', target: normalEl, addedNodes: [iframeEl], removedNodes: [] },
      { type: 'characterData', target: { parentElement: styleParent } },
    ]);
    await Promise.resolve();
    flushRaf();
    assert.equal(nestedScans, 1);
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

test('[代理] nested + messaging：子 iframe 早于父页 INIT 发来的 HELLO 暂存待绑，bfcache pageshow 重发 HELLO 强制重新下发 INIT 且透传扩展安全区字段', async () => {
  const { createNestedModule } = await import('../src/bridge/nested.js');
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedRaf = globalThis.requestAnimationFrame;

  const parentPosted = [];
  const childPosted = [];
  const listeners = new Map();
  const parentWin = { postMessage: msg => parentPosted.push(msg) };
  const childWin = { origin: 'http://app.local', postMessage: msg => childPosted.push(msg) };
  const childDoc = {
    URL: 'http://app.local/sub',
    head: { append() {} },
    documentElement: { hasAttribute: () => false },
    querySelector: () => null,
  };
  const childFrame = {
    isConnected: true,
    hasAttribute: () => true,
    contentWindow: childWin,
    contentDocument: childDoc,
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 400 }),
    offsetWidth: 300,
    offsetHeight: 400,
    clientLeft: 0,
    clientTop: 0,
  };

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
    title: 'Nested Early Hello',
    readyState: 'complete',
    documentElement: { scrollWidth: 390, scrollHeight: 844 },
    querySelectorAll: sel => (sel === 'iframe' ? [childFrame] : []),
    addEventListener: () => {},
  };
  globalThis.location = { href: 'http://app.local/home', pathname: '/home', search: '', hash: '' };
  globalThis.requestAnimationFrame = fn => { fn(); return 1; };

  try {
    const state = {
      canvasOrigin: 'http://canvas.local',
      isPc: false,
      currentSafeArea: { top: 59, right: 0, bottom: 34, left: 0 },
      safeAreaMode: 'cover',
      safeAreaAdaptCss: '.hdr{padding-top:var(--miyoo-safe-top)!important}',
      clientType: 'ios',
      version: '9.8.0',
      themeParam: 'app_theme',
      boardTheme: 'dark',
      canvasMetrics: { x: 0, y: 0, sx: 1, sy: 1, dpr: 2 },
      notes: [],
    };
    const env = {
      bridgeURL: null,
      sandboxed: false,
      rewriteEnabled: true,
      cleanURL: () => '/home',
      later: () => 0,
      unlater: () => {},
    };
    const nestedMod = createNestedModule(env, state, {
      signal: () => {},
      find: () => childFrame,
      selectorOf: () => '#sub',
      scheduleAnchors: () => {},
    });
    createMessagingModule(env, state, {
      nested: nestedMod,
      container: {},
      styles: { hasStyleEntries: () => false },
      selection: { mountSurface: () => {} },
      navigation: { publishNavigationState: () => {} },
    });

    const onMessage = listeners.get('message');
    // 1. 子 iframe 早于父页 INIT 发来 HELLO -> 暂存不丢
    await onMessage({
      source: childWin,
      origin: 'http://app.local',
      data: { channel: 'miyoo-bridge/1', type: 'hello', sandboxed: false },
    });
    assert.equal(childPosted.length, 0);

    // 2. 父页收到 INIT -> 立即补发子 iframe INIT 且完整透传 safeAreaAdaptCss / clientType / version / themeParam
    await onMessage({
      source: parentWin,
      origin: 'http://canvas.local',
      data: { channel: 'miyoo-bridge/1', type: 'init', frameId: 'p1', token: 'ptok' },
    });
    assert.equal(childPosted.length, 1);
    assert.equal(childPosted[0].type, 'init');
    const firstToken = childPosted[0].token;
    assert.equal(childPosted[0].initialSafeArea.safeAreaAdaptCss, '.hdr{padding-top:var(--miyoo-safe-top)!important}');
    assert.equal(childPosted[0].initialSafeArea.clientType, 'ios');
    assert.equal(childPosted[0].initialSafeArea.version, '9.8.0');
    assert.equal(childPosted[0].initialSafeArea.themeParam, 'app_theme');

    // 3. 已连接子 iframe 触发 bfcache pageshow 重发 HELLO -> 强制重新签发新 token 下发 INIT，不被 record.connected 卡死
    await onMessage({
      source: childWin,
      origin: 'http://app.local',
      data: { channel: 'miyoo-bridge/1', type: 'hello', sandboxed: false },
    });
    assert.equal(childPosted.length, 2);
    assert.equal(childPosted[1].type, 'init');
    assert.notEqual(childPosted[1].token, firstToken);
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.requestAnimationFrame = savedRaf;
  }
});

test('[鉴权] replay-write-guard：异步回放期间业务后装 SDK 包装 win.fetch 时，release 置直通保留后装 wrapper 不粗暴覆盖', async () => {
  const { installReplayWriteGuard } = await import('../src/bridge/replay-write-guard.js');
  const calls = [];
  const sdkTraces = [];
  const origFetch = async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET' });
    return { ok: true };
  };
  const fakeWin = {
    location: { href: 'http://app.local/orders' },
    fetch: origFetch,
  };

  const guard = installReplayWriteGuard(fakeWin);
  assert.notEqual(fakeWin.fetch, origFetch);

  // 模拟回放等待异步期间，业务 APM / 鉴权 SDK 后装包装了 window.fetch
  const guardedRef = fakeWin.fetch;
  const sdkWrapper = function sdkFetch(input, init) {
    sdkTraces.push(String(input));
    return guardedRef.apply(this, arguments);
  };
  fakeWin.fetch = sdkWrapper;

  // 回放期内：写请求仍被守卫拦截，同时经过了后装 wrapper
  await assert.rejects(() => fakeWin.fetch('/api/orders/create', { method: 'POST' }), /回放禁写护栏已拦截 POST/);
  assert.deepEqual(sdkTraces, ['/api/orders/create']);
  assert.equal(calls.length, 0);

  // 释放守卫：检测到 win.fetch !== guardedFetch，保留 sdkWrapper 并置 state.active = false 直通
  guard.release();
  assert.equal(fakeWin.fetch, sdkWrapper, '不得覆盖回放期间后装的业务 fetch wrapper');

  const res = await fakeWin.fetch('/api/orders/create', { method: 'POST' });
  assert.equal(res.ok, true);
  assert.deepEqual(sdkTraces, ['/api/orders/create', '/api/orders/create']);
  assert.deepEqual(calls, [{ url: '/api/orders/create', method: 'POST' }]);
});
