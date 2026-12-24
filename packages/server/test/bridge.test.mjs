import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { startFrameLoader } from '../src/frame-loader.mjs';
import { CANVAS_HOSTNAME } from '../src/control.mjs';

const appOrigin = `https://app--proj.${CANVAS_HOSTNAME}:47631`;

const source = await readFile(new URL('../dist/bridge.js', import.meta.url), 'utf8');

function style(initial = {}) {
  const declarations = new Map(Object.entries(initial).map(([name, value]) => [name, [value, '']]));
  return {
    get length() { return declarations.size; },
    item: index => [...declarations.keys()][index],
    getPropertyValue: name => declarations.get(name)?.[0] ?? '',
    getPropertyPriority: name => declarations.get(name)?.[1] ?? '',
    setProperty: (name, value, priority) => declarations.set(name, [value, priority]),
    removeProperty: name => declarations.delete(name),
  };
}

function bridge(tag = 'p') {
  const listeners = new Map();
  const replies = [];
  const origin = 'https://canvas.example';
  const parent = { postMessage: message => replies.push(message) };
  const inline = style({ '--space-local': '8px' });
  inline.setProperty('color', 'red', 'important');
  const element = {
    localName: tag, id: 'target', classList: [], isConnected: true, style: inline,
    closest: () => null, getAttribute: () => null, getBoundingClientRect: () => ({ x: 0, y: 0, width: 50, height: 20 }),
    getClientRects: () => [1],
  };
  const inherited = style({ '--brand-primary': 'blue', '--empty': '', '--unresolved': 'var(--absent)', '--unsafe': 'url(/paint)' });
  const documentElement = {
    hasAttribute: () => false, setAttribute() {},
    append() {},
    style: style({ '--brand-primary': 'blue' }), scrollWidth: 50, scrollHeight: 20,
  };
  const document = {
    documentElement, currentScript: { dataset: { miyooCanvasOrigin: origin } },
    querySelector: selector => selector === '#target' ? element : null,
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
    styleSheets: [
      { get cssRules() { throw new Error('跨域'); } },
      { cssRules: [{ cssRules: [{ style: inherited }] }] },
    ],
  };
  const location = { href: origin + '/', pathname: '/', search: '', hash: '' };
  const history = { pushState(_state, _title, hash) {
    location.hash = hash;
    location.href = origin + '/' + hash;
  } };
  const window = { parent, addEventListener: (name, fn) => listeners.set(name, fn) };
  runInNewContext(source, {
    window, document, MutationObserver: class { observe() {} }, requestAnimationFrame() {}, location, history,
    devicePixelRatio: 1,
    CSS: { supports: (prop, value) => prop !== 'color' || /^(red|blue|var\()/.test(value) },
    getComputedStyle: () => ({
      getPropertyValue(name) {
        const value = inline.getPropertyValue(name) || inherited.getPropertyValue(name);
        return value === 'var(--brand-primary)' ? 'blue' : value;
      },
    }),
  });
  const send = data => listeners.get('message')({ source: parent, origin, data: {
    channel: 'miyoo-bridge/1', frameId: 'frame', token: 'secret', ...data,
  } });
  async function apply(patch, options = {}) {
    const id = String(replies.length);
    await send({ id, type: 'request', cmd: 'applyStyles', payload: { selector: '#target', patch }, ...options });
    return replies.find(reply => reply.id === id);
  }
  return { apply, inline, bind: () => send({ type: 'init' }), navigate: hash => history.pushState({}, '', hash) };
}

test('[鉴权] 页面桥只在帧鉴权后允许合法变量，保留引用、解析值和原内联优先级', async () => {
  const { apply, bind, inline } = bridge();
  assert.equal(await apply({ color: 'var(--brand-primary)' }), undefined);
  await bind();
  assert.equal(await apply({ color: 'var(--brand-primary)' }, { token: 'wrong' }), undefined);
  const reply = await apply({ color: 'var(--brand-primary)' });
  assert.equal(reply.ok, true, reply.error);
  const [{ before, after, token }] = reply.result.changes;
  assert.deepEqual([before, after, token.reference, token.value], ['red', 'blue', 'var(--brand-primary)', 'blue']);
  assert.equal(inline.getPropertyValue('color'), 'var(--brand-primary)');
  assert.equal(reply.result.element.tokens.filter(token => token.name === '--brand-primary').length, 1);
  assert.ok(reply.result.element.tokens.some(token => token.name === '--space-local'));
  assert.ok(reply.result.element.tokens.every(token => !['--empty', '--unresolved'].includes(token.name)));
  assert.equal((await apply({ color: null })).ok, true);
  assert.equal(inline.getPropertyValue('color'), 'red');
  assert.equal(inline.getPropertyPriority('color'), 'important');
});

test('危险或无效样式值使整个桥接补丁被拒绝', async () => {
  const { apply, bind, inline } = bridge();
  await bind();
  for (const [prop, value] of [
    ['fill', 'var(--unsafe)'], ['color', 'var(--missing)'], ['color', 'var(--brand-primary,red)'],
    ['fill', 'url(/paint)'], ['fill', 'image(red)'], ['fill', 'attr(data-color)'], ['fill', 'expression(foo)'],
    ['fill', 'javascript:foo'], ['fill', 'blue;display:none'], ['fill', 'blue/* */'],
    ['fill', 'red\u0000'], ['fill', 'u\\72l(/foo)'], ['color', '12px'],
  ]) {
    assert.equal((await apply({ left: '2px', [prop]: value })).ok, false, value);
    assert.equal(inline.getPropertyValue('left'), '');
  }
});

function linkBridge({ route = '/home', viewport = { w: 390, h: 844 }, elements = [], nested = null } = {}) {
  const listeners = new Map();
  const signals = [];
  const rafQueue = [];
  const origin = 'https://canvas.example';
  const parent = { postMessage: message => signals.push(message) };
  const makeCss = (props = {}) => ({
    display: 'block', visibility: 'visible', opacity: '1', overflowX: 'visible', overflowY: 'visible', ...props,
    getPropertyValue: name => props[name] ?? '',
  });
  const docEl = {
    isConnected: true, nodeType: 1, tagName: 'HTML', style: makeCss(), parentElement: null,
    hasAttribute: () => false, setAttribute() {}, getAttribute: () => null, append() {},
    scrollWidth: viewport.w, scrollHeight: viewport.h,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: viewport.w, bottom: viewport.h, width: viewport.w, height: viewport.h }),
  };
  const bodyEl = {
    isConnected: true, nodeType: 1, tagName: 'BODY', style: makeCss(), parentElement: docEl,
    hasAttribute: () => false, getAttribute: () => null, closest: () => null, append() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: viewport.w, bottom: viewport.h, width: viewport.w, height: viewport.h }),
  };
  const allElements = [docEl, bodyEl, ...elements];
  for (const el of elements) {
    el.isConnected ??= true;
    el.nodeType ??= 1;
    el.parentElement ??= bodyEl;
    el.style ??= makeCss();
    el.id ??= '';
    el.classList ??= [];
    el.localName ??= (el.tagName || 'button').toLowerCase();
    el.hasAttribute ??= name => Boolean(el.attrs && Object.hasOwn(el.attrs, name));
    el.getAttribute ??= name => el.attrs?.[name] ?? null;
    el.closest ??= sel => sel === '[data-miyoo-overlay]' ? null : null;
    el.matches ??= sel => sel.includes('button') && (el.tagName === 'BUTTON' || el.localName === 'button');
    el.contains ??= other => other === el;
    el.addEventListener ??= () => {};
    el.removeEventListener ??= () => {};
  }
  const document = {
    documentElement: docEl, body: bodyEl, title: 'Test', readyState: 'loading',
    currentScript: { dataset: { miyooCanvasOrigin: origin }, src: 'https://canvas.example/__miyoo_bridge.js' },
    querySelector: sel => elements.find(el => el.selectors?.includes(sel)) ?? null,
    querySelectorAll: sel => sel === 'iframe' ? (nested ? [nested.frame] : []) : (sel === '*' ? elements : []),
    elementsFromPoint: (x, y) => allElements.filter(el => {
      const r = el.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    }).reverse(),
    addEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
    styleSheets: [],
  };
  const window = {
    parent, top: parent, origin, innerWidth: viewport.w, innerHeight: viewport.h, scrollX: 0, scrollY: 0,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener() {},
  };
  const parsedUrl = new URL(origin + route);
  runInNewContext(source, {
    window, document, innerWidth: viewport.w, innerHeight: viewport.h, scrollX: 0, scrollY: 0,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame() {},
    location: { href: parsedUrl.href, pathname: parsedUrl.pathname, search: parsedUrl.search, hash: parsedUrl.hash },
    history: { pushState() {}, replaceState() {} },
    devicePixelRatio: 1, CSS: { escape: s => s, supports: () => true }, crypto: globalThis.crypto,
    getComputedStyle: el => el.style ?? makeCss(),
  });
  const send = (data, sourceObj = parent, msgOrigin = origin) => listeners.get('message')({
    source: sourceObj, origin: msgOrigin, data: { channel: 'miyoo-bridge/1', frameId: 'frame', token: 'secret', ...data },
  });
  const flushRaf = () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const fn of batch) fn();
  };
  const plain = value => JSON.parse(JSON.stringify(value));
  return { send, signals, flushRaf, rafQueue, listeners, plain, window };
}

test('[鉴权] 加载引导只中继仍挂载且逐层同源的后代放行凭据，不转交身份 UUID', () => {
  const requests = [], listeners = [];
  const parent = { postMessage: (data, target) => requests.push({ ...data, target }) };
  const window = { origin: appOrigin, parent };
  const canvas = 'https://canvas.example';
  const document = {
    documentElement: { setAttribute() {} },
    currentScript: { dataset: { miyooCanvasOrigin: canvas, miyooFrame: crypto.randomUUID() } },
    addEventListener() {}, querySelectorAll: () => [],
  };
  window.document = document;
  runInNewContext('(' + startFrameLoader.toString() + ')()', {
    document, window, top: parent, parent, location: { ancestorOrigins: [canvas] },
    MutationObserver: class { observe() {} },
    addEventListener(type, fn) { if (type === 'message') listeners.push(fn); },
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].type, 'board-request');
  const embed = (owner, origin = appOrigin) => {
    const view = { parent: owner, origin, document: {} };
    view.frameElement = { contentWindow: view, ownerDocument: owner.document, contentDocument: view.document, isConnected: true };
    return view;
  };
  const child = embed(window);
  const grandchild = embed(child);
  const release = { channel: 'miyoo-bridge/1', type: 'nested-release', nonce: 'a'.repeat(36) };
  const send = (data, source = child, origin = appOrigin) => listeners.forEach(fn => fn({ data, source, origin }));
  send(release, child, 'https://outside.example');
  send(release, { parent: {} });
  send({ ...release, nonce: crypto.randomUUID() });
  send(release, embed(embed(window, 'https://outside.example')));
  send(release, embed(embed(window, 'null')));
  const detached = embed(window);
  detached.frameElement.isConnected = false;
  send(release, embed(detached));
  const stale = embed(child);
  stale.frameElement.contentDocument = {};
  send(release, stale);
  send(release, { parent, origin: appOrigin });
  send(release, window);

  assert.equal(requests.length, 1);
  send(release);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], { ...release, target: canvas });
  send(release, grandchild);
  assert.deepEqual(requests[2], { ...release, target: canvas });
});

