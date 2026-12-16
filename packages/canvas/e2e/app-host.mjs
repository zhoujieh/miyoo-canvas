import { projectIdFor } from '../../server/src/project-location.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const fixtureDir = new URL('../../../examples/fixtures/app-host/', import.meta.url);
const plane = '.canvas-plane';
const board = id => `[data-board="${id}"]`;
const inspector = '#canvas-inspector:not([inert])';

const pages = {
  '/index.html': await readFile(new URL('index.html', fixtureDir), 'utf8'),
  '/bag.html': await readFile(new URL('bag.html', fixtureDir), 'utf8'),
  '/detail.html': await readFile(new URL('detail.html', fixtureDir), 'utf8'),
  '/subpage.html': await readFile(new URL('subpage.html', fixtureDir), 'utf8'),
};

const upstream = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
  if (Object.hasOwn(pages, url.pathname)) {
    return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(pages[url.pathname]);
  }
  res.writeHead(404).end('not found');
});

const tempRoot = await mkdtemp(path.join(tmpdir(), 'miyoo-p24b-'));
const project = path.join(tempRoot, 'project');
const canvasDir = path.join(project, 'canvas');
const profileDir = path.join(tempRoot, 'profile');
const chromeDir = path.join(tempRoot, 'chrome');
await Promise.all([
  mkdir(canvasDir, { recursive: true }),
  mkdir(profileDir, { recursive: true }),
  mkdir(chromeDir, { recursive: true }),
]);

