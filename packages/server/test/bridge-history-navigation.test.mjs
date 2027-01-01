import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { startFrameLoader } from '../src/domains/proxy-snapshot/frame-loader.mjs';
import { CANVAS_HOSTNAME } from '../src/domains/kernel/control.mjs';
import { appOrigin, bridge, layerHistoryBridge, linkBridge, source, stackBridge, style } from './helpers/bridge-harness.mjs';

test('[业务] 无 window.navigation 时通过 history.state.__miyooLayerSeq 精确追踪 pushState、前进后退与 hash 返回次数', async () => {
  const listeners = new Map();
  const docListeners = new Map();
  const signals = [];
  const origin = appOrigin;
  const canvasOrigin = 'http://127.0.0.1:47631';
  const parent = { postMessage: message => signals.push(message) };
  const entries = [{ url: `${origin}/home`, state: null }];
  let index = 0;
  let nativeBackCalls = 0;
  const location = {
    get href() { return entries[index].url; },
    get pathname() { return new URL(entries[index].url).pathname; },
    get search() { return new URL(entries[index].url).search; },
    get hash() { return new URL(entries[index].url).hash; },
    origin,
  };
  const history = {
    get state() { return entries[index].state; },
    pushState(state, _title, url) {
      const nextUrl = new URL(String(url), entries[index].url).href;
      entries.splice(index + 1, entries.length - index - 1, { url: nextUrl, state: state ?? null });
      index += 1;
    },
    replaceState(state, _title, url) {
      const nextUrl = url ? new URL(String(url), entries[index].url).href : entries[index].url;
      entries[index] = { url: nextUrl, state: state ?? null };
    },
    back() {
      nativeBackCalls += 1;
      if (index > 0) {
        const prevHash = location.hash;
        index -= 1;
        listeners.get('popstate')?.({ state: entries[index].state });
        if (location.hash !== prevHash) listeners.get('hashchange')?.({});
      }
    },
    forward() {
      if (index + 1 < entries.length) {
        const prevHash = location.hash;
        index += 1;
        listeners.get('popstate')?.({ state: entries[index].state });
        if (location.hash !== prevHash) listeners.get('hashchange')?.({});
      }
    },
    go(delta) {
      const target = index + (Number(delta) || 0);
      if (target >= 0 && target < entries.length) {
        if (delta < 0) nativeBackCalls += 1;
        index = target;
        listeners.get('popstate')?.({ state: entries[index].state });
      }
    },
  };
  const windowObj = {
    parent, origin, innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener() {},
  };
  const documentObj = {
    documentElement: { hasAttribute: () => false, setAttribute() {}, append() {}, style: style(), scrollWidth: 390, scrollHeight: 844 },
    body: { style: style(), append() {} },
    title: 'App', readyState: 'loading',
    currentScript: { dataset: { miyooCanvasOrigin: canvasOrigin, miyooThemeParam: 'theme', miyooTestHooks: 'true' } },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (name, fn) => docListeners.set(name, fn),
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
    styleSheets: [],
  };
  const sandbox = {
    window: windowObj, document: documentObj, URL, location, history,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { fn(); return 1; },
    cancelAnimationFrame() {},
    setTimeout: fn => { fn(); return 1; },
    clearTimeout() {},
    devicePixelRatio: 1, CSS: { supports: () => true }, crypto: globalThis.crypto,
    getComputedStyle: () => style(),
  };
  runInNewContext(source, sandbox);
  const send = data => listeners.get('message')({
    source: parent, origin: canvasOrigin, data: { channel: 'miyoo-bridge/1', frameId: 'f1', token: 't1', ...data },
  });
  let reqSeq = 0;
  const navigateBack = () => send({
    type: 'request', id: `nav-${++reqSeq}`, cmd: 'navigate', payload: { action: 'back' },
  });

  await send({ type: 'init' });
  await send({
    type: 'safeAreaUpdate',
    safeArea: { top: 47, right: 0, bottom: 0, left: 0 },
    isPc: false,
    stackEnabled: true,
    hasStackParent: true,
  });

  // 1) pushState -> back -> forward -> back -> 再 back 才发 pop-page
  history.pushState({ page: 1 }, '', '/step-1');
  history.back(); // 回到 /home（索引 0，有内部历史可消费）
  assert.equal(nativeBackCalls, 1);
  assert.equal(signals.filter(m => m.type === 'pop-page').length, 0);

  history.forward(); // 前进到 /step-1，seq 恢复到 1，应重新允许一次层内 back
  history.back(); // 通过补丁后的 history.back()：消费层内历史回到 /home
  assert.equal(nativeBackCalls, 2);
  assert.equal(signals.filter(m => m.type === 'pop-page').length, 0);

  // 已在层根部（seq === baseSeq），再次通过 host-navigate back 返回应触发 pop-page
  await navigateBack();
  assert.equal(signals.filter(m => m.type === 'pop-page').length, 1);

  // 2) hash 导航两次（#a -> #b）后，连续两次 back 都消费层内历史，第三次才 pop-page
  entries.splice(index + 1, entries.length - index - 1, { url: `${origin}/home#a`, state: null });
  index += 1;
  listeners.get('hashchange')?.({});
  entries.splice(index + 1, entries.length - index - 1, { url: `${origin}/home#b`, state: null });
  index += 1;
  listeners.get('hashchange')?.({});

  await navigateBack();
  assert.equal(signals.filter(m => m.type === 'pop-page').length, 1);
  await navigateBack();
  assert.equal(signals.filter(m => m.type === 'pop-page').length, 1);
  await navigateBack();
  assert.equal(signals.filter(m => m.type === 'pop-page').length, 2);
});