test('[业务] syncLinkAnchors 按 selector > text > point 优先级解析并遵守状态与隐私边界', async () => {
  const btn = {
    tagName: 'BUTTON', localName: 'button', id: 'pay', selectors: ['#pay'],
    textContent: '去结算', attrs: { 'aria-label': '去结算' },
    getBoundingClientRect: () => ({ left: 40, top: 700, right: 350, bottom: 748, width: 310, height: 48 }),
  };
  const byText = {
    tagName: 'BUTTON', localName: 'button', selectors: [],
    textContent: '提交订单',
    getBoundingClientRect: () => ({ left: 20, top: 200, right: 160, bottom: 244, width: 140, height: 44 }),
  };
  const byPoint = {
    tagName: 'BUTTON', localName: 'button', selectors: [],
    textContent: '点选按钮',
    getBoundingClientRect: () => ({ left: 100, top: 300, right: 200, bottom: 350, width: 100, height: 50 }),
  };
  const hiddenBtn = {
    tagName: 'BUTTON', localName: 'button', selectors: ['#hidden'],
    textContent: '隐藏按钮', attrs: { hidden: '' },
    getBoundingClientRect: () => ({ left: 20, top: 100, right: 120, bottom: 140, width: 100, height: 40 }),
  };
  let offY = 900;
  const scrollBtn = {
    tagName: 'BUTTON', localName: 'button', selectors: ['#scroll'],
    textContent: '滚动按钮',
    getBoundingClientRect: () => ({ left: 50, top: offY, right: 190, bottom: offY + 44, width: 140, height: 44 }),
  };
  const b = linkBridge({ route: '/cart?step=1', elements: [btn, byText, byPoint, hiddenBtn, scrollBtn] });
  await b.send({ type: 'init' });
  await b.send({
    id: 'req-1', type: 'request', cmd: 'syncLinkAnchors', payload: {
      anchors: [
        { id: 'l-sel', anchor: { selector: '#pay', text: '提交订单', route: '/cart?step=1' } },
        { id: 'l-broken', anchor: { selector: '#missing', text: '提交订单', point: { x: 0.4, y: 0.38 } } },
        { id: 'l-text', anchor: { text: '提交订单', route: '/cart' } },
        { id: 'l-point', anchor: { point: { x: 0.38, y: 0.38 } } },
        { id: 'l-hidden', anchor: { selector: '#hidden' } },
        { id: 'l-offscreen', anchor: { selector: '#scroll' } },
        { id: 'l-route-miss', anchor: { selector: '#pay', route: '/other' } },
      ],
    },
  });
  b.flushRaf();
  assert.equal(b.rafQueue.length, 0, '不留下空转 rAF');
  const msg = b.plain(b.signals.filter(item => item.type === 'link-anchors').at(-1));
  assert.ok(msg);
  assert.deepEqual(msg.anchors['l-sel'], { status: 'resolved', rect: { x: 40, y: 700, w: 310, h: 48 }, viewport: { w: 390, h: 844 } });
  assert.deepEqual(msg.anchors['l-broken'], { status: 'not-found', rect: null, viewport: { w: 390, h: 844 } });
  assert.deepEqual(msg.anchors['l-text'], { status: 'resolved', rect: { x: 20, y: 200, w: 140, h: 44 }, viewport: { w: 390, h: 844 } });
  assert.deepEqual(msg.anchors['l-point'], { status: 'resolved', rect: { x: 100, y: 300, w: 100, h: 50 }, viewport: { w: 390, h: 844 } });
  assert.deepEqual(msg.anchors['l-hidden'], { status: 'hidden', rect: null, viewport: { w: 390, h: 844 } });
  assert.deepEqual(msg.anchors['l-offscreen'], { status: 'offscreen', rect: null, viewport: { w: 390, h: 844 } });
  assert.deepEqual(msg.anchors['l-route-miss'], { status: 'not-found', rect: null, viewport: { w: 390, h: 844 } });
  for (const entry of Object.values(msg.anchors)) {
    assert.deepEqual(Object.keys(entry).sort(), ['rect', 'status', 'viewport']);
  }

  // 多次滚动合帧，且内容未变时不重复发送。
  const beforeCount = b.signals.filter(item => item.type === 'link-anchors').length;
  b.listeners.get('scroll')();
  b.listeners.get('scroll')();
  b.flushRaf();
  assert.equal(b.signals.filter(item => item.type === 'link-anchors').length, beforeCount);

  offY = 500;
  b.listeners.get('scroll')();
  b.flushRaf();
  assert.equal(b.signals.filter(item => item.type === 'link-anchors').length, beforeCount + 1);
  assert.deepEqual(b.plain(b.signals.filter(item => item.type === 'link-anchors').at(-1).anchors['l-offscreen']), {
    status: 'resolved', rect: { x: 50, y: 500, w: 140, h: 44 }, viewport: { w: 390, h: 844 },
  });
});

test('[鉴权] syncLinkAnchors 支持同源嵌套子帧并在跨源子帧安全回退', async () => {
  const frameWindow = { postMessage() {} };
  const nestedDoc = {
    URL: 'https://canvas.example/child',
    head: {},
    documentElement: { hasAttribute: () => true },
    querySelector: () => null,
  };
  const sameOriginFrame = {
    tagName: 'IFRAME', localName: 'iframe', selectors: ['#sub'],
    offsetWidth: 300, offsetHeight: 400, clientLeft: 2, clientTop: 2,
    contentWindow: Object.assign(frameWindow, { origin: 'https://canvas.example' }),
    contentDocument: nestedDoc,
    getBoundingClientRect: () => ({ left: 40, top: 100, right: 340, bottom: 500, width: 300, height: 400 }),
  };
  const crossOriginFrame = {
    tagName: 'IFRAME', localName: 'iframe', selectors: ['#cross'],
    offsetWidth: 300, offsetHeight: 200, clientLeft: 0, clientTop: 0,
    contentWindow: { get origin() { throw new Error('跨域'); } },
    get contentDocument() { throw new Error('跨域'); },
    getBoundingClientRect: () => ({ left: 40, top: 520, right: 340, bottom: 720, width: 300, height: 200 }),
  };
  const b = linkBridge({ elements: [sameOriginFrame, crossOriginFrame], nested: { frame: sameOriginFrame } });
  await b.send({ type: 'init' });
  // 模拟同源子帧完成握手并回报内部锚点。
  await b.send({ type: 'hello', sandboxed: false }, frameWindow, 'https://canvas.example');
  const initMsg = [];
  frameWindow.postMessage = msg => initMsg.push(msg);
  await b.send({ type: 'hello', sandboxed: false }, frameWindow, 'https://canvas.example');
  await b.send({
    id: 'req-nested', type: 'request', cmd: 'syncLinkAnchors', payload: {
      anchors: [
        { id: 'l-in', anchor: { selector: 'miyoo-frame:["#sub","#inner"]' } },
        { id: 'l-cross', anchor: { selector: 'miyoo-frame:["#cross","#inner"]' } },
      ],
    },
  });
  b.flushRaf();
  let msg = b.plain(b.signals.filter(item => item.type === 'link-anchors').at(-1));
  assert.equal(msg.anchors['l-cross'].status, 'not-found');
  // 构造子帧 token/frameId 回信。
  const helloReply = b.listeners.get('message');
  const frameObj = initMsg[0];
  assert.ok(frameObj);
  helloReply({
    source: frameWindow, origin: 'https://canvas.example',
    data: {
      channel: 'miyoo-bridge/1', type: 'link-anchors', frameId: frameObj.frameId, token: frameObj.token,
      anchors: { 'l-in': { status: 'resolved', rect: { x: 10, y: 20, w: 80, h: 30 }, viewport: { w: 296, h: 396 } } },
    },
  });
  b.flushRaf();
  msg = b.plain(b.signals.filter(item => item.type === 'link-anchors').at(-1));
  assert.deepEqual(msg.anchors['l-in'], {
    status: 'resolved', rect: { x: 52, y: 122, w: 80, h: 30 }, viewport: { w: 390, h: 844 },
  });
});

function stackBridge({ route = '/home', canGoBackValues = [], navigationEvents = [] } = {}) {
  const listeners = new Map();
  const docListeners = new Map();
  const signals = [];
  const origin = appOrigin;
  const canvasOrigin = 'http://127.0.0.1:47631';
  const parent = { postMessage: message => signals.push(message) };
  let nativeBackCalls = 0;
  let openCalls = [];
  let canGoBackIdx = 0;
  const parsed = new URL(origin + route);
  const history = {
    back() { nativeBackCalls += 1; },
    forward() {},
    go() { nativeBackCalls += 1; },
    pushState() {},
    replaceState() {},
  };
  const window = {
    parent, origin, innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener() {},
    open(url, target) { openCalls.push({ url, target }); return {}; },
    navigation: {
      get canGoBack() { return canGoBackValues[Math.min(canGoBackIdx, Math.max(0, canGoBackValues.length - 1))] ?? false; },
      addEventListener: (name, fn) => navigationEvents.push([name, fn]),
    },
  };
  const document = {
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
    window, document, URL,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { fn(); return 1; },
    cancelAnimationFrame() {},
    location: { href: parsed.href, pathname: parsed.pathname, search: parsed.search, hash: parsed.hash, origin },
    history, devicePixelRatio: 1, CSS: { supports: () => true }, crypto: globalThis.crypto,
    getComputedStyle: () => style(),
  };
  runInNewContext(source, sandbox);
  const send = data => listeners.get('message')({
    source: parent, origin: canvasOrigin, data: { channel: 'miyoo-bridge/1', frameId: 'f1', token: 't1', ...data },
  });
  return {
    send, signals, docListeners, navigationEvents, window, history,
    classify: (...a) => JSON.parse(JSON.stringify(sandbox.__miyooClassifyStackNavigation(...a))),
    getNativeBackCalls: () => nativeBackCalls,
    getOpenCalls: () => openCalls,
    setCanGoBackIndex: i => { canGoBackIdx = i; },
  };
}

test('[业务] 页面桥私有参数过滤、大小写与分词边界及同文档判定', () => {
  const b = stackBridge({ route: '/list?page=1' });
  const origin = appOrigin;
  const currentHref = origin + '/list?page=1';
  const classify = (href, target = '', opts = {}) => b.classify(href, target, { currentHref, origin, themeParam: 'theme', ...opts });

  // 正常同源整页导航与 target="_blank" 允许压栈
  assert.deepEqual(classify('/detail?id=9'), { intercept: true, url: origin + '/detail?id=9' });
  assert.deepEqual(classify('/detail', '_blank'), { intercept: true, url: origin + '/detail' });
  // 分词边界反例：monkey / keyboard / barcode / design 不应因包含 key/code/sign 被放行
  assert.deepEqual(classify('/item?monkey=1&keyboard=2&barcode=3&design=4'), {
    intercept: true, url: origin + '/item?monkey=1&keyboard=2&barcode=3&design=4',
  });

  // 私有参数放行：userinfo、__miyoo*、themeParam、分词敏感词（含驼峰、下划线、短横线、全大写）
  for (const href of [
    `https://user:pass@app--proj.${CANVAS_HOSTNAME}:47631/detail`,
    '/detail?__miyoo=1',
    '/detail?__MIYOO_TOKEN=abc',
    '/detail?theme=dark',
    '/detail?token=abc',
    '/detail?tokenId=abc',
    '/detail?access_token=abc',
    '/detail?x-auth-header=1',
    '/detail?XAuthToken=1',
    '/detail?session=1',
    '/detail?sessionId=1',
    '/detail?sid=1',
    '/detail?ticket=1',
    '/detail?password=1',
    '/detail?passwd=1',
    '/detail?clientSecret=1',
    '/detail?signature=1',
    '/detail?urlSign=1',
    '/detail?OAUTHCode=1',
    '/detail?api-key=1',
    '/detail?credential=1',
  ]) {
    assert.deepEqual(classify(href), { intercept: false }, href);
  }

  // 跨源、非 http(s)、同文档 hash、download、命名 target 不拦截
  for (const [href, target, opts] of [
    ['https://other.example/detail', '', {}],
    ['mailto:hi@example.com', '', {}],
    ['javascript:void(0)', '', {}],
    ['/list?page=1#section', '', {}],
    ['#only-hash', '', {}],
    ['/detail', '_top', {}],
    ['/detail', 'namedFrame', {}],
    ['/detail.pdf', '', { hasDownload: true }],
  ]) {
    assert.deepEqual(classify(href, target, opts), { intercept: false }, href + ' ' + target);
  }
});

