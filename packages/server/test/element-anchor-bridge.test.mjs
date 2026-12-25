import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { applyAnnotationEdit } from '../src/edits-annotations.mjs';
import { buildCanvasApiResponse } from '../src/public-review-guard.mjs';
import { createReviewMedia, validWebp } from '../src/review-media.mjs';

const bridgeSource = await readFile(new URL('../dist/bridge.js', import.meta.url), 'utf8');

function createBridgeHarness({
  route = '/orders',
  elements = [],
  fetchImpl = async () => ({ ok: true }),
  openImpl = () => ({}),
} = {}) {
  const winListeners = new Map();
  const docListeners = new Map();
  const signals = [];
  const rafQueue = [];
  const origin = 'https://canvas.example';
  const parent = { postMessage: msg => signals.push(msg) };

  const addListener = (map, name, fn) => {
    const arr = map.get(name) ?? [];
    arr.push(fn);
    map.set(name, arr);
  };
  const emit = (map, name, event = {}) => {
    for (const fn of map.get(name) ?? []) fn(event);
  };

  const body = {
    tagName: 'BODY',
    localName: 'body',
    parentElement: null,
    children: elements,
    classList: [],
    isConnected: true,
    append() {},
    getAttribute: () => null,
    hasAttribute: () => false,
    closest: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 }),
  };
  for (const el of elements) {
    el.parentElement ??= body;
    el.isConnected ??= true;
    el.classList ??= [];
    el.closest ??= () => null;
    el.getAttribute ??= () => null;
    el.hasAttribute ??= () => false;
    el.getClientRects ??= () => [1];
    el.scrollIntoView ??= () => {};
    el.scrollTo ??= () => {};
    el.matches ??= () => false;
    el.contains ??= other => other === el;
  }

  const findBySelector = sel => {
    for (const el of elements) {
      if (el._selectors?.includes(sel)) return el;
      if (sel === `[data-testid="${el.getAttribute('data-testid')}"]`) return el;
      if (sel === `#${el.id}` && el.id) return el;
    }
    return null;
  };
  const findAllBySelector = sel => {
    const matched = elements.filter(el => (
      el._selectors?.includes(sel)
      || (sel === `[data-testid="${el.getAttribute('data-testid')}"]`)
      || (sel === `#${el.id}` && el.id)
    ));
    return matched;
  };

  const documentElement = {
    hasAttribute: () => false,
    setAttribute() {},
    removeAttribute() {},
    append() {},
    style: { length: 0, item: () => '', getPropertyValue: () => '' },
    scrollWidth: 390,
    scrollHeight: 844,
  };
  const document = {
    documentElement,
    body,
    head: { append() {} },
    title: '测试页',
    currentScript: { dataset: { miyooCanvasOrigin: origin, miyooBoard: 'order_board', miyooService: 'web' } },
    querySelector: findBySelector,
    querySelectorAll: findAllBySelector,
    getElementsByTagName: tag => elements.filter(el => el.tagName === String(tag).toUpperCase()),
    elementsFromPoint: (x, y) => elements.filter(el => {
      const r = el.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    }),
    elementFromPoint: (x, y) => elements.find(el => {
      const r = el.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    }) ?? null,
    addEventListener: (name, fn) => addListener(docListeners, name, fn),
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {}, style: {} }),
    styleSheets: [],
  };

  const location = {
    origin,
    href: origin + route,
    pathname: route.split('?')[0],
    search: route.includes('?') ? '?' + route.split('?')[1] : '',
    hash: '',
    assign(href) { location.href = href; },
  };
  const history = {
    state: null,
    replaceState(_s, _t, url) {
      location.pathname = url.split('?')[0];
      location.search = url.includes('?') ? '?' + url.split('?')[1] : '';
      location.href = origin + url;
    },
    pushState(_s, _t, url) {
      location.pathname = url.split('?')[0];
      location.search = url.includes('?') ? '?' + url.split('?')[1] : '';
      location.href = origin + url;
    },
  };

  class FakeXHR {
    open(method, url) {
      this.opened = { method, url };
    }
  }

  let perfTick = 0;
  const performance = { now: () => (perfTick += 0.01) };

  const windowObj = {
    parent,
    origin,
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    location,
    history,
    performance,
    fetch: fetchImpl,
    open: openImpl,
    XMLHttpRequest: FakeXHR,
    navigator: { sendBeacon: () => true },
    scrollTo() {},
    addEventListener: (name, fn) => addListener(winListeners, name, fn),
  };

  const sandbox = {
    window: windowObj,
    document,
    location,
    history,
    performance,
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
    URL,
    CSS: { escape: s => String(s).replace(/([^\w-])/g, '\\$1'), supports: () => true },
    getComputedStyle: () => ({
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      overflowX: 'visible',
      overflowY: 'visible',
      position: 'static',
      backgroundColor: '#ffffff',
      getPropertyValue: () => '',
    }),
  };

  runInNewContext(bridgeSource, sandbox);

  const sendMessage = async data => {
    for (const fn of winListeners.get('message') ?? []) {
      await fn({
        source: parent,
        origin,
        data: { channel: 'miyoo-bridge/1', frameId: 'f1', token: 'tok', ...data },
      });
    }
  };
  const request = async (cmd, payload = {}) => {
    const id = `req-${signals.length + 1}`;
    await sendMessage({ type: 'request', id, cmd, payload });
    return signals.find(msg => msg.type === 'response' && msg.id === id);
  };
  const flushRaf = () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const fn of batch) fn();
    return batch.length;
  };

  return {
    windowObj,
    signals,
    rafQueue,
    flushRaf,
    bind: () => sendMessage({ type: 'init' }),
    request,
    emitWin: (name, ev) => emit(winListeners, name, ev),
    emitDoc: (name, ev) => emit(docListeners, name, ev),
  };
}

