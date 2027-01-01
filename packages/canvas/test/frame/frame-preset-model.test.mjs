import assert from 'node:assert/strict';
import test from 'node:test';
import { devicePresets, listedPresetsForCategory } from '@miyoo/schema/layout';
import {
  buildFramePresetGroups,
  clampFrameSize,
  computeFrameDrawGeometry,
  formatFrameDimensions,
  FRAME_GRID_SIZE,
  FRAME_MIN_HEIGHT,
  FRAME_MIN_WIDTH,
  isFrameDragThresholdMet,
  MINIAPP_FRAME_PRESET,
  nextFrameTitle,
  resolveFramePresetPlacement,
  screenToWorldPoint,
  snapToGrid,
} from '../../src/frame/frame-preset-model.mjs';

test('[业务] Frame 预设分组：复用 schema 手机/平板/桌面端并补齐小程序 375×812', () => {
  const groups = buildFramePresetGroups();
  assert.deepEqual(groups.map(g => g.id), ['mobile', 'tablet', 'desktop', 'miniapp']);

  const mobile = groups.find(g => g.id === 'mobile');
  const tablet = groups.find(g => g.id === 'tablet');
  const desktop = groups.find(g => g.id === 'desktop');
  const miniapp = groups.find(g => g.id === 'miniapp');

  assert.equal(mobile.presets.length, listedPresetsForCategory('mobile').length);
  assert.equal(tablet.presets.length, listedPresetsForCategory('tablet').length);
  assert.equal(desktop.presets.length, listedPresetsForCategory('pc').length);
  assert.equal(desktop.presets[0].w, devicePresets.desktop.w);
  assert.equal(desktop.presets[0].h, devicePresets.desktop.h);

  assert.equal(miniapp.label, '小程序');
  assert.equal(miniapp.presets.length, 1);
  assert.equal(miniapp.presets[0].w, MINIAPP_FRAME_PRESET.w);
  assert.equal(miniapp.presets[0].w, 375);
  assert.equal(miniapp.presets[0].h, 812);
  assert.equal(formatFrameDimensions(390.4, 843.6), '390 × 844');
});

test('[业务] Frame 默认命名：按 Frame 1/2/3 递增并自动补位空缺', () => {
  assert.equal(nextFrameTitle([]), 'Frame 1');
  assert.equal(nextFrameTitle([{ title: '首页' }, { title: 'Frame 1' }]), 'Frame 2');
  assert.equal(nextFrameTitle([{ title: 'Frame 1' }, { name: 'Frame 3' }]), 'Frame 2');
  assert.equal(nextFrameTitle([{ title: 'frame 1' }, { title: 'Frame 2' }]), 'Frame 3');
  assert.equal(nextFrameTitle([{ title: 'Frame 0' }, { title: 'Frame abc' }]), 'Frame 1');
});

test('[业务] Frame 网格对齐与最小宽高夹取：对齐 8px 且不低于 64×64', () => {
  assert.equal(FRAME_GRID_SIZE, 8);
  assert.equal(FRAME_MIN_WIDTH, 64);
  assert.equal(FRAME_MIN_HEIGHT, 64);

  assert.equal(snapToGrid(11), 8);
  assert.equal(snapToGrid(12), 16);
  assert.equal(snapToGrid(-13), -16);
  assert.equal(snapToGrid(Number.NaN), 0);
  assert.equal(snapToGrid(15, 0), 15);

  assert.deepEqual(clampFrameSize(10, 20), { w: 64, h: 64 });
  assert.deepEqual(clampFrameSize(-120, 48), { w: 120, h: 64 });
  assert.deepEqual(clampFrameSize(390.4, 844.2), { w: 390, h: 844 });
  assert.deepEqual(clampFrameSize(Number.NaN, 100), { w: 64, h: 100 });
});

test('[业务] Frame 拖拽拉框几何：阈值判定、世界坐标换算与四象限对齐夹取', () => {
  assert.equal(isFrameDragThresholdMet({ x: 0, y: 0 }, { x: 3, y: 0 }), false);
  assert.equal(isFrameDragThresholdMet({ x: 0, y: 0 }, { x: 4, y: 0 }), true);
  assert.equal(isFrameDragThresholdMet({ x: 0, y: 0 }, { x: 3, y: 4 }), true);

  assert.deepEqual(
    screenToWorldPoint(250, 170, { left: 50, top: 20 }, { x: 100, y: 50, zoom: 2 }),
    { x: 50, y: 50 },
  );

  // 正向拖拽（左上 → 右下），2x 缩放并对齐 8px 网格
  const normal = computeFrameDrawGeometry({
    origin: { x: 100, y: 100 },
    current: { x: 504, y: 310 },
    rect: { left: 0, top: 0 },
    camera: { x: 0, y: 0, zoom: 2 },
    snap: true,
  });
  assert.deepEqual(normal.worldRect, { x: 48, y: 48, w: 208, h: 104 });
  assert.deepEqual(normal.box, { left: 96, top: 96, width: 416, height: 208 });
  assert.equal(normal.label, '208 × 104');

  // 反向拖拽且小于 64×64：保持起点锚定并夹取最小尺寸
  const tinyReverse = computeFrameDrawGeometry({
    origin: { x: 200, y: 200 },
    current: { x: 185, y: 190 },
    rect: { left: 0, top: 0 },
    camera: { x: 0, y: 0, zoom: 1 },
    snap: true,
  });
  assert.deepEqual(tinyReverse.worldRect, { x: 136, y: 136, w: 64, h: 64 });
  assert.equal(tinyReverse.label, '64 × 64');

  // 关闭吸附时仅取整
  const unsnapped = computeFrameDrawGeometry({
    origin: { x: 10, y: 10 },
    current: { x: 113, y: 93 },
    snap: false,
  });
  assert.deepEqual(unsnapped.worldRect, { x: 10, y: 10, w: 103, h: 83 });
});

test('[业务] 预设新建 Frame 落位：放在全部内容（画板/分组/自由元素）最右侧空白处且顶部与最上内容对齐', () => {
  assert.deepEqual(resolveFramePresetPlacement({ boards: [] }), { x: 0, y: 0 });
  // 最右侧画板在第二排 y=960，但整体内容最上边在 y=80，且右侧分组框延伸到 x=1600
  const placed = resolveFramePresetPlacement({
    boards: [
      { id: 'b1', x: 100, y: 80, w: 390, h: 844 },
      { id: 'b2', x: 600, y: 960, w: 390, h: 844 },
    ],
    captions: [
      { id: 'sec1', kind: 'section', frame: { x: 1100, y: 120, w: 500, h: 600 } },
    ],
    elements: [
      { id: 'el1', x: 120, y: 40, w: 200, h: 32 },
    ],
  });
  assert.deepEqual(placed, { x: 1664, y: 40 });
});
