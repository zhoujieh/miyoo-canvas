import assert from 'node:assert/strict';
import test from 'node:test';
import {
  boardsCapturedBySectionRect,
  classifySectionDrawCapture,
  collectSectionSnapPeers,
  computeSectionExpandItems,
  computeSectionFrame,
  createSectionId,
  findContainingSection,
  hasExplicitSectionSize,
  mergeSectionPreview,
  migrateLegacySections,
  nextSectionTitle,
  planSectionDrawPreview,
  planSectionLayoutNodes,
  rectsIntersect,
  resizeRect,
  resizeSectionRect,
  resolveDrawnSectionFrame,
  resolveGroupParentForBoards,
  resolveGroupShortcutAction,
  SECTION_BOARD_HEADING,
  SECTION_DEFAULT_HEIGHT,
  SECTION_DEFAULT_RADIUS,
  SECTION_DEFAULT_WIDTH,
  SECTION_MIN_HEIGHT,
  SECTION_MIN_WIDTH,
  SECTION_PADDING,
  SECTION_TOP_INSET,
  sectionContentBounds,
} from '../src/canvas/section-model.mjs';
import { deviceGeometry, isCustomDeviceBoard } from '../src/board/devices.mjs';
import { boardAlignment, snapBoardDrag } from '../src/canvas/canvas-guides.mjs';
import { createSceneModel, overviewId } from '../src/workspace/scene-model.mjs';

test('sectionContentBounds 计入 44px 画板标题带与统一 100px 四边视觉内间距，空列表返回 null', () => {
  assert.equal(SECTION_PADDING, 100);
  assert.equal(SECTION_TOP_INSET, 144);
  assert.equal(SECTION_DEFAULT_RADIUS, 24);
  assert.equal(sectionContentBounds([]), null);
  const bounds = sectionContentBounds([
    { x: 100, y: 200, w: 300, h: 400 },
    { x: 500, y: 240, w: 320, h: 500 },
  ]);
  assert.deepEqual(bounds, {
    x: 100 - SECTION_PADDING,
    y: 200 - SECTION_BOARD_HEADING - SECTION_PADDING,
    w: (820 - 100) + SECTION_PADDING * 2,
    h: (740 - (200 - SECTION_BOARD_HEADING)) + SECTION_PADDING * 2,
  });
  // 验证四边视觉留白严格均为 100px（顶边自画板标题带顶部 y-44 起算）
  assert.equal(100 - bounds.x, 100);
  assert.equal((200 - SECTION_BOARD_HEADING) - bounds.y, 100);
  assert.equal((bounds.x + bounds.w) - 820, 100);
  assert.equal((bounds.y + bounds.h) - 740, 100);
});

test('computeSectionFrame：空旧版分组使用默认最小尺寸；显式分组在子板超出时自动并集外扩', () => {
  const emptyLegacy = computeSectionFrame({ x: 20, y: 40 }, [], undefined);
  assert.deepEqual(emptyLegacy, {
    x: 20, y: 40, w: SECTION_DEFAULT_WIDTH, h: SECTION_DEFAULT_HEIGHT, empty: true, explicit: false,
  });

  const explicit = computeSectionFrame(
    { x: 0, y: 0 },
    [{ x: 120, y: 160, w: 200, h: 200 }],
    { x: 0, y: 0, w: 600, h: 500 },
  );
  assert.deepEqual(explicit, { x: 0, y: 0, w: 600, h: 500, empty: false, explicit: true });

  const expanded = computeSectionFrame(
    { x: 0, y: 0 },
    [{ x: 500, y: 400, w: 300, h: 200 }],
    { x: 0, y: 0, w: 600, h: 500 },
  );
  assert.equal(expanded.w, 800 + SECTION_PADDING);
  assert.equal(expanded.h, 600 + SECTION_PADDING);
  assert.equal(expanded.explicit, true);
});

test('planSectionLayoutNodes：显式 Section 纯平移时仅更新自身节点，不重写子画板坐标', () => {
  const existingNodes = {
    'sec-a': { x: 100, y: 100, w: 500, h: 600 },
    b1: { x: 48, y: 92 },
  };
  const section = { id: 'sec-a', x: 100, y: 100, frame: { x: 100, y: 100, w: 500, h: 600 } };
  const directChildren = [{ id: 'b1', x: 148, y: 192 }];
  const items = planSectionLayoutNodes({
    section,
    nextFrame: { x: 220, y: 160, w: 500, h: 600 },
    directChildren,
    existingNodes,
    shiftChildrenBy: { x: 120, y: 60 },
  });
  assert.deepEqual(items, [
    {
      id: 'sec-a',
      before: { x: 100, y: 100, w: 500, h: 600 },
      after: { x: 220, y: 160, w: 500, h: 600 },
    },
  ]);
});

