import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { distCssHasRule } from '../helpers/dist-css-contract.mjs';
import { buildAndStop, canvasRoot, createNodeBundlePlugin } from '../helpers/esbuild-test-helper.mjs';

test('[样式] dist CSS 兜底规则在 data-board-glow=off 时仅隐藏画板光效与到达流光，不影响语音卡片光效', () => {
  assert.ok(
    distCssHasRule(/:root\[data-board-glow="?off"?\]\s+\.agent-board-aurora/, /display\s*:\s*none/),
    '应包含 :root[data-board-glow="off"] .agent-board-aurora { display: none } 规则',
  );
  assert.ok(
    distCssHasRule(/:root\[data-board-glow="?off"?\]\s+\.ui-board-arrival-glow/, /display\s*:\s*none/),
    '应包含 :root[data-board-glow="off"] .ui-board-arrival-glow { display: none } 规则',
  );
  assert.equal(
    distCssHasRule(/data-board-glow.*\.ui-voice-card-aurora/),
    false,
    '不应隐藏语音卡片光效 .ui-voice-card-aurora',
  );
});

async function loadFlowScene(nonce) {
  const result = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: [`${canvasRoot}/src/flow/flow-adapter.jsx`],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [
      createNodeBundlePlugin(),
      {
        name: 'external-compiler-runtime',
        setup(plugin) {
          plugin.onResolve({ filter: /^react-compiler-runtime$/ }, args => ({
            path: import.meta.resolve(args.path),
            external: true,
          }));
        },
      },
    ],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const code = `${result.outputFiles[0].text}\n// nonce: ${nonce}`;
  return import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
}

async function renderFlowSceneWithStorage(savedGlow, nonce, { overlays = true } = {}) {
  const { window } = parseHTML('<!doctype html><html><head></head><body><div class="workspace"><div id="root"></div></div></body></html>');
  const storage = new Map();
  if (savedGlow !== undefined) storage.set('miyoo-board-glow-enabled', savedGlow);
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { origin: 'http://127.0.0.1:1234', pathname: '/', search: '', hash: '' },
  });

  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const prevDescriptors = {};
  const keys = ['window', 'document', 'localStorage', 'HTMLElement', 'SVGElement', 'Element', 'Node', 'Event', 'MouseEvent', 'ResizeObserver', 'DOMMatrixReadOnly', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'MutationObserver', 'innerWidth', 'innerHeight'];
  for (const key of keys) prevDescriptors[key] = Object.getOwnPropertyDescriptor(globalThis, key);

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  for (const [key, val] of [
    ['window', window],
    ['document', window.document],
    ['localStorage', window.localStorage],
    ['HTMLElement', window.HTMLElement],
    ['SVGElement', window.SVGElement],
    ['Element', window.Element],
    ['Node', window.Node],
    ['Event', window.Event],
    ['MouseEvent', window.MouseEvent],
    ['getComputedStyle', () => ({ getPropertyValue: () => '' })],
    ['requestAnimationFrame', cb => setTimeout(cb, 0)],
    ['cancelAnimationFrame', id => clearTimeout(id)],
    ['DOMMatrixReadOnly', class DOMMatrixReadOnly { constructor() { this.m22 = 1; } }],
    ['MutationObserver', class MutationObserver { observe() {} disconnect() {} takeRecords() { return []; } }],
    ['ResizeObserver', class ResizeObserver { observe() {} unobserve() {} disconnect() {} }],
    ['innerWidth', 1440],
    ['innerHeight', 900],
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: val });
  }

  try {
    const mod = await loadFlowScene(nonce);
    assert.ok(mod.FlowScene, `should export FlowScene (${nonce})`);
    const board = {
      id: 'b1',
      title: '首页',
      x: 0,
      y: 0,
      w: 390,
      h: 844,
      device: { radius: 24, kind: 'phone' },
      source: { kind: 'placeholder' },
      'x-agent-status': 'building',
    };
    const scene = { id: 's1', boards: [board], edges: [], captions: [], elements: [] };
    const adapter = { initialViewport: { x: 0, y: 0, zoom: 1 }, init() {}, bindViewportStore() {} };
    const props = {
      adapter,
      scene,
      selected: 'b1',
      inspectedBoardId: null,
      onSelect() {},
      onInspectBoard() {},
      onFitSection() {},
      onFollow() {},
      overlays,
      onAnnotate: null,
      onUnbridgedEditAttempt() {},
      mode: 'preview',
      inspecting: false,
      sources: new Map(),
      live: new Map(),
      bridges: { get: () => null, getStack: () => null, subscribe: () => () => {}, version: () => 0 },
      agents: [{ agentId: 'a1', boardId: 'b1', name: 'Bot', action: 'editing' }],
      changeBatches: [],
      activeGlowBoardIds: new Set(['b1']),
      previews: [],
      identities: [],
      mocks: [],
      moving: null,
      movingSectionId: null,
      canMoveBoards: false,
      flowLinks: {
        followingLink: {
          linkId: 'l1',
          targetBoardId: 'b1',
          arrived: true,
          arrivalPoint: { x: 0, y: 422 },
          targetSide: 'left',
          seq: 1,
        },
        emphasis: { active: false },
      },
    };
    const rootEl = window.document.getElementById('root');
    const root = createRoot(rootEl);
    await act(async () => {
      root.render(React.createElement(mod.FlowScene, props));
    });
    const html = rootEl.innerHTML;
    const datasetBoardGlow = window.document.documentElement.dataset.boardGlow;
    const storedGlow = window.localStorage.getItem('miyoo-board-glow-enabled');
    await act(async () => {
      root.unmount();
    });
    return { html, datasetBoardGlow, storedGlow };
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct;
    for (const key of keys) {
      if (prevDescriptors[key]) Object.defineProperty(globalThis, key, prevDescriptors[key]);
      else delete globalThis[key];
    }
  }
}

