import test from 'node:test';
import assert from 'node:assert/strict';
import { createContainerModule } from '../src/bridge/container.js';
import { createNestedModule } from '../src/bridge/nested.js';
import { createStatusSampler } from '../src/bridge/status-sampler.js';

test('[业务] bridge/container：安全区更新时同步刷新桥注入的 query 模板参数而不覆盖显式业务参数（#207）', () => {
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedHistory = globalThis.history;
  const storage = new Map();
  const location = { href: 'http://proxy.local/detail?client_type=android', pathname: '/detail', search: '?client_type=android', hash: '#top' };
  const history = {
    state: null,
    replaceState(_state, _unused, url) {
      const parsed = new URL(url, 'http://proxy.local');
      location.pathname = parsed.pathname;
      location.search = parsed.search;
      location.hash = parsed.hash;
      location.href = parsed.href;
    },
  };
  const container = {
    kind: 'app',
    fullscreen: { param: 'navigatorType', value: '1' },
    query: { client_type: '${clientType}', status_bar_height: '${top}', app_ver: '${version}' },
    storage: { safeCache: '{"top":${top},"bottom":${bottom}}' },
    vars: { clientType: 'ios', version: '1.0' },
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
    documentElement: { style: { setProperty: () => {}, removeProperty: () => {} } },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    head: { appendChild: () => {} },
    addEventListener: () => {},
  };
  globalThis.location = location;
  globalThis.history = history;
  try {
    const ctx = {
      script: { dataset: { miyooContainer: JSON.stringify(container) } },
      boardId: 'page-detail',
      isPc: false,
      rewriteEnabled: true,
      currentSafeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      boardTheme: 'light',
      miyooOverlaySelector: '[data-miyoo-overlay]',
      appendRawParam: (search, name, value) => (search ? `${search}&` : '?') + `${encodeURIComponent(name)}=${encodeURIComponent(value)}`,
      paramName: part => decodeURIComponent(part.split('=', 1)[0].replace(/\+/g, ' ')),
      later: () => 0,
      unlater: () => {},
    };
    const containerMod = createContainerModule(ctx, ctx);
    assert.equal(location.search, '?client_type=android&status_bar_height=0&app_ver=1.0&navigatorType=1');
    assert.equal(storage.get('safeCache'), '{"top":0,"bottom":0}');

    containerMod.applyContainerSafeAreaUpdate({
      isPc: false,
      safeArea: { top: 59, right: 0, bottom: 34, left: 0 },
      deviceSafeArea: { top: 59, right: 0, bottom: 34, left: 0 },
      clientType: 'ios',
      version: '2.0',
    });
    assert.equal(location.search, '?client_type=android&status_bar_height=59&app_ver=2.0&navigatorType=1');
    assert.equal(location.hash, '#top');
    assert.equal(storage.get('safeCache'), '{"top":59,"bottom":34}');
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.history = savedHistory;
  }
});

