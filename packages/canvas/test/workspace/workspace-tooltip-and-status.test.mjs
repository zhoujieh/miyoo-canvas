import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { distCssDeclarations, distCssHasRule, loadDistCss } from '../helpers/dist-css-contract.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function loadComponent(entry) {
  return loadBundledModule(entry, { shimReactDom: true, jsx: 'automatic' });
}

test('右列底部状态栏收窄至 22px、垂直居中、已连接移至右侧并展示本地语音模型状态（#244）', async () => {
  const distCss = loadDistCss();
  const { WorkspaceShell, createBuiltinRightPaneRegistry } = await loadComponent('src/workspace/workspace-shell.jsx');
  const shellMarkup = renderToStaticMarkup(React.createElement(WorkspaceShell, {
    title: '测试',
    layout: { leftWidth: 240, leftCollapsed: false, rightOpen: false, rightWidth: 300, rightTabs: [], activeRightTab: null },
    rightPaneRegistry: createBuiltinRightPaneRegistry(),
    connected: true,
    registry: { entries: () => [] },
  }));

  assert.match(distCss, /--workspace-status-height:\s*calc\(22px\s*\*\s*var\(--ui-font-scale,\s*1\)\)/);
  const workspaceBlock = distCssDeclarations('.workspace');
  assert.equal(workspaceBlock.get('flex-direction'), 'row', '主骨架改为左列全高 + 右列纵向两段');
  assert.doesNotMatch(shellMarkup, /workspace-upper/);

  assert.equal(workspaceBlock.get('--workspace-card-border'), undefined, '主工作区边框统一继承 tokens.css 单一真源');
  assert.doesNotMatch(distCss, /:root\[data-theme=dark\]\s*\.workspace\{/, 'workspace 不再写局部暗色补丁');
  assert.match(distCss, /:root(?:,[^{]*)?\{[^}]*--workspace-card-border:\s*color-mix\(\s*in srgb,\s*var\(--color-text-primary,[^)]+\)\s+10%,\s*transparent\s*\)/, '浅色主工作区边框使用 10% 半透明墨黑');
  assert.match(distCss, /:root\[data-theme=dark\](?:,[^{]*)?\{[^}]*--workspace-card-border:\s*color-mix\(\s*in srgb,\s*var\(--color-text-primary,[^)]+\)\s+12%,\s*transparent\s*\)/, '深色主工作区边框使用 12% 半透明白');
  assert.match(distCss, /--workspace-shell-bg:\s*var\(--canvas-shell-bg,\s*var\(--colors-canvas\)\)/, '外层背景变量通过 --canvas-shell-bg 联动预设');
  assert.equal(workspaceBlock.get('--workspace-shell-bg'), undefined, '.workspace 不应写死遮蔽 --workspace-shell-bg');
  assert.match(distCss, /:root:not\(\[data-theme=dark\]\)\[data-canvas-bg=sage\][^{]*\[data-astryx-theme=canvas\][^{]*\{[^}]*--canvas-shell-bg:[^;]+;--canvas-bg:[^;]+/);
  assert.match(distCss, /:root\[data-theme=dark\]\[data-canvas-bg=sage\][^{]*\[data-astryx-theme=canvas\][^{]*\{[^}]*--canvas-shell-bg:[^;]+;--canvas-bg:[^;]+/);
  assert.doesNotMatch(distCss, /charcoal/, '样式产物无残留 charcoal 补丁');
  const cardBlock = distCssDeclarations('.workspace-unified-card');
  assert.equal(cardBlock.get('border'), '0', '主工作区外边框归零，改由顶层内边框承载');
  const cardAfterBlock = distCssDeclarations('.workspace-unified-card::after');
  assert.equal(cardAfterBlock.get('box-shadow'), 'inset 0 0 0 var(--hairline-width) var(--workspace-card-border)', '顶层 ::after 内边框使用 var(--workspace-card-border)');
  assert.equal(cardAfterBlock.get('pointer-events'), 'none', '内边框不拦截点击事件');
  assert.equal(cardAfterBlock.get('z-index'), '9', '内边框位于画布与右栏顶层');
  assert.equal(cardAfterBlock.get('border-radius'), 'inherit', '内边框贴合卡片圆角');
  assert.equal(distCssDeclarations('.workspace[data-canvas-fullscreen="true"] .workspace-unified-card::after').get('display'), 'none', '全屏态隐藏内边框');
  assert.equal(distCssDeclarations('.workspace[data-drawer="true"] .workspace-unified-card::after').get('display'), 'none', '抽屉态隐藏内边框');
  const rightPaneBeforeBlock = distCssDeclarations('.workspace-right-pane::before');
  assert.equal(rightPaneBeforeBlock.get('background'), 'var(--workspace-card-border)', '右侧分屏线在 ::before 顶层绘制且与主工作区内边框同色');
  assert.equal(rightPaneBeforeBlock.get('inline-size'), 'var(--hairline-width)', '右侧分屏线宽度使用 var(--hairline-width)');
  assert.equal(rightPaneBeforeBlock.get('pointer-events'), 'none', '右侧分屏线不拦截点击事件');
  assert.equal(rightPaneBeforeBlock.get('z-index'), '7', '右侧分屏线绘制在内容与光效上方、拖拽热区下方');
  assert.ok(distCssHasRule(/\.workspace-right-pane:is\(\[data-fullscreen=true\],\[data-collapsed=true\]\)::?before/, /display:none/), '全屏与折叠态隐藏右侧分屏线');
  assert.equal(distCssDeclarations('.workspace-right-pane').get('box-shadow'), undefined, '不再使用会被子层遮挡的 inset box-shadow');
  assert.equal(distCssDeclarations('.workspace-right-pane[data-fullscreen="true"]').get('border-inline-start-width'), undefined);
  assert.equal(distCssDeclarations('.workspace-right-pane[data-collapsed="true"]').get('border-inline-start-width'), undefined);
  assert.equal(cardBlock.get('margin'), 'var(--spacing-xs) var(--spacing-xs) 0 0', '画布上右收紧至 4px 且底部 0 间距紧挨状态栏');
  assert.equal(cardBlock.get('box-shadow'), 'none', '去掉画布四周外阴影');
  assert.equal(cardBlock.get('border-radius'), 'var(--rounded-lg)', '画布主区统一四角圆角');

  const statusbar = distCssDeclarations('.workspace-statusbar');
  assert.equal(statusbar.get('min-block-size'), 'var(--workspace-status-height)');
  assert.equal(statusbar.get('gap'), 'var(--spacing-lg)');
  assert.equal(statusbar.get('display'), 'flex');
  assert.equal(statusbar.get('align-items'), 'center');
  assert.equal(statusbar.get('justify-content'), 'space-between');

  const { StatusBar, ConnectionStatus, formatVoiceStatusBarSummary } = await loadComponent('src/workspace/status-bar.jsx');
  assert.equal(formatVoiceStatusBarSummary({ state: 'ready', detail: 'ok' }, { localVoiceEnabled: true, loaded: true })?.text, '语音就绪');
  assert.equal(formatVoiceStatusBarSummary({ state: 'downloading', progressPercent: 45 }, { localVoiceEnabled: true, loaded: true })?.text, '语音准备中 45%');
  assert.equal(formatVoiceStatusBarSummary({ state: 'downloading', progressPercent: 0 }, { localVoiceEnabled: true, loaded: true })?.text, '语音准备中…');
  assert.equal(formatVoiceStatusBarSummary({ state: 'error', detail: 'boom' }, { localVoiceEnabled: true, loaded: true })?.text, '语音失败');
  assert.equal(formatVoiceStatusBarSummary({ state: 'partial' }, { localVoiceEnabled: true, loaded: true })?.text, '语音待补全');
  assert.equal(formatVoiceStatusBarSummary({ state: 'idle' }, { localVoiceEnabled: true, loaded: true })?.text, '语音待准备');
  assert.equal(formatVoiceStatusBarSummary({ state: 'unsupported', isUnsupported: true }, { localVoiceEnabled: true, loaded: true }), null);
  assert.equal(formatVoiceStatusBarSummary({ state: 'ready' }, { localVoiceEnabled: false, loaded: true }), null);

  const disconnectedMarkup = renderToStaticMarkup(React.createElement(ConnectionStatus, { connected: false, hasAgents: true }));
  assert.match(disconnectedMarkup, /服务断开/);
  assert.match(disconnectedMarkup, /data-glyph="WifiOff"/);
  assert.doesNotMatch(disconnectedMarkup, /astryx-status-dot|status-dot/, '断开态不再使用圆点');
  const normalMarkup = renderToStaticMarkup(React.createElement(ConnectionStatus, { connected: true, hasAgents: false }));
  assert.match(normalMarkup, /服务正常/);
  assert.match(normalMarkup, /data-glyph="Wifi"/);
  assert.doesNotMatch(normalMarkup, /astryx-status-dot|status-dot/, '服务正常态不再使用圆点');
  assert.match(renderToStaticMarkup(React.createElement(ConnectionStatus, { connected: false, hasAgents: false })), /服务断开/);
  assert.match(renderToStaticMarkup(React.createElement(ConnectionStatus, {
    connected: true,
    hasAgents: true,
    agents: [{ agentId: 'a1', displayName: 'Claude', agentType: 'claude-code' }],
  })), /Agent 已连接/);
  const multiMarkup = renderToStaticMarkup(React.createElement(ConnectionStatus, {
    connected: true,
    hasAgents: true,
    agents: [
      { agentId: 'a1', displayName: 'Claude', agentType: 'claude-code' },
      { agentId: 'a2', displayName: 'Codex', agentType: 'codex' },
      { agentId: 'a3', displayName: 'Cursor', agentType: 'cursor' },
      { agentId: 'a4', displayName: 'Copilot', agentType: 'copilot' },
    ],
  }));
  assert.match(multiMarkup, /4 Agent 已连接/);
  assert.match(multiMarkup, /\+1/);
  const workingAgentMarkup = renderToStaticMarkup(React.createElement(ConnectionStatus, {
    connected: true,
    hasAgents: true,
    agents: [{ agentId: 'a1', displayName: 'Claude', agentType: 'claude-code', status: 'working' }],
    activeCount: 1,
  }));
  assert.match(workingAgentMarkup, /Claude 处理中/);
  assert.doesNotMatch(workingAgentMarkup, /astryx-status-dot|status-dot/, '处理中 Agent 不再使用脉冲圆点');

  const markup = renderToStaticMarkup(React.createElement(StatusBar, {
    connected: true,
    hasAgents: true,
    agents: [{ agentId: 'a1', displayName: 'Claude', status: 'working' }],
    voiceStatus: { state: 'downloading', variant: 'accent', pulsing: true, text: '语音准备中 45%', title: '下载进度 45%' },
    registry: { entries: () => [] },
    message: { text: '已存到修改单', action: { label: '去连接', onClick: () => {} } },
  }));
  assert.match(markup, /data-slot="status-left"/);
  assert.match(markup, /data-slot="status-right"[\s\S]*data-testid="workspace-status-voice"[\s\S]*data-glyph="Mic"[\s\S]*语音准备中 45%[\s\S]*workspace-status-connection[\s\S]*Claude 处理中/);
  assert.doesNotMatch(markup, /workspace-status-agent/, 'Agent 状态合并到右侧连接态头像组，避免双份重复展示');
  assert.doesNotMatch(markup, /data-slot="status-left"[^>]*>[\s\S]*workspace-status-connection[\s\S]*data-slot="status-right"/, 'Agent 连接态必须位于右侧段而非左侧段');
  assert.match(markup, /data-testid="workspace-toast"/);

  const errorVoiceMarkup = renderToStaticMarkup(React.createElement(StatusBar, {
    connected: true,
    voiceStatus: { state: 'error', variant: 'error', pulsing: false, text: '语音失败', title: '模型下载失败' },
    registry: { entries: () => [] },
  }));
  assert.match(errorVoiceMarkup, /data-testid="workspace-status-voice"[\s\S]*data-glyph="MicOff"[\s\S]*语音失败/);

  const publicMarkup = renderToStaticMarkup(React.createElement(StatusBar, {
    connected: true,
    isPublicReview: true,
    voiceStatus: { state: 'ready', variant: 'success', pulsing: false, text: '语音就绪', title: '就绪' },
    registry: { entries: () => [] },
  }));
  assert.doesNotMatch(publicMarkup, /workspace-status-voice/, '公网评审模式不展示本地语音模型状态');
});

test('底部状态栏右段渲染原生模拟器状态项、未安装自动隐藏、公网评审不渲染且保护 USB 真机（#246）', async () => {
  const { StatusBar, formatSimulatorStatusItems, canPerformSimulatorAction } = await loadComponent('src/workspace/status-bar.jsx');

  const items = formatSimulatorStatusItems({
    platforms: {
      ios: { installed: true, state: 'booting', phase: 'booting_simulator', activeDeviceName: 'iPhone 18 Pro', availableCount: 4, devices: [] },
      android: { installed: true, state: 'booted', devices: [{ id: 'R58M998877', name: 'Galaxy S24', isPhysical: true }], availableCount: 1 },
      harmony: { installed: false, state: 'unavailable', devices: [] },
    },
  });
  assert.deepEqual(items.map(i => i.key), ['ios', 'android']);
  assert.equal(items[0].variant, 'accent');
  assert.equal(items[0].pulsing, true);
  assert.equal(items[0].canOpenWindow, true);
  assert.equal(items[1].variant, 'success');
  assert.equal(items[1].hasOnlyPhysicalAndroid, true);
  assert.equal(items[1].canStop, false);
  assert.equal(canPerformSimulatorAction('android', 'stop', {
    installed: true,
    state: 'booted',
    devices: [{ id: 'emulator-5554', isPhysical: false }],
  }), true);

  const markup = renderToStaticMarkup(React.createElement(StatusBar, {
    connected: true,
    registry: { entries: () => [] },
    simulatorStatus: {
      ok: true,
      platforms: {
        ios: { installed: true, state: 'booted', devices: [{ id: 'IOS-1', name: 'iPhone 18 Pro' }], availableCount: 1 },
        android: { installed: false, state: 'unavailable', devices: [], availableCount: 0 },
      },
    },
  }));
  assert.match(markup, /data-testid="workspace-status-sim-ios"/);
  assert.match(markup, /data-platform-glyph="ios"/);
  assert.doesNotMatch(markup, /data-testid="workspace-status-sim-android"/);
  assert.doesNotMatch(markup, /astryx-status-dot|status-dot/, '模拟器状态项不再使用圆点');

  const bothMarkup = renderToStaticMarkup(React.createElement(StatusBar, {
    connected: true,
    registry: { entries: () => [] },
    simulatorStatus: {
      ok: true,
      platforms: {
        ios: { installed: true, state: 'booted', devices: [{ id: 'IOS-1', name: 'iPhone 18 Pro' }], availableCount: 1 },
        android: { installed: true, state: 'shutdown', devices: [], availableCount: 1 },
      },
    },
  }));
  assert.match(bothMarkup, /data-platform-glyph="ios"/);
  assert.match(bothMarkup, /data-platform-glyph="android"/);

  const pubMarkup = renderToStaticMarkup(React.createElement(StatusBar, {
    connected: true,
    isPublicReview: true,
    registry: { entries: () => [] },
    simulatorStatus: {
      ok: true,
      platforms: {
        ios: { installed: true, state: 'booted', devices: [{ id: 'IOS-1', name: 'iPhone 18 Pro' }], availableCount: 1 },
      },
    },
  }));
  assert.doesNotMatch(pubMarkup, /workspace-status-sim-ios/);
});

test('底栏三类状态项点击均弹出规范极简操作菜单（模拟器 / 语音 / Agent 连接态）', async () => {
  const { SimulatorStatusItem, VoiceStatusItem, formatSimulatorDeviceTitle } = await loadComponent('src/workspace/status-bar-menus.jsx');
  const { ConnectionStatus } = await loadComponent('src/workspace/status-bar-connection.jsx');
  const { mountHook } = await import('../helpers/react-hook-harness.mjs');

  assert.equal(formatSimulatorDeviceTitle('Pixel_3a_API_33_arm64-v8a', 'Android'), 'Pixel 3a');
  assert.equal(formatSimulatorDeviceTitle('iPhone 18 Pro', 'iOS'), 'iPhone 18 Pro');
  assert.equal(formatSimulatorDeviceTitle('', 'Android'), 'Android');

  const actions = [];
  const simHook = mountHook(SimulatorStatusItem, [{
    item: {
      key: 'ios',
      label: 'iOS',
      state: 'booted',
      variant: 'success',
      pulsing: false,
      stateText: '运行中',
      primaryDevice: 'iPhone 18 Pro',
      availableCount: 1,
      error: '',
      hasOnlyPhysicalAndroid: false,
      canStart: false,
      canStop: true,
      canOpenWindow: true,
      title: 'iOS 模拟器：运行中 · iPhone 18 Pro',
    },
    busyAction: '',
    actionError: '',
    onRefresh: () => actions.push('refresh'),
    onAction: (platform, action) => actions.push(`${platform}:${action}`),
    onOpen: () => actions.push('open'),
  }]);
  simHook.result.props.onOpenChange(true);
  simHook.render();
  const simPopoverMarkup = renderToStaticMarkup(simHook.result.props.content);
  assert.match(simPopoverMarkup, /data-testid="workspace-sim-popover-ios"/);
  assert.match(simPopoverMarkup, /iPhone 18 Pro/);
  assert.match(simPopoverMarkup, /data-testid="workspace-sim-refresh-ios"/);
  assert.match(simPopoverMarkup, /data-testid="workspace-sim-open-window-ios"[\s\S]*?打开窗口/);
  assert.match(simPopoverMarkup, /data-testid="workspace-sim-stop-ios"[\s\S]*?停止模拟器/);
  assert.doesNotMatch(simPopoverMarkup, /workspace-sim-start-ios/);
  assert.deepEqual(actions, ['open']);
  simHook.unmount();

  let openedSettings = false;
  let retriedPrepare = false;
  const voiceHook = mountHook(VoiceStatusItem, [{
    voiceBadge: { state: 'error', variant: 'error', pulsing: false, text: '语音失败', title: '模型下载失败' },
    localVoiceEnabled: true,
    commentDefaultInput: 'voice',
    onToggleLocalVoice: () => {},
    onToggleCommentVoice: () => {},
    onPrepareVoice: () => { retriedPrepare = true; },
    onOpenVoiceSettings: () => { openedSettings = true; },
  }]);
  voiceHook.result.props.onOpenChange(true);
  voiceHook.render();
  const voicePopoverMarkup = renderToStaticMarkup(voiceHook.result.props.content);
  assert.match(voicePopoverMarkup, /data-testid="workspace-voice-popover"/);
  assert.match(voicePopoverMarkup, /本地实时语音/);
  assert.match(voicePopoverMarkup, /默认使用语音评论/);
  assert.match(voicePopoverMarkup, /data-testid="workspace-voice-retry-prepare"[\s\S]*?重新准备模型/);
  assert.match(voicePopoverMarkup, /data-testid="workspace-voice-open-settings"[\s\S]*?更多语音设置/);
  assert.equal(openedSettings, false);
  assert.equal(retriedPrepare, false);
  voiceHook.unmount();

  const connHook = mountHook(ConnectionStatus, [{
    connected: true,
    hasAgents: true,
    agents: [
      { agentId: 'a1', displayName: 'Claude', agentType: 'claude-code', status: 'working' },
      { agentId: 'a2', displayName: 'Codex', agentType: 'codex', status: 'idle' },
    ],
    activeCount: 1,
  }]);
  connHook.result.props.setOpen(true);
  connHook.render();
  const connPopover = connHook.result.type(connHook.result.props);
  const connPopoverMarkup = renderToStaticMarkup(connPopover.props.content);
  assert.match(connPopoverMarkup, /data-testid="workspace-connection-popover"/);
  assert.match(connPopoverMarkup, /已连接 Agent/);
  assert.match(connPopoverMarkup, /Claude[\s\S]*?处理中/);
  assert.match(connPopoverMarkup, /Codex[\s\S]*?空闲/);
  assert.doesNotMatch(connPopoverMarkup, /<button[^>]*data-testid="workspace-connection-agent-row"/, '只读 Agent 状态行不渲染为伪按钮');
  connHook.unmount();

  const syncedWorkingMarkup = renderToStaticMarkup(React.createElement(ConnectionStatus, {
    connected: true,
    hasAgents: true,
    agents: [{ agentId: 'a1', displayName: 'Claude', agentType: 'claude-code', working: true }],
  }));
  assert.match(syncedWorkingMarkup, /Claude 处理中/, '单 Agent 处于 working 态时底栏与菜单状态保持同步');

  const offlineHook = mountHook(ConnectionStatus, [{ connected: false, hasAgents: false }]);
  offlineHook.result.props.setOpen(true);
  offlineHook.render();
  const offlinePopover = offlineHook.result.type(offlineHook.result.props);
  const offlinePopoverMarkup = renderToStaticMarkup(offlinePopover.props.content);
  assert.match(offlinePopoverMarkup, /服务断开/);
  assert.match(offlinePopoverMarkup, /data-testid="workspace-connection-refresh"[\s\S]*?刷新页面连接/);
  offlineHook.unmount();
});

test('原生画板阶段切换联动派发 miyoo:native-simulators-changed，状态栏监听并带节流 refresh=1（#246, #251）', async t => {
  const { NATIVE_SIM_CHANGED_EVENT } = await import('../../src/board/native-live-model.mjs');
  assert.equal(NATIVE_SIM_CHANGED_EVENT, 'miyoo:native-simulators-changed');
  const { StatusBar } = await loadComponent('src/workspace/status-bar.jsx');
  const { mountHook } = await import('../helpers/react-hook-harness.mjs');

  const winListeners = new Map();
  const timers = [];
  let intervalCalled = false;
  const fetchedUrls = [];
  const savedWin = globalThis.window;
  const savedLoc = globalThis.location;
  const savedDoc = globalThis.document;
  const savedFetch = globalThis.fetch;
  const savedSetTimeout = globalThis.setTimeout;
  const savedClearTimeout = globalThis.clearTimeout;
  const savedSetInterval = globalThis.setInterval;
  globalThis.window = {
    location: { pathname: '/demo/' },
    addEventListener: (type, fn) => {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener: (type, fn) => {
      winListeners.set(type, (winListeners.get(type) ?? []).filter(item => item !== fn));
    },
    dispatchEvent: ev => {
      for (const fn of winListeners.get(ev.type) ?? []) fn(ev);
      return true;
    },
  };
  globalThis.location = globalThis.window.location;
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  };
  globalThis.fetch = async url => {
    fetchedUrls.push(String(url));
    return { ok: true, json: async () => ({ ok: true, platforms: {} }) };
  };
  globalThis.setTimeout = fn => { timers.push(fn); return timers.length; };
  globalThis.clearTimeout = () => {};
  globalThis.setInterval = () => { intervalCalled = true; return 0; };
  t.after(() => {
    globalThis.window = savedWin;
    globalThis.location = savedLoc;
    globalThis.document = savedDoc;
    globalThis.fetch = savedFetch;
    globalThis.setTimeout = savedSetTimeout;
    globalThis.clearTimeout = savedClearTimeout;
    globalThis.setInterval = savedSetInterval;
  });

  const hook = mountHook(StatusBar, [{ connected: true, isPublicReview: false, projectId: 'proj-demo', registry: { entries: () => [] } }]);
  hook.flush();
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  assert.equal(intervalCalled, false, '禁止引入后台定时器轮询');
  assert.equal((winListeners.get(NATIVE_SIM_CHANGED_EVENT) ?? []).length, 1, '状态栏应订阅 miyoo:native-simulators-changed');

  fetchedUrls.length = 0;
  globalThis.window.dispatchEvent({ type: NATIVE_SIM_CHANGED_EVENT, detail: { platform: 'ios', phase: 'booted' } });
  assert.equal(timers.length, 1);
  timers[0]();
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  assert.ok(fetchedUrls.some(url => url.includes('refresh=1')), `收到事件应触发 refresh=1 刷新，实际：${JSON.stringify(fetchedUrls)}`);

  hook.unmount();
  assert.equal((winListeners.get(NATIVE_SIM_CHANGED_EVENT) ?? []).length, 0, '卸载后必须移除事件监听');
});

test('右下角提示条位于画布安全底部间距之上且层级高于画布元素', () => {
  const notice = distCssDeclarations('.board-move-notice');
  const noticeZ = Number(notice.get('z-index'));
  assert.ok(Number.isFinite(noticeZ) && noticeZ >= 5, '提示条层级应高于画布元素');
  assert.equal(
    notice.get('inset'),
    'auto var(--workspace-gutter) var(--workspace-bottom-clearance) auto',
    '提示条底部须抬高至 --workspace-bottom-clearance 以上',
  );
});

test('底部通栏状态条渲染左段连接态与右段 Agent 摘要，Toast 独立浮于状态条上方', async () => {
  const { StatusBar } = await loadComponent('src/workspace/status-bar.jsx');
  const markup = renderToStaticMarkup(React.createElement(StatusBar, {
    connected: true,
    hasAgents: true,
    agents: [{ agentId: 'a1', displayName: 'Claude', status: 'working' }],
    registry: { entries: () => [] },
    message: { text: '已存到修改单', action: { label: '去连接', onClick: () => {} } },
  }));
  assert.match(markup, /data-slot="status-left"/);
  assert.match(markup, /data-slot="status-right"/);
  assert.doesNotMatch(markup, /data-slot="status-agents"/);
  assert.match(markup, /Claude 处理中/);
  assert.match(markup, /data-testid="workspace-toast"/);
});

test('右侧操作栏恢复抓手/鼠标箭头图标、默认不选中、空格选中抓手、不再具备路径动画且统一全局 Tooltip', async () => {
  const { CanvasToolbar } = await loadComponent('src/canvas/canvas-toolbar.jsx');
  const markup = renderToStaticMarkup(React.createElement(CanvasToolbar, {
    onZoomCommand: () => {},
    onFocus: () => {},
    mode: 'preview',
    spacePanning: false,
    onMode: () => {},
    mobile: false,
    overlays: true,
    onToggleOverlays: () => {},
  }));
  assert.equal(/ui-tool-tip-trigger/.test(markup), false, '不应再使用自定义 FocusTooltip 包装');
  const buttons = [...markup.matchAll(/<button\b[^>]*>/g)].map(match => match[0]);
  assert.equal(buttons.length, 8, '右侧操作栏应渲染 8 个工具按钮');
  for (const button of buttons) {
    assert.equal(/\btitle=/.test(button), false, `工具按钮不应保留原生 title：${button}`);
    assert.equal(/aria-pressed="true"/.test(button), false, `默认常态下工具栏不应预设选中高亮：${button}`);
  }
  assert.match(buttons[0], /aria-label="预览 \/ 抓手"/);
  assert.match(buttons[0], /aria-keyshortcuts="Space"/);
  assert.match(buttons[0], /aria-pressed="false"/);
  assert.match(buttons[1], /aria-label="属性编辑"/);
  assert.match(buttons[1], /aria-keyshortcuts="V"/);
  assert.match(buttons[1], /aria-pressed="false"/);
  assert.match(buttons[2], /aria-label="添加标注"/);
  assert.match(buttons[2], /aria-keyshortcuts="C"/);
  assert.match(buttons[2], /aria-pressed="false"/);
  assert.match(buttons[3], /aria-label="新建画板"/);
  assert.match(buttons[3], /aria-keyshortcuts="A"/);
  assert.match(buttons[3], /aria-pressed="false"/);
  assert.match(buttons[4], /aria-label="文本"/);
  assert.match(buttons[4], /aria-keyshortcuts="T"/);
  assert.match(buttons[4], /aria-pressed="false"/);
  assert.match(markup, /data-glyph="Hand"/);
  assert.match(markup, /data-glyph="MousePointer2"/);
  assert.match(markup, /data-glyph="Frame"/);
  assert.equal(/data-glyph="PaintbrushVertical"/.test(markup), false, '右侧工具栏不得出现 PaintbrushVertical');
  assert.equal((markup.match(/ui-path-glyph/g) ?? []).length, 0, '右侧工具栏不应再接入 PathGlyph 路径动画');
  assert.equal((markup.match(/canvas-dock-slot/g) ?? []).length, 8, '右侧工具栏 8 个按钮均应包裹在 Dock 槽位中');

  const spaceMarkup = renderToStaticMarkup(React.createElement(CanvasToolbar, {
    onZoomCommand: () => {},
    onFocus: () => {},
    mode: 'preview',
    spacePanning: true,
    onMode: () => {},
    mobile: false,
    overlays: true,
    onToggleOverlays: () => {},
  }));
  const spaceButtons = [...spaceMarkup.matchAll(/<button\b[^>]*>/g)].map(match => match[0]);
  assert.match(spaceButtons[0], /aria-pressed="true"/, '按住空格时抓手按钮应立即高亮为选中态');
  assert.match(spaceButtons[1], /aria-pressed="false"/);

  const editMarkup = renderToStaticMarkup(React.createElement(CanvasToolbar, {
    onZoomCommand: () => {},
    onFocus: () => {},
    mode: 'edit',
    spacePanning: false,
    onMode: () => {},
    mobile: false,
    overlays: true,
    onToggleOverlays: () => {},
  }));
  const editButtons = [...editMarkup.matchAll(/<button\b[^>]*>/g)].map(match => match[0]);
  assert.match(editButtons[0], /aria-pressed="false"/);
  assert.match(editButtons[1], /aria-pressed="true"/, '属性编辑模式选中第二个 MousePointer2 按钮');

  const { ShortcutTooltip } = await loadComponent('src/workspace/shortcut-tooltip.jsx');
  const { findElements, mountHook } = await import('../helpers/react-hook-harness.mjs');
  const toolbarHook = mountHook(CanvasToolbar, [{
    onZoomCommand: () => {},
    onFocus: () => {},
    mode: 'preview',
    spacePanning: false,
    onMode: () => {},
    mobile: false,
    overlays: true,
    onToggleOverlays: () => {},
  }]);
  const capsule = findElements(toolbarHook.result, el => Array.isArray(el?.props?.groups))[0];
  const groupActions = (capsule?.props?.groups ?? []).map(group => group.actions);
  const tooltipNodes = findElements(groupActions, el => el?.props?.content === '聚焦当前页面');
  assert.equal(tooltipNodes.length, 1);
  assert.equal(tooltipNodes[0].props.placement, 'start');
  assert.equal(tooltipNodes[0].props.keepFocus, undefined, '右侧操作栏不应再使用 keepFocus 绕开全局 Tooltip');
  toolbarHook.unmount();

  const scHook = mountHook(ShortcutTooltip, [{ label: '显示全部', shortcut: ['⌘', '0'], placement: 'start', children: React.createElement('button') }]);
  assert.notEqual(scHook.result?.type?.name, 'FocusTooltip', 'ShortcutTooltip 应直接复用全局 Tooltip');
  assert.equal(scHook.result?.props?.placement, 'start');
  scHook.unmount();
});

test('左下角合体胶囊与头像栈去除悬停位移动画，支持 5 种状态且不注入多余 sr-only 或文字', async () => {
  const { ChangeSheetTriggerPill } = await loadComponent('src/inspector/unified-change-sheet.jsx');
  const { AgentAvatarStack } = await loadComponent('src/agents/agent-status-pill.jsx');
  const distCss = loadDistCss();
  assert.doesNotMatch(distCss, /\.agent-avatar-divider/);
  assert.doesNotMatch(distCss, /\[data-compact-agents\]/);

  const connectedSingleZero = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, {
    connected: true,
    agents: [{ agentId: 'a1', agentType: 'claude-code', name: 'Claude Code', working: true }],
    count: 0,
  }));
  assert.match(connectedSingleZero, /data-testid="change-sheet-trigger"/);
  assert.match(connectedSingleZero, /data-connected="true"/);
  assert.match(connectedSingleZero, /data-icon-only="true"/);
  assert.match(connectedSingleZero, /data-single-icon="true"/);
  assert.match(connectedSingleZero, /data-agent-brand="claude"/);
  assert.equal(/ui-sr-only/.test(connectedSingleZero), false);
  assert.equal(/change-sheet-trigger-count/.test(connectedSingleZero), false);

  const connectedWithChanges = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, {
    connected: true,
    agents: [
      { agentId: 'a1', agentType: 'claude-code', name: 'Claude Code', working: true },
      { agentId: 'a2', agentType: 'codex', name: 'Codex' },
    ],
    count: 5,
    hasHistory: true,
  }));
  assert.match(connectedWithChanges, /data-mode="changes"/);
  assert.match(connectedWithChanges, /data-has-count="true"/);
  assert.match(connectedWithChanges, /5 项修改/);
  assert.match(connectedWithChanges, /data-agent-brand="claude"/);
  assert.match(connectedWithChanges, /data-agent-brand="codex"/);

  const idleWithChanges = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, {
    connected: true,
    agents: [],
    count: 2,
  }));
  assert.match(idleWithChanges, /agent-placeholder-circle/);
  assert.match(idleWithChanges, /data-has-count="true"/);
  assert.match(idleWithChanges, /2 项修改/);

  const idleZero = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, {
    connected: true,
    agents: [],
    count: 0,
    hasHistory: true,
  }));
  assert.match(idleZero, /data-icon-only="true"/);
  assert.match(idleZero, /data-single-icon="true"/);
  assert.match(idleZero, /agent-placeholder-circle/);
  assert.equal(/服务已连接|历史修改单|修改单/.test(idleZero), false);

  const disconnectedMarkup = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, {
    connected: false,
    agents: [{ agentId: 'a1', agentType: 'claude-code', name: 'Claude Code' }],
    count: 3,
  }));
  assert.match(disconnectedMarkup, /data-connected="false"/);
  assert.match(disconnectedMarkup, /服务连接中断/);
  assert.equal(/3 项修改/.test(disconnectedMarkup), false);

  const interactiveStack = renderToStaticMarkup(React.createElement(AgentAvatarStack, {
    agents: [
      { agentId: 'a1', agentType: 'claude-code', name: 'Claude Code', canWake: true },
      { agentId: 'a2', agentType: 'codex', name: 'Codex', canWake: true },
    ],
    interactive: true,
    selectedAgentId: 'a2',
  }));
  assert.match(interactiveStack, /data-agent-target="a2"[^>]*data-target-selected="true"/);
});

