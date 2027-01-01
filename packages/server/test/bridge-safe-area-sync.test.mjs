import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createContainerModule } from '../src/bridge/container.js';
import { createFrameContexts } from '../src/domains/proxy-snapshot/frame-context.mjs';
import { serveScript } from '../src/domains/proxy-snapshot/proxy-html-inject.mjs';

test('[业务] bridge/container：cover→inset→cover 切换完整同步 script.dataset、#miyoo-safe-style、全局安全区与 storage', () => {
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedHistory = globalThis.history;
  const cssVars = new Map();
  const storage = new Map();
  const styleEl = { textContent: ':root{--miyoo-safe-top:47px;--miyoo-safe-right:0px;--miyoo-safe-bottom:34px;--miyoo-safe-left:0px;}' };
  const script = {
    dataset: {
      miyooContainer: JSON.stringify({
        kind: 'app',
        storage: { statusBarStorageKey: '${top}' },
      }),
      miyooSafeAreaMode: 'cover',
      miyooSafeArea: JSON.stringify({ top: 47, right: 0, bottom: 34, left: 0 }),
      miyooViewportFit: 'cover',
    },
  };
  globalThis.window = {
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    dispatchEvent: () => {},
  };
  globalThis.document = {
    documentElement: {
      style: {
        setProperty: (k, v) => cssVars.set(k, v),
        removeProperty: k => cssVars.delete(k),
      },
    },
    getElementById: id => (id === 'miyoo-safe-style' ? styleEl : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    head: { appendChild: () => {} },
    addEventListener: () => {},
  };
  globalThis.location = { href: 'http://proxy.local/', pathname: '/', search: '', hash: '' };
  globalThis.history = { state: null, replaceState() {} };
  try {
    const ctx = {
      script,
      boardId: 'b-sync',
      isPc: false,
      rewriteEnabled: true,
      currentSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      boardTheme: 'light',
      miyooOverlaySelector: '[data-miyoo-overlay]',
      appendRawParam: (search, name, value) => (search ? `${search}&` : '?') + `${encodeURIComponent(name)}=${encodeURIComponent(value)}`,
      paramName: part => decodeURIComponent(part.split('=', 1)[0].replace(/\+/g, ' ')),
      later: () => 0,
      unlater: () => {},
    };
    const containerMod = createContainerModule(ctx, ctx);
    assert.equal(storage.get('statusBarStorageKey'), '47');

    // 切换为 inset：全部状态归零
    containerMod.applyContainerSafeAreaUpdate({
      isPc: false,
      safeAreaMode: 'inset',
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      deviceSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
    });
    assert.equal(cssVars.get('--miyoo-safe-top'), '0px');
    assert.equal(cssVars.get('--miyoo-safe-bottom'), '0px');
    assert.match(styleEl.textContent, /--miyoo-safe-top:0px;.*--miyoo-safe-bottom:0px;/);
    assert.deepEqual(globalThis.window.__MIYOO_SAFE_AREA__, { top: 0, right: 0, bottom: 0, left: 0 });
    assert.equal(script.dataset.miyooSafeAreaMode, 'inset');
    assert.equal(script.dataset.miyooSafeArea, '{"top":0,"right":0,"bottom":0,"left":0}');
    assert.equal(storage.get('statusBarStorageKey'), '0');

    // 切回 cover：全部恢复为 47/34px
    containerMod.applyContainerSafeAreaUpdate({
      isPc: false,
      safeAreaMode: 'cover',
      safeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      deviceSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
    });
    assert.equal(cssVars.get('--miyoo-safe-top'), '47px');
    assert.equal(cssVars.get('--miyoo-safe-bottom'), '34px');
    assert.match(styleEl.textContent, /--miyoo-safe-top:47px;.*--miyoo-safe-bottom:34px;/);
    assert.deepEqual(globalThis.window.__MIYOO_SAFE_AREA__, { top: 47, right: 0, bottom: 34, left: 0 });
    assert.equal(script.dataset.miyooSafeAreaMode, 'cover');
    assert.equal(script.dataset.miyooSafeArea, '{"top":47,"right":0,"bottom":34,"left":0}');
    assert.equal(storage.get('statusBarStorageKey'), '47');
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.history = savedHistory;
  }
});

test('[业务] proxy-html-inject/serveScript：CSP 外联分支按 pageViewportFit 直接决议二值，非全屏首帧安全区为 0', async () => {
  const frames = createFrameContexts();
  const proxyOrigin = 'http://web.demo.127.0.0.1.nip.io:49001';
  const canvasOrigin = 'http://127.0.0.1:49002';
  const service = { proxyOrigin, safeAreaMode: undefined, safeAreaRewrite: true, container: null };
  const boardContext = {
    frames,
    resolveFrame: id => (id === 'b-plain' || id === 'b-cover'
      ? {
        boardId: id,
        isPc: false,
        surfaceKind: 'web',
        safeArea: { top: 47, right: 0, bottom: 34, left: 0 },
        context: {},
        container: null,
        stack: false,
      }
      : null),
  };

  async function requestExternalBridge(boardId, pageViewportFit) {
    const issued = frames.issue(proxyOrigin, { pageViewportFit });
    assert.ok(issued);
    assert.equal(
      frames.bind(
        {
          method: 'POST',
          headers: {
            origin: canvasOrigin,
            'sec-fetch-site': 'same-origin',
            'x-miyoo-frame': issued.nonce,
            'x-miyoo-origin': proxyOrigin,
            'x-miyoo-board': boardId,
          },
        },
        canvasOrigin,
      ),
      204,
    );
    let body = '';
    const response = Object.assign(new EventEmitter(), {
      destroyed: false,
      writeHead() { return this; },
      end(chunk) { body += String(chunk ?? ''); return this; },
    });
    await serveScript(
      {
        method: 'GET',
        url: `/__miyoo/bridge.js?frame=${issued.nonce}`,
        headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'script' },
      },
      response,
      '/__miyoo/bridge.js',
      service,
      boardContext,
    );
    const match = /Object\.assign\(document\.currentScript\.dataset,(\{[\s\S]*?\})\);/.exec(body);
    assert.ok(match, 'serveScript 应输出 dataset 初始化语句');
    return JSON.parse(match[1]);
  }

  // 非全屏普通页面（viewport-fit=auto）：首帧即产出 inset + 全 0 安全区，不出现 47px->0px 抖动
  const plainDataset = await requestExternalBridge('b-plain', 'auto');
  assert.equal(plainDataset.miyooSafeAreaMode, 'inset');
  assert.equal(plainDataset.miyooViewportFit, 'auto');
  assert.deepEqual(JSON.parse(plainDataset.miyooSafeArea), { top: 0, right: 0, bottom: 0, left: 0 });

  // 原生声明 viewport-fit=cover 页面：首帧即产出 cover + 真实安全区
  const coverDataset = await requestExternalBridge('b-cover', 'cover');
  assert.equal(coverDataset.miyooSafeAreaMode, 'cover');
  assert.equal(coverDataset.miyooViewportFit, 'cover');
  assert.deepEqual(JSON.parse(coverDataset.miyooSafeArea), { top: 47, right: 0, bottom: 34, left: 0 });

  frames.close();
});

