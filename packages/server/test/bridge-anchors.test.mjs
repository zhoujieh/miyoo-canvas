import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const source = await readFile(new URL('../dist/bridge.js', import.meta.url), 'utf8');

function makeStyle(props = {}) {
  return {
    display: 'block',
    visibility: 'visible',
    opacity: '1',
    position: 'static',
    overflowX: 'visible',
    overflowY: 'visible',
    transform: 'none',
    translate: 'none',
    rotate: 'none',
    scale: 'none',
    perspective: 'none',
    filter: 'none',
    backdropFilter: 'none',
    contain: 'none',
    willChange: 'auto',
    ...props,
    getPropertyValue: name => props[name] ?? '',
  };
}

function createAnchorBridge({
  route = '/home',
  viewport = { w: 390, h: 844 },
  bodyStyle = {},
  bodyRect = { left: 0, top: 0, right: viewport.w, bottom: 0, width: viewport.w, height: 0 },
  elements = [],
  hitTarget = null,
} = {}) {
  const listeners = new Map();
  const signals = [];
  const rafQueue = [];
  const origin = 'https://canvas.example';
  const parent = { postMessage: message => signals.push(message) };
  const docEl = {
    isConnected: true,
    nodeType: 1,
    tagName: 'HTML',
    style: makeStyle({ overflowX: 'hidden', overflowY: 'auto' }),
    parentElement: null,
    hasAttribute: () => false,
    setAttribute() {},
    getAttribute: () => null,
    append() {},
    scrollWidth: viewport.w,
    scrollHeight: 0,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: viewport.w, bottom: 0, width: viewport.w, height: 0 }),
  };
  const bodyEl = {
    isConnected: true,
    nodeType: 1,
    tagName: 'BODY',
    style: makeStyle({ overflowX: 'hidden', overflowY: 'auto', ...bodyStyle }),
    parentElement: docEl,
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
    append() {},
    getBoundingClientRect: () => bodyRect,
  };
  for (const el of elements) {
    el.isConnected ??= true;
    el.nodeType ??= 1;
    el.parentElement ??= bodyEl;
    el.style ??= makeStyle();
    el.id ??= '';
    el.classList ??= [];
    el.localName ??= (el.tagName || 'button').toLowerCase();
    el.hasAttribute ??= name => Boolean(el.attrs && Object.hasOwn(el.attrs, name));
    el.getAttribute ??= name => el.attrs?.[name] ?? null;
    el.closest ??= () => null;
    el.matches ??= sel => sel.includes('button') && el.tagName === 'BUTTON';
    el.contains ??= other => other === el;
    el.addEventListener ??= () => {};
    el.removeEventListener ??= () => {};
  }
  const document = {
    documentElement: docEl,
    body: bodyEl,
    title: 'Test',
    readyState: 'loading',
    currentScript: { dataset: { miyooCanvasOrigin: origin }, src: 'https://canvas.example/__miyoo_bridge.js' },
    querySelector: sel => elements.find(el => el.selectors?.includes(sel)) ?? null,
    querySelectorAll: sel => sel === '*' ? elements : [],
    elementsFromPoint: () => hitTarget ? [hitTarget] : [],
    addEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
    styleSheets: [],
  };
  const window = {
    parent,
    top: parent,
    origin,
    innerWidth: viewport.w,
    innerHeight: viewport.h,
    scrollX: 0,
    scrollY: 0,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener() {},
  };
  const parsedUrl = new URL(origin + route);
  runInNewContext(source, {
    window,
    document,
    innerWidth: viewport.w,
    innerHeight: viewport.h,
    scrollX: 0,
    scrollY: 0,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame() {},
    location: { href: parsedUrl.href, pathname: parsedUrl.pathname, search: parsedUrl.search, hash: parsedUrl.hash },
    history: { pushState() {}, replaceState() {} },
    devicePixelRatio: 1,
    CSS: { escape: s => s, supports: () => true },
    crypto: globalThis.crypto,
    getComputedStyle: el => el.style ?? makeStyle(),
  });
  const send = data => listeners.get('message')({
    source: parent,
    origin,
    data: { channel: 'miyoo-bridge/1', frameId: 'frame', token: 'secret', ...data },
  });
  const flushRaf = () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const fn of batch) fn();
  };
  const plain = value => JSON.parse(JSON.stringify(value));
  return { send, signals, flushRaf, plain };
}