test('官方品牌 SVG 图标完整渲染，且多个 Antigravity 图标实例 ID 互不冲突', async () => {
  const { AgentBrandGlyph } = await loadComponent('src/ui/icons.jsx');
  const markup = renderToStaticMarkup(React.createElement(
    React.Fragment,
    null,
    React.createElement(AgentBrandGlyph, { brand: 'claude' }),
    React.createElement(AgentBrandGlyph, { brand: 'codex' }),
    React.createElement(AgentBrandGlyph, { brand: 'cursor' }),
    React.createElement(AgentBrandGlyph, { brand: 'copilot' }),
    React.createElement(AgentBrandGlyph, { brand: 'antigravity' }),
    React.createElement(AgentBrandGlyph, { brand: 'antigravity' }),
    React.createElement(AgentBrandGlyph, { brand: 'unknown-brand' }),
  ));

  const svgs = [...markup.matchAll(/<svg\b[^>]*class="agent-brand-svg"[^>]*>[\s\S]*?<\/svg>/g)].map(m => m[0]);
  assert.equal(svgs.length, 6);
  const allIds = [...markup.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
  assert.ok(allIds.length >= 20, `Antigravity 双实例应各自带唯一 mask/filter ID，实际 ${allIds.length}`);
  assert.equal(new Set(allIds).size, allIds.length, '多个 Antigravity 实例不得出现重复 SVG ID');

  for (const agySvg of svgs.slice(-2)) {
    const localIds = new Set([...agySvg.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
    const refs = [...agySvg.matchAll(/url\(#([^)]+)\)/g)].map(m => m[1]);
    assert.ok(refs.length > 0);
    for (const ref of refs) {
      assert.ok(localIds.has(ref), `url(#${ref}) 必须指向同一 SVG 实例内部的 id`);
    }
  }
});

test('底部状态条轻 Toast 独立浮于状态条上方，不混入 status-left 区域', async () => {
  const { StatusBar } = await loadComponent('src/workspace/status-bar.jsx');
  const statusBarMarkup = renderToStaticMarkup(React.createElement(StatusBar, {
    connected: true,
    registry: { entries: () => [] },
    message: { text: '已存到修改单，暂未连接 Agent', action: { label: '去连接', onClick: () => {} } },
  }));
  const [leftSection, toastSection] = statusBarMarkup.split('<div class="workspace-toast-anchor"');
  assert.match(leftSection, /workspace-status-connection/);
  assert.equal(/workspace-toast/.test(leftSection), false, '轻提示不得混入 status-left 区域');
  assert.match(toastSection, /data-testid="workspace-toast-region"/);
  assert.match(toastSection, /data-testid="workspace-toast"/);
  assert.match(toastSection, /已存到修改单，暂未连接 Agent/);
  assert.match(toastSection, /data-testid="workspace-toast-action"[\s\S]*?>去连接</);

  assert.equal(distCssDeclarations('.workspace-toast').get('padding'), '6px 14px');
});

test('Issue #95: 悬停头像与多 Agent 摘要展示 sessionTitle，无标题时优雅回退', async () => {
  const { agentTooltipText, formatAgentsSummary, AgentAvatarStack } = await loadComponent('src/agents/agent-status-pill.jsx');
  const agents = [
    { agentId: 'a1', agentType: 'antigravity', name: 'Antigravity', sessionTitle: '修复头像裁切', working: true, action: 'editing' },
    { agentId: 'a2', agentType: 'antigravity', name: 'Antigravity', sessionTitle: '重构路由', working: false },
    { agentId: 'a3', agentType: 'antigravity', name: 'Antigravity', working: false },
    { agentId: 'a4', agentType: 'claude-code', name: 'Claude Code', sessionTitle: '补充单测', working: true, action: 'reviewing' },
  ];
  const { formatAgentSessionLabels } = await import('../../src/agents/agent-target.mjs');
  const labeled = formatAgentSessionLabels(agents);
  assert.equal(agentTooltipText(labeled[0]), 'Antigravity #1 · 修复头像裁切 · 修改中');
  assert.equal(agentTooltipText(labeled[1]), 'Antigravity #2 · 重构路由');
  assert.equal(agentTooltipText(labeled[2]), 'Antigravity #3');
  assert.equal(formatAgentsSummary(agents), 'Antigravity #1（修复头像裁切）、Antigravity #2（重构路由）、Antigravity #3、Claude（补充单测）');

  const interactiveHtml = renderToStaticMarkup(React.createElement(AgentAvatarStack, {
    agents,
    maxVisible: 3,
    interactive: true,
    onSelectAgent: () => {},
  }));
  assert.match(interactiveHtml, /aria-label="Antigravity #1 · 修复头像裁切 · 修改中"/);
  assert.match(interactiveHtml, /aria-label="Antigravity #2 · 重构路由"/);
  assert.match(interactiveHtml, /aria-label="Antigravity #3"/);
});

test('全局设置头像入口位于左栏底部第一位（展开态与 48px 窄条态），顶部仅保留项目标题（#244）', async () => {
  const { WorkspaceLeftNav } = await loadComponent('src/workspace/workspace-left-nav.jsx');
  const { GlobalSettingsMenu } = await loadComponent('src/workspace/global-settings-menu.jsx');
  const avatarChip = React.createElement(
    'div',
    { className: 'workspace-top-action-chip', 'data-testid': 'comment-author-chip' },
    React.createElement(GlobalSettingsMenu, {
      profile: { name: '阿杰', avatar: { kind: 'preset', id: 'p1' } },
    }),
  );

  const expandedMarkup = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '测试场景',
    collapsed: false,
    globalSettings: avatarChip,
  }, React.createElement('div', null, '场景')));
  const [expandedHeader, expandedFooter] = expandedMarkup.split('data-testid="left-nav-footer-icons"');
  assert.doesNotMatch(expandedHeader, /global-settings-trigger/, '顶部 header 不应包含头像入口');
  assert.match(expandedFooter, /workspace-left-footer-collapse[\s\S]*workspace-theme-toggle[\s\S]*workspace-left-footer-avatar[\s\S]*data-testid="comment-author-chip"[\s\S]*global-settings-trigger/);

  const railMarkup = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '测试场景',
    collapsed: true,
    globalSettings: avatarChip,
  }, React.createElement('div', null, '场景')));
  const [railHeader, railFooter] = railMarkup.split('data-testid="left-nav-footer-icons"');
  assert.doesNotMatch(railHeader, /global-settings-trigger/, '窄条态顶部 header 不应包含头像入口');
  assert.match(railFooter, /workspace-left-footer-collapse[\s\S]*workspace-theme-toggle[\s\S]*workspace-left-footer-avatar[\s\S]*data-testid="comment-author-chip"[\s\S]*global-settings-trigger/);

  const avatar = distCssDeclarations('.review-avatar');
  assert.equal(avatar.get('aspect-ratio'), '1');
  assert.equal(avatar.get('max-inline-size'), 'none');
  assert.equal(avatar.get('max-block-size'), 'none');
  assert.equal(avatar.get('flex'), 'none');
});