const plain = value => JSON.parse(JSON.stringify(value));

test('[代理] 普通网页与 host:browser 的历史状态原样透传，不写入内部层序号', async () => {
  for (const [label, container] of [['无容器声明', null], ['host:browser 容器', { kind: 'browser', vars: {} }]]) {
    for (const stack of [{}, { stackEnabled: false, hasStackParent: false }]) {
      const tag = `${label} ${JSON.stringify(stack)}`;
      const b = layerHistoryBridge({ container });
      // 初始 state 为 null 时，加载完成后仍是 null，没有被替换成带内部字段的对象。
      assert.strictEqual(b.history.state, null, `${tag}：初始 state 应保持 null`);
      assert.equal(b.received.length, 0, `${tag}：加载不应调用 replaceState`);
      await b.bind(stack);
      assert.strictEqual(b.history.state, null, `${tag}：绑定后 state 应保持 null`);
      assert.equal(b.received.length, 0, `${tag}：绑定不应调用 replaceState`);

      const pushed = { page: 1, nested: { list: [1, 2] } };
      b.history.pushState(pushed, '', '/step-1');
      assert.strictEqual(b.received.at(-1).state, pushed, `${tag}：pushState 应原对象透传`);
      assert.deepStrictEqual(Object.keys(b.history.state).map(String), ['page', 'nested']);

      const replaced = { page: 1, scroll: 120 };
      b.history.replaceState(replaced, '', '/step-1');
      assert.strictEqual(b.received.at(-1).state, replaced, `${tag}：replaceState 应原对象透传`);
      assert.deepStrictEqual(plain(b.history.state), { page: 1, scroll: 120 });

      b.history.pushState(null, '', '/step-2');
      assert.strictEqual(b.history.state, null, `${tag}：pushState(null) 读回仍为 null`);
      b.history.replaceState(undefined, '', '/step-2');
      assert.strictEqual(b.received.at(-1).state, undefined);
      b.history.pushState('原始字符串', '', '/step-3');
      assert.strictEqual(b.history.state, '原始字符串');
      b.history.pushState([1, 2], '', '/step-4');
      assert.deepStrictEqual(plain(b.history.state), [1, 2]);

      // hash 跳转：浏览器新增条目，桥不得替换其 state。
      const replaceCalls = b.received.filter(item => item.name === 'replaceState').length;
      b.hashTo('#a');
      b.hashTo('#b');
      assert.strictEqual(b.history.state, null, `${tag}：hash 跳转后 state 保持 null`);
      assert.equal(b.received.filter(item => item.name === 'replaceState').length, replaceCalls, `${tag}：hash 跳转不应调用 replaceState`);
      for (const entry of b.entries) {
        assert.ok(!JSON.stringify(entry.state ?? null).includes('__miyooLayerSeq'), `${tag}：条目不应含内部层序号`);
      }
    }
  }

  // 初始 history.state 为对象时同样原样保留
  const initial = { restored: true, items: [1, 2, 3] };
  const objBridge = layerHistoryBridge({ initialState: initial });
  assert.strictEqual(objBridge.history.state, initial);
  await objBridge.bind({ stackEnabled: false });
  assert.strictEqual(objBridge.history.state, initial);
  assert.equal(objBridge.received.length, 0);
});

