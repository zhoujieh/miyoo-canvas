import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOARD_HEADING_HEIGHT,
  computeAutoPosition,
  computeLayoutAvoidance,
  createSceneModel,
  findFlowPlacement,
  mergeSectionAutoExpand,
  OVERVIEW_ID,
  planAutoArrange,
  resolveContainerPlacementBox,
  SECTION_PADDING,
  SECTION_TOP_INSET,
  STANDARD_COL_GAP,
  STANDARD_ROW_GAP,
} from '@miyoo/schema/layout';

test('显式 Section 内空容器落位与按实际容器宽度换行左对齐（无固定 2400 / wrapX=0）', () => {
  const container = { explicit: true, left: SECTION_PADDING, top: SECTION_TOP_INSET, right: 1200 - SECTION_PADDING };

  // 空显式 Section：首板落在内边距起点 (48, 92)
  const first = findFlowPlacement({ boardId: 'b1', w: 390, h: 844, siblings: [], container });
  assert.deepEqual(first, { x: SECTION_PADDING, y: SECTION_TOP_INSET });

  // 第二块：在最近新增兄弟右侧，48 + 390 + 160 + 390 = 988 <= 1152，不换行
  const second = findFlowPlacement({
    boardId: 'b2',
    w: 390,
    h: 844,
    siblings: [{ id: 'b1', ...first, w: 390, h: 844 }],
    container,
  });
  assert.deepEqual(second, { x: SECTION_PADDING + 390 + STANDARD_COL_GAP, y: SECTION_TOP_INSET });

  // 第三块：598 + 390 + 160 + 390 = 1538 > 1152，按 Section 实际宽度换行且左缘对齐 SECTION_PADDING (48)
  const third = findFlowPlacement({
    boardId: 'b3',
    w: 390,
    h: 844,
    siblings: [
      { id: 'b1', ...first, w: 390, h: 844 },
      { id: 'b2', ...second, w: 390, h: 844 },
    ],
    container,
  });
  assert.deepEqual(third, {
    x: SECTION_PADDING,
    y: SECTION_TOP_INSET + 844 + BOARD_HEADING_HEIGHT + STANDARD_ROW_GAP,
  });

  // 第四块：紧跟最近新增兄弟 b3 右侧
  const fourth = findFlowPlacement({
    boardId: 'b4',
    w: 390,
    h: 844,
    siblings: [
      { id: 'b1', ...first, w: 390, h: 844 },
      { id: 'b2', ...second, w: 390, h: 844 },
      { id: 'b3', ...third, w: 390, h: 844 },
    ],
    container,
  });
  assert.deepEqual(fourth, {
    x: SECTION_PADDING + 390 + STANDARD_COL_GAP,
    y: third.y,
  });
});

test('非显式容器远离原点的多行画板换行左缘对齐现有内容左缘，绝不硬回 x = 0', () => {
  const siblings = [
    { id: 'b1', x: 2000, y: 500, w: 390, h: 844 },
    { id: 'b2', x: 2550, y: 500, w: 390, h: 844 },
    { id: 'b3', x: 2000, y: 1508, w: 390, h: 844 },
    { id: 'b4', x: 2550, y: 1508, w: 390, h: 844 },
  ];
  const next = findFlowPlacement({ boardId: 'b5', w: 390, h: 844, siblings });
  assert.equal(next.x, 2000);
  assert.equal(next.y, 1508 + 844 + BOARD_HEADING_HEIGHT + STANDARD_ROW_GAP);
});

test('落位优先级：语义 after > 连线来源右侧 > 最近新增兄弟右侧 > 容器下方', () => {
  const siblings = [
    { id: 'b1', x: 48, y: 92, w: 390, h: 844 },
    { id: 'b2', x: 598, y: 92, w: 390, h: 844 },
  ];
  // 1) after 优先级高于连线与最近兄弟，且右侧已有 b2 时向下避让
  const byAfter = findFlowPlacement({
    boardId: 'b3',
    w: 390,
    h: 844,
    siblings,
    links: [{ from: 'b2', to: 'b3' }],
    after: 'b1',
  });
  assert.deepEqual(byAfter, {
    x: 48 + 390 + STANDARD_COL_GAP,
    y: 92 + 844 + BOARD_HEADING_HEIGHT + STANDARD_ROW_GAP,
  });

  // 2) 无 after 时优先连线来源右侧
  const byLink = findFlowPlacement({
    boardId: 'b3',
    w: 390,
    h: 844,
    siblings,
    links: [{ from: 'b2', to: 'b3' }],
  });
  assert.deepEqual(byLink, { x: 598 + 390 + STANDARD_COL_GAP, y: 92 });
});

