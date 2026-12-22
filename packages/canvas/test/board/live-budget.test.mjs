import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildBoardSnapshotKey,
  previewBadge,
  resolveLockedStatusAppearance,
  resolveSnapshotFetchPlan,
} from '../../src/board/board-status.mjs';
import {
  ISOLATED_SUBDOMAIN_BUDGET_WEIGHT,
  capacity,
  isIsolatedSubdomainSource,
  liveFrames,
  liveSource,
  nextOverviewState,
  nextSnapshotOverviewState,
} from '../../src/board/live-budget.mjs';

test('[业务] 右、上、下窄条中超出优先区的画板仍分配快照', () => {
  const narrow = [{ id: 'right', x: 970, y: 100 }, { id: 'top', x: 100, y: -70 }, { id: 'bottom', x: 100, y: 974 }]
    .map(board => ({ ...board, w: 100, h: 100, device: { left: 0, right: 0, top: 0, bottom: 0 } }));
  const full = { left: 0, top: 0, right: 1000, bottom: 1000 };
  const priority = { left: 50, top: 50, right: 950, bottom: 950 };
  const sources = new Map(narrow.map(board => [board.id, true]));
  assert.deepEqual(Object.fromEntries(liveFrames(narrow, sources, full, { x: 0, y: 0, zoom: 1 }, undefined,
    { maxFrames: 3 }, new Map(), priority)), { right: 'snapshot', top: 'snapshot', bottom: 'snapshot' });

  const insetTopOnly = [{ id: 'edge', x: 100, y: 270, w: 390, h: 844, device: { left: 0, right: 0, top: 47, bottom: 34 } }];
  assert.deepEqual(
    Object.fromEntries(liveFrames(insetTopOnly, new Set(['edge']), { left: 0, top: 0, right: 500, bottom: 300 },
      { x: 0, y: 0, zoom: 1 }, undefined, { maxFrames: 1 }, new Map())),
    { edge: 'live' },
  );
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

test('[业务] live-budget：capacity 按 deviceMemory 分档并尊重显式 maxFrames（#198）', () => {
  assert.equal(capacity({ deviceMemory: 2 }), 10);
  assert.equal(capacity({ deviceMemory: 4 }), 10);
  assert.equal(capacity({ deviceMemory: 8 }), 16);
  assert.equal(capacity({ deviceMemory: 16 }), 22);
  assert.equal(capacity({}), 22);
  assert.equal(capacity({ deviceMemory: Infinity }), 22);
  assert.equal(capacity({ deviceMemory: 16 }, { maxFrames: 3 }), 3);
  assert.equal(capacity({ deviceMemory: 4 }, { maxFrames: 20 }), 10);
  assert.equal(capacity({ deviceMemory: 16 }, { maxFrames: 0 }), 0);
});

test('[业务] 16% 以下只用快照，已挂载页面和选中页优先占用席位（#208）', () => {
  assert.equal(nextOverviewState(undefined, 0.24), false);
  assert.equal(nextOverviewState(undefined, 0.16), false);
  assert.equal(nextOverviewState(undefined, 0.14), true);
  assert.equal(nextOverviewState(false, 0.14), false);
  assert.equal(nextOverviewState(false, 0.139), true);
  assert.equal(nextOverviewState(true, 0.179), true);
  assert.equal(nextOverviewState(true, 0.18), false);

  assert.deepEqual(state(0.14, 3, 'a'), { a: 'snapshot', b: 'snapshot', c: 'snapshot', away: 'snapshot' });
  assert.deepEqual(state(0.16, 4), { a: 'live', b: 'live', c: 'live', away: 'live' });
  assert.deepEqual(state(0.24, 3), { a: 'live', b: 'live', c: 'live' });
  const mounted = new Map([['a', 'live'], ['b', 'live']]);
  assert.deepEqual(state(1, 2, null, mounted), { a: 'live', b: 'live', c: 'snapshot' });
  assert.deepEqual(state(1, 2, 'c', mounted), { a: 'snapshot', b: 'live', c: 'live' });
  assert.deepEqual(state(1, 3, 'a', mounted, 0.01), { a: 'live', b: 'snapshot', c: 'snapshot' });
});

test('[代理] liveSource 按 x-preview 解析二级子域并标记掉线状态，不回退主预览', () => {
  const services = new Map([
    ['web', { id: 'web', proxy: true, proxyOrigin: 'http://web.demo.miyoo.localhost:47631', themeVia: 'query', themeParam: 't' }],
    ['direct', { id: 'direct', proxy: false, origin: 'http://127.0.0.1:4321' }],
  ]);
  const previews = [
    {
      previewId: 'wt-a',
      serviceId: 'web',
      origin: 'http://127.0.0.1:5174',
      agentName: 'Codex',
      label: 'p23b',
      proxyOrigin: 'http://wt-a.web.demo.miyoo.localhost:47631',
      expiresAt: Date.now() + 60_000,
    },
  ];
  const baseBoard = { id: 'b1', theme: 'dark', source: { kind: 'url', service: 'web', path: '/checkout' } };

  assert.deepEqual(liveSource(baseBoard, services, previews), {
    url: 'http://web.demo.miyoo.localhost:47631/checkout?t=dark',
    bridgeOrigin: 'http://web.demo.miyoo.localhost:47631',
    themeVia: 'query',
  });

  assert.deepEqual(liveSource({ ...baseBoard, 'x-preview': 'wt-a' }, services, previews), {
    url: 'http://wt-a.web.demo.miyoo.localhost:47631/checkout?t=dark',
    bridgeOrigin: 'http://wt-a.web.demo.miyoo.localhost:47631',
    themeVia: 'query',
    previewId: 'wt-a',
  });

  // 未登记或已过期预览返回离线状态，绝不回退主预览。
  assert.deepEqual(liveSource({ ...baseBoard, 'x-preview': 'wt-missing' }, services, previews), {
    offline: true,
    previewId: 'wt-missing',
  });
  assert.deepEqual(liveSource({ ...baseBoard, 'x-preview': 'wt-a' }, services, [
    { ...previews[0], expiresAt: Date.now() - 1 },
  ]), {
    offline: true,
    previewId: 'wt-a',
  });

  // 离线画板不占用 liveFrames 席位或触发快照。
  const mapSources = new Map([
    ['a', { url: 'http://web.demo.miyoo.localhost:47631/a' }],
    ['b', { offline: true, previewId: 'wt-missing' }],
  ]);
  assert.deepEqual(
    Object.fromEntries(liveFrames(boards, mapSources, viewport, { x: 0, y: 0, zoom: 1 }, 'b', { maxFrames: 2 }, new Map())),
    { a: 'live' },
  );

  // previewBadge 展示来源标签与掉线标识。
  assert.equal(previewBadge(baseBoard, previews), undefined);
  assert.equal(previewBadge({ ...baseBoard, 'x-preview': 'wt-a' }, previews).text, 'Codex · p23b');
  assert.equal(previewBadge({ ...baseBoard, 'x-preview': 'wt-a' }, [{ ...previews[0], label: undefined }]).text, 'Codex · wt-a');
  const offBadge = previewBadge({ ...baseBoard, 'x-preview': 'wt-missing' }, previews);
  assert.equal(offBadge.offline, true);
  assert.equal(offBadge.text, 'wt-missing · 已下线');
});

test('[业务] snapshotKey 纳入安全区与隐藏刘海，状态栏色调在缩小切快照期间严格锁定', () => {
  const base = {
    source: { url: 'http://web.demo.miyoo.localhost/home', bridgeOrigin: 'http://web.demo.miyoo.localhost' },
    context: null,
    theme: 'light',
    device: { w: 390, h: 844, top: 47, bottom: 34, left: 0, right: 0 },
    hideDeviceNotch: true,
  };
  const k1 = buildBoardSnapshotKey('b1', base);
  const k2 = buildBoardSnapshotKey('b1', { ...base, hideDeviceNotch: false });
  const k3 = buildBoardSnapshotKey('b1', { ...base, device: { ...base.device, top: 59 } });
  assert.notEqual(k1, k2);
  assert.notEqual(k1, k3);

  const cache = { byLayer: new Map(), lastLive: null };
  const darkHeader = { leftTone: 'light', rightTone: 'light', bottomTone: 'dark', confidence: 'high' };
  const lightHeader = { leftTone: 'dark', rightTone: 'dark', bottomTone: 'dark', confidence: 'high' };
  assert.deepEqual(resolveLockedStatusAppearance('live', 'layer-1', darkHeader, cache), darkHeader);
  // 进入 warm / snapshot 后即便收到新值或层变化，也锁定最近一次实时色调不瞬闪。
  assert.deepEqual(resolveLockedStatusAppearance('warm', 'layer-1', lightHeader, cache), darkHeader);
  assert.deepEqual(resolveLockedStatusAppearance('snapshot', 'layer-0', null, cache), darkHeader);
  assert.deepEqual(resolveLockedStatusAppearance('live', 'layer-1', lightHeader, cache), lightHeader);
});

test('[业务] liveSource：explicit-app 不为非 App/无桥网页画板挂载 container，快照匹配不空白（#181/#182）', async () => {
  const { matchesSnapshot } = await import('../../src/board/route-recovery.mjs');
  const services = new Map([[
    'mix',
    {
      id: 'mix', proxy: true, proxyOrigin: 'http://mix.demo.localhost:47631',
      container: { kind: 'app', match: 'explicit-app' },
    },
  ]]);
  const webSource = liveSource(
    { id: 'web-plain', source: { kind: 'url', service: 'mix', path: '/web' }, embed: { bridge: false } },
    services,
  );
  assert.equal(webSource.container, undefined);
  assert.equal(matchesSnapshot(webSource, webSource.url, null), true);

  const appSource = liveSource(
    { id: 'app-ios', context: { host: 'app-ios' }, source: { kind: 'url', service: 'mix', path: '/app' } },
    services,
  );
  assert.equal(appSource.container?.kind, 'app');
});

test('[业务] board-status：queued 排队态仅读 cached 缓存且挂起 15s 超时，不触发新截屏（#198）', () => {
  // queued 无内存快照：仅允许 cached=1 读取磁盘缓存，严禁触发非 cached 后端截屏，严禁启动 15s 超时。
  const queuedCold = resolveSnapshotFetchPlan({ display: 'queued', hasImage: false });
  assert.equal(queuedCold.shouldFetch, true);
  assert.equal(queuedCold.useCacheOnly, true);
  assert.equal(queuedCold.startDeadline, false);
  assert.equal(queuedCold.initialStatus, 'loading');

  // queued 即使携带 forceRefresh 也不得触发后端新截屏。
  const queuedForce = resolveSnapshotFetchPlan({ display: 'queued', hasImage: false, forceRefresh: true });
  assert.equal(queuedForce.useCacheOnly, true);
  assert.equal(queuedForce.startDeadline, false);

  // queued 已有内存快照：直接就绪，零网络请求。
  const queuedWarm = resolveSnapshotFetchPlan({ display: 'queued', hasImage: true });
  assert.equal(queuedWarm.shouldFetch, false);
  assert.equal(queuedWarm.startDeadline, false);
  assert.equal(queuedWarm.initialStatus, 'ready');

  // snapshot 无内存快照：保持原有完整快照请求与 15s 超时。
  const snapCold = resolveSnapshotFetchPlan({ display: 'snapshot', hasImage: false });
  assert.equal(snapCold.shouldFetch, true);
  assert.equal(snapCold.useCacheOnly, false);
  assert.equal(snapCold.startDeadline, true);

  // live 态不触发快照拉取。
  assert.equal(resolveSnapshotFetchPlan({ display: 'live', effectiveLive: true }).shouldFetch, false);
});

test('[业务] live-budget：有快照画板低缩放阈值 0.38/0.42 迟滞，无快照画板不受阻断（#198）', () => {
  assert.equal(nextSnapshotOverviewState(undefined, 0.35), true);
  assert.equal(nextSnapshotOverviewState(undefined, 0.40), false);
  assert.equal(nextSnapshotOverviewState(false, 0.38), false);
  assert.equal(nextSnapshotOverviewState(false, 0.379), true);
  assert.equal(nextSnapshotOverviewState(true, 0.419), true);
  assert.equal(nextSnapshotOverviewState(true, 0.42), false);

  const result = Object.fromEntries(liveFrames(
    boards,
    sources,
    viewport,
    { x: 0, y: 0, zoom: 0.35 },
    null,
    { maxFrames: 3 },
    new Map(),
    viewport,
    { hasSnapshot: new Set(['a']), snapshotOverview: true, overview: false },
  ));
  assert.equal(result.a, 'snapshot', '已有快照的画板在 0.35 缩放下优先展示快照');
  assert.equal(result.b, 'live', '无快照的画板不受 0.38/0.42 阻断');
  assert.equal(result.c, 'live', '无快照的画板不受 0.38/0.42 阻断');

  // 快照超龄（hasSnapshot=true 但 hasFreshSnapshot=false）时，允许进入视口挂载一次 live 后台静默刷新。
  const staleResult = Object.fromEntries(liveFrames(
    boards,
    sources,
    viewport,
    { x: 0, y: 0, zoom: 0.35 },
    null,
    { maxFrames: 3 },
    new Map(),
    viewport,
    { hasSnapshot: new Set(['a']), hasFreshSnapshot: new Set(), snapshotOverview: true, overview: false },
  ));
  assert.equal(staleResult.a, 'live', '超龄快照画板进入视口时允许正常挂载活页静默刷新');

  // 已在当前视口挂起 live（prior.live = true）的画板，刚拍出首张新鲜快照时保持 live 不被反手踢回 warm。
  const keepLiveResult = Object.fromEntries(liveFrames(
    boards,
    sources,
    viewport,
    { x: 0, y: 0, zoom: 0.35 },
    null,
    { maxFrames: 3 },
    new Map([['a', { live: true, expires: 100_000, used: 1 }]]),
    viewport,
    { now: 1000, keep: true, keepLimit: 14, keepSnapshotOverview: true, hasSnapshot: new Set(['a']), snapshotOverview: true, overview: false },
  ));
  assert.equal(keepLiveResult.a, 'live', '已在视口 live 的画板首拍出快照后保持 live');

  // prior.live = false（已离屏/切离/缩远为 warm）且有新鲜快照时，在 0.35 缩放下仍保持 warm 不新挂 live。
  const warmResult = Object.fromEntries(liveFrames(
    boards,
    sources,
    viewport,
    { x: 0, y: 0, zoom: 0.35 },
    null,
    { maxFrames: 3 },
    new Map([['a', { live: false, expires: 100_000, used: 1 }]]),
    viewport,
    { now: 1000, keep: true, keepLimit: 14, keepSnapshotOverview: true, hasSnapshot: new Set(['a']), snapshotOverview: true, overview: false },
  ));
  assert.equal(warmResult.a, 'warm', 'prior.live=false 且有新鲜快照时保持 warm 不新挂 iframe');
});

test('[业务] live-budget：b-- 隔离子域画板按 1.8x 权重折算且单板预算仍可挂载（#198）', () => {
  assert.equal(ISOLATED_SUBDOMAIN_BUDGET_WEIGHT, 1.8);
  assert.equal(isIsolatedSubdomainSource({ isolatedSubdomain: true, url: 'http://app.local/a' }), true);
  assert.equal(isIsolatedSubdomainSource({ bridgeOrigin: 'http://b--home.app.demo.miyoo.localhost:47631' }), true);
  assert.equal(isIsolatedSubdomainSource({ bridgeOrigin: 'https://b--a1b2c3d4e5f6.canvas.example.com' }), true);
  assert.equal(isIsolatedSubdomainSource({ bridgeOrigin: 'https://p--app--demo.canvas.example.com' }), false);

  const services = new Map([
    ['web', { id: 'web', proxy: true, proxyOrigin: 'http://web.demo.miyoo.localhost:47631' }],
  ]);
  const isolatedBoard = { id: 'b1', theme: 'light', data: { identity: 'vip' }, source: { kind: 'url', service: 'web', path: '/' } };
  assert.equal(liveSource(isolatedBoard, services)?.isolatedSubdomain, true);

  const wide = { left: 0, top: 0, right: 2000, bottom: 300 };
  const isoBoards = Array.from({ length: 7 }, (_, i) => ({
    id: 'iso' + i, x: i * 110, y: 0, w: 100, h: 100, device,
  }));
  const isoSources = new Map(isoBoards.map(({ id }) => [
    id,
    { url: `http://b--${id}.app.demo.miyoo.localhost:47631/`, bridgeOrigin: `http://b--${id}.app.demo.miyoo.localhost:47631` },
  ]));
  const res = liveFrames(isoBoards, isoSources, wide, { x: 0, y: 0, zoom: 1 }, null, { maxFrames: 10 }, new Map());
  const liveCount = [...res.values()].filter(v => v === 'live').length;
  assert.equal(liveCount, 5, 'maxFrames=10 下 1.8x 权重最多同时容纳 5 块 b-- 隔离板（9.0 <= 10 < 10.8）');

  // maxFrames=1 时仍应允许挂载 1 块视口内 b-- 隔离板，避免低配极限下无法打开单板。
  const singleRes = liveFrames([isoBoards[0]], isoSources, wide, { x: 0, y: 0, zoom: 1 }, 'iso0', { maxFrames: 1 }, new Map());
  assert.equal(singleRes.get('iso0'), 'live');
});

test('[业务] live-budget：areaRatio 仅对视口 live 画板扣减，后台停泊画板绝不扣面积（#198）', () => {
  const previous = new Map([
    ['bg0', { expires: 100_000, used: 2, w: 500, h: 500, live: false }],
    ['bg1', { expires: 100_000, used: 1, w: 500, h: 500, live: false }],
  ]);
  const allSources = new Map([
    ['a', { url: '/a' }],
    ['b', { url: '/b' }],
    ['bg0', { url: '/bg0' }],
    ['bg1', { url: '/bg1' }],
  ]);
  const res = liveFrames(
    [boards[0], boards[1]],
    allSources,
    viewport,
    { x: 0, y: 0, zoom: 1 },
    'a',
    { maxFrames: 5, areaRatio: 0.05 },
    previous,
    viewport,
    { now: 1000, keepLimit: 14, keep: true, keepBackground: true },
  );
  assert.equal(res.get('a'), 'live', '选中视口画板保留 live');
  assert.equal(res.get('b'), 'snapshot', '超出 areaRatio 的非选中视口画板不挂载 live');
  assert.equal(res.get('bg0'), 'warm', '后台停泊画板绝不因 areaRatio 被误杀');
  assert.equal(res.get('bg1'), 'warm', '后台停泊画板绝不因 areaRatio 被误杀');
});

test('[业务] live-budget：好快照超龄后在低缩放概览仍保持 snapshot 零重载，残缺快照允许挂活页（#210）', () => {
  // a: 超龄好快照（hasGoodSnapshot=true, hasFreshSnapshot=false）
  // b: 残缺快照（hasSnapshot=true, hasGoodSnapshot=false）
  // c: 无任何快照
  const plan = {
    hasSnapshot: new Set(['a', 'b']),
    hasGoodSnapshot: new Set(['a']),
    hasFreshSnapshot: new Set(),
    snapshotOverview: true,
    overview: false,
  };
  const at35 = Object.fromEntries(liveFrames(
    boards, sources, viewport, { x: 0, y: 0, zoom: 0.35 }, null, { maxFrames: 3 }, new Map(), viewport, plan,
  ));
  assert.equal(at35.a, 'snapshot', '好快照即使超龄，在 <40% 缩览态也直接展示快照不重挂活页');
  assert.equal(at35.b, 'live', '仅有残缺快照的画板允许挂活页补拍升级');
  assert.equal(at35.c, 'live', '无快照画板正常挂活页');

  // 放大到 >=40%（snapshotOverview=false）后，超龄好快照允许低优挂活页刷新。
  const at45 = Object.fromEntries(liveFrames(
    boards, sources, viewport, { x: 0, y: 0, zoom: 0.45 }, null, { maxFrames: 3 }, new Map(), viewport,
    { ...plan, snapshotOverview: false },
  ));
  assert.equal(at45.a, 'live');
});
