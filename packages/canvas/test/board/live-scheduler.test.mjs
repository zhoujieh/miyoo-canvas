import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLiveScheduler } from '../../src/board/live-scheduler.mjs';

const full = { left: 0, top: 0, right: 300, bottom: 300 };
const boards = Array.from({ length: 100 }, (_, i) => ({
  id: 'b' + i, x: i * 300 + 100, y: 100, w: 100, h: 100,
  device: { top: 0, bottom: 0, left: 0, right: 0 },
}));
const sources = new Map(boards.map(({ id }) => [id, { url: '/' + id }]));
function fixture(maxFrames = 8) {
  const schedule = createLiveScheduler();
  return (i, now, options = {}) => schedule({
    boards, sources, full, local: full, selection: 'b' + i, budget: { maxFrames },
    view: { x: -i * 300, y: 0, zoom: 1 }, ...options,
  }, now);
}
const entries = (result, state) => [...result.displays].filter(([, value]) => value === state).map(([id]) => id);

test('[业务] 快速平移不启动途经页，反向只预读新方向一个缓存，场景独立', () => {
  const go = fixture();
  go(0, 0);
  for (let i = 1; i < 80; i++) {
    const result = go(i, i * 20);
    assert.equal(result.displays.get('b' + i), 'deferred');
    assert.deepEqual(entries(result, 'warm'), ['b0']);
    assert.deepEqual(entries(result, 'prefetch'), []);
  }
  go(70, 1600);
  const end = go(70, 1800);
  assert.deepEqual(entries(end, 'live'), ['b70']);
  assert.deepEqual(entries(end, 'prefetch'), ['b69']);
  assert.deepEqual(entries(fixture()(70, 1800), 'warm'), []);
});

test('[业务] 最多六块短期保活，按交互顺序淘汰，过期回收，来源改变不重建离屏页', () => {
  const go = fixture();
  let end;
  for (let i = 0; i < 9; i++) {
    go(i, i * 300);
    end = go(i, i * 300 + 200);
  }
  assert.deepEqual(entries(end, 'warm'), ['b7', 'b6', 'b5', 'b4', 'b3', 'b2']);
  const changed = new Map(sources);
  changed.set('b7', { url: '/changed' });
  changed.set('b6', { offline: true });
  assert.deepEqual(entries(go(8, 3000, { sources: changed }), 'warm'), ['b5', 'b4', 'b3', 'b2']);
  assert.deepEqual(entries(go(8, 34000), 'warm'), []);
});

test('[业务] 实时和离屏共用数量与面积，选中优先，其次保护草稿，低配置自适应', () => {
  const go = fixture(2);
  const drafts = new Map([['b0', {}]]);
  go(0, 0);
  go(1, 100, { drafts });
  go(1, 300, { drafts });
  go(2, 400, { drafts });
  const end = go(2, 600, { drafts });
  assert.deepEqual(entries(end, 'live'), ['b2']);
  assert.deepEqual(entries(end, 'warm'), ['b0']);
  assert.deepEqual(entries(end, 'prefetch'), []);
  assert.deepEqual(entries(go(2, 700, { budget: { maxFrames: 3, areaRatio: 0.2 } }), 'warm'), []);
  assert.deepEqual(entries(go(2, 800, { budget: { maxFrames: 0 } }), 'live'), []);
});

test('[业务] 缩放跨阈值不抖动，持续缩小最终只有快照，回到视野优先中心', () => {
  const go = fixture(1);
  const zoom = zoom => ({ view: { x: 0, y: 0, zoom }, selection: null });
  go(0, 0);
  for (let i = 1; i <= 9; i++) {
    const result = go(0, i * 100, zoom(i % 2 ? 0.24 : 0.26));
    assert.equal(result.displays.get('b0'), i % 2 ? 'warm' : 'live');
  }
  const low = go(0, 2400, zoom(0.24));
  assert.ok([...low.displays.values()].every(value => value === 'snapshot'));
  go(0, 2600, zoom(0.3));
  assert.deepEqual(entries(go(0, 2800, zoom(0.3)), 'live'), ['b1']);
});

test('[业务] 静止编辑超过保活时长后从离屏开始计时，回到视野续期', () => {
  const go = fixture();
  go(0, 0);
  go(1, 60000);
  const first = go(1, 60200);
  assert.deepEqual(entries(first, 'warm'), ['b0']);
  assert.equal(first.wake, 90000);
  go(0, 89990);
  go(1, 91000);
  assert.deepEqual(entries(go(1, 91200), 'warm'), ['b0']);
  assert.deepEqual(entries(go(1, 121000), 'warm'), []);
});