test('[业务] bridge/safe-area：不覆写 CSSStyleDeclaration.prototype，初始 PC 态动态切换到移动机型时按需激活安全区改写与虚拟滚动条', async () => {
  const { createMessagingModule } = await import('../src/bridge/messaging.js');
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedHistory = globalThis.history;
  const savedMO = globalThis.MutationObserver;
  const savedRaf = globalThis.requestAnimationFrame;
  const savedCssStyleDecl = globalThis.CSSStyleDeclaration;

  const origSetProperty = function setProperty() {};
  const origCssTextSetter = function setCssText() {};
  class FakeCSSStyleDeclaration {}
  FakeCSSStyleDeclaration.prototype.setProperty = origSetProperty;
  Object.defineProperty(FakeCSSStyleDeclaration.prototype, 'cssText', {
    configurable: true,
    get() { return ''; },
    set: origCssTextSetter,
  });
  globalThis.CSSStyleDeclaration = FakeCSSStyleDeclaration;

  const listeners = new Map();
  const observers = [];
  const rafQueue = [];
  const rootChildren = [];
  const headChildren = [];
  const cssVars = new Map();
  const parentWin = { postMessage() {} };

  const makeEl = (tag, inlineStyle = '') => {
    let styleAttr = inlineStyle;
    const attrs = new Map();
    return {
      nodeType: 1,
      localName: tag,
      tagName: tag.toUpperCase(),
      id: '',
      textContent: '',
      style: {
        cssText: '',
        setProperty: (k, v) => cssVars.set(k, v),
        removeProperty: k => cssVars.delete(k),
      },
      closest: () => null,
      getAttribute: k => (k === 'style' ? styleAttr : (attrs.get(k) ?? null)),
      setAttribute: (k, v) => { if (k === 'style') styleAttr = String(v); else attrs.set(k, String(v)); },
      querySelectorAll: () => [],
      attachShadow: () => ({ appendChild() {} }),
      remove() {
        const idx = rootChildren.indexOf(this);
        if (idx >= 0) rootChildren.splice(idx, 1);
      },
    };
  };

  const bannerEl = makeEl('div', 'padding-top: env(safe-area-inset-top, 8px)');
  const dynamicBox = makeEl('div', '');

  globalThis.window = {
    parent: parentWin,
    top: parentWin,
    origin: 'http://proxy.local',
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    addEventListener: (name, fn) => listeners.set(name, fn),
    dispatchEvent: () => {},
  };
  globalThis.document = {
    readyState: 'complete',
    title: 'PC to Mobile',
    head: { appendChild: el => headChildren.push(el) },
    documentElement: {
      scrollWidth: 1280,
      scrollHeight: 800,
      style: { setProperty: (k, v) => cssVars.set(k, v), removeProperty: k => cssVars.delete(k) },
      attachShadow: () => ({ appendChild() {} }),
      appendChild: el => rootChildren.push(el),
    },
    getElementById: id => headChildren.find(el => el.id === id) ?? null,
    createElement: tag => makeEl(tag),
    querySelector: () => null,
    querySelectorAll: sel => (sel === 'style, [style]' ? [bannerEl] : []),
    addEventListener: () => {},
  };
  globalThis.location = { href: 'http://proxy.local/', pathname: '/', search: '', hash: '' };
  globalThis.history = { state: null, replaceState() {} };
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb; observers.push(this); }
    observe() {}
    disconnect() {}
  };
  globalThis.requestAnimationFrame = fn => { rafQueue.push(fn); return rafQueue.length; };

  try {
    const state = {
      canvasOrigin: 'http://canvas.local',
      isPc: true,
      currentSafeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      safeAreaMode: 'cover',
      safeAreaAdaptCss: '',
      boardTheme: 'light',
      hasReceivedSafeAreaUpdate: false,
    };
    const env = {
      script: { dataset: { miyooPc: 'true' } },
      boardId: 'b-pc2mob',
      sandboxed: false,
      rewriteEnabled: true,
      miyooOverlaySelector: '[data-miyoo-overlay],[data-miyoo-vscroll]',
      appendRawParam: s => s,
      paramName: s => s,
      later: () => 0,
      unlater: () => {},
      cleanURL: () => '/',
    };
    const containerMod = createContainerModule(env, state);
    createMessagingModule(env, state, {
      container: containerMod,
      styles: { hasStyleEntries: () => false },
      nested: { startNested: () => {} },
      selection: { mountSurface: () => {} },
      navigation: { publishNavigationState: () => {} },
    });

    // 1. 严禁劫持 CSSStyleDeclaration.prototype.setProperty 与 cssText setter
    assert.equal(FakeCSSStyleDeclaration.prototype.setProperty, origSetProperty);
    assert.equal(Object.getOwnPropertyDescriptor(FakeCSSStyleDeclaration.prototype, 'cssText')?.set, origCssTextSetter);
    assert.equal(rootChildren.length, 0, 'INIT 前不得向 documentElement 插入虚拟滚动条');

    // 2. PC 态完成 INIT 与 rAF 后：保持无虚拟滚动条、不改写 env()
    await listeners.get('message')({
      source: parentWin,
      origin: 'http://canvas.local',
      data: { channel: 'miyoo-bridge/1', type: 'init', frameId: 'f-pc', token: 't-pc' },
    });
    while (rafQueue.length) rafQueue.shift()();
    assert.equal(rootChildren.length, 0);
    assert.equal(bannerEl.getAttribute('style'), 'padding-top: env(safe-area-inset-top, 8px)');

    // 3. 动态从 PC 切换到 iPhone 移动机型：立即补建安全区样式、挂载虚拟滚动条并改写存量及后续动态内联 style
    await listeners.get('message')({
      source: parentWin,
      origin: 'http://canvas.local',
      data: {
        channel: 'miyoo-bridge/1',
        type: 'safeAreaUpdate',
        frameId: 'f-pc',
        token: 't-pc',
        isPc: false,
        safeAreaMode: 'cover',
        safeArea: { top: 59, right: 0, bottom: 34, left: 0 },
        deviceSafeArea: { top: 59, right: 0, bottom: 34, left: 0 },
      },
    });
    assert.equal(cssVars.get('--miyoo-safe-top'), '59px');
    assert.equal(bannerEl.getAttribute('style'), 'padding-top: var(--miyoo-safe-top, 8px)');
    assert.equal(rootChildren.some(el => el.localName === 'miyoo-virtual-scrollbar'), true);

    dynamicBox.setAttribute('style', 'bottom: env(safe-area-inset-bottom)');
    observers[0].cb([{ type: 'attributes', attributeName: 'style', target: dynamicBox }]);
    await Promise.resolve();
    assert.equal(dynamicBox.getAttribute('style'), 'bottom: var(--miyoo-safe-bottom, 0px)');
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.history = savedHistory;
    globalThis.MutationObserver = savedMO;
    globalThis.requestAnimationFrame = savedRaf;
    globalThis.CSSStyleDeclaration = savedCssStyleDecl;
  }
});