test('migrateLegacySections 平滑迁移旧版无 w/h 分组，且所有画板世界坐标严格保持不变', () => {
  const canvas = {
    defaults: { device: { w: 300, h: 400 } },
    groups: [
      { id: 'legacy-flow', title: '旧流程', kind: 'section' },
      { id: 'empty-sec', title: '空分组', kind: 'section' },
    ],
    pages: [{ id: 'p1', parent: 'legacy-flow' }],
    scenes: [
      { id: 'b1', parent: 'legacy-flow' },
      { id: 'b2', parent: 'p1' },
    ],
  };
  const layout = {
    nodes: {
      'legacy-flow': { x: 50, y: 80 },
      b1: { x: 0, y: 0 },
      p1: { x: 420, y: 10 },
      b2: { x: 0, y: 0 },
    },
  };
  const beforeModel = createSceneModel(canvas, layout, {});
  const { nodesPatch, migratedIds } = migrateLegacySections(canvas, layout, beforeModel);
  assert.deepEqual(migratedIds, ['legacy-flow', 'empty-sec']);
  assert.ok(hasExplicitSectionSize(nodesPatch['legacy-flow']));
  assert.ok(hasExplicitSectionSize(nodesPatch['empty-sec']));
  assert.equal(nodesPatch['empty-sec'].w, SECTION_DEFAULT_WIDTH);

  const afterModel = createSceneModel(canvas, { nodes: { ...layout.nodes, ...nodesPatch } }, {});
  for (const id of ['b1', 'b2']) {
    assert.deepEqual(
      { x: afterModel.boards.get(id).x, y: afterModel.boards.get(id).y },
      { x: beforeModel.boards.get(id).x, y: beforeModel.boards.get(id).y },
      `画板 ${id} 世界坐标应保持不变`,
    );
  }
});

test('computeSectionExpandItems 仅对显式 Section 生成外扩补丁，旧版 Section 返回 null', () => {
  const canvas = {
    defaults: { device: { w: 300, h: 400 } },
    groups: [
      { id: 'exp', title: '显式', kind: 'section' },
      { id: 'leg', title: '旧版', kind: 'section' },
    ],
    scenes: [
      { id: 'b-exp', parent: 'exp' },
      { id: 'b-leg', parent: 'leg' },
    ],
  };
  const layout = {
    nodes: {
      exp: { x: 0, y: 0, w: 500, h: 660 },
      'b-exp': { x: SECTION_PADDING, y: SECTION_TOP_INSET },
      leg: { x: 1000, y: 0 },
      'b-leg': { x: 0, y: 0 },
    },
  };
  const model = createSceneModel(canvas, layout, {});
  assert.equal(computeSectionExpandItems({
    section: model.sections.get('leg'),
    model,
    existingNodes: layout.nodes,
    boardOverrides: new Map([['b-leg', { x: 2000, y: 0 }]]),
  }), null);

  // 向右拖出显式 Section 边界：仅 w 增大，x/y 不变
  const rightExpand = computeSectionExpandItems({
    section: model.sections.get('exp'),
    model,
    existingNodes: layout.nodes,
    boardOverrides: new Map([['b-exp', { x: 400, y: SECTION_TOP_INSET }]]),
  });
  assert.ok(rightExpand);
  const secPatch = rightExpand.find(item => item.id === 'exp');
  assert.deepEqual(secPatch.after, { x: 0, y: 0, w: 700 + SECTION_PADDING, h: 660 });

  // 向左拖出显式 Section 边界：x 左移，同时重写子画板相对坐标
  const leftExpand = computeSectionExpandItems({
    section: model.sections.get('exp'),
    model,
    existingNodes: layout.nodes,
    boardOverrides: new Map([['b-exp', { x: -100, y: SECTION_TOP_INSET }]]),
  });
  const leftSec = leftExpand.find(item => item.id === 'exp');
  const leftBoard = leftExpand.find(item => item.id === 'b-exp');
  assert.equal(leftSec.after.x, -100 - SECTION_PADDING);
  assert.equal(leftBoard.after.x, SECTION_PADDING);
});

