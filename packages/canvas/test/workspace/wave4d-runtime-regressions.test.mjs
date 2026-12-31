import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import React from 'react';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { createCommandBus } from '../../src/lib/command-bus.mjs';
import { createWorkspaceStore } from '../../src/workspace/workspace-store.mjs';

const canvasRoot = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

async function withMockDom(run) {
  const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const { window, document } = dom;
  window.requestAnimationFrame = cb => setTimeout(() => cb(Date.now()), 0);
  window.cancelAnimationFrame = id => clearTimeout(id);
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} disconnect() {} };
  window.localStorage = (() => {
    const map = new Map();
    return {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)); },
      removeItem: k => { map.delete(k); },
    };
  })();
  const prev = {};
  const nextGlobals = {
    window, document, HTMLElement: window.HTMLElement, Element: window.Element,
    Node: window.Node, Event: window.Event, KeyboardEvent: window.Event,
    MouseEvent: window.MouseEvent, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
    matchMedia: window.matchMedia, ResizeObserver: window.ResizeObserver,
    getComputedStyle: window.getComputedStyle?.bind(window) ?? (() => ({ paddingInlineStart: '0px', paddingLeft: '0px' })),
  };
  for (const [k, v] of Object.entries(nextGlobals)) {
    prev[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ state: 'ready', supported: true }) });
  try {
    const { createRoot } = await import('react-dom/client');
    return await run({ window, document, createRoot, act: React.act });
  } finally {
    globalThis.fetch = prevFetch;
    for (const [k, desc] of Object.entries(prev)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  }
}

test('[回归] useVoiceComment 与 useVoiceInlineSession 多次重渲染零无限循环且仅在真实卸载时清理', async () => {
  await withMockDom(async ({ document, createRoot, act }) => {
    const { useVoiceComment } = await loadBundledModule(`${canvasRoot}/src/review/use-voice-comment.jsx`, { jsx: 'automatic' });
    let renderCount = 0;
    const seenResetFns = new Set();
    const seenHotwordsFns = new Set();

    function Harness({ tick }) {
      renderCount += 1;
      const voice = useVoiceComment({
        serverMode: 'local',
        currentSceneTabId: 'scene-1',
        mode: 'preview',
        voiceSummarizeEnabled: false,
      });
      seenResetFns.add(voice.resetLiveDraft);
      seenHotwordsFns.add(voice.setHotwordsContextProvider);
      return React.createElement('div', { 'data-tick': tick }, voice.state.phase);
    }

    const root = createRoot(document.getElementById('root'));
    await act(async () => { root.render(React.createElement(Harness, { tick: 1 })); });
    for (let i = 2; i <= 6; i += 1) {
      await act(async () => { root.render(React.createElement(Harness, { tick: i })); });
    }
    assert.ok(renderCount <= 12, `不应触发 React #185 无限渲染，实际渲染 ${renderCount} 次`);
    assert.equal(seenResetFns.size, 1, 'resetLiveDraft 回调引用应保持稳定');
    assert.equal(seenHotwordsFns.size, 1, 'setHotwordsContextProvider 回调引用应保持稳定');
    await act(async () => { root.unmount(); });
  });
});

test('[回归] useWorkspaceBusWiring 重复渲染零多余 workspaceStore notify 且 reqBoardContext 始终可读最新值', async () => {
  await withMockDom(async ({ document, createRoot, act }) => {
    const { useWorkspaceBusWiring } = await loadBundledModule(`${canvasRoot}/src/workspace/use-workspace-bus-wiring.jsx`, { jsx: 'automatic' });
    const workspaceStore = createWorkspaceStore('proj-test');
    const commandBus = createCommandBus();
    let notifyCount = 0;
    const unsub = workspaceStore.subscribe(() => { notifyCount += 1; });

    function Harness({ tick }) {
      useWorkspaceBusWiring({
        workspaceStore,
        commandBus,
        layout: { rightPane: { fullscreen: false }, toggleRightFullscreen() {}, openTab() {}, closeTabsByKind() {}, renameTab() {} },
        model: null,
        entries: [],
        current: { id: 'scene-1', title: `场景 ${tick}` },
        chooseScene() {},
        locateBoard: () => false,
        selectionMode: { mode: 'preview', selected: 'b1', selectedSection: null, selectedList: ['b1'], selectBoard() {}, clearMultiSelection() {}, changeMode() {} },
        panelToggles: { inspectorPinned: false, inspectorOpen: false, showingBoard: false, drawerLayout: false, helpOpen: false, setNavigation() {}, setTemporaryScenes() {}, setInspectorVisibility() {} },
        changeSheet: { open: false, setOpen() {} },
        review: { leave() {}, dismissExpanded: () => false },
        voice: { tick, handleEscape: () => false },
        styles: { element: null, dismissSelection: () => false },
        history: { pending: false, restore: () => false },
        boardMoves: { pending: false, restore: () => false },
        canvasHistory: null,
        companion: { selectedBot: null, sceneBoundAgent: null, promptVoiceResult: null, handleSelectBot() {}, handleSelectSession() {}, handleSubmitPrompt() {}, dismissSceneEntry: () => false },
        mergedAgents: [{ id: `agent-${tick}` }],
        inspectorTargetAgent: null,
        commentTargetAgent: null,
        agentLaunch: { launchSession: async () => ({ ok: true }) },
        handleLaunchedSession() {},
        clearSelectedChangeItem: () => false,
        locateReqBoard() {},
      });
      return React.createElement('div', null, tick);
    }

    const root = createRoot(document.getElementById('root'));
    await act(async () => { root.render(React.createElement(Harness, { tick: 1 })); });
    const afterMountNotifies = notifyCount;
    for (let i = 2; i <= 6; i += 1) {
      await act(async () => { root.render(React.createElement(Harness, { tick: i })); });
    }
    assert.equal(notifyCount, afterMountNotifies, 'voice/agentLaunch/reqBoardContext 每次新建对象不应触发 workspaceStore 订阅通知');
    assert.equal(workspaceStore.getReqBoardContext()?.current?.title, '场景 6');
    assert.equal(workspaceStore.getReqBoardContext()?.agents?.[0]?.id, 'agent-6');
    unsub();
    await act(async () => { root.unmount(); });
  });
});

