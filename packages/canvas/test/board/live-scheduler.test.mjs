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

test('[业务] 缩放临界区间滞回防抖，进入概览后锁定 snapshot 不闪切 deferred', () => {
  const go = fixture(1);
  const zoom = value => ({ view: { x: 0, y: 0, zoom: value }, selection: null });
  go(0, 0);
  // 0.24 与 0.26 落在滞回区 [0.22, 0.28) 内，保持 live 不横跳。
  for (let i = 1; i <= 6; i++) {
    const result = go(0, i * 100, zoom(i % 2 ? 0.24 : 0.26));
    assert.equal(result.displays.get('b0'), 'live');
  }
  // 低于 0.22 才进入概览；期间即使反弹到 0.25/0.27 也不切回 live，移动中非保活板直接锁定 snapshot 而非 deferred。
  const enterOverview = go(0, 700, zoom(0.21));
  assert.equal(enterOverview.displays.get('b0'), 'warm');
  assert.equal(go(0, 800, zoom(0.25)).displays.get('b0'), 'warm');
  assert.equal(go(0, 900, zoom(0.27)).displays.get('b0'), 'warm');
  const settled = go(0, 2200, zoom(0.27));
  assert.ok([...settled.displays.values()].every(value => value === 'snapshot'));
  // 概览态下继续平移缩放，新进视野画板直接用 snapshot，不走 deferred。
  const panned = go(1, 2250, { view: { x: 0, y: 0, zoom: 0.2 }, selection: null });
  assert.equal(panned.displays.get('b1'), 'snapshot');
  // 回到 >= 0.28 才恢复 live，并优先居中画板。
  go(0, 2600, zoom(0.28));
  assert.deepEqual(entries(go(0, 2800, zoom(0.28)), 'live'), ['b1']);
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

test('[业务] live-scheduler：同源未绑定加载并发限流 ≤ 4，绑定完成后立即释放槽位（#182）', () => {
  const schedule = createLiveScheduler();
  const wide = { left: 0, top: 0, right: 2000, bottom: 400 };
  const sameOriginBoards = Array.from({ length: 6 }, (_, i) => ({
    id: 's' + i, x: i * 120 + 20, y: 20, w: 100, h: 100,
    device: { top: 0, bottom: 0, left: 0, right: 0 },
  }));
  const otherOriginBoard = {
    id: 'other', x: 800, y: 20, w: 100, h: 100,
    device: { top: 0, bottom: 0, left: 0, right: 0 },
  };
  const allBoards = [...sameOriginBoards, otherOriginBoard];
  const sameSources = new Map([
    ...sameOriginBoards.map(({ id }) => [id, { url: `http://app.demo.localhost:47631/${id}`, bridgeOrigin: 'http://app.demo.localhost:47631' }]),
    ['other', { url: 'http://other.demo.localhost:47631/home', bridgeOrigin: 'http://other.demo.localhost:47631' }],
  ]);
  const settled = new Set();

  const first = schedule({
    boards: allBoards, sources: sameSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 1 }, selection: 's0', budget: { maxFrames: 10 }, settled,
  }, 0);
  const sameLive = sameOriginBoards.filter(b => first.displays.get(b.id) === 'live');
  assert.equal(sameLive.length, 4, '同源未绑定加载并发不得超过 4');
  assert.equal(first.displays.get('other'), 'live', '不同源画板不受同源限流影响');
  assert.equal(first.throttled, true);

  // 首批 2 块画板完成绑定或超时终止后，槽位立即释放，剩余 2 块排队画板进入 live，不会永久饿死。
  settled.add(sameLive[0].id);
  settled.add(sameLive[1].id);
  const second = schedule({
    boards: allBoards, sources: sameSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 1 }, selection: 's0', budget: { maxFrames: 10 }, settled,
  }, 200);
  const sameLiveAfter = sameOriginBoards.filter(b => second.displays.get(b.id) === 'live');
  assert.equal(sameLiveAfter.length, 6);
  assert.equal(second.throttled, false);
});

const sceneBoard = (id, x = 20, theme = 'light') => ({
  id, x, y: 20, w: 100, h: 100, theme,
  device: { kind: 'phone', w: 100, h: 100, top: 0, bottom: 0, left: 0, right: 0 },
});

