import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { createMessagingModule } from '../src/bridge/messaging.js';
import {
  extractCssUrls,
  createSnapshotModule,
  isMiyooMutation,
  isSafeImageDataUrl,
  replaceCssUrls,
  shouldProxyExternalUrl,
  TRANSPARENT_PIXEL,
} from '../src/bridge/snapshot.js';

describe('CSS URL 解析、脏信号节流与外链代理白名单', () => {
test('[业务] snapshot：extractCssUrls 与 replaceCssUrls 处理引号注释与多层渐变', () => {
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
  const snap = createSnapshotModule(ctx, ctx, { signal: ctx.signal });

  snap.markSnapshotDirty('dom');
  snap.markSnapshotDirty('dom');
  snap.markSnapshotDirty('auth');
  snap.markSnapshotDirty('dom');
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
  snap.markSnapshotDirty('dom');
  assert.equal(timers.length, 1);
});

test('[业务] snapshot：extractCssUrls 与 replaceCssUrls 跳过非图片 at-rule', () => {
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
  const snap = createSnapshotModule(ctx, ctx, { signal: ctx.signal });
  snap.markSnapshotDirty('safe-area');
  snap.markSnapshotDirty('dom');
  timers[0].fn();
  assert.equal(signals.length, 1);
  assert.equal(signals[0].detail.reason, 'safe-area');
});
});