test('[业务] 服务端声明页面栈时首帧同步接管层内历史，早期 pushState 与层内返回计数不变', async () => {
  const b = layerHistoryBridge({ container: { kind: 'app', vars: {} }, stackHint: true });
  // 宿主还没发任何消息时，初始条目已带层序号，不会丢首帧历史。
  assert.equal(b.history.state?.__miyooLayerSeq, 0);
  // 宿主确认页面栈之前先发生的子页推入，也要计入层内历史。
  b.history.pushState({ page: 1 }, '', '/early-step');
  assert.deepStrictEqual(plain(b.history.state), { page: 1, __miyooLayerSeq: 1 });
  await b.bind({ stackEnabled: true, hasStackParent: true });
  assert.equal(b.history.state.__miyooLayerSeq, 1);
  // 层内有历史：back 由页面自己消费，不弹栈。
  await b.navigateBack();
  assert.equal(b.nativeBackCalls(), 1);
  assert.equal(b.popCount(), 0);
  // 回到层根后再 back 才弹栈。
  await b.navigateBack();
  assert.equal(b.nativeBackCalls(), 1);
  assert.equal(b.popCount(), 1);
});

test('[业务] 宿主声明页面栈后才接管层内历史，初始条目补写层序号并保留原有字段', async () => {
  const b = layerHistoryBridge({ initialState: { keep: 'me' } });
  assert.deepStrictEqual(plain(b.history.state), { keep: 'me' });
  await b.bind({ stackEnabled: true, hasStackParent: true });
  assert.deepStrictEqual(plain(b.history.state), { keep: 'me', __miyooLayerSeq: 0 });
  b.history.pushState({ page: 1 }, '', '/step-1');
  assert.deepStrictEqual(plain(b.history.state), { page: 1, __miyooLayerSeq: 1 });
  b.hashTo('#x');
  assert.deepStrictEqual(plain(b.history.state), { __miyooLayerSeq: 2 });
});

test('[业务] 页面栈被宿主声明为非启用后，不再向后续历史状态写入层序号', async () => {
  const b = layerHistoryBridge({ container: { kind: 'app', vars: {} }, stackHint: true });
  await b.bind({ stackEnabled: false });
  const pushed = { page: 2 };
  b.history.pushState(pushed, '', '/step-2');
  assert.strictEqual(b.received.at(-1).state, pushed);
  assert.deepStrictEqual(plain(b.history.state), { page: 2 });
  b.history.replaceState({ page: 2, scroll: 5 }, '', '/step-2');
  assert.deepStrictEqual(plain(b.history.state), { page: 2, scroll: 5 });
});

