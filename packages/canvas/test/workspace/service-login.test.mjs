import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectServiceBoardIds,
  emitBoardAuthRequired,
  getLoginableServices,
  hasSeenLoginGuide,
  markLoginGuideSeen,
  shouldAutoCloseLogin,
  shouldTriggerLoginGuide,
  subscribeBoardAuthRequired,
} from '../../src/workspace/service-login-model.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => map.set(key, String(val)),
  };
}

test('[隔离] service-login-model：getLoginableServices 排除 scenario-only、直连与非法路径', () => {
  const services = [
    { id: 'ok', proxy: true, proxyOrigin: 'https://p--ok--demo.example.com', loginPath: '/login', hasLoggedInCookieCheck: true },
    { id: 'locked', proxy: true, proxyOrigin: 'https://p--locked--demo.example.com', loginPath: '/login', credentialMode: 'scenario-only' },
    { id: 'direct', proxy: false, proxyOrigin: null, loginPath: '/login' },
    { id: 'no-path', proxy: true, proxyOrigin: 'https://p--no--demo.example.com' },
    { id: 'bad-path', proxy: true, proxyOrigin: 'https://p--bad--demo.example.com', loginPath: '//evil.example/login' },
  ];
  assert.deepEqual(getLoginableServices(services).map(s => s.id), ['ok']);
});

test('[业务] service-login-model：聚光灯首次引导按 scope + serviceId 去重并在未登录或 401 时触发', () => {
  const storage = createMemoryStorage();
  const service = { id: 'web', proxy: true, proxyOrigin: 'https://p--web--demo.example.com', loginPath: '/login' };

  assert.equal(shouldTriggerLoginGuide({ service, authState: { hasLoginCookie: true, saw401: false }, seen: false }), false);
  assert.equal(shouldTriggerLoginGuide({ service, authState: { hasLoginCookie: null, saw401: false }, seen: false }), false);
  assert.equal(shouldTriggerLoginGuide({ service, authState: { hasLoginCookie: false, saw401: false }, seen: false }), true);
  assert.equal(shouldTriggerLoginGuide({ service, authState: { hasLoginCookie: null, saw401: true }, seen: false }), true);

  assert.equal(hasSeenLoginGuide(storage, 'scope-a', 'web'), false);
  markLoginGuideSeen(storage, 'scope-a', 'web');
  assert.equal(hasSeenLoginGuide(storage, 'scope-a', 'web'), true);
  assert.equal(hasSeenLoginGuide(storage, 'scope-b', 'web'), false);
  assert.equal(hasSeenLoginGuide(storage, 'scope-a', 'other'), false);
  assert.equal(shouldTriggerLoginGuide({ service, authState: { hasLoginCookie: false, saw401: true }, seen: true }), false);
});

test('[鉴权] service-login-model：防验证码误触发提前关窗，仅在 Cookie 命中或真正跳离时完成', () => {
  const withCookieCheck = { id: 'web', loginPath: '/login', hasLoggedInCookieCheck: true };
  // 验证码拉图/滑块产生临时 Cookie 或页面内跳转但未种下目标 Cookie -> 绝不关窗。
  assert.equal(shouldAutoCloseLogin({
    service: withCookieCheck,
    initialLoginPath: '/login',
    currentRoute: '/captcha-step',
    hasLoginCookie: false,
    previousHasLoginCookie: false,
  }), false);
  // 真正拿到 loggedInCookie（false/null -> true）-> 自动关窗。
  assert.equal(shouldAutoCloseLogin({
    service: withCookieCheck,
    initialLoginPath: '/login',
    currentRoute: '/login',
    hasLoginCookie: true,
    previousHasLoginCookie: false,
  }), true);
  assert.equal(shouldAutoCloseLogin({
    service: withCookieCheck,
    initialLoginPath: '/login',
    currentRoute: '/login',
    hasLoginCookie: true,
    previousHasLoginCookie: true,
  }), false);

  const routeOnly = { id: 'web', loginPath: '/login', hasLoggedInCookieCheck: false };
  // 同页 query/hash 抖动不触发关窗。
  assert.equal(shouldAutoCloseLogin({ service: routeOnly, initialLoginPath: '/login', currentRoute: '/login?captcha=ok', hasLoginCookie: null }), false);
  assert.equal(shouldAutoCloseLogin({ service: routeOnly, initialLoginPath: '/login', currentRoute: '/login#sms', hasLoginCookie: null }), false);
  // 真正跳离登录路径 -> 自动关窗。
  assert.equal(shouldAutoCloseLogin({ service: routeOnly, initialLoginPath: '/login', currentRoute: '/home', hasLoginCookie: null }), true);
  assert.equal(shouldAutoCloseLogin({ service: { id: 'spa', loginPath: '/#/login', hasLoggedInCookieCheck: false }, initialLoginPath: '/#/login', currentRoute: '/#/dashboard', hasLoginCookie: null }), true);
});

test('[隔离] service-login-model：登录后仅收集目标服务画板并正确派发 401 事件', () => {
  const boards = new Map([
    ['b1', { id: 'b1', source: { kind: 'url', service: 'app' } }],
    ['b2', { id: 'b2', source: { kind: 'url', service: 'other' } }],
    ['b3', { id: 'b3', source: { kind: 'image', src: 'a.png' } }],
    ['b4', { id: 'b4', source: { kind: 'url', service: 'app' } }],
  ]);
  assert.deepEqual(collectServiceBoardIds(boards, 'app'), ['b1', 'b4']);

  const bridges = {};
  const received = [];
  const off = subscribeBoardAuthRequired(bridges, id => received.push(id));
  emitBoardAuthRequired(bridges, 'b1');
  off();
  emitBoardAuthRequired(bridges, 'b4');
  assert.deepEqual(received, ['b1']);
});
