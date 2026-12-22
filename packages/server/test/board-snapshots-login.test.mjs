import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boardSnapshot, createBoardSnapshots } from '../src/board-snapshots.mjs';
import { proxyRuntime } from '../src/proxy.mjs';

const host = 'miyoo.localhost:47631';
const origin = 'http://' + host;
const request = { method: 'POST', headers: { origin, 'sec-fetch-site': 'same-origin' } };
const loginService = { id: 'shop', origin: 'http://localhost:3000', loginPath: '/login', loggedInCookie: 'sid' };
const board = (id, service, data) => ({ id, device: { w: 360, h: 640 }, source: { kind: 'url', service, path: '/' }, ...(data && { data }) });
const data = {
  canvas: { scenes: [
    board('plain', 'shop'),
    board('with-identity', 'shop', { identity: 'alice' }),
    board('with-mock', 'shop', { mock: 'empty-cart' }),
    board('legacy-mock', 'shop', { mode: 'mock' }),
    board('blank-scenario', 'shop', { identity: '  ', mock: '' }),
    board('open', 'open'),
    board('no-cookie-check', 'weak'),
    board('default-identity', 'seeded'),
    board('direct-url', undefined),
  ] },
  routing: proxyRuntime({ id: 'test', services: [
    loginService,
    { id: 'open', origin: 'http://localhost:3001' },
    { id: 'weak', origin: 'http://localhost:3002', loginPath: '/login' },
    { id: 'seeded', origin: 'http://localhost:3003', loginPath: '/login', loggedInCookie: 'sid', defaultIdentity: 'alice' },
  ] }, host),
  etags: { canvas: 'v1' },
  layout: { nodes: {} },
  devices: {},
};
const endpoint = (id, query = '') => new URL('/api/board-snapshot?id=' + id + query, origin);

test('[代理] board-snapshot：需登录服务的无身份画板 → 204 不渲染，invalidate/cached 保持原语义', async () => {
  let renders = 0;
  const snapshots = createBoardSnapshots({ render: async () => Buffer.from(String(++renders)) });
  const get = (id, query) => boardSnapshot(request, endpoint(id, query), origin, () => data, snapshots);
  try {
    for (const id of ['plain', 'blank-scenario', 'no-cookie-check']) {
      assert.equal((await get(id)).status, 204, id);
      assert.equal((await get(id, '&refresh=1')).status, 204, id);
      assert.equal((await get(id, '&cached=1')).status, 204, id);
      assert.equal((await get(id, '&invalidate=1')).status, 204, id);
    }
    assert.equal(renders, 0, '需登录且无场景身份时不得启动渲染');
  } finally {
    await snapshots.close();
  }
});

test('[代理] board-snapshot：绑定身份/模拟方案、免登录或无登录判据的画板 → 照常渲染', async () => {
  let renders = 0;
  const snapshots = createBoardSnapshots({ render: async () => Buffer.from(String(++renders)) });
  const get = (id, query) => boardSnapshot(request, endpoint(id, query), origin, () => data, snapshots);
  try {
    for (const id of ['with-identity', 'with-mock', 'legacy-mock', 'open', 'default-identity']) {
      const reply = await get(id);
      assert.equal(reply.status, 200, id);
      assert.equal(reply.headers['Content-Type'], 'image/webp');
    }
    assert.equal(renders, 5);
    assert.equal((await get('with-identity', '&cached=1')).status, 200, '已缓存的身份画板可预读');
    assert.equal((await get('direct-url')).status, 404, '无服务的直链画板维持原有 404');
  } finally {
    await snapshots.close();
  }
});
