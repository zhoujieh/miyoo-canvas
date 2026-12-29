import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hasCookieNamed,
  hasNavigatedAwayFromLogin,
  hasSensitiveLoginPathParam,
  isLoginEligibleService,
  isValidLoggedInCookieName,
  isValidServiceLoginPath,
  isVisitorAuthCapableService,
  resolveServiceLoginUrl,
  SCHEMA_VERSION,
  validateDocument,
} from '../src/index.mjs';

test('[鉴权] service-login：loginPath 校验 → 仅放行站内相对路径', () => {
  for (const valid of ['/login', '/auth/signin?next=/home', '/#/login', '/sso/entry?redirect=%2Fdashboard']) {
    assert.equal(isValidServiceLoginPath(valid), true, `应放行合法路径: ${valid}`);
  }
  for (const invalid of [
    '',
    'login',
    'https://evil.example/login',
    'http://evil.example/login',
    '//evil.example/login',
    'javascript:alert(1)',
    '/login\\@evil.example',
    '/login with space',
    '/login\r\nSet-Cookie: a=b',
    '/login\0',
    '/' + 'a'.repeat(512),
  ]) {
    assert.equal(isValidServiceLoginPath(invalid), false, `应拒绝非法路径: ${JSON.stringify(invalid)}`);
  }
});

test('[鉴权] service-login：loggedInCookie 校验 → 拒绝保留前缀与非法字符', () => {
  for (const valid of ['SID', 'session_id', 'app-auth.token', 'JSESSIONID']) {
    assert.equal(isValidLoggedInCookieName(valid), true, `应放行合法 Cookie 名: ${valid}`);
  }
  for (const invalid of [
    '',
    'miyoo_review_session',
    'MIYOO_TOKEN',
    '__host-miyoo_sid',
    '__Host-miyoo_review_session_demo',
    '__secure-miyoo_auth',
    '__Secure-miyoo_x',
    'bad name',
    'bad;name',
    'bad=name',
    'a'.repeat(129),
  ]) {
    assert.equal(isValidLoggedInCookieName(invalid), false, `应拒绝非法或保留 Cookie 名: ${JSON.stringify(invalid)}`);
  }
});

test('[鉴权] service-login：profile.schema.json 校验 loginPath 与 loggedInCookie 格式', () => {
  const validProfile = {
    schema: SCHEMA_VERSION,
    id: 'demo-app',
    services: [{
      id: 'web',
      origin: 'http://127.0.0.1:3000',
      loginPath: '/login',
      loggedInCookie: 'app_sid',
    }],
  };
  assert.deepEqual(validateDocument('profile', validProfile), []);

  const badPath = structuredClone(validProfile);
  badPath.services[0].loginPath = '//evil.example/login';
  assert.ok(validateDocument('profile', badPath).length > 0);

  const badCookie = structuredClone(validProfile);
  badCookie.services[0].loggedInCookie = '__Host-miyoo_session';
  assert.ok(validateDocument('profile', badCookie).length > 0);
});

test('[鉴权] service-login：hasCookieNamed 仅返回布尔且不匹配空值', () => {
  assert.equal(hasCookieNamed('theme=dark; app_sid=secret-123; foo=bar', 'app_sid'), true);
  assert.equal(hasCookieNamed('app_sid=; theme=dark', 'app_sid'), false);
  assert.equal(hasCookieNamed('other_app_sid=secret', 'app_sid'), false);
  assert.equal(hasCookieNamed('', 'app_sid'), false);
  assert.equal(hasCookieNamed('miyoo_review_session=x', 'miyoo_review_session'), false);
});

