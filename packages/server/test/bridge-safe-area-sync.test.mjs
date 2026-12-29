import test from 'node:test';
import assert from 'node:assert/strict';
import { createContainerModule } from '../src/bridge/container.js';
import { createSafeAreaProbe } from '../src/bridge/safe-area-probe.js';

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

test('[业务] bridge/safe-area-probe：连续每 100ms 调度防抖不饥饿，在最大等待上限内触发探测', () => {
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  let clock = 0;
  let nextTimerId = 1;
  const timers = new Map();
  let probeHits = 0;
  globalThis.location = { pathname: '/qrcode', search: '', hash: '' };
  globalThis.window = {
    innerWidth: 390,
    innerHeight: 844,
    addEventListener() {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto', cursor: 'default' }),
  };
  globalThis.document = {
    body: {
      nodeType: 1,
      localName: 'body',
      tagName: 'BODY',
      childNodes: [{
        nodeType: 3,
        nodeValue: '顶栏标题',
        parentElement: null,
      }],
      getAttribute: () => null,
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 390, bottom: 44, width: 390, height: 44 }),
    },
    createRange: () => ({
      selectNodeContents() {},
      getClientRects: () => [{ top: 8, left: 20, right: 120, bottom: 28, width: 100, height: 20 }],
    }),
    addEventListener() {},
  };
  try {
    const ctx = {
      isPc: false,
      safeAreaMode: 'cover',
      currentSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      later: (fn, ms) => {
        const id = nextTimerId++;
        timers.set(id, { fn, at: clock + ms });
        return id;
      },
      unlater: id => { timers.delete(id); },
      onTopCollisionChange: payload => { if (payload.topCollision) probeHits += 1; },
    };
    const probe = createSafeAreaProbe(ctx, {
      debounceMs: 180,
      maxDelayMs: 600,
      now: () => clock,
      raf: fn => { fn(); return 0; },
      cancelRaf: () => {},
    });
    for (let t = 0; t <= 1000; t += 100) {
      clock = t;
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.at <= clock) {
          timers.delete(id);
          entry.fn();
        }
      }
      probe.schedule();
    }
    assert.equal(probeHits, 1);
    assert.equal(probe.getTopCollision(), true);
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
  }
});
