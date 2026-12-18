import assert from 'node:assert/strict';
import test from 'node:test';
import { floatingPanelPosition, nextFloatingHidden, visibilityRatio } from '../src/workspace/floating-panel.mjs';

const box = (left, top, right, bottom) => ({ left, top, right, bottom });
const viewport = box(0, 0, 1000, 720);
const size = { width: 280, height: 360 };

test('有空间时贴在对象右侧', () => {
  assert.deepEqual(floatingPanelPosition(box(240, 140, 440, 290), viewport, [], size),
    { side: 'right', left: 456, top: 140, ...size });
});

test('右侧放不下时换左侧', () => {
  assert.deepEqual(floatingPanelPosition(box(700, 170, 900, 430), viewport, [], size),
    { side: 'left', left: 404, top: 170, ...size });
});

test('两侧都放不下时贴边并缩短面板，保留对象可见', () => {
  const result = floatingPanelPosition(box(200, 0, 800, 480), viewport, [], size);
  assert.deepEqual(result, { side: 'bottom', left: 360, top: 496, width: 280, height: 208 });
});

test('宽对象/Section 回退到下方且空间充裕时，紧贴目标下缘而非贴视口底边', () => {
  const shortPanel = { width: 280, height: 200 };
  const wideSection = box(120, 80, 880, 260);
  assert.deepEqual(floatingPanelPosition(wideSection, viewport, [], shortPanel),
    { side: 'bottom', left: 360, top: 276, ...shortPanel });
});

test('宽对象/Section 回退到上方且空间充裕时，紧贴目标上缘而非贴视口顶边，并继续避开障碍物', () => {
  const shortPanel = { width: 280, height: 200 };
  const wideBoard = box(120, 420, 880, 680);
  assert.deepEqual(floatingPanelPosition(wideBoard, viewport, [], shortPanel),
    { side: 'top', left: 360, top: 204, ...shortPanel });

  const sidebar = box(0, 0, 380, 720);
  const shifted = floatingPanelPosition(wideBoard, viewport, [sidebar], shortPanel);
  assert.equal(shifted.side, 'top');
  assert.equal(shifted.top, 204);
  assert.ok(shifted.left >= sidebar.right + 16);
});

test('工具胶囊占住右边时，先尝试在同侧滑开放置', () => {
  const target = box(275, 100, 650, 240);
  const tools = box(900, 80, 980, 170);
  assert.deepEqual(floatingPanelPosition(target, viewport, [tools], size),
    { side: 'right', left: 666, top: 186, ...size });
});

test('可见比例：对象小于视口时按对象面积计算', () => {
  assert.equal(visibilityRatio(box(100, 100, 300, 300), viewport), 1);
  assert.equal(visibilityRatio(box(-100, 100, 100, 300), viewport), 0.5);
  assert.equal(visibilityRatio(box(-161, 100, 39, 300), viewport), 0.195);
  assert.equal(visibilityRatio(box(1100, 100, 1300, 300), viewport), 0);
  assert.equal(visibilityRatio(box(100, 100, 100, 300), viewport), 0);
});

test('可见比例：对象大于视口时按视口面积计算', () => {
  assert.equal(visibilityRatio(box(-400, -300, 1400, 1020), viewport), 1);
  assert.equal(visibilityRatio(box(500, -200, 2000, 1000), viewport), 0.5);
  assert.equal(visibilityRatio(box(850, -200, 2000, 1000), viewport), 0.15);
  assert.equal(visibilityRatio(box(1000, -200, 2000, 1000), viewport), 0);
});

test('滞回：<20% 隐藏，≥30% 恢复，中间区间保持上一状态', () => {
  assert.equal(nextFloatingHidden(0, false), true);
  assert.equal(nextFloatingHidden(0.199, false), true);
  assert.equal(nextFloatingHidden(0.199, true), true);
  assert.equal(nextFloatingHidden(0.2, false), false);
  assert.equal(nextFloatingHidden(0.2, true), true);
  assert.equal(nextFloatingHidden(0.25, false), false);
  assert.equal(nextFloatingHidden(0.25, true), true);
  assert.equal(nextFloatingHidden(0.299, false), false);
  assert.equal(nextFloatingHidden(0.299, true), true);
  assert.equal(nextFloatingHidden(0.3, false), false);
  assert.equal(nextFloatingHidden(0.3, true), false);
  assert.equal(nextFloatingHidden(1, true), false);
});

test('移除出视口停靠逻辑：完全在左侧外时不再反向贴右边缘', () => {
  const result = floatingPanelPosition(box(-300, 150, -20, 400), viewport, [], size);
  assert.notEqual(result.side, 'left');
});

test('浮动面板切换画板时不触发跨坐标飞移，仅在 Pin/取消 Pin 时播放位移动效', async () => {
  const { readFileSync } = await import('node:fs');
  const floatingSource = readFileSync(new URL('../src/workspace/floating-panel.jsx', import.meta.url), 'utf8');
  const togglesSource = readFileSync(new URL('../src/workspace/use-panel-toggles.jsx', import.meta.url), 'utf8');
  const flowSource = readFileSync(new URL('../src/flow/flow-adapter.jsx', import.meta.url), 'utf8');
  // useFloatingPanel 自身不得调用 snapshot，确保切换选中画板不跨坐标飞移；但须调用 play 承接 Pin 快照
  assert.equal(/motion(?:\?\.)?\.snapshot|floatingMoving/.test(floatingSource), false);
  assert.match(floatingSource, /motion\?\.play\?\.\(panel\)/);
  assert.match(togglesSource, /inspectorMotion\.snapshot\(inspectorRef\.current\)/);
  assert.match(flowSource, /board-multi-drag-layer[\s\S]*data-board-move-handle="surface"/);
});
