import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { boardSnapshot, createBoardSnapshots } from '../board-snapshots.mjs';
import { proxyRuntime } from '../proxy.mjs';
import { start } from '../server.mjs';

const host = 'miyoo.localhost:47631';
const origin = 'http://' + host;
const request = { method: 'POST', headers: { origin, 'sec-fetch-site': 'same-origin' } };
const data = {
  canvas: { scenes: [
    { id: 'demo', theme: 'dark', device: { w: 360, h: 640 }, source: { kind: 'url', service: 'site', path: '/order' } },
    { id: 'image', source: { kind: 'image', src: 'assets/board.svg' } },
  ] },
  routing: proxyRuntime({ id: 'test', services: [{ id: 'site', origin: 'http://localhost:3000',
    themeVia: 'query', themeParam: 'mode' }] }, host),
  etags: { canvas: 'v1' },
  layout: { nodes: { demo: { w: 380 } } },
  devices: {},
};
const endpoint = (id, query = '') => new URL('/api/board-snapshot?id=' + id + query, origin);

test('快照请求需要画布同源 POST，且只接受当前项目的 URL 画板', async () => {
  const load = async () => { throw new Error('未通过准入不应读取项目'); };
  const fail = (request, status) => boardSnapshot(request, endpoint('demo'), origin, load)
    .then(reply => assert.equal(reply.status, status));
  await fail({ method: 'GET', headers: request.headers }, 405);
  await fail({ method: 'POST', headers: {} }, 403);
  await fail({ method: 'POST', headers: { origin: 'http://site--test.' + host } }, 403);
  await fail({ ...request, headers: { origin, 'sec-fetch-site': 'same-site' } }, 403);
  for (const id of ['unknown', 'image']) {
    assert.equal((await boardSnapshot(request, endpoint(id), origin, () => data)).status, 404);
  }
});

test('快照使用配置的来源、尺寸和主题，合并并发并按版本和重试更新缓存', async () => {
  let calls = 0;
  const captured = [];
  const snapshots = createBoardSnapshots({ render: async input => {
    captured.push(input);
    return Buffer.from(String(++calls));
  } });
  const get = (query, version = 'v1') => boardSnapshot(request, endpoint('demo', query), origin,
    () => ({ ...data, etags: { canvas: version } }), snapshots);
  try {
    assert.equal((await get('&cached=1')).status, 204);
    assert.equal(calls, 0, '方向预读未命中时不渲染');
    const replies = await Promise.all([get('&url=http://example.com/'), get(''), get('')]);
    assert.deepEqual(replies.map(({ status, body }) => [status, body.toString()]), [[200, '1'], [200, '1'], [200, '1']]);
    assert.deepEqual(captured, [{ url: 'http://site--test.' + host + '/order?mode=dark', width: 380,
      height: 640, theme: 'dark', themeVia: 'query' }]);
    assert.equal((await get('&cached=1')).body.toString(), '1');
    assert.equal((await get('&cached=1', 'v2')).status, 204);
    assert.equal((await get('')).body.toString(), '1');
    assert.equal((await get('', 'v2')).body.toString(), '2');
    assert.equal((await get('&refresh=1')).body.toString(), '3');
  } finally {
    await snapshots.close();
  }
});

test('代理 Host 无法调用画布快照接口', async () => {
  const app = await start({ port: 0 });
  try {
    const proxy = app.origin.replace('miyoo.localhost', 'site--test.miyoo.localhost');
    const response = await fetch(proxy + '/api/board-snapshot?id=demo', { method: 'POST', headers: { Origin: app.origin } });
    assert.equal(response.status, 421);
  } finally {
    await app.close();
  }
});

test('过期快照立即返回旧图，同键后台刷新只渲染一次', async () => {
  let calls = 0, finishRefresh;
  const cache = createBoardSnapshots({ lifetime: 0, render: () => {
    calls++;
    return calls === 1 ? Promise.resolve(Buffer.from('旧图')) : new Promise(resolve => { finishRefresh = resolve; });
  } });
  try {
    assert.equal((await cache.get('board', {})).toString(), '旧图');
    assert.deepEqual((await Promise.all([cache.get('board', {}), cache.get('board', {})])).map(String), ['旧图', '旧图']);
    assert.equal(calls, 2);
    const refreshed = cache.get('board', {}, true);
    finishRefresh(Buffer.from('新图'));
    assert.equal((await refreshed).toString(), '新图');
  } finally {
    finishRefresh?.(Buffer.from('新图'));
    await cache.close();
  }
});

test('App 入口快照使用全屏设备和已登记服务，配置不同不能命中同一个缓存', async () => {
  const renders = [];
  const snapshots = createBoardSnapshots({ render: async input => {
    renders.push(input);
    return Buffer.from('image');
  } });
  const get = (version, query = '') => boardSnapshot(request, endpoint('demo', query), origin, () => ({
    ...data,
    canvas: { scenes: [{ ...data.canvas.scenes[0], device: 'iphone-14' }] },
    layout: {},
    routing: proxyRuntime({ id: 'test', services: [{ id: 'site', origin: 'http://localhost:3000',
      container: { kind: 'app', defaults: { version }, query: { version: '${version}' } } }] }, host),
  }), snapshots);
  try {
    assert.equal((await get('1', '&url=http://example.com/&route=/elsewhere')).status, 200);
    assert.deepEqual(renders[0], {
      url: 'http://site--test.' + host + '/order', width: 390, height: 844, theme: 'dark', themeVia: null,
      app: { id: 'demo', origin, bridgeOrigin: 'http://site--test.' + host, params: ['version'] },
    });
    assert.equal((await get('1', '&cached=1')).status, 200);
    assert.equal((await get('2', '&cached=1')).status, 204);
    assert.equal((await get('1', '&invalidate=1')).status, 204);
    assert.equal((await get('1', '&cached=1')).status, 204);
    assert.equal(renders.length, 1);
  } finally {
    await snapshots.close();
  }
});

test('普通设备画板快照同样使用完整设备屏幕尺寸，不扣除安全区高度', async () => {
  const renders = [];
  const snapshots = createBoardSnapshots({ render: async input => {
    renders.push(input);
    return Buffer.from('image');
  } });
  try {
    const reply = await boardSnapshot(request, endpoint('demo'), origin, () => ({
      ...data,
      canvas: { scenes: [{ ...data.canvas.scenes[0], device: 'iphone-14' }] },
      layout: {},
    }), snapshots);
    assert.equal(reply.status, 200);
    assert.deepEqual(renders[0], {
      url: 'http://site--test.' + host + '/order?mode=dark',
      width: 390,
      height: 844,
      theme: 'dark',
      themeVia: 'query',
    });
  } finally {
    await snapshots.close();
  }
});

test('默认快照缓存不因超过 60 秒而静默在后台重加载，仅显式刷新时重渲染', async () => {
  let calls = 0;
  const cache = createBoardSnapshots({ render: async () => Buffer.from(String(++calls)) });
  mock.timers.enable({ apis: ['Date'] });
  try {
    assert.equal((await cache.get('board', {})).toString(), '1');
    mock.timers.tick(120_000);
    assert.equal((await cache.get('board', {})).toString(), '1');
    assert.equal(calls, 1);
    assert.equal((await cache.get('board', {}, true)).toString(), '2');
    assert.equal(calls, 2);
  } finally {
    mock.timers.reset();
    await cache.close();
  }
});