let app;
try {
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const upstreamPort = upstream.address().port;

  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: projectIdFor(await realpath(project)),
    services: [{ id: 'app', origin: `http://127.0.0.1:${upstreamPort}`, proxy: true }],
    policy: { liveBudget: { maxFrames: 10, areaRatio: 1 } },
  }, null, 2));

  const canvasDoc = {
    schema: 'miyoo/0',
    title: 'App 容器测试',
    groups: [{ id: 'g-app', title: 'App 流程', kind: 'flow' }],
    scenes: [
      {
        id: 'b-app',
        parent: 'g-app',
        title: 'App 首页',
        device: 'iphone-14',
        source: { kind: 'url', service: 'app', path: '/index.html' },
        context: {
          host: 'app-ios',
          navigation: 'stack',
          statusBarColor: '#123456',
          tabBar: {
            items: [
              { id: 'home', label: '首页', icon: 'LayoutGrid', path: '/index.html' },
              { id: 'bag', label: '购物袋', icon: 'ShoppingBag', path: '/bag.html' },
              { id: 'me', label: '我的', icon: 'User' },
            ],
            active: 'home',
          },
        },
      },
      {
        id: 'b-detail',
        parent: 'g-app',
        title: '目标页',
        device: 'iphone-14',
        source: { kind: 'url', service: 'app', path: '/detail.html' },
      },
      {
        id: 'b-android',
        parent: 'g-app',
        title: 'Android 栈首页',
        device: 'pixel-8',
        source: { kind: 'url', service: 'app', path: '/index.html' },
        context: {
          host: 'app-android',
          navigation: 'stack',
          tabBar: {
            items: [
              { id: 'home', label: '首页', icon: 'LayoutGrid', path: '/index.html' },
              { id: 'bag', label: '购物袋', icon: 'ShoppingBag', path: '/bag.html' },
              { id: 'me', label: '我的', icon: 'User' },
            ],
            active: 'home',
          },
        },
      },
    ],
    links: [
      {
        id: 'l-anchor',
        from: 'b-app',
        to: 'b-detail',
        kind: 'navigate',
        anchor: { selector: '[data-testid="home-anchor-cta"]' },
      },
    ],
  };

  const layoutDoc = {
    schema: 'miyoo/0',
    nodes: {
      'b-app': { x: 0, y: 0 },
      'b-detail': { x: 560, y: 0 },
      'b-android': { x: 1120, y: 0 },
    },
  };
  await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify(canvasDoc, null, 2));
  await writeFile(path.join(canvasDir, 'layout.json'), JSON.stringify(layoutDoc, null, 2));

  app = await start({ project, profile: profileDir, port: 0 });

  await withBrowser(chromeDir, async b => {
    await b.call('Page.enable');
    await b.call('Runtime.enable');
    await b.call('DOM.enable');
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(plane);

    const topFrameSelector = `${board('b-app')} .device-stack-layer[data-stack-top="true"] iframe`;
    await b.wait(topFrameSelector + '[data-miyoo-bridge="ready"]');

    const selectAndOpenProperties = async () => {
      await b.evaluate(() => {
        document.querySelector('[data-board="b-app"] .board-title')?.click();
      });
      await b.focus(plane);
      if (!await b.query(plane + '[data-mode="edit"]')) await b.click('button[aria-label="属性编辑"]');
      await b.wait(plane + '[data-mode="edit"]');
      await b.wait(inspector);
      await b.wait('.ui-board-properties [aria-label="画板宽度"]');
      await b.focus(plane);
      await b.key('v');
      await b.wait(plane + '[data-mode="preview"]');
      await b.wait(topFrameSelector + '[data-interactive="true"]');
    };

    const evalTopFrame = async (expression, frameSelector = topFrameSelector) => {
      const { root } = await b.call('DOM.getDocument', { depth: 0 });
      const { nodeId } = await b.call('DOM.querySelector', { nodeId: root.nodeId, selector: frameSelector });
      assert.ok(nodeId, '找不到顶层 iframe 节点: ' + frameSelector);
      const { node } = await b.call('DOM.describeNode', { nodeId });
      const frameId = node.frameId;
      assert.ok(frameId, '找不到顶层 iframe frameId');
      const { targetInfos } = await b.call('Target.getTargets');
      const target = targetInfos.find(t => t.targetId === frameId || (t.type === 'iframe' && t.url && t.targetId === node.frameId));
      if (target) {
        const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
        try {
          const reply = await b.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
          assert.equal(reply.exceptionDetails, undefined, JSON.stringify(reply.exceptionDetails));
          return reply.result.value;
        } finally {
          await b.call('Target.detachFromTarget', { sessionId });
        }
      }
      const { executionContextId } = await b.call('Page.createIsolatedWorld', { frameId, worldName: 'p24b-e2e' });
      const reply = await b.call('Runtime.evaluate', { contextId: executionContextId, expression, returnByValue: true, awaitPromise: true });
      assert.equal(reply.exceptionDetails, undefined, JSON.stringify(reply.exceptionDetails));
      return reply.result.value;
    };

    const waitTopFrameValue = (expression, expected, label) => waitFor(async () => {
      try {
        return (await evalTopFrame(expression)) === expected;
      } catch {
        return false;
      }
    }, label, 5000);

    const clickInTopFrame = async selector => {
      await waitFor(() => b.evaluate(sel => {
        const node = document.querySelector(sel);
        if (!node || getComputedStyle(node).visibility !== 'visible') return false;
        for (let parent = node; parent; parent = parent.parentElement) {
          if (parent.getAnimations().some(animation => animation.playState === 'running' &&
            (animation.transitionProperty === 'transform' ||
              animation.effect?.getKeyframes().some(frame => Object.hasOwn(frame, 'transform'))))) return false;
        }
        return true;
      }, topFrameSelector), topFrameSelector + ' 动画稳定', 5000);
      await b.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await evalTopFrame(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
      const coords = await evalTopFrame(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: 'nearest' });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      assert.ok(coords, '找不到页面元素: ' + selector);
      const point = await b.evaluate((sel, coords) => {
        const ifr = document.querySelector(sel);
        const r = ifr.getBoundingClientRect();
        return [
          r.left + coords.x * r.width / ifr.clientWidth,
          r.top + coords.y * r.height / ifr.clientHeight,
        ];
      }, topFrameSelector, coords);
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point[0], y: point[1], button: 'none', buttons: 0, clickCount: 1 });
      await delay(25);
      await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: point[0], y: point[1], button: 'left', buttons: 1, clickCount: 1 });
      await delay(25);
      await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point[0], y: point[1], button: 'left', buttons: 0, clickCount: 1 });
    };

    const readPropertiesStatus = async () => {
      await b.focus(plane);
      if (!await b.query(plane + '[data-mode="edit"]')) await b.click('button[aria-label="属性编辑"]');
      await b.wait(plane + '[data-mode="edit"]');
      await b.wait(inspector);
      await b.wait('.ui-board-properties [aria-label="画板宽度"]');
      const info = await b.evaluate(() => ({
        depth: Number(document.querySelector('[data-board="b-app"] .device-stack-layer[data-stack-top="true"]')?.dataset.stackLayer ?? -1) + 1,
        tab: document.querySelector('[data-testid="tab-diagnostic"]')?.textContent ?? null,
      }));
      await b.focus(plane);
      await b.key('v');
      await b.wait(plane + '[data-mode="preview"]');
      await b.wait(topFrameSelector + '[data-interactive="true"]');
      return info;
    };

    const waitStackSettled = async expectedLayer => {
      await waitFor(() => b.evaluate((bid, layerIdx) => {
        const boardEl = document.querySelector(`[data-board="${bid}"]`);
        if (!boardEl || boardEl.querySelector('[data-stack-exiting="true"]')) return false;
        const top = boardEl.querySelector(`.device-stack-layer[data-stack-layer="${layerIdx}"][data-stack-top="true"] iframe`);
        return Boolean(top && top.dataset.miyooBridge === 'ready' && getComputedStyle(top).visibility === 'visible');
      }, 'b-app', expectedLayer), `栈顶第 ${expectedLayer + 1} 层稳定就绪`, 5000);
      await b.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };

    await selectAndOpenProperties();

    const assertTabBarSafeArea = async (boardId, bottomInset, screenH) => {
      const layout = await b.evaluate(bid => {
        const boardEl = document.querySelector(`[data-board="${bid}"]`);
        const screen = boardEl?.querySelector('.device-screen');
        const body = boardEl?.querySelector('.device-layer-body');
        const tabbar = boardEl?.querySelector('.device-tabbar');
        const home = boardEl?.querySelector('.device-home');
        const tabs = [...(tabbar?.querySelectorAll('.device-tab') ?? [])];
        if (!screen || !body || !tabbar || !tabs.length) return null;
        const sr = screen.getBoundingClientRect();
        const br = body.getBoundingClientRect();
        const tr = tabbar.getBoundingClientRect();
        const hr = home?.getBoundingClientRect() ?? null;
        const scale = sr.width / parseFloat(screen.style.width);
        return {
          scale,
          screenBottom: sr.bottom,
          bodyH: br.height / scale,
          tabBarH: tr.height / scale,
          tabBarBottom: tr.bottom,
          tabBarBg: getComputedStyle(tabbar).backgroundColor,
          homeH: hr ? hr.height / scale : 0,
          homeTop: hr ? hr.top : null,
          tabHeights: tabs.map(el => el.getBoundingClientRect().height / scale),
          maxTabBottom: Math.max(...tabs.map(el => el.getBoundingClientRect().bottom)),
        };
      }, boardId);
      assert.ok(layout, `${boardId} 必须渲染 .device-tabbar 与 .device-layer-body`);
      assert.ok(Math.abs(layout.tabBarH - (49 + bottomInset)) < 0.5,
        `${boardId} tabBar 总高应为 49 + ${bottomInset}: ${layout.tabBarH}`);
      assert.ok(Math.abs(layout.bodyH - (screenH - 49 - bottomInset)) < 0.5,
        `${boardId} device-layer-body 高度应扣减 tabBar 与底部安全区: ${layout.bodyH}`);
      assert.ok(Math.abs(layout.tabBarBottom - layout.screenBottom) < 0.5,
        `${boardId} tabBar 背景应延伸至屏幕底边`);
      for (const h of layout.tabHeights) {
        assert.ok(Math.abs(h - 49) < 0.5, `${boardId} 图标行高度应保持 49px: ${h}`);
      }
      assert.ok(layout.maxTabBottom <= layout.screenBottom - bottomInset * layout.scale + 0.5,
        `${boardId} 图标行底边必须 <= 屏幕底边 - ${bottomInset}px 安全区`);
      if (bottomInset > 0) {
        assert.ok(Math.abs(layout.homeH - bottomInset) < 0.5, `${boardId} Home 条高度应为 ${bottomInset}: ${layout.homeH}`);
        assert.ok(layout.maxTabBottom <= layout.homeTop + 0.5,
          `${boardId} 图标行底边不能压入 Home 条区域`);
        assert.notEqual(layout.tabBarBg, 'rgba(0, 0, 0, 0)', `${boardId} tabBar 应有实色背景延伸到底边`);
      }
      return layout;
    };

    // 1. 验证 iPhone 14 与 Pixel 8 底部 Tab 栏安全区适配、Layer 0 安全区与 P25 锚点坐标
    await b.wait(`${board('b-app')} [data-link-lead="l-anchor"] .flow-link-dot`);
    const layer0Info = await b.evaluate(() => {
      const boardEl = document.querySelector('[data-board="b-app"]');
      const tabbar = boardEl.querySelector('.device-tabbar');
      const activeTab = tabbar?.querySelector('[data-tab-active="true"]');
      const leadDot = boardEl.querySelector('[data-link-lead="l-anchor"] .flow-link-dot');
      const strip = boardEl.querySelector('.device-status');
      return {
        tabHeight: tabbar?.offsetHeight,
        activeId: activeTab?.dataset.tabId,
        leadCy: leadDot ? Number(leadDot.getAttribute('cy')) : null,
        stripBg: strip ? getComputedStyle(strip).backgroundColor : null,
      };
    });
    assert.equal(layer0Info.tabHeight, 83);
    assert.equal(layer0Info.activeId, 'home');
    assert.equal(layer0Info.stripBg, 'rgb(18, 52, 86)', '主层应用宿主状态栏声明色 #123456');
    assert.ok(layer0Info.leadCy !== null && layer0Info.leadCy > 650 && layer0Info.leadCy < 761,
      'P25 锚点位置应在内容区底部且不落入 Tab 栏: ' + layer0Info.leadCy);
    await assertTabBarSafeArea('b-app', 34, 844);
    const frame0Safe = await evalTopFrame(`({
      bottom: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-bottom').trim(),
      innerH: window.innerHeight,
    })`);
    assert.equal(frame0Safe.bottom, '0px', '主 Tab 层 iframe bottom safeArea 置 0');
    assert.equal(frame0Safe.innerH, 761, '主 Tab 层视口高度扣除 Tab(49) 与底部安全区(34)=761');

    const androidFrameSelector = `${board('b-android')} .device-stack-layer[data-stack-top="true"] iframe`;
    if (!(await b.query(androidFrameSelector + '[data-miyoo-bridge="ready"]'))) {
      await b.evaluate(() => {
        document.querySelector('[data-board="b-android"] .board-title')?.click();
      });
      await b.wait(androidFrameSelector + '[data-miyoo-bridge="ready"]');
    }
    await assertTabBarSafeArea('b-android', 24, 915);
    const androidFrameSafe = await evalTopFrame(`({
      bottom: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-bottom').trim(),
      innerH: window.innerHeight,
    })`, androidFrameSelector);
    assert.equal(androidFrameSafe.bottom, '0px', 'Android 主 Tab 层 iframe bottom safeArea 置 0');
    assert.equal(androidFrameSafe.innerH, 842, 'Android 主 Tab 层视口高度扣除 Tab(49) 与底部手势区(24)=842');

    // 2. 点击未配置页面的 Tab「我的」，属性面板显示诊断；点击「购物袋」切换并保持第 1 层
    await b.click(`${board('b-app')} .device-tab[data-tab-id="me"]`);
    assert.equal((await readPropertiesStatus()).tab, '该 Tab 未配置页面', '显示未配置 Tab 诊断');
    assert.equal(await b.evaluate(() => document.querySelector('[data-board="b-app"] .device-tab[data-tab-active="true"]')?.dataset.tabId), 'home');

    await b.click(`${board('b-app')} .device-tab[data-tab-id="bag"]`);
    await waitStackSettled(0);
    await waitTopFrameValue(`document.getElementById('page-id')?.textContent`, 'BAG', '切换购物袋 Tab');
    const bagStatus = await readPropertiesStatus();
    assert.equal(bagStatus.tab, null, '切换有效 Tab 后清除未配置诊断');
    assert.equal(bagStatus.depth, 1);

    // 切回首页 Tab
    await b.click(`${board('b-app')} .device-tab[data-tab-id="home"]`);
    await waitStackSettled(0);
    await waitTopFrameValue(`document.getElementById('page-id')?.textContent`, 'HOME', '切回首页 Tab');

    // 3. 右键菜单：第 1 层时「返回上一页」置灰
    const boardPos = await b.point(`${board('b-app')} .board-title`);
    await b.clickAt(...boardPos, 'right');
    await b.wait('[role="menu"]');
    const backDisabledAt1 = await b.evaluate(() => {
      const btn = [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent.includes('返回上一页'));
      return Boolean(btn && (btn.disabled || btn.getAttribute('aria-disabled') === 'true'));
    });
    assert.equal(backDisabledAt1, true, '栈深 <= 1 时返回上一页置灰');
    await b.key('Escape');

    // 4. 点击进入二级页面，检查压栈、层间状态隔离（无 Tab、无宿主状态栏底色）、底层 inert
    await clickInTopFrame('[data-testid="go-detail"]');
    await waitStackSettled(1);
    assert.equal((await readPropertiesStatus()).depth, 2);
    const layer1Checks = await b.evaluate(() => {
      const layer0 = document.querySelector('[data-board="b-app"] .device-stack-layer[data-stack-layer="0"]');
      const layer1 = document.querySelector('[data-board="b-app"] .device-stack-layer[data-stack-layer="1"]');
      return {
        layer0Inert: layer0?.hasAttribute('inert'),
        layer1HasTab: Boolean(layer1?.querySelector('.device-tabbar')),
      };
    });
    assert.equal(layer1Checks.layer0Inert, true, '底层保持挂载且 inert');
    assert.equal(layer1Checks.layer1HasTab, false, '二级页面不继承 Tab 栏');
    await waitFor(async () => await b.evaluate(() => {
      const strip = document.querySelector('[data-board="b-app"] .device-status');
      return Boolean(strip && getComputedStyle(strip).backgroundColor !== 'rgb(18, 52, 86)');
    }), '二级页面状态栏不再是宿主 statusBarColor');

    // 5. 二级页面内 pushState 后返回：先消费页内历史，再弹栈回第 1 层
    await clickInTopFrame('[data-testid="push-local-state"]');
    await waitTopFrameValue(`document.getElementById('sub-state')?.textContent`, 'step-2', '页内 pushState 生效');
    await clickInTopFrame('[data-testid="back-btn"]');
    await waitTopFrameValue(`document.getElementById('sub-state')?.textContent`, 'base', '首次返回消费页内历史');
    assert.equal(await b.evaluate(() => document.querySelectorAll('[data-board="b-app"] .device-stack-layer').length), 2, '首次返回仍停留在第 2 层');

    await clickInTopFrame('[data-testid="back-btn"]');
    await waitStackSettled(0);
    assert.equal((await readPropertiesStatus()).depth, 1);

    // 6. 右键菜单「返回上一页」在栈深 > 1 时可用并弹栈
    await clickInTopFrame('[data-testid="go-detail"]');
    await waitStackSettled(1);
    await b.clickAt(...boardPos, 'right');
    await b.wait('[role="menu"]');
    await b.evaluate(() => {
      [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent.includes('返回上一页'))?.click();
    });
    await waitStackSettled(0);
    assert.equal((await readPropertiesStatus()).depth, 1);

    // 7. 压栈至上限 8 层、仅挂载 <= 3 个 iframe、第 9 次被拒绝并提示
    await clickInTopFrame('[data-testid="go-detail"]');
    await waitStackSettled(1);
    for (let depth = 3; depth <= 8; depth++) {
      await clickInTopFrame('[data-testid="next-layer"]');
      await waitStackSettled(depth - 1);
    }
    const maxCheck = await b.evaluate(() => ({
      iframeCount: document.querySelectorAll('[data-board="b-app"] .device-stack iframe').length,
      layerCount: document.querySelectorAll('[data-board="b-app"] .device-stack-layer').length,
    }));
    assert.ok(maxCheck.iframeCount <= 3, '最多同时挂载 3 层 iframe，实际: ' + maxCheck.iframeCount);
    assert.equal((await readPropertiesStatus()).depth, 8);

    await clickInTopFrame('[data-testid="next-layer"]');
    await delay(300);
    assert.equal((await readPropertiesStatus()).depth, 8, '第 9 次压栈被拒绝，栈深保持 8 层');

    // 8. 切换设备方向：保留 8 层页面栈，按新设备重发安全区
    const editStatus = await b.evaluate(async () => {
      const latestCanvas = await fetch(location.pathname.replace(/\/$/, '') + '/api/canvas').then(r => r.json());
      const res = await fetch(location.pathname.replace(/\/$/, '') + '/api/canvas', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'If-Match': `"${latestCanvas.etags.canvas}"` },
        body: JSON.stringify({ scene: 'b-app', changes: { device: 'iphone-15-pro', context: { orientation: 'landscape' } } }),
      });
      return res.status;
    });
    assert.equal(editStatus, 200, '切换设备与横屏请求成功');
    await waitTopFrameValue(`window.innerWidth`, 852, '切换为 iphone-15-pro 横屏后保留顶层并重算安全区');
    assert.equal((await readPropertiesStatus()).depth, 8);

    // 9. live 预算卸载恢复：先缩放到 <0.25 卸载，再恢复缩放，仅挂载 1 层顶层 iframe 且只显示栈深
    await b.click('.workspace-zoom');
    await b.wait('[popover]:popover-open [role="menu"]');
    await b.evaluate(() => {
      const item = [...document.querySelectorAll('[popover]:popover-open [role="menuitem"]')].find(el => el.textContent.includes('25%'));
      item?.click();
    });
    await b.click('.workspace-zoom');
    await b.wait('[popover]:popover-open [role="menu"]');
    await b.evaluate(() => {
      const item = [...document.querySelectorAll('[popover]:popover-open [role="menuitem"]')].find(el => el.textContent.includes('缩小'));
      item?.click();
    });
    await waitFor(() => b.evaluate(() => document.querySelectorAll('[data-board="b-app"] iframe').length === 0), '缩小后 live 预算卸载全部 iframe');

    await b.click('.workspace-zoom');
    await b.wait('[popover]:popover-open [role="menu"]');
    await b.evaluate(() => {
      const item = [...document.querySelectorAll('[popover]:popover-open [role="menuitem"]')].find(el => el.textContent.includes('100%'));
      item?.click();
    });
    await waitFor(() => b.query(topFrameSelector + '[data-miyoo-bridge="ready"]'), '恢复缩放后顶层 iframe 恢复就绪');
    const restoredIframeCount = await b.evaluate(() => document.querySelectorAll('[data-board="b-app"] .device-stack iframe').length);
    assert.equal(restoredIframeCount, 1, '卸载恢复后仅重新挂载顶层');
    assert.equal((await readPropertiesStatus()).depth, 8, '卸载恢复后保持当前 8 层栈深');

    // 10. 私有参数放行：切回竖屏并逐层返回第 1 层，再验证 tokenId 放行与 monkey 压栈
    const resetStatus = await b.evaluate(async () => {
      const info = await fetch(location.pathname.replace(/\/$/, '') + '/api/canvas').then(r => r.json());
      const res = await fetch(location.pathname.replace(/\/$/, '') + '/api/canvas', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'If-Match': `"${info.etags.canvas}"` },
        body: JSON.stringify({ scene: 'b-app', changes: { device: 'iphone-14', context: { orientation: 'portrait' } } }),
      });
      return res.status;
    });
    assert.equal(resetStatus, 200, '切回竖屏请求成功');
    await waitTopFrameValue(`window.innerWidth`, 390, '切回 iphone-14 竖屏后重算安全区');
    await waitStackSettled(7);
    for (let i = 0; i < 7; i++) {
      await clickInTopFrame('[data-testid="back-btn"]');
      await waitStackSettled(6 - i);
    }
    await waitFor(() => b.query(`${board('b-app')} .device-tab[data-tab-id="home"]`), '回到主 Tab 层');
    await clickInTopFrame('[data-testid="go-tokenid"]');
    await waitTopFrameValue(`document.getElementById('page-id')?.textContent`, 'DETAIL', 'tokenId 参数放行在当前层跳转');
    assert.equal((await readPropertiesStatus()).depth, 1);

    await b.click(`${board('b-app')} .device-tab[data-tab-id="home"]`);
    await waitStackSettled(0);
    await waitTopFrameValue(`document.getElementById('page-id')?.textContent`, 'HOME', '切回首页测试 monkey 参数');
    await clickInTopFrame('[data-testid="go-monkey"]');
    await waitStackSettled(1);
    assert.equal((await readPropertiesStatus()).depth, 2);

    assert.deepEqual(b.consoleIssues.filter(item => item.level === 'error' || !item.text?.includes('favicon')), [], '控制台无未预期错误');
    console.log('P24b E2E app-host 验证全部通过');
  });
} finally {
  if (app) {
    app.server.closeAllConnections();
    await app.close();
  }
  upstream.close();
  await removeTempDir(tempRoot);
}
