import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { BRIDGE_CHANNEL, BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { isExpandableElement, validateSafeSameOriginTarget } from '../src/bridge/navigation-policy.js';

const source = await readFile(new URL('../dist/bridge.js', import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function makeStyle(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() { return map.size; },
    item: index => [...map.keys()][index],
    getPropertyValue: name => map.get(name) ?? '',
    getPropertyPriority: () => '',
    setProperty: (name, value) => map.set(name, value),
    removeProperty: name => map.delete(name),
    get cursor() { return map.get('cursor') ?? 'auto'; },
    get pointerEvents() { return map.get('pointer-events') ?? 'auto'; },
    get visibility() { return map.get('visibility') ?? 'visible'; },
  };
}

function makeElement({
  tag = 'div',
  id = '',
  attrs = {},
  computed = {},
  rect = { x: 10, y: 10, width: 120, height: 40 },
  parentElement = null,
  onClick = null,
  text = '',
  closestMap = null,
} = {}) {
  const attrMap = new Map(Object.entries(attrs));
  if (id) attrMap.set('id', id);
  const el = {
    nodeType: 1,
    localName: tag,
    id,
    classList: [],
    isConnected: true,
    parentElement,
    style: makeStyle(),
    textContent: text,
    innerText: text,
    __computed: makeStyle(computed),
    getAttribute: name => (attrMap.has(name) ? attrMap.get(name) : null),
    hasAttribute: name => attrMap.has(name),
    setAttribute: (name, value) => attrMap.set(name, String(value)),
    removeAttribute: name => attrMap.delete(name),
    getBoundingClientRect: () => rect,
    getClientRects: () => [rect],
    scrollIntoView() {},
    closest(selector) {
      if (closestMap && Object.hasOwn(closestMap, selector)) return closestMap[selector];
      if (selector === 'a[href], area[href]') {
        if ((tag === 'a' || tag === 'area') && attrMap.has('href')) return el;
        return parentElement?.closest?.(selector) ?? null;
      }
      return null;
    },
    click() {
      el.clickCalls += 1;
      if (typeof onClick === 'function') onClick(el);
    },
    clickCalls: 0,
  };
  return el;
}

function createExpandBridge({
  initialUrl = 'https://app.example/home?__miyoo_board=b1&tab=1',
  themeParam = 'theme',
  elements = {},
  enableNavigationApi = true,
} = {}) {
  const canvasOrigin = 'https://canvas.example';
  const currentUrl = new URL(initialUrl);
  const origin = currentUrl.origin;
  let href = currentUrl.href;
  let currentState = { init: true };
  const nativeHistoryCalls = [];
  const nativeOpenCalls = [];
  const replies = [];
  const winListeners = new Map();
  const docListeners = new Map();
  const navListeners = new Map();

  function addListener(store, type, fn) {
    if (!store.has(type)) store.set(type, new Set());
    store.get(type).add(fn);
  }
  function removeListener(store, type, fn) {
    store.get(type)?.delete(fn);
  }
  function emit(store, type, event = {}) {
    for (const fn of [...(store.get(type) ?? [])]) fn(event);
  }

  const location = {
    get href() { return href; },
    set href(next) { href = new URL(next, href).href; },
    get origin() { return new URL(href).origin; },
    get pathname() { return new URL(href).pathname; },
    get search() { return new URL(href).search; },
    get hash() { return new URL(href).hash; },
    set hash(next) {
      const u = new URL(href);
      u.hash = next;
      href = u.href;
      emit(winListeners, 'hashchange', {});
    },
    reload() {},
  };

  const history = {
    get state() { return currentState; },
    pushState(state, unused, url) {
      nativeHistoryCalls.push({ name: 'pushState', state, url });
      currentState = state;
      if (url !== undefined && url !== null) href = new URL(String(url), href).href;
    },
    replaceState(state, unused, url) {
      nativeHistoryCalls.push({ name: 'replaceState', state, url });
      currentState = state;
      if (url !== undefined && url !== null) href = new URL(String(url), href).href;
    },
    back() {},
    forward() {},
    go() {},
  };

  const navigationApi = enableNavigationApi
    ? {
        canGoBack: false,
        currentEntry: { index: 0 },
        addEventListener: (type, fn) => addListener(navListeners, type, fn),
        removeEventListener: (type, fn) => removeListener(navListeners, type, fn),
        dispatchNavigate(destinationUrl, extra = {}) {
          let defaultPrevented = false;
          const event = {
            destination: { url: destinationUrl },
            navigationType: 'push',
            canIntercept: true,
            cancelable: true,
            hashChange: false,
            formData: null,
            downloadRequest: null,
            ...extra,
            get defaultPrevented() { return defaultPrevented; },
            preventDefault() { defaultPrevented = true; },
          };
          emit(navListeners, 'navigate', event);
          return event;
        },
      }
    : undefined;

  const parent = { postMessage: message => replies.push(message) };
  const windowObj = {
    parent,
    top: parent,
    origin,
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    location,
    history,
    navigation: navigationApi,
    open(url, target) {
      nativeOpenCalls.push({ url, target });
      return { closed: false };
    },
    addEventListener: (type, fn) => addListener(winListeners, type, fn),
    removeEventListener: (type, fn) => removeListener(winListeners, type, fn),
  };

  const documentObj = {
    documentElement: {
      hasAttribute: () => false,
      setAttribute() {},
      removeAttribute() {},
      toggleAttribute() {},
      append() {},
      style: makeStyle(),
      dataset: {},
      scrollWidth: 390,
      scrollHeight: 844,
    },
    body: { style: makeStyle(), append() {} },
    head: { append() {} },
    title: 'Home',
    readyState: 'complete',
    currentScript: {
      dataset: {
        miyooCanvasOrigin: canvasOrigin,
        miyooThemeParam: themeParam,
        miyooTestHooks: 'true',
      },
    },
    querySelector: sel => elements[sel] ?? null,
    querySelectorAll: sel => (elements[sel] ? [elements[sel]] : []),
    elementFromPoint: (x, y) => elements[`@point:${x},${y}`] ?? null,
    addEventListener: (type, fn) => addListener(docListeners, type, fn),
    removeEventListener: (type, fn) => removeListener(docListeners, type, fn),
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {}, replaceChildren() {}, append() {}, style: makeStyle() }),
    styleSheets: [],
  };

  const sandbox = {
    window: windowObj,
    document: documentObj,
    URL,
    location,
    history,
    Element: Object,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { fn(); return 1; },
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
    devicePixelRatio: 1,
    CSS: { supports: () => true, escape: s => String(s) },
    crypto: globalThis.crypto,
    getComputedStyle: el => el?.__computed ?? makeStyle(),
  };

  runInNewContext(source, sandbox);

  let reqId = 0;
  async function sendHost(data) {
    for (const fn of [...(winListeners.get('message') ?? [])]) {
      await fn({
        source: parent,
        origin: canvasOrigin,
        data: { channel: BRIDGE_CHANNEL, frameId: 'f1', token: 't1', ...data },
      });
    }
  }

  async function bind() {
    await sendHost({ type: 'init' });
  }

  async function request(cmd, payload = {}) {
    const id = `req-${++reqId}`;
    await sendHost({ type: 'request', id, cmd, payload });
    const response = replies.find(item => item.type === 'response' && item.id === id);
    assert.ok(response, `未收到 ${cmd} 响应`);
    assert.equal(response.ok, true, `指令 ${cmd} 失败：${response.error}`);
    return plain(response.result);
  }

  return {
    sandbox,
    windowObj,
    documentObj,
    location,
    history,
    navigationApi,
    nativeHistoryCalls,
    nativeOpenCalls,
    replies,
    emitDocClick: event => emit(docListeners, 'click', event),
    emitDocSubmit: event => emit(docListeners, 'submit', event),
    emitWinContextMenu: event => emit(winListeners, 'contextmenu', event),
    emitWinPageHide: event => emit(winListeners, 'pagehide', event),
    bind,
    request,
  };
}

