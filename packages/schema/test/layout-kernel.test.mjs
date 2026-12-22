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
  SECTION_GAP,
  SECTION_PADDING,
  SECTION_TOP_INSET,
  STANDARD_COL_GAP,
  STANDARD_ROW_GAP,
} from '@miyoo/schema/layout';

test('[业务] 显式 Section 内空容器落位与按实际容器宽度换行左对齐（无固定 2400 / wrapX=0）', () => {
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

test('[业务] 非显式容器远离原点的多行画板换行左缘对齐现有内容左缘，绝不硬回 x = 0', () => {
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

test('[业务] 落位优先级：语义 after > 连线来源右侧 > 最近新增兄弟右侧 > 容器下方', () => {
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

test('[业务] createSceneModel 与 computeAutoPosition 在显式 Section 中共享完全一致的容器语义', () => {
  const canvas = {
    groups: [{ id: 'sec-a', title: '流程 A', kind: 'section' }],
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

test('[业务] computeLayoutAvoidance + mergeSectionAutoExpand 在画板变大时同步推开邻居并外扩显式 Section', () => {
  const beforeCanvas = {
    groups: [{ id: 'sec-a', title: '主流程', kind: 'section' }],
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

test('[业务] planAutoArrange 支持按 Section 与选中范围整理，且保持幂等', () => {
  const canvas = {
    groups: [{ id: 'sec-a', title: '登录流', kind: 'section' }],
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

test('[业务] 总览视角含多个分组与未分组画板时，连续执行两次自动整理严格幂等且无坐标漂移', () => {
  const canvas = {
    groups: [
      { id: 'sec-a', title: '分组 A', kind: 'section' },
      { id: 'sec-b', title: '分组 B', kind: 'section' },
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

  // 未分组画板应排在所有分组下方且彼此不重叠，相邻 Section 及 Section 与下方画板间距均为 SECTION_GAP (320)
  // 且每个 Section 作为刚体移动：内部画板相对坐标与容器尺寸完全不变
  const secA = modelAfter1.sections.get('sec-a');
  const secB = modelAfter1.sections.get('sec-b');
  assert.equal(nodesAfter1['sec-a'].w, 1200);
  assert.equal(nodesAfter1['sec-a'].h, 720);
  assert.equal(nodesAfter1['sec-b'].w, 600);
  assert.equal(nodesAfter1['sec-b'].h, 640);
  assert.deepEqual(nodesAfter1.a1, layout.nodes.a1);
  assert.deepEqual(nodesAfter1.a2, layout.nodes.a2);
  assert.deepEqual(nodesAfter1.b1, layout.nodes.b1);
  assert.equal(secB.frame.y - (secA.frame.y + secA.frame.h), SECTION_GAP);
  const maxSectionBottom = Math.max(
    ...[...modelAfter1.sections.values()].map(sec => sec.frame.y + sec.frame.h),
  );
  assert.equal(modelAfter1.boards.get('u1').y - maxSectionBottom, SECTION_GAP);
  assert.equal(modelAfter1.boards.get('u2').y - maxSectionBottom, SECTION_GAP);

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

test('[业务] 非显式 Section 在非零 x 位置多行换行时，resolveContainerPlacementBox 与落位严格对齐容器左缘，绝不硬回 x = 0', () => {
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
    groups: [{ id: 'sec-legacy', title: '旧版分组', kind: 'section' }],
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

test('[业务] 方案 A：场景与 Section 彻底解耦，嵌套 Section 正确展平且不生成 :ungrouped 导航项', () => {
  const canvas = {
    groups: [
      { id: 'scene-main', title: '主场景', kind: 'flow' },
      { id: 'scene-other', title: '次场景', kind: 'free' },
      { id: 'sub-sec', title: '子区块', kind: 'section', nav: false, parent: 'scene-main' },
      { id: 'top-sec', title: '顶层区块', kind: 'section', nav: false },
    ],
    pages: [],
    scenes: [
      { id: 'b-free', parent: 'scene-main', device: { w: 320, h: 480 } },
      { id: 'b-in-sub', parent: 'sub-sec', device: { w: 320, h: 480 } },
      { id: 'b-loose', device: { w: 320, h: 480 } },
      { id: 'b-top', parent: 'top-sec', device: { w: 320, h: 480 } },
    ],
    links: [],
  };
  const layout = {
    nodes: {
      'scene-main': { x: 100, y: 200 },
      'sub-sec': { x: 50, y: 60, w: 600, h: 760 },
      'b-in-sub': { x: 100, y: 144 },
      'b-free': { x: 900, y: 0 },
    },
  };
  const model = createSceneModel(canvas, layout, {});

  // 场景不进入 sections；仅 kind === 'section' 进入 sections
  assert.equal(model.sections.has('scene-main'), false);
  assert.equal(model.sections.has('scene-other'), false);
  assert.equal(model.sections.has('sub-sec'), true);
  assert.equal(model.sections.has('top-sec'), true);

  // 导航仅含场景，不含 Section 也不含虚拟 :ungrouped
  const navIds = model.navigation.flatMap(g => g.items).map(i => i.id);
  assert.deepEqual(navIds, ['scene-main', 'scene-other']);

  // 进入 scene-main 视图不包含 scene-main 自身外框，仅含其子 Section 与画板
  const mainView = model.scene('scene-main');
  assert.deepEqual(mainView.captions.map(c => c.id), ['sub-sec']);
  assert.deepEqual(mainView.boards.map(b => b.id).sort(), ['b-free', 'b-in-sub']);

  // 嵌套 Section 世界坐标与 groupOf/sectionOf 口径
  const sub = model.sections.get('sub-sec');
  assert.deepEqual({ x: sub.frame.x, y: sub.frame.y, w: sub.frame.w, h: sub.frame.h }, { x: 150, y: 260, w: 600, h: 760 });
  const bInSub = model.boards.get('b-in-sub');
  assert.deepEqual({ x: bInSub.x, y: bInSub.y }, { x: 250, y: 404 });
  assert.equal(model.groupOf('b-in-sub'), 'scene-main');
  assert.equal(model.sectionOf('b-in-sub'), 'sub-sec');
  assert.equal(model.groupOf('b-free'), 'scene-main');
  assert.equal(model.sectionOf('b-free'), undefined);
});

test('[业务] SECTION_GAP = 320：多无显式坐标 Section 自动排布按真实外框留足 320px 净距，且场景内自动整理同样生效', () => {
  assert.equal(SECTION_GAP, 320);

  // 1) 顶层两个无显式坐标的 Section（含 100px 内间距与 44px 标题带）纵向排布
  const verticalModel = createSceneModel({
    groups: [
      { id: 's1', title: 'S1', kind: 'section', nav: false },
      { id: 's2', title: 'S2', kind: 'section', nav: false },
    ],
    scenes: [
      { id: 'a1', parent: 's1', device: { w: 390, h: 844 } },
      { id: 'b1', parent: 's2', device: { w: 390, h: 844 } },
    ],
  }, {}, {});
  const s1 = verticalModel.sections.get('s1');
  const s2 = verticalModel.sections.get('s2');
  assert.equal(s2.frame.y - (s1.frame.y + s1.frame.h), SECTION_GAP);

  // 2) 场景内两个无显式坐标的 Section（flow 横向排布）外框净距同样为 320px
  const horizontalModel = createSceneModel({
    groups: [
      { id: 'sc', title: '主场景', kind: 'flow' },
      { id: 'hs1', title: 'HS1', kind: 'section', nav: false, parent: 'sc' },
      { id: 'hs2', title: 'HS2', kind: 'section', nav: false, parent: 'sc' },
    ],
    scenes: [
      { id: 'ha1', parent: 'hs1', device: { w: 320, h: 480 } },
      { id: 'hb1', parent: 'hs2', device: { w: 320, h: 480 } },
    ],
  }, {}, {});
  const hs1 = horizontalModel.sections.get('hs1');
  const hs2 = horizontalModel.sections.get('hs2');
  assert.equal(hs2.frame.x - (hs1.frame.x + hs1.frame.w), SECTION_GAP);

  // 3) 场景内 planAutoArrange 整理嵌套 Section 与自由画板，保持 320px 净距
  const sceneCanvas = {
    groups: [
      { id: 'sc', title: '主场景', kind: 'flow' },
      { id: 'ns1', title: 'NS1', kind: 'section', nav: false, parent: 'sc' },
      { id: 'ns2', title: 'NS2', kind: 'section', nav: false, parent: 'sc' },
    ],
    scenes: [
      { id: 'nb1', parent: 'ns1', device: { w: 320, h: 480 } },
      { id: 'nb2', parent: 'ns2', device: { w: 320, h: 480 } },
      { id: 'nf1', parent: 'sc', device: { w: 320, h: 480 } },
    ],
  };
  const sceneLayout = {
    nodes: {
      sc: { x: 80, y: 120 },
      ns1: { x: 200, y: 50, w: 520, h: 724 },
      ns2: { x: 600, y: 900, w: 520, h: 724 },
      nb1: { x: 100, y: 144 },
      nb2: { x: 100, y: 144 },
      nf1: { x: 1500, y: 20 },
    },
  };
  const sm = createSceneModel(sceneCanvas, sceneLayout, {});
  const plan = planAutoArrange({
    model: sm,
    links: [],
    existingNodes: sceneLayout.nodes,
    scope: { kind: 'scene', sceneId: 'sc' },
  });
  const nextNodes = { ...sceneLayout.nodes, ...Object.fromEntries(plan.items.map(i => [i.id, i.after])) };
  assert.equal(nextNodes.ns2.y - (nextNodes.ns1.y + nextNodes.ns1.h), SECTION_GAP);
  assert.equal(nextNodes.nf1.y - (nextNodes.ns2.y + nextNodes.ns2.h), SECTION_GAP);
});

test('不渲染跨 Section 及总览跨场景连线，保留同 Section 与 Section-自由画板连线且不改动原始 links', () => {
  const canvas = {
    groups: [
      { id: 'sc-a', title: 'A', kind: 'flow' },
      { id: 'sc-b', title: 'B', kind: 'flow' },
      { id: 'sec-1', title: 'S1', kind: 'section', nav: false, parent: 'sc-a' },
      { id: 'sec-2', title: 'S2', kind: 'section', nav: false, parent: 'sc-a' },
      { id: 'top-sec', title: 'TS', kind: 'section', nav: false },
    ],
    scenes: [
      { id: 'a1', parent: 'sec-1', device: { w: 200, h: 300 } },
      { id: 'a2', parent: 'sec-1', device: { w: 200, h: 300 } },
      { id: 'a3', parent: 'sec-2', device: { w: 200, h: 300 } },
      { id: 'af', parent: 'sc-a', device: { w: 200, h: 300 } },
      { id: 'b1', parent: 'sc-b', device: { w: 200, h: 300 } },
      { id: 't1', parent: 'top-sec', device: { w: 200, h: 300 } },
      { id: 'u1', device: { w: 200, h: 300 } },
    ],
    links: [
      { id: 'same-sec', from: 'a1', to: 'a2' },
      { id: 'cross-sec', from: 'a1', to: 'a3' },
      { id: 'sec-to-free', from: 'a1', to: 'af' },
      { id: 'cross-scene', from: 'af', to: 'b1' },
      { id: 'top-sec-to-ungrouped', from: 't1', to: 'u1' },
    ],
  };
  const model = createSceneModel(canvas, {}, {});

  assert.deepEqual(
    model.scene('sc-a').edges.map(e => e.id).sort(),
    ['same-sec', 'sec-to-free'],
  );
  assert.deepEqual(
    model.scene(OVERVIEW_ID).edges.map(e => e.id).sort(),
    ['same-sec', 'sec-to-free', 'top-sec-to-ungrouped'],
  );
  assert.equal(canvas.links.length, 5);
});

test('[隔离] 布局内核隔离 Section（R1/R2/R3/R4/R6/R10/R11）：Section 不参与未固化画板/场景自动排队与推移', () => {
  // 1) R1/R2/R3：未落盘 flow 场景含 6 块未落盘画板，插入 1 个及 2 个纵向错开空 Section，6 块画板 0px 位移
  const sixBoards = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map(id => ({
    id, parent: 'sc-flow', device: { w: 390, h: 844 },
  }));
  const baseCanvas = {
    groups: [{ id: 'sc-flow', title: '账号模拟', kind: 'flow' }],
    scenes: sixBoards,
  };
  const baseModel = createSceneModel(baseCanvas, {}, {});
  const basePos = Object.fromEntries(sixBoards.map(b => [b.id, { x: baseModel.boards.get(b.id).x, y: baseModel.boards.get(b.id).y }]));

  const oneSecModel = createSceneModel(
    {
      ...baseCanvas,
      groups: [...baseCanvas.groups, { id: 'sec-1', title: '空分组 1', kind: 'section', nav: false, parent: 'sc-flow' }],
    },
    { nodes: { 'sec-1': { x: 372, y: 717, w: 480, h: 360 } } },
    {},
  );
  for (const b of sixBoards) {
    assert.deepEqual(
      { x: oneSecModel.boards.get(b.id).x, y: oneSecModel.boards.get(b.id).y },
      basePos[b.id],
      `插入第 1 个空 Section 后画板 ${b.id} 不得位移`,
    );
  }

  const twoSecModel = createSceneModel(
    {
      ...baseCanvas,
      groups: [
        ...baseCanvas.groups,
        { id: 'sec-1', title: '空分组 1', kind: 'section', nav: false, parent: 'sc-flow' },
        { id: 'sec-2', title: '空分组 2', kind: 'section', nav: false, parent: 'sc-flow' },
      ],
    },
    {
      nodes: {
        'sec-1': { x: 372, y: 717, w: 480, h: 360 },
        'sec-2': { x: 960, y: 1200, w: 480, h: 360 },
      },
    },
    {},
  );
  for (const b of sixBoards) {
    assert.deepEqual(
      { x: twoSecModel.boards.get(b.id).x, y: twoSecModel.boards.get(b.id).y },
      basePos[b.id],
      `插入第 2 个纵向错开空 Section 后画板 ${b.id} 不得塌陷竖排或位移`,
    );
  }

  // 2) R4/R6：中间 2 块画板编入 Section，即便其余 4 块仍未落盘，最左侧画板仍从 x=0 横排，不跳到 Section 右侧也不上跳 -144px
  const groupedCanvas = {
    groups: [
      { id: 'sc-flow', title: '账号模拟', kind: 'flow' },
      { id: 'sec-mid', title: '中间组', kind: 'section', nav: false, parent: 'sc-flow' },
    ],
    scenes: [
      { id: 'm1', parent: 'sc-flow', device: { w: 390, h: 844 } },
      { id: 'm2', parent: 'sec-mid', device: { w: 390, h: 844 } },
      { id: 'm3', parent: 'sec-mid', device: { w: 390, h: 844 } },
      { id: 'm4', parent: 'sc-flow', device: { w: 390, h: 844 } },
    ],
  };
  const groupedModel = createSceneModel(
    groupedCanvas,
    {
      nodes: {
        'sec-mid': { x: 450, y: -144, w: 1140, h: 1088 },
        m2: { x: 100, y: 144 },
        m3: { x: 650, y: 144 },
      },
    },
    {},
  );
  assert.equal(groupedModel.boards.get('m1').x, 0);
  assert.equal(groupedModel.boards.get('m1').y, 0);
  assert.equal(groupedModel.boards.get('m4').y, 0);

  // 3) R11：kind='state' 竖排未落盘场景插入空 Section，画板 0px 位移
  const stateBase = createSceneModel(
    {
      groups: [{ id: 'sc-state', title: '状态页', kind: 'state' }],
      scenes: [
        { id: 'st1', parent: 'sc-state', device: { w: 390, h: 844 } },
        { id: 'st2', parent: 'sc-state', device: { w: 390, h: 844 } },
      ],
    },
    {},
    {},
  );
  const stateWithSec = createSceneModel(
    {
      groups: [
        { id: 'sc-state', title: '状态页', kind: 'state' },
        { id: 'sec-st', title: '状态框', kind: 'section', nav: false, parent: 'sc-state' },
      ],
      scenes: [
        { id: 'st1', parent: 'sc-state', device: { w: 390, h: 844 } },
        { id: 'st2', parent: 'sc-state', device: { w: 390, h: 844 } },
      ],
    },
    { nodes: { 'sec-st': { x: 588, y: 200, w: 480, h: 360 } } },
    {},
  );
  assert.deepEqual(
    { x: stateWithSec.boards.get('st1').x, y: stateWithSec.boards.get('st1').y },
    { x: stateBase.boards.get('st1').x, y: stateBase.boards.get('st1').y },
  );
  assert.deepEqual(
    { x: stateWithSec.boards.get('st2').x, y: stateWithSec.boards.get('st2').y },
    { x: stateBase.boards.get('st2').x, y: stateBase.boards.get('st2').y },
  );

  // 4) R10：顶层（:overview）新增顶层 Section，未落盘普通场景与 :ungrouped 未分组画板均 0px 位移
  const topBase = createSceneModel(
    {
      groups: [
        { id: 'sc-a', title: 'A', kind: 'flow' },
        { id: 'sc-b', title: 'B', kind: 'state' },
      ],
      scenes: [
        { id: 'a1', parent: 'sc-a', device: { w: 390, h: 844 } },
        { id: 'b1', parent: 'sc-b', device: { w: 390, h: 844 } },
        { id: 'free1', device: { w: 390, h: 844 } },
      ],
    },
    {},
    {},
  );
  const topWithSec = createSceneModel(
    {
      groups: [
        { id: 'sc-a', title: 'A', kind: 'flow' },
        { id: 'sc-b', title: 'B', kind: 'state' },
        { id: 'top-sec', title: '顶层空框', kind: 'section', nav: false },
      ],
      scenes: [
        { id: 'a1', parent: 'sc-a', device: { w: 390, h: 844 } },
        { id: 'b1', parent: 'sc-b', device: { w: 390, h: 844 } },
        { id: 'free1', device: { w: 390, h: 844 } },
      ],
    },
    { nodes: { 'top-sec': { x: 200, y: 100, w: 600, h: 1200 } } },
    {},
  );
  for (const id of ['a1', 'b1', 'free1']) {
    assert.deepEqual(
      { x: topWithSec.boards.get(id).x, y: topWithSec.boards.get(id).y },
      { x: topBase.boards.get(id).x, y: topBase.boards.get(id).y },
      `顶层新增 Section 后 ${id} 必须 0px 位移`,
    );
  }

  // 5) R7：未落盘父场景位于已落盘场景之前，添加高 Section 扩大高度时，固化父场景坐标后原地不动
  const r7Canvas = {
    groups: [
      { id: 'sc-unplaced', title: '前置场景', kind: 'flow' },
      { id: 'sc-placed', title: '后置场景', kind: 'flow' },
      { id: 'sec-tall', title: '高框', kind: 'section', nav: false, parent: 'sc-unplaced' },
    ],
    scenes: [
      { id: 'u1', parent: 'sc-unplaced', device: { w: 390, h: 844 } },
      { id: 'p1', parent: 'sc-placed', device: { w: 390, h: 844 } },
    ],
  };
  const r7Frozen = createSceneModel(
    r7Canvas,
    {
      nodes: {
        'sc-unplaced': { x: 0, y: 0 },
        u1: { x: 0, y: 0 },
        'sc-placed': { x: 0, y: 1500 },
        p1: { x: 0, y: 0 },
        'sec-tall': { x: 0, y: 1000, w: 480, h: 600 },
      },
    },
    {},
  );
  assert.equal(r7Frozen.groups.get('sc-unplaced').y, 0);
  assert.equal(r7Frozen.boards.get('u1').y, 0);
  assert.equal(r7Frozen.sections.get('sec-tall').frame.y, 1000);
});
