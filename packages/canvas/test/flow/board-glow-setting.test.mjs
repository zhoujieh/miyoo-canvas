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

async function renderFlowSceneWithStorage(savedGlow, nonce) {
  const { window } = parseHTML('<!doctype html><html><head></head><body><div id="root"></div></body></html>');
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

  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const prevDescriptors = {};
  const keys = ['window', 'document', 'localStorage', 'HTMLElement', 'SVGElement', 'Element', 'Node', 'Event', 'MouseEvent', 'ResizeObserver', 'DOMMatrixReadOnly', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'MutationObserver'];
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
      overlays: false,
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
    await act(async () => {
      root.unmount();
    });
    return { html, datasetBoardGlow };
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