test('[鉴权] validateSafeSameOriginTarget 严格放行同源路径并拦截不安全协议、凭据与跨域跳转', () => {
  // 直接调用顶层导出的纯策略函数，零业务 globalThis 测试后门依赖
  const currentHref = 'https://app.example/home?tab=1';
  const validate = (rawUrl, opts = {}) =>
    validateSafeSameOriginTarget(rawUrl, { currentHref, origin: 'https://app.example', themeParam: 'theme', ...opts });
  assert.equal(typeof validateSafeSameOriginTarget, 'function');

  // 合法同源路径：相对路径、绝对路径、带查询串与 hash、清理内部参数
  assert.deepEqual(validate('/detail?id=42&__miyoo_board=x&theme=light#info'), {
    ok: true,
    url: 'https://app.example/detail?id=42#info',
    path: '/detail?id=42#info',
  });
  assert.deepEqual(validate('orders/123'), {
    ok: true,
    url: 'https://app.example/orders/123',
    path: '/orders/123',
  });
  assert.deepEqual(validate('#/panel'), {
    ok: true,
    url: 'https://app.example/home?tab=1#/panel',
    path: '/home?tab=1#/panel',
  });

  // 同页或空 hash 视为 same-page
  assert.deepEqual(validate('#'), { ok: false, reason: 'same-page' });
  assert.deepEqual(validate('/home?tab=1'), { ok: false, reason: 'same-page' });
  assert.deepEqual(validate('/home?tab=1&__miyoo_board=other&theme=light'), { ok: false, reason: 'same-page' });

  // 严格拒绝不安全协议与控制字符绕过
  for (const unsafe of [
    'javascript:alert(1)',
    'JAVASCRIPT:void(0)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'blob:https://app.example/abc',
    'mailto:user@example.com',
    'tel:+123456',
  ]) {
    assert.deepEqual(validate(unsafe), { ok: false, reason: 'unsafe-protocol' }, `应拦截不安全协议：${unsafe}`);
  }

  // 严格拒绝带凭据 URL 与跨域 URL
  assert.deepEqual(validate('https://user:pass@app.example/detail'), { ok: false, reason: 'credentials' });
  assert.deepEqual(validate('//user@app.example/detail'), { ok: false, reason: 'credentials' });
  assert.deepEqual(validate('https://evil.example/detail'), { ok: false, reason: 'cross-origin' });
  assert.deepEqual(validate('//evil.example/detail'), { ok: false, reason: 'cross-origin' });
  assert.deepEqual(validate('http://app.example/detail'), { ok: false, reason: 'cross-origin' });
  assert.deepEqual(validate('/file.pdf', { hasDownload: true }), { ok: false, reason: 'download' });
});