test('createSceneModel 与 computeAutoPosition 在显式 Section 中共享完全一致的容器语义', () => {
  const canvas = {
    groups: [{ id: 'sec-a', title: '流程 A', kind: 'flow' }],
    pages: [],
    scenes: [
      { id: 'b1', parent: 'sec-a', device: 'phone' },
      { id: 'b2', parent: 'sec-a', device: 'phone' },
      { id: 'b3', parent: 'sec-a', device: 'phone' },
    ],
    links: [],
  };
  const layout = {
    nodes: {
      'sec-a': { x: 3000, y: 400, w: 1200, h: 1000 },
    },
  };
  const model = createSceneModel(canvas, layout, {});
  const b1 = model.boards.get('b1');
  const b2 = model.boards.get('b2');
  const b3 = model.boards.get('b3');
  assert.equal(b1.x, 3000 + SECTION_PADDING);
  assert.equal(b1.y, 400 + SECTION_TOP_INSET);
  assert.equal(b2.x, b1.x + 390 + STANDARD_COL_GAP);
  assert.equal(b2.y, b1.y);
  // 第 3 块超出 Section 宽 1200，换到第二行并左对齐 Section 内边距
  assert.equal(b3.x, 3000 + SECTION_PADDING);
  assert.equal(b3.y, b1.y + 844 + BOARD_HEADING_HEIGHT + STANDARD_ROW_GAP);

  // computeAutoPosition 为第 4 块计算同容器局部坐标
  const b4Local = computeAutoPosition({
    boardId: 'b4',
    parent: 'sec-a',
    w: 390,
    h: 844,
    canvas,
    layout,
  });
  assert.deepEqual(b4Local, {
    x: SECTION_PADDING + 390 + STANDARD_COL_GAP,
    y: SECTION_TOP_INSET + 844 + BOARD_HEADING_HEIGHT + STANDARD_ROW_GAP,
  });
});

test('computeLayoutAvoidance + mergeSectionAutoExpand 在画板变大时同步推开邻居并外扩显式 Section', () => {
  const beforeCanvas = {
    groups: [{ id: 'sec-a', title: '主流程', kind: 'flow' }],
    pages: [],
    scenes: [
      { id: 'b1', parent: 'sec-a', device: 'phone' },
      { id: 'b2', parent: 'sec-a', device: 'phone' },
    ],
    links: [],
  };
  const afterCanvas = {
    ...beforeCanvas,
    scenes: [
      { id: 'b1', parent: 'sec-a', device: 'desktop' },
      { id: 'b2', parent: 'sec-a', device: 'phone' },
    ],
  };
  const layout = {
    nodes: {
      'sec-a': { x: 0, y: 0, w: 1100, h: 1000 },
      b1: { x: 48, y: 92 },
      b2: { x: 520, y: 92 },
    },
  };
  const avoidance = computeLayoutAvoidance({ beforeCanvas, afterCanvas, layout });
  assert.ok(avoidance.movedIds.includes('b2'));
  assert.ok(avoidance.after.b2.x >= 48 + 1440 + 48);

  const expanded = mergeSectionAutoExpand({
    beforeLayout: layout,
    afterCanvas,
    afterNodes: avoidance.after,
    beforeNodes: avoidance.before,
  });
  assert.ok(expanded.after['sec-a']);
  assert.ok(expanded.after['sec-a'].w >= expanded.after.b2.x + 390 + SECTION_PADDING);
});

