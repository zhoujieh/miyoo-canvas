import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { installMessagingModule } from '../src/bridge/messaging.js';
import {
  extractCssUrls,
  installSnapshotModule,
  isMiyooMutation,
  isSafeImageDataUrl,
  replaceCssUrls,
  shouldProxyExternalUrl,
  TRANSPARENT_PIXEL,
} from '../src/bridge/snapshot.js';

test('extractCssUrls 与 replaceCssUrls 正确处理引号、注释、多层渐变与无引号 URL', () => {
  const css = `
    /* url(https://ignored.example/comment.png) */
    background-image: linear-gradient(to bottom, #000, #fff),
      url("https://cdn.example/a.png"),
      url('/local/b.jpg'),
      url(https://cdn.example/c.webp?x=1&y=2);
    content: "url(https://ignored.example/string.png)";
  `;
  assert.deepEqual(extractCssUrls(css), [
    'https://cdn.example/a.png',
    '/local/b.jpg',
    'https://cdn.example/c.webp?x=1&y=2',
  ]);
  const rewritten = replaceCssUrls(css, raw => (raw.startsWith('/') ? 'data:image/png;base64,AA==' : 'data:miyoo-tok'));
  assert.ok(rewritten.includes('/* url(https://ignored.example/comment.png) */'));
  assert.ok(rewritten.includes('content: "url(https://ignored.example/string.png)"'));
  assert.ok(rewritten.includes('linear-gradient(to bottom, #000, #fff)'));
  assert.ok(rewritten.includes('url("data:image/png;base64,AA==")'));
  assert.ok(rewritten.includes('url("data:miyoo-tok")'));
});

test('[业务] isMiyooMutation 忽略覆盖层与 data-miyoo-* 属性，放行业务 DOM 变更', () => {
  const overlay = { nodeType: 1, id: '', hasAttribute: a => a === 'data-miyoo-overlay', closest: () => overlay };
  const childInOverlay = { nodeType: 1, id: '', hasAttribute: () => false, closest: () => overlay };
  const biz = { nodeType: 1, id: 'app', hasAttribute: () => false, closest: () => null };
  const bizText = { nodeType: 3, parentElement: biz };

  assert.equal(isMiyooMutation({ type: 'attributes', attributeName: 'data-miyoo-canvas-hover', target: biz }), true);
  assert.equal(isMiyooMutation({ type: 'attributes', attributeName: 'class', target: childInOverlay }), true);
  assert.equal(isMiyooMutation({ type: 'childList', target: biz, addedNodes: [overlay], removedNodes: [] }), true);
  assert.equal(isMiyooMutation({ type: 'characterData', target: { nodeType: 3, parentElement: childInOverlay } }), true);

  assert.equal(isMiyooMutation({ type: 'attributes', attributeName: 'class', target: biz }), false);
  assert.equal(isMiyooMutation({ type: 'childList', target: biz, addedNodes: [bizText], removedNodes: [] }), false);
  assert.equal(isMiyooMutation({ type: 'characterData', target: bizText }), false);
});

test('[鉴权] shouldProxyExternalUrl 与 isSafeImageDataUrl 正确过滤同源、本地与危险协议', () => {
  const pageHref = 'http://web.demo.miyoo.localhost:47631/home';
  const pageOrigin = 'http://web.demo.miyoo.localhost:47631';

  assert.equal(shouldProxyExternalUrl('https://cdn.example.com/a.png', pageHref, pageOrigin), 'https://cdn.example.com/a.png');
  assert.equal(shouldProxyExternalUrl('/local.png', pageHref, pageOrigin), null);
  assert.equal(shouldProxyExternalUrl(pageOrigin + '/same.png', pageHref, pageOrigin), null);
  assert.equal(shouldProxyExternalUrl('http://localhost:8080/a.png', pageHref, pageOrigin), null);
  assert.equal(shouldProxyExternalUrl('http://127.0.0.1:8080/a.png', pageHref, pageOrigin), null);
  assert.equal(shouldProxyExternalUrl('http://api.demo.miyoo.localhost:47631/a.png', pageHref, pageOrigin), null);
  assert.equal(shouldProxyExternalUrl('http://user:pass@cdn.example.com/a.png', pageHref, pageOrigin), null);
  assert.equal(shouldProxyExternalUrl('data:image/png;base64,AA==', pageHref, pageOrigin), null);
  assert.equal(shouldProxyExternalUrl('blob:http://web.demo.miyoo.localhost:47631/1', pageHref, pageOrigin), null);
  assert.equal(shouldProxyExternalUrl('javascript:alert(1)', pageHref, pageOrigin), null);

  assert.equal(isSafeImageDataUrl('data:image/png;base64,AA=='), true);
  assert.equal(isSafeImageDataUrl('data:image/webp;base64,AA=='), true);
  assert.equal(isSafeImageDataUrl('data:text/html,<script>1</script>'), false);
  assert.equal(isSafeImageDataUrl(TRANSPARENT_PIXEL), true);
});

