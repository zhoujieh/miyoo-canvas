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
import { buildAndStop, canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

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

test('[业务] SurfaceTreeOverlay 受控 selectedNodeId 传 null 时彻底清除选中框，非受控省略时维持内部选态（#130）', async t => {
  const prevHook = globalThis.__miyooSurfaceOverlayTestReact;
  t.after(() => {
    if (prevHook === undefined) delete globalThis.__miyooSurfaceOverlayTestReact;
    else globalThis.__miyooSurfaceOverlayTestReact = prevHook;
  });

  const built = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/review/surface-tree-overlay.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    plugins: [{
      name: 'surface-overlay-react-mock',
      setup(plugin) {
        plugin.onResolve({ filter: /\.css$/ }, args => ({ path: args.path, namespace: 'ignore-css' }));
        plugin.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({ contents: '', loader: 'js' }));
        plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react', namespace: 'mock-react' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-react' }, () => ({
          contents: `
            const g = () => globalThis.__miyooSurfaceOverlayTestReact;
            export const Fragment = Symbol.for('react.fragment');
            export const createElement = (type, props, ...children) => ({ type, props: { ...(props || {}), children } });
            export const useState = init => g().useState(init);
            export const useRef = init => g().useRef(init);
            export const useMemo = fn => fn();
            export const useCallback = fn => fn;
            export default { Fragment, createElement, useState, useRef, useMemo, useCallback };
          `,
          loader: 'js',
        }));
      },
    }],
    loader: { '.jsx': 'jsx', '.css': 'empty' },
  });
  const { SurfaceTreeOverlay } = await import(
    `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`
  );

  function createHarness() {
    const states = [];
    const refs = [];
    return {
      refs,
      render(props) {
        let sIdx = 0;
        let rIdx = 0;
        globalThis.__miyooSurfaceOverlayTestReact = {
          useState(init) {
            const idx = sIdx++;
            if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
            const set = next => { states[idx] = typeof next === 'function' ? next(states[idx]) : next; };
            return [states[idx], set];
          },
          useRef(init) {
            const idx = rIdx++;
            if (!(idx in refs)) refs[idx] = { current: init };
            return refs[idx];
          },
        };
        const expand = node => {
          if (!node || typeof node !== 'object') return node;
          if (typeof node.type === 'function') return expand(node.type(node.props));
          const ch = Array.isArray(node.props?.children) ? node.props.children.map(expand) : expand(node.props?.children);
          return { ...node, props: { ...node.props, children: ch } };
        };
        return expand(SurfaceTreeOverlay(props));
      },
    };
  }

  const findByTestId = (node, id) => {
    if (!node || typeof node !== 'object') return null;
    if (node.props?.['data-testid'] === id) return node;
    const list = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children];
    for (const child of list) {
      const hit = findByTestId(child, id);
      if (hit) return hit;
    }
    return null;
  };

  // 1) 受控模式（父级显式传 null -> 点击 -> 传 'pay-btn' -> Esc/失焦传回 null）：绝不残留僵尸蓝框
  const controlled = createHarness();
  let picked = null;
  let tree = controlled.render({ board: iosBoard, interactive: true, selectedNodeId: null, onSelectNode: p => { picked = p.nodeId; } });
  controlled.refs[0].current = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) };
  tree.props.onClick({ clientX: 100, clientY: 220, stopPropagation() {} });
  assert.equal(picked, 'pay-btn');

  // 父级仍传 null（例如 preview 未进编辑）时不应显示内部选中框
  tree = controlled.render({ board: iosBoard, interactive: true, selectedNodeId: null });
  assert.equal(findByTestId(tree, 'surface-tree-selected-box'), null);

  // 父级传入 'pay-btn' 显示选中框；随后按 Esc / 失焦画板传回 null 立刻消失
  tree = controlled.render({ board: iosBoard, interactive: true, selectedNodeId: 'pay-btn' });
  assert.equal(findByTestId(tree, 'surface-tree-selected-box')?.props['data-node-id'], 'pay-btn');
  tree = controlled.render({ board: iosBoard, interactive: true, selectedNodeId: null });
  assert.equal(findByTestId(tree, 'surface-tree-selected-box'), null);

  // 2) 非受控模式（省略 selectedNodeId）维持内部点击选中态
  const uncontrolled = createHarness();
  tree = uncontrolled.render({ board: iosBoard, interactive: true });
  uncontrolled.refs[0].current = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) };
  tree.props.onClick({ clientX: 100, clientY: 220, stopPropagation() {} });
  tree = uncontrolled.render({ board: iosBoard, interactive: true });
  assert.equal(findByTestId(tree, 'surface-tree-selected-box')?.props['data-node-id'], 'pay-btn');
});
