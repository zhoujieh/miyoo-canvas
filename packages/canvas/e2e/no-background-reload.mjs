import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { start } from '../../server/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const spacing = 1550;
const board = i => '[data-board="page-' + i + '"]';
const ready = i => board(i) + ' iframe[data-miyoo-bridge="ready"]';
const plane = '.canvas-plane';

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
const upstream = createServer((req, res) => {
  if (!req.url.startsWith('/page-')) return res.writeHead(204).end();
  requests.push(req.url);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><meta charset="utf-8"><style>body{height:2400px}</style>
    <main>页面 ${req.url}</main>
    <script>document.body.dataset.instance = crypto.randomUUID()</script>`);
});

const root = await mkdtemp(path.join(tmpdir(), 'miyoo-no-reload-'));
const project = path.join(root, 'project');
const profile = path.join(root, 'profile');
const canvas = path.join(project, 'canvas');
const browser = path.join(root, 'browser');
let app;

try {
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  for (const dir of [canvas, profile, browser]) await mkdir(dir, { recursive: true });
  const scenes = Array.from({ length: 12 }, (_, i) => ({
    id: 'page-' + i, title: '页面 ' + i, parent: 'flow', device: 'iphone-14',
    source: { kind: 'url', service: 'fixture', path: '/page-' + i },
  }));
  const write = (dir, name, data) =>
    writeFile(path.join(dir, name + '.json'), JSON.stringify({ schema: 'miyoo/0', ...data }));
  await write(profile, 'profile', {
    id: 'no-reload-test',
    services: [{ id: 'fixture', origin: 'http://127.0.0.1:' + upstream.address().port, proxy: true }],
    policy: { liveBudget: { maxFrames: 8 } },
  });
  await write(canvas, 'canvas', {
    title: '不重复加载验证',
    groups: [
      { id: 'flow', title: '流程', kind: 'flow' },
      { id: 'extra', title: '附加', kind: 'flow' },
    ],
    scenes: [
      ...scenes,
      { id: 'extra-0', title: '附加页', parent: 'extra', device: 'iphone-14', source: { kind: 'url', service: 'fixture', path: '/extra-0' } },
    ],
  });
  await write(canvas, 'layout', {
    view: { x: -550, y: -70, zoom: 1, focus: 'page-0' },
    nodes: Object.fromEntries(scenes.map(({ id }, i) => [id, { x: spacing * i, y: 0 }])),
  });

  app = await start({ project, profile, port: 0 });
  await withBrowser(browser, async b => {
    await b.call('Network.enable');
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(plane);
    await b.wait(ready(0));
    assert.deepEqual(requests, ['/page-0']);

    // 1. 100% 缩放切到需求文档标签：按 P5a 契约释放实时 iframe 预算并显示已捕获快照（不请求服务端快照），切回画布主动恢复实时画板
    const initialInstance = await pageValue(b, '/page-0', 'document.body.dataset.instance');
    assert.ok(initialInstance);
    // 等待 page-0 180ms 实时捕获完成后再切离画布。
    await delay(260);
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
    await b.wait(ready(0));
    assert.equal(requests.filter(url => url === '/page-0').length, 2);
    const restoredInstance = await pageValue(b, '/page-0', 'document.body.dataset.instance');
    assert.ok(restoredInstance);

    // 2. 短暂低缩放 (<1.2s) 后还原：保持保活实例，不重加载
    await wheel(b, 0, 0.24);
    await b.wait(board(0) + ' .device-content[inert]');
    await wheel(b, 0, 1 / 0.24);
    await b.wait(ready(0));
    assert.equal(await pageValue(b, '/page-0', 'document.body.dataset.instance'), restoredInstance);
    assert.equal(requests.filter(url => url === '/page-0').length, 2);

    // 3. 低缩放超过保活时间卸载 live iframe：已打开过的画板保留卸载前捕获快照（不空白），不触发后台快照重加载，冷相邻画板只渲染一次快照
    await wheel(b, 0, 0.24);
    await waitFor(async () => !(await b.query(board(0) + ' iframe')), '低缩放卸载实时画板', 4000);
    await waitFor(async () => Boolean(await b.query(board(1) + ' img[data-content-state="snapshot"]')), '冷相邻画板生成快照', 8000);
    assert.equal(requests.filter(url => url === '/page-0').length, 2);
    assert.equal(await b.query(board(0) + ' [data-content-state="loading"]'), false);
    assert.equal(await b.query(board(0) + ' [data-content-state="failed"]'), false);
    assert.equal(await b.evaluate(sel => (document.querySelector(sel)?.naturalWidth ?? 0) > 0,
      board(0) + ' img[data-content-state="snapshot"]'), true, '已打开画板卸载后须保留非空快照');

    // 4. 缩略快照态切换工作区标签页再切回：复用快照缓存，不后台触发页面或服务端快照加载
    const snapshotCalls = id => b.networkRequests.filter(url => url.includes('/api/board-snapshot?id=' + id)).length;
    const beforePan = snapshotCalls('page-1');
    await b.click('button[aria-label="新建标签页"]');
    await b.wait('[role="menuitem"]');
    await b.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')]
      .find(item => item.textContent.includes('需求文档')).click());
    await b.wait('#workspace-panel-canvas[inert]');
    await delay(500);
    await b.click('#workspace-tab-canvas');
    await waitFor(async () => !(await b.query('#workspace-panel-canvas[inert]')), '切回画布标签');
    await b.wait(board(1) + ' img[data-content-state="snapshot"]');
    assert.equal(snapshotCalls('page-1'), beforePan);
    assert.equal(requests.filter(url => url === '/page-0').length, 2);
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
    assert.equal(requests.filter(url => url === '/page-0').length, 2);
    assert.equal(requests.filter(url => url === '/page-1').length, 1);
    assert.equal(snapshotCalls('page-1'), beforePan);

    // 7. 切回流程场景并聚焦重新打开 page-0，再通过右键菜单显式刷新并确认刷新后缩略图同步更新
    await b.evaluate(() => document.querySelector('[data-scene-order-id="flow"] .scene-nav-item').click());
    await b.wait('.canvas-plane[aria-label="流程 · 场景画布"]');
    await b.click('button[aria-label="聚焦当前页面"]');
    await b.wait(ready(0));
    assert.equal(requests.filter(url => url === '/page-0').length, 3);

    const beforeReloadSrc = await b.evaluate(sel => document.querySelector(sel)?.src ?? null,
      board(0) + ' img[data-content-state="snapshot"]');
    await b.click(board(0) + ' .board-title', 'right');
    await b.wait('[role="menu"]');
    await b.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')]
      .find(item => item.textContent.includes('刷新当前画板')).click());
    await waitFor(() => requests.filter(url => url === '/page-0').length === 4, '显式刷新正常加载');
    await b.wait(ready(0));
    await wheel(b, 0, 0.24);
    await waitFor(async () => !(await b.query(board(0) + ' iframe')), '显式刷新后缩小卸载', 4000);
    const afterReloadSrc = await b.evaluate(sel => document.querySelector(sel)?.src ?? null,
      board(0) + ' img[data-content-state="snapshot"]');
    assert.ok(afterReloadSrc);
    assert.notEqual(afterReloadSrc, beforeReloadSrc, '显式刷新应同步更新客户端快照');
    assert.equal(requests.filter(url => url === '/page-0').length, 4);
    console.log('实测 100% 与缩略态切标签、短暂/长时间低缩放、平移、全览切换均不后台重复加载，放大与显式刷新次数一致', requests);
  });
} finally {
  await app?.close();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  await removeTempDir(root);
}
