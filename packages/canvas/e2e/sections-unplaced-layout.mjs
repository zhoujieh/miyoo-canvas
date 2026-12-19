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
const boardTitle = id => `[data-board="${id}"] .board-title`;
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-sections-unplaced-e2e-'));
const project = path.join(temporary, 'project');
const canvasDir = path.join(project, 'canvas');
const assetsDir = path.join(project, 'assets');
await Promise.all([mkdir(canvasDir, { recursive: true }), mkdir(assetsDir, { recursive: true })]);

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="480"><rect width="320" height="480" fill="#e2e8f0"/></svg>';
await writeFile(path.join(assetsDir, 'screen.svg'), svg);

const unplacedIds = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];

const initialCanvas = {
  schema: 'miyoo/0',
  title: '未固化场景分组验收',
  groups: [
    { id: 'g-unplaced', title: '未固化场景', kind: 'flow' },
    { id: 'g-unplaced-after', title: '未固化后方场景', kind: 'flow' },
    { id: 'g-after', title: '后方已落盘场景', kind: 'flow' },
    { id: 'g-page-scene', title: '页面归属场景', kind: 'flow' },
  ],
  pages: [
    { id: 'p-sub', parent: 'g-page-scene', title: '子页面' },
  ],
  scenes: [
    ...unplacedIds.map((id, i) => ({
      id,
      parent: 'g-unplaced',
      title: `画板 ${i + 1}`,
      source: { kind: 'image', src: 'assets/screen.svg' },
      device: { w: 320, h: 480 },
    })),
    {
      id: 'b-unplaced-after',
      parent: 'g-unplaced-after',
      title: '未落盘后方板',
      source: { kind: 'image', src: 'assets/screen.svg' },
      device: { w: 320, h: 480 },
    },
    {
      id: 'top-free',
      title: '顶层未分组板',
      source: { kind: 'image', src: 'assets/screen.svg' },
      device: { w: 320, h: 480 },
    },
    {
      id: 'b-after',
      parent: 'g-after',
      title: '后方画板',
      source: { kind: 'image', src: 'assets/screen.svg' },
      device: { w: 320, h: 480 },
    },
    {
      id: 'b-page-1',
      parent: 'p-sub',
      title: '页内画板',
      source: { kind: 'image', src: 'assets/screen.svg' },
      device: { w: 320, h: 480 },
    },
    {
      id: 'b-page-free',
      parent: 'g-page-scene',
      title: '场景自由板',
      source: { kind: 'image', src: 'assets/screen.svg' },
      device: { w: 320, h: 480 },
    },
  ],
  links: [],
};

const initialLayout = {
  schema: 'miyoo/0',
  nodes: {
    'g-after': { x: 0, y: 2000 },
    'b-after': { x: 0, y: 0 },
    'g-page-scene': { x: 0, y: 2800 },
    'p-sub': { x: 0, y: 0 },
    'b-page-1': { x: 0, y: 0 },
    'b-page-free': { x: 520, y: 0 },
  },
  view: { x: -160, y: -160, zoom: 0.35 },
};

const canvasFile = path.join(canvasDir, 'canvas.json');
const layoutFile = path.join(canvasDir, 'layout.json');
await Promise.all([
  writeFile(canvasFile, JSON.stringify(initialCanvas, null, 2) + '\n'),
  writeFile(layoutFile, JSON.stringify(initialLayout, null, 2) + '\n'),
]);

const app = await start({ project, port: 0 });