test('[业务] bridge/nested：注入同源子 iframe 桥脚本时显式传递零安全区及 PC/改写开关（#207）', () => {
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const createdScripts = [];
  const makeFrame = (docUrl = 'http://proxy.local/embed') => {
    const attrs = new Set();
    const childDoc = {
      URL: docUrl,
      documentElement: { hasAttribute: name => attrs.has(name) },
      head: { append: node => createdScripts.push(node) },
      querySelector: () => null,
      createElement: () => {
        const node = { dataset: {}, src: '' };
        return node;
      },
    };
    return {
      isConnected: true,
      hasAttribute: () => true,
      contentDocument: childDoc,
      contentWindow: { origin: 'http://proxy.local' },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  };
  globalThis.window = { origin: 'http://proxy.local' };
  try {
    const frameMobile = makeFrame();
    globalThis.document = { querySelectorAll: () => [frameMobile] };
    const ctxMobile = { bridgeURL: 'http://proxy.local/__miyoo/bridge.js', sandboxed: false, isPc: false, rewriteEnabled: true };
    const nestedMobile = createNestedModule(ctxMobile, ctxMobile, { scheduleAnchors: () => {} });
    nestedMobile.scanNested();
    assert.equal(createdScripts[0].dataset.miyooSafeArea, '{"top":0,"right":0,"bottom":0,"left":0}');
    assert.equal(createdScripts[0].dataset.miyooPc, undefined);
    assert.equal(createdScripts[0].dataset.miyooSafeAreaRewrite, undefined);

    const framePc = makeFrame();
    globalThis.document = { querySelectorAll: () => [framePc] };
    const ctxPc = { bridgeURL: 'http://proxy.local/__miyoo/bridge.js', sandboxed: false, isPc: true, rewriteEnabled: false };
    const nestedPc = createNestedModule(ctxPc, ctxPc, { scheduleAnchors: () => {} });
    nestedPc.scanNested();
    assert.equal(createdScripts[1].dataset.miyooPc, 'true');
    assert.equal(createdScripts[1].dataset.miyooSafeArea, undefined);
    assert.equal(createdScripts[1].dataset.miyooSafeAreaRewrite, 'false');
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
  }
});

test('[业务] bridge/container：运行态切机型同步切换 URL 参数与 iOS/Android 旧原生桥接（#227）', () => {
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedHistory = globalThis.history;
  const storage = new Map();
  const location = { href: 'http://proxy.local/detail', pathname: '/detail', search: '', hash: '' };
  const history = {
    state: null,
    replaceState(_state, _unused, url) {
      const parsed = new URL(url, 'http://proxy.local');
      location.pathname = parsed.pathname;
      location.search = parsed.search;
      location.hash = parsed.hash;
      location.href = parsed.href;
    },
  };
  const container = {
    kind: 'app',
    query: { client_type: '${clientType}' },
    storage: { clientCache: '${clientType}' },
    bridge: {
      global: 'AppBridge',
      handlers: {},
      legacy: {
        webkitHandler: 'webViewApp',
        nativeObject: 'AndroidBridge',
        nativeMethod: 'postMessage',
        calls: { 29: { action: 'none' } },
      },
    },
    vars: { clientType: 'ios' },
  };
  const win = {
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    dispatchEvent: () => {},
  };
  globalThis.window = win;
  globalThis.document = {
    documentElement: { style: { setProperty: () => {}, removeProperty: () => {} } },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    head: { appendChild: () => {} },
    addEventListener: () => {},
  };
  globalThis.location = location;
  globalThis.history = history;
  try {
    const ctx = {
      script: { dataset: { miyooContainer: JSON.stringify(container) } },
      boardId: 'page-detail',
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

    // 首帧 iOS：query 为 client_type=ios，挂载 webkitHandler，不挂载 Android nativeObject
    assert.equal(location.search, '?client_type=ios');
    assert.equal(storage.get('clientCache'), 'ios');
    assert.equal(typeof win.webkit?.messageHandlers?.webViewApp?.postMessage, 'function');
    assert.equal(win.AndroidBridge, undefined);

    // 运行态切到 Pixel/Android：query 同步改为 android，卸载 webkitHandler 并挂载 Android nativeObject
    containerMod.applyContainerSafeAreaUpdate({
      isPc: false,
      safeArea: { top: 24, right: 0, bottom: 24, left: 0 },
      deviceSafeArea: { top: 24, right: 0, bottom: 24, left: 0 },
      clientType: 'android',
    });
    assert.equal(location.search, '?client_type=android');
    assert.equal(storage.get('clientCache'), 'android');
    assert.equal(win.webkit?.messageHandlers?.webViewApp, undefined);
    assert.equal(typeof win.AndroidBridge?.postMessage, 'function');

    // 运行态切回 iPhone/iOS：卸载 Android nativeObject 并重新挂载 webkitHandler
    containerMod.applyContainerSafeAreaUpdate({
      isPc: false,
      safeArea: { top: 62, right: 0, bottom: 34, left: 0 },
      deviceSafeArea: { top: 62, right: 0, bottom: 34, left: 0 },
      clientType: 'ios',
    });
    assert.equal(location.search, '?client_type=ios');
    assert.equal(storage.get('clientCache'), 'ios');
    assert.equal(typeof win.webkit?.messageHandlers?.webViewApp?.postMessage, 'function');
    assert.equal(win.AndroidBridge?.postMessage, undefined);
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.history = savedHistory;
  }
});

test('[业务] bridge/container：运行期动态切换 inset 与 cover 实时生效且不污染原始 viewport-fit 并同步同源子 iframe', () => {
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedHistory = globalThis.history;
  const props = new Map();
  const safeStyleEl = { id: 'miyoo-safe-style', textContent: '' };
  let metaContent = 'width=device-width, initial-scale=1';
  const viewportMeta = {
    getAttribute: name => (name === 'content' ? metaContent : null),
    setAttribute: (name, value) => { if (name === 'content') metaContent = value; },
    get content() { return metaContent; },
    set content(value) { metaContent = value; },
  };
  const nestedPosted = [];
  const childScripts = [];
  const childDoc = {
    URL: 'http://proxy.local/child',
    documentElement: { hasAttribute: () => true },
    head: { append: node => childScripts.push(node) },
    querySelector: () => null,
    createElement: () => ({ dataset: {}, src: '' }),
  };
  const childFrame = {
    isConnected: true,
    hasAttribute: () => true,
    contentDocument: childDoc,
    contentWindow: {
      origin: 'http://proxy.local',
      postMessage: (msg, origin) => nestedPosted.push({ msg, origin }),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.window = { origin: 'http://proxy.local', dispatchEvent: () => {} };
  globalThis.document = {
    documentElement: {
      style: {
        setProperty: (k, v) => props.set(k, v),
        removeProperty: k => props.delete(k),
      },
    },
    head: { appendChild: () => {} },
    getElementById: id => (id === 'miyoo-safe-style' ? safeStyleEl : null),
    querySelector: sel => (sel === 'meta[name="viewport" i]' ? viewportMeta : null),
    querySelectorAll: sel => (sel === 'iframe' ? [childFrame] : []),
    addEventListener: () => {},
  };
  globalThis.location = { href: 'http://proxy.local/', pathname: '/', search: '', hash: '' };
  globalThis.history = { state: null, replaceState: () => {} };
  try {
    const ctx = {
      script: { dataset: { miyooSafeAreaMode: 'inset', miyooViewportFit: 'auto' } },
      bridgeURL: 'http://proxy.local/__miyoo/bridge.js',
      sandboxed: false,
      boardId: 'b-h5',
      isPc: false,
      rewriteEnabled: true,
      currentSafeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      boardTheme: 'light',
      miyooOverlaySelector: '[data-miyoo-overlay]',
      appendRawParam: (search, name, value) => (search ? `${search}&` : '?') + `${name}=${value}`,
      paramName: part => part.split('=', 1)[0],
      scheduleAnchors: () => {},
      later: () => 0,
      unlater: () => {},
    };
    let nestedMod = null;
    const containerMod = createContainerModule(ctx, ctx, {
      syncNestedSafeArea: () => nestedMod?.syncNestedSafeArea(),
    });
    nestedMod = createNestedModule(ctx, ctx, { scheduleAnchors: () => {} });
    nestedMod.scanNested();

    // 初始 inset：安全区全 0，不向 meta 强塞 viewport-fit=cover
    assert.equal(props.get('--miyoo-safe-top'), '0px');
    assert.equal(metaContent, 'width=device-width, initial-scale=1');
    assert.equal(containerMod.detectViewportFit(), 'auto');
    assert.deepEqual(nestedPosted[0].msg.initialSafeArea.safeArea, { top: 0, right: 0, bottom: 0, left: 0 });
    assert.equal(nestedPosted[0].msg.initialSafeArea.safeAreaMode, 'inset');

    // 动态切换至 cover：实时下发 62/34px，更新 #miyoo-safe-style，同步转发给同源子 iframe，且严禁篡改业务 DOM viewport meta
    containerMod.applyContainerSafeAreaUpdate({
      isPc: false,
      safeAreaMode: 'cover',
      safeArea: { top: 62, right: 0, bottom: 34, left: 0 },
      deviceSafeArea: { top: 62, right: 0, bottom: 34, left: 0 },
    });
    assert.equal(props.get('--miyoo-safe-top'), '62px');
    assert.equal(props.get('--miyoo-safe-bottom'), '34px');
    assert.match(safeStyleEl.textContent, /--miyoo-safe-top:62px;--miyoo-safe-right:0px;--miyoo-safe-bottom:34px;--miyoo-safe-left:0px;/);
    assert.equal(globalThis.window.__MIYOO_SAFE_AREA__.top, 62);
    assert.equal(metaContent, 'width=device-width, initial-scale=1', 'cover 模式严禁篡改业务 DOM <meta name="viewport">');
    assert.equal(containerMod.detectViewportFit(), 'auto');
    const coverNestedMsg = nestedPosted.at(-1).msg;
    assert.equal(coverNestedMsg.type, 'safeAreaUpdate');
    assert.equal(coverNestedMsg.safeAreaMode, 'cover');
    assert.deepEqual(coverNestedMsg.safeArea, { top: 62, right: 0, bottom: 34, left: 0 });

    // 切回 inset：安全区立即归 0，meta 保持原值未被改写，同源子 iframe 同步归 0
    containerMod.applyContainerSafeAreaUpdate({
      isPc: false,
      safeAreaMode: 'inset',
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      deviceSafeArea: { top: 62, right: 0, bottom: 34, left: 0 },
    });
    assert.equal(props.get('--miyoo-safe-top'), '0px');
    assert.equal(props.get('--miyoo-safe-bottom'), '0px');
    assert.equal(globalThis.window.__MIYOO_SAFE_AREA__.top, 0);
    assert.equal(metaContent, 'width=device-width, initial-scale=1');
    const insetNestedMsg = nestedPosted.at(-1).msg;
    assert.equal(insetNestedMsg.type, 'safeAreaUpdate');
    assert.equal(insetNestedMsg.safeAreaMode, 'inset');
    assert.deepEqual(insetNestedMsg.safeArea, { top: 0, right: 0, bottom: 0, left: 0 });
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.history = savedHistory;
  }
});

test('[业务] bridge/container：SAFE_AREA_UPDATE 热更新 safeAreaAdapt 并在 inset/PC/清除时移除并标脏快照', () => {
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedHistory = globalThis.history;
  const dirtyReasons = [];
  const headChildren = [];
  let adaptStyleEl = null;
  const props = new Map();
  const root = {
    style: {
      setProperty: (k, v) => props.set(k, v),
      removeProperty: k => props.delete(k),
    },
  };
  const safeStyleEl = { textContent: '', remove: () => {} };
  const fakeScript = {
    dataset: {
      miyooSafeAreaMode: 'cover',
      miyooStyleNonce: 'n-style',
      miyooSafeAreaAdapt: '.nav{padding-top: var(--miyoo-safe-top, 0px) !important;}',
    },
  };
  globalThis.window = { __MIYOO_SAFE_AREA__: null, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {} };
  globalThis.document = {
    documentElement: root,
    head: {
      appendChild: el => {
        headChildren.push(el);
        if (el.id === 'miyoo-safe-area-adapt') adaptStyleEl = el;
      },
    },
    getElementById: id => {
      if (id === 'miyoo-safe-style') return safeStyleEl;
      if (id === 'miyoo-safe-area-adapt') return adaptStyleEl;
      return null;
    },
    createElement: tag => {
      const attrs = new Map();
      return {
        tagName: String(tag).toUpperCase(),
        id: '',
        textContent: '',
        setAttribute: (k, v) => attrs.set(k, v),
        getAttribute: k => attrs.get(k),
        remove: () => {
          if (adaptStyleEl && adaptStyleEl.id === 'miyoo-safe-area-adapt') adaptStyleEl = null;
        },
      };
    },
    querySelectorAll: () => [],
  };
  globalThis.location = { href: 'http://127.0.0.1:4100/home', search: '', hash: '' };
  globalThis.history = { replaceState: () => {} };
  try {
    const state = {
      isPc: false,
      currentSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      safeAreaMode: undefined,
      safeAreaAdaptCss: '',
      boardTheme: 'light',
      hasReceivedSafeAreaUpdate: false,
    };
    const containerMod = createContainerModule(
      {
        script: fakeScript,
        boardId: 'b-adapt',
        appendRawParam: s => s,
        paramName: k => k,
        miyooOverlaySelector: '[data-miyoo]',
        rewriteEnabled: false,
        later: () => 0,
        unlater: () => {},
      },
      state,
      { markSnapshotDirty: reason => dirtyReasons.push(reason) },
    );
    assert.ok(adaptStyleEl);
    assert.equal(adaptStyleEl.getAttribute('nonce'), 'n-style');
    assert.equal(adaptStyleEl.textContent, '.nav{padding-top: var(--miyoo-safe-top, 0px) !important;}');

    // 初始化基线签名
    containerMod.applyContainerSafeAreaUpdate({
      isPc: false,
      safeAreaMode: 'cover',
      safeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      safeAreaAdaptCss: '.nav{padding-top: var(--miyoo-safe-top, 0px) !important;}',
    });
    assert.equal(dirtyReasons.length, 0);

    // 更新规则：样式内容刷新且触发 snapshot dirty
    containerMod.applyContainerSafeAreaUpdate({
      isPc: false,
      safeAreaMode: 'cover',
      safeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      safeAreaAdaptCss: '.bar{padding-bottom: var(--miyoo-safe-bottom, 0px) !important;}',
    });
    assert.equal(adaptStyleEl?.textContent, '.bar{padding-bottom: var(--miyoo-safe-bottom, 0px) !important;}');
    assert.equal(dirtyReasons.length, 1);

    // 切到 inset：移除 style 标签
    containerMod.applyContainerSafeAreaUpdate({
      isPc: false,
      safeAreaMode: 'inset',
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    });
    assert.equal(adaptStyleEl, null);
    assert.equal(dirtyReasons.length, 2);

    // 切回 cover 且清除 safeAreaAdaptCss：保持移除
    containerMod.applyContainerSafeAreaUpdate({
      isPc: false,
      safeAreaMode: 'cover',
      safeArea: { top: 59, right: 0, bottom: 34, left: 0 },
      safeAreaAdaptCss: '',
    });
    assert.equal(adaptStyleEl, null);
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.history = savedHistory;
  }
});

test('[回归] bridge/container：页面残留双 style#miyoo-safe-area-adapt 时更新去重并在 inset/清空时全部移除', () => {
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedHistory = globalThis.history;
  const makeStyle = (css) => {
    const el = { id: 'miyoo-safe-area-adapt', textContent: css, removed: false, remove() { this.removed = true; const idx = styleNodes.indexOf(this); if (idx >= 0) styleNodes.splice(idx, 1); } };
    return el;
  };
  const styleNodes = [
    makeStyle('.nav{padding-top:var(--miyoo-safe-top,0px)!important;}'),
    makeStyle('.nav{padding-top:var(--miyoo-safe-top,0px)!important;}'),
  ];
  globalThis.window = { __MIYOO_SAFE_AREA__: null, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {} };
  globalThis.document = {
    documentElement: { style: { setProperty: () => {}, removeProperty: () => {} } },
    head: { appendChild: el => { if (el.id === 'miyoo-safe-area-adapt') styleNodes.push(el); } },
    getElementById: id => (id === 'miyoo-safe-area-adapt' ? (styleNodes[0] ?? null) : null),
    querySelectorAll: selector => (selector === 'style#miyoo-safe-area-adapt' ? [...styleNodes] : []),
    createElement: () => makeStyle(''),
  };
  globalThis.location = { href: 'http://127.0.0.1:4100/home', search: '', hash: '' };
  globalThis.history = { replaceState: () => {} };
  try {
    const state = {
      isPc: false,
      currentSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      safeAreaMode: undefined,
      safeAreaAdaptCss: '',
      boardTheme: 'light',
      hasReceivedSafeAreaUpdate: false,
    };
    const containerMod = createContainerModule(
      {
        script: { dataset: { miyooSafeAreaMode: 'cover', miyooSafeAreaAdapt: '.nav{padding-top:var(--miyoo-safe-top,0px)!important;}' } },
        boardId: 'b-dedupe',
        appendRawParam: s => s,
        paramName: k => k,
        miyooOverlaySelector: '[data-miyoo]',
        rewriteEnabled: false,
        later: () => 0,
        unlater: () => {},
      },
      state,
    );
    // 初始化即去重，仅保留 1 个节点
    assert.equal(styleNodes.length, 1);

    // 人为再插入第 2 个重复节点，切 inset 后两个节点全部被移除
    styleNodes.push(makeStyle('.stale{top:0!important;}'));
    assert.equal(styleNodes.length, 2);
    containerMod.applyContainerSafeAreaUpdate({
      isPc: false,
      safeAreaMode: 'inset',
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    });
    assert.equal(styleNodes.length, 0);

    // 切回 cover 注入双节点后再清空 safeAreaAdaptCss，全部被移除
    styleNodes.push(makeStyle('.a{top:0!important;}'), makeStyle('.b{bottom:0!important;}'));
    containerMod.applyContainerSafeAreaUpdate({
      isPc: false,
      safeAreaMode: 'cover',
      safeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      safeAreaAdaptCss: '',
    });
    assert.equal(styleNodes.length, 0);
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.history = savedHistory;
  }
});

test('[业务] bridge/status-sampler：inset 模式下采样顶/底边缘 RGB 并上报 topBg/bottomBg', () => {
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedRaf = globalThis.requestAnimationFrame;
  const savedElement = globalThis.Element;
  const savedGetComputedStyle = globalThis.getComputedStyle;
  const signals = [];
  let topLeftColor = 'rgb(7, 193, 96)';
  let topRightColor = 'rgb(7, 193, 96)';
  const bottomColor = 'rgb(242, 242, 242)';
  const makeEl = bg => Object.assign(new globalThis.Element(), {
    nodeType: 1,
    localName: 'div',
    tagName: 'DIV',
    closest: () => null,
    getAttribute: () => null,
    parentElement: null,
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 390, height: 844, right: 390, bottom: 844 }),
    __bg: bg,
  });
  const parseFake = raw => {
    const m = /rgb\((\d+),\s*(\d+),\s*(\d+)\)/.exec(raw);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), 255] : [0, 0, 0, 0];
  };
  let fillStyle = '#000000';
  const fakeCanvasCtx = {
    get fillStyle() { return fillStyle; },
    set fillStyle(v) { fillStyle = v; },
    clearRect() {},
    fillRect() {},
    getImageData() { return { data: parseFake(fillStyle) }; },
  };
  const fakeGetComputedStyle = el => ({
    opacity: '1',
    visibility: 'visible',
    backgroundImage: 'none',
    backgroundColor: el.__bg,
    getPropertyValue: () => '',
  });
  globalThis.Element = class FakeElement {};
  globalThis.getComputedStyle = fakeGetComputedStyle;
  globalThis.window = {
    innerWidth: 390,
    innerHeight: 844,
    getComputedStyle: fakeGetComputedStyle,
  };
  globalThis.document = {
    hidden: false,
    addEventListener() {},
    createElement: tag => (tag === 'canvas' ? { width: 0, height: 0, getContext: () => fakeCanvasCtx } : {}),
    elementsFromPoint(x, y) {
      if (y <= 4) return [makeEl(x < 195 ? topLeftColor : topRightColor)];
      return [makeEl(bottomColor)];
    },
  };
  const rafQueue = [];
  globalThis.requestAnimationFrame = fn => { rafQueue.push(fn); return rafQueue.length; };
  const flushRaf = () => {
    while (rafQueue.length) rafQueue.shift()();
  };
  try {
    const ctx = {
      binding: { frameId: 'f1', token: 't1' },
      isPc: false,
      boardTheme: 'light',
      miyooOverlaySelector: '[data-miyoo-overlay]',
      currentSafeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      signal: (type, detail) => signals.push({ type, detail }),
    };
    let clock = 200;
    const sampler = createStatusSampler(ctx, { scanQuoted: (_s, i) => i + 1, now: () => clock });
    sampler.scheduleStatusSample();
    flushRaf();
    assert.equal(signals.length, 1);
    assert.equal(signals[0].type, 'statusBarAppearance');
    assert.deepEqual(signals[0].detail.appearance, {
      leftTone: 'dark',
      rightTone: 'dark',
      bottomTone: 'dark',
      confidence: 'high',
      topBg: 'rgb(7, 193, 96)',
      bottomBg: 'rgb(242, 242, 242)',
    });

    // 深色导航栏自动计算为浅色图标 tone 并上报真实 topBg
    topLeftColor = 'rgb(20, 40, 80)';
    topRightColor = 'rgb(20, 40, 80)';
    clock = 350;
    sampler.scheduleStatusSample();
    flushRaf();
    assert.equal(signals.length, 2);
    assert.deepEqual(signals[1].detail.appearance, {
      leftTone: 'light',
      rightTone: 'light',
      bottomTone: 'dark',
      confidence: 'high',
      topBg: 'rgb(20, 40, 80)',
      bottomBg: 'rgb(242, 242, 242)',
    });

    // 左右色差较大时不输出 topBg，但仍保留 bottomBg
    topLeftColor = 'rgb(255, 0, 0)';
    topRightColor = 'rgb(0, 0, 255)';
    clock = 550;
    sampler.scheduleStatusSample();
    flushRaf();
    assert.equal(signals.length, 3);
    assert.equal(signals[2].detail.appearance.topBg, undefined);
    assert.equal(signals[2].detail.appearance.bottomBg, 'rgb(242, 242, 242)');
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.requestAnimationFrame = savedRaf;
    globalThis.Element = savedElement;
    globalThis.getComputedStyle = savedGetComputedStyle;
  }
});