test('resizeSectionRect 受最小尺寸与子板包围盒约束', () => {
  const origin = { x: 0, y: 0, w: 600, h: 500 };
  const shrunkEmpty = resizeSectionRect(origin, 'se', { x: -500, y: -500 }, null);
  assert.deepEqual(shrunkEmpty, { x: 0, y: 0, w: SECTION_MIN_WIDTH, h: SECTION_MIN_HEIGHT });

  const minBounds = { x: 20, y: 40, w: 460, h: 380 };
  const clamped = resizeSectionRect(origin, 'nw', { x: 200, y: 200 }, minBounds);
  assert.equal(clamped.x, 20);
  assert.equal(clamped.y, 40);
  assert.equal(clamped.x + clamped.w, 600);
  assert.equal(clamped.y + clamped.h, 500);
});

test('findContainingSection 按画板中心点命中且重叠时优先面积最小者', () => {
  const sections = [
    { id: 'big', frame: { x: 0, y: 0, w: 1000, h: 1000 } },
    { id: 'small', frame: { x: 100, y: 100, w: 300, h: 300 } },
  ];
  assert.equal(findContainingSection({ x: 150, y: 150, w: 100, h: 100 }, sections)?.id, 'small');
  assert.equal(findContainingSection({ x: 700, y: 700, w: 100, h: 100 }, sections)?.id, 'big');
  assert.equal(findContainingSection({ x: 1200, y: 1200, w: 100, h: 100 }, sections), null);
});

test('mergeSectionPreview 同步平移 Section 容器与组内后代画板', () => {
  const canvas = {
    defaults: { device: { w: 200, h: 300 } },
    groups: [{ id: 's1', title: 'S1', kind: 'section' }],
    scenes: [{ id: 'b1', parent: 's1' }, { id: 'b2' }],
  };
  const layout = { nodes: { s1: { x: 0, y: 0, w: 400, h: 500 }, b1: { x: 48, y: 92 }, b2: { x: 800, y: 0 } } };
  const model = createSceneModel(canvas, layout, {});
  const overview = model.scene(overviewId);
  const next = mergeSectionPreview(overview, {
    id: 's1',
    frame: { x: 100, y: 50, w: 400, h: 500 },
    delta: { x: 100, y: 50 },
  }, model);
  assert.equal(next.boards.find(b => b.id === 'b1').x, 148);
  assert.equal(next.boards.find(b => b.id === 'b1').y, 142);
  assert.equal(next.boards.find(b => b.id === 'b2').x, overview.boards.find(b => b.id === 'b2').x);
});

test('createSectionId 与 nextSectionTitle 生成合法且不冲突的标识与标题', () => {
  const id = createSectionId(new Set(['section-a']));
  assert.match(id, /^[a-z][a-z0-9_-]{1,63}$/);
  assert.equal(nextSectionTitle([]), '新分组');
  assert.equal(nextSectionTitle([{ title: '新分组' }, { title: '新分组 2' }]), '新分组 3');
});

test('resizeRect 8 向缩放与 isCustomDeviceBoard 固定预设禁缩校验', () => {
  const origin = { x: 100, y: 100, w: 400, h: 300 };
  assert.deepEqual(resizeRect(origin, 'e', { x: 80, y: 40 }, { minW: 120, minH: 120 }), { x: 100, y: 100, w: 480, h: 300 });
  assert.deepEqual(resizeRect(origin, 'w', { x: -40, y: 40 }, { minW: 120, minH: 120 }), { x: 60, y: 100, w: 440, h: 300 });
  assert.deepEqual(resizeRect(origin, 'n', { x: 40, y: -60 }, { minW: 120, minH: 120 }), { x: 100, y: 40, w: 400, h: 360 });
  assert.deepEqual(resizeRect(origin, 's', { x: 40, y: 100 }, { minW: 120, minH: 120 }), { x: 100, y: 100, w: 400, h: 400 });
  assert.deepEqual(resizeRect(origin, 'nw', { x: 360, y: 260 }, { minW: 120, minH: 120 }), { x: 380, y: 280, w: 120, h: 120 });

  assert.equal(isCustomDeviceBoard({ device: { w: 400, h: 600 } }), true);
  assert.equal(isCustomDeviceBoard({}, { device: { w: 500, h: 700 } }), true);
  assert.equal(isCustomDeviceBoard({ device: 'iphone-15-pro' }), false);
  assert.equal(isCustomDeviceBoard({ device: 'desktop' }), false);
  assert.equal(isCustomDeviceBoard({}), false);
  assert.equal(deviceGeometry({ device: { w: 400, h: 600 } }, undefined, undefined, {}).isCustomSize, true);
  assert.equal(deviceGeometry({ device: 'iphone-15-pro' }, undefined, undefined, {}).isCustomSize, false);
  assert.equal(deviceGeometry({ device: 'desktop' }, undefined, undefined, {}).isCustomSize, false);
});

