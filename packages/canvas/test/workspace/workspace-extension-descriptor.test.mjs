import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { mountHook } from '../helpers/react-hook-harness.mjs';
import { createCommandBus } from '../../src/lib/command-bus.mjs';
import { createSseTopicHub } from '../../src/canvas/sse-topic-hub.mjs';
import {
  buildExtensionRestoreMenuItem,
  createExtensionRegistry,
  defineWorkspaceExtension,
  dispatchExtensionHideCleanup,
  dispatchExtensionOpen,
  readExtensionHidden,
  shouldShowExtensionLeftEntry,
  shouldShowExtensionRestoreItem,
  writeExtensionHidden,
} from '../../src/workspace/extension-descriptor.mjs';
import {
  WORKSPACE_COMMANDS,
  createWorkspaceStore,
  selectPaneCollabSlice,
} from '../../src/workspace/workspace-store.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
  };
}

test('[业务] extension-descriptor：描述符校验、按 scope 隐藏与恢复菜单以及命令联动', () => {
  assert.throws(() => defineWorkspaceExtension({ id: '', label: '空', icon: 'Box' }), /缺少必填字段/);
  const extA = defineWorkspaceExtension({
    id: 'notes-board',
    label: '协作笔记',
    icon: 'FileText',
    order: 7,
    rightPane: { render: () => null },
  });
  const extOverlay = defineWorkspaceExtension({
    id: 'runner-ext',
    label: '多端体验',
    icon: 'Smartphone',
    order: 8,
    requireContentWhenLocal: true,
    overlay: { render: () => null },
  });

  const registry = createExtensionRegistry([extOverlay, extA]);
  assert.deepEqual(registry.list().map(d => d.id), ['notes-board', 'runner-ext']);
  assert.throws(() => registry.register(extA), /重复注册/);

  // 按 scope 隔离持久化隐藏状态
  const storage = createMemoryStorage();
  assert.equal(readExtensionHidden(storage, extA, 'proj-a'), false);
  writeExtensionHidden(storage, extA, 'proj-a', true);
  assert.equal(readExtensionHidden(storage, extA, 'proj-a'), true);
  assert.equal(readExtensionHidden(storage, extA, 'proj-b'), false);

  // 本地模式隐藏后左栏消失、「+ 新建」出现恢复项；公网模式仅按 hasContent 显隐且无恢复菜单
  assert.equal(shouldShowExtensionLeftEntry(extA, { isPublicReview: false, hidden: true, hasContent: true }), false);
  assert.equal(shouldShowExtensionRestoreItem(extA, { isPublicReview: false, hidden: true, hasContent: false }), true);
  assert.equal(shouldShowExtensionLeftEntry(extA, { isPublicReview: true, hidden: true, hasContent: true }), true);
  assert.equal(shouldShowExtensionRestoreItem(extA, { isPublicReview: true, hidden: true, hasContent: true }), false);

  // requireContentWhenLocal 在本地无内容时不显示入口与恢复项
  assert.equal(shouldShowExtensionLeftEntry(extOverlay, { isPublicReview: false, hidden: false, hasContent: false }), false);
  assert.equal(shouldShowExtensionRestoreItem(extOverlay, { isPublicReview: false, hidden: true, hasContent: false }), false);
  assert.equal(shouldShowExtensionLeftEntry(extOverlay, { isPublicReview: false, hidden: false, hasContent: true }), true);

  let restored = false;
  const restoreItem = buildExtensionRestoreMenuItem(extA, { onRestore: () => { restored = true; } });
  assert.equal(restoreItem.id, 'notes-board');
  assert.equal(restoreItem.paneKind, 'notes-board');
  restoreItem.onSelect();
  assert.equal(restored, true);

  // 主打开与隐藏清理分别派发到右栏标签与全屏遮罩命令
  const dispatched = [];
  const bus = { dispatch: (cmd, payload) => { dispatched.push([cmd, payload]); return true; } };
  dispatchExtensionOpen(extA, bus);
  dispatchExtensionHideCleanup(extA, bus);
  dispatchExtensionOpen(extOverlay, bus);
  dispatchExtensionHideCleanup(extOverlay, bus);
  assert.deepEqual(dispatched, [
    [WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, { kind: 'notes-board' }],
    [WORKSPACE_COMMANDS.CLOSE_RIGHT_TABS_BY_KIND, 'notes-board'],
    [WORKSPACE_COMMANDS.OPEN_OVERLAY, 'runner-ext'],
    [WORKSPACE_COMMANDS.CLOSE_OVERLAY, 'runner-ext'],
  ]);
});