test('[业务] 无容器声明的 App 宿主同样靠服务端标记在首帧接管，无标记的 App 容器（navigation: single）原样透传', async () => {
  // host:app-ios 且服务未声明容器：只有标记，没有 data-miyoo-container。
  const hosted = layerHistoryBridge({ stackHint: true });
  assert.deepStrictEqual(plain(hosted.history.state), { __miyooLayerSeq: 0 });
  hosted.history.pushState({ page: 1 }, '', '/early-step');
  assert.deepStrictEqual(plain(hosted.history.state), { page: 1, __miyooLayerSeq: 1 });
  await hosted.bind({ stackEnabled: true, hasStackParent: true });
  await hosted.navigateBack();
  assert.equal(hosted.nativeBackCalls(), 1);
  assert.equal(hosted.popCount(), 0);
  await hosted.navigateBack();
  assert.equal(hosted.popCount(), 1);

  // App 容器但 navigation: single：服务端不下发标记，初始 state 与后续写入全部原样。
  const single = layerHistoryBridge({ container: { kind: 'app', vars: {} } });
  assert.strictEqual(single.history.state, null);
  assert.equal(single.received.length, 0);
  await single.bind({ stackEnabled: false });
  const pushed = { page: 1 };
  single.history.pushState(pushed, '', '/step-1');
  assert.strictEqual(single.received.at(-1).state, pushed);
  single.hashTo('#a');
  assert.strictEqual(single.history.state, null);
  assert.equal(single.received.filter(item => item.name === 'replaceState').length, 0);
});