test('[业务] FlowScene 读取 boardGlowEnabled 控制画板光效与到达流光挂载，不影响选中框与工作态', async () => {
  const on = await renderFlowSceneWithStorage('true', 'on');
  assert.equal(on.datasetBoardGlow, undefined);
  assert.match(on.html, /class="agent-board-aurora"/, '开启时应渲染 .agent-board-aurora');
  assert.match(on.html, /class="ui-board-arrival-glow"/, '开启时应渲染 .ui-board-arrival-glow');
  assert.match(on.html, /class="ui-board-selection"/, '开启时应保留选中框');
  assert.match(on.html, /data-agent-working/, '开启时应保留 data-agent-working');

  const off = await renderFlowSceneWithStorage('false', 'off');
  assert.equal(off.datasetBoardGlow, 'off');
  assert.equal(off.html.includes('agent-board-aurora'), false, '关闭时不应渲染 .agent-board-aurora');
  assert.equal(off.html.includes('ui-board-arrival-glow'), false, '关闭时不应渲染 .ui-board-arrival-glow');
  assert.match(off.html, /class="ui-board-selection"/, '关闭时应保留选中框');
  assert.match(off.html, /data-agent-working/, '关闭时应保留 data-agent-working');
});

test('[业务] FlowScene 在 boardGlowEnabled=true 但 overlays=false 时临时隐藏光效且不篡改全局偏好，切回 overlays=true 立即恢复', async () => {
  const hidden = await renderFlowSceneWithStorage('true', 'overlays-hidden', { overlays: false });
  assert.equal(hidden.datasetBoardGlow, undefined, '临时隐藏不应写入 data-board-glow="off"');
  assert.equal(hidden.storedGlow, 'true', '临时隐藏不应改写 localStorage 中的 miyoo-board-glow-enabled');
  assert.equal(hidden.html.includes('agent-board-aurora'), false, 'overlays=false 时不应渲染 .agent-board-aurora');
  assert.equal(hidden.html.includes('ui-board-arrival-glow'), false, 'overlays=false 时不应渲染 .ui-board-arrival-glow');
  assert.match(hidden.html, /class="ui-board-selection"/, 'overlays=false 时应保留选中框');
  assert.match(hidden.html, /data-agent-working/, 'overlays=false 时应保留 data-agent-working');

  const restored = await renderFlowSceneWithStorage('true', 'overlays-restored', { overlays: true });
  assert.equal(restored.datasetBoardGlow, undefined);
  assert.equal(restored.storedGlow, 'true');
  assert.match(restored.html, /class="agent-board-aurora"/, '切回 overlays=true 后应立即恢复 .agent-board-aurora');
  assert.match(restored.html, /class="ui-board-arrival-glow"/, '切回 overlays=true 后应立即恢复 .ui-board-arrival-glow');
});

