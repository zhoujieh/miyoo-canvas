import assert from 'node:assert/strict';
import test from 'node:test';
import { createHistoryEngine } from '../../src/history/history-engine.mjs';
import { createAgentOpCommand } from '../../src/history/canvas-commands.mjs';
import {
  bindTopicSseEvents,
  emitSseStateRev,
  forwardFrameSseEvent,
  forwardOpLogSseEvent,
  sseTopicHub,
} from '../../src/canvas/sse-topic-hub.mjs';
import { AGENTS_API, buildAgentOpLogPath } from '../../src/agents/agents-api.mjs';

test('[撤销] createAgentOpCommand：实体差量校验、撤销/重做、409 ETag 重试与足迹冲突检测', async () => {
  assert.equal(createAgentOpCommand({ op: { command: {} }, patchDocument: async () => ({ ok: true }) }), null);
  assert.equal(createAgentOpCommand({ op: { command: { undoDelta: { truncated: true } } }, patchDocument: async () => ({ ok: true }) }), null);
  assert.equal(createAgentOpCommand({ op: { command: { undoDelta: { version: 1 } } }, patchDocument: async () => ({ ok: true }) }), null);

  const state = {
    canvas: {
      groups: [{ id: 'scene-1', title: '主场景', kind: 'free', nav: true }],
      scenes: [
        { id: 'board-1', title: '原页', parent: 'scene-1', source: { kind: 'placeholder' } },
        { id: 'board-ai', title: 'AI 页', parent: 'scene-1', source: { kind: 'placeholder' } },
      ],
      elements: [{ id: 'note-ai', kind: 'text', scene: 'scene-1', text: 'AI 便签' }],
    },
    layout: {
      nodes: {
        'board-1': { x: 120, y: 80 },
        'board-ai': { x: 520, y: 0 },
        'note-ai': { x: 40, y: 200, w: 200, h: 40 },
      },
    },
    etags: { canvas: 'c-2', layout: 'l-2' },
  };

  let layoutConflictOnce = true;
  let deferredCalls = 0;
  const patchDocument = Object.assign(
    async (doc, body) => {
      if (doc === 'canvas' && body.op === 'applyEntityDelta') {
        for (const [col, entries] of Object.entries(body.collections)) {
          state.canvas[col] ??= [];
          for (const entry of entries) {
            if (entry.item === null) {
              state.canvas[col] = state.canvas[col].filter(i => i.id !== entry.id);
            } else {
              const idx = state.canvas[col].findIndex(i => i.id === entry.id);
              if (idx >= 0) state.canvas[col][idx] = structuredClone(entry.item);
              else state.canvas[col].splice(Math.min(entry.index ?? state.canvas[col].length, state.canvas[col].length), 0, structuredClone(entry.item));
            }
          }
        }
        state.etags.canvas = 'c-3';
        return { ok: true, status: 200, etag: state.etags.canvas };
      }
      if (doc === 'layout') {
        if (layoutConflictOnce) {
          layoutConflictOnce = false;
          return { ok: false, status: 409 };
        }
        for (const [id, val] of Object.entries(body.nodes)) {
          if (val === null) delete state.layout.nodes[id];
          else state.layout.nodes[id] = structuredClone(val);
        }
        state.etags.layout = 'l-3';
        return { ok: true, status: 200, etag: state.etags.layout };
      }
      return { ok: false, status: 400 };
    },
    {
      fetchLatestEtag: async doc => state.etags[doc],
      withDeferredRefresh: async fn => { deferredCalls += 1; return fn(); },
    },
  );

  const op = {
    opId: 11,
    rev: 9,
    actorKind: 'agent',
    opType: 'batch_mutate',
    label: 'AI 新增画板与便签',
    sceneId: 'scene-1',
    footprint: { boardIds: ['board-ai'], elementIds: ['note-ai'] },
    command: {
      undoDelta: {
        version: 1,
        collections: {
          scenes: [{ id: 'board-ai', before: null, after: { index: 1, item: structuredClone(state.canvas.scenes[1]) } }],
          elements: [{ id: 'note-ai', before: null, after: { index: 0, item: structuredClone(state.canvas.elements[0]) } }],
        },
        layout: {
          before: { 'board-1': null, 'board-ai': null, 'note-ai': null },
          after: { 'board-1': { x: 0, y: 0 }, 'board-ai': { x: 520, y: 0 }, 'note-ai': { x: 40, y: 200, w: 200, h: 40 } },
          frozenLayoutIds: ['board-1'],
        },
      },
    },
  };

  const engine = createHistoryEngine({
    getSnapshot: () => ({ data: structuredClone(state), etags: { ...state.etags } }),
  });

  const cmd = createAgentOpCommand({ op, patchDocument });
  assert.ok(cmd);
  engine.push(cmd, { actorKind: 'agent' });
  assert.equal(engine.getState().agentStepCount, 1);

  // 撤销 AI 改动（支持 actorFilter 兼容参数）：board-1 在 frozenLayoutIds 内即使被人类挪到 (120, 80) 也不冲突且被保留
  const undoRes = await engine.undo({ actorFilter: 'agent' });
  assert.equal(undoRes.ok, true);
  assert.equal(deferredCalls, 1);
  assert.deepEqual(state.canvas.scenes.map(s => s.id), ['board-1']);
  assert.equal(state.canvas.elements.length, 0);
  assert.deepEqual(state.layout.nodes, { 'board-1': { x: 120, y: 80 } });

  // 重做 AI 改动恢复 board-ai 与 note-ai
  const redoRes = await engine.redo({ actorKind: 'agent' });
  assert.equal(redoRes.ok, true);
  assert.deepEqual(state.canvas.scenes.map(s => s.id), ['board-1', 'board-ai']);
  assert.equal(state.canvas.elements.length, 1);

  // 外部篡改 board-ai 后再撤销：触发足迹冲突并弹出步骤
  state.canvas.scenes[1].title = '人类手工改名';
  const conflictRes = await engine.undo({ actorKind: 'agent' });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.reason, 'conflict');
  assert.equal(engine.getState().agentStepCount, 0);

  // 画布不可用时的校验报错路径与写入失败路径
  const emptyCmd = createAgentOpCommand({
    op,
    patchDocument: async () => ({ ok: false, status: 500, diagnostics: [{ message: '写盘失败' }] }),
  });
  assert.equal(emptyCmd.validate({ data: null }, { redo: false }).conflict, true);
  const failApply = await emptyCmd.undo({ snapshot: { data: state, etags: state.etags } });
  assert.equal(failApply.ok, false);
  assert.equal(failApply.message, '写盘失败');
});