test('[业务] live-scheduler：跨场景切换后旧场景画板在预算内保活，切回即刻恢复 live（#168）', () => {
  const schedule = createLiveScheduler();
  const wide = { left: 0, top: 0, right: 600, bottom: 300 };
  const sceneA = [sceneBoard('a0', 20), sceneBoard('a1', 160)];
  const sceneB = [sceneBoard('b0', 20), sceneBoard('b1', 160)];
  const allBoards = new Map([...sceneA, ...sceneB].map(b => [b.id, b]));
  const allSources = new Map([...allBoards.keys()].map(id => [id, { url: '/' + id }]));

  const r1 = schedule({
    sceneId: 'sceneA', boards: sceneA, allBoards, sources: allSources,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: 'a0', budget: { maxFrames: 6 },
  }, 0);
  assert.deepEqual(entries(r1, 'live'), ['a0', 'a1']);

  // 切到场景 B：当前场景 b0/b1 立刻 live，原场景 a0/a1 在共享预算内保持 warm 后台停泊。
  const r2 = schedule({
    sceneId: 'sceneB', boards: sceneB, allBoards, sources: allSources,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: 'b0', budget: { maxFrames: 6 },
  }, 1000);
  assert.deepEqual(entries(r2, 'live'), ['b0', 'b1']);
  assert.deepEqual(entries(r2, 'warm').sort(), ['a0', 'a1']);

  // 切回场景 A：a0/a1 立即恢复 live（无 deferred 延迟），b0/b1 转入后台 warm 停泊。
  const r3 = schedule({
    sceneId: 'sceneA', boards: sceneA, allBoards, sources: allSources,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: 'a0', budget: { maxFrames: 6 },
  }, 5000);
  assert.deepEqual(entries(r3, 'live'), ['a0', 'a1']);
  assert.deepEqual(entries(r3, 'warm').sort(), ['b0', 'b1']);
});

test('[业务] live-scheduler：总览与具体场景同板按 board.id 唯一去重不重复占预算（#168）', () => {
  const schedule = createLiveScheduler();
  const wide = { left: 0, top: 0, right: 800, bottom: 300 };
  const sceneA = [sceneBoard('a0', 20), sceneBoard('a1', 160)];
  const overviewBoards = [
    sceneBoard('a0', 20), sceneBoard('a1', 160),
    sceneBoard('b0', 300), sceneBoard('b1', 440),
  ];
  const allBoards = new Map(overviewBoards.map(b => [b.id, b]));
  const allSources = new Map([...allBoards.keys()].map(id => [id, { url: '/' + id }]));

  schedule({
    sceneId: 'sceneA', boards: sceneA, allBoards, sources: allSources,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: 'a0', budget: { maxFrames: 4 },
  }, 0);

  // 切到总览（含同板 a0/a1 与新板 b0/b1）：总槽位 4 刚好容纳 4 块不同板，a0/a1 不重复计数。
  const atOverview = schedule({
    sceneId: ':overview', boards: overviewBoards, allBoards, sources: allSources,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: 'a0', budget: { maxFrames: 4 },
  }, 500);
  assert.deepEqual(entries(atOverview, 'live').sort(), ['a0', 'a1', 'b0', 'b1']);
  assert.deepEqual(entries(atOverview, 'warm'), []);

  // 切回场景 A：a0/a1 保持 live，b0/b1 转入后台 warm，总存活数仍严格为 4。
  const backA = schedule({
    sceneId: 'sceneA', boards: sceneA, allBoards, sources: allSources,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: 'a0', budget: { maxFrames: 4 },
  }, 1000);
  assert.deepEqual(entries(backA, 'live').sort(), ['a0', 'a1']);
  assert.deepEqual(entries(backA, 'warm').sort(), ['b0', 'b1']);
});