test('[隔离] service-login：scenario-only、defaultIdentity、static 与禁用代理强制无登录入口', () => {
  assert.equal(isLoginEligibleService({
    id: 'web',
    proxy: true,
    proxyOrigin: 'https://p--web--demo.canvas.example.com',
    loginPath: '/login',
    credentialMode: 'visitor-login',
  }), true);
  assert.equal(isLoginEligibleService({
    id: 'web',
    proxy: true,
    proxyOrigin: 'https://p--web--demo.canvas.example.com',
    loginPath: '/login',
    credentialMode: 'scenario-only',
  }), false);
  assert.equal(isLoginEligibleService({
    id: 'web',
    proxy: true,
    proxyOrigin: 'https://p--web--demo.canvas.example.com',
    loginPath: '/login',
    credentialMode: 'none',
    defaultIdentity: 'tester',
  }), false);
  assert.equal(isLoginEligibleService({
    id: 'docs',
    upstreamType: 'static',
    proxy: true,
    proxyOrigin: 'https://p--docs--demo.canvas.example.com',
    loginPath: '/login',
    credentialMode: 'none',
  }), false);
  assert.equal(isLoginEligibleService({
    id: 'web',
    proxy: false,
    proxyOrigin: null,
    loginPath: '/login',
  }), false);
  assert.equal(resolveServiceLoginUrl({
    id: 'web',
    proxy: true,
    proxyOrigin: 'https://p--web--demo.canvas.example.com',
    loginPath: '/auth/login?from=canvas',
  }), 'https://p--web--demo.canvas.example.com/auth/login?from=canvas');
  assert.equal(resolveServiceLoginUrl({
    id: 'web',
    proxy: true,
    proxyOrigin: 'https://p--web--demo.canvas.example.com',
    loginPath: '//evil.example/login',
  }), null);
});

test('[业务] service-login：hasNavigatedAwayFromLogin 过滤同页抖动并识别真实跳离', () => {
  assert.equal(hasNavigatedAwayFromLogin('/login', '/login'), false);
  assert.equal(hasNavigatedAwayFromLogin('/login', '/login?captcha=1&t=123'), false);
  assert.equal(hasNavigatedAwayFromLogin('/login', '/login#sms'), false);
  assert.equal(hasNavigatedAwayFromLogin('/login', '/__miyoo/auth-state'), false);
  assert.equal(hasNavigatedAwayFromLogin('/login', '/home'), true);
  assert.equal(hasNavigatedAwayFromLogin('/login', '/dashboard?tab=1'), true);
  assert.equal(hasNavigatedAwayFromLogin('/#/login', '/#/login?step=captcha'), false);
  assert.equal(hasNavigatedAwayFromLogin('/#/login', '/#/home'), true);
});

test('[隔离] service-login：isVisitorAuthCapableService 不要求 loginPath 并拦 static/scenario-only/defaultIdentity/直连', () => {
  assert.equal(isVisitorAuthCapableService({ id: 'web', proxy: true }), true);
  assert.equal(isVisitorAuthCapableService({ id: 'web', proxy: true, loginPath: '/login' }), true);
  assert.equal(isVisitorAuthCapableService({ id: 'web', proxy: false }), false);
  assert.equal(isVisitorAuthCapableService({ id: 'docs', upstreamType: 'static' }), false);
  assert.equal(isVisitorAuthCapableService({ id: 'locked', credentialMode: 'scenario-only' }), false);
  assert.equal(isVisitorAuthCapableService({ id: 'seeded', defaultIdentity: 'tester' }), false);
  assert.equal(isVisitorAuthCapableService({ id: 'blank-default', defaultIdentity: '   ' }), true);
  assert.equal(isVisitorAuthCapableService(null), false);
  assert.equal(isVisitorAuthCapableService('web'), false);
  assert.equal(
    isLoginEligibleService({ id: 'web', proxy: true, loginPath: '/login' }),
    isVisitorAuthCapableService({ id: 'web', proxy: true, loginPath: '/login' }) && isValidServiceLoginPath('/login'),
  );
  assert.equal(isLoginEligibleService({ id: 'web', proxy: true }), false);
});

test('[鉴权] service-login：hasSensitiveLoginPathParam 拦截 URL 编码、双编码与 hash 片段敏感参数且放行正常路由名', () => {
  for (const bad of [
    '/login?token=x',
    '/login?%74oken=x',
    '/login?access%5Ftoken=x',
    '/login?access%255Ftoken=x',
    '/cb#access_token=x',
    '/cb#state=1&token=x',
    '/static/index.html#/login?auth=1',
    '/static/index.html#/login?token=x',
    '/login?jsessionid=1',
    '/login?SID=abc',
  ]) {
    assert.equal(hasSensitiveLoginPathParam(bad), true, `应拦截敏感参数: ${bad}`);
  }
  for (const good of [
    '/login',
    '/#/login',
    '/auth/signin?next=/home',
    '/static/index.html#/password_login?from=canvas',
    '/login#sms',
  ]) {
    assert.equal(hasSensitiveLoginPathParam(good), false, `应放行合法路径: ${good}`);
  }
});
