import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const meta = 4;
const ctrl = 2;
const shift = 8;
const mod = process.platform === 'darwin' ? meta : ctrl;
const plane = '.canvas-plane';
const inspector = '#canvas-inspector:not([inert])';
const sectionSel = id => `[data-section="${id}"]`;
const sectionTitle = id => `${sectionSel(id)} [data-testid="section-title"]`;
const boardTitle = id => `[data-board="${id}"] .board-title`;
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-sections-e2e-'));
const project = path.join(temporary, 'project');
const canvasDir = path.join(project, 'canvas');
const assetsDir = path.join(project, 'assets');
await Promise.all([mkdir(canvasDir, { recursive: true }), mkdir(assetsDir, { recursive: true })]);

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="480"><rect width="320" height="480" fill="#e2e8f0"/></svg>';
await writeFile(path.join(assetsDir, 'screen.svg'), svg);

const initialCanvas = {
  schema: 'miyoo/0',
  title: 'Section 验收',
  groups: [
    { id: 'sec-a', title: '登录流程', kind: 'section', nav: false },
    { id: 'sec-empty', title: '空分组', kind: 'section', nav: false },
    { id: 'scene-main', title: '主场景', kind: 'flow' },
  ],
  pages: [],
  scenes: [
    { id: 'b1', parent: 'sec-a', title: '登录', source: { kind: 'image', src: 'assets/screen.svg' }, device: { w: 320, h: 480 } },
    { id: 'b2', parent: 'sec-a', title: '注册', source: { kind: 'image', src: 'assets/screen.svg' }, device: 'iphone-15-pro' },
    { id: 'b-sc-1', parent: 'scene-main', title: '场景首页', source: { kind: 'image', src: 'assets/screen.svg' }, device: { w: 320, h: 480 } },
  ],
  links: [
    { id: 'l1', from: 'b1', to: 'b2', kind: 'flow' },
    { id: 'l-cross', from: 'b1', to: 'b-sc-1', kind: 'navigate' },
  ],
};

const initialLayout = {
  schema: 'miyoo/0',
  nodes: {
    'sec-a': { x: 0, y: 0, w: 1120, h: 1100 },
    b1: { x: 100, y: 144 },
    b2: { x: 580, y: 144 },
    'sec-empty': { x: 1440, y: 0, w: 480, h: 360 },
    'scene-main': { x: 0, y: 1500 },
    'b-sc-1': { x: 0, y: 0 },
  },
  view: { x: -80, y: -120, zoom: 0.45 },
};

const canvasFile = path.join(canvasDir, 'canvas.json');
const layoutFile = path.join(canvasDir, 'layout.json');
await Promise.all([
  writeFile(canvasFile, JSON.stringify(initialCanvas, null, 2) + '\n'),
  writeFile(layoutFile, JSON.stringify(initialLayout, null, 2) + '\n'),
]);

const app = await start({ project, port: 0 });

async function dblClick(b, selector) {
  await b.wait(selector);
  const [x, y] = await b.point(selector);
  await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 2 });
  await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 2 });
}

async function dragBy(b, selector, dx, dy) {
  await b.wait(selector);
  const [x, y] = await b.point(selector);
  await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  const steps = 6;
  for (let i = 1; i <= steps; i++) {
    await b.call('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: x + (dx * i) / steps,
      y: y + (dy * i) / steps,
      button: 'left',
      buttons: 1,
    });
  }
  await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x + dx, y: y + dy, button: 'left', buttons: 0, clickCount: 1 });
}

