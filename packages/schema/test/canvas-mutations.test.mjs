import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  mergeBoardContextPatch as rootMergeContext,
  normalizeBoardSourceWithServices as rootNormalizeSource,
  SCHEMA_VERSION,
  validateDocument,
} from '@miyoo/schema';
import {
  mergeBoardContextPatch,
  normalizeBoardSourceWithServices,
} from '@miyoo/schema/canvas-mutations';

test('[业务] canvas-mutations：根导出与 ./canvas-mutations 子路径导出一致', () => {
  assert.equal(mergeBoardContextPatch, rootMergeContext);
  assert.equal(normalizeBoardSourceWithServices, rootNormalizeSource);
});

test('[业务] mergeBoardContextPatch：传 null 清空返回 undefined 防 Ajv 报错，局部补丁增量合并且支持子字段删键', () => {
  const prev = {
    host: 'app-ios',
    orientation: 'portrait',
    statusBarColor: '#112233',
    safeArea: { top: 47, bottom: 34 },
    tabBar: {
      active: 'home',
      items: [
        { id: 'home', label: '首页', icon: 'LayoutGrid', path: '/home' },
        { id: 'me', label: '我的', icon: 'User', path: '/me' },
      ],
    },
    'x-note': 'keep-me',
  };

  // 1) 传 null 时彻底清空，拼装到画板对象时不留 context: null，Ajv 校验 0 报错
  const cleared = mergeBoardContextPatch(prev, null);
  assert.equal(cleared, undefined);
  const boardAfterClear = { id: 'home', source: { kind: 'placeholder' } };
  if (cleared !== undefined) boardAfterClear.context = cleared;
  assert.equal(Object.hasOwn(boardAfterClear, 'context'), false);
  assert.deepEqual(validateDocument('canvas', { schema: SCHEMA_VERSION, scenes: [boardAfterClear] }), []);

  // 2) 局部补丁增量合并，保留既有 tabBar / host / x-*，并支持子字段置 null 删除
  const patched = mergeBoardContextPatch(prev, {
    safeAreaMode: 'cover',
    statusBarColor: null,
    safeArea: { top: null, left: 12 },
    tabBar: { active: 'me' },
  });
  assert.equal(patched?.host, 'app-ios');
  assert.equal(patched?.safeAreaMode, 'cover');
  assert.equal(Object.hasOwn(patched ?? {}, 'statusBarColor'), false);
  assert.deepEqual(patched?.safeArea, { bottom: 34, left: 12 });
  assert.equal(patched?.tabBar.active, 'me');
  assert.equal(patched?.tabBar.items.length, 2);
  assert.equal(patched?.['x-note'], 'keep-me');
  // 纯函数不篡改原对象
  assert.equal(prev.statusBarColor, '#112233');
  assert.deepEqual(prev.safeArea, { top: 47, bottom: 34 });

  // 3) 所有字段均通过 null 删空时同样返回 undefined，不残留空对象
  const emptied = mergeBoardContextPatch({ host: 'app-ios', safeArea: { top: 20 } }, { host: null, safeArea: { top: null } });
  assert.equal(emptied, undefined);

  // 4) 拒绝未知非 x-* 字段、原型污染键与非法枚举
  assert.throws(() => mergeBoardContextPatch(prev, { unknownKey: 1 }), /不支持的字段/);
  assert.throws(() => mergeBoardContextPatch(prev, JSON.parse('{"__proto__":{"polluted":true}}')), /不支持的字段/);
  assert.throws(() => mergeBoardContextPatch(prev, { orientation: 'diagonal' }), /orientation/);
});

test('[业务] normalizeBoardSourceWithServices：命中已登记代理服务 origin/aliases 时自动规整为 { service, path }', () => {
  const services = [
    { id: 'shop-web', origin: 'http://127.0.0.1:5173', aliases: ['http://localhost:5173'] },
    { id: 'direct-only', origin: 'http://127.0.0.1:8080', proxy: false },
  ];

  // 1) 命中 origin：保留完整路径、查询串、hash 与 x-* 扩展字段
  const hitOrigin = normalizeBoardSourceWithServices(
    { kind: 'url', url: 'http://127.0.0.1:5173/checkout/confirm?step=2&vip=1#pay', 'x-trace': 't1' },
    services,
  );
  assert.deepEqual(hitOrigin, {
    'x-trace': 't1',
    kind: 'url',
    service: 'shop-web',
    path: '/checkout/confirm?step=2&vip=1#pay',
  });

  // 2) 命中 aliases 且无显式尾斜杠时自动补齐根路径 /（并兼容传入 { services } 容器对象）
  const hitAlias = normalizeBoardSourceWithServices(
    { kind: 'url', url: 'http://localhost:5173?from=banner#top' },
    { services },
  );
  assert.deepEqual(hitAlias, {
    kind: 'url',
    service: 'shop-web',
    path: '/?from=banner#top',
  });

  // 3) miniapp source 命中代理服务时保留 appId 等自有属性并移除 url
  const hitMiniapp = normalizeBoardSourceWithServices(
    { kind: 'miniapp', appId: 'wx100', url: 'http://127.0.0.1:5173/pages/goods/index?id=9#sku' },
    services,
  );
  assert.deepEqual(hitMiniapp, {
    kind: 'miniapp',
    appId: 'wx100',
    service: 'shop-web',
    path: '/pages/goods/index?id=9#sku',
  });

  // 4) proxy: false 直连服务、未登记外部地址或双填冲突原样返回不误改
  const directInput = { kind: 'url', url: 'http://127.0.0.1:8080/legacy?x=1' };
  assert.equal(normalizeBoardSourceWithServices(directInput, services), directInput);

  const unregisteredInput = { kind: 'url', url: 'https://example.com/landing?ref=1#hero' };
  assert.equal(normalizeBoardSourceWithServices(unregisteredInput, services), unregisteredInput);

  const bothForms = { kind: 'url', service: 'shop-web', path: '/a', url: 'http://127.0.0.1:5173/a' };
  assert.equal(normalizeBoardSourceWithServices(bothForms, services), bothForms);
});
