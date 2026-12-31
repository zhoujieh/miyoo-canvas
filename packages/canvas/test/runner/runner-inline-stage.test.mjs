import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { distCssDeclarations, loadDistCss } from '../helpers/dist-css-contract.mjs';
import { buildAndStop, canvasRoot, createNodeBundlePlugin, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { mountHook } from '../helpers/react-hook-harness.mjs';
import { createCommandBus } from '../../src/lib/command-bus.mjs';
import {
  createExtensionRegistry,
  defineWorkspaceExtension,
} from '../../src/workspace/extension-descriptor.mjs';
import {
  WORKSPACE_COMMANDS,
  createWorkspaceStore,
} from '../../src/workspace/workspace-store.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
  };
}

test('[业务] multiDeviceRunnerExtension：声明 stage 内嵌容器，默认扩展仍保持 viewport', async () => {
  const { builtinExtensionRegistry } = await loadBundledModule(
    'src/workspace/builtin-extensions.mjs',
    { shimReactDom: true, jsx: 'automatic' },
  );
  const runnerExt = builtinExtensionRegistry.get('multi-device-runner');
  assert.equal(runnerExt?.overlay?.placement, 'stage');

  const viewportExt = defineWorkspaceExtension({
    id: 'viewport-ext',
    label: '全屏遮罩',
    icon: 'Layers',
    overlay: { render: () => null },
  });
  assert.equal(viewportExt.overlay?.placement, 'viewport');
});

test('[业务] useWorkspaceExtensions：stageOverlaysNode 与 overlaysNode 解耦、左栏激活态与再次点击切换关闭', async () => {
  const { ExtensionLeftNavEntry, useWorkspaceExtensions } = await loadBundledModule(
    'src/workspace/use-workspace-extensions.jsx',
    { shimReactDom: true, jsx: 'automatic' },
  );

  let openedOverlay = null;
  let closedOverlay = null;
  const store = createWorkspaceStore('proj-runner-inline');
  const bus = createCommandBus();
  bus.register(WORKSPACE_COMMANDS.OPEN_OVERLAY, 10, payload => {
    const id = typeof payload === 'string' ? payload : payload?.id;
    openedOverlay = id;
    store.setState({ activeOverlayId: id });
    return true;
  });
  bus.register(WORKSPACE_COMMANDS.CLOSE_OVERLAY, 10, payload => {
    const id = typeof payload === 'string' ? payload : payload?.id;
    closedOverlay = id ?? store.getState().activeOverlayId;
    store.setState({ activeOverlayId: null });
    return true;
  });

  function StubRuntime() {
    return React.createElement('div', { 'data-testid': 'stub-runtime-mount' });
  }
  const stageExt = defineWorkspaceExtension({
    id: 'inline-runner',
    label: '多端体验',
    icon: 'Smartphone',
    order: 7,
    Runtime: StubRuntime,
    overlay: {
      id: 'inline-runner',
      placement: 'stage',
      render: ({ open }) => (open ? React.createElement('div', { 'data-testid': 'stub-stage-overlay' }, 'runner') : null),
    },
  });
  const extHook = mountHook(
    () => useWorkspaceExtensions({
      capabilities: { canCollaborateAgent: true },
      isPublicReview: false,
      data: { scope: 'proj-runner-inline' },
      storage: createMemoryStorage(),
      workspaceStore: store,
      commandBus: bus,
      extensionRegistry: createExtensionRegistry([stageExt]),
    }),
    [],
  );

  // 初始未打开：Runtime 常驻在 overlaysNode，stageOverlaysNode 为空，左栏非激活态
  assert.equal(extHook.result.hasStageOverlay, false);
  assert.equal(extHook.result.stageOverlaysNode, null);
  const idleFooterHtml = renderToStaticMarkup(extHook.result.overlaysNode);
  assert.match(idleFooterHtml, /data-testid="stub-runtime-mount"/);
  assert.doesNotMatch(idleFooterHtml, /data-testid="stub-stage-overlay"/);
  const idleEntry = extHook.result.resolveLeftTopSlots().entries().find(e => e.id === 'inline-runner');
  const idleEntryHtml = renderToStaticMarkup(idleEntry.render({ collapsed: false }));
  assert.doesNotMatch(idleEntryHtml, /aria-current="page"|data-active="true"/);

  // 点击左栏入口打开：仅挂载到 stageOverlaysNode，Runtime 仍留在 overlaysNode，左栏高亮激活态
  idleEntry.render({ collapsed: false }).props.onOpen();
  extHook.render();
  assert.equal(openedOverlay, 'inline-runner');
  assert.equal(extHook.result.hasStageOverlay, true);
  assert.ok(extHook.result.stageOverlaysNode);
  const activeStageHtml = renderToStaticMarkup(extHook.result.stageOverlaysNode);
  assert.match(activeStageHtml, /data-testid="stub-stage-overlay"/);
  const activeFooterHtml = renderToStaticMarkup(extHook.result.overlaysNode);
  assert.match(activeFooterHtml, /data-testid="stub-runtime-mount"/);
  assert.doesNotMatch(activeFooterHtml, /data-testid="stub-stage-overlay"/);

  const activeEntry = extHook.result.resolveLeftTopSlots().entries().find(e => e.id === 'inline-runner');
  const activeEntryHtml = renderToStaticMarkup(activeEntry.render({ collapsed: false }));
  assert.match(activeEntryHtml, /aria-current="page"/);
  assert.match(activeEntryHtml, /data-active="true"/);

  // 再次点击左栏入口自动关闭（toggle）
  activeEntry.render({ collapsed: false }).props.onOpen();
  extHook.render();
  assert.equal(closedOverlay, 'inline-runner');
  assert.equal(extHook.result.hasStageOverlay, false);
  assert.equal(extHook.result.stageOverlaysNode, null);

  // ExtensionLeftNavEntry 在折叠窄条下同样透传激活态
  const railActiveHtml = renderToStaticMarkup(React.createElement(ExtensionLeftNavEntry, {
    descriptor: stageExt,
    collapsed: true,
    isPublicReview: false,
    isActive: true,
    onOpen: () => {},
  }));
  assert.match(railActiveHtml, /aria-current="page"/);
  assert.match(railActiveHtml, /data-active="true"/);
  extHook.unmount();
});

