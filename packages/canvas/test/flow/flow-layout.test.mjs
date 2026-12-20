import assert from 'node:assert/strict';
import test from 'node:test';
import { findFlowPlacement, flowLayout } from '../../src/flow/flow-layout.mjs';
import { createSceneModel } from '../../src/workspace/scene-model.mjs';

const link = ([from, to]) => ({ from, to });
const board = (id, parent) => ({ id, parent, w: 200, h: 100 });
const arrange = (ids, pairs) => flowLayout([...ids].map(id => board(id)), pairs.map(link));

test('[业务] 单链依次向右，列宽取实际画板宽度', () => {
  assert.deepEqual(flowLayout([{ ...board('a'), w: 320 }, board('b'), board('c')], ['ab', 'bc'].map(link)), {
    a: { x: 0, y: 0 }, b: { x: 480, y: 0 }, c: { x: 840, y: 0 },
  });
});

test('[业务] 同一画板按连线声明顺序开分支行', () => {
  assert.deepEqual(arrange('abcd', ['ad', 'ab', 'ac']), {
    a: { x: 0, y: 0 }, d: { x: 360, y: 0 }, b: { x: 360, y: 264 }, c: { x: 360, y: 528 },
  });
});

test('[业务] 分支的主线继续向右，内部分支另开一行', () => {
  assert.deepEqual(arrange('abcde', ['ab', 'ac', 'cd', 'ce']), {
    a: { x: 0, y: 0 }, b: { x: 360, y: 0 }, c: { x: 360, y: 264 },
    d: { x: 720, y: 264 }, e: { x: 720, y: 528 },
  });
});

test('[业务] 汇合沿第一个前驱行放置，列取最长路径', () => {
  const result = arrange('abcde', ['ab', 'ac', 'be', 'cd', 'de']);
  assert.deepEqual(result.e, { x: 1080, y: 0 });
  assert.deepEqual(result.d, { x: 720, y: 264 });
});

test('[业务] 回边与自环不参与摆位，孤立节点占一行', () => {
  assert.deepEqual(arrange('abcd', ['ab', 'bc', 'ca', 'aa', 'bb']), {
    a: { x: 0, y: 0 }, b: { x: 360, y: 0 }, c: { x: 720, y: 0 }, d: { x: 0, y: 264 },
  });
});

test('[业务] 场景组上下堆叠，跨组正向边也向右', () => {
  const result = flowLayout([board('a', 'flow'), board('b', 'flow'), board('c', 'state')],
    ['ab', 'bc'].map(link), { x: 24, y: 72, columnGap: 190, rowGap: 130, groupGap: 150 });
  assert.deepEqual(result, { a: { x: 24, y: 72 }, b: { x: 414, y: 72 }, c: { x: 804, y: 366 } });
});

test('[业务] findFlowPlacement 与画布场景模型对新增未定位板按同流右排、分支新开行且不重叠落位', () => {
  const siblings = [
    { id: 's1', x: 0, y: 0, w: 390, h: 844 },
    { id: 's2', x: 550, y: 0, w: 390, h: 1100 },
  ];
  // 同流右排
  assert.deepEqual(
    findFlowPlacement({ boardId: 's3', w: 390, h: 844, siblings, links: [{ from: 's2', to: 's3' }] }),
    { x: 550 + 390 + 160, y: 0 },
  );
  // s1 已有右侧 s2（更高 1100），新分支 s4 往下新开一行且跳过 s2 底部避免重叠
  assert.deepEqual(
    findFlowPlacement({ boardId: 's4', w: 390, h: 844, siblings, links: [{ from: 's1', to: 's4' }] }),
    { x: 550, y: 1100 + 44 + 120 },
  );

  // 验证 createSceneModel 在画布内对未定位流程板遵循同一规则且无重叠
  const model = createSceneModel({
    groups: [{ id: 'g', kind: 'flow', title: '流程' }],
    pages: [],
    scenes: [
      { id: 'a', parent: 'g', device: 'phone' },
      { id: 'b', parent: 'g', device: 'phone' },
      { id: 'c', parent: 'g', device: 'phone' },
    ],
    links: [
      { id: 'l1', from: 'a', to: 'b' },
      { id: 'l2', from: 'a', to: 'c' },
    ],
  }, {}, {});
  const boards = ['a', 'b', 'c'].map(id => model.boards.get(id));
  assert.equal(boards[1].x, boards[0].x + 390 + 160);
  assert.equal(boards[1].y, boards[0].y);
  assert.equal(boards[2].x, boards[1].x);
  assert.equal(boards[2].y, boards[0].y + 844 + 44 + 120);
});
