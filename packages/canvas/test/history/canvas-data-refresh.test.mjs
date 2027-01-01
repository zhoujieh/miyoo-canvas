import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildAndStop, canvasRoot, createNodeBundlePlugin } from '../helpers/esbuild-test-helper.mjs';
import { createHistoryEngine } from '../../src/history/history-engine.mjs';

let canvasDataMod;
let boardPropsMod;
let canvasHistoryMod;

test.before(async () => {
  const buildModule = async relPath => {
    const out = await buildAndStop({
      entryPoints: [path.join(canvasRoot, relPath)],
      bundle: true,
      format: 'esm',
      write: false,
      jsx: 'automatic',
      plugins: [createNodeBundlePlugin({ shimReactDom: true })],
    });
    const code = out.outputFiles[0].text;
    return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
  };
  canvasDataMod = await buildModule('src/canvas/canvas-data.jsx');
  boardPropsMod = await buildModule('src/board/board-properties.jsx');
  canvasHistoryMod = await buildModule('src/history/use-canvas-history.jsx');
});

test('[持久化] canvas-data：sendPatch 后 etags 一致但 staleView 为 true → flushRefresh 必须替换更新 data.view', () => {
  const { shouldAcceptCanvasRefresh } = canvasDataMod;
  const sharedEtags = { canvas: 'e-c2', layout: 'e-l2', annotations: 'e-a1', profile: 'e-p1', mocks: 'e-m1' };
  const currentAfterPatch = {
    scope: 'proj-1',
    etags: sharedEtags,
    canvas: { groups: [{ id: 'sec-new', kind: 'section' }] },
    view: { groups: [] }, // PATCH 响应未更新 view
    runtime: { viewerScope: 'local' },
  };
  const incomingFull = {
    scope: 'proj-1',
    etags: { ...sharedEtags },
    canvas: { groups: [{ id: 'sec-new', kind: 'section' }] },
    view: { groups: [{ id: 'sec-new', kind: 'section' }] },
    runtime: { viewerScope: 'local' },
  };

  assert.equal(shouldAcceptCanvasRefresh(currentAfterPatch, incomingFull, { staleView: false }), false);
  assert.equal(shouldAcceptCanvasRefresh(currentAfterPatch, incomingFull, { staleView: true }), true);
});

test('[撤销] usePropertyHistory：接入 historyEngine 后 canUndo/canRedo 实时反映统一撤销栈状态', () => {
  const { usePropertyHistory } = boardPropsMod;
  const engine = createHistoryEngine();
  const data = { canvas: { groups: [], scenes: [], elements: [] }, layout: { nodes: {} }, etags: { canvas: 'c1', layout: 'l1' } };
  const patchDocument = async () => ({ ok: true });

  const readState = () => {
    let captured;
    function Probe() {
      captured = usePropertyHistory(data, patchDocument, { historyEngine: engine });
      return null;
    }
    renderToStaticMarkup(React.createElement(Probe));
    return { canUndo: captured.canUndo, canRedo: captured.canRedo, pending: captured.pending };
  };

  assert.deepEqual(readState(), { canUndo: false, canRedo: false, pending: false });

  engine.push({ id: 'add-sec', undo: async () => ({ ok: true }), redo: async () => ({ ok: true }) });
  assert.deepEqual(readState(), { canUndo: true, canRedo: false, pending: false });
});

test('[P1] SSE 重连 handleCanvasSseOpen 主动刷新 PageToken，首次建连不冗余刷新', () => {
  const { handleCanvasSseOpen } = canvasDataMod;
  let tokenRefreshCount = 0;
  let canvasRefreshCount = 0;
  let markedDirty = 0;
  const openEvents = [];

  // 首次建连：不刷新 PageToken
  handleCanvasSseOpen({
    isReconnect: false,
    setConnected: () => {},
    emitSseOpen: ev => openEvents.push(ev),
    refreshToken: () => { tokenRefreshCount += 1; },
    isDeferred: () => false,
    markDirty: () => { markedDirty += 1; },
    refreshCanvas: () => { canvasRefreshCount += 1; },
  });
  assert.equal(tokenRefreshCount, 0);
  assert.equal(canvasRefreshCount, 1);
  assert.deepEqual(openEvents, [{ reconnect: false }]);

  // 断线重连（含平滑重启后重连）：主动刷新 PageToken，即便处于 deferred 窗口也必须刷新
  handleCanvasSseOpen({
    isReconnect: true,
    setConnected: () => {},
    emitSseOpen: ev => openEvents.push(ev),
    refreshToken: () => { tokenRefreshCount += 1; },
    isDeferred: () => true,
    markDirty: () => { markedDirty += 1; },
    refreshCanvas: () => { canvasRefreshCount += 1; },
  });
  assert.equal(tokenRefreshCount, 1);
  assert.equal(markedDirty, 1);
  assert.equal(canvasRefreshCount, 1);
  assert.deepEqual(openEvents, [{ reconnect: false }, { reconnect: true }]);
});

test('[撤销] subscribeAgentOpLogToHistory：收到回退 state-rev 时重置基线与去重集合，不丢新 op-log', () => {
  const { subscribeAgentOpLogToHistory } = canvasHistoryMod;
  const { sseTopicHub } = canvasDataMod;
  const engine = createHistoryEngine();
  const unsub = subscribeAgentOpLogToHistory({
    engine,
    patchRef: { current: async () => ({ ok: true }) },
    topicHub: sseTopicHub,
  });
  try {
    // 初始 rev = 10，随后入栈一条 rev = 11 的 AI 修改
    sseTopicHub.emit('state-rev', { rev: 10, hasDelta: false });
    sseTopicHub.emit('op-log', {
      opId: 1,
      rev: 11,
      actorKind: 'agent',
      opType: 'upsert_board',
      command: { undoDelta: { version: 1, frames: [{ frameId: 'frame-r1', beforeHtml: 'a', afterHtml: 'b' }] } },
    });
    assert.equal(engine.getState().agentStepCount, 1);

    // 模拟服务端账本重置/重启后 rev 回退到 1
    sseTopicHub.emit('state-rev', { rev: 1, hasDelta: false });
    // 重启后新 AI 操作 rev = 2（低于历史基线 10）不得被丢弃
    sseTopicHub.emit('op-log', {
      opId: 2,
      rev: 2,
      actorKind: 'agent',
      opType: 'upsert_board',
      command: { undoDelta: { version: 1, frames: [{ frameId: 'frame-r2', beforeHtml: 'c', afterHtml: 'd' }] } },
    });
    assert.equal(engine.getState().agentStepCount, 2);
  } finally {
    unsub();
  }
});