test('[业务] workspaceStore：collabContextStore 响应式通知、旧 getter 兼容、activeOverlayId 与 sseTopicHub 隔离', async () => {
  assert.equal(WORKSPACE_COMMANDS.LOCATE_REQUIREMENT_BOARD, WORKSPACE_COMMANDS.LOCATE_BOARD);

  const store = createWorkspaceStore('proj-ext');
  const notifications = [];
  const unsub = store.collabContextStore.subscribe(() => {
    notifications.push(selectPaneCollabSlice(store.collabContextStore.getState(), 'component-library'));
  });

  const ctx1 = {
    agents: [{ agentId: 'a1', name: 'Claude' }],
    targetAgent: { agentId: 'a1' },
    selectedBot: { botId: 'bot-1' },
    launchState: null,
    current: { id: 'scene-1', title: '首页' },
    voice: { active: false },
    promptVoiceResult: null,
  };
  store.setCollabContext(ctx1);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].targetAgent?.agentId, 'a1');
  assert.equal(notifications[0].selectedBot?.botId, 'bot-1');
  assert.equal(notifications[0].sceneId, 'scene-1');
  assert.equal(store.getReqBoardContext()?.targetAgent?.agentId, 'a1');

  // 兼容旧 setReqBoardContext，并支持按 kind 覆写与还原
  store.setReqBoardContext({ ...ctx1, targetAgent: { agentId: 'a2' } });
  assert.equal(store.getPaneContext('requirement-board')?.targetAgent?.agentId, 'a2');
  assert.equal(selectPaneCollabSlice(store.collabContextStore.getState(), 'requirement-board').targetAgent?.agentId, 'a2');

  // 相同引用重复写入不触发多余通知
  const countBefore = notifications.length;
  store.setCollabContext(ctx1);
  assert.equal(notifications.length, countBefore);
  unsub();

  // activeOverlayId 全屏遮罩状态托管
  assert.equal(store.getState().activeOverlayId, null);
  store.setState(prev => ({ ...prev, activeOverlayId: 'runner' }));
  assert.equal(store.getState().activeOverlayId, 'runner');

  // sseTopicHub 按主题精准投递且隔离单个回调异常
  const hub = createSseTopicHub();
  const reqPayloads = [];
  const compPayloads = [];
  const offErr = hub.subscribe('requirement-board', () => { throw new Error('boom'); });
  const offReq = hub.subscribe('requirement-board', p => reqPayloads.push(p));
  const offComp = hub.subscribe('component-library', p => compPayloads.push(p));
  hub.emit('requirement-board', { kind: 'refresh', seq: 1 });
  assert.deepEqual(reqPayloads, [{ kind: 'refresh', seq: 1 }]);
  assert.deepEqual(compPayloads, []);
  offErr();
  offReq();
  hub.emit('requirement-board', { kind: 'refresh', seq: 2 });
  assert.equal(reqPayloads.length, 1);
  offComp();
});

