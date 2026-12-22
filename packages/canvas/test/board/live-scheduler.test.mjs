import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createLiveScheduler,
  DEFAULT_KEEP_LIMIT,
  DEFAULT_KEEP_MS,
  MAX_UNBOUND_PER_ORIGIN,
  MAX_UNBOUND_TOTAL,
  PUBLIC_MAX_UNBOUND_TOTAL,
} from '../../src/board/live-scheduler.mjs';
import { createSnapshotCache } from '../../src/board/snapshot-cache.mjs';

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

test('[业务] 最多 14 块 10 分钟保活，按 LRU 淘汰，过期回收，来源改变不重建离屏页（#198）', () => {
  assert.equal(DEFAULT_KEEP_MS, 600_000);
  assert.equal(DEFAULT_KEEP_LIMIT, 14);
  const go = fixture(20);
  let end;
  for (let i = 0; i < 17; i++) {
    go(i, i * 300);
    end = go(i, i * 300 + 200);
  }
  const expectedWarm = Array.from({ length: 14 }, (_, idx) => 'b' + (15 - idx));
  assert.deepEqual(entries(end, 'warm'), expectedWarm);
  const changed = new Map(sources);
  changed.set('b15', { url: '/changed' });
  changed.set('b14', { offline: true });
  assert.deepEqual(entries(go(16, 6000, { sources: changed }), 'warm'), expectedWarm.slice(2));
  assert.deepEqual(entries(go(16, 610_000), 'warm'), []);
});

test('[业务] 实时和离屏共用数量配额、后台不扣面积，选中优先并保护草稿（#198）', () => {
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
  // 后台停泊画板 b0 绝不因 areaRatio 被误杀。
  assert.deepEqual(entries(go(2, 700, { budget: { maxFrames: 3, areaRatio: 0.2 } }), 'warm'), ['b0']);
  assert.deepEqual(entries(go(2, 800, { budget: { maxFrames: 0 } }), 'live'), []);
});

test('[业务] 缩放临界区间滞回防抖，进入概览后已 settled 活页持续 warm 保活不杀，新板禁挂（#198/#208）', () => {
  const go = fixture(2);
  const zoom = value => ({ view: { x: 0, y: 0, zoom: value }, selection: null });
  const settled = new Set(['b0']);
  go(0, 0, { settled });
  // 0.15 与 0.17 落在滞回区 [0.14, 0.18) 内，保持 live 不横跳。
  for (let i = 1; i <= 6; i++) {
    const result = go(0, i * 100, { ...zoom(i % 2 ? 0.15 : 0.17), settled });
    assert.equal(result.displays.get('b0'), 'live');
  }
  // 低于 0.14 进入概览；即使超过旧 1.2s（如 5s 后），已 settled 的 b0 仍保持 warm 静默保活不卸载。
  const enterOverview = go(0, 700, { ...zoom(0.13), settled });
  assert.equal(enterOverview.displays.get('b0'), 'warm');
  assert.equal(go(0, 800, { ...zoom(0.16), settled }).displays.get('b0'), 'warm');
  assert.equal(go(0, 900, { ...zoom(0.17), settled }).displays.get('b0'), 'warm');
  const stillWarmAfterLongOverview = go(0, 5000, { ...zoom(0.17), settled });
  assert.equal(stillWarmAfterLongOverview.displays.get('b0'), 'warm', '缩览超过 1.2s 不卸载已 settled 活页');
  // 概览态下新进视野未加载画板直接用 snapshot，绝不新挂 live，也不走 deferred。
  const panned = go(1, 5050, { view: { x: 0, y: 0, zoom: 0.13 }, selection: null, settled });
  assert.equal(panned.displays.get('b0'), 'warm');
  assert.equal(panned.displays.get('b1'), 'snapshot');
  // 放大回 >= 0.18 立刻恢复 live（0 次重载）。
  const zoomedBack = go(0, 5600, { ...zoom(0.18), settled });
  assert.equal(zoomedBack.displays.get('b0'), 'live');
});

