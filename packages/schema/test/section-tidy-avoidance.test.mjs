import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSceneModel,
  OVERVIEW_ID,
  planAutoArrange,
  SECTION_GAP,
  SECTION_PADDING,
  SECTION_TOP_INSET,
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