test('boardsCapturedBySectionRect 与 resolveGroupShortcutAction 覆盖框选纳组和 ⌘⇧G 智能切换', () => {
  const boards = [
    { id: 'b-in', x: 100, y: 100, w: 200, h: 200 },
    { id: 'b-majority', x: 260, y: 100, w: 200, h: 200 },
    { id: 'b-out', x: 600, y: 600, w: 200, h: 200 },
  ];
  const captured = boardsCapturedBySectionRect(boards, { x: 50, y: 50, w: 350, h: 350 });
  assert.deepEqual(captured.map(b => b.id), ['b-in', 'b-majority']);

  const mockModel = {
    boards: new Map([['b1', {}], ['b2', {}]]),
    sections: new Map([['sec-1', {}]]),
  };
  assert.deepEqual(resolveGroupShortcutAction({ selectedList: ['b1'], model: mockModel }), { action: 'group', boardIds: ['b1'] });
  assert.deepEqual(resolveGroupShortcutAction({ selectedList: ['b1', 'b2'], model: mockModel }), { action: 'group', boardIds: ['b1', 'b2'] });
  assert.deepEqual(resolveGroupShortcutAction({ selectedList: ['sec-1'], model: mockModel }), { action: 'dissolve', sectionId: 'sec-1' });
  assert.equal(resolveGroupShortcutAction({ selectedList: [], model: mockModel }), null);
});

test('collectSectionSnapPeers 收集同视图其他 Section 与自由画板并配合磁吸算法输出对齐与间距线', () => {
  const canvas = {
    defaults: { device: { w: 300, h: 400 } },
    groups: [
      { id: 'sc', title: '主场景', kind: 'flow' },
      { id: 's1', title: 'S1', kind: 'section', nav: false, parent: 'sc' },
      { id: 's2', title: 'S2', kind: 'section', nav: false, parent: 'sc' },
    ],
    scenes: [
      { id: 'b-in-1', parent: 's1' },
      { id: 'b-in-2', parent: 's2' },
      { id: 'b-free', parent: 'sc' },
    ],
  };
  const layout = {
    nodes: {
      sc: { x: 0, y: 0 },
      s1: { x: 0, y: 0, w: 500, h: 644 },
      'b-in-1': { x: 100, y: 144 },
      s2: { x: 660, y: 0, w: 500, h: 644 },
      'b-in-2': { x: 100, y: 144 },
      'b-free': { x: 1400, y: 0 },
    },
  };
  const model = createSceneModel(canvas, layout, {});
  const scene = model.scene('sc');
  const peers = collectSectionSnapPeers(model, scene, 's1');
  assert.deepEqual(peers.map(p => p.id).sort(), ['b-free', 's2']);

  // 拖动 s2 靠近 s1 右侧 160px（x=660）且顶边靠近 y=0 -> 吸附并输出对齐线与 160 间距提示
  const peersForS2 = collectSectionSnapPeers(model, scene, 's2');
  const box = { id: 's2', w: 500, h: 644 };
  const snapped = snapBoardDrag({ x: 662, y: 2 }, box, peersForS2, 1, true);
  assert.deepEqual(snapped.position, { x: 660, y: 0 });
  assert.ok(snapped.spacing.some(g => g.label === '160'));
  const align = boardAlignment({ ...box, ...snapped.position }, peersForS2, 1, { markers: true });
  assert.ok(align.some(line => line.axis === 'y'));

  // Alt 关闭磁吸时返回原始位置且无间距线
  const unsnapped = snapBoardDrag({ x: 662, y: 2 }, box, peersForS2, 1, false);
  assert.deepEqual(unsnapped, { position: { x: 662, y: 2 }, spacing: [] });
});

