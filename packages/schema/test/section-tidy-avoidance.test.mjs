import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectDirectChildren,
  createSceneModel,
  mergeSectionAutoExpand,
  OVERVIEW_ID,
  planAutoArrange,
  planSectionLayoutNodes,
  SECTION_GAP,
  SECTION_PADDING,
  SECTION_TOP_INSET,
  sectionParentOrigin,
  STANDARD_COL_GAP,
} from '@miyoo/schema/layout';

test('[业务] planAutoArrange：4 种 scope（总览刚体 / 多选 Section 刚体 / 单 Section 内部 / 多选画板）行为正确', () => {
  const canvas = {
    groups: [
      { id: 'sec-a', title: '分组 A', kind: 'section', nav: false },
      { id: 'sec-b', title: '分组 B', kind: 'section', nav: false },
      { id: 'sec-c', title: '分组 C', kind: 'section', nav: false },
    ],
    pages: [],
    scenes: [
      { id: 'a1', parent: 'sec-a', device: { w: 300, h: 400 } },
      { id: 'a2', parent: 'sec-a', device: { w: 300, h: 400 } },
      { id: 'b1', parent: 'sec-b', device: { w: 300, h: 400 } },
      { id: 'c1', parent: 'sec-c', device: { w: 300, h: 400 } },
      { id: 'u1', device: { w: 300, h: 400 } },
      { id: 'u2', device: { w: 300, h: 400 } },
    ],
    links: [{ id: 'l1', from: 'a1', to: 'a2' }],
  };
  const layout = {
    nodes: {
      'sec-a': { x: 400, y: 200, w: 1100, h: 700 },
      a1: { x: 520, y: 180 },
      a2: { x: 120, y: 140 },
      'sec-b': { x: 960, y: 500, w: 620, h: 640 },
      b1: { x: 160, y: 130 },
      'sec-c': { x: 2200, y: 100, w: 540, h: 600 },
      c1: { x: 120, y: 120 },
      u1: { x: 800, y: 1500 },
      u2: { x: 100, y: 1520 },
    },
  };
  const model = createSceneModel(canvas, layout, {});

  // 1) 多选多个 Section（sec-a, sec-b）：作为刚体锚定选区左上角 (400, 200) 排开，内部画板与未选中 sec-c/u1/u2 不动
  const multiSecPlan = planAutoArrange({
    model,
    links: canvas.links,
    existingNodes: layout.nodes,
    scope: { kind: 'sections', sectionIds: ['sec-a', 'sec-b'] },
  });
  const multiById = Object.fromEntries(multiSecPlan.items.map(i => [i.id, i.after]));
  assert.deepEqual(Object.keys(multiById), ['sec-b']);
  assert.deepEqual(multiById['sec-b'], { x: 400, y: 200 + 700 + SECTION_GAP, w: 620, h: 640 });
  assert.equal(Object.hasOwn(multiById, 'a1'), false);
  assert.equal(Object.hasOwn(multiById, 'b1'), false);
  assert.equal(Object.hasOwn(multiById, 'sec-c'), false);

  // 2) 单选恰好 1 个 Section（sec-a）：整理内部画板并按四周 100px 贴合外框
  const singleSecPlan = planAutoArrange({
    model,
    links: canvas.links,
    existingNodes: layout.nodes,
    scope: { kind: 'section', sectionId: 'sec-a' },
  });
  const singleById = Object.fromEntries(singleSecPlan.items.map(i => [i.id, i.after]));
  assert.deepEqual(singleById.a1, { x: SECTION_PADDING, y: SECTION_TOP_INSET });
  assert.deepEqual(singleById.a2, { x: SECTION_PADDING + 300 + STANDARD_COL_GAP, y: SECTION_TOP_INSET });
  assert.equal(singleById['sec-a'].w, 100 + 300 + STANDARD_COL_GAP + 300 + 100);
  assert.equal(singleById['sec-a'].h, 100 + 400 + 100);

  // 3) 整场景 / 总览一键整理：所有 Section 作为刚体排开，内部画板与尺寸不变，散落画板 u1/u2 整理至下方
  const overviewPlan = planAutoArrange({
    model,
    links: canvas.links,
    existingNodes: layout.nodes,
    scope: { kind: 'scene', sceneId: OVERVIEW_ID },
  });
  const ovById = Object.fromEntries(overviewPlan.items.map(i => [i.id, i.after]));
  assert.equal(Object.hasOwn(ovById, 'a1'), false);
  assert.equal(Object.hasOwn(ovById, 'a2'), false);
  assert.equal(Object.hasOwn(ovById, 'b1'), false);
  assert.equal(Object.hasOwn(ovById, 'c1'), false);
  assert.equal(ovById['sec-c'].w, 540);
  assert.equal(ovById['sec-c'].h, 600);
  assert.equal(ovById['sec-a'].w, 1100);
  assert.equal(ovById['sec-a'].h, 700);
  assert.equal(ovById['sec-b'].w, 620);
  assert.equal(ovById['sec-b'].h, 640);
  assert.ok(ovById.u1 || ovById.u2);

  // 4) 多选 ≥2 块画板：保持原有画板级整理行为
  const boardsPlan = planAutoArrange({
    model,
    links: [],
    existingNodes: layout.nodes,
    scope: { kind: 'selection', boardIds: ['u1', 'u2'] },
  });
  assert.ok(boardsPlan.movedBoardIds.length > 0);
});

