import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProxyBoardContext } from '../src/domains/proxy-snapshot/proxy-board-context.mjs';

const service = {
  id: 'shop-web',
  proxyOrigin: 'http://shop.miyoo.localhost:47631',
  themeVia: 'query',
  themeParam: 'theme',
  container: {
    kind: 'app',
    fullscreen: { param: 'navigatorType', value: '1' },
    query: { client_type: '${clientType}', version: '${version}' },
  },
};

test('[代理] proxy-board-context：优先应用分组 defaults 计算首帧 safeArea 与 isPc（#207）', () => {
  const data = {
    canvas: {
      defaults: { device: 'desktop' },
      groups: [{ id: 'mobile-flow', defaults: { device: 'iphone-16-pro' } }],
      scenes: [
        { id: 'home', parent: 'mobile-flow', source: { kind: 'url', service: 'shop-web', path: '/home' } },
        { id: 'page-detail', parent: 'mobile-flow', source: { kind: 'url', service: 'shop-web', path: '/detail?id=7' } },
      ],
    },
  };
  const confirmed = resolveProxyBoardContext(data, service, null, '/detail?id=7', null, 'page-detail');
  assert.equal(confirmed.boardId, 'page-detail');
  assert.equal(confirmed.isPc, false);
  assert.deepEqual(confirmed.safeArea, { top: 62, right: 0, bottom: 34, left: 0 });
  assert.equal(confirmed.stack, true);

  const byPath = resolveProxyBoardContext(data, service, null, '/detail?id=7', null, undefined);
  assert.equal(byPath.boardId, '');
  assert.equal(byPath.isPc, false);
  assert.deepEqual(byPath.safeArea, { top: 62, right: 0, bottom: 34, left: 0 });
});

test('[代理] proxy-board-context：容器注入参数与参数乱序时仍可按路径消歧且保留精确匹配优先（#207）', () => {
  const data = {
    canvas: {
      scenes: [
        { id: 'home', device: 'desktop', source: { kind: 'url', service: 'shop-web', path: '/home' } },
        { id: 'detail-ios', device: 'iphone-16-pro', source: { kind: 'url', service: 'shop-web', path: '/detail?id=7&client_type=ios' } },
        { id: 'detail-pad', device: 'ipad-air-11', source: { kind: 'url', service: 'shop-web', path: '/detail?id=7&client_type=android' } },
        { id: 'orders', device: 'iphone-16-pro', source: { kind: 'url', service: 'shop-web', path: '/orders?tab=all&page=1' } },
      ],
    },
  };
  // 精确匹配优先，避免误剥离业务区分参数
  const exact = resolveProxyBoardContext(data, service, null, '/detail?id=7&client_type=android');
  assert.equal(exact.isPc, false);
  assert.deepEqual(exact.safeArea, { top: 24, right: 0, bottom: 20, left: 0 });

  // 回落匹配忽略容器注入 query/fullscreen 参数、尾斜杠与参数顺序
  const relaxed = resolveProxyBoardContext(
    data,
    service,
    null,
    '/assets/app.css',
    'http://shop.miyoo.localhost:47631/orders/?page=1&tab=all&client_type=ios&navigatorType=1',
  );
  assert.equal(relaxed.boardId, '');
  assert.equal(relaxed.isPc, false);
  assert.deepEqual(relaxed.safeArea, { top: 62, right: 0, bottom: 34, left: 0 });
});

test('[代理] proxy-board-context：多画板路径冲突时仅在安全区一致时复用首帧值且绝不猜测身份（#207）', () => {
  const sameSafeArea = {
    canvas: {
      scenes: [
        { id: 'detail-a', device: 'iphone-16-pro', context: { host: 'app-ios' }, source: { kind: 'url', service: 'shop-web', path: '/detail' } },
        { id: 'detail-b', device: 'iphone-16-pro', context: { host: 'app-ios' }, source: { kind: 'url', service: 'shop-web', path: '/detail' } },
      ],
    },
  };
  const shared = resolveProxyBoardContext(sameSafeArea, service, null, '/detail');
  assert.equal(shared.ambiguous, true);
  assert.equal(shared.boardId, '');
  assert.equal(shared.context, null);
  assert.equal(shared.stack, false);
  assert.equal(shared.isPc, false);
  assert.deepEqual(shared.safeArea, { top: 62, right: 0, bottom: 34, left: 0 });

  const mixedSafeArea = {
    canvas: {
      scenes: [
        { id: 'detail-phone', device: 'iphone-16-pro', source: { kind: 'url', service: 'shop-web', path: '/detail' } },
        { id: 'detail-pad', device: 'ipad-air-11', source: { kind: 'url', service: 'shop-web', path: '/detail' } },
      ],
    },
  };
  const mixed = resolveProxyBoardContext(mixedSafeArea, service, null, '/detail');
  assert.equal(mixed.ambiguous, true);
  assert.equal(mixed.boardId, '');
  assert.deepEqual(mixed.safeArea, { top: 0, right: 0, bottom: 0, left: 0 });
});