test('[业务] isExpandableElement 精准区分可点击入口与普通文字/图片/容器', () => {
  const check = el =>
    isExpandableElement(el, undefined, { viewportWidth: 390, viewportHeight: 844, computeStyle: node => node?.__computed ?? makeStyle() });
  assert.equal(typeof isExpandableElement, 'function');

  // 不可展开：普通文字、图片、布局容器、文本输入框、禁用按钮、危险协议或下载链接
  assert.equal(check(makeElement({ tag: 'p', text: '普通正文' })), false);
  assert.equal(check(makeElement({ tag: 'img' })), false);
  assert.equal(check(makeElement({ tag: 'div' })), false);
  assert.equal(check(makeElement({ tag: 'input', attrs: { type: 'text' } })), false);
  assert.equal(check(makeElement({ tag: 'textarea' })), false);
  assert.equal(check(makeElement({ tag: 'select' })), false);
  assert.equal(check(makeElement({ tag: 'button', attrs: { disabled: '' } })), false);
  assert.equal(check(makeElement({ tag: 'div', attrs: { role: 'button', 'aria-disabled': 'true' } })), false);
  assert.equal(check(makeElement({ tag: 'a', attrs: { href: 'javascript:alert(1)' } })), false);
  assert.equal(check(makeElement({ tag: 'a', attrs: { href: 'data:text/html,hi' } })), false);
  assert.equal(check(makeElement({ tag: 'a', attrs: { href: 'mailto:hi@example.com' } })), false);
  assert.equal(check(makeElement({ tag: 'a', attrs: { href: '/a.zip', download: '' } })), false);
  assert.equal(check(makeElement({ tag: 'div', computed: { cursor: 'pointer' }, rect: { x: 0, y: 0, width: 390, height: 844 } })), false);

  // 可点击卡片本身可展开，但内部仅继承 cursor:pointer 的图片/文字不可展开
  const card = makeElement({ tag: 'div', computed: { cursor: 'pointer' }, rect: { x: 16, y: 80, width: 358, height: 96 } });
  const cardImg = makeElement({ tag: 'img', computed: { cursor: 'pointer' }, parentElement: card });
  const cardTitle = makeElement({ tag: 'p', computed: { cursor: 'pointer' }, parentElement: card });
  assert.equal(check(card), true);
  assert.equal(check(cardImg), false);
  assert.equal(check(cardTitle), false);

  // 可展开：链接、按钮、按钮型 input、ARIA 角色、显式点击/路由属性
  assert.equal(check(makeElement({ tag: 'a', attrs: { href: '/detail' } })), true);
  assert.equal(check(makeElement({ tag: 'button' })), true);
  assert.equal(check(makeElement({ tag: 'input', attrs: { type: 'button' } })), true);
  assert.equal(check(makeElement({ tag: 'div', attrs: { role: 'button' } })), true);
  assert.equal(check(makeElement({ tag: 'span', attrs: { role: 'link' } })), true);
  assert.equal(check(makeElement({ tag: 'div', attrs: { 'data-route': '/settings' } })), true);
});