test('碰板相交捕获、已有分组阻塞区分与手绘最终框单一真相计算（✅3/✅4/✅5）', () => {
  // 1) 矩形相交：仅擦到 1px 边角或刚好边界接触即命中，不要求中心点或 >= 50% 面积
  assert.equal(rectsIntersect({ x: 0, y: 0, w: 100, h: 100 }, { x: 100, y: 50, w: 50, h: 50 }), true);
  assert.equal(rectsIntersect({ x: 0, y: 0, w: 100, h: 100 }, { x: 101, y: 50, w: 50, h: 50 }), false);

  const boards = [
    { id: 'b-edge', x: 395, y: 100, w: 200, h: 300 }, // 仅相交 5px（2.5% 面积）
    { id: 'b-touch', x: 400, y: 100, w: 200, h: 300 }, // 刚好贴边 x=400
    { id: 'b-grouped', x: 120, y: 120, w: 200, h: 300 }, // 已在已有 Section 内
    { id: 'b-far', x: 900, y: 900, w: 200, h: 300 }, // 不相交
  ];
  const worldRect = { x: 100, y: 100, w: 300, h: 200 }; // [100..400, 100..300]

  const touched = boardsCapturedBySectionRect(boards, worldRect);
  assert.deepEqual(touched.map(b => b.id), ['b-edge', 'b-touch', 'b-grouped']);

  // 2) classifySectionDrawCapture 清晰区分可归入与已在其他分组内的画板
  const sectionOf = id => (id === 'b-grouped' ? 'sec-existing' : null);
  const classified = classifySectionDrawCapture(boards, worldRect, { sectionOf });
  assert.deepEqual(classified.eligible.map(b => b.id), ['b-edge', 'b-touch']);
  assert.deepEqual(classified.blocked.map(b => b.id), ['b-grouped']);
  assert.deepEqual(classified.blockedSectionIds, ['sec-existing']);

  // 3) resolveDrawnSectionFrame：空框套最小尺寸保底；命中画板时画板不动、框自动撑大包住全部命中画板
  const tinyEmpty = resolveDrawnSectionFrame({ x: 50, y: 60, w: 80, h: 90 }, []);
  assert.deepEqual(tinyEmpty, { x: 50, y: 60, w: SECTION_MIN_WIDTH, h: SECTION_MIN_HEIGHT });

  const plan = planSectionDrawPreview({ boards, worldRect, sectionOf });
  assert.deepEqual(plan.capturedIds, ['b-edge', 'b-touch']);
  assert.deepEqual(plan.blockedIds, ['b-grouped']);
  assert.deepEqual(plan.blockedSectionIds, ['sec-existing']);
  // 外框包住 worldRect 与 eligible（b-edge x=395..595, b-touch x=400..600, y=100..400 含顶部 144/四边 100）
  assert.equal(plan.frame.x, Math.min(100, 395 - SECTION_PADDING));
  assert.equal(plan.frame.y, Math.min(100, 100 - SECTION_TOP_INSET));
  assert.equal(plan.frame.x + plan.frame.w, 600 + SECTION_PADDING);
  assert.equal(plan.frame.y + plan.frame.h, 400 + SECTION_PADDING);
  // 预览与落盘复算结果 100% 相等
  assert.deepEqual(plan.frame, resolveDrawnSectionFrame(worldRect, plan.captured));

  // 4) resolveGroupParentForBoards：总览里同场景成组继承原场景，跨场景拒绝混编
  const model = createSceneModel(
    {
      groups: [
        { id: 'sc-a', title: 'A', kind: 'flow' },
        { id: 'sc-b', title: 'B', kind: 'flow' },
      ],
      scenes: [
        { id: 'a1', parent: 'sc-a', device: { w: 200, h: 300 } },
        { id: 'a2', parent: 'sc-a', device: { w: 200, h: 300 } },
        { id: 'b1', parent: 'sc-b', device: { w: 200, h: 300 } },
        { id: 'u1', device: { w: 200, h: 300 } },
      ],
    },
    {},
    {},
  );
  assert.deepEqual(
    resolveGroupParentForBoards({ boardIds: ['a1', 'a2'], model, activeSceneId: overviewId }),
    { ok: true, parentSceneId: 'sc-a', conflictSceneIds: [] },
  );
  assert.deepEqual(
    resolveGroupParentForBoards({ boardIds: ['u1'], model, activeSceneId: overviewId }),
    { ok: true, parentSceneId: null, conflictSceneIds: [] },
  );
  const cross = resolveGroupParentForBoards({ boardIds: ['a1', 'b1'], model, activeSceneId: overviewId });
  assert.equal(cross.ok, false);
  assert.equal(cross.reason, 'cross-scene');
  assert.deepEqual(cross.conflictSceneIds.sort(), ['sc-a', 'sc-b']);
  const mixedWithUngrouped = resolveGroupParentForBoards({ boardIds: ['a1', 'u1'], model, activeSceneId: overviewId });
  assert.equal(mixedWithUngrouped.ok, false);
  assert.equal(mixedWithUngrouped.reason, 'cross-scene');
});