test('[业务] 静止编辑超过保活时长后从离屏开始计时 10 分钟，回到视野续期（#198）', () => {
  const go = fixture();
  go(0, 0);
  go(1, 60_000);
  const first = go(1, 60_200);
  assert.deepEqual(entries(first, 'warm'), ['b0']);
  assert.equal(first.wake, 660_000);
  go(0, 659_990);
  go(1, 661_000);
  assert.deepEqual(entries(go(1, 661_200), 'warm'), ['b0']);
  assert.deepEqual(entries(go(1, 1_261_000), 'warm'), []);
});

test('[业务] live-scheduler：同源未绑定限流 ≤ 3 且超限标记 queued，前序 settled 后自动推进（#182/#198）', () => {
  assert.equal(MAX_UNBOUND_PER_ORIGIN, 3);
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
  const sameQueued = sameOriginBoards.filter(b => first.displays.get(b.id) === 'queued');
  assert.equal(sameLive.length, 3, '同源未绑定加载并发不得超过 3');
  assert.equal(sameQueued.length, 3, '超限画板必须标记为 queued 而非 snapshot');
  assert.equal(first.displays.get('other'), 'live', '不同源画板不受同源限流影响');
  assert.equal(first.throttled, true);

  // 首批 2 块画板完成绑定后，立即推进 2 块 queued 画板进入 live，剩余 1 块继续 queued。
  settled.add(sameLive[0].id);
  settled.add(sameLive[1].id);
  const second = schedule({
    boards: allBoards, sources: sameSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 1 }, selection: 's0', budget: { maxFrames: 10 }, settled,
  }, 200);
  assert.equal(sameOriginBoards.filter(b => second.displays.get(b.id) === 'live').length, 5);
  assert.equal(sameOriginBoards.filter(b => second.displays.get(b.id) === 'queued').length, 1);
  assert.equal(second.throttled, true);

  // 再完成 1 块，最后 1 块 queued 推进为 live，不再限流。
  settled.add(sameLive[2].id);
  const third = schedule({
    boards: allBoards, sources: sameSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 1 }, selection: 's0', budget: { maxFrames: 10 }, settled,
  }, 400);
  assert.equal(sameOriginBoards.filter(b => third.displays.get(b.id) === 'live').length, 6);
  assert.equal(third.throttled, false);
});

