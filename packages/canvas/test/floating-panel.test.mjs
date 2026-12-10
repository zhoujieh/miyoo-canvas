import assert from 'node:assert/strict';
import test from 'node:test';
import { floatingPanelPosition } from '../src/workspace/floating-panel.mjs';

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

test('工具胶囊占住右边时，先尝试在同侧滑开放置', () => {
  const target = box(275, 100, 650, 240);
  const tools = box(900, 80, 980, 170);
  assert.deepEqual(floatingPanelPosition(target, viewport, [tools], size),
    { side: 'right', left: 666, top: 186, ...size });
});

test('对象移出屏幕时停在最近边缘，保留 16px 并避开工具胶囊', () => {
  assert.deepEqual(floatingPanelPosition(box(1100, 140, 1300, 380), viewport, [], size),
    { side: 'right', left: 704, top: 140, ...size });
  assert.deepEqual(floatingPanelPosition(box(-300, 150, -20, 400), viewport, [], size),
    { side: 'left', left: 16, top: 150, ...size });
  assert.deepEqual(floatingPanelPosition(box(200, -160, 440, -30), viewport, [], size),
    { side: 'top', left: 180, top: 16, ...size });
  assert.deepEqual(floatingPanelPosition(box(1100, 140, 1300, 380), viewport, [box(950, 80, 980, 620)], size),
    { side: 'right', left: 654, top: 140, ...size });
});
