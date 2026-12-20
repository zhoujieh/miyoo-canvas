import assert from 'node:assert/strict';
import test from 'node:test';
import { liveSource } from '../../src/board/live-budget.mjs';
import { scenarioBadges } from '../../src/board/board-status.mjs';
import { planPropertyRestore } from '../../src/canvas/property-history.mjs';

const services = new Map([
  ['shop-web', {
    id: 'shop-web',
    proxy: true,
    proxyOrigin: 'http://shop-web.demo.miyoo.localhost:47632',
    configHash: 'svc-hash-1',
  }],
]);

const previews = [
  {
    previewId: 'wt-1',
    serviceId: 'shop-web',
    proxyOrigin: 'http://wt-1.shop-web.demo.miyoo.localhost:47632',
    expiresAt: Date.now() + 60_000,
  },
];

const scenarios = {
  identities: [
    { id: 'normal', name: '普通用户', isDefault: true, configured: true, configHash: 'id-normal-1' },
    { id: 'vip', name: 'VIP 会员', isDefault: false, configured: true, configHash: 'id-vip-1' },
    { id: 'guest', name: '未登录', isDefault: false, configured: false },
  ],
  mocks: [
    { id: 'empty-cart', name: '空购物车', configHash: 'mock-cart-1' },
  ],
};

test('[代理] liveSource 未配置身份和模拟方案时保持既有服务域名，绑定后自动切画板级子域并纳入 configHash', () => {
  const plain = liveSource(
    { id: 'home', theme: 'light', source: { kind: 'url', service: 'shop-web', path: '/' } },
    services,
    previews,
    scenarios,
  );
  assert.equal(plain.url, 'http://shop-web.demo.miyoo.localhost:47632/');
  assert.equal(plain.bridgeOrigin, 'http://shop-web.demo.miyoo.localhost:47632');
  assert.equal(plain.configHash, 'svc-hash-1');

  const vipBoard = liveSource(
    { id: 'home-vip', theme: 'light', source: { kind: 'url', service: 'shop-web', path: '/cart' }, data: { identity: 'vip', mock: 'empty-cart' } },
    services,
    previews,
    scenarios,
  );
  assert.equal(vipBoard.url, 'http://b--home-vip.shop-web.demo.miyoo.localhost:47632/cart');
  assert.equal(vipBoard.bridgeOrigin, 'http://b--home-vip.shop-web.demo.miyoo.localhost:47632');
  assert.equal(vipBoard.identityId, 'vip');
  assert.equal(vipBoard.mockId, 'empty-cart');

  // 凭据或模拟方案内容更新时 configHash 变化以触发画板热重载
  const vipUpdated = liveSource(
    { id: 'home-vip', theme: 'light', source: { kind: 'url', service: 'shop-web', path: '/cart' }, data: { identity: 'vip', mock: 'empty-cart' } },
    services,
    previews,
    { ...scenarios, mocks: [{ id: 'empty-cart', name: '空购物车', configHash: 'mock-cart-2' }] },
  );
  assert.notEqual(vipUpdated.configHash, vipBoard.configHash);

  // 带子工作树预览时叠加 b--<boardId>.<previewId>.<service>
  const previewVip = liveSource(
    { id: 'home-vip', 'x-preview': 'wt-1', theme: 'light', source: { kind: 'url', service: 'shop-web', path: '/' }, data: { identity: 'vip' } },
    services,
    previews,
    scenarios,
  );
  assert.equal(previewVip.url, 'http://b--home-vip.wt-1.shop-web.demo.miyoo.localhost:47632/');
});

test('[业务] scenarioBadges 仅对非默认身份与模拟方案展示明确角标，普通/默认画板零干扰', () => {
  assert.deepEqual(scenarioBadges({ id: 'home' }, scenarios), []);
  assert.deepEqual(scenarioBadges({ id: 'home', data: { identity: 'normal' } }, scenarios), []);

  const vipOnly = scenarioBadges({ id: 'home-vip', data: { identity: 'vip' } }, scenarios);
  assert.equal(vipOnly.length, 1);
  assert.equal(vipOnly[0].kind, 'identity');
  assert.equal(vipOnly[0].text, 'VIP 会员');
  assert.equal(vipOnly[0].missing, false);

  const mockAndGuest = scenarioBadges({ id: 'home-guest', data: { identity: 'guest', mock: 'empty-cart' } }, scenarios);
  assert.deepEqual(mockAndGuest.map(b => [b.kind, b.text]), [
    ['identity', '未登录'],
    ['mock', '模拟'],
  ]);
  assert.match(mockAndGuest[0].title, /未配置本机凭据/);
  assert.match(mockAndGuest[1].title, /空购物车/);

  const missingMock = scenarioBadges({ id: 'home-miss', data: { mock: 'deleted-mock' } }, scenarios);
  assert.equal(missingMock[0].text, '模拟');
  assert.equal(missingMock[0].missing, true);

  const legacyMock = scenarioBadges({ id: 'home-legacy', data: { mode: 'mock' } }, scenarios);
  assert.equal(legacyMock.length, 1);
  assert.equal(legacyMock[0].text, '模拟');
});

test('[撤销] planPropertyRestore 正确撤销与重做画板 data.identity / data.mock 变更', () => {
  const data = {
    canvas: {
      scenes: [{ id: 'home', title: '首页', data: { identity: 'vip', mock: 'empty-cart' } }],
    },
  };
  const entry = {
    target: { scene: 'home' },
    before: { data: { identity: 'vip' } },
    after: { data: { identity: 'vip', mock: 'empty-cart' } },
  };
  const undoPlan = planPropertyRestore(entry, data, false);
  assert.equal(undoPlan.ok, true);
  assert.deepEqual(undoPlan.canvasBody, {
    scene: 'home',
    changes: { data: { mock: null } },
  });
});