test('[SSE] sse-topic-hub 转发 op-log / frame / state-rev 事件与 buildAgentOpLogPath', () => {
  const received = [];
  const offOp = sseTopicHub.subscribe('op-log', p => received.push(['op-log', p]));
  const offFrame = sseTopicHub.subscribe('frame', p => received.push(['frame', p]));
  const offRev = sseTopicHub.subscribe('state-rev', p => received.push(['state-rev', p]));

  const listeners = new Map();
  const fakeEventSource = {
    addEventListener(name, fn) { listeners.set(name, fn); },
  };
  bindTopicSseEvents(fakeEventSource);
  assert.equal(listeners.has('op-log'), true);
  assert.equal(listeners.has('frame'), true);
  assert.equal(listeners.has('figma-import-progress'), true);

  forwardOpLogSseEvent({ data: JSON.stringify({ rev: 5, actorKind: 'agent' }) });
  forwardOpLogSseEvent({ data: '{invalid' });
  forwardFrameSseEvent({ data: JSON.stringify({ frameId: 'frame-1', op: 'frame_patch' }) });
  forwardFrameSseEvent({ data: '{invalid' });
  emitSseStateRev({ rev: 6, delta: { doc: 'canvas' } });
  emitSseStateRev({ rev: null });

  offOp();
  offFrame();
  offRev();

  assert.deepEqual(received, [
    ['op-log', { rev: 5, actorKind: 'agent' }],
    ['frame', { frameId: 'frame-1', op: 'frame_patch' }],
    ['state-rev', { rev: 6, hasDelta: true }],
  ]);

  assert.equal(AGENTS_API.opLog, '/api/op-log');
  assert.equal(buildAgentOpLogPath(12), '/api/op-log?actorKind=agent&includeUndone=false&sinceRev=12');
  assert.equal(buildAgentOpLogPath(-5), '/api/op-log?actorKind=agent&includeUndone=false&sinceRev=0');
});
