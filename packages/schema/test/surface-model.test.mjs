import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  SCHEMA_VERSION,
  SURFACE_KINDS,
  SURFACE_UNITS,
  convertSurfaceUnit,
  effectiveEnum,
  normalizeBoardSurface,
  surfaceUnitForBoard,
  toCanonicalSceneGraph,
  validate,
  validateDocument,
} from '@miyoo/schema';
import * as surfaceSubpath from '@miyoo/schema/surface-model';

describe('多端画板表面模型与单位换算', () => {
  test('[业务] surface-model：子路径导出与多端常量枚举完整冻结', () => {
    assert.deepEqual(SURFACE_KINDS, ['web', 'miniapp', 'native-app', 'image', 'placeholder']);
    assert.deepEqual(SURFACE_UNITS, ['px', 'rpx', 'pt', 'dp', 'vp']);
    assert.equal(surfaceSubpath.normalizeBoardSurface, normalizeBoardSurface);
    assert.equal(surfaceSubpath.convertSurfaceUnit, convertSurfaceUnit);
    assert.equal(effectiveEnum('source.kind', 'miniapp'), 'miniapp');
    assert.equal(effectiveEnum('source.kind', 'native-app'), 'native-app');
  });

  test('[业务] surface-model：归一化 Web / 小程序 / iOS-Android-Harmony 原生画板', () => {
    const web = normalizeBoardSurface({
      id: 'web-home',
      source: { kind: 'url', service: 'shop-web', path: '/home' },
    });
    assert.equal(web.kind, 'web');
    assert.equal(web.sourceKind, 'url');
    assert.equal(web.unit, 'px');
    assert.equal(web.route, '/home');
    assert.equal(web.capabilities.liveDom, true);

    const mini = normalizeBoardSurface({
      id: 'mp-cart',
      w: 375,
      h: 812,
      source: {
        kind: 'miniapp',
        appId: 'wx9f8e7d6c',
        entryPath: 'pages/cart/index',
        packageDir: 'packages/miniapp',
      },
    });
    assert.equal(mini.kind, 'miniapp');
    assert.equal(mini.unit, 'rpx');
    assert.equal(mini.designWidth, 750);
    assert.equal(mini.capsuleSafeArea.width, 87);
    assert.equal(mini.capsuleSafeArea.height, 32);
    assert.deepEqual(mini.pageStack.pages, ['pages/cart/index']);
    assert.equal(mini.capabilities.capsuleRestriction, true);

    const ios = normalizeBoardSurface({
      id: 'ios-pay',
      source: {
        kind: 'native-app',
        platform: 'ios',
        bundleId: 'com.shop.ios',
        route: '/pay/confirm',
        liveAttach: { mode: 'simulator', deviceId: 'sim-iphone16', interactive: true },
      },
    });
    assert.equal(ios.kind, 'native-app');
    assert.equal(ios.platform, 'ios');
    assert.equal(ios.unit, 'pt');
    assert.equal(ios.appId, 'com.shop.ios');
    assert.equal(ios.capabilities.liveAttach, true);

    assert.equal(surfaceUnitForBoard({ source: { kind: 'native-app', platform: 'android' } }), 'dp');
    assert.equal(surfaceUnitForBoard({ source: { kind: 'native-app', platform: 'harmony' } }), 'vp');
  });

  test('[业务] surface-model：convertSurfaceUnit 支持 px/rpx/pt/dp/vp 双向换算', () => {
    const vp375 = { w: 375, designWidth: 750 };
    assert.equal(convertSurfaceUnit(750, 'rpx', 'px', vp375), 375);
    assert.equal(convertSurfaceUnit(375, 'px', 'rpx', vp375), 750);
    assert.equal(convertSurfaceUnit(200, 'rpx', 'pt', { w: 390, designWidth: 750 }), 104);
    assert.equal(convertSurfaceUnit(104, 'pt', 'rpx', { w: 390, designWidth: 750 }), 200);
    assert.equal(convertSurfaceUnit(48, 'dp', 'vp', { w: 412 }), 48);
    assert.equal(convertSurfaceUnit(1080, 'px', 'dp', { w: 360, dpr: 3, physicalPx: true }), 360);
    assert.equal(convertSurfaceUnit(360, 'dp', 'px', { w: 360, dpr: 3, physicalPx: true }), 1080);
    assert.throws(() => convertSurfaceUnit(10, 'rem', 'px'), RangeError);
  });

  test('[业务] surface-model：toCanonicalSceneGraph 输出纯净统一领域视图', () => {
    const canvas = {
      schema: SCHEMA_VERSION,
      title: '跨端商城',
      groups: [
        { id: 'sc-checkout', title: '结算主流程', kind: 'flow', category: '核心交易' },
        { id: 'sec-pay', title: '支付方式区', kind: 'section', parent: 'sc-checkout' },
      ],
      scenes: [
        { id: 'b-web', parent: 'sc-checkout', title: 'H5 结算', source: { kind: 'url', service: 'web', path: '/checkout' } },
        { id: 'b-mini', parent: 'sec-pay', title: '小程序支付', source: { kind: 'miniapp', entryPath: 'pages/pay/index' } },
        { id: 'b-harmony', parent: 'sec-pay', title: '鸿蒙收银台', source: { kind: 'native-app', platform: 'harmony', route: 'pages/Cashier' } },
      ],
      elements: [
        { id: 'el-note', kind: 'text', scene: 'sc-checkout', text: '多端统一验收' },
      ],
      links: [
        { id: 'lk-1', from: 'b-web', to: 'b-mini', label: '唤起小程序' },
      ],
    };
    const layout = {
      schema: SCHEMA_VERSION,
      nodes: {
        'sec-pay': { x: 600, y: 100, w: 1200, h: 1100 },
        'b-mini': { x: 100, y: 100 },
        'b-harmony': { x: 560, y: 100 },
        'el-note': { x: 40, y: -80, w: 240, h: 40 },
      },
    };

    const graph = toCanonicalSceneGraph(canvas, layout);
    assert.equal(graph.title, '跨端商城');
    assert.deepEqual(graph.scenes.map(s => s.id), ['sc-checkout']);
    assert.deepEqual(graph.scenes[0].sectionIds, ['sec-pay']);
    assert.deepEqual(graph.scenes[0].boardIds, ['b-web', 'b-mini', 'b-harmony']);
    assert.deepEqual(graph.sections.map(s => s.id), ['sec-pay']);
    assert.deepEqual(graph.sections[0].boardIds, ['b-mini', 'b-harmony']);
    assert.equal(graph.boards.length, 3);
    assert.equal(graph.boards[1].surface.kind, 'miniapp');
    assert.equal(graph.boards[1].surface.unit, 'rpx');
    assert.equal(graph.boards[2].surface.kind, 'native-app');
    assert.equal(graph.boards[2].surface.unit, 'vp');
    assert.equal(graph.elements.length, 1);
    assert.equal(graph.links.length, 1);
  });
});