test('[代理] shouldProxyExternalUrl 对自定义基域同基域子域图片放行，同时仍拦截无关本地与内网域名', () => {
  const publicCanvasOrigin = 'https://canvas.example.com';
  const publicPageOrigin = 'https://p--web--demo.canvas.example.com';
  const publicPageHref = publicPageOrigin + '/home';
  assert.equal(
    shouldProxyExternalUrl('https://p--cdn--demo.canvas.example.com/a.png', publicPageHref, publicPageOrigin, publicCanvasOrigin),
    'https://p--cdn--demo.canvas.example.com/a.png',
  );
  assert.equal(
    shouldProxyExternalUrl('https://canvas.example.com/demo/assets/logo.png', publicPageHref, publicPageOrigin, publicCanvasOrigin),
    'https://canvas.example.com/demo/assets/logo.png',
  );
  assert.equal(
    shouldProxyExternalUrl('http://127.0.0.1:8080/a.png', publicPageHref, publicPageOrigin, publicCanvasOrigin),
    null,
  );
  assert.equal(
    shouldProxyExternalUrl('http://evil.internal/a.png', publicPageHref, publicPageOrigin, publicCanvasOrigin),
    null,
  );

  // 非默认自定义 .localhost / .local 基域下的同基域子域图片不再被硬编码 .endsWith('.localhost') 误拦截
  const customLocalCanvas = 'https://review.dev.localhost';
  const customLocalPage = 'https://p--web--demo.review.dev.localhost';
  assert.equal(
    shouldProxyExternalUrl('https://p--img--demo.review.dev.localhost/hero.png', customLocalPage + '/', customLocalPage, customLocalCanvas),
    'https://p--img--demo.review.dev.localhost/hero.png',
  );
  assert.equal(
    shouldProxyExternalUrl('https://other.localhost/secret.png', customLocalPage + '/', customLocalPage, customLocalCanvas),
    null,
  );
});

test('[业务] markSnapshotDirty 节流上报并保留高优先级原因（route/auth/image），不含任何敏感载荷', () => {
  const signals = [];
  const timers = [];
  const ctx = {
    binding: { frameId: 'f1', token: 't1' },
    sandboxed: false,
    later: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    signal: (type, detail) => signals.push({ type, detail }),
  };
  installSnapshotModule(ctx);

  ctx.markSnapshotDirty('dom');
  ctx.markSnapshotDirty('dom');
  ctx.markSnapshotDirty('auth');
  ctx.markSnapshotDirty('dom');
  assert.equal(timers.length, 1, '同窗口内多次变更合并为一次节流上报');
  assert.equal(signals.length, 0);

  timers[0].fn();
  assert.equal(signals.length, 1);
  assert.equal(signals[0].type, BRIDGE_PAGE_TYPES.SNAPSHOT_DIRTY);
  assert.deepEqual(Object.keys(signals[0].detail).sort(), ['reason', 'revision']);
  assert.equal(signals[0].detail.reason, 'auth');
  assert.equal(signals[0].detail.revision, 4);

  // 未绑定或沙箱态不上报
  ctx.binding = undefined;
  ctx.markSnapshotDirty('dom');
  assert.equal(timers.length, 1);
});