test('[业务] builtin-extensions 与 useWorkspaceExtensions：隐藏/恢复、Tooltip 折叠态与响应式协作上下文', async () => {
  const { builtinExtensionRegistry, useReactivePaneCollabContext } = await loadBundledModule(
    'src/workspace/builtin-extensions.mjs',
    { shimReactDom: true, jsx: 'automatic' },
  );
  const { ExtensionLeftNavEntry, useWorkspaceExtensions } = await loadBundledModule(
    'src/workspace/use-workspace-extensions.jsx',
    { shimReactDom: true, jsx: 'automatic' },
  );

  // 3 个内置扩展均已声明式自注册
  assert.deepEqual(
    builtinExtensionRegistry.list().map(d => d.id),
    ['requirement-board', 'component-library', 'multi-device-runner'],
  );

  // ExtensionLeftNavEntry 在折叠态输出 rail 样式，公网模式不渲染右键隐藏包装
  const reqDesc = builtinExtensionRegistry.get('requirement-board');
  const collapsedLocalHtml = renderToStaticMarkup(React.createElement(ExtensionLeftNavEntry, {
    descriptor: reqDesc,
    collapsed: true,
    isPublicReview: false,
    onOpen: () => {},
    onHide: () => {},
  }));
  assert.match(collapsedLocalHtml, /req-board-entry-rail/);
  assert.match(collapsedLocalHtml, /req-board-entry-wrap--rail/);

  const publicHtml = renderToStaticMarkup(React.createElement(ExtensionLeftNavEntry, {
    descriptor: reqDesc,
    collapsed: false,
    isPublicReview: true,
    onOpen: () => {},
    onHide: () => {},
  }));
  assert.doesNotMatch(publicHtml, /req-board-entry-wrap/);

  // useReactivePaneCollabContext 随 collabContextStore 实时更新
  const store = createWorkspaceStore('proj-reactive');
  const reactiveHook = mountHook(
    () => useReactivePaneCollabContext(store, 'component-library'),
    [],
  );
  assert.equal(reactiveHook.result.targetAgent, null);
  store.setCollabContext({
    agents: [{ agentId: 'bot-alpha' }],
    targetAgent: { agentId: 'bot-alpha' },
    selectedBot: { botId: 'bot-alpha' },
    current: { id: 's-home', title: '主页' },
    voice: { active: true },
  });
  reactiveHook.render();
  assert.equal(reactiveHook.result.targetAgent?.agentId, 'bot-alpha');
  assert.equal(reactiveHook.result.selectedBot?.botId, 'bot-alpha');
  assert.equal(reactiveHook.result.sceneId, 's-home');
  assert.equal(reactiveHook.result.voice?.active, true);
  reactiveHook.unmount();

  // useWorkspaceExtensions 端到端验证隐藏 -> 「+ 新建」恢复 -> 重显闭环
  const storage = createMemoryStorage();
  const bus = createCommandBus();
  const openedTabs = [];
  const closedKinds = [];
  bus.register(WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, 10, payload => { openedTabs.push(payload.kind); return true; });
  bus.register(WORKSPACE_COMMANDS.CLOSE_RIGHT_TABS_BY_KIND, 10, kind => { closedKinds.push(kind); return true; });

  const customExt = defineWorkspaceExtension({
    id: 'demo-ext',
    label: '演示扩展',
    icon: 'Layers',
    order: 9,
    rightPane: { render: () => null },
  });
  const extRegistry = createExtensionRegistry([customExt]);
  const extHook = mountHook(
    () => useWorkspaceExtensions({
      capabilities: { canCollaborateAgent: true },
      isPublicReview: false,
      data: { scope: 'proj-loop' },
      storage,
      workspaceStore: store,
      commandBus: bus,
      extensionRegistry: extRegistry,
    }),
    [],
  );

  // 初始态：左栏存在入口，恢复菜单为空
  const initialSlots = extHook.result.resolveLeftTopSlots().entries();
  assert.equal(initialSlots.some(s => s.id === 'demo-ext'), true);
  assert.equal(extHook.result.addablePaneItems.some(i => i.id === 'demo-ext'), false);

  // 触发左栏隐藏：持久化写入存储、关闭同类标签、左栏消失并出现在恢复菜单
  const entryEl = initialSlots.find(s => s.id === 'demo-ext').render({ collapsed: false });
  entryEl.props.onHide();
  extHook.render();
  assert.equal(readExtensionHidden(storage, customExt, 'proj-loop'), true);
  assert.deepEqual(closedKinds, ['demo-ext']);
  assert.equal(extHook.result.resolveLeftTopSlots().entries().some(s => s.id === 'demo-ext'), false);
  const restoreItem = extHook.result.addablePaneItems.find(i => i.id === 'demo-ext');
  assert.ok(restoreItem, '隐藏后应出现在「+ 新建」恢复菜单');

  // 点击恢复项：清除隐藏标记、重新打开右栏标签、左栏入口恢复
  restoreItem.onSelect();
  extHook.render();
  assert.equal(readExtensionHidden(storage, customExt, 'proj-loop'), false);
  assert.deepEqual(openedTabs, ['demo-ext']);
  assert.equal(extHook.result.resolveLeftTopSlots().entries().some(s => s.id === 'demo-ext'), true);
  extHook.unmount();
});
