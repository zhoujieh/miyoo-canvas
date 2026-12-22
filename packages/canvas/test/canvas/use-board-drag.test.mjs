import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] use-board-drag：单画板拖动支持磁吸与 Alt 自由坐标，多画板成组拖动返回一致 delta', async () => {
  const { computeBoardDragPosition } = await loadBundledModule('src/canvas/use-board-drag.jsx');
  const peer = { id: 'p1', x: 0, y: 100, w: 390, h: 844 };
  const board = { id: 'b1', x: 540, y: 100, w: 390, h: 844 };

  const snapped = computeBoardDragPosition({
    board,
    origin: { x: 0, y: 0 },
    point: { x: 12, y: -2 },
    peers: [peer],
    zoom: 1,
    snap: true,
  });
  assert.deepEqual(snapped.position, { x: 550, y: 100 });
  assert.equal(snapped.spacing[0].label, '160');

  const unsnapped = computeBoardDragPosition({
    board,
    origin: { x: 0, y: 0 },
    point: { x: 12.5, y: -2.5 },
    peers: [peer],
    zoom: 1,
    snap: false,
  });
  assert.deepEqual(unsnapped.position, { x: 552.5, y: 97.5 });

  const b2 = { id: 'b2', x: 1000, y: 100, w: 390, h: 844 };
  const group = computeBoardDragPosition({
    board,
    boards: [board, b2],
    origin: { x: 0, y: 0 },
    point: { x: 12, y: 0 },
    peers: [peer],
    zoom: 1,
    snap: true,
  });
  assert.deepEqual(group.positionsById.b1, { x: 550, y: 100 });
  assert.deepEqual(group.positionsById.b2, { x: 1010, y: 100 });
});

test('[业务] use-canvas-viewport-input：commandZoom 与 isSpaceKey 匹配快捷键规则', async () => {
  const { commandZoom, isSpaceKey } = await loadBundledModule('src/canvas/use-canvas-viewport-input.jsx');
  assert.equal(commandZoom({ metaKey: true, ctrlKey: false, altKey: false, key: '0' }), 'zoom-fit');
  assert.equal(commandZoom({ metaKey: true, ctrlKey: false, altKey: false, key: '-' }), 'zoom-out');
  assert.equal(commandZoom({ metaKey: true, ctrlKey: false, altKey: false, key: '+' }), 'zoom-in');
  assert.equal(commandZoom({ metaKey: true, ctrlKey: true, altKey: false, key: '0' }), undefined);
  assert.equal(commandZoom({ metaKey: false, ctrlKey: false, altKey: false, key: '0' }), undefined);

  assert.equal(isSpaceKey({ code: 'Space', key: ' ' }), true);
  assert.equal(isSpaceKey({ code: 'KeyA', key: ' ' }), true);
  assert.equal(isSpaceKey({ code: 'KeyA', key: 'a' }), false);
});

test('[业务] canvas-guides：constrainDragDelta 按起点总位移锁定主轴，未按 Shift 原样返回', async () => {
  const { constrainDragDelta } = await loadBundledModule('src/canvas/canvas-guides.mjs');
  assert.deepEqual(constrainDragDelta({ dx: 30, dy: 12, lockAxis: false }), { dx: 30, dy: 12, axis: null });
  assert.deepEqual(constrainDragDelta({ dx: 30, dy: 12, lockAxis: true }), { dx: 30, dy: 0, axis: 'x' });
  assert.deepEqual(constrainDragDelta({ dx: 12, dy: -30, lockAxis: true }), { dx: 0, dy: -30, axis: 'y' });
  assert.deepEqual(constrainDragDelta({ dx: -20, dy: 20, lockAxis: true }), { dx: -20, dy: 0, axis: 'x' });
  assert.deepEqual(constrainDragDelta({ dx: 0, dy: 0, lockAxis: true }), { dx: 0, dy: 0, axis: 'x' });
});