test('[业务] live-scheduler：低缩放有快照画板按 0.38/0.42 迟滞优先快照，无快照画板按队列有序加载（#198）', t => {
  const cache = createSnapshotCache({ trackGlobal: true, revoke() {} });
  t.after(() => cache.clear());
  cache.set('with-snap\0v1', 'blob:with-snap');

  const schedule = createLiveScheduler();
  const wide = { left: 0, top: 0, right: 2000, bottom: 800 };
  const zoomBoards = [
    { id: 'with-snap', x: 20, y: 20, w: 100, h: 100, device: { top: 0, bottom: 0, left: 0, right: 0 } },
    ...Array.from({ length: 4 }, (_, i) => ({
      id: 'no-snap-' + i, x: (i + 1) * 140 + 20, y: 20, w: 100, h: 100,
      device: { top: 0, bottom: 0, left: 0, right: 0 },
    })),
  ];
  const zoomSources = new Map(zoomBoards.map(({ id }) => [
    id,
    { url: `http://app.demo.localhost:47631/${id}`, bridgeOrigin: 'http://app.demo.localhost:47631' },
  ]));
  const settled = new Set();

  // 初始缩放 0.35（< 0.40）：有快照画板直接用 snapshot，无快照画板不受阻断且按 3 并发 + queued 有序加载。
  const initial = schedule({
    boards: zoomBoards, sources: zoomSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.35 }, selection: null, budget: { maxFrames: 10 }, settled,
  }, 0);
  assert.equal(initial.displays.get('with-snap'), 'snapshot');
  const noSnapLive = zoomBoards.slice(1).filter(b => initial.displays.get(b.id) === 'live');
  const noSnapQueued = zoomBoards.slice(1).filter(b => initial.displays.get(b.id) === 'queued');
  assert.equal(noSnapLive.length, 3);
  assert.equal(noSnapQueued.length, 1);

  // 已在当前视口 live 的无快照画板刚拍出首张快照后，在 0.35 缩放下仍保持 live 不被反手踢回 warm。
  const firstLiveId = noSnapLive[0].id;
  settled.add(firstLiveId);
  cache.set(`${firstLiveId}\0v1`, `blob:${firstLiveId}`);
  const afterFirstSnap = schedule({
    boards: zoomBoards, sources: zoomSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.35 }, selection: null, budget: { maxFrames: 10 }, settled,
  }, 150);
  assert.equal(afterFirstSnap.displays.get(firstLiveId), 'live', 'live 画板刚拍出首张快照后保持 live');

  // 缩放到 0.41（仍在 [0.38, 0.42) 迟滞区）：尚未挂载 live 的有快照画板保持 snapshot 不闪切。
  const hysteresis = schedule({
    boards: zoomBoards, sources: zoomSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.41 }, selection: null, budget: { maxFrames: 10 }, settled,
  }, 300);
  assert.equal(hysteresis.displays.get('with-snap'), 'snapshot');

  // 放大到 >= 0.42 且等待移动停稳：有快照画板恢复参与 live/queued 调度。
  for (const b of noSnapLive) settled.add(b.id);
  schedule({
    boards: zoomBoards, sources: zoomSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.42 }, selection: null, budget: { maxFrames: 10 }, settled,
  }, 600);
  const restored = schedule({
    boards: zoomBoards, sources: zoomSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.42 }, selection: null, budget: { maxFrames: 10 }, settled,
  }, 800);
  assert.equal(restored.displays.get('with-snap'), 'live');

  // 已挂载 live 的 with-snap 缩至 0.39/0.37 时仍保持 live；缩远至 < 0.14 退入概览后，再回到 0.35 保持不新挂 live。
  const stillLive = schedule({
    boards: zoomBoards, sources: zoomSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.39 }, selection: null, budget: { maxFrames: 10 }, settled,
  }, 1000);
  assert.equal(stillLive.displays.get('with-snap'), 'live');
  schedule({
    boards: zoomBoards, sources: zoomSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.13 }, selection: null, budget: { maxFrames: 10 }, settled,
  }, 1200);
  const backToSnap = schedule({
    boards: zoomBoards, sources: zoomSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.35 }, selection: null, budget: { maxFrames: 10 }, settled,
  }, 2600);
  assert.equal(backToSnap.displays.get('with-snap'), 'snapshot');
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

