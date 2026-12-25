import assert from 'node:assert/strict';
import test from 'node:test';
import { createHistoryEngine } from '../../src/history/history-engine.mjs';
import { BinaryMinHeap } from '../../src/flow/orthogonal-astar.mjs';
import { routeAllEdges } from '../../src/flow/edge-routing.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[性能] BinaryMinHeap 按 f 值严格递增出队', () => {
  const heap = new BinaryMinHeap();
  for (const f of [42, 7, 19, 3, 100, 19, 0, 25]) {
    heap.push({ f });
  }
  const popped = [];
  while (heap.length) popped.push(heap.pop().f);
  assert.deepEqual(popped, [0, 3, 7, 19, 19, 25, 42, 100]);
});

test('[性能] routeAllEdges 增量缓存：单板移动复用无关边、相邻同侧兄弟端口间距不重叠', () => {
  const boards = [
    { id: 'a', x: 0, y: 0, w: 200, h: 300 },
    { id: 'b', x: 420, y: 0, w: 200, h: 300 },
    { id: 'c', x: 420, y: 400, w: 200, h: 300 },
    { id: 'd', x: 1600, y: 1600, w: 200, h: 300 },
    { id: 'e', x: 2000, y: 1600, w: 200, h: 300 },
  ];
  const edges = [
    { id: 'e-ab', from: 'a', to: 'b' },
    { id: 'e-ac', from: 'a', to: 'c' },
    { id: 'e-de', from: 'd', to: 'e' },
  ];
  const r0 = routeAllEdges(boards, edges);
  assert.equal(r0.length, 3);
  // 未变化帧 O(1) 复用同一路由对象
  const rSame = routeAllEdges(boards, edges);
  assert.equal(rSame[0], r0[0]);
  assert.equal(rSame[2], r0[2]);

  // 仅移动 b：远离的 d->e 必须复用缓存；同侧兄弟 e-ab / e-ac 端口间距保持 >= 16px
  boards[1].y = 220;
  const r1 = routeAllEdges(boards, edges);
  assert.equal(r1[2], r0[2], '无关边 d->e 应复用缓存结果');
  assert.notEqual(r1[0], r0[0], '受影响边 a->b 应重算');
  assert.notEqual(r1[0].route.end.y, r0[0].route.end.y, 'b 移出平行对齐范围后终点应随板移动');
  assert.ok(Math.abs(r1[0].start.y - r1[1].start.y) >= 16, '同侧兄弟端口间距必须保持 >= 16px');
});

test('[业务] routeAllEdges 双模式快照隔离：拖动预览松手后静态连线贴合新坐标（#130）', () => {
  const boardsAtP0 = [
    { id: 'drag-a', x: 0, y: 0, w: 200, h: 300 },
    { id: 'drag-b', x: 420, y: 0, w: 200, h: 300 },
    { id: 'drag-d', x: 1600, y: 1600, w: 200, h: 300 },
    { id: 'drag-e', x: 2000, y: 1600, w: 200, h: 300 },
  ];
  const edges = [
    { id: 'drag-ab', from: 'drag-a', to: 'drag-b' },
    { id: 'drag-de', from: 'drag-d', to: 'drag-e' },
  ];

  // 1) 静止 P0（moving: false）
  const atP0 = routeAllEdges(boardsAtP0, edges, null, { moving: false });
  assert.notEqual(atP0[0].route.mode, 'preview');
  assert.deepEqual(atP0[0].end, { x: 420, y: 150 });
  assert.deepEqual(atP0[0].route.end, { x: 420, y: 150 });

  // 2) 拖动至 P1（moving: true）
  const boardsAtP1 = [
    boardsAtP0[0],
    { ...boardsAtP0[1], x: 640, y: 360 },
    boardsAtP0[2],
    boardsAtP0[3],
  ];
  const draggingAtP1 = routeAllEdges(boardsAtP1, edges, null, { moving: true });
  assert.equal(draggingAtP1[0].route.mode, 'preview');
  assert.deepEqual(draggingAtP1[0].end, { x: 640, y: 510 });

  // 3) 在 P1 松手切回静止态（moving: false）：端点必须贴合 P1 而非弹回 P0
  const releasedAtP1 = routeAllEdges(boardsAtP1, edges, null, { moving: false });
  assert.notEqual(releasedAtP1[0].route.mode, 'preview', '松手后应切换回静态正交路由');
  assert.deepEqual(releasedAtP1[0].end, { x: 640, y: 510 }, '松手后连线终点必须停在 P1 而非弹回 P0');
  assert.deepEqual(releasedAtP1[0].route.end, { x: 640, y: 510 });
  assert.equal(releasedAtP1[1], atP0[1], '远端无关静态边仍复用缓存对象');
});