test('[业务] 页面桥拦截 click、window.open、navigate，放行 pushState 并按层内历史优先级返回', async () => {
  const b = stackBridge({ canGoBackValues: [true, false] });
  await b.send({ type: 'init' });
  await b.send({
    type: 'safeAreaUpdate',
    safeArea: { top: 47, right: 0, bottom: 0, left: 0 },
    isPc: false,
    stackEnabled: true,
    hasStackParent: true,
  });

  // <a> 点击（普通同源与 _blank）触发 push-page 并阻止默认跳转
  const click = b.docListeners.get('click');
  let prevented = false;
  click({
    button: 0, defaultPrevented: false,
    target: { closest: () => ({ getAttribute: k => ({ href: '/detail?id=1', target: '_blank' }[k] ?? null), hasAttribute: () => false }) },
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, true);
  assert.equal(b.signals.filter(m => m.type === 'push-page').at(-1).url, `${appOrigin}/detail?id=1`);

  // SPA 已 preventDefault 时不拦截
  const pushCountBefore = b.signals.filter(m => m.type === 'push-page').length;
  click({
    button: 0, defaultPrevented: true,
    target: { closest: () => ({ getAttribute: () => '/spa', hasAttribute: () => false }) },
    preventDefault() {},
  });
  assert.equal(b.signals.filter(m => m.type === 'push-page').length, pushCountBefore);

  // window.open 拦截同源并放行私有参数
  assert.equal(b.window.open('/sub?monkey=ok', '_blank'), null);
  assert.equal(b.signals.filter(m => m.type === 'push-page').at(-1).url, `${appOrigin}/sub?monkey=ok`);
  assert.notEqual(b.window.open('/sub?tokenId=secret', '_blank'), null);
  assert.equal(b.getOpenCalls().length, 1);

  // window.navigation navigate 事件拦截程序化跳转，但忽略 pushState 引起的 navigate
  const navHandler = b.navigationEvents.find(([name]) => name === 'navigate')[1];
  let navPrevented = false;
  navHandler({
    canIntercept: true, hashChange: false, formData: null, downloadRequest: null, navigationType: 'replace',
    destination: { url: `${appOrigin}/programmatic` },
    preventDefault() { navPrevented = true; },
  });
  assert.equal(navPrevented, true);
  assert.equal(b.signals.filter(m => m.type === 'push-page').at(-1).url, `${appOrigin}/programmatic`);

  // pushState 本身不发 push-page
  const beforePushState = b.signals.filter(m => m.type === 'push-page').length;
  b.history.pushState({}, '', '/spa-step');
  assert.equal(b.signals.filter(m => m.type === 'push-page').length, beforePushState);

  // history.back(): 层内有历史时先消费原 history.back，不弹栈；无层内历史时发 pop-page
  b.history.back();
  assert.equal(b.getNativeBackCalls(), 1);
  assert.equal(b.signals.filter(m => m.type === 'pop-page').length, 0);

  b.setCanGoBackIndex(1); // canGoBack === false
  b.history.back();
  assert.equal(b.getNativeBackCalls(), 1);
  assert.equal(b.signals.filter(m => m.type === 'pop-page').length, 1);
});

test('[业务] 精简 DOM 下页面桥仍能回读 SVG 填色、编辑并还原', async () => {
  for (const tag of ['svg', 'rect']) {
    const { apply, bind, inline } = bridge(tag);
    await bind();
    for (const fill of ['blue', 'red', null]) {
      const reply = await apply({ fill });
      assert.equal(reply.ok, true, reply.error);
      assert.equal(reply.result.element.tag, tag);
      assert.equal(reply.result.element.styles.fill.computed, fill ?? '');
      assert.equal(inline.getPropertyValue('fill'), fill ?? '');
    }
  }
});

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
function layerHistoryBridge({ container = null, initialState = null, stackHint = false } = {}) {
  const listeners = new Map();
  const signals = [];
  const origin = appOrigin;
  const canvasOrigin = 'http://127.0.0.1:47631';
  const parent = { postMessage: message => signals.push(message) };
  const entries = [{ url: `${origin}/home`, state: initialState }];
  const received = [];
  const nativeGo = [];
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
      received.push({ name: 'pushState', state });
      const nextUrl = new URL(String(url), entries[index].url).href;
      entries.splice(index + 1, entries.length - index - 1, { url: nextUrl, state: state ?? null });
      index += 1;
    },
    replaceState(state, _title, url) {
      received.push({ name: 'replaceState', state });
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
    forward() {},
    go(delta) { nativeGo.push(delta); },
  };
  const windowObj = {
    parent, origin, innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener() {},
  };
  const dataset = { miyooCanvasOrigin: canvasOrigin, miyooThemeParam: 'theme', miyooTestHooks: 'true' };
  if (container) dataset.miyooContainer = JSON.stringify(container);
  if (stackHint) dataset.miyooStack = 'true';
  const documentObj = {
    documentElement: { hasAttribute: () => false, setAttribute() {}, append() {}, style: style(), scrollWidth: 390, scrollHeight: 844 },
    body: { style: style(), append() {} },
    title: 'App', readyState: 'loading',
    currentScript: { dataset },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
    styleSheets: [],
  };
  runInNewContext(source, {
    window: windowObj, document: documentObj, URL, location, history,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { fn(); return 1; },
    cancelAnimationFrame() {},
    setTimeout: fn => { fn(); return 1; },
    clearTimeout() {},
    devicePixelRatio: 1, CSS: { supports: () => true }, crypto: globalThis.crypto,
    getComputedStyle: () => style(),
  });
  const send = data => listeners.get('message')({
    source: parent, origin: canvasOrigin, data: { channel: 'miyoo-bridge/1', frameId: 'f1', token: 't1', ...data },
  });
  const bind = async stack => {
    await send({ type: 'init' });
    await send({
      type: 'safeAreaUpdate', safeArea: { top: 47, right: 0, bottom: 0, left: 0 }, isPc: false, ...stack,
    });
  };
  // 模拟浏览器自行新增 hash 条目后触发 hashchange。
  const hashTo = hash => {
    entries.splice(index + 1, entries.length - index - 1, { url: `${origin}/home${hash}`, state: null });
    index += 1;
    listeners.get('hashchange')?.({});
  };
  const navigateBack = () => send({ type: 'request', id: `nav-${Math.random()}`, cmd: 'navigate', payload: { action: 'back' } });
  return {
    entries, received, history, signals, bind, hashTo, navigateBack,
    popCount: () => signals.filter(m => m.type === 'pop-page').length,
    boundaryCount: () => signals.filter(m => m.type === 'back-boundary').length,
    nativeGoCalls: () => nativeGo.slice(),
    nativeBackCalls: () => nativeBackCalls,
    current: () => entries[index],
  };
}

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

test('[业务] resolveSharedStyle 判定语义类规则、防护项（工具类/裸标签/通配符/行内）与跨域降级，applyStyles 同步并保留主元素返回值', async () => {
  const listeners = new Map();
  const replies = [];
  const origin = 'https://canvas.example';
  const parent = { postMessage: message => replies.push(message) };

  const makeRule = (selectorText, cssProps = {}, lengthOverride = null) => {
    const map = new Map(Object.entries(cssProps).map(([k, v]) => [k, [v, '']]));
    return {
      type: 1,
      selectorText,
      style: {
        get length() { return lengthOverride ?? map.size; },
        getPropertyValue: name => map.get(name)?.[0] ?? '',
        getPropertyPriority: name => map.get(name)?.[1] ?? '',
      },
    };
  };

  const makeEl = (id, tag, classes, inlineInit = {}, parentEl = null) => {
    const st = style(inlineInit);
    const el = {
      nodeType: 1,
      localName: tag,
      id,
      classList: classes,
      parentElement: parentEl,
      isConnected: true,
      style: st,
      closest: () => null,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ x: 10, y: 10, left: 10, top: 10, width: 100, height: 40 }),
      getClientRects: () => [1],
      matches: sel => {
        if (sel === '*') return true;
        if (sel === tag) return true;
        if (sel.startsWith('.')) return classes.includes(sel.slice(1));
        if (sel.startsWith('#')) return id === sel.slice(1);
        return false;
      },
    };
    return el;
  };

  const parentBox = makeEl('box', 'section', ['grid']);
  const card1 = makeEl('c1', 'div', ['card'], {}, parentBox);
  const card2 = makeEl('c2', 'div', ['card'], {}, parentBox);
  const utilEl = makeEl('u1', 'div', ['p-4'], {}, parentBox);
  const bareEl = makeEl('b1', 'span', [], {}, parentBox);
  const wildEl = makeEl('w1', 'article', [], {}, parentBox);
  const inlineEl = makeEl('i1', 'div', ['card'], {}, parentBox);
  inlineEl.style.setProperty('border-radius', '4px', 'important');

  const allEls = [card1, card2, utilEl, bareEl, wildEl, inlineEl];
  const bySelector = { '#c1': card1, '#c2': card2, '#u1': utilEl, '#b1': bareEl, '#w1': wildEl, '#i1': inlineEl };
  let shadowAppended = 0;
  let sharedLayer = null;
  const documentElement = {
    hasAttribute: () => false,
    setAttribute() {},
    append(node) { if (node?.isSharedOutline) sharedLayer = node; },
    style: style(),
    scrollWidth: 400,
    scrollHeight: 300,
  };
  let sheets = [
    {
      cssRules: [
        makeRule('*', { 'box-sizing': 'border-box', color: 'rgb(0, 0, 0)' }),
        makeRule('span', { color: 'rgb(10, 10, 10)' }),
        makeRule('.p-4', { padding: '16px' }, 1),
        makeRule('.card', { 'border-radius': '8px', padding: '12px' }, 2),
      ],
    },
  ];
  const document = {
    documentElement,
    currentScript: { dataset: { miyooCanvasOrigin: origin } },
    querySelector: sel => bySelector[sel] || null,
    querySelectorAll: sel => {
      if (sel === '.card') return [card1, card2, inlineEl];
      if (sel === 'div') return [card1, card2, utilEl, inlineEl];
      return allEls.filter(el => el.matches(sel));
    },
    addEventListener() {},
    createElement: () => {
      const node = {
        isSharedOutline: false,
        setAttribute(k, v) { if (k === 'data-miyoo-overlay' && v === 'shared-outlines') this.isSharedOutline = true; },
        style: {},
        remove() { if (sharedLayer === node) sharedLayer = null; },
        attachShadow: () => ({ append() { shadowAppended += 1; } }),
      };
      return node;
    },
    get styleSheets() { return sheets; },
  };
  const location = { href: origin + '/', pathname: '/', search: '', hash: '' };
  const window = { parent, addEventListener: (name, fn) => listeners.set(name, fn) };
  runInNewContext(source, {
    window, document, MutationObserver: class { observe() {} }, requestAnimationFrame() {}, location,
    history: { pushState() {} }, devicePixelRatio: 1,
    CSS: { supports: () => true },
    getComputedStyle: el => ({ getPropertyValue: prop => el?.style?.getPropertyValue(prop) || '8px' }),
  });

  const send = data => listeners.get('message')({ source: parent, origin, data: {
    channel: 'miyoo-bridge/1', frameId: 'frame', token: 'secret', ...data,
  } });
  await send({ type: 'init' });
  const rpc = async (cmd, payload) => {
    const id = String(replies.length);
    await send({ id, type: 'request', cmd, payload });
    const reply = replies.find(r => r.id === id);
    if (reply?.error) throw new Error(reply.error);
    return reply.result;
  };

  // 1. 语义类规则：命中 .card（3 个元素）
  const ruleRes = await rpc('resolveSharedStyle', { selector: '#c1', prop: 'borderRadius' });
  assert.equal(ruleRes.mode, 'rule');
  assert.equal(ruleRes.ruleSelector, '.card');
  assert.equal(ruleRes.count, 3);
  // 2. 防护项：工具类 .p-4、裸标签 span、通配符 *、行内 !important
  assert.equal((await rpc('resolveSharedStyle', { selector: '#u1', prop: 'padding' })).reason, 'utility-class');
  assert.equal((await rpc('resolveSharedStyle', { selector: '#b1', prop: 'color' })).reason, 'bare-tag');
  assert.equal((await rpc('resolveSharedStyle', { selector: '#w1', prop: 'color' })).reason, 'wildcard');
  assert.equal((await rpc('resolveSharedStyle', { selector: '#i1', prop: 'borderRadius' })).reason, 'inline');

  // 3. applyStyles 传入 ruleSelector：同步到所有同规则元素并保留主元素 element/changes 与 affectedCount
  const applied = await rpc('applyStyles', {
    selector: '#c1',
    patch: { borderRadius: '16px' },
    ruleSelector: '.card',
    highlightShared: true,
  });
  assert.equal(applied.applied, true);
  assert.equal(applied.affectedCount, 3);
  assert.equal(applied.element.selector, '#c1');
  assert.equal(applied.changes[0].prop, 'borderRadius');
  assert.equal(card1.style.getPropertyValue('border-radius'), '16px');
  assert.equal(card2.style.getPropertyValue('border-radius'), '16px');
  assert.ok(sharedLayer && shadowAppended > 0);

  // clearSelection 清理淡色轮廓
  await rpc('clearSelection', {});
  assert.equal(sharedLayer, null);

  // 4. 复位后测试跨域样式表降级签名匹配
  await rpc('applyStyles', { selector: '#c1', patch: { borderRadius: null }, ruleSelector: '.card' });
  sheets = [{ get cssRules() { throw new Error('SecurityError'); } }];
  const fallback = await rpc('resolveSharedStyle', { selector: '#c1', prop: 'borderRadius' });
  assert.equal(fallback.mode, 'fallback');
  assert.equal(typeof fallback.fallbackSignature, 'string');
  assert.equal(fallback.count, 3);
});

