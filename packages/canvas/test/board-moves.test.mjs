import assert from 'node:assert/strict';
import test from 'node:test';
import { boardAlignment, boardDragPosition, boardLocalPosition, nearestBoardPosition, setBoardMove } from '../src/canvas/canvas-guides.mjs';
import { createSceneModel } from '../src/workspace/scene-model.mjs';

test('画板位移按缩放换算，默认吸附 4px，Alt 保留原始坐标', () => {
  const origin = { x: 10, y: -9 }, delta = { x: 2.4, y: 3.2 };
  assert.deepEqual(boardDragPosition(origin, delta, 0.5, true), { x: 16, y: -4 });
  const raw = boardDragPosition(origin, delta, 0.5, false);
  assert.ok(Math.abs(raw.x - 14.8) < 1e-9 && Math.abs(raw.y - (-2.6)) < 1e-9);
  assert.deepEqual(boardDragPosition(origin, { x: 0, y: 0 }, 0.5, true), origin);
});

test('同排画板对齐时生成世界坐标参考线', () => {
  const board = { x: 20, y: 80, w: 320, h: 400 };
  assert.deepEqual(boardAlignment(board, [{ ...board, x: 500 }], 1),
    [{ id: 'alignment-y', axis: 'y', value: 36, from: 20, to: 820 }]);
});

test('嵌套和未分组画板保存相对容器坐标', () => {
  const canvas = {
    defaults: { device: { w: 320, h: 400 } }, groups: [{ id: 'flow-test', kind: 'flow' }],
    pages: [{ id: 'page-test', parent: 'flow-test' }],
    scenes: [{ id: 'nested-test', parent: 'page-test' }, { id: 'loose-test' }],
  };
  const layout = { nodes: { 'flow-test': { x: 70, y: 120 }, 'page-test': { x: 16, y: 24 } } };
  const model = createSceneModel(canvas, layout, {});
  for (const id of ['nested-test', 'loose-test']) {
    const board = model.boards.get(id);
    assert.ok(board.y > 0);
    const position = { x: board.x + 40, y: board.y + 60 };
    const local = boardLocalPosition(model, board, position);
    assert.deepEqual(local, { x: 40, y: 60 });
    const saved = createSceneModel(canvas, { nodes: { ...layout.nodes, [id]: local } }, {}).boards.get(id);
    assert.deepEqual({ x: saved.x, y: saved.y }, position);
  }
});

test('回弹包含 44px 标题带，外扩 48px 后接壤有效，多障碍时取最近交点', () => {
  const board = { x: 0, y: 0, w: 100, h: 100 };
  assert.deepEqual(nearestBoardPosition({ x: 0, y: 143 }, board, [board], false), { x: 0, y: 192 });
  assert.deepEqual(nearestBoardPosition({ x: 100, y: 0 }, board, [board], false), { x: 148, y: 0 });
  const obstacles = [{ ...board, x: -90, y: 1 }, { ...board, x: 8, y: -137 }];
  assert.deepEqual(nearestBoardPosition({ x: 0, y: 0 }, board, obstacles, false), { x: 58, y: 55 });
  assert.deepEqual(nearestBoardPosition({ x: 0, y: 0 }, board, obstacles, true), { x: 60, y: 56 });
});

test('移动历史支持多步撤销、重做及新分支，保留自动布局的空位置', () => {
  const empty = { past: [], future: [] };
  const a = { id: 'board-1', before: null, after: { x: 20, y: 60 }, order: 1 };
  const b = { ...a, id: 'board-2', order: 2 };
  const saved = setBoardMove(setBoardMove(empty, a), b);
  const undoB = setBoardMove(saved, b, false, 3);
  const undoA = setBoardMove(undoB, a, false, 4);
  assert.deepEqual(undoA, { past: [], future: [{ ...b, undone: 3 }, { ...a, undone: 4 }] });
  const redoA = setBoardMove(undoA, undoA.future.at(-1), true);
  const redoB = setBoardMove(redoA, redoA.future.at(-1), true);
  assert.deepEqual(redoB.past.map(entry => [entry.id, entry.before]), [[a.id, null], [b.id, null]]);
  assert.deepEqual(setBoardMove(redoA, { ...b, order: 5 }).future, []);
});
