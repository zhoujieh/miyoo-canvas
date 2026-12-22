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
  rectsOverlapStrictly,
  resizeRect,
  resizeSectionRect,
  resolveDrawnSectionFrame,
  resolveGroupCreationPlan,
  resolveGroupParentForBoards,
  resolveGroupShortcutAction,
  resolveSectionDrawPointerPoint,
  SECTION_BOARD_HEADING,
  SECTION_CROSS_SCENE_NOTICE,
  SECTION_DEFAULT_HEIGHT,
  SECTION_DEFAULT_RADIUS,
  SECTION_DEFAULT_WIDTH,
  SECTION_DRAW_MIN_HEIGHT,
  SECTION_DRAW_MIN_WIDTH,
  SECTION_NESTED_NOTICE,
  SECTION_PADDING,
  SECTION_SKIP_NESTED_NOTICE,
  SECTION_TOP_INSET,
  sectionContentBounds,
} from '../../src/canvas/section-model.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { deviceGeometry, isCustomDeviceBoard } from '../../src/board/devices.mjs';
import { boardAlignment, snapBoardDrag } from '../../src/canvas/canvas-guides.mjs';
import { createSceneModel, overviewId } from '../../src/workspace/scene-model.mjs';

test('sectionContentBounds：显式口径四边 100px 内边距，默认 includeHeading 兼容旧版 44px 标题带', () => {
  assert.equal(SECTION_PADDING, 100);
  assert.equal(SECTION_TOP_INSET, 100);
  assert.equal(SECTION_DEFAULT_RADIUS, 24);
  assert.equal(sectionContentBounds([]), null);
  const boards = [
    { x: 100, y: 200, w: 300, h: 400 },
    { x: 500, y: 240, w: 320, h: 500 },
  ];
  const explicitBounds = sectionContentBounds(boards, { includeHeading: false });
  assert.deepEqual(explicitBounds, {
    x: 100 - SECTION_PADDING,
    y: 200 - SECTION_PADDING,
    w: (820 - 100) + SECTION_PADDING * 2,
    h: (740 - 200) + SECTION_PADDING * 2,
  });
  assert.equal(100 - explicitBounds.x, 100);
  assert.equal(200 - explicitBounds.y, 100);
  assert.equal((explicitBounds.x + explicitBounds.w) - 820, 100);
  assert.equal((explicitBounds.y + explicitBounds.h) - 740, 100);

  const legacyBounds = sectionContentBounds(boards);
  assert.deepEqual(legacyBounds, {
    x: 100 - SECTION_PADDING,
    y: 200 - SECTION_BOARD_HEADING - SECTION_PADDING,
    w: (820 - 100) + SECTION_PADDING * 2,
    h: (740 - (200 - SECTION_BOARD_HEADING)) + SECTION_PADDING * 2,
  });
});

test('[业务] computeSectionFrame：显式 Section 新画板 y=100 不向上顶扩 44px，老项目 y=144 零位移兼容', () => {
  const freshExplicit = computeSectionFrame(
    { x: 0, y: 0 },
    [{ x: 100, y: 100, w: 390, h: 844 }],
    { x: 0, y: 0, w: 590, h: 1044 },
  );
  assert.deepEqual(freshExplicit, { x: 0, y: 0, w: 590, h: 1044, empty: false, explicit: true });

  const legacyExplicit = computeSectionFrame(
    { x: 0, y: 0 },
    [{ x: 100, y: 144, w: 390, h: 844 }],
    { x: 0, y: 0, w: 590, h: 1088 },
  );
  assert.deepEqual(legacyExplicit, { x: 0, y: 0, w: 590, h: 1088, empty: false, explicit: true });

  const legacyImplicit = computeSectionFrame(
    { x: 0, y: 0 },
    [{ x: 100, y: 200, w: 300, h: 400 }],
    undefined,
  );
  assert.deepEqual(legacyImplicit, {
    x: 0,
    y: 200 - SECTION_BOARD_HEADING - SECTION_PADDING,
    w: 500,
    h: 400 + SECTION_BOARD_HEADING + SECTION_PADDING * 2,
    empty: false,
    explicit: false,
  });
});