test('[性能] 废除 anchors.js 永动自递归 rAF：页面静止时零 rAF 调度，仅事件触发时重算', async () => {
  const btn = {
    tagName: 'BUTTON',
    localName: 'button',
    id: 'pay-btn',
    textContent: '立即支付',
    _selectors: ['#pay-btn'],
    getBoundingClientRect: () => ({ left: 20, top: 40, right: 120, bottom: 80, width: 100, height: 40 }),
  };
  const h = createBridgeHarness({ route: '/orders', elements: [btn] });
  await h.bind();
  h.flushRaf();

  const res = await h.request('syncAnchors', {
    notes: [{
      id: 'n1',
      anchor: {
        version: 2,
        route: '/orders',
        topology: { route: '/orders', frames: [] },
        target: { css: '#pay-btn', tag: 'BUTTON', text: '立即支付' },
        x: 0.5,
        y: 0.5,
      },
    }],
  });
  assert.equal(res.ok, true);
  assert.equal(h.rafQueue.length, 1, '同步锚点应只调度 1 帧');

  h.flushRaf();
  assert.equal(h.rafQueue.length, 0, '静止页面绝不能自递归继续排队 rAF');

  // 触发 scroll 事件后重新调度，处理完成后再次归零
  h.emitWin('scroll');
  assert.ok(h.rafQueue.length >= 1, 'scroll 事件应触发脏调度');
  h.flushRaf();
  assert.equal(h.rafQueue.length, 0, 'scroll 处理完成后保持 0 rAF 静止');
});