test('[代理] proxy-board-context：跨域 Referer 不误命中桌面板，多命中不被 Referer 抢占，长斜杠路径线性时间完成（#207）', () => {
  const data = {
    canvas: {
      scenes: [
        { id: 'desktop-root', device: 'desktop', source: { kind: 'url', service: 'shop-web', path: '/' } },
        { id: 'mobile-a', device: 'iphone-16-pro', source: { kind: 'url', service: 'shop-web', path: '/m/detail' } },
        { id: 'mobile-b', device: 'ipad-air-11', source: { kind: 'url', service: 'shop-web', path: '/m/detail' } },
      ],
    },
  };

  // 1) 跨域 Referer（如画布宿主 http://127.0.0.1:47632/）不得误命中 / 桌面板
  const crossOriginRef = resolveProxyBoardContext(
    data,
    service,
    null,
    '/unknown-mobile-route',
    'http://127.0.0.1:47632/',
  );
  assert.equal(crossOriginRef.isPc, false);
  assert.equal(crossOriginRef.ambiguous, true);
  assert.deepEqual(crossOriginRef.safeArea, { top: 0, right: 0, bottom: 0, left: 0 });

  // 2) reqMatches.length > 1 时不得被单命中的同源 refMatches 抢占
  const multiReqWithRef = resolveProxyBoardContext(
    data,
    service,
    null,
    '/m/detail',
    'http://shop.miyoo.localhost:47631/',
  );
  assert.equal(multiReqWithRef.ambiguous, true);
  assert.equal(multiReqWithRef.isPc, false);
  assert.deepEqual(multiReqWithRef.safeArea, { top: 0, right: 0, bottom: 0, left: 0 });

  // 3) 超长尾斜杠路径应线性时间完成且正确归一化
  const longSlashes = '/m/detail' + '/'.repeat(50000);
  const start = performance.now();
  const res = resolveProxyBoardContext(data, service, null, longSlashes);
  const elapsedMs = performance.now() - start;
  assert.equal(res.ambiguous, true);
  assert.ok(elapsedMs < 1000, `长斜杠路径耗时异常：${elapsedMs.toFixed(1)}ms`);
});

test('[代理] proxy-board-context：首帧返回设备预设与类型元信息供 App 容器自动推断 clientType（#227）', () => {
  const data = {
    canvas: {
      groups: [{ id: 'android-flow', defaults: { device: 'pixel-8' } }],
      scenes: [
        { id: 'ios-page', device: 'iphone-14', source: { kind: 'url', service: 'shop-web', path: '/ios' } },
        { id: 'android-inherited', parent: 'android-flow', source: { kind: 'url', service: 'shop-web', path: '/android' } },
        { id: 'pc-page', device: 'desktop', source: { kind: 'url', service: 'shop-web', path: '/pc' } },
      ],
    },
  };
  const ios = resolveProxyBoardContext(data, service, null, '/ios', null, 'ios-page');
  assert.deepEqual(ios.device, { isPc: false, kind: 'phone', category: 'mobile', presetId: 'iphone-14' });

  const android = resolveProxyBoardContext(data, service, null, '/android', null, 'android-inherited');
  assert.deepEqual(android.device, { isPc: false, kind: 'phone', category: 'mobile', presetId: 'pixel-8' });

  const pc = resolveProxyBoardContext(data, service, null, '/pc', null, 'pc-page');
  assert.deepEqual(pc.device, { isPc: true, kind: 'pc', category: 'pc', presetId: 'desktop' });
});