test('[业务] live-scheduler：低缩放概览保活已 settled 活页、卸载未 settled 半成品，且切离回看保持不新挂（#198/#208）', () => {
  const schedule = createLiveScheduler();
  const wide = { left: 0, top: 0, right: 1200, bottom: 600 };
  const snapBoards = [sceneBoard('settled-board', 20), sceneBoard('half-board', 200)];
  const otherScene = [sceneBoard('other-board', 20)];
  const allBoards = new Map([...snapBoards, ...otherScene].map(b => [b.id, b]));
  const snapSources = new Map([...allBoards.keys()].map(id => [
    id,
    { url: `http://app.demo.localhost:47631/${id}`, bridgeOrigin: 'http://app.demo.localhost:47631' },
  ]));
  const hasSnapshot = new Set(['settled-board', 'half-board']);
  const settled = new Set(['settled-board']);

  // 先在 0.5 缩放下挂载两块画板，其中只有 settled-board 完成就绪，half-board 仍在加载。
  const init = schedule({
    sceneId: 'sceneA', boards: snapBoards, allBoards, sources: snapSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.5 }, selection: null, budget: { maxFrames: 10 }, settled, hasSnapshot,
  }, 0);
  assert.deepEqual(entries(init, 'live').sort(), ['half-board', 'settled-board']);

  // 缩小至 0.13（< liveZoomExit=0.14）并持续 5 秒：settled-board 保持 warm，half-board 立刻卸载退回 snapshot。
  schedule({
    sceneId: 'sceneA', boards: snapBoards, allBoards, sources: snapSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.13 }, selection: null, budget: { maxFrames: 10 }, settled, hasSnapshot,
  }, 200);
  const later = schedule({
    sceneId: 'sceneA', boards: snapBoards, allBoards, sources: snapSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.13 }, selection: null, budget: { maxFrames: 10 }, settled, hasSnapshot,
  }, 5200);
  assert.equal(later.displays.get('settled-board'), 'warm', '已 settled 活页在低缩放概览继续 warm 保活');
  assert.equal(later.displays.get('half-board'), 'snapshot', '未 settled 半成品立即卸载让槽');

  // 缩回 0.35（>= liveZoomEnter=0.18 但 < snapshotLiveZoom=0.40）：因 prior.live=false 且有新鲜快照，均不新挂 live。
  const back35 = schedule({
    sceneId: 'sceneA', boards: snapBoards, allBoards, sources: snapSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.35 }, selection: null, budget: { maxFrames: 10 }, settled, hasSnapshot,
  }, 5600);
  assert.equal(back35.displays.get('settled-board'), 'warm');
  assert.equal(back35.displays.get('half-board'), 'snapshot');

  // 切离场景后再以 0.35 切回：有新鲜快照的 settled-board（warm）与 half-board（snapshot）均保持不新挂 live。
  schedule({
    sceneId: 'sceneB', boards: otherScene, allBoards, sources: snapSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.24 }, selection: null, budget: { maxFrames: 10 }, settled, hasSnapshot,
  }, 6000);
  const atSceneB = schedule({
    sceneId: 'sceneB', boards: otherScene, allBoards, sources: snapSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.24 }, selection: null, budget: { maxFrames: 10 }, settled, hasSnapshot,
  }, 6200);
  assert.equal(atSceneB.displays.get('other-board'), 'live', 'zoom=0.24 无新鲜快照允许正常挂载 live');

  const returnA = schedule({
    sceneId: 'sceneA', boards: snapBoards, allBoards, sources: snapSources, full: wide, local: wide,
    view: { x: 0, y: 0, zoom: 0.35 }, selection: null, budget: { maxFrames: 10 }, settled, hasSnapshot,
  }, 6600);
  assert.equal(returnA.displays.get('settled-board'), 'warm', '切离后以 0.35 回看有新鲜快照的保活板仍保持 warm');
  assert.equal(returnA.displays.get('half-board'), 'snapshot', '切离后以 0.35 回看有新鲜快照的未挂载板保持 snapshot');
});

test('[业务] live-scheduler：离屏/切场景半成品立刻让槽、旧视野 queued 立即出队且视口中心优先占槽（#198）', () => {
  const schedule = createLiveScheduler();
  const wide = { left: 0, top: 0, right: 1000, bottom: 400 };
  const origin = 'http://app.demo.localhost:47631';
  const sceneA = Array.from({ length: 5 }, (_, i) => sceneBoard('a' + i, i * 160 + 20));
  // 场景 B 的 5 块画板横向铺开，b2 正好位于视口中心（x=500）。
  const sceneB = Array.from({ length: 5 }, (_, i) => sceneBoard('b' + i, 50 + i * 200));
  const allBoards = new Map([...sceneA, ...sceneB].map(b => [b.id, b]));
  const allSources = new Map([...allBoards.keys()].map(id => [id, { url: `${origin}/${id}`, bridgeOrigin: origin }]));
  const settled = new Set(['a0']);

  // 场景 A：a0 已 settled，a1/a2/a3 占满同源 3 个未就绪槽，a4 排队 queued。
  const atA = schedule({
    sceneId: 'sceneA', boards: sceneA, allBoards, sources: allSources,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: null, budget: { maxFrames: 12 }, settled,
  }, 0);
  assert.equal(entries(atA, 'live').filter(id => !settled.has(id)).length, 3);
  assert.equal(entries(atA, 'queued').length, 1);

  // 切换到场景 B：a0（已 settled）后台 warm 保活；a1..a3 未 settled 半成品立即卸载让出 3 槽，a4 立刻出队；
  // 场景 B 离视口中心最近的 b2、b1、b3 最高优先级立即开跑 live，边缘 b0/b4 进入 queued。
  const atB = schedule({
    sceneId: 'sceneB', boards: sceneB, allBoards, sources: allSources,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: null, budget: { maxFrames: 12 }, settled,
  }, 500);
  assert.deepEqual(entries(atB, 'warm'), ['a0'], '后台仅保活已 settled 的 a0，未 settled 半成品全部卸载');
  assert.equal(atB.displays.has('a4'), false, '切场景后旧视野 queued 立即出队');
  assert.deepEqual(entries(atB, 'live').sort(), ['b1', 'b2', 'b3'], '视口中心最近 3 块画板最高优先级占满同源 3 槽');
  assert.deepEqual(entries(atB, 'queued').sort(), ['b0', 'b4']);
});

