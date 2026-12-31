import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

async function withRafDom(run) {
  const { window, document } = parseHTML('<!doctype html><html><body><div class="canvas-plane" id="plane"><div data-element="el-1"></div><div id="root"></div></div></body></html>');
  window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  const rafQueue = [];
  let rafSeq = 0;
  window.requestAnimationFrame = cb => {
    const id = ++rafSeq;
    rafQueue.push({ id, cb });
    return id;
  };
  window.cancelAnimationFrame = id => {
    const idx = rafQueue.findIndex(item => item.id === id);
    if (idx >= 0) rafQueue.splice(idx, 1);
  };
  const roInstances = [];
  window.ResizeObserver = class {
    constructor(cb) { this.cb = cb; roInstances.push(this); }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const keys = ['window', 'document', 'HTMLElement', 'SVGElement', 'Element', 'Node', 'Event', 'MouseEvent', 'CSS', 'getComputedStyle', 'matchMedia', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'];
  const prev = {};
  for (const k of keys) prev[k] = Object.getOwnPropertyDescriptor(globalThis, k);
  const fakeStyle = () => ({ getPropertyValue: () => '' });
  window.getComputedStyle = fakeStyle;
  for (const [k, v] of [['window', window], ['document', document], ['HTMLElement', window.HTMLElement], ['SVGElement', window.SVGElement], ['Element', window.Element], ['Node', window.Node], ['Event', window.Event], ['MouseEvent', window.MouseEvent], ['CSS', { escape: s => String(s) }], ['getComputedStyle', fakeStyle], ['matchMedia', window.matchMedia], ['ResizeObserver', window.ResizeObserver], ['requestAnimationFrame', window.requestAnimationFrame], ['cancelAnimationFrame', window.cancelAnimationFrame], ['IS_REACT_ACT_ENVIRONMENT', true]]) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  try {
    return await run({ window, document, rafQueue, roInstances, act: React.act });
  } finally {
    for (const k of keys) {
      if (prev[k]) Object.defineProperty(globalThis, k, prev[k]);
      else delete globalThis[k];
    }
  }
}

function createFakeStore(initial = {}) {
  const listeners = new Set();
  let state = initial;
  return {
    getSnapshot: () => state,
    setState(patch) { state = { ...state, ...patch }; for (const fn of [...listeners]) fn(); },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

test('[业务] AgentCursorsLayer：静止零 rAF 空转与纯代数避障 → 多源变更单帧合并', async () => {
  await withRafDom(async ({ document, rafQueue, act }) => {
    const { AgentCursorsLayer } = await loadBundledModule('src/agents/agent-cursors.jsx', { jsx: 'automatic' });
    const plane = document.getElementById('plane');
    Object.defineProperty(plane, 'clientWidth', { configurable: true, value: 1200 });
    Object.defineProperty(plane, 'clientHeight', { configurable: true, value: 800 });
    plane.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 });

    let pinDomQueries = 0;
    const origQsa = document.querySelectorAll.bind(document);
    document.querySelectorAll = sel => {
      if (String(sel).includes('canvas-screen-pin')) pinDomQueries += 1;
      return origQsa(sel);
    };

    const cameraBase = createFakeStore({ x: 0, y: 0, zoom: 1, moving: false });
    const cameraStore = {
      ...cameraBase,
      getPlane: () => plane,
      worldToScreen: (wx, wy) => ({ x: wx + cameraBase.getSnapshot().x, y: wy + cameraBase.getSnapshot().y }),
    };
    let projectedPins = [{ x: 224, y: 230 }];
    const anchorBase = createFakeStore({ epoch: 1 });
    const anchorStore = {
      ...anchorBase,
      projectVisiblePinPoints: () => projectedPins,
    };

    const scene = { id: 's1', boards: [{ id: 'b1', x: 100, y: 100, w: 300, h: 500 }] };
    const agents = [{ agentId: 'a1', boardId: 'b1', x: 0.35, y: 0.22, name: 'Codex', action: 'editing', active: true }];

    const root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(React.createElement(AgentCursorsLayer, { agents, scene, cameraStore, anchorStore }));
    });
    // 冲刷第三方 Motion 挂载首帧，验证冲刷后彻底归零、绝无自递归死循环
    await act(async () => {
      for (let guard = 0; guard < 5 && rafQueue.length > 0; guard += 1) {
        const batch = rafQueue.splice(0, rafQueue.length);
        for (const item of batch) item.cb(16 * (guard + 1));
      }
    });

    assert.equal(rafQueue.length, 0, '静止挂载稳定后主线程不得自递归调度任何 rAF');
    assert.equal(pinDomQueries, 0, '标题避障不得扫描 document.querySelectorAll(.canvas-screen-pin)');

    await act(async () => {
      projectedPins = [{ x: 260, y: 245 }];
      cameraBase.setState({ x: 12, y: 8 });
      cameraBase.setState({ x: 24, y: 16 });
      anchorBase.setState({ epoch: 2 });
    });
    assert.equal(rafQueue.length, 1, '同帧多次相机与锚点通知仅合并调度 1 次 rAF');

    await act(async () => {
      const next = rafQueue.shift();
      next.cb(16);
    });
    assert.equal(rafQueue.length, 0, '单帧测量完成后立即归零，不产生自递归尾帧');
    assert.equal(pinDomQueries, 0);
    await act(async () => { root.unmount(); });
  });
});

