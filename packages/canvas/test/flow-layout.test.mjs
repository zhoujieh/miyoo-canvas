import assert from 'node:assert/strict';
import test from 'node:test';
import { flowLayout } from '../src/flow/flow-layout.mjs';

const link = ([from, to]) => ({ from, to });
const board = (id, parent) => ({ id, parent, w: 200, h: 100 });
const arrange = (ids, pairs) => flowLayout([...ids].map(id => board(id)), pairs.map(link));

test('单链依次向右，列宽取实际画板宽度', () => {
  assert.deepEqual(flowLayout([{ ...board('a'), w: 320 }, board('b'), board('c')], ['ab', 'bc'].map(link)), {
    a: { x: 0, y: 0 }, b: { x: 480, y: 0 }, c: { x: 840, y: 0 },
  });
});

test('同一画板按连线声明顺序开分支行', () => {
  assert.deepEqual(arrange('abcd', ['ad', 'ab', 'ac']), {
    a: { x: 0, y: 0 }, d: { x: 360, y: 0 }, b: { x: 360, y: 264 }, c: { x: 360, y: 528 },
  });
});

test('分支的主线继续向右，内部分支另开一行', () => {
  assert.deepEqual(arrange('abcde', ['ab', 'ac', 'cd', 'ce']), {
    a: { x: 0, y: 0 }, b: { x: 360, y: 0 }, c: { x: 360, y: 264 },
    d: { x: 720, y: 264 }, e: { x: 720, y: 528 },
  });
});

test('汇合沿第一个前驱行放置，列取最长路径', () => {
  const result = arrange('abcde', ['ab', 'ac', 'be', 'cd', 'de']);
  assert.deepEqual(result.e, { x: 1080, y: 0 });
  assert.deepEqual(result.d, { x: 720, y: 264 });
});

test('回边与自环不参与摆位，孤立节点占一行', () => {
  assert.deepEqual(arrange('abcd', ['ab', 'bc', 'ca', 'aa', 'bb']), {
    a: { x: 0, y: 0 }, b: { x: 360, y: 0 }, c: { x: 720, y: 0 }, d: { x: 0, y: 264 },
  });
});

test('场景组上下堆叠，跨组正向边也向右', () => {
  const result = flowLayout([board('a', 'flow'), board('b', 'flow'), board('c', 'state')],
    ['ab', 'bc'].map(link), { x: 24, y: 72, columnGap: 190, rowGap: 130, groupGap: 150 });
  assert.deepEqual(result, { a: { x: 24, y: 72 }, b: { x: 414, y: 72 }, c: { x: 804, y: 366 } });
});
