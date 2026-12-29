import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { createCommandBus } from '../../src/lib/command-bus.mjs';
import { createStore, shallowEqual, useStoreSelector } from '../../src/lib/create-store.mjs';
import { createCameraSession, SCENE_ENTRY_SCALE, sceneEntryCamera } from '../../src/canvas/camera-session.mjs';
import { resolveRestoreSceneTarget } from '../../src/workspace/scene-navigation-model.mjs';
import { createRightPaneRegistry } from '../../src/workspace/workspace-registry.mjs';
import {
  openRightTab,
  readRightPaneState,
  writeRightPaneState,
} from '../../src/workspace/workspace-layout-model.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
  };
}

test('CommandBus: 5 级 Escape 短路链严格按优先级降序执行并命中即短路', () => {
  const bus = createCommandBus();
  const calls = [];
  const state = {
    changeSheet: true,
    voice: true,
    styleDrafts: true,
    review: true,
    companion: true,
  };

  // 故意乱序注册，验证排序只由 priority 决定
  bus.register('escape:dismiss-expanded', 10, () => {
    calls.push('companion');
    if (!state.companion) return false;
    state.companion = false;
    return true;
  });
  bus.register('escape:dismiss-expanded', 30, () => {
    calls.push('styleDrafts');
    if (!state.styleDrafts) return false;
    state.styleDrafts = false;
    return true;
  });
  bus.register('escape:dismiss-expanded', 50, () => {
    calls.push('changeSheet');
    if (!state.changeSheet) return false;
    state.changeSheet = false;
    return true;
  });
  bus.register('escape:dismiss-expanded', 20, () => {
    calls.push('review');
    if (!state.review) return false;
    state.review = false;
    return true;
  });
  bus.register('escape:dismiss-expanded', 40, () => {
    calls.push('voice');
    if (!state.voice) return false;
    state.voice = false;
    return true;
  });

  // 连续触发 6 次 Escape：前 5 次严格按 changeSheet -> voice -> styleDrafts -> review -> companion 逐级短路，第 6 次返回 false
  assert.equal(bus.dispatch('escape:dismiss-expanded'), true);
  assert.deepEqual(calls, ['changeSheet']);

  calls.length = 0;
  assert.equal(bus.dispatch('escape:dismiss-expanded'), true);
  assert.deepEqual(calls, ['changeSheet', 'voice']);

  calls.length = 0;
  assert.equal(bus.dispatch('escape:dismiss-expanded'), true);
  assert.deepEqual(calls, ['changeSheet', 'voice', 'styleDrafts']);

  calls.length = 0;
  assert.equal(bus.dispatch('escape:dismiss-expanded'), true);
  assert.deepEqual(calls, ['changeSheet', 'voice', 'styleDrafts', 'review']);

  calls.length = 0;
  assert.equal(bus.dispatch('escape:dismiss-expanded'), true);
  assert.deepEqual(calls, ['changeSheet', 'voice', 'styleDrafts', 'review', 'companion']);

  calls.length = 0;
  assert.equal(bus.dispatch('escape:dismiss-expanded'), false);
  assert.deepEqual(calls, ['changeSheet', 'voice', 'styleDrafts', 'review', 'companion']);
});

test('CommandBus: 注销函数幂等、支持 AbortSignal 自动注销与同优先级 FIFO', () => {
  const bus = createCommandBus();
  const order = [];
  const controller = new AbortController();

  const offA = bus.register('cmd:test', 10, payload => {
    order.push(`a:${payload}`);
    return false;
  });
  bus.register('cmd:test', 10, payload => {
    order.push(`b:${payload}`);
    return false;
  }, { signal: controller.signal });

  assert.equal(bus.has('cmd:test'), true);
  assert.equal(bus.dispatch('cmd:test', '1'), false);
  assert.deepEqual(order, ['a:1', 'b:1']);

  // AbortSignal 触发自动注销
  controller.abort();
  order.length = 0;
  bus.dispatch('cmd:test', '2');
  assert.deepEqual(order, ['a:2']);

  // 已中止的 signal 不会注册成功
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  bus.register('cmd:test', 100, () => {
    order.push('never');
    return true;
  }, { signal: alreadyAborted.signal });
  order.length = 0;
  assert.equal(bus.dispatch('cmd:test', '3'), false);
  assert.deepEqual(order, ['a:3']);

  // 重复调用注销函数幂等且清库
  offA();
  offA();
  assert.equal(bus.has('cmd:test'), false);
  assert.equal(bus.dispatch('cmd:test', '4'), false);
});

