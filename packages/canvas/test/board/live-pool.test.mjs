import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PARKED_BOARD_POSITION,
  buildAllBoardSources,
  buildBoardOrderIndex,
  collectParkedBoards,
  pauseLiveDisplays,
} from '../../src/board/live-pool.mjs';

const makeBoard = (id, path = '/' + id, extra = {}) => ({
  id,
  title: id,
  x: 0,
  y: 0,
  w: 390,
  h: 844,
  theme: 'light',
  source: { kind: 'url', service: 'web', path },
  device: { kind: 'phone', w: 390, h: 844, top: 0, right: 0, bottom: 0, left: 0 },
  ...extra,
});

test('[业务] live-pool：collectParkedBoards 仅收集后台 warm 画板且与当前场景严格去重（#168）', () => {
  const a0 = makeBoard('a0');
  const a1 = makeBoard('a1');
  const b0 = makeBoard('b0');
  const allBoards = new Map([['a0', a0], ['a1', a1], ['b0', b0]]);
  const live = new Map([['a0', 'warm'], ['a1', 'snapshot'], ['b0', 'live'], ['ghost', 'warm']]);

  // 场景 B 激活时，仅后台 warm 且存在的 a0 进入停泊列表；snapshot / 当前场景板 / 已删板均不入列。
  const parkedInB = collectParkedBoards({ scene: { boards: [b0] }, live, allBoards });
  assert.deepEqual(parkedInB.map(b => b.id), ['a0']);

  // 总览同时包含 a0 与 b0 时，a0 不重复进入停泊列表（同板始终唯一实例）。
  const parkedInOverview = collectParkedBoards({ scene: { boards: [a0, a1, b0] }, live, allBoards });
  assert.deepEqual(parkedInOverview, []);
  assert.ok(PARKED_BOARD_POSITION.x <= -10000 && PARKED_BOARD_POSITION.y <= -10000);
});

test('[业务] live-pool：buildBoardOrderIndex 跨场景与总览保持画板相对顺序稳定（#168）', () => {
  const boards = [makeBoard('a0'), makeBoard('a1'), makeBoard('b0'), makeBoard('b1')];
  const allBoards = new Map(boards.map(b => [b.id, b]));
  const order = buildBoardOrderIndex({ allBoards, sceneBoards: [boards[2], boards[3]] });

  const sortIds = ids => [...ids].sort((x, y) => order.get(x) - order.get(y));
  const orderInBWithParkedA = sortIds(['b0', 'b1', 'a0', 'a1']);
  const orderInAWithParkedB = sortIds(['a0', 'a1', 'b0', 'b1']);
  const orderInOverview = sortIds(['a0', 'a1', 'b0', 'b1']);

  assert.deepEqual(orderInBWithParkedA, ['a0', 'a1', 'b0', 'b1']);
  assert.deepEqual(orderInAWithParkedB, ['a0', 'a1', 'b0', 'b1']);
  assert.deepEqual(orderInOverview, ['a0', 'a1', 'b0', 'b1']);
});

test('[业务] live-pool：pauseLiveDisplays 切离画布标签时立刻释放后台停泊并暂停当前场景（#168）', () => {
  const sources = new Map([
    ['a0', { url: 'http://app.localhost/a0' }],
    ['b0', { url: 'http://app.localhost/b0' }],
    ['b1', { url: 'http://app.localhost/b1' }],
    ['b2', { url: 'http://app.localhost/b2' }],
  ]);
  const previous = new Map([
    ['a0', 'warm'],
    ['b0', 'live'],
    ['b1', 'warm'],
    ['b2', 'prefetch'],
  ]);
  const paused = pauseLiveDisplays({ previous, sceneBoardIds: new Set(['b0', 'b1', 'b2']), sources });
  assert.equal(paused.has('a0'), false, '后台场景停泊画板必须立即卸载释放');
  assert.equal(paused.has('b2'), false, 'prefetch 条目应移除');
  assert.equal(paused.get('b0'), 'snapshot');
  assert.equal(paused.get('b1'), 'snapshot');
});

test('[业务] live-pool：buildAllBoardSources 汇总全项目画板并透传主题与配置哈希（#168）', () => {
  const a0 = makeBoard('a0', '/a0', { theme: 'dark' });
  const b0 = makeBoard('b0', '/b0', { data: { identity: 'vip' } });
  const model = { boards: new Map([['a0', a0], ['b0', b0]]) };
  const runtime = {
    services: [{
      id: 'web',
      proxy: true,
      proxyOrigin: 'http://web.demo.localhost:47631',
      origin: 'http://127.0.0.1:3000',
      themeVia: 'query',
      themeParam: 'theme',
      configHash: 'svc-v1',
    }],
    identities: [{ id: 'vip', configHash: 'vip-v1' }],
  };

  const sources = buildAllBoardSources({ model, scene: { boards: [b0] }, runtime, previews: [] });
  assert.equal(sources.size, 2);
  assert.equal(sources.get('a0')?.themeParam, 'theme');
  assert.equal(sources.get('a0')?.themeValue, 'dark');
  assert.ok(sources.get('a0')?.url.includes('theme=dark'));
  assert.ok(sources.get('b0')?.configHash?.includes('vip-v1'));
});