test('[撤销] 连续二次编辑同一属性仍保持共享规则且一次撤销全还原、不误伤非目标元素、Tailwind 转义类与多声明语义类精确区分', async () => {
  const source = await readFile(new URL('../dist/bridge.js', import.meta.url), 'utf8');
  const origin = 'http://localhost:4321';
  const listeners = new Map();
  const replies = [];
  const parent = { postMessage: data => replies.push(data) };

  const makeStyle = (init = {}) => {
    const map = new Map(Object.entries(init).map(([k, v]) => [k, { value: String(v), priority: '' }]));
    return {
      get length() { return map.size; },
      item: i => [...map.keys()][i] ?? '',
      getPropertyValue: name => map.get(name)?.value || '',
      getPropertyPriority: name => map.get(name)?.priority || '',
      setProperty: (name, value, priority = '') => map.set(name, { value: String(value), priority }),
      removeProperty: name => map.delete(name),
    };
  };
  const makeEl = (id, classes, tag = 'div', initInline = {}) => {
    const classSet = new Set(classes);
    const el = {
      nodeType: 1,
      localName: tag,
      tagName: tag.toUpperCase(),
      id,
      isConnected: true,
      classList: classSet,
      style: makeStyle(initInline),
      getAttribute: name => (name === 'id' ? id : name === 'style' ? '' : null),
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 100, height: 40 }),
      getClientRects: () => [1],
      closest: () => null,
      parentElement: null,
      matches: sel => {
        if (sel === `#${id}`) return true;
        if (sel === '*') return true;
        if (sel === '.list > div') return tag === 'div' && el.parentElement?.classList?.has('list');
        if (sel === '.a *') return Boolean(el.parentElement?.classList?.has('a'));
        if (sel.startsWith('.')) {
          const raw = sel.slice(1).replace(/\\(.)/g, '$1');
          return classSet.has(raw);
        }
        return false;
      },
    };
    return el;
  };

  const listParent = makeEl('list-wrap', ['list']);
  const aParent = makeEl('a-wrap', ['a']);
  const c1 = makeEl('c1', ['card']);
  const c2 = makeEl('c2', ['card']);
  const foreignAtSameSelector = makeEl('foreign', ['other']);
  const twArbitrary = makeEl('tw1', ['rounded-[4px]']);
  const twFraction = makeEl('tw2', ['w-1/2']);
  const twTruncate = makeEl('tw3', ['truncate']);
  const borderCard = makeEl('bc1', ['border-card']);
  const borderCard2 = makeEl('bc2', ['border-card']);
  const listDiv = makeEl('ld1', []);
  listDiv.parentElement = listParent;
  const aChild = makeEl('ac1', ['inner']);
  aChild.parentElement = aParent;
  const noClassEl = makeEl('nc1', []);

  const allEls = [c1, c2, foreignAtSameSelector, twArbitrary, twFraction, twTruncate, borderCard, borderCard2, listDiv, aChild, noClassEl];
  const bySelector = Object.fromEntries(allEls.map(el => [`#${el.id}`, el]));
  // 模拟跨画板复用同一位置选择器，但目标元素并不匹配 .card
  bySelector['#same-pos-non-card'] = foreignAtSameSelector;

  const makeRule = (selectorText, decls) => ({
    type: 1,
    selectorText,
    style: makeStyle(decls),
  });
  let sheets = [
    { get cssRules() { throw new Error('SecurityError'); } }, // 跨域字体表在前，不应阻塞后续可读表
    {
      cssRules: [
        makeRule('.card', { 'border-radius': '8px', padding: '12px' }),
        makeRule('.rounded-\\[4px\\]', { 'border-radius': '4px' }),
        makeRule('.w-1\\/2', { width: '50%' }),
        makeRule('.truncate', { overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }),
        makeRule('.border-card', { 'border-radius': '10px', 'border-color': '#cbd5e1' }),
        makeRule('.list > div', { margin: '4px' }),
        makeRule('.a *', { color: 'rgb(1, 2, 3)' }),
      ],
    },
  ];
  const document = {
    documentElement: { scrollWidth: 390, scrollHeight: 844, clientWidth: 390, clientHeight: 844, hasAttribute: () => false, setAttribute() {}, getAttribute: () => null, append() {}, style: {} },
    currentScript: { dataset: { miyooCanvasOrigin: origin } },
    querySelector: sel => bySelector[sel] || null,
    querySelectorAll: sel => allEls.filter(el => el.matches(sel)),
    addEventListener() {},
    createElement: () => ({ setAttribute() {}, style: {}, remove() {}, attachShadow: () => ({ append() {} }) }),
    get styleSheets() { return sheets; },
  };
  const location = { href: origin + '/', pathname: '/', search: '', hash: '' };
  const window = { parent, addEventListener: (name, fn) => listeners.set(name, fn) };
  runInNewContext(source, {
    window, document, MutationObserver: class { observe() {} }, requestAnimationFrame() {}, location,
    history: { pushState() {} }, devicePixelRatio: 1,
    CSS: { supports: () => true },
    getComputedStyle: el => ({ getPropertyValue: prop => el?.style?.getPropertyValue(prop) || '8px' }),
  });

  const send = data => listeners.get('message')({ source: parent, origin, data: {
    channel: 'miyoo-bridge/1', frameId: 'frame', token: 'secret', ...data,
  } });
  await send({ type: 'init' });
  const rpc = async (cmd, payload) => {
    const id = String(replies.length);
    await send({ id, type: 'request', cmd, payload });
    const reply = replies.find(r => r.id === id);
    if (reply?.error) throw new Error(reply.error);
    return reply.result;
  };

  // 1. 连续二次编辑同一元素同一属性：首次编辑后再次 resolveSharedStyle 仍应命中 .card 规则，而非误判 single/inline
  assert.equal((await rpc('resolveSharedStyle', { selector: '#c1', prop: 'borderRadius' })).mode, 'rule');
  await rpc('applyStyles', { selector: '#c1', patch: { borderRadius: '16px' }, ruleSelector: '.card' });
  const secondResolve = await rpc('resolveSharedStyle', { selector: '#c1', prop: 'borderRadius' });
  assert.equal(secondResolve.mode, 'rule');
  assert.equal(secondResolve.ruleSelector, '.card');
  await rpc('applyStyles', { selector: '#c1', patch: { borderRadius: '24px' }, ruleSelector: '.card' });
  assert.equal(c1.style.getPropertyValue('border-radius'), '24px');
  assert.equal(c2.style.getPropertyValue('border-radius'), '24px');
  // 一次撤销全部还原
  await rpc('applyStyles', { selector: '#c1', patch: { borderRadius: null }, ruleSelector: '.card' });
  assert.equal(c1.style.getPropertyValue('border-radius'), '');
  assert.equal(c2.style.getPropertyValue('border-radius'), '');

  // 2. 非 targets 元素即使匹配 patch.selector 也不得被误改
  const nonTargetRes = await rpc('applyStyles', {
    selector: '#same-pos-non-card',
    patch: { borderRadius: '30px' },
    ruleSelector: '.card',
  });
  assert.equal(foreignAtSameSelector.style.getPropertyValue('border-radius'), '');
  assert.equal(nonTargetRes.affectedCount, 2);

  // 3. Tailwind 转义类、atomic 工具类与组合末段通配/裸标签退回 single，多声明语义类 .border-card 保持 rule
  assert.equal((await rpc('resolveSharedStyle', { selector: '#tw1', prop: 'borderRadius' })).reason, 'utility-class');
  assert.equal((await rpc('resolveSharedStyle', { selector: '#tw2', prop: 'width' })).reason, 'utility-class');
  assert.equal((await rpc('resolveSharedStyle', { selector: '#tw3', prop: 'overflow' })).reason, 'utility-class');
  assert.equal((await rpc('resolveSharedStyle', { selector: '#ld1', prop: 'margin' })).reason, 'bare-tag');
  assert.equal((await rpc('resolveSharedStyle', { selector: '#ac1', prop: 'color' })).reason, 'wildcard');
  const borderCardRes = await rpc('resolveSharedStyle', { selector: '#bc1', prop: 'borderRadius' });
  assert.equal(borderCardRes.mode, 'rule');
  assert.equal(borderCardRes.ruleSelector, '.border-card');

  // 4. 跨域表存在且无可读规则命中时，无类名元素不降级为全裸标签匹配
  const noClassRes = await rpc('resolveSharedStyle', { selector: '#nc1', prop: 'borderRadius' });
  assert.equal(noClassRes.mode, 'single');
  assert.equal(noClassRes.reason, 'no-classes');
});