test('[业务] 页面桥补 App 参数时逐字保留原始业务查询串且不重写已有参数', () => {
  const listeners = new Map();
  const docListeners = new Map();
  const origin = appOrigin;
  const canvasOrigin = 'http://127.0.0.1:47631';
  const parent = { postMessage() {} };
  let currentHref = `${origin}/page?name=a%20b&flag&v=~&term=why?&__miyoo_board=b1#sec`;
  const location = {
    get href() { return currentHref; },
    get pathname() { return new URL(currentHref).pathname; },
    get search() { return new URL(currentHref).search; },
    get hash() { return new URL(currentHref).hash; },
    origin,
  };
  const history = {
    state: null,
    back() {}, forward() {}, go() {}, pushState() {},
    replaceState(_state, _title, url) {
      currentHref = new URL(String(url), currentHref).href;
    },
  };
  const container = {
    kind: 'app',
    query: { client_type: '${clientType}', name: 'should-not-overwrite' },
    fullscreen: { param: 'navigatorType', value: '2' },
    vars: { clientType: 'ios' },
  };
  const windowObj = {
    parent, origin, name: '', innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0,
    addEventListener: (n, fn) => listeners.set(n, fn),
    removeEventListener() {},
  };
  const documentObj = {
    documentElement: { hasAttribute: () => false, setAttribute() {}, append() {}, style: style(), scrollWidth: 390, scrollHeight: 844 },
    body: { style: style(), append() {} },
    title: 'App', readyState: 'loading',
    currentScript: {
      dataset: {
        miyooCanvasOrigin: canvasOrigin,
        miyooBoard: 'b1',
        miyooContainer: JSON.stringify(container),
      },
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (n, fn) => docListeners.set(n, fn),
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
    styleSheets: [],
  };
  runInNewContext(source, {
    window: windowObj, document: documentObj, URL, location, history,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { fn(); return 1; },
    cancelAnimationFrame() {},
    devicePixelRatio: 1, CSS: { supports: () => true }, crypto: globalThis.crypto,
    getComputedStyle: () => style(),
  });
  assert.equal(location.search, '?name=a%20b&flag&v=~&term=why?&client_type=ios&navigatorType=2');
  assert.equal(location.hash, '#sec');
  assert.equal(windowObj.name, '');
});

test('[业务] 切换路由清理旧页面的内联预览，迟到的同选择器写入被拒绝', async () => {
  const { bind, apply, inline, navigate } = bridge();
  await bind();
  const patch = route => apply({}, { payload: { selector: '#target', patch: { color: 'blue' }, route } });
  assert.ok((await patch('/')).result);
  assert.equal(inline.getPropertyValue('color'), 'blue');
  navigate('#detail');
  assert.equal(inline.getPropertyValue('color'), 'red');
  assert.equal((await patch('/')).result, null);
  assert.equal(inline.getPropertyValue('color'), 'red');
  assert.ok((await patch('/#detail')).result);
  assert.equal(inline.getPropertyValue('color'), 'blue');
  navigate('');
  assert.equal(inline.getPropertyValue('color'), 'red');
});

test('[业务] 恢复请求到达前已滚动或已切换路由时不覆盖，用户显式滚动仍可用', async () => {
  const { send, window } = linkBridge();
  await send({ type: 'init' });
  window.scrollTo = ({ top }) => { window.scrollY = top; };
  const scroll = (y, restoreRoute) => send({
    id: String(y), type: 'request', cmd: 'scrollTo', payload: { x: 0, y, restoreRoute },
  });
  await scroll(100, '/home#detail');
  assert.equal(window.scrollY, 0);
  await scroll(460, '/home');
  assert.equal(window.scrollY, 460);
  window.scrollY = 190;
  await scroll(340, '/home');
  assert.equal(window.scrollY, 190);
  await scroll(42);
  assert.equal(window.scrollY, 42);
});

test('[业务] navigation：非页面栈普通 H5（!stackEnabled）绝不拦截 MPA 二级页业务返回按钮调用的 history.back()，回退至首层无历史边界才通知', async () => {
  const { createNavigationModule } = await import('../src/bridge/navigation.js');
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedHistory = globalThis.history;
  const savedSession = globalThis.sessionStorage;

  const sessionMap = new Map();
  globalThis.sessionStorage = {
    getItem: k => sessionMap.get(k) ?? null,
    setItem: (k, v) => sessionMap.set(k, String(v)),
    removeItem: k => sessionMap.delete(k),
  };

  function bootMpaPage(pathname, onNativeBack) {
    const signals = [];
    const loc = { href: `${appOrigin}${pathname}`, pathname, search: '', hash: '', origin: appOrigin };
    const hist = { state: null, back: onNativeBack, forward() {}, go() {}, pushState() {}, replaceState() {} };
    globalThis.window = { origin: appOrigin, innerWidth: 390, innerHeight: 844, addEventListener() {}, removeEventListener() {} };
    globalThis.document = { referrer: '', documentElement: {}, addEventListener() {}, removeEventListener() {} };
    globalThis.location = loc;
    globalThis.history = hist;
    const state = {
      canvasOrigin: 'http://canvas.local',
      binding: { frameId: 'f-mpa', token: 't-mpa' },
      isPc: false,
      stackEnabled: false,
      stackDeclared: true,
      hasStackParent: false,
      themeParam: '',
    };
    const env = { script: { dataset: { miyooBoard: 'b-mpa' } }, boardId: 'b-mpa', miyooOverlaySelector: '', later: () => 0, unlater: () => {} };
    createNavigationModule(env, state, {
      signal: (type, detail) => signals.push({ type, detail }),
      find: () => null,
      selectorOf: () => '',
      presentationOf: () => 'push',
      updatePage: () => {},
    });
    return { hist, signals };
  }

  try {
    let nativeBacks = 0;
    // 1. 首层 /list 加载（无前置历史）
    bootMpaPage('/list', () => { nativeBacks += 1; });

    // 2. MPA 整页跳转加载二级页 /detail：点击二级页返回按钮调用 history.back() 必须直接放行原生返回，绝不发 POP_PAGE 或拦截吞掉
    const detailPage = bootMpaPage('/detail', () => { nativeBacks += 1; });
    detailPage.hist.back();
    assert.equal(nativeBacks, 1, 'MPA 二级页 history.back() 必须放行给浏览器原生回退');
    assert.equal(detailPage.signals.filter(s => s.type === 'pop-page').length, 0);
    assert.equal(detailPage.signals.filter(s => s.type === 'back-boundary').length, 0);

    // 3. 浏览器原生回退重新加载首层 /list 后，再次按返回才触发无历史边界通知
    const backAtRoot = bootMpaPage('/list', () => { nativeBacks += 1; });
    backAtRoot.hist.back();
    assert.equal(nativeBacks, 1);
    assert.equal(backAtRoot.signals.filter(s => s.type === 'back-boundary').length, 1);
    assert.equal(backAtRoot.signals.filter(s => s.type === 'pop-page').length, 0);
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.history = savedHistory;
    globalThis.sessionStorage = savedSession;
  }
});

test('[业务] navigation：App 页面栈模式下 __miyooLayerSeq 同步镜像至 sessionStorage，兼容数组与原始值类型的 history.state', async () => {
  const { createNavigationModule } = await import('../src/bridge/navigation.js');
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedHistory = globalThis.history;
  const savedSession = globalThis.sessionStorage;

  const sessionMap = new Map();
  const winListeners = new Map();
  const signals = [];
  const entries = [{ href: `${appOrigin}/home`, state: ['init-array'] }];
  let idx = 0;
  let nativeBacks = 0;

  globalThis.sessionStorage = {
    getItem: k => sessionMap.get(k) ?? null,
    setItem: (k, v) => sessionMap.set(k, String(v)),
    removeItem: k => sessionMap.delete(k),
  };
  globalThis.location = {
    get href() { return entries[idx].href; },
    get pathname() { return new URL(entries[idx].href).pathname; },
    search: '',
    hash: '',
    origin: appOrigin,
  };
  globalThis.history = {
    get state() { return entries[idx].state; },
    pushState(st, _u, url) {
      entries.splice(idx + 1, entries.length - idx - 1, { href: new URL(String(url), entries[idx].href).href, state: st });
      idx += 1;
    },
    replaceState(st, _u, url) {
      entries[idx] = { href: url ? new URL(String(url), entries[idx].href).href : entries[idx].href, state: st };
    },
    back() {
      nativeBacks += 1;
      if (idx > 0) {
        idx -= 1;
        winListeners.get('popstate')?.({ state: entries[idx].state });
      }
    },
    forward() {},
    go() {},
  };
  globalThis.window = {
    origin: appOrigin,
    innerWidth: 390,
    innerHeight: 844,
    addEventListener: (name, fn) => winListeners.set(name, fn),
    removeEventListener() {},
  };
  globalThis.document = { referrer: '', documentElement: {}, addEventListener() {}, removeEventListener() {} };

  try {
    const state = {
      canvasOrigin: 'http://canvas.local',
      binding: { frameId: 'f-seq', token: 't-seq' },
      isPc: false,
      stackEnabled: true,
      stackDeclared: true,
      hasStackParent: true,
      themeParam: '',
    };
    const env = { script: { dataset: { miyooBoard: 'b-seq', miyooStack: 'true' } }, boardId: 'b-seq', miyooOverlaySelector: '', later: () => 0, unlater: () => {} };
    createNavigationModule(env, state, {
      signal: (type, detail) => signals.push({ type, detail }),
      find: () => null,
      selectorOf: () => '',
      presentationOf: () => 'push',
      updatePage: () => {},
    });

    // pushState 传入数组与字符串原始值：不篡改原 state 类型，同时同步镜像层序号至 sessionStorage
    globalThis.history.pushState([1, 2, 3], '', '/arr-step');
    assert.equal(Array.isArray(globalThis.history.state), true);
    assert.deepEqual(globalThis.history.state, [1, 2, 3]);

    globalThis.history.pushState('primitive-step', '', '/str-step');
    assert.equal(globalThis.history.state, 'primitive-step');
    const mirrored = JSON.parse(sessionMap.get('__miyooLayerSeq:b-seq'));
    assert.equal(mirrored.currentSeq, 2);

    // 连续两次 back 均准确消费层内历史，第三次到达层根才触发 POP_PAGE
    globalThis.history.back();
    assert.equal(nativeBacks, 1);
    assert.equal(signals.filter(s => s.type === 'pop-page').length, 0);

    globalThis.history.back();
    assert.equal(nativeBacks, 2);
    assert.equal(signals.filter(s => s.type === 'pop-page').length, 0);

    globalThis.history.back();
    assert.equal(nativeBacks, 2);
    assert.equal(signals.filter(s => s.type === 'pop-page').length, 1);
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.history = savedHistory;
    globalThis.sessionStorage = savedSession;
  }
});
