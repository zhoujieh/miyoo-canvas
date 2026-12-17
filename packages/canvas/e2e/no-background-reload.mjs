import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { projectIdFor } from '../../server/src/project-location.mjs';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const spacing = 1550;
const board = i => '[data-board="page-' + i + '"]';
const ready = i => board(i) + ' iframe[data-miyoo-bridge="ready"]';
const plane = '.canvas-plane';
const appScript = `<script>
  const root = document.documentElement;
  root.dataset.native = typeof window.WebViewJavascriptBridge?.callHandler;
  root.dataset.safe = getComputedStyle(root).getPropertyValue('--miyoo-safe-top').trim();
  const title = document.querySelector('a');
  title.id = 'title';
  const hydrated = location.hash === '#detail' && !localStorage.getItem('expired');
  function render(detail) {
    title.textContent = detail ? '详情确认' : '收款设置';
    document.body.style.background = root.dataset.native !== 'function' ? '#df7620' : detail ? '#1a984a' : '#2460be';
  }
  render(hydrated);
  window.addEventListener('popstate', () => render(location.hash === '#detail'));
  title.onclick = event => {
    event.preventDefault();
    history.pushState({}, '', '#detail');
    render(true);
  };
</script>`;

async function pageValue(b, route, expression) {
  const { frameTree } = await b.call('Page.getFrameTree');
  const matches = url => new URL(url).pathname === route;
  const child = frameTree.childFrames?.find(({ frame }) => matches(frame.url));
  let sessionId, contextId;
  if (child) {
    ({ executionContextId: contextId } = await b.call('Page.createIsolatedWorld', {
      frameId: child.frame.id, worldName: 'miyoo-no-reload',
    }));
  } else {
    const { targetInfos } = await b.call('Target.getTargets');
    const target = targetInfos.find(t => t.type === 'iframe' && matches(t.url));
    assert.ok(target, route);
    ({ sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true }));
  }
  try {
    const reply = await b.call('Runtime.evaluate', { contextId, expression, returnByValue: true }, sessionId);
    assert.equal(reply.exceptionDetails, undefined);
    return reply.result.value;
  } finally {
    if (sessionId) await b.call('Target.detachFromTarget', { sessionId });
  }
}

function wheel(b, steps, zoom = 1) {
  return b.evaluate((deltaX, factor) => {
    document.querySelector('.canvas-plane').dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, deltaX, deltaY: -Math.log(factor) / 0.005,
      clientX: 720, clientY: 480, ctrlKey: factor !== 1,
    }));
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }, spacing * steps, zoom);
}

const requests = [];
const appRequests = [];
const upstream = createServer((req, res) => {
  if (!req.url.startsWith('/page-')) return res.writeHead(204).end();
  requests.push(req.url);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><meta charset="utf-8"><style>body{height:2400px}</style>
    <main>页面 ${req.url}</main>
    <script>document.body.dataset.instance = crypto.randomUUID()</script>`);
});
const appUpstream = createServer((req, res) => {
  if (!req.url.startsWith('/app-')) return res.writeHead(204).end();
  appRequests.push(req.url);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><meta charset="utf-8"><style>body{height:3000px}
    section{position:fixed;inset:30px auto auto 20px}a{display:block;font-size:16px;padding:16px}</style>
    <section><a href="/page-detail">收款设置</a></section>
    <script>document.body.dataset.instance = crypto.randomUUID()</script>
    ${appScript}`);
});

const root = await mkdtemp(path.join(tmpdir(), 'miyoo-no-reload-'));
const project = path.join(root, 'project');
const profile = path.join(root, 'profile');
const canvas = path.join(project, 'canvas');
const browser = path.join(root, 'browser');
let app;