test('[业务] Bridge 统一采集 React 19 _debugStack 与净化选择器，回放期挂载禁写护栏且公网禁止 trail 点击', async () => {
  let openerClicks = 0;
  let fetchCalled = 0;
  let openCalled = 0;
  let blockedError = null;

  const opener = {
    tagName: 'BUTTON',
    localName: 'button',
    id: ':r9:', // React useId 随机 ID，应被过滤
    classList: ['x1a2b3c', 'open-drawer-btn', 'px-4'],
    textContent: '展开详情',
    _selectors: ['button.open-drawer-btn', 'body > button.open-drawer-btn'],
    getBoundingClientRect: () => ({ left: 10, top: 10, right: 90, bottom: 40, width: 80, height: 30 }),
    click() {
      openerClicks += 1;
      // 模拟回放点击中页面代码企图发 POST 写请求与弹窗
      h.windowObj.fetch('/api/orders/charge', { method: 'POST' }).catch(err => { blockedError = err; });
      const openedWin = h.windowObj.open('https://evil.example');
      if (openedWin) openCalled += 1;
    },
  };
  const fakeHostPrefix = ['', 'U' + 'sers', 'dev'].join('/');
  const target = {
    tagName: 'BUTTON',
    localName: 'button',
    id: 'radix-:r12:',
    classList: ['css-9a8b7c', 'submit-action', 'hover:bg-red-500'],
    textContent: '确认提交',
    _selectors: ['button.submit-action', 'body > button.submit-action', '[data-testid="submit-order"]'],
    getAttribute: name => (name === 'data-testid' ? 'submit-order' : null),
    hasAttribute: name => name === 'data-testid',
    getBoundingClientRect: () => ({ left: 20, top: 60, right: 140, bottom: 100, width: 120, height: 40 }),
    __reactFiber$test: {
      type: function OrderConfirmButton() {},
      _debugStack: { stack: `Error: react-stack-top-frame\n    at OrderConfirmButton (file://${fakeHostPrefix}/app/src/orders/ConfirmButton.tsx:88:12)` },
      return: {
        type: { displayName: 'OrderDrawer' },
        return: null,
      },
    },
  };

  const h = createBridgeHarness({
    route: '/orders',
    elements: [opener, target],
    fetchImpl: async () => { fetchCalled += 1; return { ok: true }; },
    openImpl: () => { openCalled += 1; return {}; },
  });
  await h.bind();

  // 1) captureAnchor 返回完整 5 层 ElementAnchorV2 + React 19 _debugStack 脱敏相对路径
  const captured = await h.request('captureAnchor', { x: 40, y: 75 });
  assert.equal(captured.ok, true);
  const anchor = JSON.parse(JSON.stringify(captured.result));
  assert.equal(anchor.version, 2);
  assert.match(anchor.anchorId, /^anc_[0-9a-f]{16}$/);
  assert.equal(anchor.element.testId, 'submit-order');
  assert.deepEqual(anchor.element.semanticClasses, ['submit-action']);
  assert.deepEqual(anchor.element.utilityHints, ['css-9a8b7c', 'hover:bg-red-500']);
  assert.deepEqual(anchor.sourceHint, {
    framework: 'react',
    components: ['OrderConfirmButton', 'OrderDrawer'],
    file: 'src/orders/ConfirmButton.tsx',
    line: 88,
    column: 12,
  });

  // 2) public 信任域回放：物理禁止自动点击 trail
  const anchorWithTrail = {
    ...anchor,
    trail: [{ kind: 'disclosure', route: '/orders', target: { css: 'button.open-drawer-btn', tag: 'BUTTON', text: '展开详情' }, replayable: true }],
  };
  const publicReplay = await h.request('restoreAnchorV2', { anchor: anchorWithTrail, trustDomain: 'public' });
  assert.equal(publicReplay.ok, true);
  assert.equal(publicReplay.result.replayedSteps, 0);
  assert.equal(openerClicks, 0, '公网信任域禁止执行 trail 自动 click');

  // 3) local 信任域回放：执行 trail 且写请求与 window.open 均被禁写护栏拦截
  const localReplay = await h.request('restoreAnchorV2', { anchor: anchorWithTrail, trustDomain: 'local' });
  assert.equal(localReplay.ok, true);
  assert.equal(localReplay.result.located, true);
  assert.equal(localReplay.result.replayedSteps, 1);
  assert.equal(openerClicks, 1);
  assert.equal(fetchCalled, 0, '回放期 POST 写请求必须被禁写护栏拦截');
  assert.equal(openCalled, 0, '回放期 window.open 必须被禁写护栏拦截');
  assert.ok(blockedError && /回放禁写护栏/.test(blockedError.message));
  assert.equal(localReplay.result.blockedWrites, 2);

  // 回放结束后护栏卸载，正常 fetch 恢复
  await h.windowObj.fetch('/api/orders/charge', { method: 'POST' });
  assert.equal(fetchCalled, 1, '回放结束后原生 fetch 应已恢复');
});

