import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, test } from 'node:test';
import {
  SUPPORTED_SOURCE_REF_EXTENSIONS,
  createUiTreeSpatialIndex,
  detectCapsuleCollisions,
  hitTestUiNodeTree,
  normalizeUiNodeTree,
  validateUiNodeTree,
} from '@miyoo/schema/ui-node-tree';

describe('UiNodeTree 跨端控件树规范与校验', () => {
  test('[业务] ui-node-tree：支持嵌套与平铺输入并清洗 8 类跨端源码路径', () => {
    const fakeHostRoot = ['', 'U' + 'sers', 'dev', 'workspace', 'super-app'].join('/');
    for (const ext of ['.tsx', '.jsx', '.vue', '.wxml', '.wxss', '.swift', '.kt', '.ets']) {
      assert.ok(SUPPORTED_SOURCE_REF_EXTENSIONS.includes(ext), ext);
    }

    const sampleFiles = [
      [`${fakeHostRoot}/src/views/Cart.tsx`, 'src/views/Cart.tsx'],
      [`${fakeHostRoot}/src/components/Card.jsx`, 'src/components/Card.jsx'],
      [`${fakeHostRoot}/src/pages/Order.vue`, 'src/pages/Order.vue'],
      [`${fakeHostRoot}/miniprogram/pages/index/index.wxml`, 'miniprogram/pages/index/index.wxml'],
      [`${fakeHostRoot}/miniprogram/pages/index/index.wxss`, 'miniprogram/pages/index/index.wxss'],
      [`${fakeHostRoot}/Sources/Checkout/PayView.swift`, 'Sources/Checkout/PayView.swift'],
      [`${fakeHostRoot}/app/src/main/java/com/shop/PayScreen.kt`, 'app/src/main/java/com/shop/PayScreen.kt'],
      [`${fakeHostRoot}/entry/src/main/ets/pages/Index.ets`, 'entry/src/main/ets/pages/Index.ets'],
    ];

    const tree = normalizeUiNodeTree({
      surfaceKind: 'native-app',
      platform: 'ios',
      unit: 'pt',
      viewport: { w: 390, h: 844 },
      root: {
        nodeId: 'screen',
        role: 'screen',
        bounds: { x: 0, y: 0, w: 390, h: 844 },
        children: sampleFiles.map(([rawFile], idx) => ({
          nodeId: `n-${idx}`,
          role: 'button',
          text: `按钮 ${idx}`,
          bounds: { x: 20, y: 40 + idx * 50, w: 160, h: 40 },
          sourceRef: { file: rawFile, line: idx + 10, column: 4, component: `Comp${idx}` },
          nativeLocator: { platform: 'ios', accessibilityId: `acc_${idx}`, className: 'UIButton' },
        })),
      },
    });

    assert.equal(tree.nodes.length, sampleFiles.length + 1);
    sampleFiles.forEach(([, expectedRel], idx) => {
      const node = tree.nodes[idx + 1];
      assert.equal(node.depth, 1);
      assert.equal(node.parentId, 'screen');
      assert.equal(node.sourceRef.file, expectedRel);
      assert.equal(node.sourceRef.file.includes('dev/workspace'), false);
    });
  });

  test('[业务] ui-node-tree：validateUiNodeTree 检出重复 nodeId、悬空父节点与父子环引用', () => {
    const invalid = validateUiNodeTree({
      unit: 'invalid-unit',
      nodes: [
        { nodeId: 'a', parentId: 'b', bounds: { x: 0, y: 0, w: 100, h: 40 } },
        { nodeId: 'b', parentId: 'a', bounds: { x: 0, y: 0, w: -10, h: 40 } },
        { nodeId: 'a', parentId: 'missing', bounds: { x: 0, y: 0, w: 20, h: 20 } },
      ],
    });
    assert.equal(invalid.valid, false);
    const codes = new Set(invalid.errors.map(e => e.code));
    assert.ok(codes.has('UI_UNIT_INVALID'));
    assert.ok(codes.has('UI_NODE_ID_DUPLICATE'));
    assert.ok(codes.has('UI_BOUNDS_INVALID'));
    assert.ok(codes.has('UI_PARENT_DANGLING'));
    assert.ok(codes.has('UI_PARENT_CYCLE'));
  });
});