async function waitRafs(b, count = 4) {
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

async function readBoardRects(b, ids) {
  return b.evaluate(targetIds => {
    const out = {};
    for (const id of targetIds) {
      const el = document.querySelector(`[data-board="${id}"] .board-surface`);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      out[id] = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    }
    return out;
  }, ids);
}

function assertBoardsUnmoved(actual, baseline, ids, label, tolerance = 1) {
  for (const id of ids) {
    assert.ok(actual[id] && baseline[id], `${label} 缺少画板 ${id} 矩形`);
    const dx = Math.abs(actual[id].left - baseline[id].left);
    const dy = Math.abs(actual[id].top - baseline[id].top);
    assert.ok(
      dx <= tolerance && dy <= tolerance,
      `${label} 画板 ${id} 发生位移: dx=${dx.toFixed(2)}px, dy=${dy.toFixed(2)}px`,
    );
  }
}

async function drawSection(b, x1, y1, x2, y2, { holdCheck = null } = {}) {
  await b.wait('[data-testid="toolbar-create-group"]');
  await b.click('[data-testid="toolbar-create-group"]');
  await b.wait(plane + '[data-mode="section"]');
  await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y1, button: 'none', buttons: 0 });
  await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', buttons: 1, clickCount: 1 });
  const steps = 6;
  for (let i = 1; i <= steps; i++) {
    await b.call('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: x1 + ((x2 - x1) * i) / steps,
      y: y1 + ((y2 - y1) * i) / steps,
      button: 'left',
      buttons: 1,
    });
  }
  await b.wait('[data-testid="section-draw-preview"]');
  await waitRafs(b, 3);
  const previewRect = await b.evaluate(() => {
    const r = document.querySelector('[data-testid="section-draw-preview"]').getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  });
  let checkResult = null;
  if (holdCheck) checkResult = await holdCheck(previewRect);
  await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', buttons: 0, clickCount: 1 });
  await b.wait(plane + '[data-mode="preview"]');
  return { previewRect, checkResult };
}