test('[业务] 容器桥 openPage 优先入参 urlPath、缺省/空串回退静态 url 并拦截危险协议', async () => {
  const origin = appOrigin;
  const canvasOrigin = 'https://canvas.example';
  const signals = [];
  const listeners = new Map();
  let currentHref = `${origin}/home`;
  const location = {
    get href() { return currentHref; },
    set href(val) { currentHref = val; },
    get pathname() { return new URL(currentHref).pathname; },
    get search() { return new URL(currentHref).search; },
    get hash() { return new URL(currentHref).hash; },
    origin,
  };
  const container = {
    kind: 'app',
    vars: { clientType: 'ios' },
    bridge: {
      global: 'WebViewJavascriptBridge',
      handlers: {
        nav: {
          methodPath: 'method',
          methods: {
            openWithFallback: { action: 'openPage', urlPath: 'url', url: '/login?from=bridge', presentation: 'present' },
            openStaticOnly: { action: 'openPage', url: '/static-only' },
            openNoUrl: { action: 'openPage', urlPath: 'url' },
            openDangerousStatic: { action: 'openPage', url: 'javascript:alert(1)' },
          },
        },
      },
      legacy: {
        webkitHandler: 'nativeBridge',
        calls: {
          legacyLogin: { action: 'openPage', urlPath: 'url', url: '/legacy-login' },
          legacyDangerous: { action: 'openPage', url: 'data:text/html,1' },
        },
      },
    },
  };
  const windowObj = {
    parent: { postMessage: message => signals.push(message) },
    origin,
    name: '',
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    addEventListener: (n, fn) => listeners.set(n, fn),
    removeEventListener() {},
  };
  const documentObj = {
    documentElement: { hasAttribute: () => false, setAttribute() {}, append() {}, style: style(), scrollWidth: 390, scrollHeight: 844 },
    body: { style: style(), append() {} },
    title: 'App',
    readyState: 'loading',
    currentScript: {
      dataset: {
        miyooCanvasOrigin: canvasOrigin,
        miyooBoard: 'b1',
        miyooContainer: JSON.stringify(container),
      },
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
    styleSheets: [],
  };
  runInNewContext(source, {
    window: windowObj, document: documentObj, URL, location,
    history: { state: null, back() {}, forward() {}, go() {}, pushState() {}, replaceState() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    devicePixelRatio: 1,
    CSS: { supports: () => true },
    crypto: globalThis.crypto,
    getComputedStyle: () => style(),
  });

  // 绑定帧鉴权以开启压栈导航（stackEnabled && binding）
  const send = data => listeners.get('message')({
    source: windowObj.parent,
    origin: canvasOrigin,
    data: { channel: 'miyoo-bridge/1', frameId: 'frame', token: 'secret', ...data },
  });
  await send({ type: 'init' });
  await send({ type: 'safeAreaUpdate', safeArea: { top: 47, right: 0, bottom: 0, left: 0 }, isPc: false, stackEnabled: true });

  const bridgeApi = windowObj.WebViewJavascriptBridge;
  const legacyApi = windowObj.webkit.messageHandlers.nativeBridge;
  const pushSignals = () => signals.filter(m => m.type === 'push-page');

  // 1. 入参含有效 URL 时优先使用入参，覆盖静态 url
  bridgeApi.callHandler('nav', { method: 'openWithFallback', url: '/detail?id=42' });
  assert.equal(pushSignals().at(-1).url, `${origin}/detail?id=42`);
  assert.equal(pushSignals().at(-1).presentation, 'present');

  // 2. 入参为空串或缺失时回退使用 spec.url
  bridgeApi.callHandler('nav', { method: 'openWithFallback', url: '' });
  assert.equal(pushSignals().at(-1).url, `${origin}/login?from=bridge`);
  assert.equal(pushSignals().at(-1).presentation, 'present');

  bridgeApi.callHandler('nav', { method: 'openWithFallback' });
  assert.equal(pushSignals().at(-1).url, `${origin}/login?from=bridge`);

  // 3. 仅配置静态 url（未配 urlPath）时，即使 data 含 id 字段也不误取 data.id
  bridgeApi.callHandler('nav', { method: 'openStaticOnly', id: 'should-not-be-used' });
  assert.equal(pushSignals().at(-1).url, `${origin}/static-only`);

  // 4. 二者皆空时拦截，不压栈也不改写 location.href
  const countBeforeEmpty = pushSignals().length;
  bridgeApi.callHandler('nav', { method: 'openNoUrl', url: '' });
  assert.equal(pushSignals().length, countBeforeEmpty);
  assert.equal(currentHref, `${origin}/home`);

  // 5. 危险协议在运行时被拦截（来自入参及来自静态 url 均拦截）
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>1</script>', '//evil.com/x', '/bad\npath', 'http://u:p@127.0.0.1/x']) {
    bridgeApi.callHandler('nav', { method: 'openWithFallback', url: bad });
    assert.equal(pushSignals().length, countBeforeEmpty, bad);
    assert.equal(currentHref, `${origin}/home`, bad);
  }
  bridgeApi.callHandler('nav', { method: 'openDangerousStatic' });
  assert.equal(pushSignals().length, countBeforeEmpty);
  assert.equal(currentHref, `${origin}/home`);

  // 6. legacy.calls 同样支持回退静态 url 与拦截危险协议
  legacyApi.postMessage({ type: 'legacyLogin', shareData: {} });
  assert.equal(pushSignals().at(-1).url, `${origin}/legacy-login`);
  const countAfterLegacy = pushSignals().length;
  legacyApi.postMessage({ type: 'legacyDangerous', shareData: {} });
  assert.equal(pushSignals().length, countAfterLegacy);
  assert.equal(currentHref, `${origin}/home`);

  // 7. 跨源 https 地址不走 push-page 压栈，直接通过 location.href 跳转
  bridgeApi.callHandler('nav', { method: 'openWithFallback', url: 'https://example.com/external' });
  assert.equal(pushSignals().length, countAfterLegacy);
  assert.equal(currentHref, 'https://example.com/external');
});

function gestureBridge() {
  const origin = `https://app--proj.${CANVAS_HOSTNAME}:47631`;
  const canvasOrigin = 'https://canvas.example';
  const winListeners = new Map();
  const docListeners = new Map();
  const signals = [];
  const replies = [];
  const openCalls = [];
  const parent = {
    postMessage(msg) {
      if (msg.type === 'response') replies.push(msg);
      else signals.push(msg);
    },
  };

  class MockElement {
    constructor({ id = '', tag = 'div', attrs = {}, rect = { left: 10, top: 10, width: 100, height: 40 }, isContentEditable = false, role = '' } = {}) {
      this.id = id;
      this.localName = tag;
      this.tagName = tag.toUpperCase();
      this.classList = [];
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.isContentEditable = isContentEditable;
      this._attrs = new Map(Object.entries(attrs));
      if (role) this._attrs.set('role', role);
      this._rect = { ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height, x: rect.left, y: rect.top };
      this.style = style();
      this.scrollWidth = rect.width;
      this.clientWidth = rect.width;
      this.scrollHeight = rect.height;
      this.clientHeight = rect.height;
    }
    set parent(node) { this.parentElement = node; }
    append(...nodes) {
      for (const node of nodes) {
        if (node && typeof node === 'object') {
          node.parentElement = this;
          this.children.push(node);
        }
      }
    }
    hasAttribute(name) { return this._attrs.has(name); }
    getAttribute(name) { return this._attrs.get(name) ?? null; }
    setAttribute(name, val = '') { this._attrs.set(name, String(val)); }
    removeAttribute(name) { this._attrs.delete(name); }
    toggleAttribute(name, force) {
      const next = force === undefined ? !this._attrs.has(name) : Boolean(force);
      if (next) this._attrs.set(name, '');
      else this._attrs.delete(name);
      return next;
    }
    matches(selector) {
      return selector.split(',').some(part => {
        const s = part.trim();
        if (!s) return false;
        if (s === 'a[href]') return this.localName === 'a' && this._attrs.has('href');
        if (s === '[contenteditable]:not([contenteditable="false"])') return this._attrs.has('contenteditable') && this._attrs.get('contenteditable') !== 'false';
        if (s.startsWith('#')) return '#' + this.id === s;
        const roleMatch = /^\[role="([^"]+)"\]$/.exec(s);
        if (roleMatch) return this._attrs.get('role') === roleMatch[1];
        const attrMatch = /^\[([^\]=]+)\]$/.exec(s);
        if (attrMatch) return this._attrs.has(attrMatch[1]);
        return this.localName === s;
      });
    }
    closest(selector) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (cur.matches(selector)) return cur;
      }
      return null;
    }
    contains(other) {
      for (let cur = other; cur; cur = cur.parentElement) {
        if (cur === this) return true;
      }
      return false;
    }
    getBoundingClientRect() { return this._rect; }
    getClientRects() { return [this._rect]; }
    attachShadow() { return { append() {} }; }
  }

  const documentElement = new MockElement({ tag: 'html', rect: { left: 0, top: 0, width: 390, height: 844 } });
  const body = new MockElement({ tag: 'body', rect: { left: 0, top: 0, width: 390, height: 844 } });
  documentElement.append(body);
  const normalBtn = new MockElement({ id: 'normal-btn', tag: 'button', rect: { left: 20, top: 20, width: 120, height: 40 } });
  normalBtn.textContent = '普通按钮';
  const linkedBtn = new MockElement({ id: 'linked-btn', tag: 'button', rect: { left: 20, top: 80, width: 120, height: 40 } });
  linkedBtn.textContent = '去详情页';
  const linkAnchor = new MockElement({ id: 'ext-link', tag: 'a', attrs: { href: '/detail', target: '_blank' }, rect: { left: 20, top: 140, width: 120, height: 40 } });
  linkAnchor.textContent = '详情链接';
  const textInput = new MockElement({ id: 'page-input', tag: 'input', rect: { left: 20, top: 200, width: 200, height: 36 } });
  const textArea = new MockElement({ id: 'page-textarea', tag: 'textarea', rect: { left: 20, top: 250, width: 200, height: 60 } });
  const selectEl = new MockElement({ id: 'page-select', tag: 'select', rect: { left: 20, top: 320, width: 200, height: 36 } });
  const editableDiv = new MockElement({ id: 'page-ce', tag: 'div', attrs: { contenteditable: 'true' }, isContentEditable: true, rect: { left: 20, top: 370, width: 200, height: 40 } });
  const ceFalseChild = new MockElement({ id: 'ce-island', tag: 'div', attrs: { contenteditable: 'false' }, isContentEditable: false, rect: { left: 25, top: 375, width: 40, height: 20 } });
  editableDiv.append(ceFalseChild);
  const roleTextbox = new MockElement({ id: 'role-textbox', tag: 'div', role: 'textbox', rect: { left: 20, top: 430, width: 200, height: 36 } });
  const allElements = [normalBtn, linkedBtn, linkAnchor, textInput, textArea, selectEl, editableDiv, ceFalseChild, roleTextbox];
  for (const el of [normalBtn, linkedBtn, linkAnchor, textInput, textArea, selectEl, editableDiv, roleTextbox]) body.append(el);

  const hitAt = (x, y) => {
    for (let i = allElements.length - 1; i >= 0; i -= 1) {
      const r = allElements[i]._rect;
      if (x >= r.left && x < r.right && y >= r.top && y < r.bottom) return allElements[i];
    }
    return body;
  };

  let hidden = false;
  const documentObj = {
    documentElement,
    body,
    get hidden() { return hidden; },
    activeElement: body,
    title: 'Gestures',
    readyState: 'loading',
    currentScript: { dataset: { miyooCanvasOrigin: canvasOrigin, miyooBoard: 'b1' } },
    elementFromPoint: (x, y) => hitAt(x, y),
    elementsFromPoint: (x, y) => [hitAt(x, y), body, documentElement],
    querySelector: sel => allElements.find(el => el.matches(sel)) ?? null,
    querySelectorAll: sel => allElements.filter(el => el.matches(sel)),
    addEventListener(name, fn) {
      if (!docListeners.has(name)) docListeners.set(name, []);
      docListeners.get(name).push(fn);
    },
    createElement: tag => new MockElement({ tag }),
    styleSheets: [],
  };

  const windowObj = {
    parent,
    origin,
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    open(url, target) { openCalls.push([url, target]); return null; },
    addEventListener(name, fn) {
      if (!winListeners.has(name)) winListeners.set(name, []);
      winListeners.get(name).push(fn);
    },
    removeEventListener() {},
  };

  runInNewContext(source, {
    Element: MockElement,
    window: windowObj,
    document: documentObj,
    URL,
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    performance: globalThis.performance,
    location: { href: `${origin}/home`, pathname: '/home', search: '', hash: '' },
    history: { state: null, back() {}, forward() {}, go() {}, pushState() {}, replaceState() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { fn(); return 1; },
    cancelAnimationFrame() {},
    devicePixelRatio: 1,
    CSS: { escape: s => s, supports: () => true },
    crypto: globalThis.crypto,
    getComputedStyle: el => el.style ?? style(),
  });

  const emitWindow = (name, props = {}) => {
    const path = props.composedPath ? props.composedPath() : (props.target ? [props.target, body, documentElement] : [documentObj, windowObj]);
    let defaultPrevented = false;
    let stopped = false;
    let stoppedImmediate = false;
    const event = {
      type: name,
      button: 0,
      isTrusted: true,
      cancelable: true,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      ...props,
      get defaultPrevented() { return defaultPrevented; },
      get propagationStopped() { return stopped; },
      get immediateStopped() { return stoppedImmediate; },
      preventDefault() { defaultPrevented = true; },
      stopPropagation() { stopped = true; },
      stopImmediatePropagation() { stoppedImmediate = true; },
      composedPath: () => path,
    };
    for (const fn of winListeners.get(name) ?? []) {
      fn(event);
      if (stoppedImmediate) break;
    }
    return event;
  };

  let reqId = 0;
  const send = data => {
    for (const fn of winListeners.get('message') ?? []) {
      fn({
        source: parent,
        origin: canvasOrigin,
        data: { channel: 'miyoo-bridge/1', frameId: 'f1', token: 't1', ...data },
      });
    }
  };
  const request = async (cmd, payload) => {
    const id = `r-${++reqId}`;
    await send({ type: 'request', id, cmd, payload });
    return replies.find(item => item.id === id);
  };

  return {
    send,
    request,
    emitWindow,
    signals,
    openCalls,
    documentObj,
    documentElement,
    setHidden(value) { hidden = value; },
    elements: { normalBtn, linkedBtn, linkAnchor, textInput, textArea, selectEl, editableDiv, ceFalseChild, roleTextbox },
  };
}