test('[业务] anchors：0 高度 overflow body 下全屏 fixed 容器内元素仍返回可见坐标（#193）', () => {
  const appShell = {
    tagName: 'DIV',
    style: makeStyle({ position: 'fixed', overflowX: 'hidden', overflowY: 'auto' }),
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 }),
  };
  const btn = {
    tagName: 'BUTTON',
    id: 'pay-btn',
    selectors: ['#pay-btn'],
    textContent: '去结算',
    parentElement: appShell,
    style: makeStyle(),
    getBoundingClientRect: () => ({ left: 40, top: 300, right: 350, bottom: 348, width: 310, height: 48 }),
  };
  appShell.contains = other => other === appShell || other === btn;

  const { send, signals, flushRaf, plain } = createAnchorBridge({
    elements: [appShell, btn],
    hitTarget: btn,
  });
  send({ type: 'init' });
  send({
    id: '1',
    type: 'request',
    cmd: 'syncAnchors',
    payload: {
      notes: [{
        id: 'draft-1',
        anchor: { route: '/home', target: { css: '#pay-btn', tag: 'BUTTON', text: '去结算' }, x: 0.5, y: 0.5 },
      }],
    },
  });
  send({
    id: '2',
    type: 'request',
    cmd: 'syncLinkAnchors',
    payload: {
      anchors: [{ id: 'link-1', anchor: { route: '/home', selector: '#pay-btn' } }],
    },
  });
  flushRaf();

  const anchorMsg = signals.find(msg => msg.type === 'anchor-points');
  assert.deepEqual(plain(anchorMsg?.points?.['draft-1']), { x: 195, y: 324, width: 390, height: 844 });

  const linkMsg = signals.find(msg => msg.type === 'link-anchors');
  assert.equal(linkMsg?.anchors?.['link-1']?.status, 'resolved');
  assert.deepEqual(plain(linkMsg?.anchors?.['link-1']?.rect), { x: 40, y: 300, w: 310, h: 48 });
});

