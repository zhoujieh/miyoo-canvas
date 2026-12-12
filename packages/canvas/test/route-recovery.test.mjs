import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesSnapshot, rememberPage, resumePage, trustedRoute } from '../src/board/route-recovery.mjs';

const origin = 'http://app--demo.miyoo.localhost:45210';
const source = { bridgeOrigin: origin, url: origin + '/home' };
const state = route => ({ route, url: origin + route, scrollX: 0, scrollY: 340 });
const app = { ...source, container: { kind: 'app' } };

test('只接受页面桥当前同源、无凭据且 URL 完全一致的路由', () => {
  const detail = '/detail?item=42#tab';
  assert.equal(trustedRoute(source, state(detail)), origin + detail);
  for (const path of ['//other.invalid/', '/%2Fother', '/\\other', '/%5cother', '/bad%ff', '/a/../b',
    '/api/write', '/__miyoo/bridge.js', '/?access_token=x', '/#session=x', '/?%74oken=x', '/?code=x']) {
    assert.equal(trustedRoute(source, state(path)), null, path);
  }
  for (const patch of [{ sandboxed: true }, { loadFailed: true }, { url: origin + '/elsewhere' },
    { url: 'https://other.invalid/detail' }, { url: 'http://user@' + origin.slice(7) + detail }]) {
    assert.equal(trustedRoute(source, { ...state(detail), ...patch }), null);
  }
  assert.equal(trustedRoute({ ...source, bridgeOrigin: null }, state(detail)), null);
});

test('入口、同层详情、返回与栈层更换分别处理，失效地址清除旧恢复记录', () => {
  const entry = state('/home?client_type=ios');
  const first = rememberPage(app, source.url, entry);
  assert.equal(resumePage(first, source.url), null);
  const detail = rememberPage(app, source.url, state(entry.route + '#detail'), first);
  assert.equal(resumePage(detail, source.url).href, entry.url + '#detail');
  assert.equal(resumePage(detail, origin + '/other'), null);
  assert.equal(resumePage(rememberPage(app, source.url, entry, detail), source.url), null);
  const invalid = rememberPage(app, source.url, state('//other.invalid'), detail);
  assert.equal(resumePage(invalid, source.url), null);
  assert.equal(matchesSnapshot(source, source.url, invalid), false);
});

test('入口快照不用于详情、其他层或没有相同设备上下文的 App', () => {
  assert.equal(matchesSnapshot(source, source.url), true);
  assert.equal(matchesSnapshot(source, source.url, { entry: source.url, href: source.url }), true);
  assert.equal(matchesSnapshot(source, source.url, { entry: source.url, href: source.url + '#detail' }), false);
  assert.equal(matchesSnapshot(source, origin + '/next'), false);
  assert.equal(matchesSnapshot({ ...app, bridgeOrigin: null }, source.url), false);
  const first = rememberPage(app, source.url, state('/home?client_type=ios'));
  assert.equal(matchesSnapshot(app, source.url, first), true);
  assert.equal(matchesSnapshot(app, source.url, rememberPage(app, source.url, state('/home?item=42'), first)), false);
});
