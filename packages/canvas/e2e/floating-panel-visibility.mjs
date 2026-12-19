import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { projectIdFor } from '../../server/src/project-location.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const source = new URL('../test/fixtures/dense-v0/', import.meta.url);
const plane = '.canvas-plane';
const first = '[data-board="board-1"]';
const frame = first + ' iframe';
const inspector = '#canvas-inspector';
const action = label => `button[aria-label="${label}"]`;

const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-floating-vis-')));
const homeDir = path.join(root, 'home');
const project = path.join(root, 'project');
const profileDir = path.join(root, 'profile');
const chromeDir = path.join(root, 'chrome');
process.env.MIYOO_HOME = homeDir;

await Promise.all([
  mkdir(homeDir, { recursive: true }),
  cp(new URL('canvas/', source), path.join(project, 'canvas'), { recursive: true }),
  mkdir(profileDir, { recursive: true }),
  mkdir(chromeDir, { recursive: true }),
]);

async function waitPanelOpacity(b, expected, label) {
  await waitFor(() => b.evaluate(target => {
    const node = document.querySelector('#canvas-inspector');
    if (!node) return false;
    const style = getComputedStyle(node);
    const wantsHidden = target === '0';
    return style.opacity === target &&
      (wantsHidden ? style.pointerEvents === 'none' : style.pointerEvents !== 'none');
  }, expected), label);
}

async function getBoardRatio(b, boardSelector = first) {
  return b.evaluate(sel => {
    const vp = document.querySelector('.canvas-plane').getBoundingClientRect();
    const target = document.querySelector(sel).getBoundingClientRect();
    const tArea = Math.max(0, target.width) * Math.max(0, target.height);
    const vArea = Math.max(0, vp.width) * Math.max(0, vp.height);
    const base = Math.min(tArea, vArea);
    if (!base) return 0;
    const w = Math.max(0, Math.min(target.right, vp.right) - Math.max(target.left, vp.left));
    const h = Math.max(0, Math.min(target.bottom, vp.bottom) - Math.max(target.top, vp.top));
    return (w * h) / base;
  }, boardSelector);
}

async function getViewportPan(b) {
  return b.evaluate(() => {
    const el = document.querySelector('.react-flow__viewport');
    const m = new DOMMatrixReadOnly(el?.style.transform || undefined);
    return { x: m.e, y: m.f, z: m.a };
  });
}

async function panBy(b, dx, dy = 0) {
  const point = await b.evaluate(() => {
    const r = document.querySelector('.canvas-plane').getBoundingClientRect();
    return [r.left + 120, r.top + 120];
  });
  await b.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point[0], y: point[1], deltaX: dx, deltaY: dy });
}

async function setCamera(b, targetX, targetY) {
  const cur = await getViewportPan(b);
  await panBy(b, cur.x - targetX, cur.y - targetY);
  await waitFor(() => b.evaluate(({ tx, ty }) => {
    const el = document.querySelector('.react-flow__viewport');
    const m = new DOMMatrixReadOnly(el?.style.transform || undefined);
    return Math.abs(m.e - tx) <= 2 && Math.abs(m.f - ty) <= 2;
  }, { tx: targetX, ty: targetY }), '镜头平移到位');
}

const upstream = createServer(async (request, response) => {
  if (new URL(request.url, 'http://localhost').pathname !== '/inspect') return response.writeHead(404).end();
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(await readFile(new URL('inspect.html', source)));
});