test('[业务] bridge #49: 默认 V 态支持 Cmd 悬停拾取与 Cmd+Click 拦截跳转进入编辑，普通点击仅命中连线入口时跳转', async () => {
  const b = gestureBridge();
  await b.send({ type: 'init' });
  await b.send({ type: 'safeAreaUpdate', safeArea: { top: 47, right: 0, bottom: 0, left: 0 }, isPc: false, stackEnabled: true });
  await b.request('canvas-metrics', {
    active: true,
    metrics: { x: 100, y: 80, sx: 0.5, sy: 0.5, dpr: 2, clip: { left: 0, top: 0, right: 1200, bottom: 900 } },
  });
  await b.request('syncLinkAnchors', {
    anchors: [{ id: 'edge-1', anchor: { route: '/home', selector: '#linked-btn' } }],
  });

  // 1. 普通点击未连线按钮：不阻止默认行为、不发 follow-link/inspect-select
  const normalClick = b.emitWindow('click', { target: b.elements.normalBtn });
  assert.equal(normalClick.defaultPrevented, false);
  assert.equal(b.signals.filter(m => m.type === 'follow-link').length, 0);
  assert.equal(b.signals.filter(m => m.type === 'inspect-select').length, 0);

  // 2. 普通点击已连线按钮：拦截原事件并发出 follow-link
  const linkedClick = b.emitWindow('click', { target: b.elements.linkedBtn });
  assert.equal(linkedClick.defaultPrevented, true);
  assert.equal(linkedClick.immediateStopped, true);
  assert.equal(b.signals.filter(m => m.type === 'follow-link').at(-1).edgeId, 'edge-1');

  // 3. Cmd 悬停高亮元素与十字拾取态，松开 Cmd 高亮和拾取态消失
  b.emitWindow('pointermove', { target: b.elements.linkAnchor, clientX: 50, clientY: 150, metaKey: true });
  assert.equal(b.documentElement.getAttribute('data-miyoo-canvas-pick'), 'true');
  assert.equal(b.elements.linkAnchor.hasAttribute('data-miyoo-canvas-hover'), true);
  b.emitWindow('keyup', { key: 'Meta', metaKey: false });
  assert.equal(b.documentElement.hasAttribute('data-miyoo-canvas-pick'), false);
  assert.equal(b.elements.linkAnchor.hasAttribute('data-miyoo-canvas-hover'), false);

  // 4. Cmd+Click <a href target="_blank">：拦截全部鼠标阶段与链接跳转，直接 enterEdit，并在切 edit 时保留选中态
  const down = b.emitWindow('pointerdown', { target: b.elements.linkAnchor, clientX: 50, clientY: 150, metaKey: true });
  const mdown = b.emitWindow('mousedown', { target: b.elements.linkAnchor, clientX: 50, clientY: 150, metaKey: true });
  const up = b.emitWindow('pointerup', { target: b.elements.linkAnchor, clientX: 50, clientY: 150, metaKey: true });
  const clk = b.emitWindow('click', { target: b.elements.linkAnchor, clientX: 50, clientY: 150, metaKey: true });
  for (const ev of [down, mdown, up, clk]) assert.equal(ev.defaultPrevented, true);
  assert.equal(b.openCalls.length, 0);
  assert.equal(b.signals.filter(m => m.type === 'push-page').length, 0);
  assert.equal(b.signals.filter(m => m.type === 'follow-link').length, 1);
  const picked = b.signals.filter(m => m.type === 'inspect-select').at(-1);
  assert.equal(picked.enterEdit, true);
  assert.equal(picked.element.selector, '#ext-link');
  assert.equal(b.elements.linkAnchor.hasAttribute('data-miyoo-canvas-selected'), true);

  // 宿主随即下发 setCanvasTool({ tool: 'edit' })，不能清掉刚刚 Cmd 点选的元素
  await b.request('setCanvasTool', { tool: 'edit' });
  assert.equal(b.elements.linkAnchor.hasAttribute('data-miyoo-canvas-selected'), true);

  // 切回默认 preview 时，Cmd+Click 已连线按钮同样直接进入编辑而非跳转
  await b.request('setCanvasTool', { tool: 'preview' });
  assert.equal(b.elements.linkAnchor.hasAttribute('data-miyoo-canvas-selected'), false);
  b.emitWindow('pointerdown', { target: b.elements.linkedBtn, clientX: 40, clientY: 90, ctrlKey: true });
  b.emitWindow('click', { target: b.elements.linkedBtn, clientX: 40, clientY: 90, ctrlKey: true });
  assert.equal(b.signals.filter(m => m.type === 'follow-link').length, 1);
  assert.equal(b.signals.filter(m => m.type === 'inspect-select').at(-1).element.selector, '#linked-btn');
});

test('[业务] bridge #45: 默认 V 态 Hover 已连线入口仅发送 link-anchor-hover 不加元素提示，移出/按 Cmd/点击后清零', async () => {
  const b = gestureBridge();
  await b.send({ type: 'init' });
  await b.request('canvas-metrics', {
    active: true,
    metrics: { x: 100, y: 80, sx: 0.5, sy: 0.5, dpr: 2, clip: { left: 0, top: 0, right: 1200, bottom: 900 } },
  });
  await b.request('syncLinkAnchors', {
    anchors: [{ id: 'edge-1', anchor: { route: '/home', selector: '#linked-btn' } }],
  });

  const hovers = () => b.signals.filter(m => m.type === 'link-anchor-hover').map(m => m.edgeId);

  // 1. Hover 已连线按钮：发出 edge-1 且不设置编辑态元素高亮
  b.emitWindow('pointermove', { target: b.elements.linkedBtn, clientX: 40, clientY: 90 });
  assert.deepEqual(hovers(), ['edge-1']);
  assert.equal(b.elements.linkedBtn.hasAttribute('data-miyoo-canvas-hover'), false);

  // 2. 重复在同一按钮上移动不重复发送
  b.emitWindow('pointermove', { target: b.elements.linkedBtn, clientX: 42, clientY: 92 });
  assert.deepEqual(hovers(), ['edge-1']);

  // 3. 按住 Cmd 拾取时立即清除连线 hover
  b.emitWindow('pointermove', { target: b.elements.linkedBtn, clientX: 42, clientY: 92, metaKey: true });
  assert.deepEqual(hovers(), ['edge-1', null]);
  assert.equal(b.elements.linkedBtn.hasAttribute('data-miyoo-canvas-hover'), true);

  // 4. 松开 Cmd 再移回已连线按钮重新触发 hover，移到未连线按钮清零
  b.emitWindow('keyup', { key: 'Meta', metaKey: false });
  b.emitWindow('pointermove', { target: b.elements.linkedBtn, clientX: 42, clientY: 92 });
  assert.deepEqual(hovers(), ['edge-1', null, 'edge-1']);
  b.emitWindow('pointermove', { target: b.elements.normalBtn, clientX: 20, clientY: 20 });
  assert.deepEqual(hovers(), ['edge-1', null, 'edge-1', null]);

  // 5. Hover 后点击该入口元素，触发 follow-link 同时清零 hover
  b.emitWindow('pointermove', { target: b.elements.linkedBtn, clientX: 40, clientY: 90 });
  assert.deepEqual(hovers(), ['edge-1', null, 'edge-1', null, 'edge-1']);
  b.emitWindow('click', { target: b.elements.linkedBtn });
  assert.deepEqual(hovers(), ['edge-1', null, 'edge-1', null, 'edge-1', null]);
  assert.equal(b.signals.filter(m => m.type === 'follow-link').at(-1).edgeId, 'edge-1');
});

test('bridge #49: 空格抓手最高优先级、跨 iframe blur/hidden 恢复与 Cmd+滚轮缩放收起高亮', async () => {
  const b = gestureBridge();
  await b.send({ type: 'init' });
  await b.request('canvas-metrics', {
    active: true,
    metrics: { x: 100, y: 80, sx: 0.5, sy: 0.5, dpr: 2, clip: { left: 0, top: 0, right: 1200, bottom: 900 } },
  });

  // 1. 按下空格：阻止默认滚动，发出 space { active: true }，清理悬停高亮并拦截后续点击和滚轮
  b.emitWindow('pointermove', { target: b.elements.normalBtn, clientX: 40, clientY: 30, metaKey: true });
  assert.equal(b.elements.normalBtn.hasAttribute('data-miyoo-canvas-hover'), true);

  const spaceDown = b.emitWindow('keydown', { key: ' ', code: 'Space', target: b.documentObj.body });
  assert.equal(spaceDown.defaultPrevented, true);
  assert.deepEqual(b.signals.filter(m => m.type === 'space').at(-1).active, true);
  assert.equal(b.elements.normalBtn.hasAttribute('data-miyoo-canvas-hover'), false);

  const blockedClick = b.emitWindow('click', { target: b.elements.normalBtn });
  const blockedZoomWheel = b.emitWindow('wheel', { target: b.elements.normalBtn, clientX: 40, clientY: 30, deltaY: -120, metaKey: true });
  assert.equal(blockedClick.defaultPrevented, true);
  assert.equal(blockedZoomWheel.defaultPrevented, true);
  assert.equal(b.signals.filter(m => m.type === 'canvas-zoom').length, 0);

  // 松开空格：keyup 恢复
  b.emitWindow('keyup', { key: ' ', code: 'Space' });
  const spaceUp = b.signals.filter(m => m.type === 'space').at(-1);
  assert.equal(spaceUp.active, false);
  assert.equal(spaceUp.reason, 'keyup');

  // 2. 失焦（blur）和页面隐藏（visibilitychange）不会卡死在抓手态
  b.emitWindow('keydown', { key: ' ', code: 'Space', target: b.documentObj.body });
  b.emitWindow('blur');
  const spaceBlur = b.signals.filter(m => m.type === 'space').at(-1);
  assert.equal(spaceBlur.active, false);
  assert.equal(spaceBlur.reason, 'blur');

  b.emitWindow('keydown', { key: ' ', code: 'Space', target: b.documentObj.body });
  b.setHidden(true);
  for (const fn of b.docListeners?.get('visibilitychange') ?? []) fn({});
  b.emitWindow('blur');

  // 3. preview 态普通滚轮透传页面滚动，Cmd/Ctrl+滚轮拦截浏览器缩放并转发坐标到宿主同时收起 hover
  b.emitWindow('pointermove', { target: b.elements.normalBtn, clientX: 40, clientY: 30, metaKey: true });
  assert.equal(b.elements.normalBtn.hasAttribute('data-miyoo-canvas-hover'), true);
  const normalWheel = b.emitWindow('wheel', { target: b.elements.normalBtn, clientX: 40, clientY: 30, deltaY: 100 });
  assert.equal(normalWheel.defaultPrevented, false);

  const zoomWheel = b.emitWindow('wheel', { target: b.elements.normalBtn, clientX: 40, clientY: 30, deltaY: -100, deltaMode: 0, metaKey: true });
  assert.equal(zoomWheel.defaultPrevented, true);
  assert.equal(b.elements.normalBtn.hasAttribute('data-miyoo-canvas-hover'), false);
  const zoomSignal = b.signals.filter(m => m.type === 'canvas-zoom').at(-1);
  assert.equal(zoomSignal.x, 120);
  assert.equal(zoomSignal.y, 95);
  assert.equal(zoomSignal.deltaY, -100);
});