test('场景切换相机目标与恢复状态迁移行为', async () => {
  const { applySceneRestoreTransition } = await loadBundledModule('src/workspace/use-scene-navigation.jsx');
  const storage = createMemoryStorage();
  const entries = [
    { id: 'scene-a', title: '首页' },
    { id: 'scene-b', title: '结账' },
  ];
  const session = createCameraSession('proj-cam', entries, storage);
  session.select('scene-a');
  session.update('scene-a', { x: 10, y: 20, zoom: 0.96 });
  session.select('scene-b');
  session.update('scene-b', { x: 120, y: 80, zoom: 1 });
  session.flush();

  assert.deepEqual(session.view('scene-a'), { x: 10, y: 20, zoom: 0.96 });
  assert.deepEqual(session.view('scene-b'), { x: 120, y: 80, zoom: 1 });

  // 场景切换 96% -> 100% 入场缩放起始相机保持中心世界坐标不动
  const entryCam = sceneEntryCamera({ x: 100, y: 50, s: 1 }, { left: 0, right: 800, top: 0, bottom: 600 });
  assert.equal(entryCam.s, SCENE_ENTRY_SCALE);

  // 撤销/重做历史恢复目标场景解析
  const model = {
    boards: new Map([['b-1', { id: 'b-1' }], ['b-2', { id: 'b-2' }]]),
    groupOf: boardId => (boardId === 'b-2' ? 'scene-b' : 'scene-a'),
  };
  const target = resolveRestoreSceneTarget({
    command: { sceneScopeId: 'scene-b' },
    currentId: 'scene-a',
    entries,
    sceneBoards: [{ id: 'b-1' }],
    model,
  });
  assert.equal(target?.id, 'scene-b');

  // 删除场景撤销/重做切场景迁移
  const switched = [];
  applySceneRestoreTransition(
    { kind: 'deleteGroup', group: { item: { id: 'scene-b', title: '结账', kind: 'free', nav: true } } },
    false,
    { currentId: 'scene-a', entries, chooseScene: next => switched.push(next.id) },
  );
  assert.deepEqual(switched, ['scene-b']);

  applySceneRestoreTransition(
    { kind: 'deleteGroup', group: { item: { id: 'scene-b', title: '结账', kind: 'free', nav: true } } },
    true,
    { currentId: 'scene-b', entries, chooseScene: next => switched.push(next.id) },
  );
  assert.deepEqual(switched, ['scene-b', 'scene-a']);
});

test('右侧面板多页签切换与 WorkspaceStore 跨项目 scope 隔离不串态', () => {
  const storage = createMemoryStorage();
  const registry = createRightPaneRegistry([
    { kind: 'inspector', label: '属性', singleton: true, render: () => null },
    { kind: 'changes', label: '变更清单', singleton: true, render: () => null },
    { kind: 'requirement-board', label: '需求看板', singleton: true, render: () => null },
  ]);

  let paneA = readRightPaneState(storage, 'project-a', registry);
  paneA = openRightTab(paneA, registry, 'inspector', { title: '属性', seq: 1 });
  paneA = openRightTab(paneA, registry, 'changes', { title: '变更清单', seq: 2 });
  assert.deepEqual(paneA.tabs.map(t => t.kind), ['inspector', 'changes']);
  assert.equal(paneA.activeTabId, paneA.tabs[1].id);
  writeRightPaneState(storage, 'project-a', paneA);

  let paneB = readRightPaneState(storage, 'project-b', registry);
  assert.equal(paneB.tabs.length, 0);
  paneB = openRightTab(paneB, registry, 'requirement-board', { title: '需求看板', seq: 1 });
  writeRightPaneState(storage, 'project-b', paneB);

  // inspector 页签为瞬时态不持久化，changes 与 requirement-board 按 scope 独立隔离持久化
  const restoredA = readRightPaneState(storage, 'project-a', registry);
  const restoredB = readRightPaneState(storage, 'project-b', registry);
  assert.deepEqual(restoredA.tabs.map(t => t.kind), ['changes']);
  assert.deepEqual(restoredB.tabs.map(t => t.kind), ['requirement-board']);

  // WorkspaceStore 跨项目隔离 + shallowEqual 去重 + useStoreSelector 渲染验证
  const storeA = createStore({ scope: 'project-a', mode: 'preview', inspectorOpen: false });
  const storeB = createStore({ scope: 'project-b', mode: 'preview', inspectorOpen: false });

  let notifyCount = 0;
  const unsub = storeA.subscribe(() => { notifyCount += 1; });
  storeA.setState({ mode: 'preview' }); // 浅相等不触发通知
  assert.equal(notifyCount, 0);

  storeA.setState({ mode: 'edit', inspectorOpen: true });
  assert.equal(notifyCount, 1);
  assert.equal(storeA.getState().mode, 'edit');
  assert.equal(storeB.getState().mode, 'preview');
  assert.equal(storeB.getState().inspectorOpen, false);

  assert.equal(shallowEqual({ a: 1, b: 2 }, { a: 1, b: 2 }), true);
  assert.equal(shallowEqual({ a: 1, b: 2 }, { a: 1, b: 3 }), false);

  function Probe() {
    const slice = useStoreSelector(storeA, s => ({ scope: s.scope, mode: s.mode }));
    return React.createElement('span', null, `${slice.scope}:${slice.mode}`);
  }
  assert.equal(renderToStaticMarkup(React.createElement(Probe)), '<span>project-a:edit</span>');

  storeA.reset();
  assert.equal(storeA.getState().mode, 'preview');
  unsub();
});
