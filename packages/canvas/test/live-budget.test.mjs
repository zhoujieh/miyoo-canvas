import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capacity, liveFrames } from '../src/board/live-budget.mjs';

test('右、上、下窄条中超出优先区的画板仍分配快照', () => {
  const narrow = [{ id: 'right', x: 970, y: 100 }, { id: 'top', x: 100, y: -70 }, { id: 'bottom', x: 100, y: 974 }]
    .map(board => ({ ...board, w: 100, h: 100, device: { left: 0, right: 0, top: 0, bottom: 0 } }));
  const full = { left: 0, top: 0, right: 1000, bottom: 1000 };
  const priority = { left: 50, top: 50, right: 950, bottom: 950 };
  const sources = new Map(narrow.map(board => [board.id, true]));
  assert.deepEqual(Object.fromEntries(liveFrames(narrow, sources, full, { x: 0, y: 0, zoom: 1 }, undefined,
    { maxFrames: 3 }, new Map(), priority)), { right: 'snapshot', top: 'snapshot', bottom: 'snapshot' });
});

const viewport = { left: 0, right: 500, top: 0, bottom: 300 };
const device = { left: 0, right: 0, top: 0, bottom: 0 };
const boards = [
  { id: 'a', x: 0, y: 0, w: 100, h: 100, device },
  { id: 'b', x: 110, y: 0, w: 100, h: 100, device },
  { id: 'c', x: 220, y: 0, w: 100, h: 100, device },
  { id: 'away', x: 3000, y: 0, w: 100, h: 100, device },
  { id: 'image', x: 330, y: 0, w: 100, h: 100, device },
];
const sources = new Set(['a', 'b', 'c', 'away']);
const state = (zoom, maxFrames, selected, previous = new Map(), areaRatio) =>
  Object.fromEntries(liveFrames(boards, sources, viewport, { x: 0, y: 0, zoom }, selected, { maxFrames, areaRatio }, previous));

test('并发上限遵循设备能力和显式配置', () => {
  assert.equal(capacity({ hardwareConcurrency: 8, deviceMemory: 16 }), 14);
  assert.equal(capacity({ hardwareConcurrency: 8, deviceMemory: 2 }), 4);
  assert.equal(capacity({ hardwareConcurrency: 2 }), 4);
  assert.equal(capacity({ hardwareConcurrency: 16 }, { maxFrames: 3 }), 3);
});

test('25% 以下只用快照，已挂载页面和选中页优先占用席位', () => {
  assert.deepEqual(state(0.2, 3, 'a'), { a: 'snapshot', b: 'snapshot', c: 'snapshot' });
  assert.deepEqual(state(0.25, 3), { a: 'live', b: 'live', c: 'live' });
  const mounted = new Map([['a', 'live'], ['b', 'live']]);
  assert.deepEqual(state(1, 2, null, mounted), { a: 'live', b: 'live', c: 'snapshot' });
  assert.deepEqual(state(1, 2, 'c', mounted), { a: 'snapshot', b: 'live', c: 'live' });
  assert.deepEqual(state(1, 3, 'a', mounted, 0.01), { a: 'live', b: 'snapshot', c: 'snapshot' });
});