test('extractCssUrls 与 replaceCssUrls 跳过 @font-face/@import/@namespace 等非图片 at-rule，保留 @media 内图片', () => {
  const css = `
    @charset "utf-8";
    @import url("https://cdn.example/base.css");
    @namespace url(http://www.w3.org/1999/xhtml);
    @font-face {
      font-family: "Inter";
      src: url("https://fonts.example/inter.woff2") format("woff2"),
           url("https://fonts.example/inter.ttf") format("truetype");
    }
    @media (min-width: 600px) {
      .hero { background-image: url("https://cdn.example/hero.webp"); }
    }
    .card { background: url('/card.png') no-repeat; }
  `;
  assert.deepEqual(extractCssUrls(css), [
    'https://cdn.example/hero.webp',
    '/card.png',
  ]);
  const rewritten = replaceCssUrls(css, () => 'data:img-ok');
  assert.ok(rewritten.includes('url("https://fonts.example/inter.woff2")'));
  assert.ok(rewritten.includes('url("https://cdn.example/base.css")'));
  assert.ok(rewritten.includes('url("data:img-ok")'));
});

test('[业务] markSnapshotDirty 支持 safe-area 高优先级原因', () => {
  const signals = [];
  const timers = [];
  const ctx = {
    binding: { frameId: 'f1', token: 't1' },
    sandboxed: false,
    later: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    signal: (type, detail) => signals.push({ type, detail }),
  };
  installSnapshotModule(ctx);
  ctx.markSnapshotDirty('safe-area');
  ctx.markSnapshotDirty('dom');
  timers[0].fn();
  assert.equal(signals.length, 1);
  assert.equal(signals[0].detail.reason, 'safe-area');
});

test('[业务] INIT 携带 initialSafeArea 时先同步应用安全区再改写 CSS 并等待 2 帧后才上报 STATE（#161）', async () => {
  const events = [];
  const posted = [];
  const listeners = new Map();
  const rafQueue = [];
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedMO = globalThis.MutationObserver;
  const savedRaf = globalThis.requestAnimationFrame;
  const parentWin = { postMessage: msg => posted.push(msg) };
  globalThis.window = {
    parent: parentWin,
    top: parentWin,
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    addEventListener: (type, fn) => listeners.set(type, fn),
  };
  globalThis.document = {
    title: 'Demo',
    readyState: 'loading',
    documentElement: { scrollWidth: 390, scrollHeight: 844 },
    querySelectorAll: () => [{ id: 'style-1' }],
    addEventListener: () => {},
  };
  globalThis.location = { href: 'http://proxy.local/home', pathname: '/home', search: '', hash: '' };
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.requestAnimationFrame = fn => { rafQueue.push(fn); return rafQueue.length; };
  try {
    const ctx = {
      canvasOrigin: 'http://canvas.local',
      sandboxed: false,
      isPc: false,
      rewriteEnabled: true,
      cleanURL: () => '/home',
      mountSurface: () => {},
      startNested: () => {},
      publishNavigationState: () => {},
      flushNativeCalls: () => {},
      scheduleStatusSample: () => {},
      hasStyleEntries: () => false,
      applyContainerSafeAreaUpdate: payload => events.push(['safeArea', payload.safeArea.top]),
      rewriteDomCssNode: () => events.push(['rewriteCss']),
    };
    installMessagingModule(ctx);
    const onMessage = listeners.get('message');
    await onMessage({
      source: parentWin,
      origin: 'http://canvas.local',
      data: {
        channel: 'miyoo-bridge/1',
        type: 'init',
        frameId: 'f1',
        token: 'tok-1',
        initialSafeArea: { safeArea: { top: 47, right: 0, bottom: 34, left: 0 }, isPc: false },
      },
    });
    assert.deepEqual(events, [['safeArea', 47], ['rewriteCss']]);
    assert.equal(posted.filter(m => m.type === 'state').length, 0, '首帧安全区落稳前不得提前发 STATE');
    rafQueue.shift()();
    assert.equal(posted.filter(m => m.type === 'state').length, 0, '第 1 帧仍应等待布局绘制完成');
    rafQueue.shift()();
    const stateMsg = posted.find(m => m.type === 'state');
    assert.ok(stateMsg, '第 2 帧完成后应上报 STATE');
    assert.equal(stateMsg.state.safeAreaReady, true);
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.MutationObserver = savedMO;
    globalThis.requestAnimationFrame = savedRaf;
  }
});