test('[业务] live-scheduler：超出安全上限时优先按 LRU 休眠已有持久化快照的最老后台画板（#198）', () => {
  const schedule = createLiveScheduler();
  const wide = { left: 0, top: 0, right: 800, bottom: 300 };
  const s1 = [sceneBoard('old-no-snap', 20)];
  const s2 = [sceneBoard('old-with-snap', 20)];
  const s3 = [sceneBoard('new-with-snap', 20)];
  const s4 = [sceneBoard('active-0', 20), sceneBoard('active-1', 160)];
  const allBoards = new Map([...s1, ...s2, ...s3, ...s4].map(b => [b.id, b]));
  const allSources = new Map([...allBoards.keys()].map(id => [id, { url: '/' + id }]));
  const settled = new Set(allBoards.keys());
  const hasSnapshot = new Set(['old-with-snap', 'new-with-snap']);

  // 依次访问 s1 -> s2 -> s3，建立明确 LRU 顺序：old-no-snap 最老，old-with-snap 次老，new-with-snap 最新。
  schedule({ sceneId: 's1', boards: s1, allBoards, sources: allSources, full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: null, budget: { maxFrames: 6 }, settled, hasSnapshot }, 0);
  schedule({ sceneId: 's2', boards: s2, allBoards, sources: allSources, full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: null, budget: { maxFrames: 6 }, settled, hasSnapshot }, 100);
  schedule({ sceneId: 's3', boards: s3, allBoards, sources: allSources, full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: null, budget: { maxFrames: 6 }, settled, hasSnapshot }, 200);

  // 切到 s4（2 块 live），maxFrames=4 只剩 2 个后台 warm 槽：
  // 应优先休眠「已有快照且最老」的 old-with-snap，保留无快照的 old-no-snap 与较新的 new-with-snap。
  const atS4 = schedule({
    sceneId: 's4', boards: s4, allBoards, sources: allSources,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: null, budget: { maxFrames: 4 }, settled, hasSnapshot,
  }, 300);
  assert.deepEqual(entries(atS4, 'live').sort(), ['active-0', 'active-1']);
  assert.deepEqual(entries(atS4, 'warm').sort(), ['new-with-snap', 'old-no-snap']);
  assert.equal(atS4.displays.has('old-with-snap'), false, '超限时最先休眠已有持久化快照的最老后台画板');
});