test('[业务] anchors：position fixed 元素跳过非包含块 0 高度祖先但受 transform 包含块裁切（#193）', () => {
  const zeroBox = {
    tagName: 'DIV',
    style: makeStyle({ overflowX: 'hidden', overflowY: 'hidden' }),
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 390, bottom: 0, width: 390, height: 0 }),
  };
  const fixedBtn = {
    tagName: 'BUTTON',
    id: 'fixed-cta',
    selectors: ['#fixed-cta'],
    textContent: '立即购买',
    parentElement: zeroBox,
    style: makeStyle({ position: 'fixed' }),
    getBoundingClientRect: () => ({ left: 20, top: 700, right: 370, bottom: 748, width: 350, height: 48 }),
  };
  const transformClip = {
    tagName: 'DIV',
    style: makeStyle({ transform: 'translateZ(0)', overflowX: 'hidden', overflowY: 'hidden' }),
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 390, bottom: 200, width: 390, height: 200 }),
  };
  const clippedFixedBtn = {
    tagName: 'BUTTON',
    id: 'clipped-fixed',
    selectors: ['#clipped-fixed'],
    textContent: '被裁切按钮',
    parentElement: transformClip,
    style: makeStyle({ position: 'fixed' }),
    getBoundingClientRect: () => ({ left: 20, top: 300, right: 370, bottom: 348, width: 350, height: 48 }),
  };

  const { send, signals, flushRaf, plain } = createAnchorBridge({
    elements: [zeroBox, fixedBtn, transformClip, clippedFixedBtn],
    hitTarget: fixedBtn,
  });
  send({ type: 'init' });
  send({
    id: '1',
    type: 'request',
    cmd: 'syncAnchors',
    payload: {
      notes: [
        { id: 'n-free', anchor: { route: '/home', target: { css: '#fixed-cta', tag: 'BUTTON', text: '立即购买' }, x: 0.5, y: 0.5 } },
        { id: 'n-clip', anchor: { route: '/home', target: { css: '#clipped-fixed', tag: 'BUTTON', text: '被裁切按钮' }, x: 0.5, y: 0.5 } },
      ],
    },
  });
  send({
    id: '2',
    type: 'request',
    cmd: 'syncLinkAnchors',
    payload: {
      anchors: [
        { id: 'l-free', anchor: { route: '/home', selector: '#fixed-cta' } },
        { id: 'l-clip', anchor: { route: '/home', selector: '#clipped-fixed' } },
      ],
    },
  });
  flushRaf();

  const anchorMsg = signals.find(msg => msg.type === 'anchor-points');
  assert.deepEqual(plain(anchorMsg?.points?.['n-free']), { x: 195, y: 724, width: 390, height: 844 });
  assert.equal(anchorMsg?.points?.['n-clip'], null);

  const linkMsg = signals.find(msg => msg.type === 'link-anchors');
  assert.equal(linkMsg?.anchors?.['l-free']?.status, 'resolved');
  assert.equal(linkMsg?.anchors?.['l-clip']?.status, 'offscreen');
});

test('[业务] anchors：内层普通滚动容器裁切到的元素仍返回 null/offscreen（#193）', () => {
  const scrollBox = {
    tagName: 'DIV',
    style: makeStyle({ overflowX: 'hidden', overflowY: 'auto' }),
    getBoundingClientRect: () => ({ left: 0, top: 60, right: 390, bottom: 400, width: 390, height: 340 }),
  };
  const outItem = {
    tagName: 'BUTTON',
    id: 'scrolled-out',
    selectors: ['#scrolled-out'],
    textContent: '已滚出视窗',
    parentElement: scrollBox,
    style: makeStyle(),
    getBoundingClientRect: () => ({ left: 20, top: 520, right: 370, bottom: 568, width: 350, height: 48 }),
  };

  const { send, signals, flushRaf } = createAnchorBridge({
    elements: [scrollBox, outItem],
    hitTarget: outItem,
  });
  send({ type: 'init' });
  send({
    id: '1',
    type: 'request',
    cmd: 'syncAnchors',
    payload: {
      notes: [{
        id: 'n-out',
        anchor: { route: '/home', target: { css: '#scrolled-out', tag: 'BUTTON', text: '已滚出视窗' }, x: 0.5, y: 0.5 },
      }],
    },
  });
  send({
    id: '2',
    type: 'request',
    cmd: 'syncLinkAnchors',
    payload: {
      anchors: [{ id: 'l-out', anchor: { route: '/home', selector: '#scrolled-out' } }],
    },
  });
  flushRaf();

  const anchorMsg = signals.find(msg => msg.type === 'anchor-points');
  assert.equal(anchorMsg?.points?.['n-out'], null);

  const linkMsg = signals.find(msg => msg.type === 'link-anchors');
  assert.equal(linkMsg?.anchors?.['l-out']?.status, 'offscreen');
});