test('[业务] use-board-drag：Shift 锁轴拖动（单板/多板/Section/自由元素）非活动轴绝不吸偏（#196）', async () => {
  const { computeBoardDragPosition } = await loadBundledModule('src/canvas/use-board-drag.jsx');
  const { computeSectionMoveDrag } = await loadBundledModule('src/canvas/section-model.mjs');
  const { computeFreeElementMovePosition } = await loadBundledModule('src/canvas/free-elements-model.mjs');

  // 1. 单画板水平锁轴：原 y=103（非 4px 网格且在 peer.y=100 吸附容差 4px 内），锁定水平后 y 必须严格保持 103
  const peer = { id: 'p1', x: 0, y: 100, w: 390, h: 844 };
  const board = { id: 'b1', x: 540, y: 103, w: 390, h: 844 };
  const singleX = computeBoardDragPosition({
    board,
    origin: { x: 0, y: 0 },
    point: { x: 12, y: -3 },
    peers: [peer],
    zoom: 1,
    snap: true,
    shift: true,
  });
  assert.equal(singleX.position.x, 550); // X 轴正常命中 160 间距磁吸
  assert.equal(singleX.position.y, 103); // Y 轴绝不吸偏到 100 或网格 104

  // 单画板垂直锁轴：原 x=549（在 550 间距吸附容差内），锁定垂直后 x 必须严格保持 549
  const boardV = { id: 'b2', x: 549, y: 100, w: 390, h: 844 };
  const singleY = computeBoardDragPosition({
    board: boardV,
    origin: { x: 0, y: 0 },
    point: { x: 3, y: 40 },
    peers: [peer],
    zoom: 1,
    snap: true,
    shift: true,
  });
  assert.equal(singleY.position.x, 549);
  assert.equal(singleY.position.y, 140);

  // 2. 多画板成组拖动水平锁轴
  const groupX = computeBoardDragPosition({
    board,
    boards: [board, { id: 'b3', x: 1000, y: 103, w: 390, h: 844 }],
    origin: { x: 0, y: 0 },
    point: { x: 12, y: -3 },
    peers: [peer],
    zoom: 1,
    snap: true,
    shift: true,
  });
  assert.equal(groupX.delta.x, 10);
  assert.equal(groupX.delta.y, 0);
  assert.equal(groupX.positionsById.b1.y, 103);
  assert.equal(groupX.positionsById.b3.y, 103);

  // 3. 单选与多选 Section 锁轴防吸偏
  const secPeer = { id: 'sp', x: 0, y: 100, w: 400, h: 400 };
  const secA = { id: 's1', frame: { x: 540, y: 103, w: 400, h: 400 } };
  const secB = { id: 's2', frame: { x: 1000, y: 103, w: 400, h: 400 } };
  const singleSec = computeSectionMoveDrag({
    section: secA,
    sections: [secA],
    originFrame: secA.frame,
    groupFrame: secA.frame,
    peers: [secPeer],
    origin: { x: 0, y: 0 },
    point: { x: 20, y: -3 },
    zoom: 1,
    snap: true,
    shift: true,
  });
  assert.equal(singleSec.delta.x, 20);
  assert.equal(singleSec.delta.y, 0);
  assert.equal(singleSec.frame.y, 103);

  const multiSec = computeSectionMoveDrag({
    section: secA,
    sections: [secA, secB],
    originFrame: secA.frame,
    originFrames: new Map([['s1', secA.frame], ['s2', secB.frame]]),
    groupFrame: { x: 540, y: 103, w: 860, h: 400 },
    peers: [secPeer],
    origin: { x: 0, y: 0 },
    point: { x: 2, y: 60 },
    zoom: 1,
    snap: true,
    shift: true,
  });
  assert.equal(multiSec.delta.x, 0);
  assert.equal(multiSec.delta.y, 61);
  assert.equal(multiSec.framesById.s1.x, 540);
  assert.equal(multiSec.framesById.s2.x, 1000);

  // 4. 自由元素锁轴防吸偏
  const el = { id: 'el1', x: 540, y: 103, w: 120, h: 40 };
  const freeX = computeFreeElementMovePosition(el, { x: 0, y: 0 }, { x: 12, y: -3 }, [peer], 1, { snap: true, shift: true });
  assert.equal(freeX.position.x, 550);
  assert.equal(freeX.position.y, 103);
  const freeY = computeFreeElementMovePosition({ id: 'el2', x: 549, y: 100, w: 120, h: 40 }, { x: 0, y: 0 }, { x: 2, y: 36 }, [peer], 1, { snap: true, shift: true });
  assert.equal(freeY.position.x, 549);
  assert.equal(freeY.position.y, 136);
});
