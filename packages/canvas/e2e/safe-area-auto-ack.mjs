import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { start } from '../../server/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

// 真实页面不会主动调用 __miyooSafeAreaAck：它们用 env(safe-area-inset-*) 给自己的导航栏留位。
// 页面桥要自动识别「已接管」，避免宿主缩进一次、页面再缩进一次（同一条边占位两次）；
// 同时手机 / 平板隐藏桌面原生滚动条并改用虚拟滚动条，PC 保持原生。
const plane = '.canvas-plane';
const board = id => `[data-board="${id}"]`;
const content = id => board(id) + ' .device-content';
const frame = id => content(id) + ' iframe';
const tall = '<div style="height:2400px;background:linear-gradient(#fff,#ddd)">长内容</div>';
const head = '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">';

const pages = {
  // 样式表里的 env()：导航栏已渲染 → 接管顶部。
  '/env-style': `<!doctype html><html><head>${head}<style>body{margin:0}.nav{height:44px;padding-top:env(safe-area-inset-top,0px);background:#ededed}</style></head><body><div class="nav" id="nav">导航</div>${tall}</body></html>`,
  // 与 React 一致：运行时写 element.style，且由脚本异步渲染 → 同样要被识别。
  '/env-inline': `<!doctype html><html><head>${head}<style>body{margin:0}</style></head><body><div id="root"></div>${tall}<script>
    setTimeout(() => {
      const nav = document.createElement('div');
      nav.id = 'nav'; nav.textContent = '导航'; nav.style.height = '44px'; nav.style.paddingTop = 'env(safe-area-inset-top, 0px)';
      document.getElementById('root').appendChild(nav);
    }, 300);
  </script></body></html>`,
  // env() 规则只命中未渲染（display:none）的元素 → 不算接管，宿主仍缩进兜底。
  '/env-hidden': `<!doctype html><html><head>${head}<style>body{margin:0}.dlg{display:none;padding-bottom:env(safe-area-inset-bottom)}</style></head><body><div class="dlg">弹窗</div>${tall}</body></html>`,
  // 同内容的别名路由：不同画板用不同路由，便于按路径定位各自的 iframe。
  get '/env-tablet'() { return pages['/env-style']; },
  get '/plain-pc'() { return pages['/plain']; },
  // 完全没用安全区的老页面。
  '/plain': `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}</style></head><body>${tall}</body></html>`,
  // 内层滚动容器。
  '/inner': `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}#box{position:absolute;left:20px;top:100px;width:300px;height:300px;overflow:auto;background:#eee}</style></head><body><div id="box"><div style="height:1200px">内层长内容</div></div></body></html>`,
};

const upstream = http.createServer((request, response) => {
  const { pathname } = new URL(request.url, 'http://localhost');
  if (pathname === '/favicon.ico') return response.writeHead(204).end();
  if (!Object.hasOwn(pages, pathname)) return response.writeHead(404).end('not found');
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(pages[pathname]);
});

const tempRoot = await mkdtemp(path.join(tmpdir(), 'miyoo-autoack-'));
const project = path.join(tempRoot, 'project');
const profileDir = path.join(tempRoot, 'profile');
const chromeDir = path.join(tempRoot, 'chrome');
await Promise.all([mkdir(path.join(project, 'canvas'), { recursive: true }), mkdir(profileDir, { recursive: true }), mkdir(chromeDir, { recursive: true })]);