test('[性能] canvas-data SSE rev 与 etags 去重：跳过旧 rev 和无变更重复刷新', async () => {
  const { parseSseStateEvent, shouldRefreshForSseEvent } = await loadBundledModule('src/canvas/canvas-data.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const baseEtags = { canvas: 'c1', layout: 'l1', annotations: 'a1', profile: 'p1', mocks: 'm1' };

  const stale = parseSseStateEvent(JSON.stringify({ rev: 5, etags: { ...baseEtags, layout: 'l2' } }));
  assert.deepEqual(
    shouldRefreshForSseEvent({ payload: stale, lastRev: 6, currentEtags: baseEtags }),
    { refresh: false, nextRev: 6, reason: 'stale-rev' },
  );

  const same = parseSseStateEvent(JSON.stringify({ rev: 7, etags: { ...baseEtags } }));
  assert.deepEqual(
    shouldRefreshForSseEvent({ payload: same, lastRev: 6, currentEtags: baseEtags }),
    { refresh: false, nextRev: 7, reason: 'same-etags' },
  );

  const fresh = parseSseStateEvent(JSON.stringify({ rev: 8, etags: { ...baseEtags, layout: 'l3' } }));
  assert.deepEqual(
    shouldRefreshForSseEvent({ payload: fresh, lastRev: 7, currentEtags: baseEtags }),
    { refresh: true, nextRev: 8, reason: 'changed' },
  );
  assert.equal(parseSseStateEvent('{bad json'), null);
});

test('[性能] AgentAuroraGlow WebGL2 全局并发预算池：上限 4、按优先级分配、释放后补位', async () => {
  const glow = await loadBundledModule('src/agents/agent-aurora-glow.jsx');
  glow.resetWebGLGlowPoolForTest();
  assert.equal(glow.MAX_CONCURRENT_WEBGL_GLOWS, 4);

  assert.equal(glow.acquireWebGLGlowSlot('b1', 1), true);
  assert.equal(glow.acquireWebGLGlowSlot('b2', 1), true);
  assert.equal(glow.acquireWebGLGlowSlot('b3', 1), true);
  assert.equal(glow.acquireWebGLGlowSlot('b4', 1), true);
  assert.equal(glow.acquireWebGLGlowSlot('b5', 1), false, '第 5 个同优先级光晕应降级到 CSS fallback');
  assert.equal(glow.getWebGLGlowPoolSnapshot().activeCount, 4);

  // 更高优先级（toolbar/voice=2）可抢占低优先级板面槽位
  assert.equal(glow.acquireWebGLGlowSlot('t1', 2), true);
  assert.equal(glow.hasWebGLGlowSlot('b4'), false);
  assert.equal(glow.getWebGLGlowPoolSnapshot().activeCount, 4);

  // 卸载释放后，等待中的槽位自动补位
  glow.releaseWebGLGlowSlot('t1');
  assert.equal(glow.hasWebGLGlowSlot('b4'), true);
  assert.equal(glow.getWebGLGlowPoolSnapshot().activeCount, 4);
  glow.resetWebGLGlowPoolForTest();
});

test('[撤销] history-engine 分角色无冲突撤销：human 跳过交错 agent 操作并保留 Agent 成果', async () => {
  const log = [];
  const engine = createHistoryEngine();

  engine.push({
    id: 'h1',
    actorKind: 'human',
    validate: (_snap, { hasInterleavedAgent }) => ({
      ok: false,
      unrelatedAgentChange: hasInterleavedAgent,
    }),
    undo: async () => { log.push('undo-h1'); return { ok: true }; },
    redo: async () => { log.push('redo-h1'); return { ok: true }; },
  });
  engine.push({
    id: 'a1',
    actorKind: 'agent',
    undo: async () => { log.push('undo-a1'); return { ok: true }; },
    redo: async () => { log.push('redo-a1'); return { ok: true }; },
  });

  assert.equal(engine.getState().humanStepCount, 1);
  assert.equal(engine.getState().agentStepCount, 1);
  assert.equal(engine.getState().canUndo, true);

  // 默认 human 撤销：跳过 a1、忽略无关 Agent 并发改动、精确撤销 h1 且保留 a1
  const res = await engine.undo();
  assert.equal(res.ok, true);
  assert.equal(res.command.id, 'h1');
  assert.equal(res.skippedAgentSteps, 1);
  assert.deepEqual(log, ['undo-h1']);
  assert.deepEqual(engine.getState().past.map(c => c.id), ['a1']);
  assert.equal(engine.getState().canUndo, false);

  // 显式指定 agent 撤销才回滚 a1
  const agentRes = await engine.undo({ actorKind: 'agent' });
  assert.equal(agentRes.ok, true);
  assert.equal(agentRes.command.id, 'a1');
  assert.deepEqual(log, ['undo-h1', 'undo-a1']);
});
