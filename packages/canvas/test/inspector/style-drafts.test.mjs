import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

async function withDom(run) {
  const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.requestAnimationFrame = cb => setTimeout(() => cb(Date.now()), 0);
  window.cancelAnimationFrame = id => clearTimeout(id);
  const keys = ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'matchMedia', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'];
  const prev = {};
  for (const k of keys) prev[k] = Object.getOwnPropertyDescriptor(globalThis, k);
  for (const [k, v] of [['window', window], ['document', document], ['HTMLElement', window.HTMLElement], ['Element', window.Element], ['Node', window.Node], ['Event', window.Event], ['MouseEvent', window.MouseEvent], ['matchMedia', window.matchMedia], ['ResizeObserver', window.ResizeObserver], ['requestAnimationFrame', window.requestAnimationFrame], ['cancelAnimationFrame', window.cancelAnimationFrame], ['IS_REACT_ACT_ENVIRONMENT', true]]) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  try {
    return await run({ window, document, act: React.act });
  } finally {
    for (const k of keys) {
      if (prev[k]) Object.defineProperty(globalThis, k, prev[k]);
      else delete globalThis[k];
    }
  }
}

function makeFrame(route, scrollX = 0, scrollY = 0, documentKey = {}) {
  const inspectListeners = new Set();
  return {
    ready: true,
    documentKey,
    state: { route, scrollX, scrollY },
    subscribeInspection(fn) {
      inspectListeners.add(fn);
      return () => inspectListeners.delete(fn);
    },
    emitInspect(msg) {
      for (const fn of [...inspectListeners]) fn(msg);
    },
    request: async () => ({}),
  };
}

function createFakeBridges() {
  const listeners = new Set();
  const frames = new Map();
  const stacks = new Map();
  let ver = 0;
  return {
    frames,
    stacks,
    get: id => frames.get(id) ?? null,
    getStack: id => stacks.get(id) ?? null,
    getLayer: (id, layerId) => frames.get(`${id}:${layerId}`) ?? frames.get(id) ?? null,
    entries: () => [...frames.entries()],
    version: () => ver,
    mount: () => () => {},
    mountLayer: () => () => {},
    syncStack() {},
    clearStack() {},
    markStackUnloaded() {},
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit() {
      ver += 1;
      for (const fn of [...listeners]) fn();
    },
  };
}

test('[业务] useStyleDrafts：预览态无草稿时画板滚动路由变更 → 宿主零重绘', async () => {
  await withDom(async ({ document, act }) => {
    const { useStyleDrafts } = await loadBundledModule('src/inspector/style-drafts.jsx', { jsx: 'automatic' });
    const bridges = createFakeBridges();
    bridges.frames.set('b1', makeFrame('/home'));
    bridges.frames.set('b2', makeFrame('/feed'));

    let renders = 0;
    const board = { id: 'b1', title: '首页', source: { kind: 'web' } };
    function Host({ mode }) {
      renders += 1;
      useStyleDrafts({ bridges, board, mode, active: true, sheetItems: [], sheetLoaded: true, boards: [board] });
      return null;
    }

    const root = createRoot(document.getElementById('root'));
    await act(async () => { root.render(React.createElement(Host, { mode: 'preview' })); });
    const baseline = renders;

    await act(async () => {
      for (let i = 1; i <= 8; i += 1) {
        bridges.frames.get('b1').state = { route: `/home?p=${i}`, scrollX: 0, scrollY: i * 120 };
        bridges.frames.get('b2').state = { route: `/feed?p=${i}`, scrollX: 0, scrollY: i * 80 };
        bridges.emit();
      }
    });
    assert.equal(renders, baseline, 'preview 态且无未发样式草稿时子画板高频滚动对宿主 0 重渲染');
    await act(async () => { root.unmount(); });
  });
});

