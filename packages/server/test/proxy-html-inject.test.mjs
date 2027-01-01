import assert from 'node:assert/strict';
import test from 'node:test';
import { detectViewportFitFromHtml, injectBridge } from '../src/domains/proxy-snapshot/proxy-html-inject.mjs';

const PLAIN_HTML = '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><h1>Hi</h1></body></html>';
const COVER_HTML = '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"></head><body><h1>Hi</h1></body></html>';
const CONTAIN_HTML = '<!doctype html><html><head><meta name="viewport" content="width=device-width, viewport-fit=contain"></head><body><h1>Hi</h1></body></html>';

test('[代理] proxy-html-inject：detectViewportFitFromHtml 解析原始 viewport-fit 并忽略注释与脚本', () => {
  assert.equal(detectViewportFitFromHtml(PLAIN_HTML), 'auto');
  assert.equal(detectViewportFitFromHtml(COVER_HTML), 'cover');
  assert.equal(detectViewportFitFromHtml(CONTAIN_HTML), 'contain');
  const commented = '<!doctype html><html><head><!-- <meta name="viewport" content="viewport-fit=cover"> --><script>const s = \'<meta name="viewport" content="viewport-fit=cover">\';</script></head><body></body></html>';
  assert.equal(detectViewportFitFromHtml(commented), 'auto');
});

test('[代理] proxy-html-inject：auto 与 inset 模式不强塞 viewport-fit=cover，inset 下发全 0 防双留白', () => {
  const safeArea = { top: 62, right: 0, bottom: 34, left: 0 };

  // auto + 普通 H5（无 viewport-fit=cover、无 fullscreen）→ 生效 inset，不强塞 viewport-fit=cover，安全区全 0
  const autoPlain = injectBridge(PLAIN_HTML, null, 'http://canvas.local', false, { safeArea });
  assert.doesNotMatch(autoPlain, /viewport-fit=cover/);
  assert.match(autoPlain, /data-miyoo-safe-area-mode="inset"/);
  assert.match(autoPlain, /data-miyoo-viewport-fit="auto"/);
  assert.match(autoPlain, /id="miyoo-safe-style">[^<]*--miyoo-safe-top:0px;--miyoo-safe-right:0px;--miyoo-safe-bottom:0px;--miyoo-safe-left:0px;/);
  assert.match(autoPlain, /data-miyoo-safe-area="\{&quot;top&quot;:0,&quot;right&quot;:0,&quot;bottom&quot;:0,&quot;left&quot;:0\}"/);

  // auto + 原生声明 viewport-fit=cover → 保留 cover，下发真实安全区
  const autoCover = injectBridge(COVER_HTML, null, 'http://canvas.local', false, { safeArea });
  assert.match(autoCover, /viewport-fit=cover/);
  assert.match(autoCover, /data-miyoo-safe-area-mode="cover"/);
  assert.match(autoCover, /data-miyoo-viewport-fit="cover"/);
  assert.match(autoCover, /id="miyoo-safe-style">[^<]*--miyoo-safe-top:62px;--miyoo-safe-right:0px;--miyoo-safe-bottom:34px;--miyoo-safe-left:0px;/);

  // 显式 inset 覆盖带 viewport-fit=cover 的老 H5 → 不改写 meta，但安全区全 0 防双留白
  const explicitInset = injectBridge(COVER_HTML, null, 'http://canvas.local', false, {
    safeArea,
    safeAreaMode: 'inset',
  });
  assert.match(explicitInset, /data-miyoo-safe-area-mode="inset"/);
  assert.match(explicitInset, /id="miyoo-safe-style">[^<]*--miyoo-safe-top:0px;--miyoo-safe-right:0px;--miyoo-safe-bottom:0px;--miyoo-safe-left:0px;/);

  // 显式 cover 强制普通页面进入沉浸 → 不篡改业务 DOM 的 viewport meta，保留原始 viewportFit='auto' 上报
  const explicitCover = injectBridge(PLAIN_HTML, null, 'http://canvas.local', false, {
    safeArea,
    safeAreaMode: 'cover',
  });
  assert.doesNotMatch(explicitCover, /viewport-fit=cover/);
  assert.match(explicitCover, /data-miyoo-safe-area-mode="cover"/);
  assert.match(explicitCover, /data-miyoo-viewport-fit="auto"/);
  assert.match(explicitCover, /id="miyoo-safe-style">[^<]*--miyoo-safe-top:62px;--miyoo-safe-right:0px;--miyoo-safe-bottom:34px;--miyoo-safe-left:0px;/);
});