test('[业务] WorkspaceShell：stageOverlay 仅替换 .workspace-unified-card，左栏保持可见且底层画布/右栏标记 inert', async () => {
  const { WorkspaceShell } = await loadBundledModule(
    'src/workspace/workspace-shell.jsx',
    { shimReactDom: true, jsx: 'automatic' },
  );
  const baseLayout = {
    leftEffectiveCollapsed: false,
    leftEffectiveWidth: 240,
    leftWidthPref: 240,
    fontScale: 1,
    rightOpen: false,
    rightCollapsed: true,
    rightHasTabs: true,
    rightMaxWidth: 640,
    rightEffectiveWidth: 420,
    rightPane: { tabs: [{ id: 'tab-1', kind: 'inspector', title: '属性' }], activeTabId: 'tab-1', fullscreen: false },
    activeRightTab: { id: 'tab-1', kind: 'inspector', title: '属性' },
    canvasFullscreen: false,
    setLeftCollapsed: () => {},
    setLeftWidth: () => {},
    resetLeftWidth: () => {},
    openTab: () => {},
    setRightCollapsed: () => {},
    toggleRightCollapsed: () => {},
    toggleRightFullscreen: () => {},
    setActiveRightWidth: () => {},
    activateTab: () => {},
    exitCanvasFullscreen: () => {},
  };

  const html = renderToStaticMarkup(React.createElement(WorkspaceShell, {
    title: '微购相册',
    layout: baseLayout,
    drawerLayout: false,
    isPublicReview: false,
    navigation: false,
    setNavigation: () => {},
    connected: true,
    hasAgents: false,
    agents: [],
    slots: { entries: () => [] },
    stageOverlay: React.createElement('div', { 'data-testid': 'inline-runner-mock', className: 'runner-overlay' }, 'stage-content'),
    children: React.createElement('div', { 'data-testid': 'canvas-mock' }, 'canvas'),
  }));

  // 左侧边栏保持渲染且无 inert
  const leftNavMatch = html.match(/<div[^>]*data-testid="workspace-left-nav"[^>]*>/);
  assert.ok(leftNavMatch, '左侧边栏应保持渲染');
  assert.doesNotMatch(leftNavMatch[0], /\binert\b/);

  // .workspace-unified-card 标记 data-stage-overlay="true" 并包裹 stageOverlay
  const cardStart = html.indexOf('data-testid="workspace-unified-card"');
  const statusStart = html.indexOf('data-testid="workspace-statusbar"');
  assert.ok(cardStart > -1 && statusStart > cardStart, '大卡片应位于状态栏上方');
  const cardHtml = html.slice(cardStart, statusStart);
  assert.match(cardHtml, /data-stage-overlay="true"/);
  assert.match(cardHtml, /data-testid="inline-runner-mock"/);

  // 底层画布、右栏恢复按钮与右栏本体全部标记 inert 与 aria-hidden
  const stageTag = html.match(/<section[^>]*id="workspace-panel-canvas"[^>]*>/);
  assert.ok(stageTag);
  assert.match(stageTag[0], /\binert=""|\binert\b/);
  assert.match(stageTag[0], /aria-hidden="true"/);

  const restoreTag = html.match(/<div[^>]*data-testid="workspace-right-restore"[^>]*>/);
  assert.ok(restoreTag);
  assert.match(restoreTag[0], /\binert=""|\binert\b/);
  assert.match(restoreTag[0], /aria-hidden="true"/);

  const rightPaneTag = html.match(/<aside[^>]*data-testid="workspace-right-pane"[^>]*>/);
  assert.ok(rightPaneTag);
  assert.match(rightPaneTag[0], /\binert=""|\binert\b/);
  assert.match(rightPaneTag[0], /aria-hidden="true"/);
});