test('右侧工具栏首分组包含顶部 Agent 槽位与正下方按需独立修改单入口', async () => {
  const { CanvasToolbar, dockMagnification, dockWidthMagnification } = await loadComponent('src/canvas/canvas-toolbar.jsx');
  const { ChangeSheetToolbarButton, ChangeSheetTriggerPill } = await loadComponent('src/inspector/unified-change-sheet.jsx');
  const agentEntry = React.createElement('button', {
    type: 'button',
    className: 'ui-tool-button agent-toolbar-trigger',
    'data-testid': 'agent-toolbar-trigger',
    'data-layout': 'toolbar',
    'data-connected': 'true',
  });
  const sheetBtn = React.createElement(ChangeSheetToolbarButton, {
    count: 3,
    open: false,
  });
  const markup = renderToStaticMarkup(React.createElement(CanvasToolbar, {
    onZoomCommand: () => {},
    onFocus: () => {},
    mode: 'preview',
    spacePanning: false,
    onMode: () => {},
    mobile: false,
    overlays: true,
    onToggleOverlays: () => {},
    agentTrigger: agentEntry,
    changeSheetTrigger: sheetBtn,
  }));
  const groups = [...markup.matchAll(/<div role="group" aria-label="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(groups, ['Agent 与修改单', '模式', '元素', '视图']);
  assert.match(markup, /data-testid="agent-toolbar-trigger"[\s\S]*data-testid="change-sheet-trigger"/, 'Agent 入口位于修改单入口正上方且归属同一首分组');
  assert.match(markup, /data-testid="change-sheet-trigger"[^>]*data-layout="toolbar"/);
  const sheetButtonMarkup = markup.match(/<button[^>]*data-testid="change-sheet-trigger"[\s\S]*?<\/button>/)?.[0] ?? '';
  assert.match(sheetButtonMarkup, /data-glyph="ListTodo"[^>]*data-glyph-size="20"/, '右侧工具栏修改单图标应为 ListTodo 且统一为 20×20');
  assert.doesNotMatch(sheetButtonMarkup, /change-sheet-trigger-count/, '右侧工具栏修改单入口不应渲染数字角标');
  assert.equal(renderToStaticMarkup(React.createElement(ChangeSheetToolbarButton, { count: 0 })), '', '无待发/回退条目时独立修改单入口完全隐藏');
  assert.ok(distCssHasRule(/^\.change-sheet-popover-layer$/, /right:[^;]*--workspace-toolbar-width/));
  assert.ok(distCssHasRule(/^\.change-sheet-popover-layer$/, /left:[^;]*--workspace-left-width/));
  assert.doesNotMatch(markup, /agent-hover-list|agent-hover-trigger/, '工具栏入口悬停只显示 Tooltip，不出旧悬停菜单');

  const canvasControls = distCssDeclarations('.canvas-controls');
  assert.equal(canvasControls.get('inline-size'), 'max-content', '右侧工具栏容器宽度应随 Dock 放大一并伸缩');
  const toolCapsule = distCssDeclarations('.canvas-controls .ui-tool-capsule');
  assert.equal(toolCapsule.get('inline-size'), 'max-content', '胶囊背景宽度应随槽位放大一并伸缩');
  assert.equal(toolCapsule.get('justify-items'), 'end', '右侧工具栏胶囊内元素向右对齐并向左放大');
  const dockItem = distCssDeclarations('.canvas-controls .canvas-dock-item');
  assert.equal(dockItem.get('transform-origin'), 'right center', '放大原点应在右侧居中以向左展开');
  const distCss = loadDistCss();
  assert.ok(
    distCssHasRule(
      /\.canvas-controls:not\(\[data-dock-magnify=off\]\)\s+\.ui-tool-capsule:has\(\.canvas-dock-slot:hover\)\s+\.canvas-dock-slot:not\(:hover\)\s+\.ui-tool-button:not\(\[aria-pressed=true\]\):not\(\[aria-expanded=true\]\):not\(:disabled\):not\(\[aria-disabled=true\]\)>:is\(svg,\.ui-morph-glyph\)/,
      /opacity:\.?48/,
    ),
    '悬停某一个 Dock 入口时，仅弱化未选中、未展开且非禁用的闲置入口图标',
  );
  assert.doesNotMatch(
    distCss,
    /\.canvas-controls\s+\.ui-tool-capsule:has\(\.canvas-dock-slot:hover\)\s+\.canvas-dock-slot:not\(:hover\)\{/,
    '不应直接对 .canvas-dock-slot 容器设置 hover 弱化透明度',
  );
  const capsuleHover = distCssDeclarations('.workspace .canvas-controls .ui-tool-capsule:hover');
  assert.equal(capsuleHover.get('background'), undefined, '胶囊外框 hover 时不应切换背景色');
  assert.equal(capsuleHover.get('background-color'), undefined, '胶囊外框 hover 时不应切换背景色');
  assert.ok(
    distCssHasRule(/\.canvas-controls\s+\.ui-tool-button\[aria-pressed=true\]/, /canvas-tool-select/),
    '工具栏按钮选中时应触发背景动效',
  );
  assert.ok(
    distCssHasRule(/\.canvas-controls\s+\.ui-tool-button\[aria-pressed=true\]>:is\(svg,\.ui-morph-glyph\)/, /canvas-tool-icon-select/),
    '工具栏按钮选中时图标应触发微动效',
  );
  assert.ok(Number.isFinite(dockMagnification) && Number.isFinite(dockWidthMagnification), 'Dock 应分别导出图标放大倍率与背景宽度倍率');
  assert.ok(dockWidthMagnification < dockMagnification, 'hover 时背景宽度倍率应小于图标放大倍率');

  const multiToolbar = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, {
    layout: 'toolbar',
    connected: true,
    count: 9,
    agents: [
      { agentId: 'a1', agentType: 'antigravity', name: 'Antigravity', lastActiveAt: '2026-12-17T06:00:00Z' },
      { agentId: 'a2', agentType: 'codex', name: 'Codex', lastActiveAt: '2026-12-17T07:00:00Z' },
    ],
  }));
  const toolbarAvatars = [...multiToolbar.matchAll(/data-agent-avatar="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(toolbarAvatars, ['a2'], '工具栏入口只显示最近使用的单个 Agent 图标');
  assert.match(multiToolbar, /data-count="9"/);
  const { mountHook } = await import('../helpers/react-hook-harness.mjs');
  const triggerHook = mountHook(ChangeSheetToolbarButton, [{ count: 3, onClick: () => {} }]);
  assert.equal(triggerHook.result?.props?.content, '修改单', '独立修改单工具栏按钮 Tooltip 只显示功能名称「修改单」');
  triggerHook.unmount();
});