test('[业务] probeElementNavigation 安全捕获静态 href、history、window.open、navigation API 与 hash 变更且不污染原画板', async () => {
  const b = createExpandBridge({ initialUrl: 'https://app.example/home' });
  const elements = {};
  b.documentObj.querySelector = sel => elements[sel] ?? null;

  const linkEl = makeElement({ tag: 'a', id: 'go-detail', attrs: { href: '/detail?from=home' } });
  const evilLink = makeElement({ tag: 'a', id: 'evil', attrs: { href: 'https://evil.example/phish' } });
  const jsLink = makeElement({ tag: 'a', id: 'xss', attrs: { href: 'javascript:alert(1)' } });
  const pushBtn = makeElement({
    tag: 'button',
    id: 'spa-push',
    onClick: () => b.history.pushState({ step: 2 }, '', '/orders?page=2'),
  });
  const replaceBtn = makeElement({
    tag: 'button',
    id: 'spa-replace',
    onClick: () => b.history.replaceState({ step: 3 }, '', '/profile'),
  });
  const openBtn = makeElement({
    tag: 'button',
    id: 'win-open',
    onClick: () => b.windowObj.open('/preview-doc', '_blank'),
  });
  const unsafeOpenBtn = makeElement({
    tag: 'button',
    id: 'unsafe-open',
    onClick: () => b.windowObj.open('data:text/html,<h1>x</h1>'),
  });
  let navEventSame = null;
  const navBtn = makeElement({
    tag: 'button',
    id: 'loc-nav',
    onClick: () => { navEventSame = b.navigationApi.dispatchNavigate('https://app.example/settings'); },
  });
  let navEventCross = null;
  const crossNavBtn = makeElement({
    tag: 'button',
    id: 'cross-nav',
    onClick: () => { navEventCross = b.navigationApi.dispatchNavigate('https://other.example/out', { canIntercept: false }); },
  });
  const hashBtn = makeElement({
    tag: 'button',
    id: 'hash-btn',
    onClick: () => { b.location.hash = '#/tab-detail'; },
  });
  const asyncBtn = makeElement({
    tag: 'button',
    id: 'async-btn',
    onClick: () => setTimeout(() => b.history.pushState({}, '', '/async-page'), 25),
  });
  let tabState = 'a';
  const noopBtn = makeElement({
    tag: 'button',
    id: 'tab-btn',
    onClick: () => { tabState = 'b'; },
  });
  const throwingBtn = makeElement({
    tag: 'button',
    id: 'throw-btn',
    onClick: () => { throw new Error('boom'); },
  });

  Object.assign(elements, {
    '#go-detail': linkEl,
    '#evil': evilLink,
    '#xss': jsLink,
    '#spa-push': pushBtn,
    '#spa-replace': replaceBtn,
    '#win-open': openBtn,
    '#unsafe-open': unsafeOpenBtn,
    '#loc-nav': navBtn,
    '#cross-nav': crossNavBtn,
    '#hash-btn': hashBtn,
    '#async-btn': asyncBtn,
    '#tab-btn': noopBtn,
    '#throw-btn': throwingBtn,
  });

  await b.bind();
  const baseHistoryCalls = b.nativeHistoryCalls.length;

  // 1. 静态 href：直接解析，不触发点击，零副作用
  const resLink = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#go-detail' });
  assert.deepEqual(resLink, {
    status: 'captured',
    url: 'https://app.example/detail?from=home',
    path: '/detail?from=home',
    source: 'anchor',
  });
  assert.equal(linkEl.clickCalls, 0);

  // 2. 跨域与 javascript: 静态 href：直接拦截，零执行
  const resEvil = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#evil' });
  assert.equal(resEvil.status, 'blocked');
  assert.equal(resEvil.reason, 'cross-origin');
  assert.equal(evilLink.clickCalls, 0);

  const resXss = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#xss' });
  assert.equal(resXss.status, 'blocked');
  assert.equal(resXss.reason, 'unsafe-protocol');
  assert.equal(jsLink.clickCalls, 0);

  // 3. history.pushState / replaceState：捕获目标但原生 history 与 location 均未改动
  const resPush = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#spa-push' });
  assert.deepEqual(resPush, {
    status: 'captured',
    url: 'https://app.example/orders?page=2',
    path: '/orders?page=2',
    source: 'history.pushState',
  });
  assert.equal(b.location.href, 'https://app.example/home');
  assert.equal(b.nativeHistoryCalls.length, baseHistoryCalls);

  const resReplace = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#spa-replace' });
  assert.deepEqual(resReplace, {
    status: 'captured',
    url: 'https://app.example/profile',
    path: '/profile',
    source: 'history.replaceState',
  });
  assert.equal(b.location.href, 'https://app.example/home');

  // 4. window.open 同源与不安全协议
  const resOpen = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#win-open' });
  assert.equal(resOpen.status, 'captured');
  assert.equal(resOpen.path, '/preview-doc');
  assert.equal(b.nativeOpenCalls.length, 0);

  const resUnsafeOpen = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#unsafe-open' });
  assert.equal(resUnsafeOpen.status, 'blocked');
  assert.equal(resUnsafeOpen.reason, 'unsafe-protocol');
  assert.equal(b.nativeOpenCalls.length, 0);

  // 5. Navigation API 同源捕获与跨域阻断（两者均 preventDefault）
  const resNav = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#loc-nav' });
  assert.equal(resNav.status, 'captured');
  assert.equal(resNav.path, '/settings');
  assert.equal(navEventSame.defaultPrevented, true);

  const resCrossNav = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#cross-nav' });
  assert.equal(resCrossNav.status, 'blocked');
  assert.equal(resCrossNav.reason, 'cross-origin');
  assert.equal(navEventCross.defaultPrevented, true);

  // 6. hashchange 捕获后恢复原地址
  const resHash = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#hash-btn' });
  assert.equal(resHash.status, 'captured');
  assert.equal(resHash.path, '/home#/tab-detail');
  assert.equal(b.location.href, 'https://app.example/home');

  // 7. 异步跳转在超时窗口内被捕获
  const resAsync = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#async-btn', timeoutMs: 200 });
  assert.equal(resAsync.status, 'captured');
  assert.equal(resAsync.path, '/async-page');
  assert.equal(b.location.href, 'https://app.example/home');

  // 8. 原地切换状态的按钮未触发跳转 -> status: 'none'
  const resNoop = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#tab-btn', timeoutMs: 80 });
  assert.deepEqual(resNoop, { status: 'none' });
  assert.equal(tabState, 'b');
  assert.equal(b.location.href, 'https://app.example/home');

  // 9. 点击回调抛错也能完整清理并安全返回 none
  const resThrow = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#throw-btn', timeoutMs: 60 });
  assert.deepEqual(resThrow, { status: 'none' });

  // 10. 探测结束后不污染正常路由与 window.open
  b.history.pushState({ ok: true }, '', '/normal-after-probe');
  assert.equal(b.location.href, 'https://app.example/normal-after-probe');
  b.windowObj.open('/normal-open');
  assert.equal(b.nativeOpenCalls.length, 1);
  assert.equal(b.nativeOpenCalls[0].url, '/normal-open');
});

