import test from 'node:test';
import assert from 'node:assert/strict';
import {
  boardNeedsIsolatedSubdomain,
  boardSubdomainLabel,
  buildBoardProxyOrigin,
  isBoardSubdomainLabel,
} from '../src/board-subdomain.mjs';

test('boardSubdomainLabel 生成合法且无碰撞的 b-- 前缀子域标签', () => {
  assert.equal(boardSubdomainLabel('home'), 'b--home');
  assert.equal(boardSubdomainLabel('cart-empty'), 'b--cart-empty');
  assert.equal(isBoardSubdomainLabel('b--home'), true);
  assert.equal(isBoardSubdomainLabel('b--cart-empty'), true);
  assert.equal(isBoardSubdomainLabel('a--home'), false);
  assert.equal(isBoardSubdomainLabel('xn--bad'), false);

  const underscored = boardSubdomainLabel('foo_bar');
  const dashed = boardSubdomainLabel('foo-bar');
  assert.notEqual(underscored, dashed);
  assert.match(underscored, /^b--foo-bar--[0-9a-f]{10}$/);
  assert.equal(isBoardSubdomainLabel(underscored), true);

  const longId = 'a' + '-segment'.repeat(8).slice(0, 62);
  const longLabel = boardSubdomainLabel(longId);
  assert.ok(longLabel && longLabel.length <= 63);
  assert.equal(isBoardSubdomainLabel(longLabel), true);
});

test('buildBoardProxyOrigin 仅对合法基础代理 origin 拼接画板子域', () => {
  assert.equal(
    buildBoardProxyOrigin('http://shop-web.demo.miyoo.localhost:47631', 'home-vip'),
    'http://b--home-vip.shop-web.demo.miyoo.localhost:47631',
  );
  assert.equal(
    buildBoardProxyOrigin('http://wt-1.shop-web.demo.miyoo.localhost:47631', 'home-vip'),
    'http://b--home-vip.wt-1.shop-web.demo.miyoo.localhost:47631',
  );
  assert.equal(buildBoardProxyOrigin('http://shop-web.demo.miyoo.localhost:47631/path', 'home'), null);
  assert.equal(buildBoardProxyOrigin('not-a-url', 'home'), null);
});

test('boardNeedsIsolatedSubdomain 未配置身份和模拟方案时返回 false', () => {
  assert.equal(boardNeedsIsolatedSubdomain({ id: 'home' }), false);
  assert.equal(boardNeedsIsolatedSubdomain({ id: 'home', data: { note: '仅备注', mode: 'mock' } }), false);
  assert.equal(boardNeedsIsolatedSubdomain({ id: 'home', data: { identity: 'vip' } }), true);
  assert.equal(boardNeedsIsolatedSubdomain({ id: 'home', data: { mock: 'empty-cart' } }), true);
});