test('planAutoArrange 支持按 Section、选中范围与总览整理，且保持幂等', () => {
  const canvas = {
    groups: [{ id: 'sec-a', title: '登录流', kind: 'flow' }],
    pages: [],
    scenes: [
      { id: 'b1', parent: 'sec-a', device: { w: 320, h: 480 } },
      { id: 'b2', parent: 'sec-a', device: { w: 320, h: 480 } },
      { id: 'b3', parent: 'sec-a', device: { w: 320, h: 480 } },
    ],
    links: [
      { id: 'l1', from: 'b1', to: 'b2' },
      { id: 'l2', from: 'b1', to: 'b3' },
    ],
  };
  const layout = {
    nodes: {
      'sec-a': { x: 100, y: 200, w: 920, h: 660 },
      b1: { x: 420, y: 310 },
      b2: { x: 60, y: 120 },
      b3: { x: 220, y: 500 },
    },
  };
  const model = createSceneModel(canvas, layout, {});
  const plan = planAutoArrange({
    model,
    links: canvas.links,
    existingNodes: layout.nodes,
    scope: { kind: 'section', sectionId: 'sec-a' },
  });
  assert.ok(plan.items.length > 0);
  const byId = Object.fromEntries(plan.items.map(item => [item.id, item.after]));
  assert.deepEqual(byId.b1, { x: SECTION_PADDING, y: SECTION_TOP_INSET });
  assert.deepEqual(byId.b2, { x: SECTION_PADDING + 320 + STANDARD_COL_GAP, y: SECTION_TOP_INSET });
  assert.deepEqual(byId.b3, {
    x: SECTION_PADDING + 320 + STANDARD_COL_GAP,
    y: SECTION_TOP_INSET + 480 + BOARD_HEADING_HEIGHT + STANDARD_ROW_GAP,
  });
  assert.ok(byId['sec-a'].h >= byId.b3.y + 480 + SECTION_PADDING);

  // 应用后再次整理应为幂等空变更
  const nextNodes = { ...layout.nodes, ...byId };
  const nextModel = createSceneModel(canvas, { nodes: nextNodes }, {});
  const repeat = planAutoArrange({
    model: nextModel,
    links: canvas.links,
    existingNodes: nextNodes,
    scope: { kind: 'section', sectionId: 'sec-a' },
  });
  assert.equal(repeat.items.length, 0);

  // 按选中范围整理（锚定选区左上角）
  const selPlan = planAutoArrange({
    model,
    links: [],
    existingNodes: layout.nodes,
    scope: { kind: 'selection', boardIds: ['b1', 'b2'] },
  });
  assert.ok(selPlan.movedBoardIds.length > 0);
});

test('总览视角含多个分组与未分组画板时，连续执行两次自动整理严格幂等且无坐标漂移', () => {
  const canvas = {
    groups: [
      { id: 'sec-a', title: '分组 A', kind: 'flow' },
      { id: 'sec-b', title: '分组 B', kind: 'free' },
    ],
    pages: [],
    scenes: [
      { id: 'a1', parent: 'sec-a', device: { w: 320, h: 480 } },
      { id: 'a2', parent: 'sec-a', device: { w: 320, h: 480 } },
      { id: 'b1', parent: 'sec-b', device: { w: 320, h: 480 } },
      { id: 'u1', device: { w: 320, h: 480 } },
      { id: 'u2', device: { w: 320, h: 480 } },
    ],
    links: [{ id: 'l1', from: 'a1', to: 'a2' }],
  };
  const layout = {
    nodes: {
      'sec-a': { x: 240, y: 600, w: 1200, h: 720 },
      a1: { x: 500, y: 200 },
      a2: { x: 80, y: 120 },
      'sec-b': { x: 800, y: 1500, w: 600, h: 640 },
      b1: { x: 180, y: 140 },
      u1: { x: 900, y: 80 },
      u2: { x: 200, y: 100 },
    },
  };

  // 第 1 次总览自动整理
  const model1 = createSceneModel(canvas, layout, {});
  const plan1 = planAutoArrange({
    model: model1,
    links: canvas.links,
    existingNodes: layout.nodes,
    scope: { kind: 'scene', sceneId: OVERVIEW_ID },
  });
  assert.ok(plan1.items.length > 0);
  const nodesAfter1 = {
    ...layout.nodes,
    ...Object.fromEntries(plan1.items.map(item => [item.id, item.after])),
  };
  const modelAfter1 = createSceneModel(canvas, { nodes: nodesAfter1 }, {});

  // 未分组画板应排在所有分组下方且彼此不重叠
  const maxSectionBottom = Math.max(
    ...[...modelAfter1.sections.values()].map(sec => sec.frame.y + sec.frame.h),
  );
  assert.ok(modelAfter1.boards.get('u1').y > maxSectionBottom);
  assert.ok(modelAfter1.boards.get('u2').y > maxSectionBottom);

  // 第 2 次总览自动整理：必须严格幂等（0 变更，世界坐标完全一致）
  const plan2 = planAutoArrange({
    model: modelAfter1,
    links: canvas.links,
    existingNodes: nodesAfter1,
    scope: { kind: 'scene', sceneId: OVERVIEW_ID },
  });
  assert.deepEqual(plan2.items, []);
  assert.deepEqual(plan2.movedBoardIds, []);
});