test('[回归] 全局设置首次 Escape 立即关闭且不被随行入口劫持，随行弹窗 Escape 立即收起', async () => {
  await withMockDom(async ({ window, document, createRoot, act }) => {
    const { GlobalSettingsMenu } = await loadBundledModule(`${canvasRoot}/src/workspace/global-settings-menu.jsx`, { jsx: 'automatic' });
    const { useCompanionOutsideDismiss } = await loadBundledModule(`${canvasRoot}/src/agents/companion-entry-views.jsx`, { jsx: 'automatic' });

    const root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(React.createElement(GlobalSettingsMenu, {
        profile: { name: '阿杰', avatar: { kind: 'preset', id: 'p1' } },
        serverMode: 'local',
        appVersion: '0.16.1',
        storage: window.localStorage,
      }));
    });

    const trigger = document.querySelector('[data-testid="global-settings-trigger"]');
    assert.ok(trigger);
    await act(async () => {
      trigger.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }));
    });
    assert.equal(trigger.getAttribute('aria-expanded'), 'true', '点击触发器后全局设置应处于展开态');

    // 首次按下 Escape 立即关闭全局设置
    await act(async () => {
      const esc = new window.Event('keydown', { bubbles: true, cancelable: true });
      esc.key = 'Escape';
      window.dispatchEvent(esc);
    });
    assert.equal(trigger.getAttribute('aria-expanded'), 'false', '首次按下 Escape 必须立即关闭全局设置');

    // 随行弹窗展开态按下 Escape 立即触发 dismiss
    let dismissed = 0;
    function CompanionHarness() {
      const portalRef = React.useRef(null);
      const submenuOpenRef = React.useRef(false);
      const slashOpenRef = React.useRef(false);
      const dismissRef = React.useRef(() => { dismissed += 1; });
      useCompanionOutsideDismiss({
        isCommentDraft: false, isComposer: true, isPinPopover: false,
        isVisible: true, isPill: false, portalRef, submenuOpenRef, slashOpenRef, dismissRef,
      });
      return React.createElement('div', { ref: portalRef }, 'companion');
    }
    await act(async () => { root.render(React.createElement(CompanionHarness)); });

    // 若页面上存在 data-anchored-panel-layer（如全局设置），随行入口不抢 Escape
    const layer = document.createElement('div');
    layer.setAttribute('data-anchored-panel-layer', '');
    document.body.appendChild(layer);
    await act(async () => {
      const esc = new window.Event('keydown', { bubbles: true, cancelable: true });
      esc.key = 'Escape';
      window.dispatchEvent(esc);
    });
    assert.equal(dismissed, 0, '高层 AnchoredPanel 打开时随行入口不应抢占 Escape');
    layer.remove();

    // 无高层面板时，随行弹窗首次 Escape 立即收起
    let escDefaultPrevented = false;
    await act(async () => {
      const esc = new window.Event('keydown', { bubbles: true, cancelable: true });
      esc.key = 'Escape';
      window.dispatchEvent(esc);
      escDefaultPrevented = esc.defaultPrevented;
    });
    assert.equal(dismissed, 1, '随行弹窗按下 Escape 应立即触发收起');
    assert.equal(escDefaultPrevented, true, '随行弹窗消费 Escape 后应 preventDefault 防止透传');
    await act(async () => { root.unmount(); });
  });
});