test('[业务] Canvas 在 overlays=false 时不渲染 AgentCursorsLayer，切回 overlays=true 立即恢复', async () => {
  const { window } = parseHTML('<!doctype html><html><head></head><body><div class="workspace"><div id="root"></div></div></body></html>');
  const storage = new Map([['miyoo-board-glow-enabled', 'true']]);
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { origin: 'http://127.0.0.1:1234', pathname: '/', search: '', hash: '' },
  });

  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const prevDescriptors = {};
  const keys = ['window', 'document', 'localStorage', 'HTMLElement', 'SVGElement', 'Element', 'Node', 'Event', 'MouseEvent', 'ResizeObserver', 'DOMMatrixReadOnly', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'MutationObserver', 'innerWidth', 'innerHeight'];
  for (const key of keys) prevDescriptors[key] = Object.getOwnPropertyDescriptor(globalThis, key);

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  for (const [key, val] of [
    ['window', window],
    ['document', window.document],
    ['localStorage', window.localStorage],
    ['HTMLElement', window.HTMLElement],
    ['SVGElement', window.SVGElement],
    ['Element', window.Element],
    ['Node', window.Node],
    ['Event', window.Event],
    ['MouseEvent', window.MouseEvent],
    ['getComputedStyle', () => ({ getPropertyValue: () => '' })],
    ['requestAnimationFrame', cb => setTimeout(cb, 0)],
    ['cancelAnimationFrame', id => clearTimeout(id)],
    ['DOMMatrixReadOnly', class DOMMatrixReadOnly { constructor() { this.m22 = 1; } }],
    ['MutationObserver', class MutationObserver { observe() {} disconnect() {} takeRecords() { return []; } }],
    ['ResizeObserver', class ResizeObserver { observe() {} unobserve() {} disconnect() {} }],
    ['innerWidth', 1440],
    ['innerHeight', 900],
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: val });
  }

  try {
    const result = await buildAndStop({
      absWorkingDir: canvasRoot,
      entryPoints: [`${canvasRoot}/src/canvas/canvas.jsx`],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      plugins: [
        createNodeBundlePlugin(),
        {
          name: 'external-compiler-runtime',
          setup(plugin) {
            plugin.onResolve({ filter: /^react-compiler-runtime$/ }, args => ({
              path: import.meta.resolve(args.path),
              external: true,
            }));
          },
        },
      ],
      loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
    });
    const code = `${result.outputFiles[0].text}\n// nonce: canvas-overlays`;
    const mod = await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
    assert.ok(mod.Canvas);

    const board = {
      id: 'b1',
      title: '首页',
      x: 0,
      y: 0,
      w: 390,
      h: 844,
      device: { radius: 24, kind: 'phone' },
      source: { kind: 'placeholder' },
      'x-agent-status': 'building',
    };
    const scene = { id: 's1', boards: [board], edges: [], captions: [], elements: [] };
    const bridges = { get: () => null, getStack: () => null, entries: () => [], subscribe: () => () => {}, version: () => 0 };
    const baseProps = {
      data: { layout: { scenes: {} }, canvas: { scenes: {} } },
      model: null,
      scene,
      selected: ['b1'],
      inspectedBoardId: null,
      onSelect() {},
      onInspectBoard() {},
      onUnbridgedEditAttempt() {},
      active: true,
      onToggleOverlays() {},
      scope: 's1',
      cameraSession: { view: () => null, update() {}, read: () => null, save() {}, clear() {} },
      initialView: { x: 0, y: 0, s: 1 },
      cameraOrigin: null,
      title: '首页场景',
      mode: 'preview',
      onMode() {},
      review: { items: [], comments: [], active: null, draft: null, remove: null, parked: [], replies: { text() {}, enqueue() {}, remove() {}, get: () => undefined }, leave() {} },
      bridges,
      runtime: { identities: [], mocks: [], policy: { liveBudget: {} } },
      mobile: false,
      inspecting: false,
      boardFocus: null,
      boardMoves: { notice: '', start() {}, move() {}, end() {}, stop() {} },
      agents: [{ agentId: 'a1', boardId: 'b1', name: 'Bot', action: 'editing', active: true }],
      activeGlowBoardIds: ['b1'],
      canCollaborateAgent: true,
      canMoveBoards: false,
      canWriteAnnotation: false,
      canManageScenarios: false,
    };

    const rootEl = window.document.getElementById('root');
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(React.createElement(mod.Canvas, { ...baseProps, overlays: true }));
    });
    assert.match(rootEl.innerHTML, /class="agent-cursors-layer"/, 'overlays=true 时应渲染 AgentCursorsLayer');
    assert.match(rootEl.innerHTML, /class="agent-board-aurora"/, 'overlays=true 时应渲染 .agent-board-aurora');

    await act(async () => {
      root.render(React.createElement(mod.Canvas, { ...baseProps, overlays: false }));
    });
    assert.equal(rootEl.innerHTML.includes('agent-cursors-layer'), false, 'overlays=false 时不应渲染 AgentCursorsLayer');
    assert.equal(rootEl.innerHTML.includes('agent-board-aurora'), false, 'overlays=false 时不应渲染 .agent-board-aurora');
    assert.equal(window.localStorage.getItem('miyoo-board-glow-enabled'), 'true', '切换 overlays 不得修改 localStorage');

    await act(async () => {
      root.render(React.createElement(mod.Canvas, { ...baseProps, overlays: true }));
    });
    assert.match(rootEl.innerHTML, /class="agent-cursors-layer"/, '切回 overlays=true 后应立即恢复 AgentCursorsLayer');
    assert.match(rootEl.innerHTML, /class="agent-board-aurora"/, '切回 overlays=true 后应立即恢复 .agent-board-aurora');

    await act(async () => {
      root.unmount();
    });
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct;
    for (const key of keys) {
      if (prevDescriptors[key]) Object.defineProperty(globalThis, key, prevDescriptors[key]);
      else delete globalThis[key];
    }
  }
});

