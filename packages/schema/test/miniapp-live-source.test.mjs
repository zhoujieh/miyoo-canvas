import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isLiveWebLikeSource,
  isProxiedServiceSource,
  normalizeBoardSurface,
} from '../src/surface-model.mjs';
import { validate } from '../src/validate.mjs';

test('[Schema] isLiveWebLikeSource 与 isProxiedServiceSource 统一识别 url 与 miniapp 活页', () => {
  assert.equal(isLiveWebLikeSource({ kind: 'url', service: 'web', path: '/' }), true);
  assert.equal(isLiveWebLikeSource({ kind: 'url', url: 'http://127.0.0.1:5173/' }), true);
  assert.equal(isLiveWebLikeSource({ kind: 'miniapp', service: 'wxa', path: '/pages/home' }), true);
  assert.equal(isLiveWebLikeSource({ kind: 'miniapp', url: 'http://127.0.0.1:8080/pages/home' }), true);
  assert.equal(isLiveWebLikeSource({ kind: 'miniapp', entryPath: 'pages/home/index', snapshotSrc: 'assets/a.png' }), false);
  assert.equal(isLiveWebLikeSource({ kind: 'native-app', platform: 'ios', route: '/home' }), false);

  assert.equal(isProxiedServiceSource({ kind: 'url', service: 'web', path: '/' }), true);
  assert.equal(isProxiedServiceSource({ kind: 'miniapp', service: 'wxa', path: '/pages/home' }), true);
  assert.equal(isProxiedServiceSource({ kind: 'miniapp', url: 'http://127.0.0.1:8080/' }), false);
  assert.equal(isProxiedServiceSource({ kind: 'miniapp', service: 'wxa' }), false);

  const surface = normalizeBoardSurface({
    id: 'mp-home',
    source: { kind: 'miniapp', url: 'http://127.0.0.1:8080/home', entryPath: 'pages/home/index' },
  });
  assert.equal(surface.url, 'http://127.0.0.1:8080/home');
  assert.equal(surface.capabilities.liveDom, true);
  assert.equal(surface.capabilities.uiTree, true);
});

test('[Schema] miniapp 校验支持 url / service+path、拒绝双填并提示代理警告', async () => {
  const profile = {
    schema: 'miyoo/0',
    id: 'demo-proj',
    services: [{ id: 'wxa', origin: 'http://127.0.0.1:8090' }],
  };

  const validProxied = await validate({
    canvas: {
      schema: 'miyoo/0',
      scenes: [{
        id: 'mp-proxied',
        source: { kind: 'miniapp', service: 'wxa', path: '/pages/index/index' },
      }],
    },
    profile,
  }, { origin: 'local' });
  assert.equal(validProxied.filter(i => i.level === 'error').length, 0);

  const matchedOrigin = await validate({
    canvas: {
      schema: 'miyoo/0',
      scenes: [{
        id: 'mp-match',
        source: { kind: 'miniapp', url: 'http://127.0.0.1:8090/pages/index/index' },
      }],
    },
    profile,
  }, { origin: 'local' });
  assert.equal(matchedOrigin.filter(i => i.level === 'error').length, 0);
  assert.ok(matchedOrigin.some(i => i.code === 'SOURCE_URL_MATCHES_SERVICE'));

  const bothForms = await validate({
    canvas: {
      schema: 'miyoo/0',
      scenes: [{
        id: 'mp-both',
        source: { kind: 'miniapp', service: 'wxa', path: '/a', url: 'http://127.0.0.1:8091/a' },
      }],
    },
    profile,
  }, { origin: 'local' });
  assert.ok(bothForms.some(i => i.code === 'SOURCE_BOTH_FORMS' && i.level === 'error'));

  const partialService = await validate({
    canvas: {
      schema: 'miyoo/0',
      scenes: [{
        id: 'mp-partial',
        source: { kind: 'miniapp', appId: 'wx123', service: 'wxa' },
      }],
    },
    profile,
  }, { origin: 'local' });
  assert.ok(partialService.some(i => i.code === 'STRUCTURE_INVALID' && i.level === 'error'));

  const unregistered = await validate({
    canvas: {
      schema: 'miyoo/0',
      scenes: [{
        id: 'mp-unreg',
        source: { kind: 'miniapp', service: 'missing-svc', path: '/home' },
      }],
    },
    profile,
  }, { origin: 'local' });
  assert.ok(unregistered.some(i => i.code === 'SERVICE_UNREGISTERED' && i.level === 'warning'));

  const directWarnings = await validate({
    canvas: {
      schema: 'miyoo/0',
      identities: [{ id: 'vip', name: 'VIP' }],
      scenes: [{
        id: 'mp-direct',
        source: { kind: 'miniapp', url: 'http://127.0.0.1:9999/home' },
        data: { identity: 'vip', mock: 'empty-list' },
      }],
    },
    profile,
  }, { origin: 'local' });
  assert.ok(directWarnings.some(i => i.code === 'SOURCE_DIRECT_URL'));
  assert.ok(directWarnings.some(i => i.code === 'IDENTITY_REQUIRES_PROXY'));
  assert.ok(directWarnings.some(i => i.code === 'MOCK_REQUIRES_PROXY'));
});