test('[业务] CommandBus：打开多端体验后，ACTIVATE_CANVAS 与 OPEN_RIGHT_TAB 自动关闭 overlay', async () => {
  const { useWorkspaceBusWiring } = await loadBundledModule(
    'src/workspace/use-workspace-bus-wiring.jsx',
    { shimReactDom: true, jsx: 'automatic' },
  );
  const store = createWorkspaceStore('proj-bus-overlay');
  const bus = createCommandBus();
  const openedTabs = [];
  const hook = mountHook(
    () => useWorkspaceBusWiring({
      workspaceStore: store,
      commandBus: bus,
      layout: { rightPane: { fullscreen: false }, toggleRightFullscreen: () => {}, openTab: kind => openedTabs.push(kind) },
      model: null,
      entries: [],
      current: { id: 's1', title: '场景一' },
      chooseScene: () => {},
      locateBoard: () => {},
      selectionMode: { mode: 'preview', selected: null, selectedSection: null, selectedList: [], setSelectedIds: () => {}, setBoardFocus: () => {} },
      panelToggles: { inspectorPinned: false, inspectorOpen: false, showingBoard: false, drawerLayout: false, helpOpen: false, setNavigation: () => {}, setTemporaryScenes: () => {} },
      changeSheet: { open: false, state: { selectedItemId: null, items: [] }, setOpen: () => {} },
      review: { leave: () => {}, dismissExpanded: () => false },
      voice: { handleEscape: () => false },
      styles: { element: null, dismissSelection: () => false },
      history: { pending: false, undoOrder: 0, redoOrder: 0 },
      boardMoves: { pending: false, undoOrder: 0, redoOrder: 0 },
      canvasHistory: null,
      companion: { selectedBot: null, sceneBoundAgent: null, promptVoiceResult: null, handleSelectBot: () => {}, handleSubmitPrompt: () => {} },
      mergedAgents: [],
      inspectorTargetAgent: null,
      commentTargetAgent: null,
      agentLaunch: null,
      handleLaunchedSession: () => {},
      clearSelectedChangeItem: () => false,
    }),
    [],
  );

  // 刷写 useEffect 以注册 CommandBus 监听器
  hook.flush();

  // 打开多端体验 -> 点击场景触发 ACTIVATE_CANVAS -> 自动关闭 overlay
  bus.dispatch(WORKSPACE_COMMANDS.OPEN_OVERLAY, 'multi-device-runner');
  assert.equal(store.getState().activeOverlayId, 'multi-device-runner');
  bus.dispatch(WORKSPACE_COMMANDS.ACTIVATE_CANVAS);
  assert.equal(store.getState().activeOverlayId, null);

  // 再次打开多端体验 -> 点击需求看板/组件库触发 OPEN_RIGHT_TAB -> 自动关闭 overlay 并打开右栏标签
  bus.dispatch(WORKSPACE_COMMANDS.OPEN_OVERLAY, 'multi-device-runner');
  assert.equal(store.getState().activeOverlayId, 'multi-device-runner');
  bus.dispatch(WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, { kind: 'requirement-board' });
  assert.equal(store.getState().activeOverlayId, null);
  assert.deepEqual(openedTabs, ['requirement-board']);
  hook.unmount();
});