test('[回归] FlowScene 在 overlays true→false→true 切换期间保留 DOM 连线锚点，不发空 SYNC_LINK_ANCHORS 且首帧 d 完全一致', async () => {
  const { window } = parseHTML('<!doctype html><html><head></head><body><div class="workspace"><div id="root"></div></div></body></html>');
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: { getItem: () => 'true', setItem() {}, removeItem() {} },
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { origin: 'http://127.0.0.1:1234', pathname: '/', search: '', hash: '' },
  });

  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const prevDescriptors = {};
  const keys = ['window', 'document', 'localStorage', 'HTMLElement', 'SVGElement', 'Element', 'Node', 'Event', 'MouseEvent', 'ResizeObserver', 'DOMMatrixReadOnly', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'MutationObserver', 'innerWidth', 'innerHeight'];
  for (const key of keys) prevDescriptors[key] = Object.getOwnPropertyDescriptor(globalThis, key);

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  for (const [key, val] of [
    ['window', window],
    ['document', window.document],
    ['localStorage', window.localStorage],
    ['HTMLElement', window.HTMLElement],
    ['SVGElement', window.SVGElement],
    ['Element', window.Element],
    ['Node', window.Node],
    ['Event', window.Event],
    ['MouseEvent', window.MouseEvent],
    ['getComputedStyle', () => ({ getPropertyValue: () => '' })],
    ['requestAnimationFrame', cb => setTimeout(cb, 0)],
    ['cancelAnimationFrame', id => clearTimeout(id)],
    ['DOMMatrixReadOnly', class DOMMatrixReadOnly { constructor() { this.m22 = 1; } }],
    ['MutationObserver', class MutationObserver { observe() {} disconnect() {} takeRecords() { return []; } }],
    ['ResizeObserver', class ResizeObserver { observe() {} unobserve() {} disconnect() {} }],
    ['innerWidth', 1440],
    ['innerHeight', 900],
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: val });
  }

  try {
    const mod = await loadFlowScene('link-anchor-preserve');
    const syncCalls = [];
    const boardA = {
      id: 'b1',
      title: '列表页',
      x: 0,
      y: 0,
      w: 390,
      h: 844,
      device: { radius: 24, kind: 'phone' },
      source: { kind: 'url', url: 'http://127.0.0.1:4100/list' },
    };
    const boardB = {
      id: 'b2',
      title: '详情页',
      x: 560,
      y: 40,
      w: 390,
      h: 844,
      device: { radius: 24, kind: 'phone' },
      source: { kind: 'url', url: 'http://127.0.0.1:4100/detail' },
    };
    const edge = {
      id: 'e1',
      from: 'b1',
      to: 'b2',
      anchor: { selector: '#cta-btn' },
      label: '进入详情',
    };
    const scene = { id: 's1', boards: [boardA, boardB], edges: [edge], captions: [], elements: [] };
    const bridgeA = {
      ready: true,
      documentKey: 'doc-1',
      linkAnchors: {
        e1: {
          status: 'resolved',
          rect: { x: 40, y: 200, w: 120, h: 44 },
          viewport: { w: 390, h: 844 },
        },
      },
      request(cmd, payload) {
        syncCalls.push({ cmd, payload });
        return Promise.resolve({ ok: true });
      },
    };
    const bridges = {
      get: id => (id === 'b1' ? bridgeA : null),
      getStack: () => null,
      clearStack() {},
      mount: () => () => {},
      entries: () => [['b1', bridgeA]],
      subscribe: () => () => {},
      version: () => 1,
    };
    const adapter = { initialViewport: { x: 0, y: 0, zoom: 1 }, init() {}, bindViewportStore() {} };
    const baseProps = {
      adapter,
      scene,
      selected: null,
      inspectedBoardId: null,
      onSelect() {},
      onInspectBoard() {},
      onFitSection() {},
      onFollow() {},
      onAnnotate: null,
      onUnbridgedEditAttempt() {},
      mode: 'preview',
      inspecting: false,
      sources: new Map([['b1', { url: 'http://127.0.0.1:4100/list' }]]),
      live: new Map([['b1', 'live']]),
      bridges,
      agents: [],
      changeBatches: [],
      activeGlowBoardIds: null,
      previews: [],
      identities: [],
      mocks: [],
      moving: null,
      movingSectionId: null,
      canMoveBoards: false,
      flowLinks: { followingLink: null, emphasis: { active: false } },
    };

    const extractLeadPaths = () => [...window.document.querySelectorAll('.flow-link-lead')].map(el => el.getAttribute('d'));
    const extractLinkPaths = () => [...window.document.querySelectorAll('.flow-link-hit')].map(el => el.getAttribute('d'));

    const rootEl = window.document.getElementById('root');
    const root = createRoot(rootEl);

    try {
      await act(async () => {
        root.render(React.createElement(mod.FlowScene, { ...baseProps, overlays: true }));
      });
      const beforeLeads = extractLeadPaths();
      assert.ok(beforeLeads.length >= 1 && beforeLeads.every(Boolean), '初始 overlays=true 应渲染出 .flow-link-lead 及其 d 路径');
      assert.equal(syncCalls.some(call => Array.isArray(call.payload?.anchors) && call.payload.anchors.length === 0), false);

      const callsBeforeHide = syncCalls.length;
      await act(async () => {
        root.render(React.createElement(mod.FlowScene, { ...baseProps, overlays: false }));
      });
      assert.deepEqual(extractLeadPaths(), [], 'overlays=false 时不应渲染 .flow-link-lead');
      assert.deepEqual(extractLinkPaths(), [], 'overlays=false 时不应渲染连线');
      assert.equal(syncCalls.length, callsBeforeHide, '隐藏覆盖层时不应再触发 SYNC_LINK_ANCHORS 请求');
      assert.equal(
        syncCalls.some(call => Array.isArray(call.payload?.anchors) && call.payload.anchors.length === 0),
        false,
        '绝不能向 bridge 发送 { anchors: [] } 清空锚点缓存',
      );

      await act(async () => {
        root.render(React.createElement(mod.FlowScene, { ...baseProps, overlays: true }));
      });
      assert.deepEqual(extractLeadPaths(), beforeLeads, '切回 overlays=true 首帧 .flow-link-lead d 应与隐藏前完全一致');
      assert.equal(syncCalls.length, callsBeforeHide, '切回 overlays=true 时不应重新发起 SYNC_LINK_ANCHORS');
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct;
    for (const key of keys) {
      if (prevDescriptors[key]) Object.defineProperty(globalThis, key, prevDescriptors[key]);
      else delete globalThis[key];
    }
  }
});

