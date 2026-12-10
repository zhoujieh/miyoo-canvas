import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capacity, liveFrames } from '../src/live-budget.mjs';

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