test('非显式 Section 在非零 x 位置多行换行时，resolveContainerPlacementBox 与落位严格对齐容器左缘，绝不硬回 x = 0', () => {
  // 1) resolveContainerPlacementBox 对非显式 Section 推算真实左缘与宽度，空容器保留兜底
  const emptyBox = resolveContainerPlacementBox(undefined, { x: 0, y: 0, w: 480, h: 360, empty: true, explicit: false });
  assert.equal(emptyBox.explicit, false);
  assert.equal(emptyBox.left, null);
  assert.equal(emptyBox.top, null);
  assert.deepEqual(findFlowPlacement({ boardId: 'first', w: 390, h: 844, siblings: [], container: emptyBox }), { x: 0, y: 0 });

  const frameDerived = resolveContainerPlacementBox(
    { x: 500, y: 300 },
    {
      x: 500 + 1500 - SECTION_PADDING,
      y: 300 + 200 - SECTION_TOP_INSET,
      w: 940 + SECTION_PADDING * 2,
      h: 1852 + SECTION_TOP_INSET + SECTION_PADDING,
      empty: false,
      explicit: false,
    },
  );
  assert.equal(frameDerived.explicit, false);
  assert.equal(frameDerived.left, 1500);
  assert.equal(frameDerived.top, 200);
  assert.equal(frameDerived.width, 940);

  // 2) 无 layout.nodes[section] 的旧版/隐式分组，现有 2 行画板起始于 x = 2000
  const canvasImplicit = {
    groups: [{ id: 'sec-legacy', title: '旧版分组', kind: 'flow' }],
    pages: [],
    scenes: [
      { id: 'b1', parent: 'sec-legacy', device: 'phone' },
      { id: 'b2', parent: 'sec-legacy', device: 'phone' },
      { id: 'b3', parent: 'sec-legacy', device: 'phone' },
      { id: 'b4', parent: 'sec-legacy', device: 'phone' },
      { id: 'b5', parent: 'sec-legacy', device: 'phone' },
    ],
    links: [],
  };
  const layoutImplicit = {
    nodes: {
      b1: { x: 2000, y: 500 },
      b2: { x: 2550, y: 500 },
      b3: { x: 2000, y: 1508 },
      b4: { x: 2550, y: 1508 },
    },
  };
  const modelImplicit = createSceneModel(canvasImplicit, layoutImplicit, {});
  const b5Model = modelImplicit.boards.get('b5');
  assert.equal(b5Model.x, 2000);
  assert.equal(b5Model.y, 1508 + 844 + BOARD_HEADING_HEIGHT + STANDARD_ROW_GAP);

  const b5Auto = computeAutoPosition({
    boardId: 'b5',
    parent: 'sec-legacy',
    w: 390,
    h: 844,
    canvas: canvasImplicit,
    layout: layoutImplicit,
  });
  assert.deepEqual(b5Auto, {
    x: 2000,
    y: 1508 + 844 + BOARD_HEADING_HEIGHT + STANDARD_ROW_GAP,
  });

  // 3) 仅有旧版 { x, y }（无 w/h）的隐式分组：换行同样对齐局部左缘 1500（世界 x = 2000），绝不回 x = 0
  const layoutLegacyOrigin = {
    nodes: {
      'sec-legacy': { x: 500, y: 300 },
      b1: { x: 1500, y: 200 },
      b2: { x: 2050, y: 200 },
      b3: { x: 1500, y: 1208 },
      b4: { x: 2050, y: 1208 },
    },
  };
  const b5LegacyAuto = computeAutoPosition({
    boardId: 'b5',
    parent: 'sec-legacy',
    w: 390,
    h: 844,
    canvas: canvasImplicit,
    layout: layoutLegacyOrigin,
  });
  assert.deepEqual(b5LegacyAuto, {
    x: 1500,
    y: 1208 + 844 + BOARD_HEADING_HEIGHT + STANDARD_ROW_GAP,
  });
  const modelLegacyOrigin = createSceneModel(canvasImplicit, layoutLegacyOrigin, {});
  assert.equal(modelLegacyOrigin.boards.get('b5').x, 2000);
});