describe('安全区改写与首屏快照冻结（#161/#209/#210）', () => {

test('[业务] INIT 携带 initialSafeArea 时先同步应用安全区，待水合窗口后第 1 帧改写 CSS、第 2 帧上报 STATE（#161）', async () => {
  const events = [];
  const posted = [];
  const listeners = new Map();
  const docListeners = new Map();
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
    addEventListener: (type, fn) => docListeners.set(type, fn),
  };
  globalThis.location = { href: 'http://proxy.local/home', pathname: '/home', search: '', hash: '' };
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.requestAnimationFrame = fn => { rafQueue.push(fn); return rafQueue.length; };
  try {
    const ctx = {
      canvasOrigin: 'http://canvas.local', sandboxed: false, isPc: false, rewriteEnabled: true, cleanURL: () => '/home',
    };
    createMessagingModule(ctx, ctx, {
      container: { flushNativeCalls: () => {}, scheduleStatusSample: () => {}, applyContainerSafeAreaUpdate: payload => events.push(['safeArea', payload.safeArea.top]), rewriteDomCssNode: () => events.push(['rewriteCss']) },
      styles: { hasStyleEntries: () => false }, nested: { startNested: () => {} }, selection: { mountSurface: () => {} }, navigation: { publishNavigationState: () => {} },
    });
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
    assert.deepEqual(events, [['safeArea', 47]], 'loading 阶段不提前改写业务 DOM 样式以保护 SSR 水合');
    globalThis.document.readyState = 'interactive';
    docListeners.get('DOMContentLoaded')?.();
    assert.equal(posted.filter(m => m.type === 'state').length, 0, '首帧安全区落稳前不得提前发 STATE');
    rafQueue.shift()();
    assert.deepEqual(events, [['safeArea', 47], ['rewriteCss']]);
    assert.equal(posted.filter(m => m.type === 'state').length, 0, '第 1 帧完成改写后等待第 2 帧上报');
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

test('[代理] SSR 水合保护：收到 INIT 且 readyState 非 loading 后的 rAF 才挂载观察器与改写 env(safe-area-inset-*)（#209/P0-8）', async () => {
  const { createContainerModule } = await import('../src/bridge/container.js');
  const saved = { window: globalThis.window, document: globalThis.document, location: globalThis.location, MutationObserver: globalThis.MutationObserver, requestAnimationFrame: globalThis.requestAnimationFrame };
  const listeners = new Map(), docListeners = new Map(), observers = [], rafQueue = [];
  const parentWin = { postMessage: () => {} };
  const makeStyleEl = (text = '') => ({
    nodeType: 1, localName: 'style', id: '', textContent: text,
    closest: () => null, getAttribute: () => null, setAttribute: () => {}, querySelectorAll: () => [],
  });
  const existingStyle = makeStyleEl('.header{padding-top:env(safe-area-inset-top, 0px)}');
  const dynamicStyle = makeStyleEl('.bar{padding-top:env(safe-area-inset-top)}');
  const appendedTextStyle = makeStyleEl('.late{padding-bottom:env(safe-area-inset-bottom, 0px)}');
  const safeStyleEl = makeStyleEl('');

  globalThis.window = {
    parent: parentWin, top: parentWin, origin: 'null', scrollX: 0, scrollY: 0, innerWidth: 390, innerHeight: 844,
    addEventListener: (name, fn) => listeners.set(name, fn), dispatchEvent: () => {},
  };
  globalThis.document = {
    readyState: 'loading', hidden: false, head: { appendChild: () => {} },
    documentElement: {
      scrollWidth: 390, scrollHeight: 844, style: { setProperty: () => {}, removeProperty: () => {} },
      setAttribute: () => {}, removeAttribute: () => {}, appendChild: () => {},
    },
    getElementById: id => (id === 'miyoo-safe-style' ? safeStyleEl : null),
    createElement: () => makeStyleEl(''), querySelector: () => null,
    querySelectorAll: sel => (sel === 'style, [style]' ? [existingStyle] : []),
    addEventListener: (name, fn) => docListeners.set(name, fn),
  };
  globalThis.location = { href: 'http://proxy.local/home', pathname: '/home', search: '', hash: '' };
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb; this.observed = []; observers.push(this); }
    observe(target, opts) { this.observed.push({ target, opts }); }
    disconnect() {}
  };
  globalThis.requestAnimationFrame = fn => { rafQueue.push(fn); return rafQueue.length; };
  try {
    const ctx = {
      script: { dataset: { miyooSafeArea: JSON.stringify({ top: 47, right: 0, bottom: 34, left: 0 }) } },
      canvasOrigin: 'http://canvas.local', sandboxed: true, isPc: false, rewriteEnabled: true,
      currentSafeArea: { top: 47, right: 0, bottom: 34, left: 0 }, boardId: 'b1', boardTheme: 'light',
      miyooOverlaySelector: '[data-miyoo-overlay],[data-miyoo-vscroll]',
      appendRawParam: s => s, paramName: s => s, later: () => 0, unlater: () => {}, cleanURL: () => '/home',
      mountSurface: () => {}, startNested: () => {}, publishNavigationState: () => {},
      flushNativeCalls: () => {}, scheduleStatusSample: () => {}, hasStyleEntries: () => false,
    };
    const containerMod = createContainerModule(ctx, ctx);
    createMessagingModule(ctx, ctx, {
      container: containerMod, styles: { hasStyleEntries: ctx.hasStyleEntries },
      nested: { startNested: ctx.startNested }, selection: { mountSurface: ctx.mountSurface },
      navigation: { publishNavigationState: ctx.publishNavigationState },
    });
    assert.match(existingStyle.textContent, /env\(safe-area-inset-top/);
    assert.equal(observers.length, 0);

    await listeners.get('message')({
      source: parentWin, origin: 'http://canvas.local',
      data: { channel: 'miyoo-bridge/1', type: 'init', frameId: 'f1', token: 'tok-1' },
    });
    assert.equal(observers.length, 0, 'readyState===loading 期间收到 INIT 仍等待 DOMContentLoaded');

    globalThis.document.readyState = 'interactive';
    docListeners.get('DOMContentLoaded')?.();
    assert.equal(observers.length, 0, 'DOMContentLoaded 同步水合回调内仍不篡改 DOM');
    while (rafQueue.length) rafQueue.shift()();

    assert.match(existingStyle.textContent, /var\(--miyoo-safe-top/);
    assert.equal(observers.length, 1, '水合后 rAF 挂载唯一根观察器');

    observers[0].cb([
      { type: 'childList', target: globalThis.document.head, addedNodes: [dynamicStyle] },
      { type: 'childList', target: appendedTextStyle, addedNodes: [{ nodeType: 3 }] },
    ]);
    await Promise.resolve();
    assert.match(dynamicStyle.textContent, /var\(--miyoo-safe-top/);
    assert.match(appendedTextStyle.textContent, /var\(--miyoo-safe-bottom/);
  } finally {
    Object.assign(globalThis, saved);
  }
});

test('[业务] snapshot-assets：首屏视口判定与输出倍率 → 裁剪屏外并限制 2400/4M（#210）', async () => {
  const {
    createSnapshotAssetFetcher,
    imageTargetSize,
    isRectInViewport,
    resolveSnapshotScale,
  } = await import('../src/bridge/snapshot-assets.js');

  assert.equal(isRectInViewport({ top: 0, left: 0, bottom: 100, right: 100, width: 100, height: 100 }, 390, 844), true);
  assert.equal(isRectInViewport({ top: 900, left: 0, bottom: 1000, right: 100, width: 100, height: 100 }, 390, 844), false);
  assert.equal(isRectInViewport({ top: -50, left: 0, bottom: 0, right: 100, width: 100, height: 50 }, 390, 844), false);
  assert.equal(isRectInViewport({ top: 10, left: 10, bottom: 10, right: 50, width: 40, height: 0 }, 390, 844), false);

  // 手机 390×844 请求 scale=2 → 780×1688（未超 2400 与 4M）
  assert.equal(resolveSnapshotScale(390, 844, 2), 2);
  // 宽屏桌面 1920×1080 请求 scale=2 → 受 2400 最长边限制为 1.25
  assert.equal(resolveSnapshotScale(1920, 1080, 2), 2400 / 1920);
  // 图片按显示尺寸 × 2 缩小且不放大原图
  assert.deepEqual(imageTargetSize(2000, 1000, 200, 100), { width: 400, height: 200 });
  assert.deepEqual(imageTargetSize(300, 150, 400, 200), { width: 300, height: 150 });

  let calls = 0;
  const fetcher = createSnapshotAssetFetcher({
    fetchImpl: async (url, init) => {
      calls += 1;
      assert.equal(init.credentials, 'omit');
      if (url.endsWith('.woff2')) {
        return {
          ok: true,
          headers: new Map([['content-type', 'font/woff2'], ['content-length', String(600 * 1024)]]),
          arrayBuffer: async () => new ArrayBuffer(600 * 1024),
        };
      }
      return { ok: true, headers: new Map([['content-type', 'text/css']]), text: async () => '.ok{color:red}' };
    },
  });
  const [cssA, cssB] = await Promise.all([
    fetcher.fetchCss('https://cdn.example.com/app.css'),
    fetcher.fetchCss('https://cdn.example.com/app.css'),
  ]);
  assert.equal(cssA, '.ok{color:red}');
  assert.equal(cssB, '.ok{color:red}');
  assert.equal(calls, 1, '页面级样式缓存同一 href 仅请求一次');

  const bigFont = await fetcher.fetchFont('https://cdn.example.com/cjk.woff2');
  assert.deepEqual(bigFont, { tooBig: true });
});

test('[业务] snapshot-styles：跨域样式与已用图标字体 → 失败登记占位并筛除未用字体（#210）', async () => {
  const { inlineSnapshotStyles } = await import('../src/bridge/snapshot-styles.js');
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;

  const crossSheetBlocked = {
    href: 'https://cdn.no-cors.example/blocked.css',
    get cssRules() { throw new Error('SecurityError'); },
  };
  const inlineCss = `
    @font-face { font-family: "UsedIcon"; src: url("https://cdn.no-cors.example/used.woff2") format("woff2"); }
    @font-face { font-family: "UnusedFont"; src: url("https://cdn.no-cors.example/unused.woff2") format("woff2"); }
    .btn { background-image: url("https://cdn.no-cors.example/bg.png"); }
  `;
  const origTree = createMockDomNode('html', {
    children: [createMockDomNode('head', {
      children: [
        createMockDomNode('link', { href: 'https://cdn.no-cors.example/blocked.css', sheet: crossSheetBlocked, attrs: { media: 'screen' } }),
        createMockDomNode('style', { textContent: inlineCss }),
      ],
    })],
  });
  const cloneTree = origTree.cloneNode(true);
  const cloneHead = cloneTree.querySelector('head');

  globalThis.location = { href: 'http://app.local/home', origin: 'http://app.local' };
  globalThis.document = {
    baseURI: 'http://app.local/home',
    fonts: [{ family: '"UsedIcon"', status: 'loaded' }, { family: 'PendingFont', status: 'loading' }],
    adoptedStyleSheets: [{ cssRules: [{ type: 1, cssText: '.adopted { color: green; }' }] }],
    createElement: tag => createMockDomNode(tag),
  };

  try {
    const quality = { unresolvedStyles: 0, unresolvedFonts: 0, droppedImages: 0 };
    const result = await inlineSnapshotStyles({
      origRoot: origTree,
      root: cloneTree,
      assets: {
        fetchCss: async () => null,
        fetchFont: async () => null,
      },
      budgetMs: 500,
      nonce: '0123456789abcdef',
      quality,
    });

    assert.equal(result.externalStyles.length, 1);
    assert.equal(result.externalStyles[0].href, 'https://cdn.no-cors.example/blocked.css');
    assert.equal(cloneHead.children[0].getAttribute('data-miyoo-ext-css'), result.externalStyles[0].token);
    assert.equal(cloneHead.children[0].getAttribute('media'), 'screen');

    assert.equal(result.externalFonts.length, 1);
    assert.equal(result.externalFonts[0].url, 'https://cdn.no-cors.example/used.woff2');
    assert.deepEqual(result.usedFontFamilies, ['usedicon']);
    assert.equal(quality.unresolvedFonts, 1, 'status=loading 的未加载完字体应计入 unresolvedFonts');

    const inlinedStyleText = cloneHead.children[1].textContent;
    assert.ok(inlinedStyleText.includes(result.externalFonts[0].token), '已用跨域字体直连失败应写入字体占位 token');
    assert.ok(!inlinedStyleText.includes('UnusedFont'), '未加载或未使用的 @font-face 必须剔除');
    assert.ok(!inlinedStyleText.includes('bg.png'), '样式表内非字体 url() 必须替换为透明像素');
    assert.ok(cloneHead.children[2].textContent.includes('.adopted { color: green; }'), 'adoptedStyleSheets 应按序追加内联');
  } finally {
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
  }
});

function createMockDomNode(tag, opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs ?? {}));
  const styleProps = new Map();
  const children = [...(opts.children ?? [])];
  const node = {
    nodeType: 1, tagName: tag.toUpperCase(), localName: tag.toLowerCase(), id: opts.id ?? '',
    href: opts.href ?? opts.attrs?.href ?? '', sheet: opts.sheet ?? null,
    complete: opts.complete ?? true, naturalWidth: opts.naturalWidth ?? 200, naturalHeight: opts.naturalHeight ?? 100,
    currentSrc: opts.attrs?.src ?? '', textContent: opts.textContent ?? '', children,
    style: { width: '', height: '', overflow: '', marginTop: '', marginLeft: '', setProperty: (k, v, p) => styleProps.set(k, { v, p }) },
    _rect: opts.rect ?? { top: 0, left: 0, bottom: 100, right: 100, width: 100, height: 100 },
    _bg: opts.bg ?? 'none', _pseudoBg: opts.pseudoBg ?? {},
    get attributes() { return [...attrs.entries()].map(([name, value]) => ({ name, value })); },
    hasAttribute: k => attrs.has(k), getAttribute: k => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, String(v)), removeAttribute: k => attrs.delete(k),
    closest: () => null, getBoundingClientRect() { return this._rect; },
    appendChild(child) { child._parent = this; children.push(child); return child; },
    replaceWith(next) {
      if (!this._parent) return;
      const idx = this._parent.children.indexOf(this);
      if (idx >= 0) { next._parent = this._parent; this._parent.children[idx] = next; }
    },
    remove() {
      this._removed = true;
      if (!this._parent) return;
      const idx = this._parent.children.indexOf(this);
      if (idx >= 0) this._parent.children.splice(idx, 1);
    },
    cloneNode() {
      return createMockDomNode(tag, {
        id: node.id, href: node.href, attrs: Object.fromEntries(attrs), rect: node._rect,
        bg: node._bg, pseudoBg: node._pseudoBg, textContent: node.textContent,
        children: children.map(c => c.cloneNode(true)),
      });
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
    querySelectorAll(sel) {
      const out = [];
      const match = n => sel === '*' || (sel === 'img' && n.localName === 'img')
        || (sel === 'head' && n.localName === 'head') || (sel === 'body' && n.localName === 'body')
        || (sel === 'link[rel~="stylesheet"],style' && (n.localName === 'style' || n.localName === 'link'));
      const walk = list => { for (const item of list) { if (match(item)) out.push(item); if (item.children?.length) walk(item.children); } };
      walk(this.children);
      return out;
    },
  };
  for (const child of children) child._parent = node;
  return node;
}

function serializeMockDom(node) {
  if (!node) return '';
  const attrs = (node.attributes ?? []).map(a => ` ${a.name}="${a.value}"`).join('');
  const inner = node.children?.length ? node.children.map(serializeMockDom).join('') : (node.textContent ?? '');
  return `<${node.localName}${attrs}>${inner}</${node.localName}>`;
}

test('[业务] snapshot：首屏冻结 → 剔除屏外图与背景并还原可见伪元素背景（#210）', async () => {
  const saved = {
    window: globalThis.window, document: globalThis.document, location: globalThis.location,
    fetch: globalThis.fetch, getComputedStyle: globalThis.getComputedStyle, XMLSerializer: globalThis.XMLSerializer,
  };
  const fetchedUrls = [];
  const head = createMockDomNode('head');
  const visibleImg = createMockDomNode('img', {
    attrs: { src: 'https://cdn.no-cors.example/vis.png', loading: 'lazy' },
    rect: { top: 20, left: 10, bottom: 120, right: 210, width: 200, height: 100 },
  });
  const offscreenImg = createMockDomNode('img', {
    attrs: { src: 'https://cdn.no-cors.example/off.png' },
    rect: { top: 1200, left: 10, bottom: 1300, right: 210, width: 200, height: 100 },
  });
  const visibleHero = createMockDomNode('div', {
    rect: { top: 0, left: 0, bottom: 200, right: 390, width: 390, height: 200 },
    pseudoBg: { '::before': 'url("https://cdn.no-cors.example/badge.png")' },
  });
  const offscreenCard = createMockDomNode('div', {
    rect: { top: 950, left: 0, bottom: 1150, right: 390, width: 390, height: 200 },
    bg: 'url("https://cdn.no-cors.example/off-bg.png")',
  });
  const body = createMockDomNode('body', { children: [visibleImg, offscreenImg, visibleHero, offscreenCard] });
  const docEl = createMockDomNode('html', { children: [head, body] });

  globalThis.location = { href: 'http://app.local/home', origin: 'http://app.local' };
  globalThis.window = { innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0 };
  globalThis.fetch = async url => { fetchedUrls.push(String(url)); return { ok: false, status: 403 }; };
  globalThis.getComputedStyle = (el, pseudo) => ({
    backgroundImage: pseudo ? (el._pseudoBg?.[pseudo] ?? 'none') : (el._bg ?? 'none'),
    backgroundColor: '#ffffff', marginTop: '0px', marginLeft: '0px',
  });
  globalThis.document = {
    baseURI: 'http://app.local/home', documentElement: docEl, body,
    fonts: { ready: Promise.resolve(), [Symbol.iterator]: function* () {} }, adoptedStyleSheets: [],
    createElement: tag => (tag === 'canvas'
      ? { width: 0, height: 0, getContext: () => ({ drawImage() {} }), toDataURL: () => { throw new Error('tainted'); } }
      : createMockDomNode(tag)),
    createElementNS: (_ns, tag) => createMockDomNode(tag),
  };
  globalThis.XMLSerializer = class {
    serializeToString(svgNode) {
      return serializeMockDom(svgNode);
    }
  };

  try {
    const ctx = { canvasOrigin: 'http://canvas.local', boardTheme: 'light', miyooOverlaySelector: '[data-miyoo-overlay]', later: () => 0 };
    const snap = createSnapshotModule(ctx, ctx);
    const frozen = await snap.captureSnapshot({ scale: 2 });
    assert.equal(frozen.outW, 780);
    assert.equal(frozen.outH, 1688);
    assert.match(frozen.svgXml, /^<svg width="390" height="844" viewBox="0 0 390 844">/);
    assert.deepEqual(Object.keys(frozen.quality).sort(), ['droppedImages', 'unresolvedFonts', 'unresolvedStyles']);
    assert.deepEqual(frozen.externalImages.map(item => item.url).sort(), [
      'https://cdn.no-cors.example/badge.png',
      'https://cdn.no-cors.example/vis.png',
    ]);
    assert.equal(fetchedUrls.includes('https://cdn.no-cors.example/off.png'), false);
    assert.equal(fetchedUrls.includes('https://cdn.no-cors.example/off-bg.png'), false);
    assert.match(frozen.svgXml, /\[data-miyoo-snap-pe="0"\]::before\{background-image:url\("data:miyoo-snapshot-img-/);
  } finally {
    Object.assign(globalThis, saved);
  }
});

test('[业务] snapshot：视口内未完成慢图计入 pendingImages，破图与屏外未完成图不误锁（#210）', async () => {
  const saved = {
    window: globalThis.window, document: globalThis.document, location: globalThis.location,
    fetch: globalThis.fetch, getComputedStyle: globalThis.getComputedStyle, XMLSerializer: globalThis.XMLSerializer,
  };
  const head = createMockDomNode('head');
  const pendingVisible = createMockDomNode('img', {
    attrs: { src: 'https://cdn.no-cors.example/slow.png' },
    complete: false,
    rect: { top: 20, left: 10, bottom: 120, right: 110, width: 100, height: 100 },
  });
  const emptySrcPending = createMockDomNode('img', {
    attrs: { src: '' },
    complete: false,
    rect: { top: 20, left: 120, bottom: 120, right: 220, width: 100, height: 100 },
  });
  const brokenDone = createMockDomNode('img', {
    attrs: { src: 'https://cdn.no-cors.example/broken.png' },
    complete: true, naturalWidth: 0, naturalHeight: 0,
    rect: { top: 130, left: 10, bottom: 230, right: 110, width: 100, height: 100 },
  });
  const offscreenPending = createMockDomNode('img', {
    attrs: { src: 'https://cdn.no-cors.example/off-slow.png' },
    complete: false,
    rect: { top: 1200, left: 10, bottom: 1300, right: 110, width: 100, height: 100 },
  });
  const body = createMockDomNode('body', { children: [pendingVisible, emptySrcPending, brokenDone, offscreenPending] });
  const docEl = createMockDomNode('html', { children: [head, body] });

  globalThis.location = { href: 'http://app.local/home', origin: 'http://app.local' };
  globalThis.window = { innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0 };
  globalThis.fetch = async () => ({ ok: false, status: 403 });
  globalThis.getComputedStyle = () => ({ backgroundImage: 'none', backgroundColor: '#fff', marginTop: '0px', marginLeft: '0px' });
  globalThis.document = {
    baseURI: 'http://app.local/home', documentElement: docEl, body,
    fonts: { ready: Promise.resolve(), [Symbol.iterator]: function* () {} }, adoptedStyleSheets: [],
    createElement: tag => createMockDomNode(tag),
    createElementNS: (_ns, tag) => createMockDomNode(tag),
  };
  globalThis.XMLSerializer = class { serializeToString() { return '<svg/>'; } };

  try {
    const ctx = { canvasOrigin: 'http://canvas.local', boardTheme: 'light', miyooOverlaySelector: '[data-miyoo-overlay]', later: () => 0 };
    const snap = createSnapshotModule(ctx, ctx);
    const frozen = await snap.captureSnapshot({ scale: 1 });
    assert.equal(frozen.quality.droppedImages, 1);
    assert.equal(frozen.quality.pendingImages, 1);
  } finally {
    Object.assign(globalThis, saved);
  }
});

test('[业务] snapshot：冻结输出注入动画终态静止样式且不改动原业务 DOM（#211）', async () => {
  const saved = {
    window: globalThis.window, document: globalThis.document, location: globalThis.location,
    fetch: globalThis.fetch, getComputedStyle: globalThis.getComputedStyle, XMLSerializer: globalThis.XMLSerializer,
  };
  const bizStyle = createMockDomNode('style', {
    textContent: '@keyframes fadeIn{0%{opacity:0}100%{opacity:1}}.item{animation:fadeIn .3s ease}',
  });
  const head = createMockDomNode('head', { children: [bizStyle] });
  const bizCard = createMockDomNode('div', {
    attrs: { class: 'item', 'data-product-id': '42' },
    textContent: '商品卡片',
  });
  const body = createMockDomNode('body', { children: [bizCard] });
  const docEl = createMockDomNode('html', { children: [head, body] });

  globalThis.location = { href: 'http://app.local/#/user', origin: 'http://app.local' };
  globalThis.window = { innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0 };
  globalThis.fetch = async () => ({ ok: false, status: 403 });
  globalThis.getComputedStyle = () => ({ backgroundImage: 'none', backgroundColor: '#102a43', marginTop: '0px', marginLeft: '0px' });
  globalThis.document = {
    baseURI: 'http://app.local/#/user', documentElement: docEl, body,
    fonts: { ready: Promise.resolve(), [Symbol.iterator]: function* () {} }, adoptedStyleSheets: [],
    createElement: tag => createMockDomNode(tag),
    createElementNS: (_ns, tag) => createMockDomNode(tag),
  };
  globalThis.XMLSerializer = class { serializeToString(svgNode) { return serializeMockDom(svgNode); } };

  try {
    const ctx = { canvasOrigin: 'http://miyoo.localhost:47631', boardTheme: 'dark', miyooOverlaySelector: '[data-miyoo-overlay]', later: () => 0 };
    const snap = createSnapshotModule(ctx, ctx);
    const frozen = await snap.captureSnapshot({ scale: 1 });
    const expectedFreeze = '<style data-miyoo-snapshot-freeze="">*,*::before,*::after{animation-delay:-9999s !important;animation-duration:0.0001s !important;animation-iteration-count:1 !important;animation-play-state:paused !important;transition:none !important}</style>';
    assert.ok(frozen.svgXml.includes(expectedFreeze), '冻结 SVG 末尾应注入动画终态静止样式');
    assert.ok(
      frozen.svgXml.indexOf('fadeIn') < frozen.svgXml.indexOf('data-miyoo-snapshot-freeze=""'),
      '静止样式必须追加在业务样式表之后以覆盖入场动画',
    );
    assert.ok(frozen.svgXml.includes('<div class="item" data-product-id="42">商品卡片</div>'), '克隆稿业务节点应原样保留');
    assert.equal(head.children.length, 1, '原页面真实 DOM head 不得被写入冻结样式');
    assert.equal(bizCard.getAttribute('data-product-id'), '42');
  } finally {
    Object.assign(globalThis, saved);
  }
});

test('[代理] snapshot-styles：回环样式直连失败回退同源 CSS 且拦截 HTML 兜底（#211）', async () => {
  const { createSnapshotAssetFetcher } = await import('../src/bridge/snapshot-assets.js');
  const { inlineSnapshotStyles } = await import('../src/bridge/snapshot-styles.js');
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;

  globalThis.location = { href: 'http://web.shop.miyoo.localhost:47631/#/user', origin: 'http://web.shop.miyoo.localhost:47631' };
  globalThis.document = {
    baseURI: 'http://web.shop.miyoo.localhost:47631/#/user',
    fonts: [{ family: 'LocalIcon', status: 'loaded' }],
    adoptedStyleSheets: [],
    createElement: tag => createMockDomNode(tag),
  };

  try {
    // 1. 127.0.0.1 跨域直连失败，但同源 /__local/share.css 返回 text/css → 成功内联且 externalStyles 为空、unresolvedStyles === 0。
    const callsA = [];
    const assetsA = createSnapshotAssetFetcher({
      fetchImpl: async (url, init) => {
        callsA.push({ url, credentials: init?.credentials });
        if (url.startsWith('http://127.0.0.1:8081/')) throw new TypeError('Failed to fetch');
        if (url === '/__local/share.css') {
          return {
            ok: true,
            headers: new Map([['content-type', 'text/css; charset=utf-8']]),
            text: async () => '@font-face{font-family:"LocalIcon";src:url("./icon.woff2") format("woff2")}.share-card{color:#123456}',
          };
        }
        return { ok: false, status: 404 };
      },
    });
    const shareHref = 'http://127.0.0.1:8081/__local/share.css';
    const blockedShareSheet = { href: shareHref, get cssRules() { throw new Error('SecurityError'); } };
    const origA = createMockDomNode('html', { children: [createMockDomNode('head', { children: [createMockDomNode('link', { href: shareHref, sheet: blockedShareSheet })] })] });
    const cloneA = origA.cloneNode(true);
    const qualityA = { unresolvedStyles: 0, unresolvedFonts: 0, droppedImages: 0 };
    const resA = await inlineSnapshotStyles({
      origRoot: origA, root: cloneA, assets: assetsA, budgetMs: 500,
      nonce: '0123456789abcdef', quality: qualityA, canvasOrigin: 'http://miyoo.localhost:47631',
    });
    assert.deepEqual(resA.externalStyles, []);
    assert.equal(qualityA.unresolvedStyles, 0);
    assert.equal(cloneA.querySelector('head').children.length, 1);
    assert.match(cloneA.querySelector('head').children[0].textContent, /\.share-card\{color:#123456\}/);
    assert.ok(callsA.some(c => c.url === '/__local/share.css' && c.credentials === 'same-origin'));
    assert.ok(callsA.some(c => c.url === 'http://web.shop.miyoo.localhost:47631/__local/icon.woff2' && c.credentials === 'same-origin'));

    // 2. 同源回退返回 text/html（SPA 兜底页）→ 绝不误当成 CSS 内联，且 127.0.0.1 绝不出现在 externalStyles 中。
    globalThis.document.fonts = [];
    const assetsB = createSnapshotAssetFetcher({
      fetchImpl: async url => {
        if (url.startsWith('http://127.0.0.1:8081/')) return { ok: false, status: 403 };
        return {
          ok: true,
          headers: new Map([['content-type', 'text/html; charset=utf-8']]),
          text: async () => '<!doctype html><html><body>SPA Fallback</body></html>',
        };
      },
    });
    const spaHref = 'http://127.0.0.1:8081/__local/share.css';
    const blockedSpaSheet = { href: spaHref, get cssRules() { throw new Error('SecurityError'); } };
    const origB = createMockDomNode('html', { children: [createMockDomNode('head', { children: [createMockDomNode('link', { href: spaHref, sheet: blockedSpaSheet })] })] });
    const cloneB = origB.cloneNode(true);
    const qualityB = { unresolvedStyles: 0, unresolvedFonts: 0, droppedImages: 0 };
    const resB = await inlineSnapshotStyles({
      origRoot: origB, root: cloneB, assets: assetsB, budgetMs: 500,
      nonce: 'fedcba9876543210', quality: qualityB, canvasOrigin: 'http://miyoo.localhost:47631',
    });
    assert.deepEqual(resB.externalStyles, []);
    assert.equal(cloneB.querySelector('head').children.length, 0);
    assert.equal(qualityB.unresolvedStyles, 1);
  } finally {
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
  }
});
});