try {
  await withBrowser(path.join(temporary, 'chrome'), async b => {
    const errors = [];
    b.on('Runtime.exceptionThrown', params => errors.push(params.exceptionDetails.exception?.description || 'exception'));
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    const shiftClick = async selector => {
      const [x, y] = await b.point(selector);
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0, modifiers: shift });
      await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1, modifiers: shift });
      await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1, modifiers: shift });
    };

    // 0. P1-1：初始多顶层未落盘场景 + :ungrouped 画板，在总览下对 g-unplaced 成组 -> 同步固化后方未落盘场景与未分组画板且 0px 位移，⌘Z 完全还原
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/?scene=.' });
    await b.wait(plane + '[data-mode="preview"]');
    await b.wait(plane + '[data-board-move-enabled="true"]');
    const overviewCheckIds = [...unplacedIds, 'b-unplaced-after', 'top-free'];
    for (const id of overviewCheckIds) await b.wait(boardTitle(id));
    await waitRafs(b, 5);
    const overviewBaseRects = await readBoardRects(b, overviewCheckIds);
    await b.click(boardTitle('u1'));
    await b.wait('[data-board="u1"][data-board-selected="true"]');
    await shiftClick(boardTitle('u2'));
    await b.wait('[data-board="u2"][data-board-selected="true"]');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('g', mod);
    await waitFor(async () => (await readJson(canvasFile)).groups.filter(g => g.kind === 'section').length === 1, 'P1-1 总览初始成组');
    await waitRafs(b, 4);
    const frozenAfterOverviewAdd = await readJson(layoutFile);
    assert.ok(frozenAfterOverviewAdd.nodes['g-unplaced'], 'P1-1 应固化父场景 g-unplaced');
    assert.ok(frozenAfterOverviewAdd.nodes['g-unplaced-after'], 'P1-1 应同步固化未落盘顶层兄弟场景 g-unplaced-after');
    assert.ok(frozenAfterOverviewAdd.nodes['top-free'], 'P1-1 应同步固化未落盘 :ungrouped 画板 top-free');
    assertBoardsUnmoved(await readBoardRects(b, overviewCheckIds), overviewBaseRects, overviewCheckIds, 'P1-1 初始成组后');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('z', mod);
    await waitFor(async () => (await readJson(canvasFile)).groups.filter(g => g.kind === 'section').length === 0, 'P1-1 Cmd+Z 撤销初始成组');
    await waitRafs(b, 4);
    const layoutAfterOverviewUndo = await readJson(layoutFile);
    assert.equal(layoutAfterOverviewUndo.nodes['g-unplaced'], undefined, 'P1-1 撤销后 g-unplaced 应回到未落盘');
    assert.equal(layoutAfterOverviewUndo.nodes['g-unplaced-after'], undefined, 'P1-1 撤销后 g-unplaced-after 应回到未落盘');
    assert.equal(layoutAfterOverviewUndo.nodes['top-free'], undefined, 'P1-1 撤销后 top-free 应回到未落盘');
    assertBoardsUnmoved(await readBoardRects(b, overviewCheckIds), overviewBaseRects, overviewCheckIds, 'P1-1 撤销后');

    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/?scene=g-unplaced' });
    await b.wait(plane + '[data-mode="preview"]');
    await b.wait(plane + '[data-board-move-enabled="true"]');
    for (const id of unplacedIds) await b.wait(boardTitle(id));
    await waitRafs(b, 5);

    const baseRects = await readBoardRects(b, unplacedIds);
    // 确认 6 块画板初始为横向整齐排列
    const baseXs = unplacedIds.map(id => baseRects[id].left);
    for (let i = 1; i < baseXs.length; i++) {
      assert.ok(baseXs[i] > baseXs[i - 1], '初始 6 块画板应从左向右横排');
    }

    // 1. 未固化场景手绘第 1 个、第 2 个纵向错开的空分组：6 块画板 0px 位移，空分组停在绘制位置
    const drawBase = await b.evaluate(() => {
      const r1 = document.querySelector('[data-board="u1"] .board-surface').getBoundingClientRect();
      return { x: r1.left + 10, y: r1.bottom + 80 };
    });
    const empty1 = await drawSection(b, drawBase.x, drawBase.y, drawBase.x + 160, drawBase.y + 90);
    await waitFor(async () => (await readJson(canvasFile)).groups.filter(g => g.kind === 'section').length === 1, '第 1 个空分组落盘');
    await waitRafs(b, 4);
    const sec1Id = (await readJson(canvasFile)).groups.find(g => g.kind === 'section').id;
    const sec1Rect = await b.evaluate(id => {
      const r = document.querySelector(`[data-section="${id}"] .section-surface`).getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    }, sec1Id);
    assert.ok(Math.abs(sec1Rect.left - empty1.previewRect.left) <= 4 && Math.abs(sec1Rect.top - empty1.previewRect.top) <= 4, '空分组 1 应停在预览/手绘位置（误差 <= 4px）');
    assertBoardsUnmoved(await readBoardRects(b, unplacedIds), baseRects, unplacedIds, '建第 1 个空分组后');

    // 第 2 个空分组纵向错开，复现旧 R2 崩塌竖排触发条件
    const empty2 = await drawSection(b, drawBase.x + 260, drawBase.y + 120, drawBase.x + 420, drawBase.y + 210);
    await waitFor(async () => (await readJson(canvasFile)).groups.filter(g => g.kind === 'section').length === 2, '第 2 个空分组落盘');
    await waitRafs(b, 4);
    const sec2Id = (await readJson(canvasFile)).groups.find(g => g.kind === 'section' && g.id !== sec1Id).id;
    const sec2Rect = await b.evaluate(id => {
      const r = document.querySelector(`[data-section="${id}"] .section-surface`).getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    }, sec2Id);
    assert.ok(Math.abs(sec2Rect.left - empty2.previewRect.left) <= 4 && Math.abs(sec2Rect.top - empty2.previewRect.top) <= 4, '空分组 2 应停在预览/手绘位置（误差 <= 4px）');
    assertBoardsUnmoved(await readBoardRects(b, unplacedIds), baseRects, unplacedIds, '建第 2 个空分组后');

    // 删除 2 个空分组，6 块画板仍在原位
    for (const id of [sec2Id, sec1Id]) {
      await b.click(`[data-section="${id}"] [data-testid="section-title"]`);
      await b.wait(`[data-section="${id}"][data-section-selected="true"]`);
      await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
      await b.key('Delete');
      await waitFor(async () => !(await readJson(canvasFile)).groups.some(g => g.id === id), `删除空分组 ${id}`);
      await waitFor(() => b.evaluate(target => !document.querySelector(`[data-section="${target}"]`), id), `空分组 ${id} DOM 移除`);
      await waitFor(() => b.evaluate(() => !document.querySelector('[data-section-selected="true"]')), '等待上一删除清空选中态');
    }
    await waitRafs(b, 4);
    assertBoardsUnmoved(await readBoardRects(b, unplacedIds), baseRects, unplacedIds, '删除 2 个空分组后');

    // 2. 手绘仅轻触 u2 与 u3 边缘（未盖住中心且面积 < 50%）：拖动时实线选框 1:1 跟手且实时高亮 u2+u3，松手后自动按标准留白包住 u2+u3，6 块板 0px 位移
    const edgeCoords = await b.evaluate(() => {
      const u2 = document.querySelector('[data-board="u2"] .board-surface').getBoundingClientRect();
      const u3 = document.querySelector('[data-board="u3"] .board-surface').getBoundingClientRect();
      // 仅擦到 u2/u3 顶部约 15% 高度的边缘条带（不盖住中心、面积远小于 50%）
      const plain = r => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
      return {
        x1: u2.left + 8,
        y1: u2.top - 48,
        x2: u3.left + 20,
        y2: u2.top + Math.max(8, u2.height * 0.15),
        u2: plain(u2),
        u3: plain(u3),
      };
    });
    await drawSection(b, edgeCoords.x1, edgeCoords.y1, edgeCoords.x2, edgeCoords.y2, {
      holdCheck: async previewRect => {
        const highlight = await b.evaluate(() => {
          const ids = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];
          return Object.fromEntries(ids.map(id => [id, document.querySelector(`[data-board="${id}"]`)?.hasAttribute('data-board-selected') ?? false]));
        });
        assert.equal(highlight.u2, true, '拖动预览期间被碰到的 u2 应实时高亮');
        assert.equal(highlight.u3, true, '拖动预览期间被碰到的 u3 应实时高亮');
        assert.equal(highlight.u1, false, '未碰到的 u1 不应高亮');
        assert.equal(highlight.u4, false, '未碰到的 u4 不应高亮');
        const expectedW = edgeCoords.x2 - edgeCoords.x1;
        const expectedH = edgeCoords.y2 - edgeCoords.y1;
        assert.ok(
          Math.abs(previewRect.width - expectedW) <= 2 && Math.abs(previewRect.height - expectedH) <= 2,
          `拖动期间选框应 1:1 紧贴起点到鼠标，不提前猛跳外扩: preview=${JSON.stringify(previewRect)}, expected=${expectedW}x${expectedH}`,
        );
        return highlight;
      },
    });
    await waitFor(async () => (await readJson(canvasFile)).groups.filter(g => g.kind === 'section').length === 1, '碰板归组落盘');
    await waitRafs(b, 4);
    const afterEdgeCanvas = await readJson(canvasFile);
    const edgeSec = afterEdgeCanvas.groups.find(g => g.kind === 'section');
    assert.equal(edgeSec.parent, 'g-unplaced', '场景内手绘分组应挂在 g-unplaced 下');
    assert.equal(afterEdgeCanvas.scenes.find(s => s.id === 'u2')?.parent, edgeSec.id, '轻触边缘的 u2 应归入新分组');
    assert.equal(afterEdgeCanvas.scenes.find(s => s.id === 'u3')?.parent, edgeSec.id, '轻触边缘的 u3 应归入新分组');
    assert.equal(afterEdgeCanvas.scenes.find(s => s.id === 'u1')?.parent, 'g-unplaced', '未碰到的 u1 应留在原场景');
    assert.equal(afterEdgeCanvas.scenes.find(s => s.id === 'u4')?.parent, 'g-unplaced', '未碰到的 u4 应留在原场景');

    const landedRect = await b.evaluate(id => {
      const r = document.querySelector(`[data-section="${id}"] .section-surface`).getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    }, edgeSec.id);
    assert.ok(
      landedRect.left < edgeCoords.u2.left && landedRect.right > edgeCoords.u3.right
      && landedRect.top < edgeCoords.u2.top && landedRect.bottom > edgeCoords.u3.bottom,
      `松手后外框应自动按标准留白包住 u2 与 u3: landed=${JSON.stringify(landedRect)}`,
    );
    assertBoardsUnmoved(await readBoardRects(b, unplacedIds), baseRects, unplacedIds, '碰板归组松手后');

    // 撤销 ⌘Z / 重做 ⌘⇧Z / 刷新页面全部稳定
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('z', mod);
    await waitFor(async () => !(await readJson(canvasFile)).groups.some(g => g.id === edgeSec.id), 'Cmd+Z 撤销碰板归组');
    await waitRafs(b, 4);
    assertBoardsUnmoved(await readBoardRects(b, unplacedIds), baseRects, unplacedIds, '撤销碰板归组后');

    await b.key('z', mod | shift);
    await waitFor(async () => (await readJson(canvasFile)).groups.some(g => g.id === edgeSec.id), 'Cmd+Shift+Z 重做碰板归组');
    await waitRafs(b, 4);
    assertBoardsUnmoved(await readBoardRects(b, unplacedIds), baseRects, unplacedIds, '重做碰板归组后');

    await b.call('Page.reload', { ignoreCache: true });
    await b.wait(plane + '[data-mode="preview"]');
    for (const id of unplacedIds) await b.wait(boardTitle(id));
    await waitRafs(b, 5);
    const reloadedRects = await readBoardRects(b, unplacedIds);
    // 刷新后检查相对位置与顺序严格不变（视口可能按fit缩放，比较归一化相对差值与排序）
    const reloadedOrder = [...unplacedIds].sort((a, c) => reloadedRects[a].left - reloadedRects[c].left);
    assert.deepEqual(reloadedOrder, unplacedIds, '刷新后 6 块画板横向顺序应严格不变');
    const reloadedLayout = await readJson(layoutFile);
    assert.ok(reloadedLayout.nodes['g-unplaced'], '写前固化后父场景 g-unplaced 应在 layout.json 中');
    for (const id of unplacedIds) {
      assert.ok(reloadedLayout.nodes[id], `写前固化后兄弟画板 ${id} 应在 layout.json 中`);
    }

    // 解散 ⌘⇧G 后画板回到 g-unplaced 且顺序稳定
    await b.wait(`[data-section="${edgeSec.id}"] [data-testid="section-title"]`);
    await b.evaluate(id => {
      document.querySelector(`[data-section="${id}"] [data-testid="section-title"]`)?.click();
    }, edgeSec.id);
    await b.wait(`[data-section="${edgeSec.id}"][data-section-selected="true"]`);
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('g', mod | shift);
    await waitFor(async () => !(await readJson(canvasFile)).groups.some(g => g.id === edgeSec.id), '解散碰板分组');
    await waitRafs(b, 4);
    const dissolvedCanvas = await readJson(canvasFile);
    assert.equal(dissolvedCanvas.scenes.find(s => s.id === 'u2')?.parent, 'g-unplaced', '解散后 u2 回到 g-unplaced');
    assert.equal(dissolvedCanvas.scenes.find(s => s.id === 'u3')?.parent, 'g-unplaced', '解散后 u3 回到 g-unplaced');
    const dissolvedRects = await readBoardRects(b, unplacedIds);
    assert.deepEqual(
      [...unplacedIds].sort((a, c) => dissolvedRects[a].left - dissolvedRects[c].left),
      unplacedIds,
      '解散后 6 块画板横向顺序应严格不变',
    );

    // 3. 总览 :overview 下选中 g-unplaced 画板成组不偷画板 + 防嵌套 + 混合跳过 + 页面画板解散回原页面
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/?scene=.' });
    await b.wait(plane + '[data-mode="preview"]');
    await b.wait(boardTitle('u1'));
    await b.wait(boardTitle('u2'));
    await waitRafs(b, 4);

    // 总览下选中 u1 与 u2 按 ⌘G -> 继承 parent: 'g-unplaced'
    await b.click(boardTitle('u1'));
    await b.wait('[data-board="u1"][data-board-selected="true"]');
    await shiftClick(boardTitle('u2'));
    await b.wait('[data-board="u2"][data-board-selected="true"]');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('g', mod);
    await waitFor(async () => (await readJson(canvasFile)).groups.filter(g => g.kind === 'section').length === 1, '总览 ⌘G 成组落盘');
    const overviewSec = (await readJson(canvasFile)).groups.find(g => g.kind === 'section');
    assert.equal(overviewSec.parent, 'g-unplaced', '总览下选中同一场景画板成组应继承原场景 parent');
    await b.wait(`[data-section="${overviewSec.id}"]`);
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');

    // 已有分组内再按 ⌘G -> 拦截不生成嵌套分组并显示提示
    await b.click(boardTitle('u1'));
    await b.wait('[data-board="u1"][data-board-selected="true"]');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('g', mod);
    await b.wait('[data-testid="section-notice"]');
    assert.match(await b.text('[data-testid="section-notice"]'), /暂不支持嵌套分组/, '应提示暂不支持嵌套分组');
    assert.equal((await readJson(canvasFile)).groups.filter(g => g.kind === 'section').length, 1, '不应生成重叠嵌套分组');

    // P1-2a：混合碰板时 u3 距 u2 仅 160px（新框与 overviewSec 重叠）-> 跳过 u2 仅建 u3 分组并自动右推避让留出 48px 安全距，⌘Z 精确复原
    const layoutBeforeTight = await readJson(layoutFile);
    const tightMixedCoords = await b.evaluate(() => {
      const u2 = document.querySelector('[data-board="u2"] .board-surface').getBoundingClientRect();
      const u3 = document.querySelector('[data-board="u3"] .board-surface').getBoundingClientRect();
      return { x1: u2.right - 16, y1: u2.top + 8, x2: u3.left + 16, y2: u3.top + 40 };
    });
    await drawSection(b, tightMixedCoords.x1, tightMixedCoords.y1, tightMixedCoords.x2, tightMixedCoords.y2);
    await waitFor(async () => (await readJson(canvasFile)).groups.filter(g => g.kind === 'section').length === 2, 'P1-2a 混合碰板不再硬拦截重叠，仅对自由画板 u3 建组');
    await waitFor(
      () => b.evaluate(() => (document.querySelector('[data-testid="section-notice"]')?.textContent ?? '').includes('已跳过其他分组内的画板')),
      'P1-2a 混合碰板应提示已跳过已有分组内画板',
    );
    const tightCanvas = await readJson(canvasFile);
    const tightSec = tightCanvas.groups.find(g => g.kind === 'section' && g.id !== overviewSec.id);
    await waitFor(async () => Boolean((await readJson(layoutFile)).nodes[tightSec.id]), 'P1-2a 等待新分组布局落盘');
    const tightLayout = await readJson(layoutFile);
    assert.equal(tightCanvas.scenes.find(s => s.id === 'u2')?.parent, overviewSec.id, 'P1-2a 已有分组内 u2 不得被静默抢走');
    assert.equal(tightCanvas.scenes.find(s => s.id === 'u3')?.parent, tightSec.id, 'P1-2a 自由画板 u3 归入新分组');
    const tA = tightLayout.nodes[overviewSec.id];
    const tB = tightLayout.nodes[tightSec.id];
    assert.ok(tB.x >= tA.x + tA.w + 48, `P1-2a 新分组应自动向右避让留出 >=48px 安全距: A=${JSON.stringify(tA)}, B=${JSON.stringify(tB)}`);
    // ⌘Z 精确撤销并恢复 u3 原位置
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('z', mod);
    await waitFor(async () => (await readJson(canvasFile)).groups.filter(g => g.kind === 'section').length === 1, 'P1-2a Cmd+Z 撤销自动避让建组');
    await waitRafs(b, 4);
    assert.deepEqual((await readJson(layoutFile)).nodes.u3, layoutBeforeTight.nodes.u3, 'P1-2a 撤销后 u3 应回到原位');

    // P1-2a-2：同一排相邻两组先后按 ⌘G 成组（u1+u2 已成组 -> 再选 u3+u4 按 ⌘G）-> 右侧分组连同内部画板右推留出 >=48px 安全距，⌘Z 精准复原
    await b.wait(boardTitle('u3'));
    await b.wait(boardTitle('u4'));
    await b.click(boardTitle('u3'));
    await b.wait('[data-board="u3"][data-board-selected="true"]');
    await shiftClick(boardTitle('u4'));
    await b.wait('[data-board="u4"][data-board-selected="true"]');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('g', mod);
    await waitFor(async () => (await readJson(canvasFile)).groups.filter(g => g.kind === 'section').length === 2, 'P1-2a-2 相邻第二组 ⌘G 成组不卡手');
    const adjCanvas = await readJson(canvasFile);
    const adjSec = adjCanvas.groups.find(g => g.kind === 'section' && g.id !== overviewSec.id);
    await waitFor(async () => Boolean((await readJson(layoutFile)).nodes[adjSec.id]), 'P1-2a-2 等待相邻新分组布局落盘');
    const adjLayout = await readJson(layoutFile);
    const adjA = adjLayout.nodes[overviewSec.id];
    const adjB = adjLayout.nodes[adjSec.id];
    assert.ok(adjB.x >= adjA.x + adjA.w + 48, `P1-2a-2 右侧分组应右推留出 >=48px 安全距: A=${JSON.stringify(adjA)}, B=${JSON.stringify(adjB)}`);
    assert.equal(adjB.x - (adjA.x + adjA.w), 48, 'P1-2a-2 右侧分组应精确留出 48px 安全距');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('z', mod);
    await waitFor(async () => (await readJson(canvasFile)).groups.filter(g => g.kind === 'section').length === 1, 'P1-2a-2 Cmd+Z 撤销相邻第二组');
    await waitRafs(b, 4);
    assert.deepEqual((await readJson(layoutFile)).nodes.u3, layoutBeforeTight.nodes.u3, 'P1-2a-2 撤销后 u3 精准复原');
    assert.deepEqual((await readJson(layoutFile)).nodes.u4, layoutBeforeTight.nodes.u4, 'P1-2a-2 撤销后 u4 精准复原');

    // P1-2b：切回 g-unplaced 将 u3 下移到与 overviewSec 留足间距，再手绘同时碰到 u2（已有分组内）与自由画板 u3 -> 仅归入 u3 且两分组严格不重叠
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/?scene=g-unplaced' });
    await b.wait(plane + '[data-mode="preview"]');
    await b.wait(boardTitle('u2'));
    await b.wait(boardTitle('u3'));
    await b.wait(`[data-section="${overviewSec.id}"]`);
    await waitRafs(b, 4);
    const u3Before = (await readJson(layoutFile)).nodes.u3;
    // 通过画布 API 将 u3 下移至 overviewSec 底边下方（留足顶部标题带 144px + 额外间距，保证仅包裹 u3 的新框不与 overviewSec 重叠）
    const curLayout = await readJson(layoutFile);
    const overviewSecNode = curLayout.nodes[overviewSec.id];
    const u3TargetY = overviewSecNode.y + overviewSecNode.h + 180;
    const moveRes = await b.evaluate(async ({ slug, origin, node }) => {
      const stateRes = await fetch(`${origin}/${slug}/api/canvas`);
      const state = await stateRes.json();
      const res = await fetch(`${origin}/${slug}/api/layout`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'If-Match': `"${state.etags.layout}"` },
        body: JSON.stringify({ nodes: { u3: node } }),
      });
      return res.status;
    }, { slug: app.slug, origin: app.origin, node: { x: u3Before.x - 480, y: u3TargetY } });
    assert.equal(moveRes, 200, '准备混合碰板测试位置');
    await b.call('Page.reload', { ignoreCache: true });
    await b.wait(plane + '[data-mode="preview"]');
    await b.wait(boardTitle('u2'));
    await b.wait(boardTitle('u3'));
    await b.wait(`[data-section="${overviewSec.id}"]`);
    await waitRafs(b, 5);

    const mixedCoords = await b.evaluate(() => {
      const u2 = document.querySelector('[data-board="u2"] .board-surface').getBoundingClientRect();
      const u3 = document.querySelector('[data-board="u3"] .board-surface').getBoundingClientRect();
      return { x1: u2.right - 12, y1: u2.bottom - 16, x2: u3.right - 64, y2: u3.top + 20 };
    });
    await drawSection(b, mixedCoords.x1, mixedCoords.y1, mixedCoords.x2, mixedCoords.y2);
    await waitFor(async () => (await readJson(canvasFile)).groups.filter(g => g.kind === 'section').length === 2, '混合手绘仅对自由画板建组');
    await waitFor(
      () => b.evaluate(() => (document.querySelector('[data-testid="section-notice"]')?.textContent ?? '').includes('已跳过其他分组内的画板')),
      '混合手绘应提示已跳过已有分组内画板',
    );
    const mixedCanvas = await readJson(canvasFile);
    const secondSec = mixedCanvas.groups.find(g => g.kind === 'section' && g.id !== overviewSec.id);
    assert.equal(mixedCanvas.scenes.find(s => s.id === 'u2')?.parent, overviewSec.id, '已有分组内 u2 不得被静默抢走');
    assert.equal(mixedCanvas.scenes.find(s => s.id === 'u3')?.parent, secondSec.id, '自由画板 u3 应归入新分组');
    assert.equal(secondSec.parent, 'g-unplaced', '新分组同样应继承 g-unplaced');

    // 显式断言新建 secondSec 与 overviewSec 外框严格不重叠
    const mixedLayout = await readJson(layoutFile);
    const secRectA = mixedLayout.nodes[overviewSec.id];
    const secRectB = mixedLayout.nodes[secondSec.id];
    const strictlyOverlaps = secRectA.x < secRectB.x + secRectB.w
      && secRectA.x + secRectA.w > secRectB.x
      && secRectA.y < secRectB.y + secRectB.h
      && secRectA.y + secRectA.h > secRectB.y;
    assert.equal(
      strictlyOverlaps,
      false,
      `secondSec 与 overviewSec 必须严格不重叠: overviewSec=${JSON.stringify(secRectA)}, secondSec=${JSON.stringify(secRectB)}`,
    );

    // 切回 g-unplaced 确认 u1/u2/u3 全部仍在原场景
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/?scene=g-unplaced' });
    await b.wait(boardTitle('u1'));
    await b.wait(boardTitle('u2'));
    await b.wait(boardTitle('u3'));

    // 页面下画板 b-page-1（parent: p-sub）成组后再解散，应回到原页面 p-sub
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/?scene=g-page-scene' });
    await b.wait(boardTitle('b-page-1'));
    await b.click(boardTitle('b-page-1'));
    await b.wait('[data-board="b-page-1"][data-board-selected="true"]');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('g', mod);
    await waitFor(async () => (await readJson(canvasFile)).scenes.find(s => s.id === 'b-page-1')?.parent !== 'p-sub', '页内画板 b-page-1 成组');
    const pageSecId = (await readJson(canvasFile)).scenes.find(s => s.id === 'b-page-1')?.parent;
    await b.wait(`[data-section="${pageSecId}"] [data-testid="section-title"]`);
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');
    await b.evaluate(id => {
      document.querySelector(`[data-section="${id}"] [data-testid="section-title"]`)?.click();
    }, pageSecId);
    await b.wait(`[data-section="${pageSecId}"][data-section-selected="true"]`);
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('g', mod | shift);
    await waitFor(async () => (await readJson(canvasFile)).scenes.find(s => s.id === 'b-page-1')?.parent === 'p-sub', '解散分组后画板应回到原页面 p-sub');

    assert.deepEqual(errors, [], `不应有未捕获运行时异常: ${errors.join('\n')}`);
    console.log('未固化场景建/删/碰板归组/撤销重做/刷新/总览归属/防嵌套/回原页面验收全部通过');
  });
} finally {
  await app.close();
  await removeTempDir(temporary);
}