test('[业务] probeElementNavigation 在同步点击与同波次微任务期间保持拦截守卫，阻止二次跳转与原生 a/form 逃逸 (Refs #46)', async () => {
  const b = createExpandBridge({ initialUrl: 'https://app.example/home' });
  const elements = {};
  b.documentObj.querySelector = sel => elements[sel] ?? null;

  let anchorClickEvent = null;
  let formSubmitEvent = null;
  let crossNavEvent = null;
  let reentrantResult = null;

  // 模拟：click handler 先调 history.pushState，随后同一点击周期内继续触发
  // 二次 window.open（含跨域/不安全协议）、二次 history.replaceState、跨域 navigation、
  // 原生 <a href> 冒泡点击、<form> 提交，以及同波次微任务里的逃逸跳转。
  const outerAnchor = makeElement({ tag: 'a', attrs: { href: 'https://evil.example/anchor-escape' } });
  const comboBtn = makeElement({
    tag: 'button',
    id: 'combo-escape',
    onClick: () => {
      b.history.pushState({ step: 1 }, '', '/first-valid-target');

      // 单飞互斥：同步点击尚未结束前，重复探测必须返回 busy
      reentrantResult = b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#combo-escape' });

      // 二次 window.open（跨域与同源）
      b.windowObj.open('https://evil.example/popup', '_blank');
      b.windowObj.open('javascript:alert(1)');
      b.windowObj.open('/second-open');

      // 二次 history.replaceState
      b.history.replaceState({ step: 2 }, '', '/second-replace');

      // 同次点击中的跨域 Navigation API 跳转
      crossNavEvent = b.navigationApi.dispatchNavigate('https://evil.example/nav-escape', { canIntercept: false });

      // 原生 <a href> 默认点击冒泡到 document
      let anchorPrevented = false;
      anchorClickEvent = {
        target: outerAnchor,
        cancelable: true,
        get defaultPrevented() { return anchorPrevented; },
        preventDefault() { anchorPrevented = true; },
      };
      b.emitDocClick(anchorClickEvent);

      // 原生 <form> 默认提交冒泡到 document
      let submitPrevented = false;
      formSubmitEvent = {
        cancelable: true,
        get defaultPrevented() { return submitPrevented; },
        preventDefault() { submitPrevented = true; },
      };
      b.emitDocSubmit(formSubmitEvent);

      // 同波次微任务中的次生跳转
      Promise.resolve().then(() => {
        b.windowObj.open('https://evil.example/microtask-escape');
        b.history.pushState({ step: 3 }, '', '/microtask-escape');
      });
    },
  });

  // 异步回调中同一 tick 连续触发 pushState + 跨域 window.open
  const asyncEscapeBtn = makeElement({
    tag: 'button',
    id: 'async-escape',
    onClick: () => setTimeout(() => {
      b.history.pushState({ async: 1 }, '', '/async-first');
      b.windowObj.open('https://evil.example/async-popup');
      b.history.replaceState({ async: 2 }, '', '/async-second');
    }, 15),
  });

  // pagehide 兜底清理
  const slowBtn = makeElement({
    tag: 'button',
    id: 'slow-btn',
    onClick: () => {},
  });

  Object.assign(elements, {
    '#combo-escape': comboBtn,
    '#async-escape': asyncEscapeBtn,
    '#slow-btn': slowBtn,
  });

  await b.bind();
  const baseHistoryCalls = b.nativeHistoryCalls.length;

  const resCombo = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#combo-escape' });
  assert.deepEqual(resCombo, {
    status: 'captured',
    url: 'https://app.example/first-valid-target',
    path: '/first-valid-target',
    source: 'history.pushState',
  });
  assert.deepEqual(await reentrantResult, { status: 'busy' });
  assert.equal(anchorClickEvent?.defaultPrevented, true, '原生 <a> 默认点击必须被拦截');
  assert.equal(formSubmitEvent?.defaultPrevented, true, '原生 <form> 提交必须被拦截');
  assert.equal(crossNavEvent?.defaultPrevented, true, '二次跨域 navigate 必须被拦截');
  assert.equal(b.nativeOpenCalls.length, 0, '同步与微任务二次 window.open 不得逃逸');
  assert.equal(b.nativeHistoryCalls.length, baseHistoryCalls, '原生 history 不得被修改');
  assert.equal(b.location.href, 'https://app.example/home', '原画板地址不得被跳走');

  // 异步回调内同 tick 二次跳转同样被拦截
  const resAsync = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#async-escape', timeoutMs: 200 });
  assert.deepEqual(resAsync, {
    status: 'captured',
    url: 'https://app.example/async-first',
    path: '/async-first',
    source: 'history.pushState',
  });
  assert.equal(b.nativeOpenCalls.length, 0);
  assert.equal(b.nativeHistoryCalls.length, baseHistoryCalls);
  assert.equal(b.location.href, 'https://app.example/home');

  // pagehide 立即触发兜底清理：不需等待 500ms 超时即解除拦截与单飞锁
  void b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#slow-btn', timeoutMs: 500 }).catch(() => {});
  b.emitWinPageHide({});
  // 立即验证探测守卫已被清理，正常路由与 window.open 立刻恢复且不阻塞后续探测
  b.history.pushState({ ok: true }, '', '/after-regression');
  assert.equal(b.location.href, 'https://app.example/after-regression');
  b.windowObj.open('/after-open');
  assert.equal(b.nativeOpenCalls.length, 1);
  assert.equal(b.nativeOpenCalls[0].url, '/after-open');
  await b.bind();
  const afterPageHide = await b.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, { selector: '#slow-btn', timeoutMs: 30 });
  assert.deepEqual(afterPageHide, { status: 'none' });
});