let app;
try {
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const origin = 'http://127.0.0.1:' + upstream.address().port;
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0', id: 'autoack-test', policy: { liveBudget: { maxFrames: 16 } },
    services: [{ id: 'app-web', origin }],
  }, null, 2));
  const scene = (id, device, route) => ({ id, title: id, device, status: 'ready', source: { kind: 'url', service: 'app-web', path: route } });
  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify({
    schema: 'miyoo/0', title: '自动接管安全区',
    scenes: [
      scene('b-style', 'iphone-16-pro', '/env-style'),
      scene('b-inline', 'iphone-16-pro', '/env-inline'),
      scene('b-hidden', 'iphone-16-pro', '/env-hidden'),
      scene('b-plain', 'iphone-16-pro', '/plain'),
      scene('b-tablet', 'ipad-air-11', '/env-tablet'),
      scene('b-pc', 'desktop', '/plain-pc'),
      scene('b-inner', 'iphone-16-pro', '/inner'),
    ],
    defaults: { device: 'phone', theme: 'light' },
  }, null, 2));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({
    schema: 'miyoo/0',
    nodes: {
      'b-style': { x: 0, y: 0 }, 'b-inline': { x: 440, y: 0 }, 'b-hidden': { x: 880, y: 0 }, 'b-plain': { x: 1320, y: 0 },
      'b-tablet': { x: 1760, y: 0 }, 'b-pc': { x: 0, y: 1000 }, 'b-inner': { x: 1600, y: 1000 },
    },
    view: { x: 280, y: 40, zoom: 0.4 },
  }, null, 2));

  app = await start({ project, profile: profileDir, port: 0 });

  await withBrowser(chromeDir, async b => {
    await b.call('Page.enable');
    await b.call('Runtime.enable');
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1120, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.addScriptToEvaluateOnNewDocument', {
      source: `if (window === window.top) {
        localStorage.setItem(${JSON.stringify('miyoo-canvas-view:' + app.projectId)}, ${JSON.stringify(JSON.stringify({
          sceneId: ':overview', views: { ':overview': { x: 280, y: 40, zoom: 0.4 } },
        }))});
      }`,
    });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(plane);

    const ensureLive = async id => {
      if (await b.query(frame(id) + '[data-miyoo-bridge="ready"]')) return;
      await b.evaluate(boardId => document.querySelector(`[data-board="${boardId}"] .board-title`)?.click(), id);
      await waitFor(() => b.query(frame(id) + '[data-miyoo-bridge="ready"]'), id + ' bridge ready', 8000);
    };
    // 代理页面与画布跨站，iframe 是独立的 CDP target。
    const evalFrame = async (route, expression) => {
      const { targetInfos } = await b.call('Target.getTargets');
      const target = targetInfos.find(info => info.type === 'iframe' && new URL(info.url).pathname === route);
      assert.ok(target, '找不到 iframe target：' + route);
      const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      try {
        const reply = await b.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
        assert.equal(reply.exceptionDetails, undefined, JSON.stringify(reply.exceptionDetails));
        return reply.result.value;
      } finally {
        await b.call('Target.detachFromTarget', { sessionId });
      }
    };
    const shell = id => b.evaluate(selector => {
      const root = document.querySelector(selector);
      return {
        contentHeight: root.querySelector('.device-content').offsetHeight,
        statusOverlay: root.querySelector('.device-status')?.hasAttribute('data-overlay') ?? null,
        homeOverlay: root.querySelector('.device-home')?.hasAttribute('data-overlay') ?? null,
      };
    }, board(id));

    // iPhone 16 Pro：全屏 402×874，安全区 62 / 34。
    // 1. 样式表 env() 且导航栏已渲染：顶部被接管，内容区只缩进底部一次；页面自己的内边距是 62px，宿主不再重复缩进。
    await ensureLive('b-style');
    await waitFor(async () => (await shell('b-style')).statusOverlay === true, '样式表 env() 页面被识别为接管顶部');
    const style = await shell('b-style');
    assert.equal(style.contentHeight, 874, '页面声明了 viewport-fit=cover：顶部（env 已渲染）与底部都由页面接管，内容区铺满');
    assert.equal(style.homeOverlay, true, '底部横条改为叠加层，页面背景铺到底');
    const styleProbe = await evalFrame('/env-style', `({ pad: getComputedStyle(document.getElementById('nav')).paddingTop, top: document.getElementById('nav').getBoundingClientRect().top })`);
    assert.deepEqual(styleProbe, { pad: '62px', top: 0 }, '页面自己按 62px 缩进，导航栏紧贴内容区顶部');

    // 2. React 式运行时内联样式、延后渲染：同样要识别。
    await ensureLive('b-inline');
    await waitFor(async () => (await shell('b-inline')).statusOverlay === true, '运行时内联 env() 页面被识别为接管顶部');
    assert.equal((await shell('b-inline')).contentHeight, 874);

    // 3. env() 只命中未渲染元素：顶部不算接管，宿主缩进兜底；页面声明了 cover，底部仍由页面接管。
    await ensureLive('b-hidden');
    await delay(1500);
    const hidden = await shell('b-hidden');
    assert.equal(hidden.statusOverlay, false);
    assert.equal(hidden.contentHeight, 874 - 62);
    assert.equal(hidden.homeOverlay, true);

    // 4. 没声明 cover 且没用安全区的老页面：上下都保持宿主缩进（与改动前一致）。
    await ensureLive('b-plain');
    await delay(1500);
    const plain = await shell('b-plain');
    assert.equal(plain.statusOverlay, false);
    assert.equal(plain.contentHeight, 874 - 62 - 34);
    console.log('实测 自动接管：样式表与运行时内联 env() 识别为接管，未渲染 / 未使用的页面保持宿主缩进');

    // 5. 手机：原生滚动条隐藏（视口宽度等于文档宽度），虚拟滚动条随滚动出现并渐隐。
    await ensureLive('b-plain');
    const widths = await evalFrame('/plain', `({ inner: window.innerWidth, client: document.documentElement.clientWidth })`);
    assert.equal(widths.inner, widths.client, '手机画板不占用原生滚动条宽度');
    const thumbState = () => evalFrame('/plain', `(() => {
      const thumb = document.querySelector('miyoo-virtual-scrollbar')?.shadowRoot?.firstElementChild;
      return thumb && { opacity: thumb.style.opacity, transform: thumb.style.transform, height: parseFloat(thumb.style.height) };
    })()`);
    await evalFrame('/plain', `window.scrollTo(0, 300)`);
    const shown = await waitFor(async () => { const s = await thumbState(); return s?.opacity === '1' && s; }, '虚拟滚动条随滚动出现');
    assert.match(shown.transform, /translate\(\d+px,\s*[\d.]+px\)/);
    assert.ok(shown.height >= 24 && shown.height < 700, '滑块长度与可视比例相关：' + shown.height);
    const first = Number(/,\s*([\d.]+)px/.exec(shown.transform)[1]);
    await evalFrame('/plain', `window.scrollTo(0, 900)`);
    const moved = await waitFor(async () => { const s = await thumbState(); return s?.opacity === '1' && Number(/,\s*([\d.]+)px/.exec(s.transform)[1]) > first && s; }, '滚得更远滑块下移');
    assert.ok(moved);
    await waitFor(async () => (await thumbState())?.opacity === '0', '停止滚动后渐隐', 3000);
    const pointer = await evalFrame('/plain', `getComputedStyle(document.querySelector('miyoo-virtual-scrollbar')).pointerEvents`);
    assert.equal(pointer, 'none', '虚拟滚动条不拦截指针');

    // 6. 内层滚动容器：滑块贴容器右缘，位置落在容器范围内。
    await ensureLive('b-inner');
    await evalFrame('/inner', `document.getElementById('box').scrollTop = 450`);
    const inner = await waitFor(async () => {
      const state = await evalFrame('/inner', `(() => {
        const thumb = document.querySelector('miyoo-virtual-scrollbar')?.shadowRoot?.firstElementChild;
        return thumb && { opacity: thumb.style.opacity, transform: thumb.style.transform, height: parseFloat(thumb.style.height) };
      })()`);
      return state?.opacity === '1' && state;
    }, '内层滚动容器也显示虚拟滚动条');
    const [, innerX, innerY] = /translate\((\d+)px,\s*([\d.]+)px\)/.exec(inner.transform);
    assert.equal(Number(innerX), 20 + 300 - 5, '滑块贴容器右缘');
    assert.ok(Number(innerY) >= 100 && Number(innerY) + inner.height <= 400, '滑块落在容器范围内：' + inner.transform);

    // 7. 平板同样处理（并接管顶部）；PC 保持原生滚动条，没有虚拟滚动条。
    await ensureLive('b-tablet');
    await waitFor(async () => (await shell('b-tablet')).statusOverlay === true, '平板同样识别接管');
    const tabletWidths = await evalFrame('/env-tablet', `({ inner: window.innerWidth, client: document.documentElement.clientWidth })`);
    assert.equal(tabletWidths.inner, tabletWidths.client, '平板画板同样隐藏原生滚动条');
    await ensureLive('b-pc');
    const pc = await evalFrame('/plain-pc', `({
      hasVirtual: Boolean(document.querySelector('miyoo-virtual-scrollbar')),
      sheets: document.adoptedStyleSheets.length,
      style: Boolean(document.getElementById('miyoo-scrollbar-style')),
    })`);
    assert.deepEqual(pc, { hasVirtual: false, sheets: 0, style: false }, 'PC 画板保留原生滚动条');
    console.log('实测 手机画板隐藏原生滚动条并显示虚拟滚动条，滚动时出现、停止后渐隐');
  });
  console.log('实测 自动接管安全区与虚拟滚动条 E2E 通过');
} finally {
  await app?.close();
  upstream.close();
  await removeTempDir(tempRoot);
}
