import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-expand-board-'));
const project = path.join(temp, 'project');
const profile = path.join(temp, 'profile');
const canvasDir = path.join(project, 'canvas');
await mkdir(canvasDir, { recursive: true });
await mkdir(profile, { recursive: true });

const upstream = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  if (url.pathname === '/home') {
    res.end(`<!doctype html><html><head><meta charset="utf-8"><style>
      body{margin:0;padding:12px;font:13px/1.4 system-ui;background:#fff;color:#0f172a;box-sizing:border-box}
      #plain-text{margin:0 0 8px;height:22px}
      #plain-img{display:block;width:60px;height:24px;background:#cbd5e1;margin:0 0 8px}
      #plain-box{width:180px;height:24px;background:#f1f5f9;margin:0 0 8px}
      #go-detail,#spa-to-detail,#spa-to-orders,#tab-toggle,#cross-origin-btn{
        display:block;width:190px;height:30px;line-height:30px;margin:0 0 8px;padding:0 10px;
        border:1px solid #cbd5e1;border-radius:6px;background:#f8fafc;color:#0f172a;
        text-decoration:none;text-align:left;cursor:pointer;box-sizing:border-box;font:inherit;
      }
      #card-link{width:190px;padding:6px 10px;border:1px solid #cbd5e1;border-radius:6px;cursor:pointer;background:#fff;box-sizing:border-box}
      #card-inner-text{margin:0;height:20px;line-height:20px}
    </style></head><body>
      <p id="plain-text">普通说明文字</p>
      <img id="plain-img" alt="占位图" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" />
      <div id="plain-box">布局容器</div>
      <a id="go-detail" href="/detail">商品详情</a>
      <button id="spa-to-detail" type="button">SPA 去详情</button>
      <button id="spa-to-orders" type="button">订单列表</button>
      <button id="tab-toggle" type="button">切换标签</button>
      <button id="cross-origin-btn" type="button">外链跳转</button>
      <div id="card-link"><p id="card-inner-text">卡片内文字</p></div>
      <script>
        document.getElementById('spa-to-detail').addEventListener('click', () => {
          history.pushState({ from: 'spa' }, '', '/detail');
        });
        document.getElementById('spa-to-orders').addEventListener('click', () => {
          history.pushState({ from: 'spa' }, '', '/orders');
        });
        document.getElementById('tab-toggle').addEventListener('click', e => {
          e.currentTarget.dataset.active = 'true';
        });
        document.getElementById('cross-origin-btn').addEventListener('click', () => {
          location.href = 'https://evil.example/phish';
        });
        document.getElementById('card-link').addEventListener('click', () => {
          history.pushState({}, '', '/card-page');
        });
      </script>
    </body></html>`);
    return;
  }
  res.end(`<!doctype html><html><body style="margin:0;padding:24px;font:14px system-ui"><h2 id="page-heading">${url.pathname}</h2></body></html>`);
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;

await writeFile(path.join(profile, 'profile.json'), JSON.stringify({
  schema: 'miyoo/0',
  id: 'expand-board-e2e',
  services: [{ id: 'web', origin: upstreamOrigin }],
  policy: { liveBudget: { maxFrames: 6, areaRatio: 1 } },
}));

await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify({
  schema: 'miyoo/0',
  title: '一键展开新画板验收',
  groups: [{ id: 'g-flow', title: '主流程', kind: 'flow' }],
  scenes: [
    {
      id: 'board-home',
      parent: 'g-flow',
      title: '首页',
      status: 'ready',
      device: { w: 280, h: 420 },
      source: { kind: 'url', service: 'web', path: '/home' },
    },
  ],
  links: [],
}, null, 2));

await writeFile(path.join(canvasDir, 'layout.json'), JSON.stringify({
  schema: 'miyoo/0',
  nodes: {
    'g-flow': { x: 0, y: 0 },
    'board-home': { x: 60, y: 120 },
  },
  view: { x: 0, y: 0, zoom: 0.85 },
}, null, 2));