describe('canvas.schema.json 多端 source 校验与边界', () => {
  test('[业务] validate：合法 miniapp 与 native-app（含内联 uiTree）零错误零未知字段', async () => {
    const canvas = {
      schema: SCHEMA_VERSION,
      scenes: [
        {
          id: 'mp-home',
          source: {
            kind: 'miniapp',
            appId: 'wx123456',
            entryPath: 'pages/home/index',
            packageDir: 'apps/miniapp',
            designWidth: 750,
            capsuleSafeArea: { enabled: true, width: 87, height: 32, top: 48, right: 7 },
            pageStack: { mode: 'stack', maxDepth: 10, pages: ['pages/home/index'], navigationStyle: 'custom' },
          },
        },
        {
          id: 'native-checkout',
          source: {
            kind: 'native-app',
            platform: 'harmony',
            bundleId: 'com.shop.hm',
            route: 'pages/Checkout',
            snapshotSrc: 'snapshots/checkout.png',
            unit: 'vp',
            liveAttach: { mode: 'previewer', deviceName: 'Mate 70', fps: 30, interactive: true },
            uiTree: {
              version: 1,
              surfaceKind: 'native-app',
              platform: 'harmony',
              unit: 'vp',
              viewport: { w: 360, h: 780, dpr: 3 },
              nodes: [
                {
                  nodeId: 'btn-pay',
                  role: 'button',
                  text: '立即支付',
                  bounds: { x: 24, y: 680, w: 312, h: 48 },
                  styleTokens: { bg: 'brand-primary', radius: 12 },
                  sourceRef: { file: 'entry/src/main/ets/pages/Checkout.ets', line: 42, column: 6, component: 'PayButton' },
                  nativeLocator: { platform: 'harmony', accessibilityId: 'pay_btn', className: 'Button' },
                },
              ],
            },
          },
        },
      ],
    };

    assert.deepEqual(validateDocument('canvas', canvas), []);
    const issues = await validate(
      { canvas, profile: { schema: SCHEMA_VERSION, id: 'multi-demo' } },
      { origin: 'local' },
    );
    assert.deepEqual(issues, []);
  });

  test('[鉴权] validate：拦截非法原生平台、越界 packageDir/snapshotSrc 与未登记模拟器服务', async () => {
    const badPlatform = {
      schema: SCHEMA_VERSION,
      scenes: [{ id: 'bad-native', source: { kind: 'native-app', platform: 'symbian' } }],
    };
    assert.equal(validateDocument('canvas', badPlatform)[0].code, 'STRUCTURE_INVALID');

    const emptyMiniapp = {
      schema: SCHEMA_VERSION,
      scenes: [{ id: 'bad-mini', source: { kind: 'miniapp' } }],
    };
    assert.equal(validateDocument('canvas', emptyMiniapp)[0].code, 'STRUCTURE_INVALID');

    const escaping = await validate(
      {
        profile: { schema: SCHEMA_VERSION, id: 'escape-test', services: [] },
        canvas: {
          schema: SCHEMA_VERSION,
          scenes: [
            { id: 'mp-esc', source: { kind: 'miniapp', entryPath: 'pages/a', packageDir: '../../outside' } },
            {
              id: 'na-esc',
              source: {
                kind: 'native-app',
                platform: 'ios',
                snapshotSrc: '../secret.png',
                uiTreeRef: '../secret-tree.json',
                liveAttach: { mode: 'simulator', service: 'sim-bridge' },
              },
            },
          ],
        },
      },
      { origin: 'local' },
    );
    assert.ok(escaping.some(i => i.code === 'PATH_ESCAPES_BASE' && i.path.endsWith('/packageDir')));
    assert.ok(escaping.some(i => i.code === 'PATH_ESCAPES_BASE' && i.path.endsWith('/snapshotSrc')));
    assert.ok(escaping.some(i => i.code === 'PATH_ESCAPES_BASE' && i.path.endsWith('/uiTreeRef')));
    assert.ok(escaping.some(i => i.code === 'SERVICE_UNREGISTERED' && i.path.endsWith('/liveAttach/service')));
  });
});
