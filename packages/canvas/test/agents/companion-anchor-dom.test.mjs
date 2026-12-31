// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { createCanvasCameraStore } from '../../src/canvas/canvas-camera-store.mjs';

test('[业务] companion-anchor-dom：真实 .workspace-left-shell / .workspace-right-pane 与 data-collapsed 触发场景行测量及壳层重测', async () => {
  const {
    measureSceneNavItemRect,
    observeWorkspaceChrome,
  } = await loadBundledModule('src/agents/companion-anchor-dom.mjs', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const prevCss = globalThis.CSS;
  try {
    globalThis.CSS = /** @type {any} */ ({ escape: (/** @type {any} */ v) => String(v) });
    let leftCollapsed = false;
    let rightCollapsed = false;
    const leftRect = () => (leftCollapsed
      ? { left: 0, top: 0, right: 48, bottom: 720, width: 48, height: 720 }
      : { left: 0, top: 0, right: 240, bottom: 720, width: 240, height: 720 });
    const rightRect = () => (rightCollapsed
      ? { left: 1280, top: 0, right: 1280, bottom: 720, width: 0, height: 720 }
      : { left: 960, top: 0, right: 1280, bottom: 720, width: 320, height: 720 });
    const sceneRowRect = { left: 12, top: 152, right: 228, bottom: 184, width: 216, height: 32 };

    const scenesContainer = {
      querySelector: (/** @type {string} */ sel) => (sel === '[data-scene-order-id="scene-real"]' ? { getBoundingClientRect: () => sceneRowRect } : null),
    };
    const leftShell = {
      id: 'left-shell',
      hasAttribute: () => false,
      getAttribute: (/** @type {string} */ attr) => (attr === 'data-collapsed' ? (leftCollapsed ? 'true' : 'false') : null),
      getBoundingClientRect: leftRect,
      querySelector: (/** @type {string} */ sel) => (sel === '.workspace-left-scenes' ? scenesContainer : null),
    };
    const rightPane = {
      id: 'right-pane',
      hasAttribute: () => false,
      getAttribute: (/** @type {string} */ attr) => (attr === 'data-collapsed' ? (rightCollapsed ? 'true' : 'false') : null),
      getBoundingClientRect: rightRect,
    };
    const mockDoc = {
      querySelector: (/** @type {string} */ sel) => {
        if (sel.includes('.workspace-left-shell')) return leftShell;
        if (sel.includes('.workspace-right-pane')) return rightPane;
        return null;
      },
    };

    // 展开态优先命中 .workspace-left-shell 内的 .workspace-left-scenes 场景行
    const expandedRect = measureSceneNavItemRect('scene-real', mockDoc);
    assert.deepEqual(expandedRect, { left: 12, top: 152, right: 228, bottom: 184, width: 216, height: 32 });

    // 左栏折叠（data-collapsed="true"）时不返回场景行矩形
    leftCollapsed = true;
    assert.equal(measureSceneNavItemRect('scene-real', mockDoc), null);
    leftCollapsed = false;

    // observeWorkspaceChrome 必须同时观察 .workspace-left-shell 与 .workspace-right-pane 且包含 data-collapsed 过滤
    /** @type {Array<{ target: any, filter: string[] }>} */
    const mutObserved = [];
    /** @type {any[]} */
    const resizeObserved = [];
    /** @type {any} */
    let mutCb = null;
    /** @type {any} */
    let resizeCb = null;
    class FakeMutationObserver {
      constructor(/** @type {any} */ cb) { mutCb = cb; }
      observe(/** @type {any} */ target, /** @type {any} */ opts) { mutObserved.push({ target, filter: opts?.attributeFilter ?? [] }); }
      disconnect() {}
    }
    class FakeResizeObserver {
      constructor(/** @type {any} */ cb) { resizeCb = cb; }
      observe(/** @type {any} */ target) { resizeObserved.push(target); }
      disconnect() {}
    }
    const plane = {
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ left: 240, top: 0, width: 720, height: 720, right: 960, bottom: 720 }),
    };
    /** @type {Array<() => void>} */
    const frames = [];
    /** @type {any[]} */
    const remeasures = [];
    const dispose = observeWorkspaceChrome({
      plane,
      doc: mockDoc,
      win: { addEventListener: () => {}, removeEventListener: () => {} },
      cameraStore: createCanvasCameraStore({ x: 0, y: 0, zoom: 1, moving: false }),
      onRemeasure: (/** @type {any} */ info) => remeasures.push(info),
      MutationObserverCtor: FakeMutationObserver,
      ResizeObserverCtor: FakeResizeObserver,
      scheduleFrame: (/** @type {any} */ cb) => { frames.push(cb); return frames.length; },
      cancelFrame: () => {},
    });

    const leftMut = mutObserved.find(entry => entry.target === leftShell);
    const rightMut = mutObserved.find(entry => entry.target === rightPane);
    assert.ok(leftMut, '应观察 .workspace-left-shell 属性变更');
    assert.ok(rightMut, '应观察 .workspace-right-pane 属性变更');
    assert.equal(leftMut.filter.includes('data-collapsed'), true);
    assert.equal(rightMut.filter.includes('data-collapsed'), true);
    assert.equal(resizeObserved.includes(leftShell), true);
    assert.equal(resizeObserved.includes(rightPane), true);

    // 消耗初始帧后，触发 data-collapsed 变更与分屏拖拽改宽都能实时刷新 chromeRects 并派发重测
    frames.shift()?.();
    assert.equal(remeasures.at(-1).snapshot.chromeRects.leftPanelRect.width, 240);
    assert.equal(remeasures.at(-1).snapshot.chromeRects.inspectorRect.width, 320);

    leftCollapsed = true;
    mutCb([{ target: leftShell, attributeName: 'data-collapsed' }]);
    assert.equal(frames.length, 1);
    frames.shift()?.();
    assert.equal(remeasures.at(-1).bumpLayout, true);
    assert.equal(remeasures.at(-1).snapshot.chromeRects.leftPanelRect.width, 48);

    rightCollapsed = true;
    resizeCb([]);
    assert.equal(frames.length, 1);
    frames.shift()?.();
    assert.equal(remeasures.at(-1).snapshot.chromeRects.inspectorRect, null);
    dispose();
  } finally {
    globalThis.CSS = prevCss;
  }
});