const readCanvas = async () => JSON.parse(await readFile(path.join(canvasDir, 'canvas.json'), 'utf8'));
const readLayout = async () => JSON.parse(await readFile(path.join(canvasDir, 'layout.json'), 'utf8'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const app = await start({ project, profile, port: 0 });
try {
  const api = await (await fetch(app.origin + '/' + app.slug + '/api/canvas')).json();
  const sceneUrl = app.origin + '/' + app.slug + '/?scene=g-flow';

  await withBrowser(path.join(temp, 'chrome'), async b => {
    const errors = [];
    b.on('Runtime.exceptionThrown', params => errors.push(params.exceptionDetails.exception?.description || 'exception'));
    await b.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false });

    const { identifier } = await b.call('Page.addScriptToEvaluateOnNewDocument', {
      source: `if (window === window.top) { localStorage.setItem(${JSON.stringify('miyoo-canvas-view:' + api.scope)}, ${JSON.stringify(JSON.stringify({ sceneId: 'g-flow', views: { 'g-flow': { x: 240, y: 60, zoom: 0.72 } } }))}); }`,
    });
    try {
      await b.call('Page.navigate', { url: sceneUrl });
    } finally {
      await b.call('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
    }

    await b.wait('[data-board="board-home"] iframe[data-miyoo-bridge="ready"]');
    await sleep(250);

    async function pointInHome(selector) {
      const visible = await b.evaluate(() => {
        const ir = document.querySelector('[data-board="board-home"] iframe')?.getBoundingClientRect();
        return Boolean(ir && ir.left >= 80 && ir.top >= 60 && ir.bottom <= window.innerHeight - 60);
      });
      if (!visible) {
        await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: '0', code: 'Digit0', modifiers: 4 });
        await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: '0', code: 'Digit0', modifiers: 4 });
        await sleep(250);
      }
      return b.evaluate(sel => {
        const iframe = document.querySelector('[data-board="board-home"] iframe');
        const ir = iframe.getBoundingClientRect();
        const sx = ir.width / iframe.clientWidth;
        const sy = ir.height / iframe.clientHeight;
        const coords = {
          '#plain-text': { x: 100, y: 22 },
          '#plain-img': { x: 40, y: 52 },
          '#plain-box': { x: 100, y: 84 },
          '#go-detail': { x: 100, y: 118 },
          '#spa-to-detail': { x: 100, y: 156 },
          '#spa-to-orders': { x: 100, y: 194 },
          '#tab-toggle': { x: 100, y: 232 },
          '#cross-origin-btn': { x: 100, y: 270 },
          '#card-link': { x: 18, y: 300 },
          '#card-inner-text': { x: 100, y: 308 },
        };
        const target = coords[sel];
        return { x: ir.left + target.x * sx, y: ir.top + target.y * sy };
      }, selector);
    }

    // 辅助函数：确保 board-home 完整可见，再在 V 态用 Cmd+Click 精确选中目标元素
    async function cmdSelectInHome(selector) {
      const pt = await pointInHome(selector);
      await b.mouse('mouseMoved', pt.x, pt.y, 'none');
      await b.call('Input.dispatchMouseEvent', {
        type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1, modifiers: 4,
      });
      await b.call('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1, modifiers: 4,
      });
      await waitFor(() => b.evaluate(sel => {
        const subtitle = document.querySelector('.canvas-style-inspector .inspector-title')?.textContent ?? '';
        return subtitle.includes(sel);
      }, selector), `应选中 ${selector} 并打开属性编辑面板`);
    }

    async function rightClickInHome(selector) {
      const pt = await pointInHome(selector);
      await b.mouse('mouseMoved', pt.x, pt.y, 'none');
      await b.call('Input.dispatchMouseEvent', {
        type: 'mousePressed', x: pt.x, y: pt.y, button: 'right', buttons: 2, clickCount: 1,
      });
      await b.call('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: pt.x, y: pt.y, button: 'right', buttons: 0, clickCount: 1,
      });
      await waitFor(() => b.evaluate(() => Boolean(document.querySelector('[popover]:popover-open [role="menu"][aria-label="画板操作"]'))), `右击 ${selector} 应打开右键菜单`);
    }

    async function exitEditMode() {
      await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
      await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
      await waitFor(() => b.evaluate(() => !document.querySelector('.canvas-style-inspector')), '退出属性编辑面板');
    }

    const hasExpandButton = () => b.evaluate(() => Boolean(document.querySelector('[data-testid="inspector-expand-board"]')));

    // 1. 过滤显示验证：普通文字、图片、布局容器、卡片内部继承 cursor:pointer 的文字不显示入口；
    //    a[href]、button、可点击卡片显示入口。
    await cmdSelectInHome('#plain-text');
    assert.equal(await hasExpandButton(), false, '普通文字不应显示「展开为新画板」入口');
    await exitEditMode();

    await cmdSelectInHome('#plain-img');
    assert.equal(await hasExpandButton(), false, '普通图片不应显示「展开为新画板」入口');
    await exitEditMode();

    await cmdSelectInHome('#plain-box');
    assert.equal(await hasExpandButton(), false, '布局容器不应显示「展开为新画板」入口');
    await exitEditMode();

    await cmdSelectInHome('#card-inner-text');
    assert.equal(await hasExpandButton(), true, 'Cmd+Click 选中可点击卡片内层文字应向上识别可点击祖先并显示「展开为新画板」入口');
    await exitEditMode();

    await cmdSelectInHome('#card-link');
    assert.equal(await hasExpandButton(), true, '可点击卡片应显示「展开为新画板」入口');
    await exitEditMode();

    // 2. 点击 <a href="/detail"> 的「展开为新画板」：新建同尺寸画板到右侧 + 自动建锚点连线 + 原画板停留在 /home
    await cmdSelectInHome('#go-detail');
    assert.equal(await hasExpandButton(), true, 'a[href] 应显示「展开为新画板」入口');
    const expandLabel = await b.evaluate(() => document.querySelector('[data-testid="inspector-expand-board"]')?.getAttribute('aria-label'));
    assert.equal(expandLabel, '展开为新画板');

    await b.evaluate(() => document.querySelector('[data-testid="inspector-expand-board"]').click());
    await waitFor(async () => {
      const doc = await readCanvas();
      return doc.scenes.length === 2 && doc.links.length === 1;
    }, '点击展开后应新建 /detail 画板并原子建立锚点连线');

    const canvasAfterDetail = await readCanvas();
    const detailScene = canvasAfterDetail.scenes.find(s => s.id !== 'board-home');
    assert.equal(detailScene.source.service, 'web');
    assert.equal(detailScene.source.path, '/detail');
    assert.deepEqual(detailScene.device, { w: 280, h: 420 }, '新画板应继承源画板尺寸');
    assert.equal(canvasAfterDetail.links[0].from, 'board-home');
    assert.equal(canvasAfterDetail.links[0].to, detailScene.id);
    assert.equal(canvasAfterDetail.links[0].anchor?.selector, '#go-detail');

    await waitFor(async () => {
      const layout = await readLayout();
      return Boolean(layout.nodes?.[detailScene.id]);
    }, '新画板布局应写入右侧空位');
    const layoutAfterDetail = await readLayout();
    assert.equal(layoutAfterDetail.nodes['board-home'].x, 60, '源画板位置不应被改动');
    assert.ok(layoutAfterDetail.nodes[detailScene.id].x > layoutAfterDetail.nodes['board-home'].x + 280, '新画板应位于源画板右侧空位');
    await b.wait(`[data-board="${detailScene.id}"] iframe[data-miyoo-bridge="ready"]`);
    await b.wait(`g[data-link-id="${canvasAfterDetail.links[0].id}"]`);

    // 3. SPA pushState('/detail') 查重：当前场景已有 /detail 画板，不重复新建画板，不重复建连线
    await cmdSelectInHome('#spa-to-detail');
    assert.equal(await hasExpandButton(), true, '可点击按钮应显示「展开为新画板」入口');
    await b.evaluate(() => document.querySelector('[data-testid="inspector-expand-board"]').click());
    await waitFor(() => b.evaluate(() => !document.querySelector('.canvas-style-inspector')), '命中已有画板后应退出编辑态并定位目标画板');
    await sleep(250);
    const canvasAfterDedup = await readCanvas();
    assert.equal(canvasAfterDedup.scenes.length, 2, '已有 /detail 画板时不应重复新建');
    assert.equal(canvasAfterDedup.links.length, 1, '同源同目标已有连线时不应重复建线');

    // 4. SPA pushState('/orders') 新建第二个画板：右侧顺延不重叠并建立锚点连线
    await cmdSelectInHome('#spa-to-orders');
    await b.evaluate(() => document.querySelector('[data-testid="inspector-expand-board"]').click());
    await waitFor(async () => {
      const doc = await readCanvas();
      return doc.scenes.length === 3 && doc.links.length === 2;
    }, 'SPA pushState(/orders) 应新建画板并建立锚点连线');
    const canvasAfterOrders = await readCanvas();
    const ordersScene = canvasAfterOrders.scenes.find(s => s.source?.path === '/orders');
    assert.ok(ordersScene, '应存在 /orders 新画板');
    const ordersLink = canvasAfterOrders.links.find(l => l.to === ordersScene.id);
    assert.equal(ordersLink?.anchor?.selector, '#spa-to-orders');
    await waitFor(async () => Boolean((await readLayout()).nodes?.[ordersScene.id]), '新 /orders 画板应落位');
    const layoutAfterOrders = await readLayout();
    assert.ok(layoutAfterOrders.nodes[ordersScene.id].y > layoutAfterOrders.nodes[detailScene.id].y + 420, '右侧被占时应向下错位不重叠');
    await waitFor(() => b.evaluate(() => !document.querySelector('.canvas-style-inspector')), '新建 /orders 画板后应退出编辑态');
    await b.wait(`[data-board="${ordersScene.id}"] iframe[data-miyoo-bridge="ready"]`);
    await sleep(250);

    // 5. 非跳转按钮兜底：提示「当前元素未触发页面跳转」，不新建画板
    await cmdSelectInHome('#tab-toggle');
    await b.evaluate(() => document.querySelector('[data-testid="inspector-expand-board"]').click());
    await waitFor(() => b.evaluate(() => document.body.textContent.includes('当前元素未触发页面跳转')), '非跳转按钮应给出轻量提示');
    const canvasAfterNoop = await readCanvas();
    assert.equal(canvasAfterNoop.scenes.length, 3, '非跳转按钮不应新建空画板');
    await exitEditMode();

    // 6. 跨域 location.href 拦截：安全拦截且不破坏原画板
    await cmdSelectInHome('#cross-origin-btn');
    await b.evaluate(() => document.querySelector('[data-testid="inspector-expand-board"]').click());
    await waitFor(() => b.evaluate(() => document.body.textContent.includes('不支持展开跨域或不安全协议链接')), '跨域跳转应给出安全拦截提示');
    const canvasAfterCross = await readCanvas();
    assert.equal(canvasAfterCross.scenes.length, 3, '跨域跳转不应新建画板');
    await exitEditMode();

    // 7. 撤销/重做闭环：Cmd+Z 干净撤回新建的 /orders 画板、连线与布局坐标，Cmd+Shift+Z 完整恢复
    const mod = process.platform === 'darwin' ? 4 : 2;
    const shift = 8;
    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod });
    await waitFor(async () => {
      const doc = await readCanvas();
      const lay = await readLayout();
      return doc.scenes.length === 2 && doc.links.length === 1 && !lay.nodes?.[ordersScene.id];
    }, 'Cmd+Z 应撤回新建的 /orders 画板、锚点连线与布局节点');
    await waitFor(() => b.evaluate(id => !document.querySelector(`[data-board="${id}"]`), ordersScene.id), '撤回后 /orders 画板 DOM 应移除');
    await sleep(100);

    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod | shift });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod | shift });
    await waitFor(async () => {
      const doc = await readCanvas();
      const lay = await readLayout();
      return doc.scenes.length === 3 && doc.links.length === 2 && Boolean(lay.nodes?.[ordersScene.id]);
    }, 'Cmd+Shift+Z 应恢复新建的 /orders 画板、锚点连线与布局节点');
    await b.wait(`[data-board="${ordersScene.id}"]`);

    // 8. 画板内右键菜单验证：右击普通文本不显示「展开为新画板」；右击可点击卡片内文本时顶部显示并可直接展开
    await rightClickInHome('#plain-text');
    const plainMenuItems = await b.evaluate(() =>
      [...document.querySelectorAll('[popover]:popover-open [role="menu"][aria-label="画板操作"] [role="menuitem"]')].map(el => el.textContent?.trim() ?? ''),
    );
    assert.equal(plainMenuItems.some(label => label.includes('展开为新画板')), false, '右击普通文本不应在右键菜单显示「展开为新画板」');
    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await waitFor(() => b.evaluate(() => !document.querySelector('[popover]:popover-open [role="menu"][aria-label="画板操作"]')), 'Esc 应关闭右键菜单');

    await rightClickInHome('#card-inner-text');
    const cardMenuItems = await b.evaluate(() =>
      [...document.querySelectorAll('[popover]:popover-open [role="menu"][aria-label="画板操作"] [role="menuitem"]')].map(el => el.textContent?.trim() ?? ''),
    );
    assert.ok(cardMenuItems[0]?.includes('展开为新画板'), `右击可点击卡片顶部应显示「展开为新画板」，实际为：${cardMenuItems[0]}`);
    await b.evaluate(() => {
      const target = [...document.querySelectorAll('[popover]:popover-open [role="menu"][aria-label="画板操作"] [role="menuitem"]')]
        .find(el => el.textContent?.includes('展开为新画板'));
      target?.click();
    });
    await waitFor(async () => {
      const doc = await readCanvas();
      return doc.scenes.length === 4 && doc.links.length === 3;
    }, '通过右键菜单「展开为新画板」应新建 /card-page 画板并建立锚点连线');
    const canvasAfterCard = await readCanvas();
    const cardScene = canvasAfterCard.scenes.find(s => s.source?.path === '/card-page');
    assert.ok(cardScene, '应存在 /card-page 新画板');
    const cardLink = canvasAfterCard.links.find(l => l.to === cardScene.id);
    assert.equal(cardLink?.anchor?.selector, '#card-link');
    await b.wait(`[data-board="${cardScene.id}"] iframe[data-miyoo-bridge="ready"]`);

    // 验证源画板始终停留在 /home 未被污染
    const homeStillReady = await b.evaluate(() => Boolean(document.querySelector('[data-board="board-home"] iframe[data-miyoo-bridge="ready"]')));
    assert.equal(homeStillReady, true, '源画板应保持连接并停留在原页');
    assert.deepEqual(errors, [], `不应产生运行时异常: ${errors.join('; ')}`);
    console.log('实测 一键展开为新画板 E2E 全部通过（过滤显示、静态链接新建、SPA 查重、右侧顺延、非跳转提示、跨域拦截与撤销/重做闭环）');
  });
} finally {
  await app.close();
  upstream.close();
  await removeTempDir(temp);
}