let app;
try {
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const canvas = JSON.parse(await readFile(new URL('canvas/canvas.json', source)));
  delete canvas.scenes[0].poster;
  canvas.scenes[0].source = { kind: 'url', service: 'design', path: '/inspect' };
  await Promise.all([
    writeFile(path.join(project, 'canvas', 'canvas.json'), JSON.stringify(canvas, null, 2)),
    writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
      schema: 'miyoo/0',
      id: projectIdFor(project),
      services: [{ id: 'design', origin: `http://127.0.0.1:${upstream.address().port}` }],
    }, null, 2)),
  ]);
  app = await start({ project, profile: profileDir, port: 0 });
  const viewKey = 'miyoo-canvas-view:' + app.projectId;
  await withBrowser(chromeDir, async b => {
    await b.call('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await b.call('Page.addScriptToEvaluateOnNewDocument', {
      source: `if (window === window.top) {
        localStorage.setItem(${JSON.stringify(viewKey)}, ${JSON.stringify(JSON.stringify({
          sceneId: 'flow-1',
          views: { 'flow-1': { x: 420, y: 140, zoom: 0.8 } },
        }))});
      }`,
    });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(frame + '[data-miyoo-bridge="ready"]');

    // 1. 首次加载：preview 模式虽默认选中第一块画板，但面板保持收起。
    assert.equal(await b.query(plane + '[data-mode="preview"]'), true);
    assert.equal(await b.query('#canvas-inspector[inert]'), true, '首次加载属性面板应保持收起');
    if (await b.query('#desktop-scenes:not([inert])')) await b.click(action('切换场景菜单'));
    await b.wait('#desktop-scenes[inert]');
    assert.equal(await b.query('.canvas-controls button[aria-label="预览 / 抓手"]'), true, '右侧工具栏首个按钮恢复为抓手');
    assert.equal(await b.query('.canvas-controls button[aria-label="属性编辑"] [data-glyph="MousePointer2"]'), true, '右侧工具栏第二个按钮恢复为鼠标箭头');
    assert.equal(await b.query('.canvas-controls button[aria-pressed="true"]'), false, '默认常态下右侧工具栏不选中任何图标');
    await b.focus(plane);
    await b.keyEvent(' ');
    await b.wait('.canvas-controls button[aria-label="预览 / 抓手"][aria-pressed="true"]');
    await b.keyEvent(' ', 0, 'keyUp');
    await b.wait('.canvas-controls button[aria-label="预览 / 抓手"][aria-pressed="false"]');

    // 2. preview 模式下选中画板不自动打开信息面板；点击标题右侧入口图标后打开跟随属性面板（BoardProperties）。
    await b.click(first + ' .board-title');
    assert.equal(await b.query('#canvas-inspector[inert]'), true, '未固定时选中画板不应自动弹出信息面板');
    await b.click(first + ' [data-testid="board-title-info"]');
    await b.wait('#canvas-inspector.desktop-panel--floating[data-floating-side]:not([inert])');
    await b.wait('#canvas-inspector .ui-board-properties [aria-label="画板宽度"]');
    assert.equal(await b.query(plane + '[data-mode="preview"]'), true, '打开画板属性面板不应强制切到 V 模式');

    const titlePos = await b.evaluate(sel => {
      const heading = document.querySelector(sel + ' .board-heading');
      const title = document.querySelector(sel + ' .board-title');
      const row = document.querySelector(sel + ' .board-title-row');
      const info = document.querySelector(sel + ' [data-testid="board-title-info"]');
      const surface = document.querySelector(sel + ' .board-surface');
      const hRect = heading.getBoundingClientRect();
      const rRect = row.getBoundingClientRect();
      const iRect = info.getBoundingClientRect();
      const sRect = surface.getBoundingClientRect();
      return {
        headingBg: getComputedStyle(heading).backgroundColor,
        titleBg: getComputedStyle(title).backgroundColor,
        outsideRightGap: iRect.left - sRect.right,
        topDiff: Math.abs(iRect.top - sRect.top),
        headingWidthDiff: Math.abs(hRect.width - sRect.width),
        rowGap: sRect.top - rRect.bottom,
        hoverAnchor: [rRect.left + 12, rRect.top + rRect.height / 2],
      };
    }, first);
    assert.equal(titlePos.headingBg, 'rgba(0, 0, 0, 0)', '画板标题栏容器应透明无底色');
    assert.equal(titlePos.titleBg, 'rgba(0, 0, 0, 0)', '画板标题按钮应透明无底色');
    assert.ok(titlePos.headingWidthDiff <= 1.5, `画板标题栏应与画板同宽，实测差值 ${titlePos.headingWidthDiff}`);
    assert.ok(titlePos.outsideRightGap >= 4, `右侧 (i) 按钮应位于画板右缘外侧，实测间距 ${titlePos.outsideRightGap}`);
    assert.ok(titlePos.topDiff <= 1.5, `右侧 (i) 按钮应与画板顶边齐平，实测差值 ${titlePos.topDiff}`);
    assert.ok(titlePos.rowGap >= 6, `标题行与画板顶边应保留舒适间距，实测 ${titlePos.rowGap}`);
    await b.mouse('mouseMoved', ...titlePos.hoverAnchor, 'none');
    assert.equal(await b.evaluate(sel => getComputedStyle(document.querySelector(sel + ' .board-title')).backgroundColor, first),
      'rgba(0, 0, 0, 0)', '画板标题悬停时仍应保持透明无底色');

    // 3. 验证旧「属性 / 修改单」已移除；真实创建待改项后通过左下角「修改单」胶囊开关底部浮层，再点画板打开跟随 BoardProperties。
    assert.equal(await b.query(action('属性 / 修改单')), false, '旧属性 / 修改单按钮应已移除');
    if (await b.query('#canvas-inspector:not([inert])')) {
      await b.click('#canvas-inspector button[aria-label="关闭检查器"]');
      await b.wait('#canvas-inspector[inert]');
    }
    await b.key('c');
    await b.wait(plane + '[data-mode="comment"]');
    const pinPoint = await b.evaluate(sel => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return [r.left + r.width * 0.15, r.top + r.height * 0.15];
    }, frame);
    await b.clickAt(...pinPoint);
    await b.wait('[data-testid="inline-comment-composer"]');
    await b.insert('调整细节间距');
    await b.key('Enter');
    await b.wait('[data-testid="inline-comment-bubble"]');
    await b.key('Escape');
    await b.key('Escape');
    await b.wait(plane + '[data-mode="preview"]');

    await b.wait('[data-testid="change-sheet-trigger"]');
    await b.click('[data-testid="change-sheet-trigger"]');
    await b.wait('#unified-change-sheet-popover[data-testid="unified-change-sheet"]');
    await b.click('[data-testid="change-sheet-trigger"]');
    await waitFor(async () => !(await b.query('#unified-change-sheet-popover')), '再次点击左下角胶囊收起修改单');
    assert.equal(await b.query('#canvas-inspector[inert]'), true, '收起修改单后右侧检查器仍保持关闭');

    await b.click(first + ' [data-testid="board-title-info"]');
    await b.wait('#canvas-inspector.desktop-panel--floating:not([inert])');
    await b.wait('#canvas-inspector .ui-board-properties [aria-label="画板宽度"]');

    // 4. 出视口隐藏（< 20% 淡出且 pointer-events: none、节点仍在 DOM），回到 ≥ 30% 恢复。
    const baseCam = await getViewportPan(b);
    const boardBox = await b.evaluate(sel => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { left: r.left, width: r.width };
    }, first);
    // 左边缘出视口：让画板仅剩 10% 可见
    const hideDelta = Math.round(boardBox.left + boardBox.width * 0.9);
    await panBy(b, hideDelta);
    await waitFor(async () => await getBoardRatio(b) < 0.2, '画板可见比例降到 20% 以下');
    await b.wait('#canvas-inspector[inert][data-floating-hidden="true"]');
    await waitPanelOpacity(b, '0', '出视口后面板淡出且禁用指针');
    assert.equal(await b.query(inspector), true, '隐藏后面板节点仍挂载在 DOM');

    await panBy(b, -hideDelta);
    await waitFor(async () => await getBoardRatio(b) >= 0.3, '画板可见比例回到 30% 以上');
    await b.wait('#canvas-inspector:not([inert]):not([data-floating-hidden])');
    await waitPanelOpacity(b, '1', '回到视口后面板恢复显示');

    // 5. 滞回区间（20%–30%）来回平移，状态变化次数 <= 1；从隐藏态进入 20%–30% 仍须保持隐藏，能拦住「<20% 隐藏、≥20% 恢复」。
    const ratio22 = Math.round(boardBox.left + boardBox.width * 0.78);
    const ratio28 = Math.round(boardBox.left + boardBox.width * 0.72);
    // 5a. 从可见态进入 20%–30% 来回平移：保持可见，变化次数 <= 1。
    await b.evaluate(() => {
      window.__floatingHiddenChanges = 0;
      const node = document.querySelector('#canvas-inspector');
      window.__floatingHiddenLast = node.hasAttribute('data-floating-hidden');
      window.__floatingObserver = new MutationObserver(() => {
        const cur = node.hasAttribute('data-floating-hidden');
        if (cur !== window.__floatingHiddenLast) {
          window.__floatingHiddenLast = cur;
          window.__floatingHiddenChanges += 1;
        }
      });
      window.__floatingObserver.observe(node, { attributes: true, attributeFilter: ['data-floating-hidden'] });
    });
    await setCamera(b, baseCam.x - ratio22, baseCam.y);
    await setCamera(b, baseCam.x - ratio28, baseCam.y);
    await setCamera(b, baseCam.x - ratio22, baseCam.y);
    await setCamera(b, baseCam.x - ratio28, baseCam.y);
    const visibleChanges = await b.evaluate(() => {
      window.__floatingObserver.disconnect();
      return window.__floatingHiddenChanges;
    });
    assert.ok(visibleChanges <= 1, `可见态滞回区间来回平移状态变化次数应 <= 1，实际为 ${visibleChanges}`);

    // 5b. 先移到 < 20% 隐藏，再回到 20%–30% 来回平移：仍必须保持隐藏（changes === 0 且 data-floating-hidden 仍在）。
    await setCamera(b, baseCam.x - hideDelta, baseCam.y);
    await b.wait('#canvas-inspector[inert][data-floating-hidden="true"]');
    await b.evaluate(() => {
      window.__floatingHiddenChanges = 0;
      const node = document.querySelector('#canvas-inspector');
      window.__floatingHiddenLast = node.hasAttribute('data-floating-hidden');
      window.__floatingObserver = new MutationObserver(() => {
        const cur = node.hasAttribute('data-floating-hidden');
        if (cur !== window.__floatingHiddenLast) {
          window.__floatingHiddenLast = cur;
          window.__floatingHiddenChanges += 1;
        }
      });
      window.__floatingObserver.observe(node, { attributes: true, attributeFilter: ['data-floating-hidden'] });
    });
    await setCamera(b, baseCam.x - ratio22, baseCam.y);
    await setCamera(b, baseCam.x - ratio28, baseCam.y);
    await setCamera(b, baseCam.x - ratio22, baseCam.y);
    await setCamera(b, baseCam.x - ratio28, baseCam.y);
    const hiddenChanges = await b.evaluate(() => {
      window.__floatingObserver.disconnect();
      return window.__floatingHiddenChanges;
    });
    assert.equal(hiddenChanges, 0, `隐藏态进入 20%–30% 滞回区间不应提前恢复，实际变化次数 ${hiddenChanges}`);
    assert.equal(await b.query('#canvas-inspector[inert][data-floating-hidden="true"]'), true, '隐藏态在 20%–30% 区间仍须保持隐藏');

    // 5c. 面板隐藏时打开全局浮层（工具栏缩放菜单）不应取消隐藏。
    await b.click('button.workspace-zoom');
    await b.wait('[role="menu"]');
    await b.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await b.query('#canvas-inspector[inert][data-floating-hidden="true"]'), true, '打开工具栏缩放菜单不应让已隐藏面板取消隐藏');
    await b.key('Escape');
    await b.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

    await setCamera(b, baseCam.x, baseCam.y);
    await waitPanelOpacity(b, '1', '恢复初始位置后面板可见');

    // 6. 隐藏前记录滚动位置与展开分组状态，恢复后保持不变。
    const sectionBtn = '#canvas-inspector .ui-board-properties [aria-label="设备"] button.ui-section-header';
    await b.wait(sectionBtn + '[aria-expanded="true"]');
    await b.focus(sectionBtn);
    await b.key('Enter');
    await b.wait(sectionBtn + '[aria-expanded="false"]');
    await b.focus(plane);
    await b.evaluate(() => {
      const content = document.querySelector('#canvas-inspector .inspector-content');
      if (content) content.scrollTop = 24;
    });
    const scrollBefore = await b.evaluate(() => document.querySelector('#canvas-inspector .inspector-content')?.scrollTop ?? 0);
    await panBy(b, hideDelta);
    await b.wait('#canvas-inspector[inert][data-floating-hidden="true"]');
    await panBy(b, -hideDelta);
    await b.wait('#canvas-inspector:not([inert]):not([data-floating-hidden])');
    const scrollAfter = await b.evaluate(() => document.querySelector('#canvas-inspector .inspector-content')?.scrollTop ?? 0);
    assert.equal(scrollAfter, scrollBefore, '隐藏恢复后滚动位置不变');
    assert.equal(await b.query(sectionBtn + '[aria-expanded="false"]'), true, '隐藏恢复后分组展开状态不变');
    await b.click(sectionBtn);

    // 7. 输入框有焦点时平移出视口不隐藏，失焦后再隐藏。
    const widthInput = '#canvas-inspector input[aria-label="画板宽度"]';
    await b.focus(widthInput);
    await panBy(b, hideDelta);
    await waitFor(async () => await getBoardRatio(b) < 0.2, '聚焦输入时画板出视口');
    await b.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await b.query('#canvas-inspector[data-floating-hidden]'), false, '输入框有焦点时不隐藏');
    await b.focus(plane);
    await b.wait('#canvas-inspector[inert][data-floating-hidden="true"]');
    await panBy(b, -hideDelta);
    await b.wait('#canvas-inspector:not([inert]):not([data-floating-hidden])');

    // 8. 下拉打开时平移出视口不隐藏，关闭下拉且失焦后再隐藏。
    const deviceSelect = '#canvas-inspector .ui-board-properties [role="combobox"]';
    await b.click(deviceSelect);
    await b.wait('[role="listbox"]');
    await panBy(b, hideDelta);
    await waitFor(async () => await getBoardRatio(b) < 0.2, '下拉打开时画板出视口');
    await b.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await b.query('#canvas-inspector[data-floating-hidden]'), false, '下拉打开时不隐藏');
    await b.key('Escape');
    await b.focus(plane);
    await b.wait('#canvas-inspector[inert][data-floating-hidden="true"]');
    await panBy(b, -hideDelta);
    await b.wait('#canvas-inspector:not([inert]):not([data-floating-hidden])');

    // 9. 固定右侧与抽屉布局下不隐藏，且点击固定/取消固定具备平滑位移动效。
    await b.click(action('固定到右侧'));
    await b.wait('#canvas-inspector.desktop-panel--right:not([inert])');
    const pinAnimated = await b.evaluate(() => {
      const node = document.querySelector('#canvas-inspector');
      return node.getAnimations().some(a => a.playState === 'running' || a.playState === 'finished');
    });
    assert.equal(pinAnimated, true, '点击「固定到右侧」应触发平滑位移动效');
    await panBy(b, hideDelta);
    await waitFor(async () => await getBoardRatio(b) < 0.2, '固定模式下画板出视口');
    await b.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await b.query('#canvas-inspector[inert]'), false, '固定到右侧时不隐藏');
    await panBy(b, -hideDelta);
    await b.click(action('取消固定'));
    await b.wait('#canvas-inspector.desktop-panel--floating:not([inert])');

    await b.call('Emulation.setDeviceMetricsOverride', {
      width: 460, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await b.wait('dialog.workspace-review-drawer[open]');
    await panBy(b, hideDelta);
    await b.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await b.query('dialog.workspace-review-drawer[open]'), true, '抽屉布局下不隐藏');
    await panBy(b, -hideDelta);
    await b.call('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await b.wait('#canvas-inspector.desktop-panel--floating:not([inert])');

    // 10. 160% 缩放选中大于视口的画板：面板始终可见。
    await b.click(action('聚焦当前页面'));
    await b.click('button.workspace-zoom');
    await b.wait('[role="menu"]');
    await b.evaluate(() => {
      const items = [...document.querySelectorAll('[role="menuitem"]')];
      items.find(el => el.textContent.trim() === '150%')?.click();
    });
    await waitFor(async () => (await getViewportPan(b)).z >= 1.49, '缩放到 150%');
    await b.wait(plane + ':not([data-camera-moving])');
    // 画板可在视口中部；跨源页面内的滚轮不会冒泡到父画布。
    const wheelPoint = await b.evaluate(() => {
      const rect = document.querySelector('.canvas-plane').getBoundingClientRect();
      for (const fy of [.5, .25, .75, .1, .9]) {
        for (const fx of [.5, .25, .75, .1, .9]) {
          const x = rect.left + rect.width * fx, y = rect.top + rect.height * fy;
          const hit = document.elementFromPoint(x, y);
          if (hit?.matches('.react-flow__pane, .canvas-plane')) return { x, y, target: hit.className };
        }
      }
    });
    assert.ok(wheelPoint, '150% 视口内须有可用的画布空白处');
    const zoomBefore = await getViewportPan(b);
    await b.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: wheelPoint.x, y: wheelPoint.y,
      deltaX: 0, deltaY: -120, modifiers: 2 });
    try {
      await waitFor(async () => (await getViewportPan(b)).z >= 1.59, '缩放到 ≥ 160%');
    } finally {
      console.log('实测 画布滚轮命中和缩放', wheelPoint, zoomBefore.z, (await getViewportPan(b)).z);
    }
    await b.click(action('聚焦当前页面'));
    await waitFor(() => b.evaluate(() => Boolean(document.querySelector('[data-board="board-1"]'))), '高缩放下画板在视口内');
    await waitPanelOpacity(b, '1', '高缩放选中大画板时面板保持可见');

    // 11. reduced-motion 下无位移过渡动画。
    await b.call('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    const reducedTransition = await b.evaluate(() => {
      const node = document.querySelector('#canvas-inspector');
      return getComputedStyle(node).transitionProperty;
    });
    assert.ok(!reducedTransition.includes('transform') && !reducedTransition.includes('translate'),
      `reduced-motion 下不应有位移过渡，实际为 ${reducedTransition}`);

    // 12. 选中元素（edit 模式）：画板边缘出视口但元素可见时不隐藏。
    await b.call('Emulation.setEmulatedMedia', { features: [] });
    await b.focus(plane);
    if (!await b.query(plane + '[data-mode="edit"]')) await b.click(action('属性编辑'));
    await b.wait(plane + '[data-mode="edit"]');
    await b.click(action('聚焦当前页面'));
    await b.wait(frame + '[data-interactive="true"]');
    // 此段要点选具体元素，不能用聚焦过程中的瞬时倍率换算点击坐标。
    await b.wait(plane + ':not([data-camera-moving])');
    const { frameTree } = await b.call('Page.getFrameTree');
    const child = frameTree.childFrames?.find(({ frame }) => new URL(frame.url).pathname === '/inspect')?.frame;
    const expr = `JSON.stringify(document.querySelector('#detail-3').getBoundingClientRect())`;
    let rectJson;
    if (child) {
      const { executionContextId } = await b.call('Page.createIsolatedWorld', { frameId: child.id, worldName: 'miyoo-fv' });
      const reply = await b.call('Runtime.evaluate', { contextId: executionContextId, returnByValue: true, expression: expr });
      rectJson = reply.result.value;
    } else {
      const { targetInfos } = await b.call('Target.getTargets');
      const target = targetInfos.find(info => info.type === 'iframe' && new URL(info.url).pathname === '/inspect');
      assert.ok(target, '载入检查器示例页');
      const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      try {
        const reply = await b.call('Runtime.evaluate', { returnByValue: true, expression: expr }, sessionId);
        rectJson = reply.result.value;
      } finally {
        await b.call('Target.detachFromTarget', { sessionId });
      }
    }
    const innerRect = JSON.parse(rectJson);
    const frameRect = await b.evaluate(sel => {
      const node = document.querySelector(sel);
      const r = node.getBoundingClientRect();
      return { left: r.left, top: r.top, scaleX: r.width / node.offsetWidth, scaleY: r.height / node.offsetHeight };
    }, frame);
    const x = frameRect.left + (innerRect.left + innerRect.width / 2) * frameRect.scaleX;
    const y = frameRect.top + (innerRect.top + innerRect.height / 2) * frameRect.scaleY;
    assert.equal(await b.evaluate((x, y, frame) => document.elementFromPoint(x, y)?.matches(frame), x, y, frame),
      true, '选取点必须命中实时画板');
    await b.clickAt(x, y);
    await b.wait('#canvas-inspector .canvas-style-inspector');
    await b.wait('#canvas-inspector.desktop-panel--floating:not([inert]):not([data-floating-hidden])');
    const edgePan = await b.evaluate(() => {
      const vp = document.querySelector('.canvas-plane').getBoundingClientRect();
      const b1 = document.querySelector('[data-board="board-1"]').getBoundingClientRect();
      return Math.round(b1.top - vp.top + 20);
    });
    await panBy(b, 0, edgePan);
    await b.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await b.query('#canvas-inspector[data-floating-hidden]'), false, '画板边缘出视口但选中元素可见时不隐藏');

    console.log('实测 #9/#11 跟随属性面板解耦 V 工具与出视口滞回显隐全部通过');
  });
} finally {
  await app?.close?.();
  upstream.close();
  await removeTempDir(root);
}