test('[业务] FlowScene：画布失活或离屏卸载极光层 → 释放 WebGL2 着色器槽位', async () => {
  const { window } = parseHTML('<!doctype html><html><head></head><body><div class="workspace"><div id="root"></div></div></body></html>');
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: { getItem: () => 'true', setItem() {}, removeItem() {} },
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { origin: 'http://127.0.0.1:1234', pathname: '/', search: '', hash: '' },
  });

  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const prevDescriptors = {};
  const keys = ['window', 'document', 'localStorage', 'HTMLElement', 'SVGElement', 'Element', 'Node', 'Event', 'MouseEvent', 'ResizeObserver', 'DOMMatrixReadOnly', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'MutationObserver', 'innerWidth', 'innerHeight'];
  for (const key of keys) prevDescriptors[key] = Object.getOwnPropertyDescriptor(globalThis, key);

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  for (const [key, val] of [
    ['window', window],
    ['document', window.document],
    ['localStorage', window.localStorage],
    ['HTMLElement', window.HTMLElement],
    ['SVGElement', window.SVGElement],
    ['Element', window.Element],
    ['Node', window.Node],
    ['Event', window.Event],
    ['MouseEvent', window.MouseEvent],
    ['getComputedStyle', () => ({ getPropertyValue: () => '' })],
    ['requestAnimationFrame', cb => setTimeout(cb, 0)],
    ['cancelAnimationFrame', id => clearTimeout(id)],
    ['DOMMatrixReadOnly', class DOMMatrixReadOnly { constructor() { this.m22 = 1; } }],
    ['MutationObserver', class MutationObserver { observe() {} disconnect() {} takeRecords() { return []; } }],
    ['ResizeObserver', class ResizeObserver { observe() {} unobserve() {} disconnect() {} }],
    ['innerWidth', 1440],
    ['innerHeight', 900],
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: val });
  }

  try {
    const mod = await loadFlowScene('active-offscreen-glow');
    const onScreenBoard = {
      id: 'b-on',
      title: '视口内画板',
      x: 40,
      y: 40,
      w: 390,
      h: 844,
      device: { radius: 24, kind: 'phone' },
      source: { kind: 'placeholder' },
      'x-agent-status': 'building',
    };
    const offScreenBoard = {
      id: 'b-off',
      title: '视口外保活画板',
      x: 4200,
      y: 4200,
      w: 390,
      h: 844,
      device: { radius: 24, kind: 'phone' },
      source: { kind: 'placeholder' },
      'x-agent-status': 'building',
    };
    const scene = { id: 's-glow', boards: [onScreenBoard, offScreenBoard], edges: [], captions: [], elements: [] };
    const adapter = {
      initialViewport: { x: 0, y: 0, zoom: 1 },
      init() {},
      bindViewportStore(store) {
        store?.setState?.({ width: 1440, height: 900, transform: [0, 0, 1] });
      },
    };
    const baseProps = {
      adapter,
      scene,
      selected: null,
      inspectedBoardId: null,
      onSelect() {},
      onInspectBoard() {},
      onFitSection() {},
      onFollow() {},
      overlays: true,
      onAnnotate: null,
      onUnbridgedEditAttempt() {},
      mode: 'preview',
      inspecting: false,
      sources: new Map([
        ['b-on', { url: 'http://127.0.0.1:4100/on', offline: true }],
        ['b-off', { url: 'http://127.0.0.1:4100/off', offline: true }],
      ]),
      live: new Map([['b-on', 'live'], ['b-off', 'warm']]),
      bridges: { get: () => null, getStack: () => null, clearStack() {}, markStackUnloaded() {}, mount: () => () => {}, entries: () => [], subscribe: () => () => {}, version: () => 0 },
      agents: [
        { agentId: 'a1', boardId: 'b-on', name: 'Bot', action: 'editing' },
        { agentId: 'a2', boardId: 'b-off', name: 'Bot2', action: 'editing' },
      ],
      changeBatches: [],
      activeGlowBoardIds: new Set(['b-on', 'b-off']),
      previews: [],
      identities: [],
      mocks: [],
      moving: null,
      movingSectionId: null,
      canMoveBoards: false,
      flowLinks: { followingLink: null, emphasis: { active: false } },
    };

    const rootEl = window.document.getElementById('root');
    const root = createRoot(rootEl);
    await act(async () => {
      root.render(React.createElement(mod.FlowScene, { ...baseProps, active: true }));
    });
    const onEl = rootEl.querySelector('[data-board="b-on"]');
    const offEl = rootEl.querySelector('[data-board="b-off"]');
    assert.ok(onEl && offEl, '视口内与 warm 保活离屏画板节点均已挂载');
    assert.ok(onEl.querySelector('.agent-board-aurora'), 'active=true 且视口内画板挂载极光层');
    assert.equal(offEl.querySelector('.agent-board-aurora'), null, '离屏保活画板立即卸载极光层释放 WebGL2 槽位');

    await act(async () => {
      root.render(React.createElement(mod.FlowScene, { ...baseProps, active: false }));
    });
    assert.equal(rootEl.querySelectorAll('.agent-board-aurora').length, 0, '画布失活休眠时全部画板立即卸载极光层');

    await act(async () => {
      root.render(React.createElement(mod.FlowScene, { ...baseProps, active: true }));
    });
    assert.equal(rootEl.querySelectorAll('.agent-board-aurora').length, 1, '画布恢复活跃后仅视口内画板恢复极光层');
    await act(async () => { root.unmount(); });
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct;
    for (const key of keys) {
      if (prevDescriptors[key]) Object.defineProperty(globalThis, key, prevDescriptors[key]);
      else delete globalThis[key];
    }
  }
});