test('[业务] live-scheduler：全局冷启动上限约束 b-- 隔离画板并按五档质量优先级出队（#210）', () => {
  assert.equal(MAX_UNBOUND_TOTAL, 3);
  assert.equal(PUBLIC_MAX_UNBOUND_TOTAL, 2);

  const wide = { left: 0, top: 0, right: 1000, bottom: 400 };
  // 视口中心在 x=500：6 块画板各自拥有独立 b-- 子域，避免触发单源上限，纯测全局上限与五档优先级。
  const specs = [
    ['fresh-near', 450], // 中心 x=500（距中心 0），新鲜好快照（第 5 档近）
    ['fresh-far', 50],   // 中心 x=100（距中心 400），新鲜好快照（第 5 档远）
    ['stale-good', 430], // 中心 x=480（距中心 20），超龄好快照（第 4 档）
    ['partial', 550],    // 中心 x=600（距中心 100），残缺快照（第 3 档）
    ['blank', 750],      // 中心 x=800（距中心 300），无任何快照（第 2 档）
    ['sel-fresh', 850],  // 中心 x=900（距中心 400），选中画板（第 1 档）
  ];
  const sceneBoards = specs.map(([id, x]) => ({
    id, x, y: 100, w: 100, h: 100, device: { top: 0, bottom: 0, left: 0, right: 0 },
  }));
  const allBoards = new Map(sceneBoards.map(b => [b.id, b]));
  const isoSources = new Map(specs.map(([id]) => [
    id,
    { url: `http://b--${id}.app.demo.miyoo.localhost:47631/`, bridgeOrigin: `http://b--${id}.app.demo.miyoo.localhost:47631` },
  ]));
  const hasSnapshot = new Set(['partial', 'stale-good', 'fresh-near', 'fresh-far', 'sel-fresh']);
  const hasGoodSnapshot = new Set(['stale-good', 'fresh-near', 'fresh-far', 'sel-fresh']);
  const hasFreshSnapshot = new Set(['fresh-near', 'fresh-far', 'sel-fresh']);
  const settled = new Set();

  const schedule = createLiveScheduler({ maxUnboundTotal: MAX_UNBOUND_TOTAL });
  const run = (now) => schedule({
    sceneId: 'iso-scene',
    boards: sceneBoards,
    allBoards,
    sources: isoSources,
    full: wide,
    local: wide,
    view: { x: 0, y: 0, zoom: 1 },
    selection: 'sel-fresh',
    budget: { maxFrames: 20 },
    settled,
    hasSnapshot,
    hasGoodSnapshot,
    hasFreshSnapshot,
  }, now);

  // 首轮：全局上限 3 拦住多块 b-- 齐发，按 选中 > 空白 > 残缺 优先拿到 3 个 live 槽，其余 3 块排队 queued。
  const r1 = run(0);
  assert.equal(r1.throttled, true);
  assert.deepEqual(entries(r1, 'live').sort(), ['blank', 'partial', 'sel-fresh']);
  assert.deepEqual(entries(r1, 'queued').sort(), ['fresh-far', 'fresh-near', 'stale-good']);

  // partial 就绪后空出 1 个未就绪槽：第 4 档（超龄好快照 stale-good）先于新鲜好快照递补。
  settled.add('partial');
  const r2 = run(200);
  assert.deepEqual(entries(r2, 'live').sort(), ['blank', 'partial', 'sel-fresh', 'stale-good']);
  assert.deepEqual(entries(r2, 'queued').sort(), ['fresh-far', 'fresh-near']);

  // stale-good 就绪后：同为第 5 档（新鲜好快照）内，离视口中心更近的 fresh-near 优先于 fresh-far 递补。
  settled.add('stale-good');
  const r3 = run(400);
  assert.deepEqual(entries(r3, 'live').sort(), ['blank', 'fresh-near', 'partial', 'sel-fresh', 'stale-good']);
  assert.deepEqual(entries(r3, 'queued'), ['fresh-far']);

  // 公网上限 2：未就绪并发严格不超过 2 块。
  const publicSchedule = createLiveScheduler({ maxUnboundTotal: PUBLIC_MAX_UNBOUND_TOTAL });
  const pubRes = publicSchedule({
    sceneId: 'iso-scene', boards: sceneBoards, allBoards, sources: isoSources,
    full: wide, local: wide, view: { x: 0, y: 0, zoom: 1 }, selection: 'sel-fresh',
    budget: { maxFrames: 20 }, settled: new Set(), hasSnapshot, hasGoodSnapshot, hasFreshSnapshot,
  }, 0);
  assert.deepEqual(entries(pubRes, 'live').sort(), ['blank', 'sel-fresh']);
  assert.equal(entries(pubRes, 'queued').length, 4);
});
