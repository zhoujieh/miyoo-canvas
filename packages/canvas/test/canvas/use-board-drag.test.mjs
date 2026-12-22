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