test('[业务] computeSectionFrame：空旧版分组使用默认最小尺寸；显式分组在子板超出时自动并集外扩', () => {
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

test('[业务] planSectionLayoutNodes：显式 Section 纯平移时仅更新自身节点，不重写子画板坐标', () => {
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

test('[持久化] migrateLegacySections 平滑迁移旧版无 w/h 分组，且所有画板世界坐标严格保持不变', () => {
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

test('[业务] computeSectionExpandItems 仅对显式 Section 生成外扩补丁，旧版 Section 返回 null', () => {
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

test('[业务] resizeSectionRect 受手绘最小尺寸与子板包围盒约束', () => {
  const origin = { x: 0, y: 0, w: 600, h: 500 };
  const shrunkEmpty = resizeSectionRect(origin, 'se', { x: -500, y: -500 }, null);
  assert.deepEqual(shrunkEmpty, { x: 0, y: 0, w: SECTION_DRAW_MIN_WIDTH, h: SECTION_DRAW_MIN_HEIGHT });

  const minBounds = { x: 20, y: 40, w: 460, h: 380 };
  const clamped = resizeSectionRect(origin, 'nw', { x: 200, y: 200 }, minBounds);
  assert.equal(clamped.x, 20);
  assert.equal(clamped.y, 40);
  assert.equal(clamped.x + clamped.w, 600);
  assert.equal(clamped.y + clamped.h, 500);
});

test('[业务] findContainingSection 按画板中心点命中且重叠时优先面积最小者', () => {
  const sections = [
    { id: 'big', frame: { x: 0, y: 0, w: 1000, h: 1000 } },
    { id: 'small', frame: { x: 100, y: 100, w: 300, h: 300 } },
  ];
  assert.equal(findContainingSection({ x: 150, y: 150, w: 100, h: 100 }, sections)?.id, 'small');
  assert.equal(findContainingSection({ x: 700, y: 700, w: 100, h: 100 }, sections)?.id, 'big');
  assert.equal(findContainingSection({ x: 1200, y: 1200, w: 100, h: 100 }, sections), null);
});

test('[业务] mergeSectionPreview 同步平移 Section 容器与组内后代画板', () => {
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

test('[业务] createSectionId 与 nextSectionTitle 生成合法且不冲突的标识与标题', () => {
  const id = createSectionId(new Set(['section-a']));
  assert.match(id, /^[a-z][a-z0-9_-]{1,63}$/);
  assert.equal(nextSectionTitle([]), '新分组');
  assert.equal(nextSectionTitle([{ title: '新分组' }, { title: '新分组 2' }]), '新分组 3');
});

test('[业务] resizeRect 8 向缩放与 isCustomDeviceBoard 固定预设禁缩校验', () => {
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

test('[业务] boardsCapturedBySectionRect 与 resolveGroupShortcutAction 覆盖框选纳组及 ⌘G 成组 / ⌘⇧G 解散拆分', () => {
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
  assert.deepEqual(resolveGroupShortcutAction({ selectedList: ['b1'], model: mockModel, shift: false }), { action: 'group', boardIds: ['b1'] });
  assert.deepEqual(resolveGroupShortcutAction({ selectedList: ['b1', 'b2'], model: mockModel, shift: false }), { action: 'group', boardIds: ['b1', 'b2'] });
  assert.equal(resolveGroupShortcutAction({ selectedList: ['sec-1'], model: mockModel, shift: false }), null, '⌘G 选中分组不应解散');
  assert.deepEqual(resolveGroupShortcutAction({ selectedList: ['sec-1'], model: mockModel, shift: true }), { action: 'dissolve', sectionId: 'sec-1' });
  assert.equal(resolveGroupShortcutAction({ selectedList: ['b1'], model: mockModel, shift: true }), null, '⌘⇧G 选中画板不再成组');
  assert.equal(resolveGroupShortcutAction({ selectedList: [], model: mockModel, shift: false }), null);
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

test('[业务] 碰板相交捕获、已有分组阻塞区分与手绘最终框单一真相计算（✅3/✅4/✅5）', () => {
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

  // 3) resolveDrawnSectionFrame：空框套手绘最小尺寸 160×100；命中画板时画板不动、框按原始手绘框与画板包围盒取并集
  const tinyEmpty = resolveDrawnSectionFrame({ x: 50, y: 60, w: 80, h: 90 }, []);
  assert.deepEqual(tinyEmpty, { x: 50, y: 60, w: SECTION_DRAW_MIN_WIDTH, h: SECTION_DRAW_MIN_HEIGHT });
  const customEmpty = resolveDrawnSectionFrame({ x: 50, y: 60, w: 200, h: 120 }, []);
  assert.deepEqual(customEmpty, { x: 50, y: 60, w: 200, h: 120 });

  const plan = planSectionDrawPreview({ boards, worldRect, sectionOf });
  assert.deepEqual(plan.capturedIds, ['b-edge', 'b-touch']);
  assert.deepEqual(plan.blockedIds, ['b-grouped']);
  assert.deepEqual(plan.blockedSectionIds, ['sec-existing']);
  // 混合碰板：外框仅包裹 eligible 自由画板（b-edge x=395..595, b-touch x=400..600, y=100..400 含顶部 144/四边 100），
  // 不再并入伸入已有分组区域的原始 worldRect（x=100）
  assert.equal(plan.frame.x, 395 - SECTION_PADDING);
  assert.equal(plan.frame.y, 100 - SECTION_TOP_INSET);
  assert.equal(plan.frame.x + plan.frame.w, 600 + SECTION_PADDING);
  assert.equal(plan.frame.y + plan.frame.h, 400 + SECTION_PADDING);
  // 预览与落盘复算结果 100% 相等
  assert.deepEqual(plan.frame, resolveDrawnSectionFrame(worldRect, plan.captured, { contentOnly: true }));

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

test('[业务] resolveSectionDrawPointerPoint 防护 lostpointercapture 把终点拉回 (0, 0)', () => {
  const drag = { origin: { x: 100, y: 120 }, point: { x: 420, y: 360 } };
  // 正常 pointerup 使用事件坐标
  assert.deepEqual(
    resolveSectionDrawPointerPoint(drag, { clientX: 430, clientY: 370 }, { lostCapture: false }),
    { x: 430, y: 370 },
  );
  // lostpointercapture 携带 (0, 0) 或其他坐标时保留最后合法 drag.point
  assert.deepEqual(
    resolveSectionDrawPointerPoint(drag, { clientX: 0, clientY: 0 }, { lostCapture: true }),
    { x: 420, y: 360 },
  );
  assert.deepEqual(
    resolveSectionDrawPointerPoint(drag, { clientX: 10, clientY: 10 }, { lostCapture: true }),
    { x: 420, y: 360 },
  );
  // 正常 pointerup 若事件坐标缺失/非数值则回退 drag.point
  assert.deepEqual(
    resolveSectionDrawPointerPoint(drag, { clientX: NaN, clientY: undefined }, { lostCapture: false }),
    { x: 420, y: 360 },
  );
});

test('[业务] rectsOverlapStrictly 仅严格面积重叠返回 true，贴边返回 false', () => {
  assert.equal(rectsOverlapStrictly({ x: 0, y: 0, w: 100, h: 100 }, { x: 100, y: 0, w: 100, h: 100 }), false);
  assert.equal(rectsOverlapStrictly({ x: 0, y: 0, w: 100, h: 100 }, { x: 99, y: 50, w: 100, h: 100 }), true);
  assert.equal(rectsOverlapStrictly({ x: 0, y: 0, w: 0, h: 100 }, { x: 0, y: 0, w: 100, h: 100 }), false);
});

test('[业务] resolveGroupCreationPlan 统一执行总览归属继承、跨场景拦截与防嵌套防重叠', () => {
  const model = createSceneModel(
    {
      groups: [
        { id: 'sc-a', title: '场景A', kind: 'flow' },
        { id: 'sc-b', title: '场景B', kind: 'flow' },
        { id: 'sec-in-a', title: '已有分组', kind: 'section', nav: false, parent: 'sc-a' },
      ],
      scenes: [
        { id: 'a-free-1', parent: 'sc-a', device: { w: 200, h: 300 } },
        { id: 'a-free-2', parent: 'sc-a', device: { w: 200, h: 300 } },
        { id: 'a-grouped', parent: 'sec-in-a', device: { w: 200, h: 300 } },
        { id: 'b-free', parent: 'sc-b', device: { w: 200, h: 300 } },
      ],
    },
    {
      nodes: {
        'sec-in-a': { x: 0, y: 0, w: 400, h: 500 },
        'a-grouped': { x: 100, y: 144 },
      },
    },
    {},
  );
  const existingSections = [...model.sections.values()];

  // 1) 总览选中同一场景自由画板 -> 继承原场景 parentSceneId: 'sc-a'
  const sameScene = resolveGroupCreationPlan({
    boardIds: ['a-free-1', 'a-free-2'],
    model,
    activeSceneId: overviewId,
    source: 'select',
  });
  assert.deepEqual(sameScene, {
    ok: true,
    reason: null,
    message: null,
    boardIds: ['a-free-1', 'a-free-2'],
    parentSceneId: 'sc-a',
    warning: null,
  });

  // 2) 总览选中跨场景画板 -> 阻止混编并给轻提示
  const cross = resolveGroupCreationPlan({
    boardIds: ['a-free-1', 'b-free'],
    model,
    activeSceneId: overviewId,
    source: 'select',
  });
  assert.equal(cross.ok, false);
  assert.equal(cross.reason, 'cross-scene');
  assert.equal(cross.message, SECTION_CROSS_SCENE_NOTICE);

  // 3) 选中画板已在已有分组内（⌘⇧G / 右键 / workspace-inspector）-> 阻止嵌套抢板
  const nestedSelect = resolveGroupCreationPlan({
    boardIds: ['a-grouped', 'a-free-1'],
    model,
    activeSceneId: overviewId,
    source: 'select',
  });
  assert.equal(nestedSelect.ok, false);
  assert.equal(nestedSelect.reason, 'nested');
  assert.equal(nestedSelect.message, SECTION_NESTED_NOTICE);

  // 4) 手绘仅碰到已有分组内画板 -> 阻止嵌套抢板
  const nestedDrawOnly = resolveGroupCreationPlan({
    boardIds: [],
    blockedCount: 1,
    model,
    activeSceneId: overviewId,
    source: 'draw',
  });
  assert.equal(nestedDrawOnly.ok, false);
  assert.equal(nestedDrawOnly.reason, 'nested');
  assert.equal(nestedDrawOnly.message, SECTION_NESTED_NOTICE);

  // 5) 手绘同时碰到自由画板与已有分组内画板 -> 仅归入自由画板并给跳过提示
  const mixedDraw = resolveGroupCreationPlan({
    boardIds: ['a-free-1'],
    blockedCount: 1,
    model,
    activeSceneId: overviewId,
    source: 'draw',
  });
  assert.deepEqual(mixedDraw, {
    ok: true,
    reason: null,
    message: null,
    boardIds: ['a-free-1'],
    parentSceneId: 'sc-a',
    warning: SECTION_SKIP_NESTED_NOTICE,
  });

  // 6) 手绘空框与现有 Section 重叠 -> 不再硬拦截（改由建组后局部避让自动推开）
  const overlapDraw = resolveGroupCreationPlan({
    boardIds: [],
    model,
    activeSceneId: overviewId,
    source: 'draw',
    worldRect: { x: 50, y: 50, w: 120, h: 120 },
    existingSections,
  });
  assert.equal(overlapDraw.ok, true);
  assert.equal(overlapDraw.reason, null);
  assert.equal(overlapDraw.message, null);

  // 7) 手绘空框在现有 Section 外侧且无重叠 -> 允许创建
  const adjacentDraw = resolveGroupCreationPlan({
    boardIds: [],
    model,
    activeSceneId: overviewId,
    source: 'draw',
    worldRect: { x: 400, y: 0, w: 320, h: 240 },
    existingSections,
  });
  assert.equal(adjacentDraw.ok, true);
  assert.equal(adjacentDraw.parentSceneId, null);

  // 8) 混合碰板即使最终包裹自由画板的 frame 与已有 Section 重叠 -> 允许建组并提示跳过已入组画板（后续自动避让）
  const mixedStillOverlaps = resolveGroupCreationPlan({
    boardIds: ['a-free-1'],
    blockedCount: 1,
    model,
    activeSceneId: overviewId,
    source: 'draw',
    frame: { x: 250, y: 0, w: 400, h: 500 },
    existingSections,
  });
  assert.equal(mixedStillOverlaps.ok, true);
  assert.equal(mixedStillOverlaps.warning, SECTION_SKIP_NESTED_NOTICE);

  // 9) 小空框（40×40）贴近自由画板左侧 50px：直接使用原始 worldRect 分类，不提前套 320×240 撑大吸板
  const tinyNearFreeBoards = [{ id: 'free-b', x: 150, y: 80, w: 200, h: 300 }];
  const tinyPlan = planSectionDrawPreview({
    boards: tinyNearFreeBoards,
    worldRect: { x: 100, y: 100, w: 40, h: 40 },
    sectionOf: () => null,
  });
  assert.deepEqual(tinyPlan.capturedIds, [], '原始手绘框未碰到画板时不应被最小尺寸放大后误抓画板');
  assert.deepEqual(tinyPlan.frame, { x: 100, y: 100, w: SECTION_DRAW_MIN_WIDTH, h: SECTION_DRAW_MIN_HEIGHT });

  // 10) 小手绘框（20×20）擦到自由画板右缘时：并集取原始手绘框与画板包围盒，不提前套 320×240
  const tinyTouchPlan = planSectionDrawPreview({
    boards: tinyNearFreeBoards,
    worldRect: { x: 345, y: 100, w: 20, h: 20 },
    sectionOf: () => null,
  });
  assert.deepEqual(tinyTouchPlan.capturedIds, ['free-b']);
  assert.equal(tinyTouchPlan.frame.x, 150 - SECTION_PADDING);
  assert.equal(tinyTouchPlan.frame.x + tinyTouchPlan.frame.w, 350 + SECTION_PADDING);
});

test('[业务] createWorkspaceGroup 总览继承原场景、拦截跨场景与已有分组内画板', async () => {
  const { createWorkspaceGroup } = await loadBundledModule('src/workspace/workspace-inspector.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const canvas = {
    groups: [
      { id: 'sc-a', title: '场景A', kind: 'flow' },
      { id: 'sc-b', title: '场景B', kind: 'flow' },
      { id: 'sec-a', title: '已有分组', kind: 'section', nav: false, parent: 'sc-a' },
    ],
    scenes: [
      { id: 'a1', parent: 'sc-a', device: { w: 200, h: 300 } },
      { id: 'a2', parent: 'sc-a', device: { w: 200, h: 300 } },
      { id: 'ag', parent: 'sec-a', device: { w: 200, h: 300 } },
      { id: 'b1', parent: 'sc-b', device: { w: 200, h: 300 } },
    ],
  };
  const model = createSceneModel(canvas, {}, {});
  const data = { canvas };
  const added = [];
  const reported = [];
  const history = {
    pending: false,
    addGroup: async (group, frame, ids) => {
      added.push({ group, frame, ids });
      return { ok: true };
    },
    report: result => reported.push(result),
  };

  // 同场景画板在总览下成组 -> 继承 parent: 'sc-a'
  const createdId = await createWorkspaceGroup({
    data,
    model,
    history,
    boardIds: ['a1', 'a2'],
    parentSceneId: overviewId,
  });
  assert.ok(createdId);
  assert.equal(added.length, 1);
  assert.equal(added[0].group.parent, 'sc-a');
  assert.deepEqual(added[0].ids, ['a1', 'a2']);

  // 跨场景混编 -> 拦截并 report 提示，不写盘
  const crossId = await createWorkspaceGroup({
    data,
    model,
    history,
    boardIds: ['a1', 'b1'],
    parentSceneId: overviewId,
  });
  assert.equal(crossId, null);
  assert.equal(added.length, 1);
  assert.equal(reported.at(-1)?.diagnostics?.[0]?.message, SECTION_CROSS_SCENE_NOTICE);

  // 已在分组内的画板 -> 拦截并 report 提示，不写盘
  const nestedId = await createWorkspaceGroup({
    data,
    model,
    history,
    boardIds: ['ag'],
    parentSceneId: overviewId,
  });
  assert.equal(nestedId, null);
  assert.equal(added.length, 1);
  assert.equal(reported.at(-1)?.diagnostics?.[0]?.message, SECTION_NESTED_NOTICE);
});
