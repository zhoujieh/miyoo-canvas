import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { projectIdFor } from '../../server/src/project-location.mjs';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const baseline = process.argv.find(arg => arg.startsWith('--baseline='))?.slice(11);
if (baseline) assert.match(baseline, /^[a-f0-9]{7,40}$/);
const spacing = 1550;
const board = i => '[data-board="page-' + i + '"]';
const ready = i => board(i) + ' iframe[data-miyoo-bridge="ready"]';
const plane = '.canvas-plane';

function rssMiB() {
  const rows = execFileSync('ps', ['-axo', 'pid,ppid,rss'], { encoding: 'utf8' })
    .trim().split('\n').slice(1).map(line => line.trim().split(/\s+/).map(Number));
  const ids = new Set([process.pid]);
  let size;
  do {
    size = ids.size;
    for (const [pid, parent] of rows) if (ids.has(parent)) ids.add(pid);
  } while (size !== ids.size);
  return Math.round(rows.reduce((sum, [pid, , rss]) => sum + (pid !== process.pid && ids.has(pid) ? rss : 0), 0) / 1024);
}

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

async function fixture(heavy, maxFrames, check, stack = false, appMode = false) {
  const requests = [];
  const upstream = createServer((req, res) => {
    if (!req.url.startsWith('/page-')) return res.writeHead(204).end();
    requests.push(req.url);
    if (appMode && req.url.startsWith('/page-missing')) return res.writeHead(404).end('不存在');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><style>body{height:3000px}
      section{position:fixed;inset:30px auto auto 20px}a{display:block;font-size:16px;padding:16px}
      article{padding:8px;border:1px solid gray;box-shadow:0 2px 6px #3333}</style>
      <section><a href="/page-detail">收款设置</a><input><details><summary>展开</summary>内容</details>
      <dialog>弹窗</dialog></section>${heavy ? '<article>商品详情<strong>价格</strong></article>'.repeat(1800) : ''}
      <script>document.body.dataset.instance = crypto.randomUUID()</script>
      ${appMode ? appScript : ''}`);
  });
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-live-'));
  const project = path.join(root, 'project'), profile = path.join(root, 'profile');
  const canvas = path.join(project, 'canvas'), browser = path.join(root, 'browser');
  let app;
  try {
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    for (const dir of [canvas, profile, browser]) await mkdir(dir, { recursive: true });
    const scenes = Array.from({ length: 100 }, (_, i) => ({
      id: 'page-' + i, title: '页面 ' + i, parent: 'flow', device: 'iphone-14',
      source: { kind: 'url', service: 'fixture', path: '/page-' + i },
      ...(stack && !i && { context: { host: 'app-ios', navigation: 'stack' } }),
    }));
    const write = (dir, name, data) => writeFile(path.join(dir, name + '.json'), JSON.stringify({ schema: 'miyoo/0', ...data }));
    const container = appMode && await (await import('../../../examples/safe-area-matrix/project.mjs')).loadDemoAppContainer();
    await write(profile, 'profile', { id: projectIdFor(await realpath(project)),
      services: [{ id: 'fixture', origin: 'http://127.0.0.1:' + upstream.address().port, proxy: true,
        ...(appMode && { container }) }],
      policy: { liveBudget: { maxFrames } } });
    const groups = [{ id: 'flow', title: '流程', kind: 'flow' }];
    if (check === move) {
      groups.push({ id: 'other', title: '另一场景', kind: 'flow' });
      scenes.push({ id: 'empty', title: '未接入', parent: 'other', source: { kind: 'pending', reason: '切换场景' } });
    }
    await write(canvas, 'canvas', { title: '保活验证', groups, scenes });
    await write(canvas, 'layout', { view: { x: -550, y: -70, zoom: 1, focus: 'page-0' },
      nodes: Object.fromEntries(scenes.map(({ id }, i) => [id, { x: spacing * i, y: 0 }])) });
    app = await start({ project, profile, port: 0 });
    await withBrowser(browser, async b => {
      if (baseline || process.argv.includes('--perf')) {
        // 同时替换脚本与样式，避免将候选版的离屏裁剪用于基线。
        const bundles = new Map();
        for (const ext of ['js', 'css']) {
          const file = 'workspace.' + ext;
          const bytes = baseline
            ? execFileSync('git', ['show', baseline + ':packages/canvas/dist/' + file], { maxBuffer: 10 * 1024 * 1024 })
            : await readFile(new URL('../dist/' + file, import.meta.url));
          bundles.set('/ui/' + file, { body: bytes.toString('base64'), type: ext === 'js' ? 'application/javascript' : 'text/css' });
        }
        b.on('Fetch.requestPaused', ({ requestId, request }) => {
          const { body, type } = bundles.get(new URL(request.url).pathname);
          return b.call('Fetch.fulfillRequest', {
            requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: type }], body,
          });
        });
        await b.call('Fetch.enable', { patterns: [...bundles.keys()].map(file => ({ urlPattern: '*' + file })) });
      }
      await b.call('Network.enable');
      await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
      await b.wait(plane);
      await b.wait(ready(0));
      await b.focus(plane);
      if (await b.query(plane + ':not([data-mode="preview"])')) await b.key('v');
      await b.wait(plane + '[data-mode="preview"]');
      assert.equal(await b.evaluate(async () => (await (await fetch('/api/status')).json()).boardCount), scenes.length);
      await check(b, requests, project);
    });
  } finally {
    await app?.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    await removeTempDir(root);
  }
}

function wheel(b, steps, zoom = 1) {
  return b.evaluate((deltaX, factor) => {
    if (window.samples) {
      window.samples.page += Math.sign(deltaX);
      window.samples.stop++;
      window.samples.phase = '平移';
    }
    document.querySelector('.canvas-plane').dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, deltaX, deltaY: -Math.log(factor) / 0.005,
      clientX: 720, clientY: 480, ctrlKey: factor !== 1,
    }));
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }, spacing * steps, zoom);
}

async function benchmark(heavy) {
  await fixture(heavy, 8, async (b, requests) => {
    await b.evaluate(() => {
      window.samples = { stop: 1, page: 0, phase: '初始', peak: 0, frames: [], seen: new Set(), instances: new WeakSet() };
      let previous;
      requestAnimationFrame(function tick(now) {
        const samples = window.samples;
        if (previous) {
          const delta = now - previous;
          samples.frames.push(delta);
          if (delta > (samples.longest?.ms ?? 0)) {
            samples.longest = { ms: delta, stop: samples.stop, page: samples.page, phase: samples.phase, atMs: Math.round(previous) };
          }
        }
        previous = now;
        samples.peak = Math.max(samples.peak, document.querySelectorAll('iframe').length);
        requestAnimationFrame(tick);
      });
    });
    const memory = [], returns = [];
    let from = 0, hits = 0;
    const route = [0, 1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 1, 0, 1, 0, 1, 0];
    for (const i of route) {
      const startTime = performance.now();
      if (i !== from) await wheel(b, i - from);
      await b.evaluate(sel => {
        window.samples.phase = '选中至就绪';
        document.querySelector(sel + ' .board-title').click();
      }, board(i));
      await b.wait(ready(i) + '[data-interactive="true"]');
      const hit = await b.evaluate((sel, i) => {
        const frame = document.querySelector(sel), rect = frame.getBoundingClientRect();
        if (rect.left < 0 || rect.right > innerWidth || frame.closest('[inert]')) throw Error('目标未进入视野');
        window.samples.phase = '就绪后';
        const { seen, instances } = window.samples;
        const hit = seen.has(i) ? instances.has(frame) : undefined;
        seen.add(i);
        instances.add(frame);
        return hit;
      }, ready(i), i);
      if (hit !== undefined) returns.push(performance.now() - startTime);
      if (hit) hits++;
      from = i;
      await delay(220);
      memory.push(rssMiB());
    }
    const result = await b.evaluate(() => {
      const { peak, frames, seen } = window.samples;
      frames.sort((a, b) => a - b);
      return { peak, longest: window.samples.longest, visits: seen.size, p95Ms: frames[Math.floor(frames.length * 0.95)], maxMs: frames.at(-1) };
    });
    returns.sort((a, b) => a - b);
    console.log(JSON.stringify({ baseline, heavy, ...result, requests: requests.length, hits,
      returns: returns.length, medianReturnMs: Math.round(returns[Math.floor(returns.length / 2)]), peakRSSMiB: Math.max(...memory) }));
    assert.ok(memory.every(mib => mib > 0));
    assert.equal(result.visits, 7);
    assert.equal(new Set(requests).size, 7);
    assert.ok(result.peak <= 8);
    assert.equal(returns.length, 10);
    if (!baseline) {
      assert.equal(hits, 10);
      assert.equal(requests.length, 7);
    }
  });
}

async function pageValue(b, route, expression, frameId) {
  const { frameTree } = await b.call('Page.getFrameTree');
  const matches = (id, url) => frameId ? id === frameId : new URL(url).pathname === route;
  const child = frameTree.childFrames?.find(({ frame }) => matches(frame.id, frame.url));
  let sessionId, contextId;
  if (child) {
    ({ executionContextId: contextId } = await b.call('Page.createIsolatedWorld', {
      frameId: child.frame.id, worldName: 'miyoo-live',
    }));
  } else {
    const { targetInfos } = await b.call('Target.getTargets');
    const target = targetInfos.find(t => t.type === 'iframe' && matches(t.targetId, t.url));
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

async function selectTitle(b, top, detail) {
  await b.focus(plane);
  if (!await b.query(plane + '[data-mode="edit"]')) await b.click('button[aria-label="属性编辑"]');
  await b.wait(plane + '[data-mode="edit"]');
  await waitFor(() => detail("document.documentElement.dataset.miyooCanvasTool === 'edit'"), '编辑工具就绪');
  const [x, y] = await waitFor(() => b.evaluate(sel => {
    const iframe = document.querySelector(sel);
    const rect = iframe.getBoundingClientRect();
    const x = rect.x + 55, y = rect.y + 52;
    return document.elementFromPoint(x, y) === iframe && [x, y];
  }, top), '标题坐标命中目标 iframe');
  await b.clickAt(x, y);
  await b.wait('[data-testid="selected-element"]');
}

async function editTitle(b, top, detail, size = 22, blue = false) {
  await selectTitle(b, top, detail);
  const section = '.canvas-inspector-section[aria-label="排版"] .ui-section-header[aria-expanded="false"]';
  if (await b.query(section)) await b.click(section);
  const field = await waitFor(() => b.evaluate(() => {
    const input = [...document.querySelectorAll('input')].find(node =>
      [...node.labels ?? []].some(label => label.textContent.trim() === '字号'));
    return input?.id && '#' + CSS.escape(input.id);
  }), '字号输入框');
  await b.fill(field, String(size));
  await b.key('Enter');
  await waitFor(async () => await detail("getComputedStyle(document.querySelector('a')).fontSize") === size + 'px', '样式草稿');
  if (blue) {
    const fill = '.canvas-inspector-section[aria-label="填充"] .ui-section-header[aria-expanded="false"]';
    if (await b.query(fill)) await b.click(fill);
    const color = 'input[data-style-property="color"]';
    await b.wait(color);
    await b.fill(color, 'blue');
    await b.key('Enter');
    await waitFor(() => detail("document.querySelector('a').style.color === 'blue'"), '入口蓝色草稿');
  }
  await b.focus(plane);
  await b.key('v');
  await b.wait(plane + '[data-mode="preview"]');
}

async function compare(b, requests) {
  const top = board(0) + ' [data-stack-layer="1"][data-stack-top="true"] iframe';
  await b.wait(ready(0) + '[data-interactive="true"]');
  await pageValue(b, '/page-0', "document.querySelector('a').click()");
  await b.wait(top + '[data-miyoo-bridge="ready"]');
  const detail = expression => pageValue(b, '/page-detail', expression);
  await delay(450);
  await detail(`scrollTo(0, 340); document.querySelector('input').value = '待提交';
    document.querySelector('details').open = true; document.querySelector('dialog').show()`);
  await editTitle(b, top, detail);
  const read = () => detail(`[document.body.dataset.instance, scrollY, document.querySelector('input').value,
    document.querySelector('details').open, document.querySelector('dialog').open,
    getComputedStyle(document.querySelector('a')).fontSize]`);
  const initial = await read();
  assert.deepEqual(initial.slice(1), [340, '待提交', true, true, '22px']);
  const listenerCount = async () => {
    const { result } = await b.call('Runtime.evaluate', { expression: 'window' });
    const { listeners } = await b.call('DOMDebugger.getEventListeners', { objectId: result.objectId });
    await b.call('Runtime.releaseObject', { objectId: result.objectId });
    return listeners.filter(item => item.type === 'message').length;
  };
  let second, count;
  for (let i = 0; i < 3; i++) {
    await detail("document.querySelector('input').focus()");
    await wheel(b, 1);
    await b.wait(ready(1));
    assert.ok(await b.evaluate(sel => {
      const frame = document.querySelector(sel);
      return frame.getBoundingClientRect().right < 0 && frame.closest('[inert]') &&
        frame.dataset.interactive === 'false' && frame !== document.activeElement;
    }, top));
    assert.deepEqual(await b.evaluate(sel => {
      const warm = document.querySelector(sel);
      const empty = document.querySelectorAll('.react-flow__node-board:empty');
      return [getComputedStyle(warm).contentVisibility, empty.length > 0,
        [...empty].every(node => !node.getClientRects().length)];
    }, board(0)), ['hidden', true, true], '离屏保留实例，空节点不参与布局');
    await b.click(board(1) + ' .board-title');
    await b.wait(ready(1) + '[data-interactive="true"]');
    const other = await pageValue(b, '/page-1', "[document.body.dataset.instance,getComputedStyle(document.querySelector('a')).fontSize]");
    second ??= other;
    assert.deepEqual(other, second);
    assert.equal(other[1], '16px');
    await wheel(b, -1);
    await b.click(board(0) + ' .board-title');
    await b.wait(top + '[data-interactive="true"]');
    assert.deepEqual(await read(), initial);
    count ??= await listenerCount();
    assert.equal(await listenerCount(), count, '往返后消息监听数量稳定');
  }
  for (let i = 0; i < 3; i++) {
    await wheel(b, 0, 0.24);
    await b.wait(board(0) + ' .device-content[inert]');
    await wheel(b, 0, 1 / 0.24);
    await b.wait(top + '[data-interactive="true"]');
  }
  assert.deepEqual(await read(), initial);
  assert.deepEqual(requests, ['/page-0', '/page-detail', '/page-1']);
  await b.click(board(0) + ' .board-title', 'right');
  await b.wait('[role="menu"]');
  await b.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')]
    .find(item => item.textContent.includes('刷新当前画板')).click());
  await waitFor(() => requests.length === 4, '显式刷新发出请求');
  assert.equal(requests.at(-1), '/page-detail');
  await b.wait(top + '[data-miyoo-bridge="ready"]');
  console.log('实测 二层页面三次对照、滚动、弹窗、输入、样式草稿、焦点隔离、缩放越界与显式刷新通过');
}

async function evict(b, requests) {
  await pageValue(b, '/page-0', "scrollTo(0, 420); document.querySelector('input').value = '临时输入'");
  await delay(150);
  await wheel(b, 1);
  await b.wait(ready(1));
  assert.equal(await b.query(ready(0)), false);
  await wheel(b, -1);
  await b.wait(ready(0));
  await waitFor(async () => await pageValue(b, '/page-0', 'scrollY') === 420, '回收后同路由滚动恢复');
  assert.equal(await pageValue(b, '/page-0', "document.querySelector('input').value"), '');
  assert.deepEqual(requests, ['/page-0', '/page-1', '/page-0']);
  console.log('实测 单板预算回收后恢复滚动，不保存业务输入');
}

async function move(b, requests) {
  // 预先生成唯一缓存，统计途经请求时单独排除这次明示的测试准备。
  assert.equal(await b.evaluate(async () =>
    (await fetch(location.pathname.replace(/\/$/, '') + '/api/board-snapshot?id=page-11', { method: 'POST' })).status), 200);
  assert.deepEqual(requests, ['/page-0', '/page-11']);
  for (let i = 0; i < 16; i++) await wheel(b, 1);
  for (let i = 0; i < 4; i++) await wheel(b, -1);
  await b.wait(ready(12));
  const preloads = () => b.networkRequests.filter(url => url.includes('cached=1')).map(url => new URL(url).searchParams.get('id'));
  await waitFor(() => preloads().length, '反向预读');
  assert.deepEqual(preloads(), ['page-11']);
  assert.deepEqual(requests, ['/page-0', '/page-11', '/page-12']);
  const preview = board(11) + ' img[data-content-state="snapshot"]';
  await b.wait(preview);
  const blob = await b.evaluate(sel => document.querySelector(sel).src, preview);
  await wheel(b, -1);
  assert.equal(await b.evaluate(sel => document.querySelector(sel)?.src, preview), blob, '预读快照用于移动过渡');
  await b.evaluate(() => document.querySelector('[data-scene-order-id="other"] .scene-nav-item').click());
  await b.wait('.canvas-plane[aria-label="另一场景 · 场景画布"]');
  await delay(400);
  assert.equal(await b.query('.canvas-plane iframe'), false);
  assert.deepEqual(requests, ['/page-0', '/page-11', '/page-12'], '切场景取消过期挂载');
  console.log('实测 快速平移和反向无途经请求，新方向预读命中快照，切场景取消过期任务');
}

async function recoverDetail(b, requests) {
  const detail = expr => pageValue(b, '/page-0', expr);
  const info = () => detail(`[location.hash, document.documentElement.dataset.native,
    document.documentElement.dataset.safe, document.querySelector('#title').textContent,
    getComputedStyle(document.querySelector('#title')).fontSize]`);
  const entry = ['', 'function', '47px', '收款设置', '16px'];
  const edited = ['#detail', 'function', '47px', '详情确认', '22px'];
  const instance = () => detail('document.body.dataset.instance');
  const root = board(0);
  await b.wait(ready(0) + '[data-interactive="true"]');
  const first = await instance();
  assert.deepEqual(await info(), entry);
  await detail("document.querySelector('#title').click(); scrollTo(0,340)");
  await waitFor(async () => (await info())[0] === '#detail', '同层 pushState');
  await delay(150);
  const top = ready(0);
  await editTitle(b, top, detail);
  await b.wait(plane + '[data-mode="preview"]');
  assert.deepEqual(await info(), edited);
  await wheel(b, 0, 0.24);
  await b.wait(root + ' .device-content[inert]');
  await wheel(b, 0, 1 / 0.24);
  await b.wait(ready(0) + '[data-interactive="true"]');
  assert.equal(await instance(), first);
  assert.equal(requests.length, 1);

  const evict = async () => {
    await wheel(b, 1);
    await b.wait(ready(1));
    assert.equal(await b.query(root + ' iframe'), false);
    assert.equal(await pageValue(b, '/page-1', "getComputedStyle(document.querySelector('a')).fontSize"), '16px');
    await wheel(b, -1);
    await b.wait(ready(0));
  };
  // 低缩放停留到实例被回收。分别在无入口缓存和已预热入口缓存下验证。
  for (const hot of [false, true]) {
    const before = await instance();
    if (hot) assert.equal(await b.evaluate(async () =>
      (await fetch(location.pathname.replace(/\/$/, '') + '/api/board-snapshot?id=page-0', { method: 'POST' })).status), 200);
    const n = requests.length;
    await wheel(b, 0, 0.24);
    await waitFor(async () => !(await b.query(root + ' iframe')), '实际卸载', 4000);
    await waitFor(() => b.evaluate(ids => ids.every(sel =>
      document.querySelector(sel + ' img[data-content-state="snapshot"]')?.naturalWidth > 0),
      [board(1), board(2)]), '相邻 App 入口快照', 8000);
    const image = await b.evaluate(sel => {
      const img = document.querySelector(sel);
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return [canvas.width, canvas.height, ...ctx.getImageData(234, 506, 1, 1).data];
    }, board(1) + ' img[data-content-state="snapshot"]');
    assert.deepEqual(image.slice(0, 2), [390, 844]);
    assert.ok(image[2] < 60 && image[4] > 165, '快照需显示 App 入口蓝底 ' + image);
    assert.deepEqual(await b.evaluate(sel => {
      const content = document.querySelector(sel + ' .device-content');
      return [content.offsetWidth, content.offsetHeight, Boolean(content.querySelector('img'))];
    }, root), [390, 844, false], '不以不匹配的入口缓存覆盖 App 详情');
    const neighbors = hot ? [] : ['/page-1', '/page-2'];
    assert.deepEqual(requests.slice(n).sort(), neighbors, '仅冷缓存时相邻两块生成入口图');
    await wheel(b, 0, 1 / 0.24);
    await b.wait(ready(0));
    await waitFor(async () => (await info()).at(-1) === '22px', '恢复详情草稿');
    assert.notEqual(await instance(), before);
    assert.deepEqual(await info(), edited);
    assert.equal(await detail('scrollY'), 340);
    assert.equal(requests.length, n + neighbors.length + 1);
  }
  await evict();
  await waitFor(async () => (await info()).at(-1) === '22px', '单席淘汰后恢复');
  assert.deepEqual(await info(), edited);
  await b.click(root + ' [data-testid="board-title-back"]');
  await waitFor(async () => (await info().catch(() => null))?.[0] === '', '回到本层入口');
  await b.wait(ready(0));
  assert.deepEqual(await info(), entry);
  await detail("document.querySelector('#title').click(); localStorage.setItem('expired','1')");
  await delay(180);
  await evict();
  await waitFor(async () => (await info().catch(() => null))?.[0] === '', '同名选择器与实际文案不符时安全回退');
  await b.wait(ready(0));
  assert.equal((await info())[3], '收款设置');
  assert.equal((await info())[4], '16px', '同地址落回入口且选择器复用时不重放详情草稿');
  await detail("history.pushState({},'', '/page-missing')");
  await delay(180);
  await evict();
  assert.deepEqual(await info(), entry, '失效路由回退');
  await detail("history.pushState({},'', '/page-unsafe?access_token=fixture')");
  await delay(180);
  await evict();
  assert.deepEqual(await info(), entry);
  assert.ok(requests.every(path => !path.includes('/page-unsafe')), '疑似凭据路由不用于重建');
  console.log('实测 App 同层详情保活、单席与缩放回收、冷/热缓存隔离、草稿与返回入口通过');
}

async function draftHistory(b, detailFirst, project) {
  const current = expression => pageValue(b, '/page-0', expression);
  const title = ready(0);
  const size = () => current("getComputedStyle(document.querySelector('#title')).fontSize");
  const expectSize = px => waitFor(async () => await size() === px + 'px', '预览字号 ' + px);
  const go = async detail => {
    if (await current("location.hash === '#detail'") !== detail) {
      await current(detail ? "document.querySelector('#title').click()" : 'history.back()');
      await waitFor(async () => await current("location.hash === '#detail'") === detail, '进入目标路由');
      await delay(200);
    }
  };
  const edit = async detail => {
    await go(detail);
    await expectSize(16);
    await editTitle(b, title, current, detail ? 22 : 24);
    await b.wait(plane + '[data-mode="preview"]');
  };
  const checkExport = async (firstOnly = false) => {
    const trigger = '[data-testid="change-sheet-trigger"]';
    const sheet = '#unified-change-sheet-popover';
    if (!await b.query(sheet)) await b.click(trigger);
    await b.wait(sheet + ' [data-change-item-id^="style:"]');
    const count = firstOnly ? 1 : 2;
    await waitFor(async () => (await b.evaluate(sel => document.querySelectorAll(sel).length,
      sheet + ' [data-change-item-id^="style:"]')) === count, '修改单条目数 ' + count);
    const items = await waitFor(async () => {
      const data = JSON.parse(await readFile(path.join(project, 'canvas', 'changes.json'), 'utf8'));
      const list = data.items.filter(item => item.kind === 'style' && item.status === 'pending');
      return list.length === count && list;
    }, '修改单持久化 ' + count + ' 项');
    const rows = items.map(item => ({
      key: 'style:' + item.sceneId + '::' + item.selector + '::' + item.prop,
      route: item.route, before: item.before, after: item.after,
    }));
    const entry = await current('location.pathname + location.search');
    const key = 'style:page-0::#title::fontSize';
    const expected = [
      { key, route: entry, before: '16px', after: '24px' },
      { key, route: entry + '#detail', before: '16px', after: '22px' },
    ].filter(row => !firstOnly || row.route.endsWith('#detail') === detailFirst);
    assert.deepEqual(rows.toSorted((a, b) => a.route.length - b.route.length), expected);
    const sidebar = await b.evaluate(sel => [...document.querySelectorAll(sel + ' .change-sheet-scene-header')]
      .map(node => node.dataset.sceneRoute || '').sort(), sheet);
    assert.deepEqual(sidebar, expected.map(row => row.route), '修改单按路由各保留一条');
    const duplicateKeys = b.consoleIssues.filter(issue => /same key|unique.*key/i.test(issue.text));
    assert.deepEqual(duplicateKeys, []);
    console.log('实测 路由归属', JSON.stringify({ detailFirst, firstOnly, rows, sidebar, duplicateKeys }));
    await b.key('Escape');
    await waitFor(async () => !await b.query(sheet), '修改单收起');
  };
  await b.wait(title + '[data-interactive="true"]');
  await edit(detailFirst);
  await edit(!detailFirst);
  await checkExport();
  const lastSize = detailFirst ? 24 : 22;
  const firstSize = detailFirst ? 22 : 24;
  await selectTitle(b, title, current);
  const history = async redo => {
    await b.focus(plane);
    await b.key('z', redo ? 12 : 4);
    await delay(180);
  };
  const preview = async () => {
    await b.focus(plane);
    await b.key('v');
    await b.wait(plane + '[data-mode="preview"]');
  };
  await history(false);
  await expectSize(16);
  await preview();
  await checkExport(true);
  await selectTitle(b, title, current);
  await history(false);
  await expectSize(16);
  await preview();
  await go(detailFirst);
  await expectSize(16);
  await go(!detailFirst);
  await expectSize(16);
  await selectTitle(b, title, current);
  await history(true);
  await expectSize(16);
  await preview();
  await checkExport(true);
  await selectTitle(b, title, current);
  await history(true);
  await expectSize(lastSize);
  await preview();
  await go(detailFirst);
  await expectSize(firstSize);
  await go(!detailFirst);
  await expectSize(lastSize);
  await checkExport();
  const old = await current('document.body.dataset.instance');
  await wheel(b, 1);
  await b.wait(ready(1));
  assert.equal(await b.query(ready(0)), false);
  await b.click(board(1) + ' .board-title');
  assert.equal(await pageValue(b, '/page-1', "getComputedStyle(document.querySelector('#title')).fontSize"), '16px');
  await wheel(b, -1);
  await b.wait(ready(0));
  await b.click(board(0) + ' .board-title');
  assert.notEqual(await current('document.body.dataset.instance'), old);
  await expectSize(lastSize);
  if (detailFirst) await go(true);
  else {
    await b.click(board(0) + ' [data-testid="board-title-back"]');
    await waitFor(async () => (await current("document.querySelector('#title') && location.hash").catch(() => null)) === '', '恢复后的入口');
    await b.wait(title);
  }
  await expectSize(firstSize);
  await checkExport();
}

async function restoreEntryDraft(b, _requests, project) {
  const read = index => expr => pageValue(b, index ? '/page-detail' : '/page-0', expr);
  const top = index => board(0) + ' [data-stack-layer="' + index + '"][data-stack-top] iframe[data-miyoo-bridge="ready"]';
  const style = index => read(index)(`(() => {
    const el = document.querySelector('#target'), css = getComputedStyle(el);
    return [css.fontSize, el.style.fontSize, el.style.getPropertyPriority('font-size'),
      css.color, el.style.color === 'blue' ? 'rgb(0, 0, 255)' : el.style.color, el.style.getPropertyPriority('color')];
  })()`);
  const setup = async index => {
    await b.wait(top(index));
    await read(index)("const el = document.querySelector('a'); el.id = 'target'; el.style.setProperty('color','red','important')");
    await editTitle(b, top(index), read(index), index ? 24 : 22, !index);
    await b.wait(plane + '[data-mode="preview"]');
  };
  const readItems = async () => JSON.parse(await readFile(path.join(project, 'canvas', 'changes.json'), 'utf8')).items
    .filter(item => item.kind === 'style' && item.status === 'pending');
  const sheet = async () => {
    const trigger = '[data-testid="change-sheet-trigger"]';
    const popover = '#unified-change-sheet-popover';
    if (!await b.query(popover)) await b.click(trigger);
    await b.wait(popover + ' [data-change-item-id^="style:"]');
  };
  const exported = async expectedCount => {
    await sheet();
    const items = await waitFor(async () => {
      const list = await readItems().catch(() => []);
      return (expectedCount === undefined || list.length === expectedCount) && list;
    }, '修改单落盘 ' + expectedCount);
    const pages = {};
    for (const item of items) {
      pages[item.route] ??= {};
      pages[item.route][item.prop] = item.after;
    }
    return pages;
  };
  await setup(0);
  const original = await read(0)('document.body.dataset.instance');
  await read(0)("document.querySelector('#target').click()");
  await b.wait(top(1));
  await delay(400);
  await setup(1);
  const upper = await style(1);
  assert.deepEqual(upper, ['24px', '24px', 'important', 'rgb(255, 0, 0)', 'red', 'important']);
  const blue = ['rgb(0, 0, 255)', 'rgb(0, 0, 255)', 'important'];
  const edited = ['22px', '22px', 'important', ...blue];
  const plain = ['16px', '', '', 'rgb(255, 0, 0)', 'red', 'important'];
  assert.deepEqual(await style(0), edited);
  for (const property of [true, false]) {
    await sheet();
    const label = property ? '删除字号' : '删除颜色';
    const targetProp = property ? 'fontSize' : 'color';
    const targetItem = await waitFor(async () => (await readItems()).find(item => item.route === '/page-0' && item.prop === targetProp), label);
    const moreSel = `[data-change-item-more="${targetItem.id}"]`;
    await waitFor(async () => {
      if (await b.query('[popover]:popover-open [role="menuitem"]')) return true;
      if (!await b.query(moreSel)) return false;
      await b.focus(moreSel);
      await b.key('Enter');
      await delay(80);
      return Boolean(await b.query('[popover]:popover-open [role="menuitem"]'));
    }, '打开更多操作菜单');
    await waitFor(() => b.evaluate(() => {
      const item = [...document.querySelectorAll('[popover]:popover-open [role="menuitem"]')]
        .find(node => node.textContent.trim().includes('删除'));
      if (!item) return false;
      item.focus();
      return document.activeElement === item;
    }), '聚焦删除菜单项');
    await b.key('Enter');
    const expected = property ? ['16px', '', '', ...blue] : plain;
    const check = async values => {
      await waitFor(async () => JSON.stringify(await style(0)) === JSON.stringify(values), label + '入口样式');
      assert.deepEqual(await style(1), upper);
    };
    await check(expected);
    const pages = await exported(property ? 2 : 1);
    assert.deepEqual(pages, {
      ...(property && { '/page-0': { color: blue[0] } }), '/page-detail': { fontSize: '24px' },
    });
    console.log('实测', label, JSON.stringify({ pages, entry: await style(0), detail: upper }));
    await selectTitle(b, top(1), read(1));
    await b.focus(plane);
    await b.key('z', 4);
    await waitFor(async () => (await style(1))[0] === '16px', '撤销上层字号');
    assert.deepEqual(await style(0), expected, '删除记录后撤销不影响已还原的入口层');
    await b.focus(plane);
    await b.key('z', 12);
    await waitFor(async () => (await style(1))[0] === '24px', '重做上层字号');
    assert.deepEqual(await style(0), expected, '重做上层不恢复已删除的入口层草稿');
    await b.focus(plane);
    await b.key('v');
    await b.wait(plane + '[data-mode="preview"]');
  }
  await b.click(board(0) + ' [data-testid="board-title-back"]');
  await b.wait(top(0));
  assert.equal(await read(0)('document.body.dataset.instance'), original);
  assert.deepEqual(await style(0), plain);
}

async function stackScroll(b, requests) {
  const root = board(0);
  const top = index => root + ' [data-stack-top="true"][data-stack-layer="' + index + '"] iframe[data-miyoo-bridge="ready"]';
  const active = async (index, expression) => {
    const { root: doc } = await b.call('DOM.getDocument');
    const { nodeId } = await b.call('DOM.querySelector', { nodeId: doc.nodeId, selector: top(index) });
    const { node } = await b.call('DOM.describeNode', { nodeId });
    assert.ok(node.frameId, '当前层文档标识');
    return pageValue(b, null, expression, node.frameId);
  };
  const layer = async (index, y) => {
    await b.wait(top(index));
    await delay(400);
    await active(index, 'scrollTo(0,' + y + ')');
    await delay(180);
    assert.equal(await active(index, 'scrollY'), y);
    return active(index, 'document.body.dataset.instance');
  };
  const restored = async (index, y, instance) => {
    await b.wait(top(index));
    await delay(450);
    assert.notEqual(await active(index, 'document.body.dataset.instance'), instance);
    assert.equal(await active(index, 'scrollY'), y);
  };
  const back = () => b.click(root + ' [data-testid="board-title-back"]');
  const entry = await layer(0, 460);
  await active(0, "document.querySelector('a').click()");
  const detail = await layer(1, 340);
  await active(1, "document.querySelector('a').href='/page-0'; document.querySelector('a').click()");
  const repeated = await layer(2, 620);
  await wheel(b, 1);
  await b.wait(ready(1));
  assert.equal(await b.query(root + ' iframe'), false);
  await wheel(b, -1);
  await restored(2, 620, repeated);
  await back();
  await restored(1, 340, detail);
  const second = await active(1, 'document.body.dataset.instance');
  await wheel(b, 0, 0.24);
  await waitFor(async () => !await b.query(root + ' iframe'), '低缩放真实回收');
  await wheel(b, 0, 1 / 0.24);
  await restored(1, 340, second);
  await back();
  await restored(0, 460, entry);
  const rebuilt = await layer(0, 190);
  await active(0, "history.scrollRestoration='manual'");
  await b.click(root + ' .board-title', 'right');
  await b.wait('[role="menu"]');
  await b.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')]
    .find(item => item.textContent.includes('刷新当前画板')).click());
  await waitFor(async () => {
    if (!await b.query(top(0))) return false;
    return (await active(0, 'document.body.dataset.instance').catch(() => rebuilt)) !== rebuilt;
  }, '显式刷新更换文档');
  await delay(400);
  assert.equal(await active(0, 'scrollY'), 0, '显式刷新不重放旧滚动');
  console.log('实测 同址三层分别恢复 620、340、460px，显式刷新不重放', requests);
}

if (!baseline && !process.argv.includes('--perf')) {
  await fixture(false, 8, compare, true);
  await fixture(false, 1, evict);
  await fixture(false, 8, move);
  await fixture(false, 1, recoverDetail, false, true);
  for (const detailFirst of [true, false]) {
    await fixture(false, 1, (b, _req, project) => draftHistory(b, detailFirst, project), true, true);
  }
  await fixture(false, 1, stackScroll, true);
  await fixture(false, 2, restoreEntryDraft, true);
}
if (!process.argv.includes('--functional')) {
  for (const heavy of [false, true]) await benchmark(heavy);
}
