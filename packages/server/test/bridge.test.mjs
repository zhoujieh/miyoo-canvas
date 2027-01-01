import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { startFrameLoader } from '../src/domains/proxy-snapshot/frame-loader.mjs';
import { CANVAS_HOSTNAME } from '../src/domains/kernel/control.mjs';
import { createBridgeKernel } from '../src/bridge/index.js';
import { classifyStackNavigation, resolveExpandableTarget } from '../src/bridge/navigation-policy.js';
import { chooseTone, colorsClose, formatRgb, sampleGradient, srgbLuminance } from '../src/bridge/status-color-math.js';
import { appOrigin, bridge, linkBridge, stackBridge, style } from './helpers/bridge-harness.mjs';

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


test('[业务] 页面桥私有参数过滤、大小写与分词边界及同文档判定', () => {
  const origin = appOrigin;
  const currentHref = origin + '/list?page=1';
  const classify = (href, target = '', opts = {}) =>
    classifyStackNavigation(href, target, { currentHref, origin, themeParam: 'theme', ...opts });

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

test('[业务] status-color-math 与 navigation-policy：纯算法模块独立验证亮度滞回、渐变采样与祖先可展开解析', () => {
  assert.ok(srgbLuminance(255, 255, 255) > 0.99);
  assert.equal(srgbLuminance(0, 0, 0), 0);
  assert.equal(chooseTone({ luminance: 0.05 }, null), 'light');
  assert.equal(chooseTone({ luminance: 0.8 }, null), 'dark');
  // 滞回区间 0.18~0.24 保持原 tone 防闪烁
  assert.equal(chooseTone({ luminance: 0.21 }, 'dark'), 'dark');
  assert.equal(chooseTone({ luminance: 0.21 }, 'light'), 'light');
  assert.equal(chooseTone({ luminance: 0.9, explicit: 'light' }, 'dark'), 'light');
  assert.equal(chooseTone({ luminance: 0.9, taintedHero: true }, 'dark'), 'light');
  assert.equal(formatRgb([12.4, 260, -3]), 'rgb(12, 255, 0)');
  assert.equal(colorsClose([100, 100, 100], [120, 110, 90], 32), true);
  assert.equal(colorsClose([100, 100, 100], [150, 100, 100], 32), false);

  const parseColor = raw => {
    if (raw === '#000') return [0, 0, 0, 1];
    if (raw === '#fff') return [255, 255, 255, 1];
    return null;
  };
  const mid = sampleGradient('linear-gradient(to bottom, #000 0%, #fff 100%)', { left: 0, top: 0, width: 100, height: 100 }, { x: 50, y: 50 }, { parseColor });
  assert.ok(mid && Math.round(mid[0]) === 128 && mid[3] === 1);

  const btn = {
    nodeType: 1,
    localName: 'button',
    isConnected: true,
    parentElement: null,
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
  };
  const span = {
    nodeType: 1,
    localName: 'span',
    isConnected: true,
    parentElement: btn,
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
  };
  const hit = resolveExpandableTarget(span, { selectorOf: el => (el === btn ? '#act-btn' : '') });
  assert.equal(hit?.node, btn);
  assert.equal(hit?.selector, '#act-btn');
});

async function withLazyKernelHarness(fn) {
  const saved = {
    window: globalThis.window, document: globalThis.document, location: globalThis.location,
    history: globalThis.history, raf: globalThis.requestAnimationFrame, cancelRaf: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle, CSS: globalThis.CSS, innerW: globalThis.innerWidth, innerH: globalThis.innerHeight,
    setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, fetch: globalThis.fetch,
  };
  globalThis.fetch = undefined;
  const pendingTimers = new Set();
  globalThis.setTimeout = (cb, ms, ...args) => {
    const id = saved.setTimeout(() => { pendingTimers.delete(id); cb(...args); }, ms);
    pendingTimers.add(id);
    return id;
  };
  globalThis.clearTimeout = id => {
    pendingTimers.delete(id);
    saved.clearTimeout(id);
  };
  const replies = [];
  const winListeners = new Map();
  const parentWin = { postMessage: msg => replies.push(msg) };
  const targetStyle = style({ color: 'rgb(10, 10, 10)' });
  const targetEl = {
    nodeType: 1, localName: 'div', tagName: 'DIV', id: 'box', classList: [], children: [],
    parentElement: null, isConnected: true, style: targetStyle, offsetWidth: 100, offsetHeight: 40,
    hasAttribute: () => false, getAttribute: () => null, setAttribute() {}, removeAttribute() {},
    closest: () => null, matches: () => false, scrollIntoView() {},
    getClientRects: () => [{ x: 10, y: 10, width: 100, height: 40 }],
    getBoundingClientRect: () => ({ x: 10, y: 10, left: 10, top: 10, right: 110, bottom: 50, width: 100, height: 40 }),
  };
  const makeHostNode = () => ({
    style: {}, dataset: {}, children: [],
    setAttribute() {}, removeAttribute() {}, toggleAttribute() {},
    hasAttribute: () => false, getAttribute: () => null,
    append() {}, appendChild() {}, replaceChildren() {}, querySelectorAll: () => [],
    attachShadow: () => ({ append() {}, appendChild() {}, querySelectorAll: () => [] }),
  });

  globalThis.innerWidth = 390;
  globalThis.innerHeight = 844;
  globalThis.requestAnimationFrame = cb => { cb(); return 1; };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.CSS = { supports: () => true, escape: s => String(s) };
  globalThis.getComputedStyle = () => ({
    visibility: 'visible', display: 'block', opacity: '1', transform: 'none', position: 'static',
    float: 'none', flexGrow: '0', alignSelf: 'auto', boxSizing: 'border-box', width: '100px', height: '40px',
    paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px',
    borderTopWidth: '0px', borderRightWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px',
    borderTopLeftRadius: '4px', borderTopRightRadius: '4px', borderBottomRightRadius: '4px', borderBottomLeftRadius: '4px',
    backgroundColor: 'rgb(255, 255, 255)', backgroundImage: 'none',
    getPropertyValue: name => targetStyle.getPropertyValue(name) || '',
  });
  globalThis.location = { href: 'http://app.local/home', origin: 'http://app.local', pathname: '/home', search: '', hash: '', reload() {} };
  globalThis.history = { state: null, back() {}, forward() {}, go() {}, pushState() {}, replaceState() {} };
  globalThis.window = {
    parent: parentWin, top: parentWin, origin: 'http://app.local', innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0,
    addEventListener: (type, cb) => { if (!winListeners.has(type)) winListeners.set(type, []); winListeners.get(type).push(cb); },
    removeEventListener() {},
  };
  globalThis.document = {
    title: 'Lazy Check', readyState: 'complete', hidden: false,
    documentElement: Object.assign(makeHostNode(), { scrollWidth: 390, scrollHeight: 844, clientWidth: 390, clientHeight: 844 }),
    body: makeHostNode(), head: makeHostNode(), styleSheets: [],
    querySelector: sel => (sel === '#box' ? targetEl : null), querySelectorAll: () => [],
    elementsFromPoint: () => [targetEl], elementFromPoint: () => targetEl,
    createElement: () => makeHostNode(), createElementNS: () => makeHostNode(), createDocumentFragment: () => makeHostNode(),
    addEventListener() {}, removeEventListener() {},
  };

  const env = {
    script: { dataset: {} }, bridgeURL: null, parentBridgeOrigin: () => null, channel: 'miyoo-bridge/1',
    miyooOverlaySelector: '[data-miyoo-overlay],[data-miyoo-vscroll]', sandboxed: false, loadFailed: false, loadError: null,
    boardId: 'b-lazy', serviceId: '', identityId: '', mockId: '', entryRoute: '/home', stackDepth: 0,
    rewriteEnabled: false, accentBlue: '#009bff',
    appendRawParam: (s, k, v) => (s ? `${s}&${k}=${v}` : `?${k}=${v}`),
    paramName: p => p.split('=', 1)[0],
    later: () => 0, unlater: () => {}, cleanURL: () => '/home', wait: async () => {}, block: ev => ev.preventDefault?.(),
  };
  const makeState = () => ({
    canvasOrigin: 'http://canvas.local', currentSafeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    safeAreaMode: 'inset', safeAreaAdaptCss: '', isPc: false, boardTheme: 'light', containerBound: false,
    hasReceivedSafeAreaUpdate: false, binding: undefined, publishedState: undefined, lastRoute: undefined,
    canvas: false, canvasInteractive: false, canvasTool: 'preview', canvasZoomShortcuts: false,
    editTarget: undefined, editHit: undefined, canvasHover: undefined, restoring: 0, locatingElement: false,
    mode: false, disclosureAction: 0, hostSpace: false, space: false, modifierPick: false, modifierPickPress: false,
    lastPointerClient: null, pendingEditTarget: null, pendingEnterEdit: false,
    canvasMetrics: { x: 0, y: 0, sx: 1, sy: 1, dpr: 1 }, suppressTouchClick: false, host: undefined,
    measurement: undefined, activeNested: undefined, pointerOwner: null, notes: [], trail: [], pendingClick: null,
    stackEnabled: false, stackDeclared: false, hasStackParent: false, probingNavigation: false, navProbe: null,
    lastRestoredStackPushUrl: null, themeParam: '',
  });
  let reqSeq = 0;
  const sendHost = async data => {
    for (const cb of winListeners.get('message') ?? []) {
      await cb({ source: parentWin, origin: 'http://canvas.local', data: { channel: 'miyoo-bridge/1', frameId: 'f-lazy', token: 'tok-lazy', ...data } });
    }
  };
  const rpc = async (cmd, payload = {}) => {
    const id = `r-${++reqSeq}`;
    await sendHost({ type: 'request', id, cmd, payload });
    return replies.find(r => r.type === 'response' && r.id === id);
  };

  try {
    await fn({ env, makeState, targetStyle, sendHost, rpc });
  } finally {
    for (const id of pendingTimers) saved.clearTimeout(id);
    pendingTimers.clear();
    globalThis.setTimeout = saved.setTimeout; globalThis.clearTimeout = saved.clearTimeout; globalThis.fetch = saved.fetch;
    globalThis.window = saved.window; globalThis.document = saved.document; globalThis.location = saved.location;
    globalThis.history = saved.history; globalThis.requestAnimationFrame = saved.raf; globalThis.cancelAnimationFrame = saved.cancelRaf;
    globalThis.getComputedStyle = saved.getComputedStyle; globalThis.CSS = saved.CSS;
    globalThis.innerWidth = saved.innerW; globalThis.innerHeight = saved.innerH;
  }
}

test('[业务] bridge/index：预览态与评论态首帧零实例化 styles/measure，收到编辑或测量指令时按需惰性初始化', async () => {
  await withLazyKernelHarness(async ({ env, makeState, targetStyle, sendHost, rpc }) => {
    const kernel = createBridgeKernel(env, makeState());
    assert.equal(kernel.peekStyles(), null);
    assert.equal(kernel.peekMeasure(), null);

    await sendHost({ type: 'init' });
    await sendHost({ type: 'safeAreaUpdate', safeArea: { top: 47, right: 0, bottom: 34, left: 0 }, isPc: false });
    await rpc('canvas-metrics', { active: true, metrics: { x: 0, y: 0, sx: 1, sy: 1, dpr: 1 } });
    await rpc('setCanvasTool', { tool: 'comment' });
    await rpc('setCanvasTool', { tool: 'preview' });
    kernel.messaging.updatePage();
    assert.equal(kernel.peekStyles(), null, '预览与评论态不得提前实例化 styles');
    assert.equal(kernel.peekMeasure(), null, '预览与评论态不得提前实例化 measure');

    const mRes = await rpc('measureElement', { selector: '#box' });
    assert.equal(mRes?.ok, true);
    assert.notEqual(kernel.peekMeasure(), null);
    assert.equal(kernel.peekStyles(), null);

    const sRes = await rpc('applyStyles', { selector: '#box', patch: { color: 'rgb(20, 30, 40)' } });
    assert.equal(sRes?.ok, true);
    assert.notEqual(kernel.peekStyles(), null);
    assert.equal(targetStyle.getPropertyValue('color'), 'rgb(20, 30, 40)');

    const kernel2 = createBridgeKernel(env, makeState());
    assert.equal(kernel2.peekStyles(), null);
    assert.equal(kernel2.peekMeasure(), null);
    kernel2.selection.changeCanvasTool('edit');
    assert.notEqual(kernel2.peekStyles(), null);
    assert.notEqual(kernel2.peekMeasure(), null);
  });
});