test('[业务] mergeSectionAutoExpand：上方窄 Section 向下撑高时强制沿 Y 轴级联下推下方兄弟 Section（绝不歪推到右边）', () => {
  const beforeCanvas = {
    groups: [
      { id: 'sec-top', title: '上方分组', kind: 'section', nav: false },
      { id: 'sec-mid', title: '中间分组', kind: 'section', nav: false },
      { id: 'sec-bot', title: '底部分组', kind: 'section', nav: false },
    ],
    pages: [],
    scenes: [
      { id: 't1', parent: 'sec-top', device: { w: 390, h: 844 } },
      { id: 'm1', parent: 'sec-mid', device: { w: 390, h: 400 } },
      { id: 'b1', parent: 'sec-bot', device: { w: 390, h: 400 } },
    ],
  };
  const beforeLayout = {
    nodes: {
      'sec-top': { x: 0, y: 0, w: 590, h: 1044 },
      t1: { x: 100, y: 100 },
      'sec-mid': { x: 0, y: 1044 + SECTION_GAP, w: 590, h: 600 },
      m1: { x: 100, y: 100 },
      'sec-bot': { x: 0, y: 1044 + SECTION_GAP + 600 + SECTION_GAP, w: 590, h: 600 },
      b1: { x: 100, y: 100 },
    },
  };

  // 模拟 MCP 往 sec-top 塞入位于下方的新画板 t2，使 sec-top 高度从 1044 暴增至 2500（远超宽度 590）
  const afterCanvas = structuredClone(beforeCanvas);
  afterCanvas.scenes.push({ id: 't2', parent: 'sec-top', device: { w: 390, h: 844 } });
  const expanded = mergeSectionAutoExpand({
    beforeLayout,
    afterCanvas,
    afterNodes: { t2: { x: 100, y: 1556 } },
    beforeNodes: { t2: null },
  });

  // sec-top 外扩到 h = 1556 + 844 + 100 = 2500
  assert.equal(expanded.after['sec-top'].h, 2500);
  assert.equal(expanded.after['sec-top'].w, 590);
  // sec-mid 与 sec-bot 必须强制沿 Y 轴级联下推（x 仍为 0，保持 SECTION_GAP 净距），绝不歪推到右边
  assert.deepEqual(expanded.after['sec-mid'], {
    x: 0,
    y: 2500 + SECTION_GAP,
    w: 590,
    h: 600,
  });
  assert.deepEqual(expanded.after['sec-bot'], {
    x: 0,
    y: 2500 + SECTION_GAP + 600 + SECTION_GAP,
    w: 590,
    h: 600,
  });
  // 子画板相对坐标不变
  assert.equal(Object.hasOwn(expanded.after, 'm1'), false);
  assert.equal(Object.hasOwn(expanded.after, 'b1'), false);
});

test('[业务] 未发生外扩或手动拖动 Section 重叠时不触发避让（保持自由重叠）', () => {
  const canvas = {
    groups: [
      { id: 'sec-1', title: 'S1', kind: 'section', nav: false },
      { id: 'sec-2', title: 'S2', kind: 'section', nav: false },
    ],
    pages: [],
    scenes: [
      { id: 's1b', parent: 'sec-1', device: { w: 200, h: 300 } },
      { id: 's2b', parent: 'sec-2', device: { w: 200, h: 300 } },
    ],
  };
  const overlapLayout = {
    nodes: {
      'sec-1': { x: 0, y: 0, w: 500, h: 500 },
      s1b: { x: 100, y: 100 },
      'sec-2': { x: 100, y: 100, w: 500, h: 500 },
      s2b: { x: 100, y: 100 },
    },
  };

  // 1) 未发生外扩时 mergeSectionAutoExpand 不触发避让
  const noExpand = mergeSectionAutoExpand({
    beforeLayout: overlapLayout,
    afterCanvas: canvas,
    afterNodes: {},
    beforeNodes: {},
  });
  assert.deepEqual(noExpand.after, {});

  // 2) 手动拖动 sec-1 叠到 sec-2 上（planSectionLayoutNodes）不推挤 sec-2
  const model = createSceneModel(canvas, overlapLayout, {});
  const sec1 = model.sections.get('sec-1');
  const manualMoveItems = planSectionLayoutNodes({
    section: sec1,
    nextFrame: { x: 120, y: 120, w: 500, h: 500 },
    directChildren: collectDirectChildren(model, 'sec-1'),
    existingNodes: overlapLayout.nodes,
    shiftChildrenBy: { x: 120, y: 120 },
    parentOrigin: sectionParentOrigin(model, sec1),
  });
  assert.deepEqual(manualMoveItems.map(i => i.id), ['sec-1']);
});