test('[业务] anchors：translate/rotate/scale 与 will-change: backdrop-filter 均建立 fixed 包含块裁切（#193）', () => {
  const cases = [
    { id: 'translate-clip', style: { translate: '0px 8px', overflowX: 'hidden', overflowY: 'hidden' } },
    { id: 'rotate-clip', style: { rotate: '1deg', overflowX: 'hidden', overflowY: 'hidden' } },
    { id: 'scale-clip', style: { scale: '0.9', overflowX: 'hidden', overflowY: 'hidden' } },
    { id: 'willchange-clip', style: { willChange: 'backdrop-filter', overflowX: 'hidden', overflowY: 'hidden' } },
  ];
  const elements = [];
  const notes = [];
  const anchors = [];
  for (const item of cases) {
    const container = {
      tagName: 'DIV',
      style: makeStyle(item.style),
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 390, bottom: 200, width: 390, height: 200 }),
    };
    const btn = {
      tagName: 'BUTTON',
      id: item.id,
      selectors: [`#${item.id}`],
      textContent: item.id,
      parentElement: container,
      style: makeStyle({ position: 'fixed' }),
      getBoundingClientRect: () => ({ left: 20, top: 300, right: 370, bottom: 348, width: 350, height: 48 }),
    };
    elements.push(container, btn);
    notes.push({ id: `n-${item.id}`, anchor: { route: '/home', target: { css: `#${item.id}`, tag: 'BUTTON', text: item.id }, x: 0.5, y: 0.5 } });
    anchors.push({ id: `l-${item.id}`, anchor: { route: '/home', selector: `#${item.id}` } });
  }

  const { send, signals, flushRaf } = createAnchorBridge({ elements });
  send({ type: 'init' });
  send({ id: '1', type: 'request', cmd: 'syncAnchors', payload: { notes } });
  send({ id: '2', type: 'request', cmd: 'syncLinkAnchors', payload: { anchors } });
  flushRaf();

  const anchorMsg = signals.find(msg => msg.type === 'anchor-points');
  const linkMsg = signals.find(msg => msg.type === 'link-anchors');
  for (const item of cases) {
    assert.equal(anchorMsg?.points?.[`n-${item.id}`], null, item.id);
    assert.equal(linkMsg?.anchors?.[`l-${item.id}`]?.status, 'offscreen', item.id);
  }
});