test('[业务] bridge #49/#130L: 页面输入框焦点保护，非输入态单键 Z 透传缩放、V 返回默认常态且编辑区不拦截空格/V/C/Z/Backspace', async () => {
  const b = gestureBridge();
  await b.send({ type: 'init' });
  await b.request('canvas-metrics', {
    active: true,
    metrics: { x: 100, y: 80, sx: 0.5, sy: 0.5, dpr: 2, clip: { left: 0, top: 0, right: 1200, bottom: 900 } },
  });

  // 1. 非编辑焦点下：单键 Z（含松开 z-up）转发缩放快捷键，Cmd+Z 不误转单键 z，V 正常转发
  const zEv = b.emitWindow('keydown', { key: 'z', code: 'KeyZ', target: b.elements.normalBtn });
  assert.equal(zEv.defaultPrevented, true);
  assert.equal(b.signals.filter(m => m.type === 'shortcut').at(-1).key, 'z');
  b.emitWindow('keyup', { key: 'z', code: 'KeyZ', target: b.elements.normalBtn });
  assert.equal(b.signals.filter(m => m.type === 'shortcut').at(-1).key, 'z-up');
  assert.equal(b.emitWindow('keydown', { key: 'z', code: 'KeyZ', metaKey: true, target: b.elements.normalBtn }).defaultPrevented, false);
  assert.equal(b.emitWindow('keydown', { key: 'v', code: 'KeyV', target: b.elements.normalBtn }).defaultPrevented, true);
  assert.equal(b.signals.filter(m => m.type === 'shortcut').at(-1).key, 'v');

  // 2. 在 edit 模式下将焦点放到各类输入框时，空格/V/C/Z/Backspace 全部放行给输入框
  const shortcutCountBeforeInputs = b.signals.filter(m => m.type === 'shortcut').length;
  await b.request('setCanvasTool', { tool: 'edit' });
  for (const el of [b.elements.textInput, b.elements.textArea, b.elements.selectEl, b.elements.editableDiv, b.elements.roleTextbox]) {
    for (const [key, code] of [[' ', 'Space'], ['v', 'KeyV'], ['c', 'KeyC'], ['z', 'KeyZ'], ['Backspace', 'Backspace']]) {
      assert.equal(b.emitWindow('keydown', { key, code, target: el }).defaultPrevented, false, `${el.id} 中的 ${key} 不得被拦截`);
    }
  }
  assert.equal(b.signals.filter(m => m.type === 'space').length, 0);
  assert.equal(b.signals.filter(m => m.type === 'shortcut').length, shortcutCountBeforeInputs);

  // 3. contenteditable="false" 非编辑孤岛中，快捷键仍然正常生效
  assert.equal(b.emitWindow('keydown', { key: ' ', code: 'Space', target: b.elements.ceFalseChild }).defaultPrevented, true);
  assert.equal(b.signals.filter(m => m.type === 'space').at(-1).active, true);
});

test('[业务] bridge #82: 打包产物为单脚本 IIFE（无 ESM import/export），且兼容 ?tools 延迟挂载入口', async () => {
  const distSource = await readFile(new URL('../dist/bridge.js', import.meta.url), 'utf8');
  assert.match(distSource, /^\(\(\)=>\{/);
  assert.match(distSource, /\}\)\(\);\s*$/);
  assert.equal(/(?:^|[;\n])\s*(?:import|export)\b/.test(distSource), false);

  const origin = 'https://canvas.example';
  const listeners = new Map();
  const replies = [];
  const parent = { postMessage: message => replies.push(message) };
  const attrs = new Set();
  const documentElement = {
    hasAttribute: name => attrs.has(name),
    setAttribute: name => attrs.add(name),
    removeAttribute: name => attrs.delete(name),
    append() {},
    style: style(),
    scrollWidth: 390,
    scrollHeight: 844,
  };
  const document = {
    documentElement,
    currentScript: null,
    readyState: 'complete',
    title: 'Deferred',
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: () => ({ setAttribute() {}, style: {}, append() {}, attachShadow: () => ({ append() {} }) }),
    styleSheets: [],
  };
  const window = { parent, addEventListener: (name, fn) => listeners.set(name, fn) };
  window.window = window;
  const wrapped = `function connect(miyooDeferredEntry) {\n${distSource}\n}\nconnect(miyooDeferredEntry);`;
  runInNewContext(wrapped, {
    window,
    document,
    miyooDeferredEntry: { dataset: { miyooCanvasOrigin: origin } },
    MutationObserver: class { observe() {} },
    requestAnimationFrame() {},
    location: { href: origin + '/deferred', pathname: '/deferred', search: '', hash: '' },
    history: { replaceState() {} },
    devicePixelRatio: 1,
    getComputedStyle: () => style(),
    setTimeout: fn => { fn(); return 1; },
  });

  const hello = replies.find(m => m.channel === 'miyoo-bridge/1' && m.type === 'hello');
  assert.ok(hello, '延迟挂载入口应发出 hello');
  await listeners.get('message')({
    source: parent,
    origin,
    data: { channel: 'miyoo-bridge/1', type: 'init', frameId: 'f1', token: 't1' },
  });
  await listeners.get('message')({
    source: parent,
    origin,
    data: { channel: 'miyoo-bridge/1', type: 'request', frameId: 'f1', token: 't1', id: 'ping-1', cmd: 'ping', payload: {} },
  });
  const reply = replies.find(m => m.type === 'response' && m.id === 'ping-1');
  assert.equal(reply?.ok, true);
  assert.equal(reply?.result, 'pong');
});

test('Issue #93: computeElementSpacing 计算分离、交叉轴错位、包含与部分重叠的元素间距', async () => {
  const { computeElementSpacing } = await import('../src/bridge/measure.js');

  const disjointAligned = computeElementSpacing(
    { left: 10, top: 20, right: 110, bottom: 60, width: 100, height: 40 },
    { left: 122.4, top: 20, right: 200, bottom: 60, width: 77.6, height: 40 },
  );
  assert.equal(disjointAligned.guides.length, 0);
  assert.deepEqual(disjointAligned.lines.map(l => [l.axis, l.value]), [['x', 12.4]]);
  assert.deepEqual(disjointAligned.labels.map(l => l.text), ['12.4']);

  const crossOffset = computeElementSpacing(
    { left: 10, top: 10, right: 60, bottom: 50, width: 50, height: 40 },
    { left: 80, top: 75, right: 140, bottom: 115, width: 60, height: 40 },
  );
  assert.equal(crossOffset.guides.length, 2, '交叉轴错位时应同时绘制水平与垂直虚线延长参考线');
  assert.deepEqual(crossOffset.lines.map(l => [l.axis, l.value]), [['x', 20], ['y', 25]]);

  const contained = computeElementSpacing(
    { left: 0, top: 0, right: 200, bottom: 120, width: 200, height: 120 },
    { left: 16, top: 12, right: 180, bottom: 100, width: 164, height: 88 },
  );
  assert.equal(contained.guides.length, 0);
  assert.deepEqual(contained.lines.map(l => [l.axis, l.value]), [
    ['y', 12], ['y', 20], ['x', 16], ['x', 20],
  ]);

  const partial = computeElementSpacing(
    { left: 20, top: 20, right: 120, bottom: 100, width: 100, height: 80 },
    { left: 50, top: 40, right: 160, bottom: 130, width: 110, height: 90 },
  );
  assert.equal(partial.guides.length, 0);
  assert.deepEqual(partial.lines.map(l => [l.axis, l.value]), [
    ['x', 30], ['x', 40], ['y', 20], ['y', 30],
  ]);
});