test('[业务] FreeTextToolbar：静止挂载零 rAF 循环 → 相机与锚点连发合并单帧测量', async () => {
  await withRafDom(async ({ document, rafQueue, act }) => {
    const { FreeTextToolbar } = await loadBundledModule('src/canvas/free-text-toolbar.jsx', { jsx: 'automatic' });
    const plane = document.getElementById('plane');
    const target = plane.querySelector('[data-element="el-1"]');
    let targetLeft = 180;
    let targetTop = 140;
    Object.defineProperty(plane, 'clientWidth', { configurable: true, value: 1000 });
    Object.defineProperty(plane, 'clientHeight', { configurable: true, value: 700 });
    Object.defineProperty(target, 'clientWidth', { configurable: true, value: 160 });
    Object.defineProperty(target, 'clientHeight', { configurable: true, value: 36 });
    plane.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 700, width: 1000, height: 700 });
    target.getBoundingClientRect = () => ({ left: targetLeft, top: targetTop, right: targetLeft + 160, bottom: targetTop + 36, width: 160, height: 36 });

    const cameraStore = createFakeStore({ zoom: 1 });
    const anchorStore = createFakeStore({ rev: 0 });
    const area = { current: plane };

    const root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(React.createElement(FreeTextToolbar, {
        area, id: 'el-1', fontSize: 18, cameraStore, anchorStore, onChange() {},
      }));
    });

    const toolbar = document.querySelector('[data-testid="free-text-toolbar"]');
    assert.ok(toolbar, '首帧同步测量并渲染自由文本工具条');
    await act(async () => {
      for (let guard = 0; guard < 5 && rafQueue.length > 0; guard += 1) {
        const batch = rafQueue.splice(0, rafQueue.length);
        for (const item of batch) item.cb(16 * (guard + 1));
      }
    });
    assert.equal(rafQueue.length, 0, '静止挂载稳定后不得留下自递归 rAF');

    targetLeft = 260;
    targetTop = 220;
    await act(async () => {
      cameraStore.setState({ zoom: 1.25 });
      anchorStore.setState({ rev: 1 });
      cameraStore.setState({ zoom: 1.5 });
    });
    assert.equal(rafQueue.length, 1, '多源连续变更合并为单帧 rAF');

    await act(async () => { rafQueue.shift().cb(32); });
    assert.equal(rafQueue.length, 0, '刷新后主线程恢复 0 rAF 静止态');
    assert.match(document.querySelector('[data-testid="free-text-toolbar"]').getAttribute('style') || '', /left:\s*260px/);
    await act(async () => { root.unmount(); });
  });
});

test('[业务] useAgentElementBoxes：传入空数组休眠 → 停掉跨桥元素轮询', async () => {
  await withRafDom(async ({ document, act }) => {
    const { useAgentElementBoxes } = await loadBundledModule('src/agents/agent-cursors.jsx', { jsx: 'automatic' });
    let bridgeRequests = 0;
    const bridges = {
      get: () => ({
        ready: true,
        async request() {
          bridgeRequests += 1;
          return { rect: { x: 10, y: 20, w: 100, h: 40 }, viewport: { w: 390, h: 844 } };
        },
      }),
    };
    const scene = { id: 's1', boards: [{ id: 'b1', x: 0, y: 0, w: 390, h: 844 }] };
    const activeAgents = [{ agentId: 'a1', boardId: 'b1', selector: '#cta', active: true }];
    const emptyAgents = [];

    function Probe({ agents }) {
      useAgentElementBoxes({ agents, scene, bridges, planeRef: { current: document.getElementById('plane') } });
      return null;
    }

    const root = createRoot(document.getElementById('root'));
    try {
      await act(async () => { root.render(React.createElement(Probe, { agents: emptyAgents })); });
      assert.equal(bridgeRequests, 0, '休眠态传入空数组时 0 跨桥请求');

      await act(async () => { root.render(React.createElement(Probe, { agents: activeAgents })); });
      assert.ok(bridgeRequests >= 1, '活跃态立即发起首轮测量');

      await act(async () => { root.render(React.createElement(Probe, { agents: emptyAgents })); });
      const countAfterSleep = bridgeRequests;
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(bridgeRequests, countAfterSleep, '切回休眠后停止定时器不再跨桥轮询');
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});
