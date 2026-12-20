import test from 'node:test';
import assert from 'node:assert/strict';
import {
  boardNeedsIsolatedSubdomain,
  boardSubdomainLabel,
  buildBoardProxyOrigin,
  flatBoardSubdomainLabel,
  flatServiceSubdomainLabel,
  isBoardSubdomainLabel,
  isFlatBoardSubdomainLabel,
  parseFlatServiceSubdomainLabel,
} from '../src/board-subdomain.mjs';

test('[代理] boardSubdomainLabel 生成合法且无碰撞的 b-- 前缀子域标签', () => {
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

test('[鉴权] buildBoardProxyOrigin 仅对合法基础代理 origin 拼接画板子域', () => {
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

test('[代理] boardNeedsIsolatedSubdomain 未配置身份和模拟方案时返回 false', () => {
  assert.equal(boardNeedsIsolatedSubdomain({ id: 'home' }), false);
  assert.equal(boardNeedsIsolatedSubdomain({ id: 'home', data: { note: '仅备注', mode: 'mock' } }), false);
  assert.equal(boardNeedsIsolatedSubdomain({ id: 'home', data: { identity: 'vip' } }), true);
  assert.equal(boardNeedsIsolatedSubdomain({ id: 'home', data: { mock: 'empty-cart' } }), true);
});

test('[隔离] 单层扁平服务子域 p--<service>--<slug> 双向可逆且严格满足 63 字符边界与保留名隔离', () => {
  const label = flatServiceSubdomainLabel('shop-web', 'demo-app');
  assert.equal(label, 'p--shop-web--demo-app');
  assert.deepEqual(parseFlatServiceSubdomainLabel(label), { serviceId: 'shop-web', slug: 'demo-app' });

  // 最大合法边界：service 30 字符 + slug 24 字符 => p--(3)+30+--(2)+24 = 59 <= 63
  const maxService = 'a' + '-b'.repeat(14) + 'c';
  const maxSlug = 'x' + '-y'.repeat(11) + 'z';
  assert.equal(maxService.length, 30);
  assert.equal(maxSlug.length, 24);
  const maxLabel = flatServiceSubdomainLabel(maxService, maxSlug);
  assert.ok(maxLabel && maxLabel.length === 59 && maxLabel.length <= 63);
  assert.deepEqual(parseFlatServiceSubdomainLabel(maxLabel), { serviceId: maxService, slug: maxSlug });

  // 超长、含双连字符、保留服务名、xn- 与非法标签一律拒绝
  assert.equal(flatServiceSubdomainLabel('a'.repeat(31), 'demo'), null);
  assert.equal(flatServiceSubdomainLabel('web', 'a'.repeat(25)), null);
  assert.equal(flatServiceSubdomainLabel('web--1', 'demo'), null);
  assert.equal(flatServiceSubdomainLabel('www', 'demo'), null);
  assert.equal(flatServiceSubdomainLabel('xn-bad', 'demo'), null);
  assert.equal(parseFlatServiceSubdomainLabel('www'), null);
  assert.equal(parseFlatServiceSubdomainLabel('docs'), null);
  assert.equal(parseFlatServiceSubdomainLabel('b--0123456789ab'), null);
  assert.equal(parseFlatServiceSubdomainLabel('p--web--demo--extra'), null);
  assert.equal(parseFlatServiceSubdomainLabel('p--' + 'a'.repeat(31) + '--' + 'b'.repeat(30)), null);
});

test('[代理] 单层扁平画板子域 b--<hash12> 确定映射，buildBoardProxyOrigin 自动保持单层通配符形态', () => {
  const flatA = flatBoardSubdomainLabel('shop-web', 'demo', 'home-vip');
  const flatA2 = flatBoardSubdomainLabel('shop-web', 'demo', 'home-vip');
  const flatB = flatBoardSubdomainLabel('shop-web', 'demo', 'home-guest');
  const flatOtherProject = flatBoardSubdomainLabel('shop-web', 'other', 'home-vip');
  assert.equal(flatA, flatA2);
  assert.equal(isFlatBoardSubdomainLabel(flatA), true);
  assert.match(flatA, /^b--[0-9a-f]{12}$/);
  assert.notEqual(flatA, flatB);
  assert.notEqual(flatA, flatOtherProject);

  // 公网单层服务代理 origin -> 替换为单层画板隔离代理 origin（仅 1 级子域，适配 *.example.com）
  assert.equal(
    buildBoardProxyOrigin('https://p--shop-web--demo.canvas.example.com', 'home-vip'),
    `https://${flatA}.canvas.example.com`,
  );
  assert.equal(
    buildBoardProxyOrigin('https://p--shop-web--demo.canvas.example.com:8443', 'home-vip'),
    `https://${flatA}.canvas.example.com:8443`,
  );
  assert.equal(isFlatBoardSubdomainLabel('b--home-vip'), false);
});