describe('UiNodeTree 均匀空间网格命中测试与胶囊禁区检测', () => {
  test('[业务] ui-node-tree：命中最小面积与最深子节点，过滤隐藏节点并支持跨单位查询', () => {
    const tree = normalizeUiNodeTree({
      surfaceKind: 'miniapp',
      unit: 'rpx',
      viewport: { w: 375, h: 812, designWidth: 750 },
      nodes: [
        { nodeId: 'page', role: 'page', bounds: { x: 0, y: 0, w: 750, h: 1624 } },
        { nodeId: 'card', parentId: 'page', role: 'view', bounds: { x: 40, y: 200, w: 670, h: 300 } },
        { nodeId: 'btn-wrap', parentId: 'card', role: 'view', bounds: { x: 400, y: 360, w: 240, h: 80 } },
        { nodeId: 'btn-label', parentId: 'btn-wrap', role: 'text', text: '去结算', bounds: { x: 400, y: 360, w: 240, h: 80 } },
        { nodeId: 'hidden-mask', parentId: 'btn-wrap', role: 'view', visible: false, bounds: { x: 410, y: 370, w: 20, h: 20 } },
      ],
    });

    const index = createUiTreeSpatialIndex(tree, { cellSize: 64 });
    // 同面积嵌套（btn-wrap 与 btn-label 均 240x80）优先返回层级更深的 btn-label，隐藏节点不抢命中
    const hitInRpx = hitTestUiNodeTree(index, 420, 380);
    assert.equal(hitInRpx?.nodeId, 'btn-label');

    // 使用画布逻辑 px 坐标（420rpx -> 210px, 380rpx -> 190px）跨单位查询同一索引
    const hitInPx = hitTestUiNodeTree(index, 210, 190, { unit: 'px' });
    assert.equal(hitInPx?.nodeId, 'btn-label');
    assert.equal(hitTestUiNodeTree(index, 900, 1900), null);
  });

  test('[业务] ui-node-tree：240 节点树连续 2000 次空间网格命中平均耗时远低于 0.05ms', () => {
    const nodes = [{ nodeId: 'root', role: 'screen', bounds: { x: 0, y: 0, w: 390, h: 844 } }];
    for (let i = 0; i < 240; i++) {
      const col = i % 6;
      const row = Math.floor(i / 6);
      nodes.push({
        nodeId: `ctrl-${i}`,
        parentId: 'root',
        role: 'button',
        bounds: { x: 10 + col * 62, y: 20 + row * 20, w: 54, h: 16 },
      });
    }
    const index = createUiTreeSpatialIndex({ unit: 'px', viewport: { w: 390, h: 844 }, nodes }, { cellSize: 48 });

    // 预热 JIT
    for (let i = 0; i < 200; i++) {
      hitTestUiNodeTree(index, (i * 17) % 390, (i * 31) % 844);
    }

    const rounds = 2000;
    const t0 = performance.now();
    let hits = 0;
    for (let i = 0; i < rounds; i++) {
      const node = hitTestUiNodeTree(index, (i * 23) % 390, (i * 37) % 844);
      if (node) hits += 1;
    }
    const avgMs = (performance.now() - t0) / rounds;
    assert.equal(hits, rounds);
    assert.ok(avgMs < 0.05, `单次命中耗时 ${avgMs.toFixed(5)}ms 超过 0.05ms 预算`);
  });

  test('[业务] ui-node-tree：detectCapsuleCollisions 精准识别右上角 87x32 胶囊碰撞并忽略通栏背景', () => {
    // 375px 视口（750rpx）：默认胶囊 x = 375 - 7 - 87 = 281px (562rpx), y = 48px (96rpx), w = 87px (174rpx), h = 32px (64rpx)
    const tree = {
      surfaceKind: 'miniapp',
      unit: 'rpx',
      viewport: { w: 375, h: 812, designWidth: 750 },
      root: {
        nodeId: 'page-root',
        role: 'page',
        bounds: { x: 0, y: 0, w: 750, h: 1624 },
        children: [
          {
            nodeId: 'custom-navbar',
            role: 'navigation-bar',
            bounds: { x: 0, y: 0, w: 750, h: 176 },
            children: [
              { nodeId: 'nav-title', role: 'text', text: '商品详情', bounds: { x: 260, y: 104, w: 220, h: 44 } },
              { nodeId: 'share-btn', role: 'button', text: '分享', bounds: { x: 580, y: 100, w: 140, h: 56 } },
            ],
          },
        ],
      },
    };

    const hits = detectCapsuleCollisions(tree, null, { viewport: { w: 375, h: 812, designWidth: 750 } });
    assert.deepEqual(hits.map(h => h.nodeId), ['share-btn']);
    assert.ok(hits[0].overlapArea > 0);
    assert.equal(hits[0].capsuleRectPx.w, 87);
    assert.equal(hits[0].capsuleRectPx.h, 32);

    // 禁用胶囊安全区时不产生碰撞告警
    assert.deepEqual(detectCapsuleCollisions(tree, { enabled: false }, { viewport: { w: 375, h: 812 } }), []);
  });

  test('[业务] ui-node-tree：顶层未声明 unit 时自动继承节点 unit（兼容 { nodes } 直传索引）', () => {
    const rpxNodes = [
      { nodeId: 'root', parentId: null, role: 'root', bounds: { x: 0, y: 0, w: 750, h: 1624 }, unit: 'rpx' },
      { nodeId: 'pay-btn', parentId: 'root', role: 'button', bounds: { x: 500, y: 1200, w: 200, h: 80 }, unit: 'rpx' },
    ];
    const idx = createUiTreeSpatialIndex({ nodes: rpxNodes }, { cellSize: 128 });
    assert.equal(idx.unit, 'rpx');
    assert.equal(hitTestUiNodeTree(idx, 600, 1240)?.nodeId, 'pay-btn');
  });
});