test('[代理] 无 INIT 的快照/沙箱页面启动即改写既有与动态插入 style 的 env(safe-area-inset-*)，且收到 INIT 不重复挂 observer（#209）', async () => {
  const { installContainerModule } = await import('../src/bridge/container.js');
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedMO = globalThis.MutationObserver;
  const listeners = new Map();
  const observers = [];
  const parentWin = { postMessage: () => {} };

  const makeStyleEl = (text = '') => ({
    nodeType: 1,
    localName: 'style',
    id: '',
    textContent: text,
    closest: () => null,
    getAttribute: () => null,
    setAttribute: () => {},
    querySelectorAll: () => [],
  });

  const existingStyle = makeStyleEl('.header{padding-top:env(safe-area-inset-top, 0px)}');
  const dynamicStyle = makeStyleEl('.bar{padding-top:env(safe-area-inset-top)}');
  const appendedTextStyle = makeStyleEl('.late{padding-bottom:env(safe-area-inset-bottom, 0px)}');
  const safeStyleEl = makeStyleEl('');

  globalThis.window = {
    parent: parentWin,
    top: parentWin,
    origin: 'null',
    scrollX: 0,
    scrollY: 0,
    innerWidth: 390,
    innerHeight: 844,
    addEventListener: (name, fn) => listeners.set(name, fn),
    dispatchEvent: () => {},
  };
  globalThis.document = {
    readyState: 'loading',
    hidden: false,
    head: { appendChild: () => {} },
    documentElement: {
      scrollWidth: 390,
      scrollHeight: 844,
      style: { setProperty: () => {}, removeProperty: () => {} },
      setAttribute: () => {},
      removeAttribute: () => {},
      appendChild: () => {},
    },
    getElementById: id => (id === 'miyoo-safe-style' ? safeStyleEl : null),
    createElement: () => makeStyleEl(''),
    querySelector: () => null,
    querySelectorAll: sel => (sel === 'style, [style]' ? [existingStyle] : []),
    addEventListener: () => {},
  };
  globalThis.location = { href: 'http://proxy.local/home', pathname: '/home', search: '', hash: '' };
  globalThis.MutationObserver = class {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      observers.push(this);
    }
    observe(target, opts) { this.observed.push({ target, opts }); }
    disconnect() {}
  };
  try {
    const ctx = {
      script: { dataset: { miyooSafeArea: JSON.stringify({ top: 47, right: 0, bottom: 34, left: 0 }) } },
      canvasOrigin: 'http://canvas.local',
      sandboxed: true,
      isPc: false,
      rewriteEnabled: true,
      currentSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      boardId: 'b1',
      boardTheme: 'light',
      miyooOverlaySelector: '[data-miyoo-overlay],[data-miyoo-vscroll]',
      appendRawParam: s => s,
      paramName: s => s,
      later: () => 0,
      unlater: () => {},
      cleanURL: () => '/home',
      mountSurface: () => {},
      startNested: () => {},
      publishNavigationState: () => {},
      flushNativeCalls: () => {},
      scheduleStatusSample: () => {},
      hasStyleEntries: () => false,
    };
    installContainerModule(ctx);
    installMessagingModule(ctx);

    assert.match(existingStyle.textContent, /var\(--miyoo-safe-top/);
    assert.equal(observers.length, 1, '启动阶段即应挂载 1 个 CSS 改写监听');

    // 模拟无 INIT 情况下 style-loader 动态插入 <style> 元素与追加文本节点
    observers[0].cb([
      { type: 'childList', target: globalThis.document.head, addedNodes: [dynamicStyle] },
      { type: 'childList', target: appendedTextStyle, addedNodes: [{ nodeType: 3 }] },
    ]);
    assert.match(dynamicStyle.textContent, /var\(--miyoo-safe-top/);
    assert.match(appendedTextStyle.textContent, /var\(--miyoo-safe-bottom/);

    // 后续收到 INIT 时复用同一 MutationObserver，不重复挂载
    const onMessage = listeners.get('message');
    await onMessage({
      source: parentWin,
      origin: 'http://canvas.local',
      data: { channel: 'miyoo-bridge/1', type: 'init', frameId: 'f1', token: 'tok-1' },
    });
    assert.equal(observers.length, 1, 'INIT 后应复用既有 observer 而不重复创建');
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.MutationObserver = savedMO;
  }
});