test('[业务] contextmenu 上报向上识别可点击元素，非可点击与遮罩区域不附带 element', async () => {
  const elements = {};
  const b = createExpandBridge({ elements });

  const plainText = makeElement({ tag: 'p', id: 'plain-text', text: '普通说明文字' });
  const plainImg = makeElement({ tag: 'img', id: 'plain-img' });
  const link = makeElement({
    tag: 'a',
    id: 'go-detail',
    attrs: { href: '/detail' },
    text: '商品详情',
    rect: { x: 12, y: 80, width: 190, height: 30 },
  });
  const linkIcon = makeElement({ tag: 'span', parentElement: link, text: '商品详情' });
  const card = makeElement({
    tag: 'div',
    id: 'card-link',
    computed: { cursor: 'pointer' },
    text: '卡片内文字',
    rect: { x: 12, y: 200, width: 190, height: 48 },
  });
  const cardInner = makeElement({
    tag: 'p',
    id: 'card-inner-text',
    computed: { cursor: 'pointer' },
    parentElement: card,
    text: '卡片内文字',
  });
  const overlayEl = makeElement({
    tag: 'div',
    closestMap: { 'miyoo-review-surface, [data-miyoo-overlay]': { nodeType: 1 } },
  });

  Object.assign(elements, {
    '#plain-text': plainText,
    '#plain-img': plainImg,
    '#go-detail': link,
    '#card-link': card,
    '#card-inner-text': cardInner,
    '@point:20,90': linkIcon,
  });

  await b.bind();

  const sendContextMenu = event => {
    const before = b.replies.length;
    let prevented = false;
    b.emitWinContextMenu({
      clientX: 0,
      clientY: 0,
      defaultPrevented: false,
      composedPath: () => (event.target ? [event.target] : []),
      preventDefault() { prevented = true; },
      ...event,
    });
    const msg = b.replies.slice(before).find(item => item.type === 'contextmenu');
    return { prevented, msg: msg ? plain(msg) : null };
  };

  // 1. 命中有 href 的 <a> 内子节点时，向上查找到 <a> 并附带 element
  const hitLink = sendContextMenu({ clientX: 20, clientY: 90, target: linkIcon });
  assert.equal(hitLink.prevented, true);
  assert.deepEqual(hitLink.msg?.element, {
    selector: '#go-detail',
    tag: 'a',
    text: '商品详情',
    expandable: true,
    rect: { x: 12, y: 80, w: 190, h: 30 },
  });

  // 2. 命中可点击卡片内继承 cursor:pointer 的文字时，向上跳过文字命中 #card-link
  const hitCard = sendContextMenu({ clientX: 40, clientY: 215, target: cardInner });
  assert.equal(hitCard.prevented, true);
  assert.equal(hitCard.msg?.element?.selector, '#card-link');
  assert.equal(hitCard.msg?.element?.expandable, true);

  // 3. 普通文本、图片与遮罩元素均不附带 element
  const hitPlainText = sendContextMenu({ clientX: 15, clientY: 15, target: plainText });
  assert.equal(hitPlainText.prevented, true);
  assert.equal(Object.hasOwn(hitPlainText.msg ?? {}, 'element'), false);

  const hitPlainImg = sendContextMenu({ clientX: 15, clientY: 45, target: plainImg });
  assert.equal(hitPlainImg.prevented, true);
  assert.equal(Object.hasOwn(hitPlainImg.msg ?? {}, 'element'), false);

  const hitOverlay = sendContextMenu({ clientX: 50, clientY: 50, target: overlayEl });
  assert.equal(hitOverlay.prevented, true);
  assert.equal(Object.hasOwn(hitOverlay.msg ?? {}, 'element'), false);
});