test('Issue #93: 编辑态选中元素后 setCanvasHover 触发重绘并在移出时清除间距标尺', async () => {
  const { installSelectionModule } = await import('../src/bridge/selection.js');
  const { installMeasureModule } = await import('../src/bridge/measure.js');

  const attrs = () => {
    const map = new Map();
    return {
      setAttribute: (k, v) => map.set(k, String(v)),
      removeAttribute: k => map.delete(k),
      hasAttribute: k => map.has(k),
      getAttribute: k => map.get(k) ?? null,
    };
  };
  const makeNode = (tagName = 'div') => {
    const children = [];
    const style = {};
    return {
      nodeType: 1,
      localName: tagName,
      children,
      style,
      ...attrs(),
      append(...nodes) { children.push(...nodes); },
      replaceChildren(...nodes) { children.length = 0; children.push(...nodes); },
      querySelectorAll(sel) {
        const result = [];
        const walk = node => {
          for (const child of node.children ?? []) {
            if (sel === '.measure-label' && String(child.className || '').includes('measure-label')) result.push(child);
            if (sel === '[data-spacing-axis]' && child.getAttribute?.('data-spacing-axis')) result.push(child);
            walk(child);
          }
        };
        walk(this);
        return result;
      },
      offsetWidth: 24,
      offsetHeight: 16,
    };
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevInnerWidth = globalThis.innerWidth;
  const prevInnerHeight = globalThis.innerHeight;

  const measurement = makeNode('div');
  const elA = {
    nodeType: 1,
    isConnected: true,
    ...attrs(),
    matches: () => false,
    offsetWidth: 100,
    offsetHeight: 40,
    getBoundingClientRect: () => ({ left: 10, top: 20, right: 110, bottom: 60, width: 100, height: 40 }),
  };
  const elB = {
    nodeType: 1,
    isConnected: true,
    ...attrs(),
    matches: () => false,
    offsetWidth: 80,
    offsetHeight: 40,
    getBoundingClientRect: () => ({ left: 126, top: 20, right: 206, bottom: 60, width: 80, height: 40 }),
  };

  globalThis.innerWidth = 800;
  globalThis.innerHeight = 600;
  globalThis.window = { addEventListener() {} };
  globalThis.getComputedStyle = () => ({
    transform: 'none',
    paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px',
    borderTopWidth: '0px', borderRightWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px',
    width: 'auto', height: 'auto', boxSizing: 'content-box', display: 'block',
    getPropertyValue: () => '',
  });
  globalThis.document = {
    documentElement: { ...attrs(), style: { length: 0 } },
    body: makeNode('body'),
    head: makeNode('head'),
    styleSheets: [],
    addEventListener() {},
    createElement: tag => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('#fragment'),
  };

  try {
    const ctx = {
      miyooOverlaySelector: '[data-miyoo-overlay]',
      block: () => {},
      accentBlue: '#3478f6',
      canvasTool: 'edit',
      editTarget: elA,
      canvasHover: null,
      visible: () => true,
      measurement,
      canvasMetrics: { x: 0, y: 0, sx: 1, sy: 1, dpr: 1 },
      scheduleAnchors: () => {},
      cleanURL: () => '/',
    };
    installMeasureModule(ctx);
    installSelectionModule(ctx);

    ctx.renderMeasurement();
    assert.equal(measurement.querySelectorAll('[data-spacing-axis]').length, 0);

    ctx.setCanvasHover(elB);
    assert.equal(measurement.querySelectorAll('[data-spacing-axis]').length, 1);
    const labels = measurement.querySelectorAll('.measure-label').map(n => [n.className, n.textContent]);
    assert.deepEqual(labels, [['measure-label size', '100 Hug × 40 Hug'], ['measure-label spacing', '16']]);

    ctx.setCanvasHover(null);
    assert.equal(measurement.querySelectorAll('[data-spacing-axis]').length, 0);
    assert.deepEqual(measurement.querySelectorAll('.measure-label').map(n => n.className), ['measure-label size']);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.innerWidth = prevInnerWidth;
    globalThis.innerHeight = prevInnerHeight;
  }
});

test('[代理] 普通 H5 与 host:browser 首层无历史时拦截 history.back/go 并发边界事件，层内有历史时照常原生返回', async () => {
  for (const container of [null, { kind: 'browser', vars: {} }]) {
    const tag = container ? 'host:browser' : '普通 H5';
    const b = layerHistoryBridge({ container });
    await b.bind({});
    const url = () => b.current().url;

    // 首层无历史：back 与 go(-1) 都被拦截，不调用原生返回，地址不变，只发边界事件
    b.history.back();
    b.history.go(-1);
    assert.equal(b.nativeBackCalls(), 0, tag);
    assert.deepEqual(b.nativeGoCalls(), [], tag);
    assert.equal(b.boundaryCount(), 2, tag);
    assert.equal(b.popCount(), 0, tag);
    assert.equal(url(), `${appOrigin}/home`, tag);

    // 页面内 pushState 之后返回：原生返回照常执行，不发边界事件
    b.history.pushState({ page: 1 }, '', '/step-1');
    b.history.back();
    assert.equal(b.nativeBackCalls(), 1, tag);
    assert.equal(b.boundaryCount(), 2, tag);
    assert.equal(url(), `${appOrigin}/home`, tag);

    // 回到首层后再返回又被拦截
    b.history.back();
    assert.equal(b.nativeBackCalls(), 1, tag);
    assert.equal(b.boundaryCount(), 3, tag);

    // 页面内 hash 跳转后，经宿主 navigate back 返回照常；回到首层后同样被拦截
    b.hashTo('#a');
    await b.navigateBack();
    assert.equal(b.nativeBackCalls(), 2, tag);
    assert.equal(b.boundaryCount(), 3, tag);
    assert.equal(url(), `${appOrigin}/home`, tag);
    await b.navigateBack();
    assert.equal(b.nativeBackCalls(), 2, tag);
    assert.equal(b.boundaryCount(), 4, tag);

    // 普通 H5 的 history.state 始终不写入内部层序号
    assert.equal(b.history.state, null, tag);
  }
});

test('[业务] 普通 H5 多步 history.go 超出层内历史时整体拦截，不把原生回退带出画布', async () => {
  const b = layerHistoryBridge({});
  await b.bind({});

  // 层内只有 1 步可退：go(-2) 不能交给原生执行，也不算首层边界
  b.history.pushState({ page: 1 }, '', '/step-1');
  b.history.go(-2);
  assert.deepEqual(b.nativeGoCalls(), []);
  assert.equal(b.boundaryCount(), 0);

  // 单步 go(-1) 层内有历史时照常原生执行
  b.history.go(-1);
  assert.deepEqual(b.nativeGoCalls(), [-1]);

  // 回到首层后 go(-2) 整体拦截并发出边界事件
  b.history.back();
  b.history.go(-2);
  assert.deepEqual(b.nativeGoCalls(), [-1]);
  assert.equal(b.boundaryCount(), 1);
});

test('[业务] App 页面栈：首层无历史返回发边界事件不弹栈，子层无历史仍弹栈且不发边界事件', async () => {
  const b = layerHistoryBridge({});
  await b.bind({ stackEnabled: true, hasStackParent: false });
  b.history.back();
  b.history.go(-1);
  assert.equal(b.nativeBackCalls(), 0);
  assert.deepEqual(b.nativeGoCalls(), []);
  assert.equal(b.boundaryCount(), 2);
  assert.equal(b.popCount(), 0);

  await b.bind({ stackEnabled: true, hasStackParent: true });
  b.history.back();
  assert.equal(b.popCount(), 1);
  assert.equal(b.boundaryCount(), 2);
  assert.equal(b.nativeBackCalls(), 0);
});

test('[业务] 支持 window.navigation.canGoBack 的浏览器：首层无历史拦截并发边界事件，有历史时照常原生返回', async () => {
  for (const stack of [{ stackEnabled: false, hasStackParent: false }, { stackEnabled: true, hasStackParent: false }]) {
    const tag = JSON.stringify(stack);
    const b = stackBridge({ canGoBackValues: [false] });
    await b.send({ type: 'init' });
    await b.send({ type: 'safeAreaUpdate', safeArea: { top: 47, right: 0, bottom: 0, left: 0 }, isPc: false, ...stack });
    b.history.back();
    b.history.go(-1);
    assert.equal(b.getNativeBackCalls(), 0, tag);
    assert.equal(b.signals.filter(m => m.type === 'back-boundary').length, 2, tag);
    assert.equal(b.signals.filter(m => m.type === 'pop-page').length, 0, tag);
  }

  const c = stackBridge({ canGoBackValues: [true] });
  await c.send({ type: 'init' });
  await c.send({ type: 'safeAreaUpdate', safeArea: { top: 47, right: 0, bottom: 0, left: 0 }, isPc: false });
  c.history.back();
  assert.equal(c.getNativeBackCalls(), 1);
  assert.equal(c.signals.filter(m => m.type === 'back-boundary').length, 0);
});

test('[业务] #154 selectorOf 对包含大量 StyleX 原子类的节点生成精简且唯一的语义选择器', async () => {
  const listeners = new Map();
  const replies = [];
  const origin = 'https://canvas.example';
  const parent = { postMessage: message => replies.push(message) };
  const atomicClasses = Array.from({ length: 55 }, (_, i) => `x${(i + 10000000).toString(36)}`);
  const card = {
    localName: 'div',
    id: '',
    classList: ['astryx-card', ...atomicClasses],
    isConnected: true,
    style: style({ padding: '11px' }),
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 200, height: 100 }),
    getClientRects: () => [1],
  };
  const stack = {
    localName: 'div',
    id: '',
    classList: ['astryx-stack', 'x78zum5', 'xdt5ytf', 'x1qjc9v5'],
    parentElement: card,
    isConnected: true,
    style: style({ padding: '11px' }),
    hasAttribute: () => false,
    getAttribute: () => null,
    setAttribute() {},
    removeAttribute() {},
    closest: () => null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 180, height: 80 }),
    getClientRects: () => [1],
  };
  const section = {
    localName: 'section',
    id: 'checkout',
    classList: [],
    children: [card],
    parentElement: null,
    hasAttribute: () => false,
    getAttribute: () => null,
  };
  card.parentElement = section;
  card.children = [stack];
  const card2 = {
    localName: 'div',
    id: '',
    classList: ['astryx-card', ...atomicClasses],
    parentElement: section,
    children: [],
  };
  section.children = [card, card2];

  const matchSelector = candidate => {
    if (candidate === 'div.astryx-stack.x78zum5.xdt5ytf.x1qjc9v5') return [stack, {}];
    if (candidate === 'div.astryx-card > div.astryx-stack.x78zum5.xdt5ytf.x1qjc9v5') return [stack, {}];
    if (candidate === 'div.astryx-card:nth-of-type(1) > div.astryx-stack.x78zum5.xdt5ytf.x1qjc9v5') return [stack];
    if (candidate === 'div.astryx-stack') return [stack, {}];
    if (candidate === 'div.astryx-card > div.astryx-stack') return [stack, {}];
    if (candidate === 'div.astryx-card:nth-of-type(1) > div.astryx-stack') return [stack];
    if (candidate === '#checkout > div.astryx-stack') return [stack, {}];
    return [];
  };
  const document = {
    documentElement: { hasAttribute: () => false, setAttribute() {}, append() {}, style: style({}), scrollWidth: 200, scrollHeight: 100 },
    currentScript: { dataset: { miyooCanvasOrigin: origin } },
    elementFromPoint: () => stack,
    elementsFromPoint: () => [stack],
    querySelector: sel => matchSelector(sel)[0] ?? null,
    querySelectorAll: sel => matchSelector(sel),
    addEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
    styleSheets: [],
  };
  const location = { href: origin + '/', pathname: '/', search: '', hash: '' };
  const window = { parent, addEventListener: (name, fn) => listeners.set(name, fn) };
  runInNewContext(source, {
    window, document, MutationObserver: class { observe() {} }, requestAnimationFrame() {}, location,
    history: { pushState() {} }, devicePixelRatio: 1,
    CSS: { escape: value => String(value), supports: () => true },
    getComputedStyle: () => ({ getPropertyValue: () => '11px' }),
  });
  const send = data => listeners.get('message')({ source: parent, origin, data: {
    channel: 'miyoo-bridge/1', frameId: 'frame', token: 'secret', ...data,
  } });
  await send({ type: 'init' });
  await send({ id: 'pick-1', type: 'request', cmd: 'pickAt', payload: { x: 10, y: 10 } });
  const reply = replies.find(item => item.id === 'pick-1');
  assert.equal(reply.ok, true);
  assert.equal(reply.result.selector, 'div.astryx-card:nth-of-type(1) > div.astryx-stack.x78zum5.xdt5ytf.x1qjc9v5');
  assert.ok(reply.result.selector.length < 100);
});

test('[业务] bridge #169: preview 模式下 iframe 获焦按 Escape 穿透上报 shortcut，编辑态/对话框保持原有语义', async () => {
  const b = gestureBridge();
  await b.send({ type: 'init' });
  await b.request('canvas-metrics', {
    active: true,
    metrics: { x: 100, y: 80, sx: 0.5, sy: 0.5, dpr: 2, clip: { left: 0, top: 0, right: 1200, bottom: 900 } },
  });
  const escBtn = b.emitWindow('keydown', { key: 'Escape', code: 'Escape', target: b.elements.normalBtn });
  assert.equal(escBtn.defaultPrevented, true);
  assert.equal(b.signals.filter(m => m.type === 'shortcut').at(-1)?.key, 'escape');

  const escInput = b.emitWindow('keydown', { key: 'Escape', code: 'Escape', target: b.elements.textInput });
  assert.equal(escInput.defaultPrevented, true);
  assert.equal(b.signals.filter(m => m.type === 'shortcut').length, 2);
});

test('[业务] bridge：HELLO 消息上报 containerBound 状态（有容器 true / 退化无容器 false）（#182）', () => {
  function runHello(container) {
    const signals = [];
    const attrs = new Set();
    const canvasOrigin = 'http://127.0.0.1:47631';
    const parent = { postMessage: message => signals.push(message) };
    const location = { href: `${appOrigin}/home`, pathname: '/home', search: '', hash: '', origin: appOrigin };
    const windowObj = {
      parent, top: parent, origin: appOrigin, innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0,
      location, history: { state: null, pushState() {}, replaceState() {}, back() {}, go() {} },
      addEventListener() {}, removeEventListener() {},
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    };
    const documentObj = {
      readyState: 'complete', title: 'demo',
      currentScript: {
        dataset: {
          miyooCanvasOrigin: canvasOrigin,
          miyooBoard: 'board-1',
          ...(container ? { miyooContainer: JSON.stringify(container) } : {}),
        },
      },
      documentElement: {
        style: { setProperty() {} },
        setAttribute: name => attrs.add(name),
        hasAttribute: name => attrs.has(name),
        scrollWidth: 390, scrollHeight: 844,
      },
      head: { appendChild() {}, querySelector: () => null },
      body: { appendChild() {} },
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {},
      createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
      styleSheets: [],
    };
    runInNewContext(source, {
      window: windowObj, document: documentObj, URL, location, history: windowObj.history,
      MutationObserver: class { observe() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      requestAnimationFrame: fn => { fn(); return 1; },
      cancelAnimationFrame() {},
      setTimeout: fn => { fn(); return 1; },
      clearTimeout() {},
      devicePixelRatio: 1, CSS: { supports: () => true }, crypto: globalThis.crypto,
      getComputedStyle: () => style(),
    });
    return signals.find(m => m.type === 'hello');
  }

  assert.equal(runHello({ kind: 'app', vars: {} })?.containerBound, true);
  assert.equal(runHello(null)?.containerBound, false);

  // 运行时拒绝把 __proto__ / constructor / prototype 作为 bridge.global 或 legacy 原生对象挂载（P1-3）。
  const protoCheckWindow = {
    parent: { postMessage() {} }, origin: appOrigin, innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0,
    location: { href: `${appOrigin}/home`, pathname: '/home', search: '', hash: '', origin: appOrigin },
    history: { state: null, pushState() {}, replaceState() {}, back() {}, go() {} },
    addEventListener() {}, removeEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  protoCheckWindow.top = protoCheckWindow.parent;
  const beforeProto = Object.getPrototypeOf(protoCheckWindow);
  const protoDoc = {
    readyState: 'complete', title: 'demo',
    currentScript: {
      dataset: {
        miyooCanvasOrigin: 'http://127.0.0.1:47631',
        miyooBoard: 'board-proto',
        miyooContainer: JSON.stringify({
          kind: 'app', vars: { clientType: 'android' },
          bridge: { global: '__proto__', legacy: { nativeObject: '__proto__', nativeMethod: 'pollute', calls: {} } },
        }),
      },
    },
    documentElement: { style: { setProperty() {} }, setAttribute() {}, hasAttribute: () => false, scrollWidth: 390, scrollHeight: 844 },
    head: { appendChild() {}, querySelector: () => null }, body: { appendChild() {} },
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }), styleSheets: [],
  };
  runInNewContext(source, {
    window: protoCheckWindow, document: protoDoc, URL, location: protoCheckWindow.location, history: protoCheckWindow.history,
    MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { fn(); return 1; }, cancelAnimationFrame() {},
    setTimeout: fn => { fn(); return 1; }, clearTimeout() {},
    devicePixelRatio: 1, CSS: { supports: () => true }, crypto: globalThis.crypto, getComputedStyle: () => style(),
  });
  assert.equal(Object.getPrototypeOf(protoCheckWindow), beforeProto);
  assert.equal(protoCheckWindow.pollute, undefined);
});
