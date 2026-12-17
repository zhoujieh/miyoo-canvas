import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { BRIDGE_CHANNEL, BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';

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
    addEventListener: (type, fn) => addListener(docListeners, type, fn),
    removeEventListener: (type, fn) => removeListener(docListeners, type, fn),
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {}, style: makeStyle() }),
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
    bind,
    request,
  };
}

test('validateSafeSameOriginTarget 严格放行同源路径并拦截不安全协议、凭据与跨域跳转', () => {
  const b = createExpandBridge({
    initialUrl: 'https://app.example/home?__miyoo_board=b1&theme=dark&tab=1',
    themeParam: 'theme',
  });
  const validate = (...args) => plain(b.sandbox.__miyooValidateExpandTarget(...args));
  assert.equal(typeof validate, 'function');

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

test('isExpandableElement 精准区分可点击入口与普通文字/图片/容器', () => {
  const b = createExpandBridge();
  const check = b.sandbox.__miyooIsExpandableElement;
  assert.equal(typeof check, 'function');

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

test('probeElementNavigation 安全捕获静态 href、history、window.open、navigation API 与 hash 变更且不污染原画板', async () => {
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