test('[业务] selectElement / describe 在选中可点击容器内层 span/svg 时向上解析可点击祖先并严格防止误判', async () => {
  const b = createExpandBridge({ initialUrl: 'https://app.example/home' });
  const elements = {};
  b.documentObj.querySelector = sel => elements[sel] ?? null;
  b.documentObj.querySelectorAll = sel => (elements[sel] ? [elements[sel]] : []);

  const body = makeElement({ tag: 'body', rect: { x: 0, y: 0, width: 390, height: 844 } });

  // 1. div[style="cursor:pointer"] > span
  const cursorCard = makeElement({
    tag: 'div',
    id: 'cursor-card',
    computed: { cursor: 'pointer' },
    rect: { x: 16, y: 80, width: 220, height: 56 },
    text: '立即查看',
    parentElement: body,
  });
  const cardSpan = makeElement({
    tag: 'span',
    id: 'card-span',
    computed: { cursor: 'pointer' },
    rect: { x: 24, y: 96, width: 80, height: 20 },
    text: '立即查看',
    parentElement: cursorCard,
  });

  // 2. div[role="button"] > svg > path
  const roleBtn = makeElement({
    tag: 'div',
    id: 'role-btn',
    attrs: { role: 'button' },
    rect: { x: 16, y: 150, width: 120, height: 40 },
    text: '操作按钮',
    parentElement: body,
  });
  const btnSvg = makeElement({ tag: 'svg', id: 'btn-svg', parentElement: roleBtn });
  const btnPath = makeElement({ tag: 'path', id: 'btn-path', parentElement: btnSvg });

  // 3. 普通静态容器中的段落文字
  const staticBox = makeElement({ tag: 'div', id: 'static-box', rect: { x: 0, y: 200, width: 300, height: 60 }, parentElement: body });
  const staticP = makeElement({ tag: 'p', id: 'static-p', text: '普通说明', parentElement: staticBox });

  // 4. 超大整页布局容器（>= 85% 视口面积）即便有 cursor:pointer 或 role="button" 也不应误判
  const hugeCursorPage = makeElement({
    tag: 'div',
    id: 'huge-cursor-page',
    computed: { cursor: 'pointer' },
    rect: { x: 0, y: 0, width: 390, height: 844 },
    parentElement: body,
  });
  const hugeCursorSpan = makeElement({
    tag: 'span',
    id: 'huge-cursor-span',
    computed: { cursor: 'pointer' },
    rect: { x: 20, y: 20, width: 80, height: 20 },
    parentElement: hugeCursorPage,
  });
  const hugeRolePage = makeElement({
    tag: 'div',
    id: 'huge-role-page',
    attrs: { role: 'button' },
    rect: { x: 0, y: 0, width: 390, height: 844 },
    parentElement: body,
  });
  const hugeRoleSpan = makeElement({
    tag: 'span',
    id: 'huge-role-span',
    rect: { x: 20, y: 50, width: 80, height: 20 },
    parentElement: hugeRolePage,
  });

  // 5. 禁用按钮内的 span、可点击卡片内的文本输入框、以及超深层级（> 6 层）均不应误判
  const disabledBtn = makeElement({
    tag: 'button',
    id: 'disabled-btn',
    attrs: { disabled: '' },
    parentElement: cursorCard,
  });
  const disabledSpan = makeElement({ tag: 'span', id: 'disabled-span', parentElement: disabledBtn });
  const cardInput = makeElement({ tag: 'input', id: 'card-input', attrs: { type: 'text' }, parentElement: cursorCard });

  let deepParent = cursorCard;
  for (let i = 0; i < 7; i += 1) {
    deepParent = makeElement({ tag: 'div', id: `deep-${i}`, computed: { cursor: 'pointer' }, parentElement: deepParent });
  }
  const tooDeepSpan = makeElement({ tag: 'span', id: 'too-deep-span', computed: { cursor: 'pointer' }, parentElement: deepParent });

  Object.assign(elements, {
    '#cursor-card': cursorCard,
    '#card-span': cardSpan,
    '#role-btn': roleBtn,
    '#btn-svg': btnSvg,
    '#btn-path': btnPath,
    '#static-box': staticBox,
    '#static-p': staticP,
    '#huge-cursor-page': hugeCursorPage,
    '#huge-cursor-span': hugeCursorSpan,
    '#huge-role-page': hugeRolePage,
    '#huge-role-span': hugeRoleSpan,
    '#disabled-btn': disabledBtn,
    '#disabled-span': disabledSpan,
    '#card-input': cardInput,
    '#too-deep-span': tooDeepSpan,
  });

  await b.bind();

  // 命中 div[style="cursor:pointer"] > span：保留 span 自身 selector 供样式编辑，同时标记 expandable 并附带祖先 expandTarget
  const resSpan = await b.request(BRIDGE_COMMANDS.SELECT_ELEMENT, { selector: '#card-span' });
  assert.equal(resSpan.selector, '#card-span');
  assert.equal(resSpan.expandable, true);
  assert.deepEqual(resSpan.expandTarget, {
    selector: '#cursor-card',
    tag: 'div',
    text: '立即查看',
    expandable: true,
    rect: { x: 16, y: 80, w: 220, h: 56 },
  });

  // 命中元素本身即入口时，不冗余附带 expandTarget
  const resCard = await b.request(BRIDGE_COMMANDS.SELECT_ELEMENT, { selector: '#cursor-card' });
  assert.equal(resCard.selector, '#cursor-card');
  assert.equal(resCard.expandable, true);
  assert.equal(resCard.expandTarget, undefined);

  // 命中 div[role="button"] > svg > path：向上解析到 #role-btn
  const resPath = await b.request(BRIDGE_COMMANDS.SELECT_ELEMENT, { selector: '#btn-path' });
  assert.equal(resPath.selector, '#btn-path');
  assert.equal(resPath.expandable, true);
  assert.equal(resPath.expandTarget?.selector, '#role-btn');

  // 严格不误判：静态文本、超大整页容器内文本、禁用按钮内文本、文本输入框、超深嵌套
  for (const sel of ['#static-p', '#huge-cursor-span', '#huge-role-span', '#disabled-span', '#card-input', '#too-deep-span']) {
    const res = await b.request(BRIDGE_COMMANDS.SELECT_ELEMENT, { selector: sel });
    assert.equal(res.expandable, false, `${sel} 不应被误判为可展开`);
    assert.equal(res.expandTarget, undefined, `${sel} 不应附带 expandTarget`);
  }
});