test('[代理] proxy-html-inject：frame 分段响应在 finish 阶段按 CSP nonce 提前注入 miyoo-safe-style', () => {
  const csp = "script-src 'nonce-s123'; style-src 'nonce-st456'";
  const frame = { nonce: 'frame-nonce-1', release: '0123456789abcdef0123456789abcdef0123' };

  // cover（通过 container.fullscreen 沉浸态）走 frame 模式 → finish 阶段在 </head> 前注入带 nonce 的 miyoo-safe-style
  const streamedCover = injectBridge(PLAIN_HTML, csp, 'http://canvas.local', false, { frame });
  assert.equal(typeof streamedCover, 'object');
  const finishCover = streamedCover.finish({
    boardId: 'b-app',
    isPc: false,
    rewriteEnabled: true,
    safeArea: { top: 59, right: 0, bottom: 34, left: 0 },
    context: {},
    container: { kind: 'app', fullscreen: { param: 'navigatorType' }, vars: {} },
    stack: true,
  });
  assert.match(finishCover, /<style id="miyoo-safe-style" nonce="st456">:root\{--miyoo-safe-top:59px;--miyoo-safe-right:0px;--miyoo-safe-bottom:34px;--miyoo-safe-left:0px;\}<\/style><\/head>/);
  assert.doesNotMatch(finishCover, /viewport-fit=cover/, 'auto 模式下即便 fullscreen 激活也不篡改原始 HTML 的 viewport-fit');
  assert.match(finishCover, /data-miyoo-safe-area-mode="cover"/);

  // inset 走 frame 模式 → finish 阶段注入全 0 miyoo-safe-style 且 data-miyoo-safe-area 全 0
  const streamedInset = injectBridge(COVER_HTML, csp, 'http://canvas.local', false, { frame });
  const finishInset = streamedInset.finish({
    boardId: 'b-legacy',
    isPc: false,
    rewriteEnabled: true,
    safeArea: { top: 62, right: 0, bottom: 34, left: 0 },
    context: { safeAreaMode: 'inset' },
    container: null,
    stack: false,
  });
  assert.match(finishInset, /<style id="miyoo-safe-style" nonce="st456">:root\{--miyoo-safe-top:0px;--miyoo-safe-right:0px;--miyoo-safe-bottom:0px;--miyoo-safe-left:0px;\}<\/style><\/head>/);
  assert.match(finishInset, /data-miyoo-safe-area-mode="inset"/);
  assert.match(finishInset, /data-miyoo-safe-area="\{&quot;top&quot;:0,&quot;right&quot;:0,&quot;bottom&quot;:0,&quot;left&quot;:0\}"/);

  // miniapp 豁免：即便 context 写了 inset 仍保持 cover 与真实安全区
  const streamedMiniapp = injectBridge(PLAIN_HTML, null, 'http://canvas.local', false, { frame, surfaceKind: 'miniapp' });
  const finishMiniapp = streamedMiniapp.finish({
    boardId: 'b-mp',
    isPc: false,
    rewriteEnabled: true,
    safeArea: { top: 47, right: 0, bottom: 34, left: 0 },
    surfaceKind: 'miniapp',
    context: { safeAreaMode: 'inset' },
    container: null,
    stack: true,
  });
  assert.match(finishMiniapp, /data-miyoo-safe-area-mode="cover"/);
  assert.match(finishMiniapp, /--miyoo-safe-top:47px;/);
});

test('[代理] proxy-html-inject：safeAreaAdapt 仅在移动端 Web cover 模式注入，inset/PC/miniapp 不注入', () => {
  const safeArea = { top: 59, right: 0, bottom: 34, left: 0 };
  const safeAreaAdapt = {
    rules: [{ selector: '.nav-header', edge: 'top', mode: 'padding' }],
  };
  const csp = "script-src 'nonce-s123'; style-src 'nonce-st456'";

  const coverHtml = injectBridge(PLAIN_HTML, csp, 'http://canvas.local', false, {
    safeArea,
    safeAreaMode: 'cover',
    safeAreaAdapt,
  });
  assert.match(coverHtml, /<style id="miyoo-safe-area-adapt" nonce="st456">\.nav-header\{padding-top: var\(--miyoo-safe-top, 0px\) !important;\}<\/style>/);
  assert.match(coverHtml, /data-miyoo-safe-area-adapt="\.nav-header\{padding-top: var\(--miyoo-safe-top, 0px\) !important;\}"/);

  const insetHtml = injectBridge(PLAIN_HTML, csp, 'http://canvas.local', false, {
    safeArea,
    safeAreaMode: 'inset',
    safeAreaAdapt,
  });
  assert.doesNotMatch(insetHtml, /miyoo-safe-area-adapt/);
  assert.doesNotMatch(insetHtml, /data-miyoo-safe-area-adapt/);

  const pcHtml = injectBridge(PLAIN_HTML, csp, 'http://canvas.local', false, {
    safeArea,
    safeAreaMode: 'cover',
    isPc: true,
    safeAreaAdapt,
  });
  assert.doesNotMatch(pcHtml, /miyoo-safe-area-adapt/);
  assert.doesNotMatch(pcHtml, /data-miyoo-safe-area-adapt/);

  const miniappHtml = injectBridge(PLAIN_HTML, csp, 'http://canvas.local', false, {
    safeArea,
    safeAreaMode: 'cover',
    surfaceKind: 'miniapp',
    safeAreaAdapt,
  });
  assert.doesNotMatch(miniappHtml, /miyoo-safe-area-adapt/);
  assert.doesNotMatch(miniappHtml, /data-miyoo-safe-area-adapt/);
});
