import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  boardAlignment,
  boardDragPosition,
  boardLocalPosition,
  boardSpacing,
  nearestBoardPosition,
  setBoardMove,
  snapBoardDrag,
} from '../../src/canvas/canvas-guides.mjs';
import { createSceneModel } from '../../src/workspace/scene-model.mjs';

test('[业务] 画板位移按缩放换算，默认吸附 4px，Alt 保留原始坐标', () => {
  const origin = { x: 10, y: -9 }, delta = { x: 2.4, y: 3.2 };
  assert.deepEqual(boardDragPosition(origin, delta, 0.5, true), { x: 16, y: -4 });
  const raw = boardDragPosition(origin, delta, 0.5, false);
  assert.ok(Math.abs(raw.x - 14.8) < 1e-9 && Math.abs(raw.y - (-2.6)) < 1e-9);
  assert.deepEqual(boardDragPosition(origin, { x: 0, y: 0 }, 0.5, true), origin);
});

test('[业务] 同排画板对齐时生成世界坐标参考线', () => {
  const board = { x: 20, y: 80, w: 320, h: 400 };
  assert.deepEqual(boardAlignment(board, [{ ...board, x: 500 }], 1),
    [{ id: 'alignment-y', axis: 'y', value: 36, from: 20, to: 820 }]);
});

test('[业务] 嵌套画板保存相对容器坐标，未分组画板直接使用稳定世界坐标且不受其他分组变动影响', () => {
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
    assert.deepEqual(local, id === 'nested-test' ? { x: 40, y: 60 } : position);
    const saved = createSceneModel(canvas, { nodes: { ...layout.nodes, [id]: local } }, {}).boards.get(id);
    assert.deepEqual({ x: saved.x, y: saved.y }, position);
  }
});

test('[业务] 回弹包含 44px 标题带，外扩 48px 后接壤有效，多障碍时取最近交点', () => {
  const board = { x: 0, y: 0, w: 100, h: 100 };
  assert.deepEqual(nearestBoardPosition({ x: 0, y: 143 }, board, [board], false), { x: 0, y: 192 });
  assert.deepEqual(nearestBoardPosition({ x: 100, y: 0 }, board, [board], false), { x: 148, y: 0 });
  const obstacles = [{ ...board, x: -90, y: 1 }, { ...board, x: 8, y: -137 }];
  assert.deepEqual(nearestBoardPosition({ x: 0, y: 0 }, board, obstacles, false), { x: 58, y: 55 });
  assert.deepEqual(nearestBoardPosition({ x: 0, y: 0 }, board, obstacles, true), { x: 60, y: 56 });
});

test('[撤销] 移动历史支持多步撤销、重做及新分支，保留自动布局的空位置', () => {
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

test('自由拖动支持对齐边与标准间距（48/160/120）轻量磁吸及 Spacing 提示，Alt 可关闭吸附', () => {
  const peer = { id: 'p1', x: 0, y: 100, w: 390, h: 844 };
  const board = { id: 'b1', w: 390, h: 844 };

  // 水平靠近标准列间距 160px（0 + 390 + 160 = 550），垂直靠近同排顶边 y = 100
  const snappedCol = snapBoardDrag({ x: 552, y: 98 }, board, [peer], 1, true);
  assert.deepEqual(snappedCol.position, { x: 550, y: 100 });
  assert.deepEqual(snappedCol.spacing, [
    { id: 'spacing-left', axis: 'x', cross: 522, from: 390, to: 550, label: '160' },
  ]);

  // 水平靠近紧凑间距 48px（0 + 390 + 48 = 438）
  const snappedClearance = snapBoardDrag({ x: 440, y: 100 }, board, [peer], 1, true);
  assert.deepEqual(snappedClearance.position, { x: 438, y: 100 });
  assert.equal(snappedClearance.spacing[0].label, '48');

  // 垂直靠近标准行间距 120px（100 + 844 + 44 + 120 = 1108）并对齐左边 x = 0
  const snappedRow = snapBoardDrag({ x: 2, y: 1110 }, board, [peer], 1, true);
  assert.deepEqual(snappedRow.position, { x: 0, y: 1108 });
  assert.deepEqual(snappedRow.spacing, [
    { id: 'spacing-top', axis: 'y', cross: 195, from: 944, to: 1064, label: '120' },
  ]);

  // Alt 关闭吸附时保留原始浮点位置且不显示间距提示
  const unsnapped = snapBoardDrag({ x: 552.5, y: 98.5 }, board, [peer], 1, false);
  assert.deepEqual(unsnapped, { position: { x: 552.5, y: 98.5 }, spacing: [] });
  assert.deepEqual(boardSpacing({ ...board, x: 550, y: 100 }, [peer]).map(item => item.label), ['160']);
});

test('[持久化] #45: 画板拖动落位与持久化彻底解耦自动弹开与清距回退', async () => {
  const [canvasSrc, dataSrc] = await Promise.all([
    readFile(new URL('../../src/canvas/canvas.jsx', import.meta.url), 'utf8'),
    readFile(new URL('../../src/canvas/canvas-data.jsx', import.meta.url), 'utf8'),
  ]);
  assert.doesNotMatch(canvasSrc, /nearestBoardPosition|nearestGroupDelta|animateOffset/);
  assert.doesNotMatch(dataSrc, /nearestBoardPosition|fitsMany|此位置会与自动排布的画板重叠/);
});