test('[业务] link-anchors + status-sampler：按文案查找复用连通节点缓存避免每帧 querySelectorAll，连续滚动延后至滚动停顿采样', async () => {
  const { createLinkAnchorsController } = await import('../src/bridge/link-anchors.js');
  const { createStatusSampler } = await import('../src/bridge/status-sampler.js');
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedRaf = globalThis.requestAnimationFrame;
  const savedCancelRaf = globalThis.cancelAnimationFrame;
  const savedSetTimeout = globalThis.setTimeout;
  const savedClearTimeout = globalThis.clearTimeout;
  const savedElement = globalThis.Element;
  const savedGetComputedStyle = globalThis.getComputedStyle;

  let qsaStarCalls = 0;
  let getImageDataCalls = 0;
  let btnTop = 200;
  const rafMap = new Map();
  let nextRafId = 0;
  const timerMap = new Map();
  let nextTimerId = 0;

  class FakeEl {}
  globalThis.Element = FakeEl;
  const btn = Object.assign(new FakeEl(), {
    nodeType: 1,
    tagName: 'BUTTON',
    localName: 'button',
    isConnected: true,
    parentElement: null,
    textContent: '立即下单',
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
    contains: other => other === btn,
    matches: sel => sel.includes('button'),
    getBoundingClientRect: () => ({ left: 20, top: btnTop, right: 180, bottom: btnTop + 44, width: 160, height: 44 }),
  });
  const topHeader = Object.assign(new FakeEl(), {
    nodeType: 1,
    tagName: 'DIV',
    localName: 'div',
    parentElement: null,
    closest: () => null,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 390, bottom: 60, width: 390, height: 60 }),
  });

  globalThis.innerWidth = 390;
  globalThis.innerHeight = 844;
  globalThis.getComputedStyle = () => ({
    display: 'block', visibility: 'visible', opacity: '1', backgroundImage: 'none', backgroundColor: 'rgb(15, 23, 42)',
    getPropertyValue: () => '',
  });
  globalThis.window = { innerWidth: 390, innerHeight: 844, addEventListener() {} };
  globalThis.document = {
    hidden: false,
    documentElement: {},
    body: {},
    addEventListener() {},
    querySelectorAll: sel => {
      if (sel === '*') { qsaStarCalls += 1; return [btn]; }
      return [];
    },
    elementsFromPoint: () => [topHeader],
    createElement: tag => (tag === 'canvas' ? {
      width: 1,
      height: 1,
      getContext: () => ({
        fillStyle: '#000',
        clearRect() {},
        fillRect() {},
        getImageData: () => { getImageDataCalls += 1; return { data: [15, 23, 42, 255] }; },
      }),
    } : {}),
  };
  globalThis.location = { pathname: '/shop', href: 'http://app.local/shop' };
  globalThis.requestAnimationFrame = fn => { const id = ++nextRafId; rafMap.set(id, fn); return id; };
  globalThis.cancelAnimationFrame = id => { rafMap.delete(id); };
  globalThis.setTimeout = (fn, ms) => { const id = ++nextTimerId; timerMap.set(id, { fn, ms }); return id; };
  globalThis.clearTimeout = id => { timerMap.delete(id); };

  const flushRaf = () => {
    for (const [id, fn] of [...rafMap.entries()]) { rafMap.delete(id); fn(); }
  };

  try {
    const linkSignals = [];
    const linkCtrl = createLinkAnchorsController(
      { miyooOverlaySelector: '[data-miyoo-overlay]', sandboxed: false, cleanURL: () => '/shop' },
      { binding: { frameId: 'f1', token: 't1' } },
      {
        signal: (type, detail) => linkSignals.push({ type, detail }),
        find: () => null,
        forEachClippingAncestor: () => true,
        getNestedFrames: () => new Map(),
        nestedDocument: () => null,
        nestedPost: () => {},
      },
    );
    linkCtrl.syncLinkAnchors({ anchors: [{ id: 'e-buy', anchor: { text: '立即下单', route: '/shop' } }] });
    flushRaf();
    assert.equal(qsaStarCalls, 1);

    // 连续滚动 + hover 查找：复用连通节点缓存，零额外 querySelectorAll('*')
    for (let i = 0; i < 6; i += 1) {
      btnTop -= 15;
      linkCtrl.flushLinkAnchors();
      assert.equal(linkCtrl.findMatchingLinkAnchor(btn)?.id, 'e-buy');
    }
    assert.equal(qsaStarCalls, 1, '节点仍连通且 DOM 结构未变时应命中文本缓存，不每帧重扫全树');

    // 状态栏采样：连续滚动期间延后采样，滚动停顿后才执行 getImageData
    let clock = 500;
    const statusSignals = [];
    const sampler = createStatusSampler({
      binding: { frameId: 'f1', token: 't1' },
      boardTheme: 'light',
      currentSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      isPc: false,
      miyooOverlaySelector: '[data-miyoo-overlay]',
      signal: (type, detail) => statusSignals.push({ type, detail }),
    }, { scanQuoted: (_s, i) => i + 1, now: () => clock });

    for (let i = 0; i < 5; i += 1) {
      clock += 16;
      sampler.notifyScrollActivity();
      sampler.scheduleStatusSample();
      flushRaf();
    }
    assert.equal(getImageDataCalls, 0, '连续滚动期间不得执行 getImageData 采样');
    assert.equal(timerMap.size, 1, '仅保留最后一次滚动停顿定时器');

    // 滚动停顿到期：单次完成采样上报
    const [, idleEntry] = [...timerMap.entries()][0];
    timerMap.clear();
    idleEntry.fn();
    flushRaf();
    assert.ok(getImageDataCalls > 0);
    assert.equal(statusSignals.length, 1);
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.requestAnimationFrame = savedRaf;
    globalThis.cancelAnimationFrame = savedCancelRaf;
    globalThis.setTimeout = savedSetTimeout;
    globalThis.clearTimeout = savedClearTimeout;
    globalThis.Element = savedElement;
    globalThis.getComputedStyle = savedGetComputedStyle;
  }
});