test('[业务] live-scheduler：预算紧张时优先当前场景并按最近使用顺序回收后台画板（#168）', () => {
  const schedule = createLiveScheduler();
  const wide = { left: 0, top: 0, right: 800, bottom: 300 };
  const sceneA = [sceneBoard('a0', 20), sceneBoard('a1', 160)];
  const sceneB = [sceneBoard('b0', 20), sceneBoard('b1', 160)];
  const sceneC = [sceneBoard('c0', 20), sceneBoard('c1', 160), sceneBoard('c2', 300)];
  const allBoards = new Map([...sceneA, ...sceneB, ...sceneC].map(b => [b.id, b]));
  const allSources = new Map([...allBoards.keys()].map(id => [id, { url: '/' + id }]));
  const drafts = new Map([['a1', {}]]);

  schedule({
    sceneId: 'sceneA', boards: sceneA, allBoards, sources: allSources, drafts,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: 'a0', budget: { maxFrames: 3 },
  }, 0);

  // 切到场景 B（maxFrames=3）：当前场景 b0/b1 优先占 2 槽，哪怕后台 a1 有草稿也不得挤占前台；剩余 1 槽保护有草稿的 a1。
  const atB = schedule({
    sceneId: 'sceneB', boards: sceneB, allBoards, sources: allSources, drafts,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: 'b0', budget: { maxFrames: 3 },
  }, 1000);
  assert.deepEqual(entries(atB, 'live').sort(), ['b0', 'b1']);
  assert.deepEqual(entries(atB, 'warm'), ['a1']);

  // 切到场景 C（3 块可见板占满 maxFrames=3）：全部后台画板被回收，总存活数严格 ≤ 3。
  const atC = schedule({
    sceneId: 'sceneC', boards: sceneC, allBoards, sources: allSources, drafts,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: 'c0', budget: { maxFrames: 3 },
  }, 2000);
  assert.deepEqual(entries(atC, 'live').sort(), ['c0', 'c1', 'c2']);
  assert.deepEqual(entries(atC, 'warm'), []);
});

test('[业务] live-scheduler：后台停泊画板配置/主题变更、快照失效或删板后立即淘汰（#168）', () => {
  const schedule = createLiveScheduler();
  const wide = { left: 0, top: 0, right: 800, bottom: 300 };
  const sceneA = [
    sceneBoard('a0', 20), sceneBoard('a1', 140),
    sceneBoard('a2', 260), sceneBoard('a3', 380),
  ];
  const sceneB = [sceneBoard('b0', 20)];
  const allBoards = new Map([...sceneA, ...sceneB].map(b => [b.id, b]));
  const allSources = new Map([
    ['a0', { url: '/a0', configHash: 'id-1' }],
    ['a1', { url: '/a1', configHash: 'cfg-1' }],
    ['a2', { url: '/a2' }],
    ['a3', { url: '/a3' }],
    ['b0', { url: '/b0' }],
  ]);
  const revisions = new Map();
  const snapshotRevision = id => revisions.get(id) ?? 0;

  schedule({
    sceneId: 'sceneA', boards: sceneA, allBoards, sources: allSources, snapshotRevision,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: 'a0', budget: { maxFrames: 6 },
  }, 0);

  const parked = schedule({
    sceneId: 'sceneB', boards: sceneB, allBoards, sources: allSources, snapshotRevision,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: 'b0', budget: { maxFrames: 6 },
  }, 500);
  assert.deepEqual(entries(parked, 'warm').sort(), ['a0', 'a1', 'a2', 'a3']);

  // 分别触发：a0 切换身份/Mock（configHash 变）、a1 切换主题、a2 快照失效（如刷新/Agent 完工）、a3 删除。
  const nextBoards = new Map(allBoards);
  nextBoards.set('a1', sceneBoard('a1', 140, 'dark'));
  nextBoards.delete('a3');
  const nextSources = new Map(allSources);
  nextSources.set('a0', { url: '/a0', configHash: 'id-2' });
  nextSources.delete('a3');
  revisions.set('a2', 1);

  const afterInvalidate = schedule({
    sceneId: 'sceneB', boards: sceneB, allBoards: nextBoards, sources: nextSources, snapshotRevision,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: 'b0', budget: { maxFrames: 6 },
  }, 1000);
  assert.deepEqual(entries(afterInvalidate, 'live'), ['b0']);
  assert.deepEqual(entries(afterInvalidate, 'warm'), []);
});
