import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLayerRecovery, matchesSnapshot, rememberPage, resumePage, trustedRoute } from '../../src/board/route-recovery.mjs';

const origin = 'http://app.demo.miyoo.localhost:45210';
const source = { bridgeOrigin: origin, url: origin + '/home' };
const state = route => ({ route, url: origin + route, scrollX: 0, scrollY: 340 });
const app = { ...source, container: { kind: 'app' } };

test('[鉴权] 只接受页面桥当前同源、无凭据且 URL 完全一致的路由', () => {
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

test('[业务] 入口、同层详情、返回与栈层更换分别处理，失效地址清除旧恢复记录', () => {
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

test('[业务] 入口快照不用于详情、其他层或没有相同设备上下文的 App', () => {
  assert.equal(matchesSnapshot(source, source.url), true);
  assert.equal(matchesSnapshot(source, source.url, { entry: source.url, href: source.url }), true);
  assert.equal(matchesSnapshot(source, source.url, { entry: source.url, href: source.url + '#detail' }), false);
  assert.equal(matchesSnapshot(source, origin + '/next'), false);
  assert.equal(matchesSnapshot({ ...app, bridgeOrigin: null }, source.url), false);
  const first = rememberPage(app, source.url, state('/home?client_type=ios'));
  assert.equal(matchesSnapshot(app, source.url, first), true);
  assert.equal(matchesSnapshot(app, source.url, rememberPage(app, source.url, state('/home?item=42'), first)), false);
});

test('[业务] 按真实栈层恢复同址多层坐标，显式刷新、复用原帧与新滚动不回写旧值', () => {
  const recovery = createLayerRecovery();
  const calls = [];
  const layers = ['root', 'middle', 'top'].map(id => ({ id, url: source.url }));
  let active, mounted;
  const bridges = {
    getStack: () => ({ activeLayerId: active, layers }),
    get: () => mounted,
    getLayer: (id, layer) => layer === active ? mounted : undefined,
  };
  const enter = (id, y, route = '/home') => {
    active = id;
    mounted = { state: { ...state(route), scrollY: y }, documentKey: {},
      request: async (cmd, payload) => calls.push([id, cmd, payload]) };
    recovery.observe(bridges, 'board', source);
    return mounted;
  };
  enter('root', 460);
  enter('middle', 280);
  enter('top', 340);
  assert.deepEqual(calls, []);
  const top = enter('top', 0);
  assert.equal(top.recoveredDocument, top.documentKey);
  mounted.state.scrollY = 190;
  recovery.observe(bridges, 'board', source);
  mounted.documentKey = {};
  mounted.state.scrollY = 0;
  recovery.observe(bridges, 'board', source);
  assert.notEqual(top.recoveredDocument, top.documentKey);
  layers.pop();
  enter('middle', 0);
  layers.pop();
  enter('root', 0);
  assert.deepEqual(calls, [['top', 340], ['middle', 280], ['root', 460]].map(([id, y]) =>
    [id, 'scrollTo', { x: 0, y, restoreRoute: '/home' }]));
  assert.deepEqual([...recovery.pages.keys()], ['root']);
  enter('root', 245);
  enter('root', 100);
  enter('root', 0, '/elsewhere');
  assert.equal(calls.length, 3);
});
