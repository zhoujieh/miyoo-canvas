import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildSurfaceNodePayload,
  createSurfaceTreeSession,
  formatSurfaceNodeBadge,
  hitTestSurfacePoint,
  toViewportPxRect,
} from '../../src/review/surface-tree-overlay-model.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

const iosBoard = {
  id: 'ios-checkout',
  title: 'iOS 确认订单',
  device: { w: 390, h: 844 },
  source: {
    kind: 'native-app',
    platform: 'ios',
    route: 'miyoo://checkout/confirm',
    uiTree: {
      unit: 'pt',
      viewport: { w: 390, h: 844 },
      nodes: [
        { nodeId: 'root', role: 'View', bounds: { x: 0, y: 0, w: 390, h: 844 } },
        { nodeId: 'card', parentId: 'root', role: 'Card', bounds: { x: 16, y: 120, w: 358, h: 160 } },
        {
          nodeId: 'pay-btn',
          parentId: 'card',
          role: 'Button',
          text: '确认支付',
          interactive: true,
          accessibilityId: 'checkout.pay_button',
          bounds: { x: 24, y: 200, w: 342, h: 48 },
          nativeLocator: { platform: 'ios', accessibilityId: 'checkout.pay_button', type: 'Button' },
          sourceRef: { file: 'ios/Checkout/CheckoutView.swift', line: 88, component: 'CheckoutView' },
        },
      ],
    },
  },
};

test('[业务] createSurfaceTreeSession 与 hitTestSurfacePoint 精准命中最小原生控件并保留 swift/kt/ets sourceRef', () => {
  const session = createSurfaceTreeSession(iosBoard);
  assert.ok(session);
  assert.equal(session.surfaceKind, 'native-app');
  assert.equal(session.platform, 'ios');
  assert.equal(session.unit, 'pt');

  // 同一 `uiTree` 引用命中会话缓存
  assert.equal(createSurfaceTreeSession(iosBoard), session);

  const hitBtn = hitTestSurfacePoint(session, 100, 220);
  assert.equal(hitBtn?.node.nodeId, 'pay-btn');
  assert.deepEqual(hitBtn?.rectPx, { x: 24, y: 200, w: 342, h: 48 });

  const payload = buildSurfaceNodePayload(session, hitBtn.node, {
    boardId: iosBoard.id,
    sceneTitle: iosBoard.title,
    pointPx: { x: 195, y: 224 },
  });
  assert.equal(payload.surfaceKind, 'native-app');
  assert.equal(payload.unit, 'pt');
  assert.equal(payload.nodeId, 'pay-btn');
  assert.equal(payload.text, '确认支付');
  assert.equal(payload.nativeLocator?.accessibilityId, 'checkout.pay_button');
  assert.equal(payload.nativeLocator?.platform, 'ios');
  assert.equal(payload.sourceRef?.file, 'ios/Checkout/CheckoutView.swift');
  assert.equal(payload.sourceRef?.line, 88);
  assert.equal(payload.sourceRef?.component, 'CheckoutView');
  assert.equal(payload.point.x, 0.5);
  assert.equal(payload.anchor.surfaceKind, 'native-app');
  assert.equal(payload.anchor.unit, 'pt');
  assert.equal(formatSurfaceNodeBadge(hitBtn.node, 'pt'), 'Button · 342×48 pt · CheckoutView.swift:88');
});

test('[业务] 支持 Android dp、Harmony vp 与小程序 rpx 坐标换算及来源保留', () => {
  const harmonyBoard = {
    id: 'hm-detail',
    device: { w: 360, h: 780 },
    source: {
      kind: 'native-app',
      platform: 'harmony',
      uiTree: {
        unit: 'vp',
        viewport: { w: 360, h: 780 },
        nodes: [
          {
            nodeId: 'ark-buy',
            role: 'Button',
            text: '购买',
            bounds: { x: 16, y: 680, w: 328, h: 44 },
            nativeLocator: { platform: 'harmony', selector: '#btn_buy', type: 'Button' },
            sourceRef: { file: 'entry/src/main/ets/pages/DetailPage.ets', line: 54 },
          },
        ],
      },
    },
  };
  const hmSession = createSurfaceTreeSession(harmonyBoard);
  const hmPayload = buildSurfaceNodePayload(hmSession, hitTestSurfacePoint(hmSession, 100, 700).node);
  assert.equal(hmPayload.unit, 'vp');
  assert.equal(hmPayload.sourceRef?.file, 'entry/src/main/ets/pages/DetailPage.ets');

  const rpxRect = toViewportPxRect({ x: 32, y: 100, w: 686, h: 88 }, 'rpx', { w: 375, designWidth: 750 });
  assert.deepEqual(rpxRect, { x: 16, y: 50, w: 343, h: 44 });

  const androidBoard = {
    id: 'android-list',
    device: { w: 360, h: 800 },
    source: {
      kind: 'native-app',
      platform: 'android',
      uiTree: {
        unit: 'dp',
        viewport: { w: 360, h: 800 },
        nodes: [
          {
            nodeId: 'kt-item',
            role: 'TextView',
            text: '订单编号',
            bounds: { x: 16, y: 60, w: 200, h: 24 },
            nativeLocator: { platform: 'android', resourceId: 'com.app:id/order_no', className: 'android.widget.TextView' },
            sourceRef: { file: 'app/src/main/java/com/app/OrderScreen.kt', line: 33 },
          },
        ],
      },
    },
  };
  const andSession = createSurfaceTreeSession(androidBoard);
  const andPayload = buildSurfaceNodePayload(andSession, hitTestSurfacePoint(andSession, 50, 70).node);
  assert.equal(andPayload.unit, 'dp');
  assert.equal(andPayload.sourceRef?.file, 'app/src/main/java/com/app/OrderScreen.kt');
});

test('[业务] SurfaceTreeOverlay 渲染零 iframe 选中框与角标', async () => {
  const { SurfaceTreeOverlay } = await loadBundledModule('src/review/surface-tree-overlay.jsx', { shimReactDom: true });
  const html = renderToStaticMarkup(React.createElement(SurfaceTreeOverlay, {
    board: iosBoard,
    interactive: true,
    selectedNodeId: 'pay-btn',
  }));
  assert.ok(!html.includes('<iframe'));
  assert.ok(html.includes('data-testid="surface-tree-overlay"'));
  assert.ok(html.includes('data-testid="surface-tree-selected-box"'));
  assert.ok(html.includes('data-node-id="pay-btn"'));
  assert.ok(html.includes('Button · 342×48 pt · CheckoutView.swift:88'));
});