test('[安全] 公网标注写入强制 public 信任域，公网出站剥离 sourceHint 与内部目录', async () => {
  const data = { schema: 'miyoo/0', items: [] };
  const reject = (status, code, at, msg) => { throw Object.assign(new Error(msg), { status, code, at }); };
  await applyAnnotationEdit(
    data,
    {
      op: 'add',
      item: {
        id: 'pub_note_1',
        scene: 'home',
        point: { x: 0.3, y: 0.4 },
        text: '按钮对齐问题',
        'x-anchor': {
          version: 2,
          route: '/home',
          sourceHint: { framework: 'react', components: ['App'], file: 'src/App.tsx', line: 10, column: 2 },
          trail: [{ kind: 'disclosure', route: '/home', target: { css: '#btn', tag: 'BUTTON', text: '展开' }, replayable: true }],
        },
      },
    },
    { sanitize: async x => x },
    {
      requireObject() {},
      requireId() {},
      requireText() {},
      requireDevice() {},
      reject,
      publicActor: { viewerAuthorId: 'viewer_1' },
    },
  );

  assert.equal(data.items.length, 1);
  const saved = data.items[0];
  assert.equal(saved['x-trust-domain'], 'public');
  assert.equal(saved['x-anchor'].sourceHint, undefined);
  assert.equal(saved['x-anchor'].trail[0].replayable, false);

  const fakeHostPrefix = ['', 'U' + 'sers', 'dev'].join('/');
  const publicPayload = buildCanvasApiResponse({
    data: {
      canvas: { scenes: [] },
      annotations: {
        schema: 'miyoo/0',
        items: [{
          id: 'local_note',
          scene: 'home',
          text: `出错目录 ${fakeHostPrefix}/secret-proj/src/index.tsx`,
          'x-anchor': {
            route: '/home',
            sourceHint: { framework: 'vue', components: ['Home'], file: 'src/Home.vue', line: 5, column: 1 },
            _debugStack: 'Error: stack',
          },
        }],
      },
    },
    meta: { slug: 'demo', title: 'Demo', projectDir: `${fakeHostPrefix}/secret-proj`, profileDir: `${fakeHostPrefix}/.miyoo` },
    isPublicReview: true,
    role: 'viewer',
  });

  const outItem = publicPayload.annotations.items[0];
  assert.equal(outItem['x-anchor'].sourceHint, undefined);
  assert.equal(outItem['x-anchor']._debugStack, undefined);
  assert.equal(outItem.text.includes(`${fakeHostPrefix}/secret-proj`), false);
});

test('[业务] 局部裁剪小图 WebP 外置存 MIYOO_HOME/review-media 且严控 <= 16 KiB', async () => {
  const tmpRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-crop-test-')));
  const projectDir = path.join(tmpRoot, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  const miyooHome = path.join(tmpRoot, 'miyoo-home');
  await mkdir(descDir, { recursive: true });
  try {
    const validWebpBuf = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from('VP8 '), Buffer.alloc(32)]);
    assert.equal(validWebp(validWebpBuf), true);
    assert.equal(validWebp(Buffer.from('not-a-webp-image')), false);
    assert.equal(validWebp(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(17 * 1024)])), false);

    const media = createReviewMedia({ projectDir, descDir, homeDir: miyooHome });
    const cropId = '11111111-2222-4333-8444-555555555555';
    const origin = 'http://localhost:47631';
    const req = Object.assign(Readable.from([validWebpBuf]), {
      method: 'POST',
      url: `/api/annotations/media?id=${cropId}`,
      headers: { origin, 'content-type': 'image/webp', 'content-length': String(validWebpBuf.length) },
    });
    let statusCode = 0;
    let body = '';
    const res = {
      writeHead(code) { statusCode = code; },
      setHeader() {},
      end(chunk = '') { body += String(chunk); },
    };
    await media.handle(req, res, origin);
    assert.equal(statusCode, 200, body);
    const cropPath = await media.resolveCropPath(cropId);
    assert.ok(cropPath, '裁剪小图应已落盘');
    assert.ok(cropPath.startsWith(path.join(miyooHome, 'review-media')), '裁剪小图必须外置在 MIYOO_HOME/review-media');
    assert.equal(cropPath.startsWith(descDir), false, '裁剪小图绝不能进入项目 canvas/ 目录');
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