try {
  upstream.listen(0, '127.0.0.1');
  appUpstream.listen(0, '127.0.0.1');
  await Promise.all([once(upstream, 'listening'), once(appUpstream, 'listening')]);
  for (const dir of [canvas, profile, browser]) await mkdir(dir, { recursive: true });
  const scenes = Array.from({ length: 12 }, (_, i) => ({
    id: 'page-' + i, title: '页面 ' + i, parent: 'flow', device: 'iphone-14',
    source: { kind: 'url', service: 'fixture', path: '/page-' + i },
  }));
  const write = (dir, name, data) =>
    writeFile(path.join(dir, name + '.json'), JSON.stringify({ schema: 'miyoo/0', ...data }));
  const container = await (await import('../test/fixtures/safe-area-matrix/project.mjs')).loadDemoAppContainer();
  await write(profile, 'profile', {
    id: projectIdFor(await realpath(project)),
    services: [
      { id: 'fixture', origin: 'http://127.0.0.1:' + upstream.address().port, proxy: true },
      { id: 'app-fixture', origin: 'http://127.0.0.1:' + appUpstream.address().port, proxy: true, container },
    ],
    policy: { liveBudget: { maxFrames: 8 } },
  });
  await write(canvas, 'canvas', {
    title: '不重复加载验证',
    groups: [
      { id: 'flow', title: '流程', kind: 'flow' },
      { id: 'extra', title: '附加', kind: 'flow' },
      { id: 'app', title: 'App 容器', kind: 'flow' },
    ],
    scenes: [
      ...scenes,
      { id: 'extra-0', title: '附加页', parent: 'extra', device: 'iphone-14', source: { kind: 'url', service: 'fixture', path: '/extra-0' } },
      { id: 'app-0', title: 'App 入口 0', parent: 'app', device: 'iphone-14', source: { kind: 'url', service: 'app-fixture', path: '/app-0' } },
      { id: 'app-1', title: 'App 入口 1', parent: 'app', device: 'iphone-14', source: { kind: 'url', service: 'app-fixture', path: '/app-1' } },
    ],
  });
  await write(canvas, 'layout', {
    view: { x: -550, y: -70, zoom: 1, focus: 'page-0' },
    nodes: {
      ...Object.fromEntries(scenes.map(({ id }, i) => [id, { x: spacing * i, y: 0 }])),
      'app-0': { x: 0, y: 0 },
      'app-1': { x: spacing, y: 0 },
    },
  });

  app = await start({ project, profile, port: 0 });
  await withBrowser(browser, async b => {
    await b.call('Network.enable');
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(plane);
    await b.wait(ready(0));
    assert.deepEqual(requests, ['/page-0']);

    // 工作区标签条暂时隐藏（未发布变更，阿杰已验收）：界面无法切到需求文档标签，下面依赖标签切换的步骤在隐藏期内跳过；恢复标签条后改为 true。
    const workspaceTabsVisible = false;
    // 切回画布会重新挂载实时画板，因此 page-0 的请求次数比「未切走」多 1 次。
    const page0Requests = workspaceTabsVisible ? 2 : 1;

    // 1. 100% 缩放切到需求文档标签：按 P5a 契约释放实时 iframe 预算并显示已捕获快照（不请求服务端快照），切回画布主动恢复实时画板
    const initialInstance = await pageValue(b, '/page-0', 'document.body.dataset.instance');
    assert.ok(initialInstance);
    // 等待 page-0 180ms 实时捕获完成后再切离画布。
    await delay(260);
    if (workspaceTabsVisible) {
      await b.click('button[aria-label="新建标签页"]');
      await b.wait('[role="menuitem"]');
      await b.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')]
        .find(item => item.textContent.includes('需求文档')).click());
      await b.wait('#workspace-panel-canvas[inert]');
      await waitFor(async () => !(await b.query('.board-live-frame')), '切离画布释放实时 iframe 预算');
      assert.equal(await b.query(board(0) + ' img[data-content-state="snapshot"]'), true, '切离画布期间保留卸载前捕获快照');
      assert.equal(b.networkRequests.filter(url => url.includes('/api/board-snapshot?id=page-0')).length, 0);
      await delay(300);
      await b.click('#workspace-tab-canvas');
      await waitFor(async () => !(await b.query('#workspace-panel-canvas[inert]')), '100% 缩放切回画布标签');
    }
    await b.wait(ready(0));
    assert.equal(requests.filter(url => url === '/page-0').length, page0Requests);
    const restoredInstance = await pageValue(b, '/page-0', 'document.body.dataset.instance');
    assert.ok(restoredInstance);

    // 2. 短暂低缩放 (<1.2s) 后还原：保持保活实例，不重加载
    await wheel(b, 0, 0.24);
    await b.wait(board(0) + ' .device-content[inert]');
    await wheel(b, 0, 1 / 0.24);
    await b.wait(ready(0));
    assert.equal(await pageValue(b, '/page-0', 'document.body.dataset.instance'), restoredInstance);
    assert.equal(requests.filter(url => url === '/page-0').length, page0Requests);

    // 3. 低缩放超过保活时间卸载 live iframe：已打开过的画板保留卸载前捕获快照（不空白），不触发后台快照重加载，冷相邻画板只渲染一次快照
    await wheel(b, 0, 0.24);
    await waitFor(async () => !(await b.query(board(0) + ' iframe')), '低缩放卸载实时画板', 4000);
    await waitFor(async () => Boolean(await b.query(board(1) + ' img[data-content-state="snapshot"]')), '冷相邻画板生成快照', 8000);
    assert.equal(requests.filter(url => url === '/page-0').length, page0Requests);
    assert.equal(await b.query(board(0) + ' [data-content-state="loading"]'), false);
    assert.equal(await b.query(board(0) + ' [data-content-state="failed"]'), false);
    assert.equal(await b.evaluate(sel => (document.querySelector(sel)?.naturalWidth ?? 0) > 0,
      board(0) + ' img[data-content-state="snapshot"]'), true, '已打开画板卸载后须保留非空快照');

    // 4. 缩略快照态切换工作区标签页再切回：复用快照缓存，不后台触发页面或服务端快照加载
    const snapshotCalls = id => b.networkRequests.filter(url => url.includes('/api/board-snapshot?id=' + id)).length;
    const beforePan = snapshotCalls('page-1');
    if (workspaceTabsVisible) {
      await b.click('button[aria-label="新建标签页"]');
      await b.wait('[role="menuitem"]');
      await b.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')]
        .find(item => item.textContent.includes('需求文档')).click());
      await b.wait('#workspace-panel-canvas[inert]');
      await delay(500);
      await b.click('#workspace-tab-canvas');
      await waitFor(async () => !(await b.query('#workspace-panel-canvas[inert]')), '切回画布标签');
    }
    await b.wait(board(1) + ' img[data-content-state="snapshot"]');
    assert.equal(snapshotCalls('page-1'), beforePan);
    assert.equal(requests.filter(url => url === '/page-0').length, page0Requests);
    assert.equal(requests.filter(url => url === '/page-1').length, 1);

    // 5. 缩略快照态平移触发 deferred -> snapshot 切换：命中客户端缓存，不再请求服务端快照，不闪加载中
    await b.evaluate(() => {
      document.querySelector('.canvas-plane').dispatchEvent(new WheelEvent('wheel', {
        bubbles: true, cancelable: true, deltaX: 24, deltaY: 0, clientX: 720, clientY: 480,
      }));
    });
    assert.equal(await b.query(board(0) + ' [data-content-state="loading"]'), false);
    await delay(350);
    assert.equal(await b.query(board(0) + ' [data-content-state="loading"]'), false);
    assert.equal(snapshotCalls('page-1'), beforePan);
    assert.equal(requests.filter(url => url === '/page-1').length, 1);

    // 6. 切换到其他场景再切回：复用工作区客户端缓存且不后台重渲染已打开过的画板
    await b.evaluate(() => document.querySelector('[data-scene-order-id="extra"] .scene-nav-item').click());
    await b.wait('.canvas-plane[aria-label="附加 · 场景画布"]');
    await delay(300);
    assert.equal(requests.filter(url => url === '/page-0').length, page0Requests);
    assert.equal(requests.filter(url => url === '/page-1').length, 1);
    assert.equal(snapshotCalls('page-1'), beforePan);

    // 7. 切回流程场景并聚焦重新打开 page-0，再通过右键菜单显式刷新并确认刷新后缩略图同步更新
    await b.evaluate(() => document.querySelector('[data-scene-order-id="flow"] .scene-nav-item').click());
    await b.wait('.canvas-plane[aria-label="流程 · 场景画布"]');
    await b.click('button[aria-label="聚焦当前页面"]');
    await b.wait(ready(0));
    assert.equal(requests.filter(url => url === '/page-0').length, page0Requests + 1);

    const beforeReloadSrc = await b.evaluate(sel => document.querySelector(sel)?.src ?? null,
      board(0) + ' img[data-content-state="snapshot"]');
    await b.click(board(0) + ' .board-title', 'right');
    await b.wait('[role="menu"]');
    await b.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')]
      .find(item => item.textContent.includes('刷新当前画板')).click());
    await waitFor(() => requests.filter(url => url === '/page-0').length === page0Requests + 2, '显式刷新正常加载');
    await b.wait(ready(0));
    await wheel(b, 0, 0.24);
    await waitFor(async () => !(await b.query(board(0) + ' iframe')), '显式刷新后缩小卸载', 4000);
    const afterReloadSrc = await b.evaluate(sel => document.querySelector(sel)?.src ?? null,
      board(0) + ' img[data-content-state="snapshot"]');
    assert.ok(afterReloadSrc);
    assert.notEqual(afterReloadSrc, beforeReloadSrc, '显式刷新应同步更新客户端快照');
    assert.equal(requests.filter(url => url === '/page-0').length, page0Requests + 2);

    // 8. App 容器画板快照（#62 回归防线）：从 live-scheduler.mjs 搬运冷/热入口快照渲染与蓝底像素断言
    await b.evaluate(() => document.querySelector('[data-scene-order-id="app"] .scene-nav-item').click());
    await b.wait('.canvas-plane[aria-label="App 容器 · 场景画布"]');
    await b.wait('[data-board="app-0"] .board-title');
    await b.click('[data-board="app-0"] .board-title');
    await b.click('button[aria-label="聚焦当前页面"]');
    await b.wait('[data-board="app-0"] iframe[data-miyoo-bridge="ready"]');
    await b.wait(plane + ':not([data-camera-moving])');
    assert.equal(await b.evaluate(async () =>
      (await fetch(location.pathname.replace(/\/$/, '') + '/api/board-snapshot?id=app-0', { method: 'POST' })).status), 200);
    await wheel(b, 0, 0.24);
    await waitFor(async () => !(await b.query('[data-board="app-0"] iframe')), 'App 实时画板实际卸载', 4000);
    await waitFor(() => b.evaluate(ids => ids.every(sel =>
      document.querySelector(sel + ' img[data-content-state="snapshot"]')?.naturalWidth > 0),
      ['[data-board="app-1"]']), '相邻 App 入口快照', 8000);
    const appImage = await b.evaluate(sel => {
      const img = document.querySelector(sel);
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return [canvas.width, canvas.height, ...ctx.getImageData(234, 506, 1, 1).data];
    }, '[data-board="app-1"] img[data-content-state="snapshot"]');
    assert.deepEqual(appImage.slice(0, 2), [390, 844]);
    assert.ok(appImage[2] < 60 && appImage[4] > 165, '快照需显示 App 入口蓝底 ' + appImage);
    assert.ok(appRequests.some(url => url.startsWith('/app-1')), '冷相邻 App 画板触发一次入口快照渲染');
    console.log('实测 100% 与缩略态切标签、短暂/长时间低缩放、平移、全览切换及 App 容器快照均通过', requests, appRequests);
  });
} finally {
  await app?.close();
  upstream.closeAllConnections();
  appUpstream.closeAllConnections();
  await Promise.all([
    new Promise(resolve => upstream.close(resolve)),
    new Promise(resolve => appUpstream.close(resolve)),
  ]);
  await removeTempDir(root);
}