test('[业务] 构建产物 CSS：.runner-overlay 内嵌铺满右侧大卡片，顶栏底部分割线与卡片外框层级正确', () => {
  const overlay = distCssDeclarations('.runner-overlay');
  assert.equal(overlay.get('position'), 'absolute');
  assert.equal(overlay.get('inset'), '0');
  assert.equal(overlay.get('z-index'), '20');
  assert.equal(overlay.get('overflow'), 'hidden');

  const card = distCssDeclarations('.workspace-unified-card');
  assert.equal(card.get('overflow'), 'hidden');

  const topbarAfter = distCssDeclarations('.runner-topbar::after');
  assert.equal(topbarAfter.get('height'), 'var(--hairline-width)');
  assert.equal(topbarAfter.get('background'), 'var(--edge-weak)');

  const cardAfterOverlay = distCssDeclarations('.workspace-unified-card[data-stage-overlay="true"]::after');
  assert.equal(cardAfterOverlay.get('z-index'), '21');

  const distCss = loadDistCss();
  assert.doesNotMatch(distCss, /\.runner-overlay\{[^}]*position:\s*fixed/);
});

test('[业务] runner 会话：登录态翻转冻结初始 startPath 不卸载 iframe，且登录页 401 不触发无限重载', async () => {
  const result = await buildAndStop({
    absWorkingDir: canvasRoot,
    stdin: {
      contents: `
        export { useRunnerAuthProbe, useRunnerFrozenStartPath } from './src/runner/use-runner-session.jsx';
        export { emitBoardAuthRequired } from './src/workspace/service-login-model.mjs';
        export {
          RUNNER_VIRTUAL_BOARD_ID,
          buildRunnerBoardAndSource,
          discoverRunnerCapabilities,
        } from './src/runner/runner-model.mjs';
      `,
      resolveDir: canvasRoot,
      loader: 'js',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [createNodeBundlePlugin({ shimReactDom: true })],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text, 'utf8').toString('base64')}`);

  const data = {
    runtime: {
      services: [{
        id: 'shop-dev',
        label: '微购主站',
        entryPath: '/home',
        loginPath: '/login',
        hasLoggedInCookieCheck: true,
        proxyOrigin: 'http://shop-dev.demo.localhost:48123',
        proxy: true,
      }],
    },
    view: { scenes: [] },
  };
  const capabilities = mod.discoverRunnerCapabilities({ data, isPublicReview: false });
  const entry = capabilities.webEntries[0];

  // P1-1：按 entryId + hostTag + reloadSeq 冻结初始 startPath，避免登录成功后改写 source.url 强行卸载 iframe
  let freezeProps = { sessionKey: 'svc:shop-dev:browser:0', entry, hasLoginCookie: null, probing: true };
  const freezeHook = mountHook(() => mod.useRunnerFrozenStartPath(freezeProps), []);
  // probing 期间不冻结
  assert.equal(freezeHook.result, '/home');

  // 探测完成判定未登录：冻结为 /login
  freezeProps = { sessionKey: 'svc:shop-dev:browser:0', entry, hasLoginCookie: false, probing: false };
  freezeHook.render();
  assert.equal(freezeHook.result, '/login');
  const beforeLogin = mod.buildRunnerBoardAndSource({
    state: { mode: 'h5', entryId: entry.id },
    capabilities,
    data,
    hasLoginCookie: false,
    startPathOverride: freezeHook.result,
  });

  // 登录成功翻转 hasLoginCookie -> true，但同一会话（entryId + hostTag + reloadSeq 不变）冻结的 startPath 与 source.url 保持不变
  freezeProps = { sessionKey: 'svc:shop-dev:browser:0', entry, hasLoginCookie: true, probing: false };
  freezeHook.render();
  assert.equal(freezeHook.result, '/login');
  const afterLogin = mod.buildRunnerBoardAndSource({
    state: { mode: 'h5', entryId: entry.id },
    capabilities,
    data,
    hasLoginCookie: true,
    startPathOverride: freezeHook.result,
  });
  assert.equal(afterLogin.source?.url, beforeLogin.source?.url, '登录态翻转不应改写 source.url 触发 iframe 卸载重建');

  // 显式重载（reloadSeq + 1）后解除冻结并按最新登录态切到 /home
  freezeProps = { sessionKey: 'svc:shop-dev:browser:1', entry, hasLoginCookie: true, probing: false };
  freezeHook.render();
  assert.equal(freezeHook.result, '/home');
  freezeHook.unmount();

  // P1-2：登录页自身探活 401（hasLoginCookie === false 或路由停在 loginPath）跳过 onAuthExpired 重载
  let expiredCount = 0;
  let currentBridgeRoute = '/login?from=home';
  const fakeBridges = {
    get: id => (id === mod.RUNNER_VIRTUAL_BOARD_ID ? { state: { route: currentBridgeRoute } } : null),
  };
  let probeProps = {
    mode: 'h5',
    entry,
    service: { id: 'shop-dev', hasLoggedInCookieCheck: false },
    runnerBridges: fakeBridges,
    activeRoute: '/login?from=home',
    onAuthExpired: () => { expiredCount += 1; },
  };
  const authHook = mountHook(() => mod.useRunnerAuthProbe(probeProps), []);
  authHook.flush();

  // 1) 当前处于 loginPath 时收到 401：仅标记未登录，绝不触发 onAuthExpired 重载
  mod.emitBoardAuthRequired(fakeBridges, mod.RUNNER_VIRTUAL_BOARD_ID);
  authHook.render();
  assert.equal(expiredCount, 0);
  assert.equal(authHook.result.hasLoginCookie, false);

  // 2) 处于未登录态（hasLoginCookie === false）且尚未拿到路由时收到 401：同样不触发重载
  currentBridgeRoute = '';
  probeProps = { ...probeProps, activeRoute: null };
  authHook.render();
  mod.emitBoardAuthRequired(fakeBridges, mod.RUNNER_VIRTUAL_BOARD_ID);
  assert.equal(expiredCount, 0);

  // 3) 登录后跳离登录页进入业务路由 /orders，再收到真实 401：必须触发 1 次 onAuthExpired 重载回落登录页
  currentBridgeRoute = '/orders';
  probeProps = { ...probeProps, activeRoute: '/orders' };
  authHook.render();
  authHook.flush();
  authHook.render();
  assert.equal(authHook.result.hasLoginCookie, true);
  mod.emitBoardAuthRequired(fakeBridges, mod.RUNNER_VIRTUAL_BOARD_ID);
  authHook.render();
  assert.equal(expiredCount, 1);
  assert.equal(authHook.result.hasLoginCookie, false);
  authHook.unmount();
});