async function waitRafs(b, count = 3) {
  await b.evaluate(n => new Promise(resolve => {
    let left = n;
    const step = () => {
      left -= 1;
      if (left <= 0) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }), count);
}

async function startBoardTrack(b, boardId) {
  await b.evaluate(id => {
    const samples = [];
    let active = true;
    let rafId = 0;
    const capture = () => {
      const el = document.querySelector(`[data-board="${id}"]`);
      if (!el) return;
      const r = el.getBoundingClientRect();
      samples.push({ x: r.left, y: r.top });
    };
    const root = document.querySelector('.react-flow__nodes') || document.body;
    const observer = new MutationObserver(() => {
      if (active) capture();
    });
    observer.observe(root, { attributes: true, subtree: true, childList: true });
    const tick = () => {
      if (!active) return;
      capture();
      rafId = requestAnimationFrame(tick);
    };
    capture();
    rafId = requestAnimationFrame(tick);
    window.__miyooBoardTrack = {
      stop() {
        active = false;
        cancelAnimationFrame(rafId);
        observer.disconnect();
        capture();
        return samples;
      },
    };
  }, boardId);
}

async function stopBoardTrack(b, label) {
  const samples = await b.evaluate(() => {
    const out = window.__miyooBoardTrack?.stop?.() ?? [];
    delete window.__miyooBoardTrack;
    return out;
  });
  assert.ok(samples.length >= 2, `${label} 采样帧数不足: ${samples.length}`);
  const finalPos = samples[samples.length - 1];
  let maxFromFinal = 0;
  let maxStep = 0;
  for (let i = 0; i < samples.length; i++) {
    const dFinal = Math.hypot(samples[i].x - finalPos.x, samples[i].y - finalPos.y);
    if (dFinal > maxFromFinal) maxFromFinal = dFinal;
    if (i > 0) {
      const dStep = Math.hypot(samples[i].x - samples[i - 1].x, samples[i].y - samples[i - 1].y);
      if (dStep > maxStep) maxStep = dStep;
    }
  }
  assert.ok(
    maxFromFinal <= 2 && maxStep <= 2,
    `${label} 出现位置跳动: samples=${samples.length}, maxFromFinal=${maxFromFinal.toFixed(2)}px, maxStep=${maxStep.toFixed(2)}px`,
  );
  console.log(`逐帧连续性实测 [${label}]: samples=${samples.length}, maxFromFinal=${maxFromFinal.toFixed(2)}px, maxStep=${maxStep.toFixed(2)}px`);
  return { count: samples.length, maxFromFinal, maxStep };
}

try {
  await withBrowser(path.join(temporary, 'chrome'), async b => {
    const errors = [];
    b.on('Runtime.exceptionThrown', params => errors.push(params.exceptionDetails.exception?.description || 'exception'));
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/?scene=.' });
    await b.wait(plane + '[data-mode="preview"]');
    await b.wait(plane + '[data-board-move-enabled="true"]');

    // 1. 总览视角渲染 Section 容器、默认 24px 圆角、无框对齐标题与空分组虚线框；左侧栏无「全部场景」且未多分类时一级平铺
    await b.wait(sectionSel('sec-a'));
    await b.wait(sectionSel('sec-empty') + '[data-section-empty="true"]');
    const surfaceStyle = await b.evaluate(() => {
      const cap = document.querySelector('[data-section="sec-a"] .section-title-capsule');
      const capStyle = getComputedStyle(cap);
      const boardRow = document.querySelector('[data-board="b1"] .board-title-row');
      return {
        emptyBorderStyle: getComputedStyle(document.querySelector('[data-section="sec-empty"] .section-surface')).borderStyle,
        defaultRadius: getComputedStyle(document.querySelector('[data-section="sec-a"] .section-surface')).borderTopLeftRadius,
        capBorderW: capStyle.borderTopWidth,
        capBg: capStyle.backgroundColor,
        capShadow: capStyle.boxShadow,
        heightDiff: Math.abs(cap.getBoundingClientRect().height - boardRow.getBoundingClientRect().height),
        hasOverviewItem: Boolean(document.querySelector('.scene-nav-overview-item')),
        hasInlineDelete: Boolean(document.querySelector('[data-testid^="scene-delete-"]')),
        hasFlatNav: Boolean(document.querySelector('.scene-nav-flat[data-scene-nav-flat="true"]')),
        hasHardcodedGroupHeader: Boolean(document.querySelector('.scene-nav-group[aria-label="场景分组"]')),
      };
    });
    assert.equal(surfaceStyle.emptyBorderStyle, 'dashed', '空分组应渲染为虚线框');
    assert.equal(surfaceStyle.defaultRadius, '24px', 'Section 默认圆角应为 24px');
    assert.equal(surfaceStyle.capBorderW, '0px', 'Section 标题应去掉边框');
    assert.equal(surfaceStyle.capBg, 'rgba(0, 0, 0, 0)', 'Section 标题应去掉胶囊底色');
    assert.equal(surfaceStyle.capShadow, 'none', 'Section 标题应去掉胶囊阴影');
    assert.ok(surfaceStyle.heightDiff <= 1, `Section 标题高度应与画板标题一致，差值 ${surfaceStyle.heightDiff}`);
    assert.equal(surfaceStyle.hasOverviewItem, false, '左侧场景菜单不应包含「全部场景」入口');
    assert.equal(surfaceStyle.hasInlineDelete, false, '左侧场景菜单不应包含行内删除按钮');
    assert.equal(surfaceStyle.hasFlatNav, true, '未显式多分类时左侧场景应一级平铺展示');
    assert.equal(surfaceStyle.hasHardcodedGroupHeader, false, '不应强行渲染硬编码「场景分组」折叠头');
    const decouplingFlags = await b.evaluate(() => ({
      hasSceneBox: Boolean(document.querySelector('[data-section="scene-main"]')),
      navIds: [...document.querySelectorAll('.scene-nav [data-scene-order-id]')].map(el => el.dataset.sceneOrderId),
      hasSameLink: Boolean(document.querySelector('[data-link-id="l1"]')),
      hasCrossLink: Boolean(document.querySelector('[data-link-id="l-cross"]')),
    }));
    assert.equal(decouplingFlags.hasSceneBox, false, '顶层场景（kind=flow）不得被包成外层 Section 容器框');
    assert.deepEqual(decouplingFlags.navIds, ['scene-main'], '左侧导航仅展示场景，不展示 Section 也不生成 :ungrouped');
    assert.equal(decouplingFlags.hasSameLink, true, '同 Section 内部连线应正常渲染');
    assert.equal(decouplingFlags.hasCrossLink, false, '跨容器连线不得在画布渲染（原始数据仍保留）');
    assert.ok((await readJson(canvasFile)).links.some(l => l.id === 'l-cross'), '原始 canvas.json 应保留跨容器连线数据');

    // 1b. 验证自定义画板支持 8 向缩放手柄，固定设备预设画板严格不支持拖动缩放
    await b.click(boardTitle('b1'));
    await b.wait('[data-board="b1"][data-board-selected="true"]');
    const b1Handles = await b.evaluate(() => document.querySelectorAll('[data-board="b1"] [data-board-resize-handle]').length);
    assert.equal(b1Handles, 8, '自定义尺寸画板应显示 8 向缩放手柄');
    await b.click(boardTitle('b2'));
    await b.wait('[data-board="b2"][data-board-selected="true"]');
    const b2Handles = await b.evaluate(() => document.querySelectorAll('[data-board="b2"] [data-board-resize-handle]').length);
    assert.equal(b2Handles, 0, '固定设备预设画板严禁出现缩放手柄');

    // 拖动自定义画板右侧边缘调整宽度，再 Cmd+Z 撤销
    await b.click(boardTitle('b1'));
    await b.wait('[data-board="b1"] [data-board-resize-handle="e"]');
    await dragBy(b, '[data-board="b1"] [data-board-resize-handle="e"]', 45, 0);
    await waitFor(async () => ((await readJson(canvasFile)).scenes.find(s => s.id === 'b1')?.device?.w ?? 0) > 320, '自定义画板 8 向边缘拖动改宽并落盘');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('z', mod);
    await waitFor(async () => (await readJson(canvasFile)).scenes.find(s => s.id === 'b1')?.device?.w === 320, 'Cmd+Z 撤销自定义画板拖动缩放');

    // 2. 双击画板标题打开右侧面板并聚焦全选「标题」；再次双击保持打开不误关
    await dblClick(b, boardTitle('b1'));
    await b.wait(inspector);
    await waitFor(() => b.evaluate(() => {
      const el = document.activeElement;
      return el?.tagName === 'INPUT' && el.getAttribute('aria-label') === '标题' && el.selectionStart === 0 && el.selectionEnd === el.value.length;
    }), '双击画板标题后自动聚焦并全选标题输入框');

    await dblClick(b, boardTitle('b1'));
    await waitFor(() => b.evaluate(() => Boolean(document.querySelector('#canvas-inspector:not([inert])'))), '面板已打开时再次双击保持打开');

    // 3. 双击分组标题打开分组面板（无底部解散/删除按钮、无类型 kind 下拉框）、修改名称与圆角并撤销
    await dblClick(b, sectionTitle('sec-a'));
    await b.wait(`${inspector} [data-group-properties="sec-a"]`);
    const groupPanelFlags = await b.evaluate(() => ({
      hasOldButtons: Boolean(document.querySelector('[data-group-dissolve], [data-group-delete]')),
      hasKindSelector: Boolean(document.querySelector('[data-group-properties="sec-a"] [aria-label="类型"]')),
    }));
    assert.equal(groupPanelFlags.hasOldButtons, false, '分组属性面板应移除底部解散与删除按钮');
    assert.equal(groupPanelFlags.hasKindSelector, false, '分组属性面板应移除 kind 类型下拉框');
    await waitFor(() => b.evaluate(() => {
      const el = document.activeElement;
      return el?.tagName === 'INPUT' && el.getAttribute('aria-label') === '标题' && el.value === '登录流程' && el.selectionStart === 0 && el.selectionEnd === el.value.length;
    }), '双击分组标题后自动聚焦并全选分组标题');

    await b.call('Input.insertText', { text: '账号认证' });
    await b.key('Enter');
    await waitFor(async () => (await readJson(canvasFile)).groups.find(g => g.id === 'sec-a')?.title === '账号认证', '分组重命名落盘');
    await waitFor(() => b.evaluate(() => !document.querySelector('[data-group-properties] button[type="submit"]')), '重命名提交按钮消失');

    // 修改 Section 圆角为 48px 并实时生效，再 Cmd+Z 撤销圆角与重命名
    const radiusSel = `${inspector} [aria-label="分组圆角"]`;
    await b.wait(radiusSel);
    await b.click(radiusSel);
    const radiusOptPt = await waitFor(() => b.evaluate(() => {
      const item = [...document.querySelectorAll('[popover]:popover-open [role="option"]')]
        .find(node => node.textContent?.trim() === '48px');
      if (!item) return null;
      const r = item.getBoundingClientRect();
      return r.width > 0 ? [r.left + r.width / 2, r.top + r.height / 2] : null;
    }), '分组圆角下拉出现 48px 选项');
    await b.clickAt(...radiusOptPt);
    await waitFor(async () => (await readJson(canvasFile)).groups.find(g => g.id === 'sec-a')?.radius === 48, '分组圆角 48px 落盘');
    await waitFor(() => b.evaluate(() => getComputedStyle(document.querySelector('[data-section="sec-a"] .section-surface')).borderTopLeftRadius === '48px'), 'Section 圆角实时反映在 DOM');

    await b.key('Escape');
    await waitFor(() => b.evaluate(() => !document.querySelector('#canvas-inspector:not([inert])')), '关闭分组属性面板');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');
    await b.key('z', mod);
    await waitFor(async () => (await readJson(canvasFile)).groups.find(g => g.id === 'sec-a')?.radius === undefined, 'Cmd+Z 撤销分组圆角恢复默认 24px');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');
    await b.key('z', mod);
    await waitFor(async () => (await readJson(canvasFile)).groups.find(g => g.id === 'sec-a')?.title === '登录流程', 'Cmd+Z 撤销分组重命名');

    // 4. 整组拖动 Section 标题胶囊：仅更新 Section 自身坐标，子画板相对坐标不变
    const beforeLayout = await readJson(layoutFile);
    await dragBy(b, sectionTitle('sec-a'), 90, 45);
    await waitFor(async () => {
      const next = await readJson(layoutFile);
      return next.nodes['sec-a'].x !== beforeLayout.nodes['sec-a'].x || next.nodes['sec-a'].y !== beforeLayout.nodes['sec-a'].y;
    }, '拖动 Section 后坐标落盘');
    const afterDrag = await readJson(layoutFile);
    assert.deepEqual(afterDrag.nodes.b1, beforeLayout.nodes.b1, '显式 Section 整组平移不应改动子画板相对坐标');

    // Cmd+Z 撤销整组拖动
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('z', mod);
    await waitFor(async () => {
      const next = await readJson(layoutFile);
      return next.nodes['sec-a'].x === beforeLayout.nodes['sec-a'].x && next.nodes['sec-a'].y === beforeLayout.nodes['sec-a'].y;
    }, 'Cmd+Z 撤销 Section 拖动');

    // 4b. 拖动 Section 与同排 sec-empty 对齐时实时显示对齐辅助线，松手立即清除
    {
      const [sx, sy] = await b.point(sectionTitle('sec-a'));
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx, y: sy, button: 'none', buttons: 0 });
      await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: sx, y: sy, button: 'left', buttons: 1, clickCount: 1 });
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx + 30, y: sy, button: 'left', buttons: 1 });
      await waitFor(() => b.evaluate(() => Boolean(document.querySelector('[data-board-alignment]'))), '拖动 Section 与其他 Section 顶边对齐时应渲染对齐辅助线');
      await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: sx + 30, y: sy, button: 'left', buttons: 0, clickCount: 1 });
      await waitFor(() => b.evaluate(() => !document.querySelector('[data-board-alignment]')), '松手后 Section 对齐辅助线应立即清除');
      await waitFor(async () => (await readJson(layoutFile)).nodes['sec-a'].x !== beforeLayout.nodes['sec-a'].x, '等待对齐拖动落盘');
      await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
      await b.key('z', mod);
      await waitFor(async () => (await readJson(layoutFile)).nodes['sec-a'].x === beforeLayout.nodes['sec-a'].x, '撤销对齐拖动恢复原位');
    }

    // 4c. Issue #150 逐帧无跳动验收：拖出 Section、拖入非零原点 Section（sec-empty）、⌘⇧G 解散非零原点 Section
    {
      // (1) 将 b1 从 sec-a 拖出至空白区域（sec-empty 正下方）
      const outGeo = await b.evaluate(() => {
        const titleRect = document.querySelector('[data-board="b1"] .board-title').getBoundingClientRect();
        const b1Rect = document.querySelector('[data-board="b1"]').getBoundingClientRect();
        const emptyRect = document.querySelector('[data-section="sec-empty"] .section-surface').getBoundingClientRect();
        const targetCx = emptyRect.left + emptyRect.width / 2;
        const targetCy = emptyRect.bottom + b1Rect.height * 0.75 + 24;
        const dx = targetCx - (b1Rect.left + b1Rect.width / 2);
        const dy = targetCy - (b1Rect.top + b1Rect.height / 2);
        return {
          startX: titleRect.left + titleRect.width / 2,
          startY: titleRect.top + titleRect.height / 2,
          dx,
          dy,
        };
      });
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: outGeo.startX, y: outGeo.startY, button: 'none', buttons: 0 });
      await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: outGeo.startX, y: outGeo.startY, button: 'left', buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 6; i++) {
        await b.call('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: outGeo.startX + (outGeo.dx * i) / 6,
          y: outGeo.startY + (outGeo.dy * i) / 6,
          button: 'left',
          buttons: 1,
        });
      }
      await waitRafs(b, 3);
      await startBoardTrack(b, 'b1');
      await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: outGeo.startX + outGeo.dx, y: outGeo.startY + outGeo.dy, button: 'left', buttons: 0, clickCount: 1 });
      await waitFor(async () => !(await readJson(canvasFile)).scenes.find(s => s.id === 'b1')?.parent, 'b1 拖出 sec-a 转为未分组');
      await waitRafs(b, 4);
      await stopBoardTrack(b, '拖出 Section (sec-a -> 未分组)');

      // (2) 将 b1 拖入非零原点 Section（sec-empty，x=1440）
      const inGeo = await b.evaluate(() => {
        const titleRect = document.querySelector('[data-board="b1"] .board-title').getBoundingClientRect();
        const b1Rect = document.querySelector('[data-board="b1"]').getBoundingClientRect();
        const emptyRect = document.querySelector('[data-section="sec-empty"] .section-surface').getBoundingClientRect();
        const targetCx = emptyRect.left + emptyRect.width / 2;
        const targetCy = emptyRect.top + emptyRect.height / 2;
        const dx = targetCx - (b1Rect.left + b1Rect.width / 2);
        const dy = targetCy - (b1Rect.top + b1Rect.height / 2);
        return {
          startX: titleRect.left + titleRect.width / 2,
          startY: titleRect.top + titleRect.height / 2,
          dx,
          dy,
        };
      });
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: inGeo.startX, y: inGeo.startY, button: 'none', buttons: 0 });
      await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: inGeo.startX, y: inGeo.startY, button: 'left', buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 6; i++) {
        await b.call('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: inGeo.startX + (inGeo.dx * i) / 6,
          y: inGeo.startY + (inGeo.dy * i) / 6,
          button: 'left',
          buttons: 1,
        });
      }
      await b.wait('[data-section="sec-empty"][data-section-drop-target="true"]');
      await waitRafs(b, 3);
      await startBoardTrack(b, 'b1');
      await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: inGeo.startX + inGeo.dx, y: inGeo.startY + inGeo.dy, button: 'left', buttons: 0, clickCount: 1 });
      await waitFor(async () => (await readJson(canvasFile)).scenes.find(s => s.id === 'b1')?.parent === 'sec-empty', 'b1 拖入 sec-empty 落盘');
      await waitRafs(b, 4);
      await stopBoardTrack(b, '拖入非零原点 Section (未分组 -> sec-empty)');

      // (3) 选中非零原点 sec-empty 按 ⌘⇧G 解散，验证 b1 原地零跳动
      await b.click(sectionTitle('sec-empty'));
      await b.wait(sectionSel('sec-empty') + '[data-section-selected="true"]');
      await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
      await waitRafs(b, 2);
      await startBoardTrack(b, 'b1');
      await b.key('g', mod | shift);
      await waitFor(async () => {
        const c = await readJson(canvasFile);
        return !c.groups.some(g => g.id === 'sec-empty') && !c.scenes.find(s => s.id === 'b1')?.parent;
      }, '⌘⇧G 解散非零原点 sec-empty 落盘');
      await waitRafs(b, 4);
      await stopBoardTrack(b, '⌘⇧G 解散非零原点 Section (sec-empty)');

      // (4) 连续撤销 3 步恢复初始分组状态（撤销解散、撤销拖入、撤销拖出）
      for (let step = 0; step < 3; step++) {
        await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');
        await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
        await b.key('z', mod);
        await waitRafs(b, 3);
      }
      await waitFor(async () => {
        const c = await readJson(canvasFile);
        return c.groups.some(g => g.id === 'sec-empty') && c.scenes.find(s => s.id === 'b1')?.parent === 'sec-a';
      }, '撤销 3 步恢复 sec-empty 为空且 b1 回到 sec-a');
      await b.wait(sectionSel('sec-empty') + '[data-section-empty="true"]');
    }

    // 4d. 二轮验收：非空分组空白区点选与整组拖动、手动重叠不避让、双击四边自适应贴合（空分组不动）
    {
      const baseLayout4d = await readJson(layoutFile);
      const secARect = await b.evaluate(() => {
        const b1 = document.querySelector('[data-board="b1"] .board-surface').getBoundingClientRect();
        const sA = document.querySelector('[data-section="sec-a"] .section-surface').getBoundingClientRect();
        return {
          blankX: b1.left + b1.width / 2,
          blankY: sA.bottom - 24,
          surfaceCursor: getComputedStyle(document.querySelector('[data-section="sec-a"] .section-surface')).cursor,
          surfacePE: getComputedStyle(document.querySelector('[data-section="sec-a"] .section-surface')).pointerEvents,
        };
      });
      assert.equal(secARect.surfacePE, 'auto', '非空 Section 空白区应开启 pointer-events: auto');
      assert.equal(secARect.surfaceCursor, 'grab', '可编辑模式下非空 Section 空白区应显示 grab 光标');

      // 点击空分组标题切换选中，再点选非空 Section 空白区选中 sec-a
      await b.click(sectionTitle('sec-empty'));
      await b.wait(sectionSel('sec-empty') + '[data-section-selected="true"]');
      await b.clickAt(secARect.blankX, secARect.blankY);
      await b.wait(sectionSel('sec-a') + '[data-section-selected="true"]');

      // 点击内部画板 b1 仍可正常选中，不被空白区阻挡
      await b.click(boardTitle('b1'));
      await b.wait('[data-board="b1"][data-board-selected="true"]');

      // 按住非空 Section 空白区整组拖动
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: secARect.blankX, y: secARect.blankY, button: 'none', buttons: 0 });
      await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: secARect.blankX, y: secARect.blankY, button: 'left', buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 5; i++) {
        await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: secARect.blankX + i * 16, y: secARect.blankY, button: 'left', buttons: 1 });
      }
      await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: secARect.blankX + 80, y: secARect.blankY, button: 'left', buttons: 0, clickCount: 1 });
      await waitFor(async () => (await readJson(layoutFile)).nodes['sec-a'].x > baseLayout4d.nodes['sec-a'].x, '拖动非空 Section 空白区整组移动落盘');
      assert.deepEqual((await readJson(layoutFile)).nodes.b1, baseLayout4d.nodes.b1, '空白区整组拖动不改写子板相对坐标');
      await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
      await b.key('z', mod);
      await waitFor(async () => (await readJson(layoutFile)).nodes['sec-a'].x === baseLayout4d.nodes['sec-a'].x, '撤销非空 Section 空白区整组拖动');

      // 红线校验：手动拖动 sec-a 压到 sec-empty 上保持重叠，不触发避让推开 sec-empty
      const emptyBeforeOverlap = (await readJson(layoutFile)).nodes['sec-empty'];
      const overlapDrag = await b.evaluate(() => {
        const sA = document.querySelector('[data-section="sec-a"] [data-testid="section-title"]').getBoundingClientRect();
        const sE = document.querySelector('[data-section="sec-empty"] .section-surface').getBoundingClientRect();
        const sABox = document.querySelector('[data-section="sec-a"] .section-surface').getBoundingClientRect();
        return {
          sx: sA.left + sA.width / 2,
          sy: sA.top + sA.height / 2,
          dx: (sE.left + 40) - sABox.right,
          dy: 0,
        };
      });
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: overlapDrag.sx, y: overlapDrag.sy, button: 'none', buttons: 0 });
      await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: overlapDrag.sx, y: overlapDrag.sy, button: 'left', buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 5; i++) {
        await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: overlapDrag.sx + (overlapDrag.dx * i) / 5, y: overlapDrag.sy, button: 'left', buttons: 1 });
      }
      await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: overlapDrag.sx + overlapDrag.dx, y: overlapDrag.sy, button: 'left', buttons: 0, clickCount: 1 });
      await waitFor(async () => (await readJson(layoutFile)).nodes['sec-a'].x > baseLayout4d.nodes['sec-a'].x, '手动拖动 sec-a 与 sec-empty 重叠落盘');
      const overlapLayout = await readJson(layoutFile);
      assert.deepEqual(overlapLayout.nodes['sec-empty'], emptyBeforeOverlap, '手动拖动分组重叠时严禁推开其他分组');
      assert.ok(overlapLayout.nodes['sec-a'].x + overlapLayout.nodes['sec-a'].w > overlapLayout.nodes['sec-empty'].x, '手动拖动后两分组保持重叠');
      await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
      await b.key('z', mod);
      await waitFor(async () => (await readJson(layoutFile)).nodes['sec-a'].x === baseLayout4d.nodes['sec-a'].x, '撤销手动重叠拖动');

      // 双击 sec-a 右侧边缘句柄 (e)：自适应紧贴组内画板，支持 ⌘Z 撤销
      const beforeFit = (await readJson(layoutFile)).nodes['sec-a'];
      const b1BeforeFit = (await readJson(layoutFile)).nodes.b1;
      await dblClick(b, '[data-section="sec-a"] [data-section-resize-handle="e"]');
      await waitFor(async () => {
        const cur = (await readJson(layoutFile)).nodes['sec-a'];
        return cur.w < beforeFit.w;
      }, '双击分组右边缘自适应贴合组内画板');
      const afterFit = (await readJson(layoutFile)).nodes['sec-a'];
      assert.equal(afterFit.w, 1076, 'b2 右缘 580+393=973 + 100 = 1073，对齐 4px 网格向上取整为 1076');
      assert.deepEqual((await readJson(layoutFile)).nodes.b1, b1BeforeFit, '双击自适应后画板原地不动');
      await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
      await b.key('z', mod);
      await waitFor(async () => (await readJson(layoutFile)).nodes['sec-a'].w === beforeFit.w, 'Cmd+Z 撤销双击自适应');

      // 空分组双击边缘保持不动
      const emptyBeforeDbl = (await readJson(layoutFile)).nodes['sec-empty'];
      await dblClick(b, '[data-section="sec-empty"] [data-section-resize-handle="s"]');
      await waitRafs(b, 4);
      assert.deepEqual((await readJson(layoutFile)).nodes['sec-empty'], emptyBeforeDbl, '空分组双击边缘保持不动');
    }

    // 5. 选中空分组按 Delete 删除，再 Cmd+Z 恢复
    await b.click(sectionTitle('sec-empty'));
    await b.wait(sectionSel('sec-empty') + '[data-section-selected="true"]');
    await b.key('Delete');
    await waitFor(async () => {
      const [c, l] = await Promise.all([readJson(canvasFile), readJson(layoutFile)]);
      return !c.groups.some(g => g.id === 'sec-empty') && !l.nodes['sec-empty'];
    }, 'Delete 删除空分组');
    await waitFor(() => b.evaluate(() => !document.querySelector('[data-section="sec-empty"]')), '空分组 DOM 移除');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('z', mod);
    await b.wait('[data-section="sec-empty"]');
    await b.wait('[data-section="sec-a"]');

    // 6. 选中分组按 Cmd/Ctrl+Shift+G 解散保留画板，再 Cmd+Z 恢复
    await b.click(sectionTitle('sec-a'));
    await b.wait(sectionSel('sec-a') + '[data-section-selected="true"]');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('g', mod | shift);
    await waitFor(async () => {
      const [c, l] = await Promise.all([readJson(canvasFile), readJson(layoutFile)]);
      return !c.groups.some(g => g.id === 'sec-a') && c.scenes.some(s => s.id === 'b1' && !s.parent)
        && c.scenes.some(s => s.id === 'b2' && !s.parent) && c.scenes.some(s => s.id === 'b-sc-1') && !l.nodes['sec-a'];
    }, 'Cmd/Ctrl+Shift+G 解散分组后保留画板并转为未分组');
    await waitFor(() => b.evaluate(() => !document.querySelector('[data-section="sec-a"]')), '解散后外框 DOM 移除');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('z', mod);
    await waitFor(async () => {
      const [c, l] = await Promise.all([readJson(canvasFile), readJson(layoutFile)]);
      return c.groups.some(g => g.id === 'sec-a') && Boolean(l.nodes['sec-a']);
    }, 'Cmd+Z 撤销解散分组');
    await b.wait('[data-section="sec-a"]');
    await b.wait('button[aria-label="重做属性修改"]:not(:disabled):not([aria-disabled="true"])');

    // 7. 选中含画板的分组按 Delete 删除（连同画板与连线一起删除），再 Cmd+Z 恢复
    await b.click(sectionTitle('sec-a'));
    await b.wait(sectionSel('sec-a') + '[data-section-selected="true"]');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('Delete');
    await waitFor(async () => {
      const [c, l] = await Promise.all([readJson(canvasFile), readJson(layoutFile)]);
      return !c.groups.some(g => g.id === 'sec-a') && !c.scenes.some(s => s.id === 'b1' || s.id === 'b2')
        && !c.links.some(link => link.id === 'l1') && c.scenes.some(s => s.id === 'b-sc-1')
        && !l.nodes['sec-a'] && !l.nodes.b1 && !l.nodes.b2;
    }, 'Delete 删除含画板的分组连同画板与连线一并删除');
    await waitFor(() => b.evaluate(() => !document.querySelector('[data-section="sec-a"]')), '删除后分组 DOM 移除');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('z', mod);
    await waitFor(async () => {
      const [c, l] = await Promise.all([readJson(canvasFile), readJson(layoutFile)]);
      return c.groups.some(g => g.id === 'sec-a') && c.scenes.some(s => s.id === 'b1')
        && c.scenes.some(s => s.id === 'b2') && c.links.some(link => link.id === 'l1') && Boolean(l.nodes['sec-a']);
    }, 'Cmd+Z 撤销删除分组后完整恢复画板与连线');

    // 8. 已有分组内多选画板按 ⌘G 拦截防嵌套；解散 sec-a 后验证 ⌘⇧G 不成组、⌘G 一键打组
    await b.wait(boardTitle('b1'));
    await b.wait(boardTitle('b2'));
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])').catch(() => {});
    const shiftClick = async selector => {
      const [x, y] = await b.point(selector);
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0, modifiers: shift });
      await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1, modifiers: shift });
      await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1, modifiers: shift });
    };
    const groupsBeforeStep8 = (await readJson(canvasFile)).groups.length;
    await b.click(boardTitle('b1'));
    await b.wait('[data-board="b1"][data-board-selected="true"]');
    await shiftClick(boardTitle('b2'));
    await b.wait('[data-board="b2"][data-board-selected="true"]');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('g', mod);
    await b.wait('[data-testid="section-notice"]');
    assert.equal((await readJson(canvasFile)).groups.length, groupsBeforeStep8, '已有分组内画板按 ⌘G 不应生成重叠嵌套分组');

    // 先解散 sec-a，验证 ⌘⇧G 选中画板不再成组，再按 ⌘G 一键打组
    await b.click(sectionTitle('sec-a'));
    await b.wait(sectionSel('sec-a') + '[data-section-selected="true"]');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('g', mod | shift);
    await waitFor(async () => !(await readJson(canvasFile)).groups.some(g => g.id === 'sec-a'), '解散 sec-a 释放 b1 与 b2');
    await waitFor(() => b.evaluate(() => !document.querySelector('[data-section="sec-a"]')), 'sec-a 解散后外框 DOM 移除');

    const groupsAfterDissolve = (await readJson(canvasFile)).groups.length;
    await b.click(boardTitle('b1'));
    await b.wait('[data-board="b1"][data-board-selected="true"]');
    await shiftClick(boardTitle('b2'));
    await b.wait('[data-board="b2"][data-board-selected="true"]');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('g', mod | shift);
    await waitRafs(b, 4);
    assert.equal((await readJson(canvasFile)).groups.length, groupsAfterDissolve, '⌘⇧G 选中画板不再成组');

    await waitRafs(b, 2);
    await startBoardTrack(b, 'b2');
    await b.key('g', mod);
    await waitFor(async () => (await readJson(canvasFile)).groups.length === groupsAfterDissolve + 1, 'Cmd/Ctrl+G 多选自由画板一键创建新分组');
    await waitRafs(b, 4);
    await stopBoardTrack(b, '⌘G 多选画板成组');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');

    // 9. 点击底部工具栏「绘制分组」进入自由框选绘制 Section 模式（crosshair）：纯点击取消，拖框跟手且按所画大小生成
    const groupsBeforeDraw = (await readJson(canvasFile)).groups.length;
    await b.wait('[data-testid="toolbar-create-group"]');
    await b.click('[data-testid="toolbar-create-group"]');
    await b.wait(plane + '[data-mode="section"]');
    const drawCursor = await b.evaluate(() => getComputedStyle(document.querySelector('.canvas-plane')).cursor);
    assert.equal(drawCursor, 'crosshair', '绘制 Section 模式应显示十字光标');
    const drawStart = await b.evaluate(() => {
      const r = document.querySelector('.canvas-plane').getBoundingClientRect();
      return { x: r.right - 360, y: r.bottom - 260 };
    });
    // 纯点击 (< 4px) 应取消建组并切回 preview
    await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: drawStart.x, y: drawStart.y, button: 'none', buttons: 0 });
    await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: drawStart.x, y: drawStart.y, button: 'left', buttons: 1, clickCount: 1 });
    await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: drawStart.x + 2, y: drawStart.y + 1, button: 'left', buttons: 0, clickCount: 1 });
    await b.wait(plane + '[data-mode="preview"]');
    assert.equal((await readJson(canvasFile)).groups.length, groupsBeforeDraw, '纯点击 (<4px) 不应创建分组');

    // 重新进入绘制模式，拖出 90×60 屏幕像素小框（实线选框 1:1 跟手），松手按所画大小（下限 160×100）生成空分组
    await b.click('[data-testid="toolbar-create-group"]');
    await b.wait(plane + '[data-mode="section"]');
    await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: drawStart.x, y: drawStart.y, button: 'none', buttons: 0 });
    await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: drawStart.x, y: drawStart.y, button: 'left', buttons: 1, clickCount: 1 });
    await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: drawStart.x + 90, y: drawStart.y + 60, button: 'left', buttons: 1 });
    await b.wait('[data-testid="section-draw-preview"]');
    const previewMeta = await b.evaluate(() => {
      const el = document.querySelector('[data-testid="section-draw-preview"]');
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return { w: r.width, h: r.height, borderStyle: cs.borderTopStyle, borderRadius: cs.borderTopLeftRadius };
    });
    assert.equal(previewMeta.borderStyle, 'solid', '绘制分组选框应为与 marquee 一致的实线选框');
    assert.equal(previewMeta.borderRadius, '4px', '绘制分组选框圆角应与 marquee 一致');
    assert.ok(Math.abs(previewMeta.w - 90) <= 1 && Math.abs(previewMeta.h - 60) <= 1, `选框应 1:1 跟手像素大小 90×60，实际 ${previewMeta.w}×${previewMeta.h}`);
    await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: drawStart.x + 90, y: drawStart.y + 60, button: 'left', buttons: 0, clickCount: 1 });
    await b.wait(plane + '[data-mode="preview"]');
    await waitFor(async () => (await readJson(canvasFile)).groups.length === groupsBeforeDraw + 1, '自由框选绘制创建新 Section 并自动退出绘制模式');
    const drawnGroups = (await readJson(canvasFile)).groups;
    const drawnSec = drawnGroups[drawnGroups.length - 1];
    await waitFor(async () => Boolean((await readJson(layoutFile)).nodes[drawnSec.id]), '等待手绘空分组布局落盘');
    const drawnNode = (await readJson(layoutFile)).nodes[drawnSec.id];
    assert.ok(drawnNode.w >= 160 && drawnNode.w < 320, `空分组应按所画大小生成（下限 160×100，不再撑成 320×240），实际 w=${drawnNode.w}`);
    assert.ok(drawnNode.h >= 100 && drawnNode.h < 240, `空分组高度应按所画大小生成，实际 h=${drawnNode.h}`);

    // 验证手动画布创建的纯画布 Section（kind: section）不污染左侧场景菜单
    const navIdsAfterDraw = await b.evaluate(() =>
      [...document.querySelectorAll('.scene-nav [data-scene-order-id]')].map(el => el.dataset.sceneOrderId));
    assert.deepEqual(navIdsAfterDraw, ['scene-main'], '画布手动创建的纯画布 Section 不应出现在左侧场景菜单中');

    // 10. 切入具体场景 scene-main：无外层 Section 框；在场景内 ⌘⇧G 成组/解散挂载与回退 scene-main，不踢出总览也不污染左侧菜单
    const navRow = '[data-scene-order-id="scene-main"] .scene-nav-item';
    await b.click(navRow);
    await waitFor(() => b.evaluate(() =>
      document.querySelector('[data-scene-order-id="scene-main"] .scene-nav-item')?.hasAttribute('data-selected')), '切入 scene-main 场景');
    await b.wait(boardTitle('b-sc-1'));
    const sceneCleanFlags = await b.evaluate(() => ({
      hasOverviewItem: Boolean(document.querySelector('.scene-nav-overview-item')),
      hasSectionBox: Boolean(document.querySelector('[data-section]')),
    }));
    assert.equal(sceneCleanFlags.hasOverviewItem, false, '切入具体场景后左侧菜单同样不得渲染「全部场景」入口');
    assert.equal(sceneCleanFlags.hasSectionBox, false, '进入场景后不得将场景自身包成外层 Section 容器框');

    // 场景内选中 b-sc-1 按 ⌘G 创建子 Section
    await b.click(boardTitle('b-sc-1'));
    await b.wait('[data-board="b-sc-1"][data-board-selected="true"]');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('g', mod);
    await waitFor(async () => (await readJson(canvasFile)).groups.some(g => g.parent === 'scene-main' && g.kind === 'section' && g.nav === false), '场景内 ⌘G 创建挂载于 scene-main 的子 Section');
    const stillInScene = await b.evaluate(() => document.querySelector('[data-scene-order-id="scene-main"] .scene-nav-item')?.hasAttribute('data-selected'));
    assert.equal(stillInScene, true, '场景内创建 Section 后应留在当前场景，不得切出总览');
    const navAfterChildSec = await b.evaluate(() => [...document.querySelectorAll('.scene-nav [data-scene-order-id]')].map(el => el.dataset.sceneOrderId));
    assert.deepEqual(navAfterChildSec, ['scene-main'], '场景内子 Section 不得进入左侧场景菜单');

    // 再次 ⌘⇧G 解散该子 Section：b-sc-1 回到 scene-main，scene-main 完好保留
    await b.wait('[data-section][data-section-selected="true"]');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('g', mod | shift);
    await waitFor(async () => {
      const c = await readJson(canvasFile);
      return !c.groups.some(g => g.parent === 'scene-main')
        && c.groups.some(g => g.id === 'scene-main')
        && c.scenes.find(s => s.id === 'b-sc-1')?.parent === 'scene-main';
    }, '解散场景内子 Section 后画板回退到 scene-main 且父场景保留');
    await waitFor(() => b.evaluate(() => !document.querySelector('[data-section]')), '解散后子 Section DOM 移除');

    // 左侧场景项双击无框原位改名（空值复原、有效值落盘）
    await dblClick(b, navRow);
    const inlineInput = '[data-testid="scene-rename-input-scene-main"]';
    await b.wait(inlineInput);
    await waitFor(() => b.evaluate(sel => document.activeElement?.matches?.(sel), inlineInput), '原位改名输入框已聚焦');
    const inputStyle = await b.evaluate(sel => {
      const el = document.querySelector(sel);
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, borderW: cs.borderTopWidth };
    }, inlineInput);
    assert.equal(inputStyle.bg, 'rgba(0, 0, 0, 0)', '原位改名输入框应透明无底色');
    assert.equal(inputStyle.borderW, '0px', '原位改名输入框应无边框');
    // 清空后回车应自动复原原名不报错
    await b.key('Backspace');
    await b.key('Enter');
    await waitFor(() => b.evaluate(sel => !document.querySelector(sel), inlineInput), '空值回车退出编辑');
    assert.equal((await readJson(canvasFile)).groups.find(g => g.id === 'scene-main')?.title, '主场景', '空值编辑应自动复原原名称');

    // 双击输入新名回车落盘
    await dblClick(b, navRow);
    await b.wait(inlineInput);
    await waitFor(() => b.evaluate(sel => {
      const el = document.activeElement;
      return Boolean(el?.matches?.(sel) && el.selectionStart === 0 && el.selectionEnd === el.value.length);
    }, inlineInput), '再次双击聚焦并全选原位改名输入框');
    await b.call('Input.insertText', { text: '会员登录' });
    await b.key('Enter');
    await waitFor(async () => (await readJson(canvasFile)).groups.find(g => g.id === 'scene-main')?.title === '会员登录', '双击左侧场景原位改名持久化');

    // 右键左侧场景项弹出菜单（含重命名 / 删除场景，无解散分组）
    const navPt = await b.point(navRow);
    await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: navPt[0], y: navPt[1], button: 'none', buttons: 0 });
    await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: navPt[0], y: navPt[1], button: 'right', buttons: 2, clickCount: 1 });
    await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: navPt[0], y: navPt[1], button: 'right', buttons: 0, clickCount: 1 });
    await waitFor(() => b.evaluate(() => {
      const labels = [...document.querySelectorAll('[popover]:popover-open [role="menuitem"]')].map(el => el.textContent?.trim());
      return labels.includes('重命名') && labels.includes('删除场景') && !labels.includes('解散分组');
    }), '左侧场景项右键菜单包含重命名与删除场景，不含解散分组');
    await b.key('Escape');
    await waitFor(() => b.evaluate(() => !document.querySelector('[popover]:popover-open')), '左侧场景右键菜单关闭');

    // 11. 点击左侧「+」新建场景：自动切入新场景并激活原位改名框、不输入保持默认文案、右键删除场景切回剩余首场景
    await b.wait('[data-testid="scene-nav-add-group"][aria-label="新建场景"]');
    await b.click('[data-testid="scene-nav-add-group"]');
    await b.wait(plane + '[data-mode="preview"]');
    let createdSceneId = null;
    await waitFor(async () => {
      const c = await readJson(canvasFile);
      const created = (c.groups ?? []).find(g => g.kind === 'free' && g.nav === true && g.title === '新场景' && !g.parent);
      if (!created) return false;
      createdSceneId = created.id;
      return true;
    }, '点击新建场景创建 kind=free、nav=true 且无 parent 的默认场景');
    await waitFor(() => b.evaluate(id => {
      const row = document.querySelector(`[data-scene-order-id="${id}"]`);
      const input = row?.querySelector('.scene-nav-inline-input');
      const active = document.activeElement;
      return Boolean(
        row?.querySelector('[data-scene-editing="true"]')
        && input
        && active === input
        && input.selectionStart === 0
        && input.selectionEnd === input.value.length
        && input.value === '新场景',
      );
    }, createdSceneId), '新建场景后立即激活并聚焦全选原位改名输入框');

    // 不输入直接回车保持默认文案「新场景」
    await b.key('Enter');
    await waitFor(() => b.evaluate(id => !document.querySelector(`[data-scene-order-id="${id}"] .scene-nav-inline-input`), createdSceneId), '回车退出新建场景改名态');
    assert.equal((await readJson(canvasFile)).groups.find(g => g.id === createdSceneId)?.title, '新场景', '未修改直接回车应保持默认名称');

    // 右键新建场景并点击「删除场景」，平滑切回剩余首个场景 scene-main
    const newNavRow = `[data-scene-order-id="${createdSceneId}"] .scene-nav-item`;
    const newNavPt = await b.point(newNavRow);
    await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: newNavPt[0], y: newNavPt[1], button: 'none', buttons: 0 });
    await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: newNavPt[0], y: newNavPt[1], button: 'right', buttons: 2, clickCount: 1 });
    await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: newNavPt[0], y: newNavPt[1], button: 'right', buttons: 0, clickCount: 1 });
    await waitFor(() => b.evaluate(() => {
      const item = [...document.querySelectorAll('[popover]:popover-open [role="menuitem"]')].find(el => el.textContent?.trim() === '删除场景');
      if (!item) return false;
      item.click();
      return true;
    }), '右键点击删除场景');
    await waitFor(async () => !(await readJson(canvasFile)).groups.some(g => g.id === createdSceneId), '新建场景已从 canvas.json 删除');
    await waitFor(() => b.evaluate(() =>
      document.querySelector('[data-scene-order-id="scene-main"] .scene-nav-item')?.hasAttribute('data-selected')), '删除当前场景后平滑切回剩余首个场景 scene-main');

    assert.deepEqual(errors, [], `不应有运行时异常: ${errors.join('\n')}`);
    console.log('PASS sections.mjs');
  });
} finally {
  await app.close();
  await removeTempDir(temporary);
}
