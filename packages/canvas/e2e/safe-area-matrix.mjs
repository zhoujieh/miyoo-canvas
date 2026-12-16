import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { start } from '../../server/src/server.mjs';
import { buildMatrix, matrixScenes } from '../../../examples/safe-area-matrix/project.mjs';
import { startMatrixUpstreams } from '../../../examples/safe-area-matrix/serve.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

// 通用安全区场景矩阵（A～F + 底部横条 / 横屏左右 / 平板 / PC）。
// 画板 = 容器：页面自己处理的边由页面接管，没处理的由画布代垫；页面自己说不清楚（写死高度、读 JSBridge、跨域样式）时用显式声明或容器适配器。
// iPhone 16 Pro 竖屏 402×874，安全区 62 / 34；iPad Air 11" 820×1180，安全区 24 / 20。
const up = await startMatrixUpstreams();
const probeRequests = [];
const noncePolicy = "script-src 'nonce-bWl5b28tdGVzdA==' 'strict-dynamic'; connect-src 'none'; object-src 'none'; base-uri 'none'";
const trustedPolicies = new Map([
  ['/tt-strict', "require-trusted-types-for 'script'"],
  ['/tt-none', "require-trusted-types-for 'script'; trusted-types 'none'"],
  ['/tt-named', "require-trusted-types-for 'script'; trusted-types album-only"],
  ['/tt-self', "require-trusted-types-for 'script'; trusted-types 'none'"],
]);
function contentPolicy(pathname) {
  const trusted = trustedPolicies.get(pathname);
  const scripts = pathname === '/tt-self' ? "script-src 'self'; connect-src 'none'; base-uri 'none'" : noncePolicy;
  return trusted ? scripts + '; ' + trusted : scripts;
}
const firstScript = `window.__order = ['first'];
window.__heights = {};
function readNativeHeight(phase) {
  window.WebViewJavascriptBridge?.callHandler('callFromTDWeb', { param: { id: 'get_status_bar_height' } },
    result => { window.__heights[phase] = result?.statusBarHeight; });
}
readNativeHeight('script');
window.__docSeq = Number(document.documentElement.dataset.seq);
window.__firstScriptTop = getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-top').trim();
window.__firstScriptSearch = location.search;
window.__firstScriptCache = localStorage.getItem('statusBarCache');
window.__firstName = window.name;
window.__firstBridge = typeof window.WebViewJavascriptBridge?.callHandler;
if (parent !== window) parent.postMessage({ type: 'probe-script', docSeq: window.__docSeq }, location.ancestorOrigins[0]);
requestAnimationFrame(() => {
  readNativeHeight('frame');
  window.__firstFrameTop = getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-top').trim();
});`;
const secondScript = `window.__order.push('second');
addEventListener('DOMContentLoaded', () => window.__order.push('ready'));`;
const moduleScript = "window.__order.push('module')";
const childScript = `window.sample = {
  first: performance.now(),
  start: performance.timeOrigin,
  top: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-top').trim(),
  app: typeof window.WebViewJavascriptBridge,
  identified: !!document.querySelector('script[data-miyoo-board]'),
  login: localStorage.getItem('login'),
  cache: localStorage.getItem('statusBarCache'),
};
if (parent.__batchRuns) parent.__batchRuns.push(location.search);
requestAnimationFrame(() => {
  sample.frame = performance.now();
  sample.waitingScript = performance.getEntriesByType('resource').some(entry =>
    entry.name.includes('/__miyoo/bridge.js?frame=') || entry.name.includes('/__miyoo/context.js?frame='));
});`;
let disabledLoads = 0, childLoads = 0;
const batches = new Map();
const probeServer = http.createServer((request, response) => {
  const { pathname } = new URL(request.url, 'http://x');
  if (pathname === '/favicon.ico') return response.writeHead(204).end();
  if (pathname === '/outside') {
    return response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html><script>
      const host = location.ancestorOrigins[0];
      const firstName = window.name;
      const replies = [];
      addEventListener('message', event => {
        if (event.source === parent && event.origin === host) replies.push(event.data);
      });
      parent.postMessage({ channel: 'miyoo-bridge/1', type: 'board-request', nonce: crypto.randomUUID() }, host);
      setTimeout(() => parent.postMessage({ type: 'outside-result', firstName, replies }, host), 300);
    </script>`);
  }
  if (pathname === '/nested' || pathname === '/nested-self') {
    childLoads++;
    const external = pathname === '/nested-self';
    const batch = batches.get(new URL(request.url, 'http://x').searchParams.get('batch'));
    const script = external ? '<script src="/child.js"></script>' : `<script nonce="bWl5b28tdGVzdA==">${childScript}</script>`;
    const send = () => response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': external ? contentPolicy('/tt-self') : batch ? noncePolicy : contentPolicy('/tt-none'),
    }).end(`<!doctype html><html><head>${script}</head><body>内嵌业务页</body></html>`);
    if (!batch) return send();
    // Chrome 的单来源 HTTP/1.1 连接池最多同时承载六个请求。实测有六个未结束的请求才一起回包。
    batch.urls.push(request.url);
    if (batch.released) return send();
    batch.pending.push(send);
    if (batch.pending.length === 6) batch.release();
    return;
  }
  if (pathname === '/child.js') {
    return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(childScript);
  }
  if (pathname === '/first.js' || pathname === '/second.js' || pathname === '/module.js') {
    const js = pathname === '/first.js' ? firstScript : pathname === '/second.js' ? secondScript : moduleScript;
    return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(js);
  }
  if (pathname === '/defer.js') {
    return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end("window.__order.push('defer')");
  }
  if (pathname === '/redirect') {
    probeRequests.push({ url: request.url, referer: request.headers.referer });
    return response.writeHead(302, { Location: '/next?term=why?' }).end();
  }
  const trusted = trustedPolicies.get(pathname);
  if (!trusted && !['/probe', '/next', '/disabled'].includes(pathname)) return response.writeHead(404).end('not found');
  const probeDocSeq = pathname === '/disabled' ? ++disabledLoads : probeRequests.push({ url: request.url, referer: request.headers.referer });
  const external = pathname === '/tt-self';
  const scripts = external ? `
<script src="/first.js"></script>
<script src="/defer.js" defer></script>
<script src="/module.js" type="module"></script>
<script src="/second.js"></script>` : `
<script nonce="bWl5b28tdGVzdA==">${firstScript}</script>
${trusted ? '' : '<script>window.__cspBypassed = true;</script>'}
<script nonce="bWl5b28tdGVzdA==" src="/defer.js" defer></script>
<script nonce="bWl5b28tdGVzdA==" type="module">${moduleScript}</script>
<script nonce="bWl5b28tdGVzdA==">${secondScript}</script>`;
  const html = `<!doctype html><html data-seq="${probeDocSeq}"><head><meta charset="utf-8"><title>R3 Probe</title>
${scripts}
<style>body{margin:0;padding-top:env(safe-area-inset-top,0px);}</style>
</head><body><div id="probe">ok-${probeDocSeq}</div></body></html>`;
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': contentPolicy(pathname),
  }).end(pathname === '/next' ? html.replace('<head>', '').replace('</head>', '') : html);
});
probeServer.listen(0, '127.0.0.1');
await once(probeServer, 'listening');
const probeOrigin = 'http://127.0.0.1:' + probeServer.address().port;

const tempRoot = await mkdtemp(path.join(tmpdir(), 'miyoo-matrix-'));
const project = path.join(tempRoot, 'project');
const profileDir = path.join(tempRoot, 'profile');
const chromeDir = path.join(tempRoot, 'chrome');
await Promise.all([mkdir(path.join(project, 'canvas'), { recursive: true }), mkdir(profileDir, { recursive: true }), mkdir(chromeDir, { recursive: true })]);
const matrix = await buildMatrix({ webOrigin: up.webOrigin, appOrigin: up.appOrigin });
await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify(matrix.profile));
await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify(matrix.canvas));
await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify(matrix.layout));
const app = await start({ project, profile: profileDir, port: 0 });

try {
  await withBrowser(chromeDir, async b => {
    await b.call('Page.enable');
    await b.call('Runtime.enable');
    await b.call('Emulation.setDeviceMetricsOverride', { width: 2400, height: 1500, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.addScriptToEvaluateOnNewDocument', {
      source: `if (window === window.top) localStorage.setItem(${JSON.stringify('miyoo-canvas-view:' + app.projectId)}, ${JSON.stringify(JSON.stringify({
        sceneId: ':overview', views: { ':overview': { x: 40, y: 40, zoom: 0.36 } } }))});`,
    });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait('.canvas-plane');

    const isReady = id => b.query(`[data-board="${id}"] .device-content:not([inert]) iframe[data-miyoo-bridge="ready"]`);
    const ensureLive = async id => {
      if (await isReady(id)) {
        await b.wait('.canvas-plane:not([data-camera-moving])');
        return;
      }
      if (!await b.query(`[data-board="${id}"] .board-title`)) {
        await b.click('button[aria-label="显示全部"]');
        await waitFor(() => b.query(`[data-board="${id}"] .board-title`), id + ' 出现在画布上', 5000);
      }
      await b.evaluate(boardId => document.querySelector(`[data-board="${boardId}"] .board-title`)?.click(), id);
      await delay(100);
      if (!await isReady(id)) await b.click('button[aria-label="聚焦当前页面"]');
      await b.wait('.canvas-plane:not([data-camera-moving])');
      await waitFor(() => isReady(id), id + ' 画板就绪', 30000);
    };
    const evalIn = async (match, expression) => {
      let lastUrls = [];
      const target = await waitFor(async () => {
        const { targetInfos } = await b.call('Target.getTargets');
        lastUrls = targetInfos.filter(info => info.type === 'iframe').map(info => info.url);
        return targetInfos.findLast(info => info.type === 'iframe' && match(new URL(info.url))) || false;
      }, '找不到 iframe target', 4000).catch(error => {
        error.message += ' · 当前 targets: ' + JSON.stringify(lastUrls);
        throw error;
      });
      const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      try {
        const reply = await b.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
        assert.equal(reply.exceptionDetails, undefined, JSON.stringify(reply.exceptionDetails));
        return reply.result.value;
      } finally { await b.call('Target.detachFromTarget', { sessionId }); }
    };
    const inBoard = id => url => url.searchParams.get('b') === id;
    const shell = id => b.evaluate(selector => {
      const root = document.querySelector(selector);
      const screen = root.querySelector('.device-screen');
      const content = root.querySelector('.device-content');
      const iframe = content?.querySelector('iframe.board-live-frame');
      const sr = screen?.getBoundingClientRect(), ir = iframe?.getBoundingClientRect();
      return {
        w: content.offsetWidth, h: content.offsetHeight,
        iframeMatchesScreen: Boolean(sr && ir && Math.abs(sr.left - ir.left) < 0.5 && Math.abs(sr.top - ir.top) < 0.5 && Math.abs(sr.right - ir.right) < 0.5 && Math.abs(sr.bottom - ir.bottom) < 0.5),
        top: root.querySelector('.device-status')?.hasAttribute('data-overlay') ?? null,
        home: root.querySelector('.device-home')?.hasAttribute('data-overlay') ?? null,
      };
    }, `[data-board="${id}"]`);
    const settled = async (id, expected, label) => waitFor(async () => {
      const state = await shell(id);
      return Object.entries(expected).every(([key, value]) => state[key] === value) && state;
    }, `${id}：${label}`, 8000);
    const patch = async (scene, context) => {
      const status = await b.evaluate(async (slug, scene, context) => {
        const current = await fetch('/' + slug + '/api/canvas').then(r => r.json());
        const response = await fetch('/' + slug + '/api/canvas', {
          method: 'PATCH', headers: { 'Content-Type': 'application/json', 'If-Match': `"${current.etags.canvas}"` },
          body: JSON.stringify({ scene, changes: { context } }),
        });
        return response.status;
      }, app.slug, scene, context);
      assert.equal(status, 200, '画板属性写入成功');
    };
    const probe = `(() => { const q = id => document.getElementById(id); const r = e => e && e.getBoundingClientRect();
      return { navTop: Math.round(r(q('nav')).top), padTop: getComputedStyle(q('nav')).paddingTop, sbh: q('nav').dataset.sbh ?? null, search: location.search, vw: innerWidth, vh: innerHeight }; })()`;

    // A. 普通网页同样全屏，状态栏与底部横条透明浮盖在页面上方。
    await ensureLive('a-plain');
    await settled('a-plain', { top: true, home: true, h: 874, iframeMatchesScreen: true }, '普通网页保持全屏浮盖');

    // B. cover + env() / 旧写法 constant()：页面自理，画布只提供数值，全屏铺满。
    for (const id of ['b-env', 'b-constant']) {
      await ensureLive(id);
      await settled(id, { top: true, home: true, h: 874, iframeMatchesScreen: true }, '页面自理，内容区铺满');
      const frame = await evalIn(inBoard(id), probe);
      assert.equal(frame.padTop, '62px', id + '：页面按画布给的 62px 缩进');
      assert.equal(frame.navTop, 0);
    }

    // C. 写死高度：画板同样保持全屏浮盖。
    await ensureLive('c-hardcoded');
    await settled('c-hardcoded', { top: true, home: true, h: 874, iframeMatchesScreen: true }, '写死高度的页面保持全屏浮盖');
    await ensureLive('c-hardcoded-page');
    await settled('c-hardcoded-page', { top: true, home: true, h: 874, iframeMatchesScreen: true }, 'App 容器默认全屏（不依赖 safeAreaMode）');

    // C′. App 容器 + JSBridge：URL 带 App 标识、缓存预置、桥返回与设备框一致的数值，从第一帧起页面自理。
    await ensureLive('c-jsbridge');
    await settled('c-jsbridge', { top: true, home: true, h: 874 }, 'App 容器适配器默认页面自理');
    const bridgeProbe = await evalIn(inBoard('c-jsbridge'), probe);
    assert.equal(bridgeProbe.sbh, '62', '页面通过 JSBridge 拿到与设备框一致的状态栏高度');
    assert.equal(bridgeProbe.padTop, '62px');
    assert.match(bridgeProbe.search, /client_type=ios/);
    assert.match(bridgeProbe.search, /version=3000/);
    const stored = await evalIn(inBoard('c-jsbridge'), `JSON.stringify({ client: localStorage.getItem('client_type'), cache: JSON.parse(localStorage.getItem('statusBarCache')) })`);
    assert.deepEqual(JSON.parse(stored), { client: 'ios', cache: { statusBarHeight: 62, bottomSafeHeight: 34 } });

    // D. 同一个 SPA：#/home 用 env()、#/list 不用。第二次回到 #/home 时沿用上次判定，第一帧就铺满。
    await ensureLive('d-spa');
    await settled('d-spa', { top: true, home: true, h: 874 }, 'SPA 首页自理');
    const flips = async (id, action, ms) => {
      const log = []; let last = ''; let t0 = Date.now();
      const sample = async () => { const s = await shell(id); const key = JSON.stringify([s.top, s.h]); if (key !== last) { log.push({ t: Date.now() - t0, ...s }); last = key; } };
      await sample(); t0 = Date.now(); await action();
      while (Date.now() - t0 < ms) { await sample(); await delay(40); }
      return log;
    };
    const click = (id, element) => evalIn(inBoard(id), `document.getElementById('${element}').click()`);
    await click('d-spa', 'go-list');
    await settled('d-spa', { top: true, h: 874, iframeMatchesScreen: true }, '列表路由不用 env：画板仍保持全屏');
    await click('d-spa', 'go-home');
    await settled('d-spa', { top: true, h: 874, iframeMatchesScreen: true }, '回到首页仍保持全屏');
    await click('d-spa', 'go-list');
    await settled('d-spa', { top: true, h: 874, iframeMatchesScreen: true }, '再次进入列表仍保持全屏');
    const back = await flips('d-spa', () => click('d-spa', 'go-home'), 800);
    assert.ok(back.at(-1).top && back.at(-1).h === 874, '回首页后保持全屏');
    assert.equal(back.length, 1, '路由切换期间外壳尺寸不跳变：' + JSON.stringify(back));

    // E. 多页应用整页跳转：全过程保持全屏浮盖不缩进。
    await ensureLive('e-mpa');
    await settled('e-mpa', { top: true, home: true, h: 874, iframeMatchesScreen: true }, '一级页保持全屏浮盖');
    await click('e-mpa', 'next');
    await settled('e-mpa', { top: true, home: true, h: 874, iframeMatchesScreen: true }, '二级页全屏');
    const eBack = await flips('e-mpa', () => evalIn(url => url.pathname === '/e-mpa-2', `document.getElementById('back').click()`), 1200);
    assert.deepEqual([eBack.at(-1).top, eBack.at(-1).h], [true, 874], '返回一级页后仍保持全屏');
    await settled('e-mpa', { top: true, home: true, h: 874, iframeMatchesScreen: true }, '返回后底部仍浮盖');
    await click('e-mpa', 'next');
    const second = await settled('e-mpa', { top: true, home: true, h: 874, iframeMatchesScreen: true }, '再次进入二级页');
    assert.ok(second);

    // F. 安全区写在跨域样式里：桥读不到也改写不到，页面里的 env() 恒为 0。
    await ensureLive('f-cdn');
    const cdn = await evalIn(inBoard('f-cdn'), probe);
    assert.equal(cdn.padTop, '0px', '跨域样式里的 env() 无法被改写');

    // 底部横条 / 横屏左右 / 平板 / PC。
    await ensureLive('b-landscape');
    const landscape = await settled('b-landscape', { w: 874, h: 402, iframeMatchesScreen: true }, '横屏 env 左右：内容区全宽');
    assert.equal(landscape.home, true);
    await ensureLive('b-tablet');
    await settled('b-tablet', { top: true, home: null, h: 1180, iframeMatchesScreen: true }, '平板 env 全屏浮盖');
    await ensureLive('a-tablet');
    await settled('a-tablet', { top: true, home: null, h: 1180, iframeMatchesScreen: true }, '平板普通网页同样全屏浮盖');
    await ensureLive('a-pc');
    const pc = await shell('a-pc');
    assert.deepEqual([pc.w, pc.h, pc.top, pc.home, pc.iframeMatchesScreen], [1440, 900, null, null, true], 'PC 没有安全区、状态栏和横条');

    // G. 老页面（App 里最常见的一类）：画板只做容器（不画导航栏），非全屏从状态栏下方开始，全屏叠在状态栏下。
    const layers = id => b.evaluate(selector => {
      const root = document.querySelector(selector);
      if (!root) return { count: -1, spacer: null, spacerH: -1, navbar: null, topOverlay: null };
      const all = [...root.querySelectorAll('.device-stack-layer')];
      const top = all.at(-1);
      return {
        count: all.length,
        spacer: Boolean(top?.querySelector('.device-status-spacer')),
        spacerH: top?.querySelector('.device-status-spacer')?.offsetHeight ?? 0,
        navbar: Boolean(top?.querySelector('.device-titlebar')),
        topOverlay: root.querySelector('.device-status')?.hasAttribute('data-overlay') ?? null,
      };
    }, `[data-board="${id}"]`);
    const layerIs = async (id, expected, label) => {
      let last;
      try {
        return await waitFor(async () => {
          last = await layers(id);
          return Object.entries(expected).every(([key, value]) => last[key] === value) && last;
        }, `${id}：${label}`, 8000);
      } catch (error) {
        error.message += ' · 实际 ' + JSON.stringify(last) + ' · 期望 ' + JSON.stringify(expected);
        throw error;
      }
    };
    // 新层的页面桥握手完成（页面桥就绪后才知道自己有上一层）。
    const topReady = id => waitFor(() => b.query(`[data-board="${id}"] .device-stack-layer[data-stack-top="true"] iframe[data-miyoo-bridge="ready"]`), id + '：顶层页面桥就绪', 8000);
    const selectBoard = id => b.evaluate(selector => document.querySelector(selector + ' .board-title')?.click(), `[data-board="${id}"]`);
    const hasTitleBack = id => b.evaluate(selector => Boolean(document.querySelector(selector + ' [data-testid="board-title-back"]')), `[data-board="${id}"]`);
    const hostBack = async id => {
      await selectBoard(id);
      await b.evaluate(selector => document.querySelector(selector + ' [data-testid="board-title-back"]')?.click(), `[data-board="${id}"]`);
    };
    // 压栈出来的层没有 ?b= 参数；画板自己的页面带 ?b=<画板id>。按这点区分同一路径的两个 iframe。
    const inFrame = (pathname, expression, board = null) => evalIn(url => url.pathname === pathname && (board ? url.searchParams.get('b') === board : !url.searchParams.has('b')), expression);

    // G1 App 容器默认就是全屏容器：不画导航栏，安全区透明叠在页面上、不占位、注入真实 env() 与 fullscreen.param。
    await ensureLive('g-titlebar');
    await layerIs('g-titlebar', { count: 1, spacer: false, navbar: false, topOverlay: true }, 'App 容器默认全屏：不画导航栏，状态栏透明叠在页面上');
    const titlePage = await evalIn(url => url.pathname === '/g-titlebar' && url.searchParams.get('b') === 'g-titlebar', `({ safeTop: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-top').trim(), search: location.search })`);
    assert.equal(titlePage.safeTop, '62px', 'App 容器全屏下网页顶部安全区拿到真实设备高度');
    assert.match(titlePage.search, /client_type=ios/);
    assert.match(titlePage.search, /navigatorType=2/, 'App 容器默认补全屏参数');
    await selectBoard('g-titlebar');
    assert.equal(await hasTitleBack('g-titlebar'), false, '页面栈在最底层时不显示画板标题旁的返回箭头');
    const titleRowHWithoutBack = await b.evaluate(() => document.querySelector('[data-board="g-titlebar"] .board-title-row')?.getBoundingClientRect().height);

    // G2 压栈进入下一页 → 校验标题行高度不变 → 页面自己的返回（appShare 29）→ 回到第一页。
    await inFrame('/g-titlebar', `document.getElementById('to-full').click()`, 'g-titlebar');
    await layerIs('g-titlebar', { count: 2, spacer: false, navbar: false }, '跳到下一页：不画导航栏，也不留状态栏占位');
    await topReady('g-titlebar');
    const titleRowHWithBack = await b.evaluate(() => document.querySelector('[data-board="g-titlebar"] .board-title-row')?.getBoundingClientRect().height);
    assert.equal(titleRowHWithBack, titleRowHWithoutBack, '返回箭头显示与隐藏时，画板标题行高度保持不变');
    const fullPage = await waitFor(async () => {
      const page = await inFrame('/g-fullscreen', `document.getElementById('nav') ? { sbh: document.getElementById('nav').dataset.sbh, search: location.search } : null`).catch(() => null);
      return page?.sbh === '62' && page;
    }, '全屏页加载并通过桥拿到状态栏高度', 8000);
    assert.match(fullPage.search, /navigatorType=2/);
    await waitFor(() => inFrame('/g-fullscreen', `document.getElementById('back29')?.click() ?? false`).then(() => true, () => false), 'back29');
    await layerIs('g-titlebar', { count: 1, spacer: false, navbar: false }, 'appShare(29) 弹栈回到第一页');

    // G3 关闭 WebView（67）弹栈；多层压栈后选中画板显示标题旁返回箭头，点它弹栈。
    await inFrame('/g-titlebar', `document.getElementById('to-full').click()`, 'g-titlebar');
    await layerIs('g-titlebar', { count: 2, spacer: false, navbar: false }, '再次进入下一页');
    await topReady('g-titlebar');
    await inFrame('/g-fullscreen', `document.getElementById('close67').click()`);
    await layerIs('g-titlebar', { count: 1, spacer: false, navbar: false }, 'appShare(67) 关闭当前层');
    await inFrame('/g-titlebar', `document.getElementById('to-title').click()`, 'g-titlebar');
    await layerIs('g-titlebar', { count: 2, spacer: false, navbar: false }, '压栈进入第二页');
    await topReady('g-titlebar');
    // 切换选中到别的画板时，返回箭头不显示；选回当前画板时才显示。
    await selectBoard('g-env-app');
    assert.equal(await hasTitleBack('g-titlebar'), false, '未选中画板时不显示标题旁返回箭头');
    await selectBoard('g-titlebar');
    assert.equal(await hasTitleBack('g-titlebar'), true, '选中且有栈深时显示标题旁返回箭头');
    await hostBack('g-titlebar');
    await layerIs('g-titlebar', { count: 1, spacer: false, navbar: false }, '画板标题旁返回箭头弹栈');
    assert.equal(await hasTitleBack('g-titlebar'), false, '回到最底层后隐藏返回箭头');

    // G3b 转场：默认从右侧移入（push）、向右退出；URL 带适配器声明的「弹出」参数时从底部移入（present）、关闭向下退出。
    const topPresentation = id => b.evaluate(selector => document.querySelector(selector + ' .device-stack-layer[data-stack-top="true"]')?.dataset.stackPresentation ?? 'push', `[data-board="${id}"]`);
    await inFrame('/g-titlebar', `document.getElementById('to-title').click()`, 'g-titlebar');
    await layerIs('g-titlebar', { count: 2 }, '普通跳转压栈');
    assert.equal(await topPresentation('g-titlebar'), 'push', '普通跳转从右侧移入');
    await topReady('g-titlebar');
    await inFrame('/g-titlebar-2', `document.getElementById('back29').click()`);
    await layerIs('g-titlebar', { count: 1 }, '返回');
    await inFrame('/g-titlebar', `document.getElementById('open-present').click()`, 'g-titlebar');
    await layerIs('g-titlebar', { count: 2, spacer: false, navbar: false }, '弹出页压栈');
    assert.equal(await topPresentation('g-titlebar'), 'present', '带弹出参数的页面从底部移入');
    const exitingTransform = await waitFor(() => b.evaluate(selector => getComputedStyle(document.querySelector(selector + ' .device-stack-layer[data-stack-top="true"]')).transform, '[data-board="g-titlebar"]'), '弹出页进入后位移');
    assert.ok(exitingTransform);
    await topReady('g-titlebar');
    await inFrame('/g-titlebar-2', `document.getElementById('close67').click()`);
    await layerIs('g-titlebar', { count: 1, spacer: false, navbar: false }, '关闭弹出页');

    // G4 精简检查器 + 未模拟的原生方法只进控制台且每个方法只打一次。
    const warnCount = await inFrame('/g-titlebar', `(() => {
      const warns = [];
      const orig = console.warn;
      console.warn = (...args) => { warns.push(args.join(' ')); return orig.apply(console, args); };
      try {
        document.getElementById('native-unknown').click();
        document.getElementById('native-unknown').click();
      } finally { console.warn = orig; }
      return warns.filter(text => text.includes('未模拟的原生方法') && text.includes('get_device_id')).length;
    })()`, 'g-titlebar');
    assert.equal(warnCount, 1, '同一未模拟原生方法只在控制台打一次');
    await selectBoard('g-titlebar');
    if (!await b.query('.canvas-plane[data-mode="edit"]')) await b.click('button[aria-label="属性编辑"]');
    await b.wait('.canvas-plane[data-mode="edit"]');
    const inspectorClutter = await b.evaluate(() => ({
      decision: document.querySelectorAll('[data-testid="safe-area-decision"]').length,
      adapter: document.querySelectorAll('[data-testid="container-adapter"]').length,
      unmocked: document.querySelectorAll('[data-testid="native-unmocked"]').length,
      rewriteStatus: document.querySelectorAll('[data-testid="safe-area-rewrite-status"]').length,
      stackStatus: document.querySelectorAll('[data-testid="stack-status"]').length,
      safeAreaSeg: document.querySelectorAll('[aria-label="安全区"]').length,
      tabDiagnostic: document.querySelectorAll('[data-testid="tab-diagnostic"]').length,
    }));
    assert.deepEqual(inspectorClutter, { decision: 0, adapter: 0, unmocked: 0, rewriteStatus: 0, stackStatus: 0, safeAreaSeg: 0, tabDiagnostic: 0 }, 'App 容器检查器删掉整个安全区区块，且不显示冗余提示文字、tab-diagnostic 与状态行');
    await b.key('v');
    await b.wait('.canvas-plane[data-mode="preview"]');

    // G4b App 容器下所有页面均为全屏容器，桥方法始终返回真实状态栏高度（不返回 0）。
    for (const [id, , label] of [['g-env-app', 'env', '用了 env()'], ['g-bridge-app', 'bridge', '通过桥取状态栏高度'], ['g-ack-app', 'ack', '主动声明']]) {
      await ensureLive(id);
      await layerIs(id, { count: 1, spacer: false, navbar: false, topOverlay: true }, label + '：App 容器保持全屏');
    }
    await ensureLive('g-bridge-app');
    const bridgeSbh = await evalIn(url => url.searchParams.get('b') === 'g-bridge-app', `document.getElementById('nav').dataset.sbh`);
    assert.equal(bridgeSbh, '62', '通过桥拿到的是设备框的真实状态栏高度');

    // G5 全屏形态：第一页本身就带全屏参数（C′ 场景）不留状态栏占位；浏览器模式下的老页面（不配容器）与老画板一致：宿主缩进，不压栈。
    await ensureLive('c-jsbridge');
    assert.equal((await layers('c-jsbridge')).spacer, false);
    assert.equal((await layers('c-jsbridge')).navbar, false);
    await ensureLive('g-browser-old');
    await settled('g-browser-old', { top: true, home: true, h: 874, iframeMatchesScreen: true }, '浏览器模式老页面同样全屏浮盖');
    assert.equal((await layers('g-browser-old')).count, 0, '浏览器模式不压栈、没有标题栏');

    // S3～S16：App 容器始终保持全屏（不退回非全屏、不加占位块），页面自身未留高度时由页面负责。
    await ensureLive('s3-unadapted-nav');
    await layerIs('s3-unadapted-nav', { count: 1, spacer: false, navbar: false, topOverlay: true }, 'S3 App 容器保持全屏、不加占位块');

    await ensureLive('s5-hero-bg');
    await layerIs('s5-hero-bg', { count: 1, spacer: false, navbar: false, topOverlay: true }, 'S5 顶部头图铺满安全区：保持全屏');

    await ensureLive('s6-centered-empty');
    await layerIs('s6-centered-empty', { count: 1, spacer: false, navbar: false, topOverlay: true }, 'S6 居中提示页：保持全屏');

    await ensureLive('s7-spa-pushstate');
    await layerIs('s7-spa-pushstate', { count: 1, spacer: false, topOverlay: true }, 'S7 步1：保持全屏');
    await evalIn(url => url.searchParams.get('b') === 's7-spa-pushstate', `document.getElementById('s7-next').click()`);
    await layerIs('s7-spa-pushstate', { count: 1, spacer: false, topOverlay: true }, 'S7 pushState 到步2：仍保持全屏');
    await evalIn(url => url.searchParams.get('b') === 's7-spa-pushstate', `document.getElementById('s7-back').click()`);
    await layerIs('s7-spa-pushstate', { count: 1, spacer: false, topOverlay: true }, 'S7 back 回步1：保持全屏');

    await ensureLive('s9-late-load');
    await layerIs('s9-late-load', { count: 1, spacer: false, topOverlay: true }, 'S9 晚加载内容：保持全屏');

    await ensureLive('s10-scroll-safe');
    await layerIs('s10-scroll-safe', { count: 1, spacer: false, topOverlay: true }, 'S10 滚动前：保持全屏');
    await evalIn(url => url.searchParams.get('b') === 's10-scroll-safe', `window.scrollTo(0, 120)`);
    await delay(400);
    assert.equal((await layers('s10-scroll-safe')).spacer, false, 'S10 滚动后保持全屏');

    await ensureLive('s11-modal-overlay');
    await layerIs('s11-modal-overlay', { count: 1, spacer: false, topOverlay: true }, 'S11 打开弹窗前：保持全屏');
    await evalIn(url => url.searchParams.get('b') === 's11-modal-overlay', `document.getElementById('open-modal').click()`);
    await delay(400);
    assert.equal((await layers('s11-modal-overlay')).spacer, false, 'S11 打开弹窗后保持全屏');

    await ensureLive('s14-landscape-app');
    await layerIs('s14-landscape-app', { count: 1, spacer: false }, 'S14 横屏手机：保持全屏');
    await ensureLive('s14-tablet-app');
    await layerIs('s14-tablet-app', { count: 1, spacer: false, topOverlay: true }, 'S14 平板：保持全屏');

    await ensureLive('s16-hidden-top');
    await layerIs('s16-hidden-top', { count: 1, spacer: false, topOverlay: true }, 'S16 顶部隐藏元素：保持全屏');

    // Rework #1 回归 1：同源多设备（Phone + iPad）只隔离适配器 container.storage 声明的键，业务键（如 token）保持共享，__miyoo_board 已从地址栏清除。
    await ensureLive('s3-unadapted-nav');
    await evalIn(inBoard('s3-unadapted-nav'), `localStorage.setItem('token', 'shared-token-123')`);
    const phoneS3 = await evalIn(inBoard('s3-unadapted-nav'), `({
      top: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-top').trim(),
      bottom: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-bottom').trim(),
      cache: JSON.parse(localStorage.getItem('statusBarCache') || 'null'),
      token: localStorage.getItem('token'),
      hasBoardParam: new URLSearchParams(location.search).has('__miyoo_board'),
    })`);
    await ensureLive('s14-tablet-app');
    const ipadS14 = await evalIn(inBoard('s14-tablet-app'), `({
      top: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-top').trim(),
      bottom: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-bottom').trim(),
      cache: JSON.parse(localStorage.getItem('statusBarCache') || 'null'),
      token: localStorage.getItem('token'),
      hasBoardParam: new URLSearchParams(location.search).has('__miyoo_board'),
    })`);
    assert.deepEqual(phoneS3, { top: '62px', bottom: '34px', cache: { statusBarHeight: 62, bottomSafeHeight: 34 }, token: 'shared-token-123', hasBoardParam: false }, 'Phone 画板保持 62/34、业务键写入成功且剥离 __miyoo_board');
    assert.deepEqual(ipadS14, { top: '24px', bottom: '20px', cache: { statusBarHeight: 24, bottomSafeHeight: 20 }, token: 'shared-token-123', hasBoardParam: false }, 'iPad 画板读到共享 token，且 statusBarCache 仍为 24/20 不串值');
    // 29 板场景会淘汰非当前 iframe，跨板覆写隔离在下方三板常驻场景验证。
    await evalIn(inBoard('s14-tablet-app'), `window.__oldDocument = true; location.reload()`);
    const ipadAfterReload = await waitFor(async () => {
      const val = await evalIn(inBoard('s14-tablet-app'), `!window.__oldDocument && document.documentElement.hasAttribute('data-miyoo-bridge') ? ({
        top: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-top').trim(),
        bottom: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-bottom').trim(),
        cache: JSON.parse(localStorage.getItem('statusBarCache') || 'null'),
        hasBoardParam: new URLSearchParams(location.search).has('__miyoo_board'),
      }) : null`).catch(() => null);
      return val && val.top === '24px' && val.cache?.statusBarHeight === 24 ? val : false;
    }, 'iPad 画板 reload 后恢复 24/20 身份', 8000);
    assert.deepEqual(ipadAfterReload, { top: '24px', bottom: '20px', cache: { statusBarHeight: 24, bottomSafeHeight: 20 }, hasBoardParam: false });
    await ensureLive('s3-unadapted-nav');
    const phoneAfterIpadReload = await evalIn(inBoard('s3-unadapted-nav'), `JSON.parse(localStorage.getItem('statusBarCache') || 'null')`);
    assert.deepEqual(phoneAfterIpadReload, { statusBarHeight: 62, bottomSafeHeight: 34 }, 'iPad reload 不改写 Phone 缓存');

    // Rework #1 回归 2：同层 pushState 后，返回入口（appShare 29、标题栏返回箭头、history.back）均先消费层内历史再弹栈；67 直接弹栈。
    await ensureLive('g-titlebar');
    await selectBoard('g-titlebar');
    await inFrame('/g-titlebar', `document.getElementById('to-full').click()`, 'g-titlebar');
    await layerIs('g-titlebar', { count: 2 }, '压入全屏第二层');
    await topReady('g-titlebar');
    const pushStep = () => inFrame('/g-fullscreen', `history.pushState({ step: 2 }, '', location.pathname + '?step=2' + location.hash)`);
    const curStep = () => inFrame('/g-fullscreen', `location.search`);
    // 29: 先退回层内历史，再弹栈
    await pushStep();
    assert.match(await curStep(), /step=2/);
    await inFrame('/g-fullscreen', `document.getElementById('back29').click()`);
    await waitFor(async () => !(await curStep().catch(() => '')).includes('step=2'), '29 先退回层内历史', 5000);
    await layerIs('g-titlebar', { count: 2 }, '29 退层内历史后仍停留在第二层');
    await inFrame('/g-fullscreen', `document.getElementById('back29').click()`);
    await layerIs('g-titlebar', { count: 1 }, '29 第二次弹栈回第一层');
    // 标题栏返回箭头: 先退回层内历史，再弹栈
    await inFrame('/g-titlebar', `document.getElementById('to-full').click()`, 'g-titlebar');
    await layerIs('g-titlebar', { count: 2 }, '再次压入全屏第二层（标题返回）');
    await topReady('g-titlebar');
    await pushStep();
    await hostBack('g-titlebar');
    await waitFor(async () => !(await curStep().catch(() => '')).includes('step=2'), '标题返回箭头先退回层内历史', 5000);
    await layerIs('g-titlebar', { count: 2 }, '标题返回箭头退层内历史后仍停留在第二层');
    await hostBack('g-titlebar');
    await layerIs('g-titlebar', { count: 1 }, '标题返回箭头第二次弹栈回第一层');
    // history.back(): 先退回层内历史，再弹栈
    await inFrame('/g-titlebar', `document.getElementById('to-full').click()`, 'g-titlebar');
    await layerIs('g-titlebar', { count: 2 }, '再次压入全屏第二层（history.back）');
    await topReady('g-titlebar');
    await pushStep();
    await inFrame('/g-fullscreen', `history.back()`);
    await waitFor(async () => !(await curStep().catch(() => '')).includes('step=2'), 'history.back 先退回层内历史', 5000);
    await layerIs('g-titlebar', { count: 2 }, 'history.back 退层内历史后仍停留在第二层');
    await inFrame('/g-fullscreen', `history.back()`);
    await layerIs('g-titlebar', { count: 1 }, 'history.back 第二次弹栈回第一层');
    // 67 (close): 直接弹栈，不消费层内历史
    await inFrame('/g-titlebar', `document.getElementById('to-full').click()`, 'g-titlebar');
    await layerIs('g-titlebar', { count: 2 }, '再次压入全屏第二层（67）');
    await topReady('g-titlebar');
    await pushStep();
    await inFrame('/g-fullscreen', `document.getElementById('close67').click()`);
    await layerIs('g-titlebar', { count: 1 }, 'appShare(67) 直接弹出整层');

    // Rework #1 回归 3：设备切换同步更新 env()、桥 get_status_bar_height 与 localStorage。
    await ensureLive('c-jsbridge');
    const switchStatus = await b.evaluate(async slug => {
      const current = await fetch('/' + slug + '/api/canvas').then(r => r.json());
      const response = await fetch('/' + slug + '/api/canvas', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'If-Match': `"${current.etags.canvas}"` },
        body: JSON.stringify({ scene: 'c-jsbridge', changes: { device: 'ipad-air-11' } }),
      });
      return response.status;
    }, app.slug);
    assert.equal(switchStatus, 200, '切换 c-jsbridge 为 iPad 成功');
    const afterSwitch = await waitFor(async () => {
      const val = await evalIn(inBoard('c-jsbridge'), `(async () => {
        const bridgeVal = await new Promise(resolve => window.WebViewJavascriptBridge.callHandler('callFromTDWeb', { param: { id: 'get_status_bar_height' } }, resolve));
        return {
          top: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-top').trim(),
          bottom: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-bottom').trim(),
          cache: JSON.parse(localStorage.getItem('statusBarCache') || 'null'),
          bridge: bridgeVal,
        };
      })()`);
      return val.top === '24px' && val.bridge?.statusBarHeight === 24 && val.cache?.statusBarHeight === 24 ? val : false;
    }, '设备切换后 env()、桥、localStorage 同步更新为 iPad 24/20', 8000);
    assert.deepEqual(afterSwitch, {
      top: '24px',
      bottom: '20px',
      cache: { statusBarHeight: 24, bottomSafeHeight: 20 },
      bridge: { statusBarHeight: 24, bottomSafeHeight: 20 },
    });

    // Rework #2 回归：单页模式 + Tab 在 App 适配器下切换设备，安全区与底边同步更新。
    const tabSwitchStatus = await b.evaluate(async slug => {
      const current = await fetch('/' + slug + '/api/canvas').then(r => r.json());
      const response = await fetch('/' + slug + '/api/canvas', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'If-Match': `"${current.etags.canvas}"` },
        body: JSON.stringify({
          scene: 'c-jsbridge',
          changes: {
            device: 'iphone-16-pro',
            context: {
              navigation: 'single',
              tabBar: { active: 'home', items: [{ id: 'home', label: '首页', icon: 'LayoutGrid' }, { id: 'me', label: '我的', icon: 'User' }] },
            },
          },
        }),
      });
      return response.status;
    }, app.slug);
    assert.equal(tabSwitchStatus, 200, '单页模式 + Tab 切回 iPhone 成功');
    const afterSingleTab = await waitFor(async () => {
      const val = await evalIn(inBoard('c-jsbridge'), `({
        top: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-top').trim(),
        bottom: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-bottom').trim(),
      })`).catch(() => null);
      return val?.top === '62px' && val?.bottom === '34px' ? val : false;
    }, '单页模式 + Tab 切回 iPhone 后安全区更新为 62/34', 8000);
    assert.deepEqual(afterSingleTab, { top: '62px', bottom: '34px' });

    assert.equal(matrixScenes.length, 29);
  });

  // 独立项目，避免受 29 板 maxFrames 淘汰影响。
  // 同源同路径平板/手机/复制画板在同一标签内交错加载后再分别刷新，身份按具体 iframe 保持不串板，且原始查询串逐字保留。
  const r3Project = path.join(tempRoot, 'r3-project');
  const r3Profile = path.join(tempRoot, 'r3-profile');
  const r3Chrome = path.join(tempRoot, 'r3-chrome');
  await Promise.all([mkdir(path.join(r3Project, 'canvas'), { recursive: true }), mkdir(r3Profile, { recursive: true }), mkdir(r3Chrome, { recursive: true })]);
  const appContainer = matrix.profile.services.find(s => s.id === 'app')?.container;
  const r3Path = '/probe?name=a%20b&flag&v=~&term=why?';
  await writeFile(path.join(r3Profile, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: 'r3-rework',
    policy: { liveBudget: { maxFrames: 16 } },
    services: [{ id: 'r3-app', origin: probeOrigin, ...(appContainer && { container: appContainer }) }],
  }));
  await writeFile(path.join(r3Project, 'canvas/canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: '同源同路径刷新隔离',
    scenes: [
      // 仅为宿主 frame-src 登记可跳转的直连来源，放在可视范围外。
      { id: 'outside', title: '外站', device: 'iphone-16-pro', status: 'ready', source: { kind: 'url', url: probeOrigin + '/outside' } },
      { id: 'r3-disabled', title: '同源禁用桥', device: 'iphone-16-pro', status: 'ready', embed: { bridge: false },
        source: { kind: 'url', service: 'r3-app', path: '/disabled' } },
      { id: 'r3-tablet', title: 'R3 同路径平板', device: 'ipad-air-11', status: 'ready', source: { kind: 'url', service: 'r3-app', path: r3Path } },
      { id: 'r3-phone', title: 'R3 同路径手机', context: { navigation: 'single' }, device: 'iphone-16-pro', status: 'ready', source: { kind: 'url', service: 'r3-app', path: r3Path } },
      { id: 'r3-tablet-copy', title: 'R3 复制平板', device: 'ipad-air-11', status: 'ready', source: { kind: 'url', service: 'r3-app', path: r3Path } },
    ],
    defaults: { device: 'phone', theme: 'light' },
  }));
  await writeFile(path.join(r3Project, 'canvas/layout.json'), JSON.stringify({
    schema: 'miyoo/0',
    nodes: {
      'r3-disabled': { x: 2380, y: 450 },
      outside: { x: 20000, y: 0 },
      'r3-tablet': { x: 0, y: 450 },
      'r3-phone': { x: 920, y: 450 },
      'r3-tablet-copy': { x: 1420, y: 450 },
    },
    view: { x: 40, y: 40, zoom: 0.45 },
  }));
  const r3App = await start({ project: r3Project, profile: r3Profile, port: 0 });
  try {
    await withBrowser(r3Chrome, async b => {
      await b.call('Page.enable');
      await b.call('Runtime.enable');
      await b.call('Emulation.setDeviceMetricsOverride', { width: 2400, height: 1500, deviceScaleFactor: 1, mobile: false });
      await b.call('Page.addScriptToEvaluateOnNewDocument', {
        source: `if (window === window.top) localStorage.setItem(${JSON.stringify('miyoo-canvas-view:' + r3App.projectId)}, ${JSON.stringify(JSON.stringify({
          sceneId: ':overview', views: { ':overview': { x: 40, y: 40, zoom: 0.45 } } }))});`,
      });
      await b.call('Page.addScriptToEvaluateOnNewDocument', {
        source: `if (window === top) {
          window.probeScripts = [];
          window.heldRequests = [];
          window.releases = [];
          addEventListener('message', event => {
            const frame = [...document.querySelectorAll('.board-live-frame')].find(f => f.contentWindow === event.source);
            const board = frame?.closest('[data-board]')?.dataset.board;
            if (event.data?.type === 'nested-release' && /^[a-f0-9]{36}$/.test(event.data.nonce)) {
              window.releases.push(board);
            }
            if (event.data?.type === 'board-request' && window.holdBoard && board === window.holdBoard) {
              event.stopImmediatePropagation();
              window.heldRequests.push(event.data);
            }
            if (event.data?.type === 'probe-script') window.probeScripts.push([board, event.data.docSeq]);
            if (board !== 'r3-tablet-copy' || event.origin !== ${JSON.stringify(probeOrigin)}) return;
            if (event.data?.type === 'board-request') window.outsideRequested = true;
            if (event.data?.type === 'outside-result') window.outsideResult = event.data;
          });
        }`,
      });
      await b.call('Network.enable');
      await b.call('Network.setCacheDisabled', { cacheDisabled: false });
      await b.call('Page.navigate', { url: r3App.origin + '/' + r3App.slug + '/' });
      await b.wait('.canvas-plane');

      const ensureProbeReady = id => waitFor(() => b.query(`[data-board="${id}"] iframe[data-miyoo-bridge="ready"]`), id + ' 画板就绪', 15000);
      // 三块画板 URL 完全相同，沿宿主 DOM 找实际 iframe，独立于桥接实现和窗口名称。
      const probeTarget = async boardId => {
        const { root } = await b.call('DOM.getDocument', { depth: 0 });
        const { nodeId } = await b.call('DOM.querySelector', {
          nodeId: root.nodeId, selector: `[data-board="${boardId}"] iframe.board-live-frame`,
        });
        const { node } = await b.call('DOM.describeNode', { nodeId });
        const { targetInfos } = await b.call('Target.getTargets');
        const target = targetInfos.find(t => t.type === 'iframe' && t.targetId === node.frameId);
        assert.ok(target, '未找到 ' + boardId + ' 对应的 iframe target');
        return target.targetId;
      };
      const evalProbeBoard = async (boardId, expression) => {
        const { sessionId } = await b.call('Target.attachToTarget', { targetId: await probeTarget(boardId), flatten: true });
        try {
          const reply = await b.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
          assert.equal(reply.exceptionDetails, undefined, JSON.stringify(reply.exceptionDetails));
          return reply.result.value;
        } finally { await b.call('Target.detachFromTarget', { sessionId }).catch(() => {}); }
      };
      const readProbe = (id, prev = 0) => waitFor(async () => {
        const snap = await evalProbeBoard(id, `({
          cspBypassed: Boolean(window.__cspBypassed), mode: document.compatMode, order: window.__order,
          heights: window.__heights, docSeq: window.__docSeq, name: window.__firstName, bridge: window.__firstBridge,
          script: window.__firstScriptTop, frame: window.__firstFrameTop, search: window.__firstScriptSearch,
          firstCache: JSON.parse(window.__firstScriptCache || 'null')?.statusBarHeight,
          cache: JSON.parse(localStorage.getItem('statusBarCache') || 'null')?.statusBarHeight,
        })`).catch(() => null);
        return snap && snap.docSeq > prev && snap.frame !== undefined && snap.order?.includes('ready') && snap;
      }, id + ' 新文档首帧', 8000);

      // 持续订阅具体 OOPIF 的 CDP 事件。文档提交、请求各跳、真实上游收件、业务脚本分别取证。
      const counts = [];
      const measure = async (label, id, action, hops = ['/probe']) => {
        const before = await readProbe(id);
        const targetId = await probeTarget(id);
        const { sessionId } = await b.call('Target.attachToTarget', { targetId, flatten: true });
        const docs = [], commits = [];
        let policyHeader;
        const offResponse = b.on('Network.responseReceived', event => {
          if (event.type === 'Document' && event.frameId === targetId) {
            policyHeader = Object.entries(event.response.headers).find(([key]) => key.toLowerCase() === 'content-security-policy')?.[1];
          }
        });
        const offRequest = b.on('Network.requestWillBeSent', event => {
          if (event.type === 'Document' && event.frameId === targetId) docs.push(new URL(event.request.url));
        });
        const offCommit = b.on('Page.frameNavigated', ({ frame }) => {
          if (frame.id === targetId) commits.push(frame.url);
        });
        try {
          await b.call('Page.enable', {}, sessionId);
          if (trustedPolicies.has(hops[0])) {
            await b.call('Page.addScriptToEvaluateOnNewDocument', { source: `
              window.__violations = [];
              addEventListener('securitypolicyviolation', event => {
                window.__violations.push([event.effectiveDirective, event.blockedURI, event.sample]);
              });
            ` }, sessionId);
          }
          await b.call('Network.enable', {}, sessionId);
          await b.call('Network.setCacheDisabled', { cacheDisabled: true }, sessionId);
          const start = probeRequests.length;
          const scriptCount = () => b.evaluate(id => window.probeScripts.filter(([board]) => board === id).length, id);
          const scripts = await scriptCount();
          await action();
          const snap = await readProbe(id, before.docSeq);
          await ensureProbeReady(id);
          await delay(150);
          const actual = [commits.length, docs.map(url => url.pathname),
            probeRequests.slice(start).map(r => new URL(r.url, probeOrigin).pathname), await scriptCount() - scripts];
          console.log('实测', label, '文档提交、浏览器文档各跳、上游各跳、业务执行', JSON.stringify(actual));
          assert.equal(snap.mode, 'CSS1Compat', label + ' 保持标准文档模式');
          assert.equal(snap.cspBypassed, false, label + ' CSP 仍生效');
          assert.deepEqual(snap.order, ['first', 'second', 'defer', 'module', 'ready']);
          if (trustedPolicies.has(hops[0])) assert.equal(policyHeader, contentPolicy(hops[0]), '严格 CSP 原文未变');
          for (const doc of docs) assert.equal(doc.searchParams.has('__miyoo_board'), false);
          counts.push({ label, actual, hops });
          return snap;
        } finally {
          offResponse();
          offRequest();
          offCommit();
          await b.call('Target.detachFromTarget', { sessionId }).catch(() => {});
        }
      };
      const menuReload = async id => {
        await b.click(`[data-board="${id}"] .board-title`, 'right');
        const point = await waitFor(() => b.evaluate(() => {
          const item = [...document.querySelectorAll('[role="menuitem"]')].find(el =>
            el.textContent.trim() === '刷新当前画板' && el.getClientRects().length);
          if (!item) return false;
          const rect = item.getBoundingClientRect();
          return [rect.x + rect.width / 2, rect.y + rect.height / 2];
        }), '画板菜单刷新入口');
        await b.clickAt(...point);
      };
      const boards = [['r3-tablet', 24], ['r3-phone', 62], ['r3-tablet-copy', 24]];
      const initial = new Map(), refreshed = new Map();
      for (const [id] of boards) {
        await ensureProbeReady(id);
        initial.set(id, await readProbe(id));
      }
      const disabled = await readProbe('r3-disabled');
      assert.equal(disabled.bridge, 'undefined', '禁用桥的页面不注入 App 容器');
      assert.equal(disabledLoads, 1);
      assert.equal(await b.evaluate(() => [...document.querySelectorAll('iframe')].some(frame =>
        frame.src.includes('__miyoo_board'))), false, '初始业务文档不携带画板参数');
      await evalProbeBoard('r3-phone', "localStorage.setItem('login', 'shared-login')");
      assert.equal(await evalProbeBoard('r3-tablet', "localStorage.getItem('login')"), 'shared-login');
      // 正常缓存下，从真实受管画板插入同源业务子页，再刷新子页。子页不应申请画板身份或等待宿主。
      const parentBefore = await readProbe('r3-phone');
      const nested = [];
      for (const action of ['首次进入', '原地刷新']) {
        await evalProbeBoard('r3-phone', `(() => {
          const prev = document.querySelector('#nested');
          if (prev) { prev.contentWindow.sample = null; prev.contentWindow.location.reload(); return; }
          const frame = document.createElement('iframe');
          frame.id = 'nested'; frame.src = '/nested'; document.body.prepend(frame);
        })()`);
        const sample = await waitFor(() => evalProbeBoard('r3-phone',
          `(() => { const value = document.querySelector('#nested').contentWindow.sample; return value?.frame && value; })()`),
          '同源子页' + action + '首帧', 5000);
        nested.push(sample);
        console.log('实测 同源子页', action, '首脚本/首帧 ms、累计取页数', sample.first, sample.frame, childLoads);
        assert.equal(childLoads, nested.length);
      }
      for (const sample of nested) {
        assert.ok(sample.first < 1000 && sample.frame < 1200, '子页不应等待 1500ms 超时 ' + JSON.stringify(sample));
        assert.equal(sample.waitingScript, false);
        assert.equal(sample.identified, false);
        assert.equal(sample.app, 'undefined');
        assert.equal(sample.login, 'shared-login');
        assert.equal(sample.cache, null);
        assert.equal(sample.top, '0px');
      }
      assert.deepEqual(await readProbe('r3-phone'), parentBefore, '子页加载不改变父画板上下文或重取父页');
      await evalProbeBoard('r3-phone', "document.querySelector('#nested').remove()");
      // 每组在同一轮浏览器任务里启动所有子页，指明唯一 URL，分别核对服务端取页和首脚本执行次数。
      const concurrentResults = [];
      for (const path of ['/nested', '/nested-self']) {
        for (const count of [6, 8]) {
          const name = path.slice(1) + '-' + count;
          const batch = { urls: [], pending: [], released: false };
          batch.release = () => {
            if (batch.released) return;
            batch.released = true;
            batch.peak = batch.pending.length;
            for (const send of batch.pending.splice(0)) send();
          };
          batches.set(name, batch);
          const urls = Array.from({ length: count }, (_, i) => path + '?batch=' + name + '&slot=' + i);
          const deadline = setTimeout(batch.release, 1000);
          try {
            const { samples, runs } = await evalProbeBoard('r3-phone', `(async () => {
              const urls = ${JSON.stringify(urls)};
              window.__batchRuns = [];
              const frames = urls.map((url, index) => {
                const frame = document.createElement('iframe');
                frame.src = url;
                frame.style.cssText = 'position:fixed;top:' + index * 30 + 'px;left:0;width:100px;height:26px';
                return frame;
              });
              try {
                document.body.prepend(...frames);
                const limit = performance.now() + 6500;
                while (!frames.every(f => f.contentWindow.sample?.frame && f.contentDocument.readyState === 'complete')) {
                  if (performance.now() > limit) throw Error('并发子页未完成');
                  await new Promise(resolve => setTimeout(resolve, 20));
                }
                return { samples: frames.map(f => ({ ...f.contentWindow.sample,
                  finalIdentity: !!f.contentDocument.querySelector('script[data-miyoo-board]'),
                  finalApp: typeof f.contentWindow.WebViewJavascriptBridge,
                })), runs: [...window.__batchRuns] };
              } finally {
                frames.forEach(frame => frame.remove());
                delete window.__batchRuns;
              }
            })()`);
            const range = field => {
              const values = samples.map(sample => sample[field]);
              return [Math.min(...values), Math.max(...values)].map(n => Math.round(n * 10) / 10);
            };
            const [earliest, latest] = range('start');
            console.log('实测 子页并发', name, JSON.stringify({
              started: count, peak: batch.peak, spreadMs: Math.round(latest - earliest), requests: batch.urls.length,
              scripts: runs.length, firstMs: range('first'), frameMs: range('frame'),
            }));
            assert.equal(batch.peak, 6, name + ' 上游必须同时收到六个请求');
            assert.ok(latest - earliest < 300, name + ' 所有子页须并发启动');
            assert.deepEqual(batch.urls.sort(), [...urls].sort(), name + ' 每个子页只取一次');
            assert.deepEqual(runs.sort(), urls.map(url => new URL(url, probeOrigin).search).sort(), name + ' 业务首脚本各执行一次');
            for (const sample of samples) {
              assert.deepEqual([sample.identified, sample.app, sample.finalIdentity, sample.finalApp,
                sample.top, sample.login, sample.cache], [false, 'undefined', false, 'undefined', '0px', 'shared-login', null]);
            }
            concurrentResults.push({ name, samples });
          } finally {
            clearTimeout(deadline);
            batch.release();
            batches.delete(name);
          }
        }
      }
      for (const { name, samples } of concurrentResults) {
        assert.ok(samples.every(s => s.first < 1000 && s.frame < 1200), name + ' 不应等待身份超时');
      }
      assert.deepEqual(await readProbe('r3-phone'), parentBefore, '子页并发期间父画板保持不变');
      // 刻意覆写手机和一块平板的适配器缓存，另一块同规格平板不能串值。
      const writeHeight = (id, height) => evalProbeBoard(id,
        `localStorage.setItem('statusBarCache', JSON.stringify({ statusBarHeight: ${height} }))`);
      await writeHeight('r3-phone', 99);
      await writeHeight('r3-tablet', 88);
      assert.equal((await readProbe('r3-phone')).cache, 99);
      assert.equal((await readProbe('r3-tablet')).cache, 88);
      assert.equal((await readProbe('r3-tablet-copy')).cache, 24);
      await evalProbeBoard('r3-phone', "window.name = 'album-navigation'");
      for (const [id] of boards) {
        const menu = id === 'r3-phone';
        refreshed.set(id, await measure(id + (menu ? ' 标题右键刷新' : ' location.reload'), id,
          () => menu ? menuReload(id) : evalProbeBoard(id, 'location.reload()')));
      }
      // 验证持续稳定、跨画板缓存不串，且只执行一次业务脚本。
      await delay(300);
      const final = new Map();
      for (const [id] of boards) final.set(id, await readProbe(id));
      const scripts = await b.evaluate(() => window.probeScripts);
      for (const [id, height] of boards) {
        for (const [stage, snaps] of [['初次', initial], ['刷新', refreshed]]) {
          const snap = snaps.get(id);
          const label = id + stage;
          assert.equal(snap.name, stage === '刷新' && id === 'r3-phone' ? 'album-navigation' : '', label + ' 业务窗口名');
          assert.equal(snap.mode, 'CSS1Compat', label + ' 保持标准文档模式');
          assert.equal(snap.cspBypassed, false, label + ' CSP 仍生效');
          assert.deepEqual(snap.order, ['first', 'second', 'defer', 'module', 'ready'], label + ' 脚本顺序');
          assert.equal(snap.bridge, 'function', label + ' 首个脚本可用 App 桥');
          assert.equal(snap.script, height + 'px', label + ' 首个业务脚本高度');
          assert.equal(snap.frame, height + 'px', label + ' 首帧高度');
          assert.equal(snap.firstCache, height, label + ' 首个业务脚本缓存');
          assert.equal(snap.cache, height, label + ' 缓存');
          assert.ok(snap.search.startsWith(r3Path.slice('/probe'.length) + '&'), label + ' 业务参数逐字保留 ' + snap.search);
          const params = new URLSearchParams(snap.search);
          assert.equal(params.has('__miyoo_board'), false);
          for (const [key, value] of Object.entries({ term: 'why?', client_type: 'ios', version: '3000', navigatorType: '2' })) {
            assert.deepEqual(params.getAll(key), [value], label + ' 独立且唯一的 ' + key);
          }
        }
        assert.deepEqual(final.get(id), refreshed.get(id), id + ' 其他画板刷新后文档和缓存稳定');
        assert.deepEqual(scripts.filter(([board]) => board === id).map(([, seq]) => seq),
          [initial.get(id).docSeq, refreshed.get(id).docSeq], id + ' 每次仅执行一份业务脚本');
      }
      const ordinaryCount = probeRequests.length;
      for (const { url, referer } of probeRequests) {
        assert.ok(url === r3Path || url.startsWith(r3Path + '&'), '上游收到业务参数原文 ' + url);
        assert.doesNotMatch(url + (referer || ''), /__miyoo_board/);
      }
      // 同一来源的三份文档并发刷新，交错返回仍各自绑定。先逐个定位，避免 CDP DOM 节点 ID 失效。
      const sessions = [];
      for (const [id] of boards) {
        const { sessionId } = await b.call('Target.attachToTarget', { targetId: await probeTarget(id), flatten: true });
        sessions.push(sessionId);
        await b.call('Network.enable', {}, sessionId);
        await b.call('Network.setCacheDisabled', { cacheDisabled: true }, sessionId);
      }
      await Promise.all(sessions.map(sessionId =>
        b.call('Runtime.evaluate', { expression: 'location.reload()' }, sessionId)));
      for (const sessionId of sessions) await b.call('Target.detachFromTarget', { sessionId });
      for (const [id, height] of boards) {
        const snap = await readProbe(id, refreshed.get(id).docSeq);
        assert.deepEqual([snap.script, snap.frame, snap.firstCache], [height + 'px', height + 'px', height]);
        assert.equal(await evalProbeBoard(id, "localStorage.getItem('login')"), 'shared-login');
        await ensureProbeReady(id);
      }
      assert.equal(probeRequests.length, ordinaryCount + 3, '并发刷新每板只请求一次');
      const bindCount = () => b.networkRequests.filter(url => url === r3App.origin + '/' + r3App.slug + '/api/frame-context').length;
      const bound = bindCount();
      const releases = await b.evaluate(() => window.releases);
      assert.deepEqual(releases, Array(2 + 6 + 8 + 6 + 8).fill('r3-phone'), '同源子页经实际父桥放行');
      assert.equal(bound - releases.length, 10, '三板初次、交错刷新、并发刷新确认上下文，另一次放行无桥文档');
      await evalProbeBoard('r3-tablet-copy', `location.replace(${JSON.stringify(probeOrigin + '/outside')})`);
      const outside = await waitFor(() => b.evaluate(() => window.outsideRequested && window.outsideResult),
        '外站首脚本读取窗口名并尝试索取身份', 5000);
      assert.equal(outside.firstName, '', '跨源首脚本不能读到画板标识');
      assert.deepEqual(outside.replies, [], '外站即使在原 iframe 内也不能索取身份');
      assert.equal(bindCount(), bound, '宿主不为外站确认身份');
      const phone = 'r3-phone';
      const named = await measure('手机业务刷新', phone, () => evalProbeBoard(phone, 'location.reload()'));
      assert.deepEqual([named.name, named.script, named.frame, named.firstCache], ['album-navigation', '62px', '62px', 62]);
      const go = path => evalProbeBoard(phone, `location.assign(${JSON.stringify(path)})`);
      // 独立验证 TT 强制模式、禁止全部策略、仅允许业务策略，监听器必须在代理引导脚本之前安装。
      const strictResults = [];
      for (const [path, policy] of trustedPolicies) {
        const snap = await measure(path, phone, () => go(path), [path]);
        // 空白子页继承父页的 Trusted Types。不能向其动态写入 script.src。
        await evalProbeBoard(phone, `(() => {
          const frame = document.createElement('iframe');
          document.body.append(frame);
          frame.contentDocument.addEventListener('securitypolicyviolation', event => {
            window.__violations.push([event.effectiveDirective, event.blockedURI, event.sample]);
          });
        })()`);
        if (path === '/tt-self') {
          const before = childLoads;
          await evalProbeBoard(phone, `(() => {
            const frame = document.createElement('iframe');
            frame.id = 'external-child'; frame.src = '/nested-self'; document.body.prepend(frame);
          })()`);
          const child = await waitFor(() => evalProbeBoard(phone, `(() => {
            const value = document.getElementById('external-child').contentWindow.sample;
            return value?.frame && value;
          })()`), '严格策略同源外部脚本子页', 5000);
          console.log('实测 仅允许同源外部脚本的子页首脚本和首帧 ms', child.first, child.frame);
          assert.equal(childLoads - before, 1);
          assert.ok(child.first < 1000 && child.frame < 1200);
          assert.deepEqual([child.app, child.identified, child.top, child.cache], ['undefined', false, '0px', null]);
        }
        await delay(80);
        const security = await evalProbeBoard(phone, `({
          violations: window.__violations, noDefault: window.trustedTypes.defaultPolicy === null,
        })`);
        const result = { script: snap.script, frame: snap.frame, bridge: snap.bridge, heights: snap.heights, ...security };
        console.log('实测', policy, result);
        strictResults.push([policy, result]);
      }
      for (const [policy, result] of strictResults) {
        assert.deepEqual(result, {
          script: '62px', frame: '62px', bridge: 'function', heights: { script: 62, frame: 62 },
          violations: [], noDefault: true,
        }, policy);
      }
      const next = await measure('同源整页跳转', phone, () => go('/next?term=why?'), ['/next']);
      assert.equal(next.script, '62px');
      const redirected = await measure('真实 302', phone, () => go('/redirect'), ['/redirect', '/next']);
      assert.equal(redirected.frame, '62px');
      assert.equal(redirected.search, '?term=why?&client_type=ios&version=3000&navigatorType=2');
      await b.evaluate(id => { window.holdBoard = id; }, phone);
      const degraded = await measure('宿主无回应', phone, () => evalProbeBoard(phone, 'location.reload()'), ['/next']);
      assert.equal(degraded.bridge, 'undefined');
      assert.equal(degraded.name, 'album-navigation');
      assert.equal(await b.evaluate(() => window.heldRequests.length), 1);
      // 宿主未确认时取消文档，再在同一 iframe 内启动新的原生导航。
      const beforeCancel = probeRequests.length;
      await evalProbeBoard(phone, 'location.reload()');
      await waitFor(() => b.evaluate(() => window.heldRequests.length === 2), '收到待取消文档的请求');
      await b.evaluate(() => { window.holdBoard = null; });
      await go('/probe?term=why?');
      const recovered = await readProbe(phone, degraded.docSeq);
      assert.deepEqual([recovered.script, recovered.frame, recovered.firstCache], ['62px', '62px', 62]);
      assert.equal(recovered.docSeq, beforeCancel + 2);
      assert.equal(await b.evaluate(seq => window.probeScripts.some(([, n]) => n === seq), beforeCancel + 1), false);
      await ensureProbeReady(phone);
      for (const { label, actual, hops } of counts) {
        assert.deepEqual(actual, [1, hops, hops, 1], label + ' 单文档单执行且无额外请求');
      }
      assert.equal(ordinaryCount, 6, '三板初次加载再各刷新一次共六次请求');
      for (const req of probeRequests) assert.doesNotMatch(req.url + (req.referer ?? ''), /__miyoo_board|__miyoo\//);
      const direct = await evalProbeBoard(phone, "location.origin + '/probe?term=why?'");
      const prev = probeRequests.length;
      await b.call('Page.navigate', { url: direct });
      await b.wait('#probe');
      assert.equal(probeRequests.length, prev + 1);
      assert.deepEqual(await b.evaluate(() => [
        window.__firstScriptSearch, window.__firstBridge, Boolean(document.querySelector('[data-miyoo-frame]')),
      ]), ['?term=why?', 'undefined', false], '顶层直开不等待宿主或注入 App');
    });
  } finally {
    await r3App.close();
  }
  console.log('实测 安全区场景矩阵（A～F、底部横条、横屏左右、平板、PC、App 容器 + JSBridge、SPA 与整页跳转的往返、同源同路径多画板刷新隔离、跨源身份保护、业务窗口名和原始查询串、严格 Trusted Types、单次文档导航与上游请求计数）通过');
} finally {
  await app.close();
  await up.close();
  probeServer.closeAllConnections?.();
  probeServer.close();
  await removeTempDir(tempRoot);
}