test('[业务] useStyleDrafts：编辑态仅目标画板滚动重算锚点 → 无关画板零重绘', async () => {
  await withDom(async ({ document, act }) => {
    const { useStyleDrafts } = await loadBundledModule('src/inspector/style-drafts.jsx', { jsx: 'automatic' });
    const bridges = createFakeBridges();
    const doc1 = {};
    bridges.frames.set('b1', makeFrame('/home', 0, 0, doc1));
    bridges.frames.set('b2', makeFrame('/other'));

    let renders = 0;
    let latestStyles = null;
    const board = { id: 'b1', title: '首页', source: { kind: 'web' } };
    function Host() {
      renders += 1;
      latestStyles = useStyleDrafts({ bridges, board, onPick() {}, mode: 'edit', active: true, sheetItems: [], sheetLoaded: true, boards: [board] });
      return null;
    }

    const root = createRoot(document.getElementById('root'));
    await act(async () => { root.render(React.createElement(Host)); });
    await act(async () => {
      bridges.frames.get('b1').emitInspect({
        type: BRIDGE_PAGE_TYPES.INSPECT_SELECT,
        element: { selector: '#hero', tag: 'div', rect: { x: 10, y: 100, w: 200, h: 40 }, styles: {} },
      });
    });
    const afterSelectRenders = renders;
    assert.equal(latestStyles.anchorRect?.y, 100);

    await act(async () => {
      for (let i = 1; i <= 5; i += 1) {
        bridges.frames.get('b2').state = { route: '/other', scrollX: 0, scrollY: i * 90 };
        bridges.emit();
      }
    });
    assert.equal(renders, afterSelectRenders, '无关画板滚动不得击穿当前编辑画板宿主');

    await act(async () => {
      bridges.frames.get('b1').state = { route: '/home', scrollX: 0, scrollY: 35 };
      bridges.emit();
    });
    assert.ok(renders > afterSelectRenders, '目标编辑画板滚动正常触发窄选择器刷新');
    assert.equal(latestStyles.anchorRect?.y, 65);
    await act(async () => { root.unmount(); });
  });
});

test('[业务] LiveContent：无关画板页面栈变更 → 当前画板层容器零重绘', async () => {
  await withDom(async ({ document, act }) => {
    const { LiveContent } = await loadBundledModule('src/board/board-live-content.jsx', { jsx: 'automatic' });
    const bridges = createFakeBridges();
    bridges.stacks.set('b1', { activeTabId: 'home', activeLayerId: 'l1', depth: 1, minMountedIndex: 0, layers: [{ id: 'l1', url: 'http://127.0.0.1:4100/home' }] });
    bridges.stacks.set('b2', { activeTabId: 'me', activeLayerId: 'm1', depth: 1, minMountedIndex: 0, layers: [{ id: 'm1', url: 'http://127.0.0.1:4100/me' }] });
    bridges.frames.set('b1:l1', makeFrame('/home'));
    bridges.frames.set('b2:m1', makeFrame('/me'));

    const board = { id: 'b1', title: '首页', w: 390, h: 844, device: { top: 44, right: 0, bottom: 34, left: 0 }, source: { kind: 'web' } };
    const source = { url: 'http://127.0.0.1:4100/home', bridgeOrigin: 'http://127.0.0.1:4100' };
    const root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(React.createElement(LiveContent, {
        board, source, display: 'live', interactive: true, mode: 'preview', bridges,
        isPublicReview: true, tabBar: null, stackActive: true, disableSnapshots: true,
      }));
    });
    const firstLayerNode = document.querySelector('[data-stack-layer="0"]');
    assert.ok(firstLayerNode);

    let b1SubscribedRenders = 0;
    const origGetStack = bridges.getStack;
    bridges.getStack = id => {
      if (id === 'b1') b1SubscribedRenders += 1;
      return origGetStack(id);
    };

    await act(async () => {
      bridges.frames.get('b1:l1').state = { route: '/home', scrollX: 0, scrollY: 240 };
      bridges.stacks.set('b2', { activeTabId: 'me', activeLayerId: 'm2', depth: 2, minMountedIndex: 0, layers: [{ id: 'm1', url: 'http://127.0.0.1:4100/me' }, { id: 'm2', url: 'http://127.0.0.1:4100/settings' }] });
      bridges.emit();
    });
    // useSyncExternalStore 仅同步读取 selector 比对签名，签名未变不触发 LiveLayer 组件重渲染
    assert.equal(document.querySelectorAll('[data-stack-layer]').length, 1);
    assert.equal(document.querySelector('[data-stack-layer="0"]'), firstLayerNode);
    assert.ok(b1SubscribedRenders >= 1);
    await act(async () => { root.unmount(); });
  });
});
