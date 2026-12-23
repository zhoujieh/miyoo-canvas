import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistoryEngine, MAX_HISTORY_STEPS } from '../../src/history/history-engine.mjs';

test('[撤销] history-engine：基本入栈、撤销、重做与新操作清空 future → 状态精确流转', async () => {
  const log = [];
  const engine = createHistoryEngine();
  engine.push({
    id: 'step-1',
    label: '修改标题',
    undo: async () => { log.push('undo-1'); return { ok: true }; },
    redo: async () => { log.push('redo-1'); return { ok: true }; },
  });
  engine.push({
    id: 'step-2',
    label: '移动画板',
    undo: async () => { log.push('undo-2'); return { ok: true }; },
    redo: async () => { log.push('redo-2'); return { ok: true }; },
  });

  assert.equal(engine.getState().size, 2);
  assert.equal((await engine.undo()).ok, true);
  assert.equal(engine.getState().size, 1);
  assert.equal(engine.getState().redoSize, 1);

  assert.equal((await engine.redo()).ok, true);
  assert.equal(engine.getState().size, 2);
  assert.equal(engine.getState().redoSize, 0);

  await engine.undo();
  engine.push({
    id: 'step-3',
    label: '新操作',
    undo: async () => ({ ok: true }),
    redo: async () => ({ ok: true }),
  });
  assert.equal(engine.getState().redoSize, 0);
  assert.deepEqual(log, ['undo-2', 'redo-2', 'undo-2']);
});

test('[撤销] history-engine：超过 100 步上限 → 淘汰最旧步并触发 onEvict 回调', () => {
  const evicted = [];
  const engine = createHistoryEngine({
    maxSteps: MAX_HISTORY_STEPS,
    onEvict: entries => evicted.push(...entries.map(e => e.id)),
  });
  for (let i = 1; i <= 103; i += 1) {
    engine.push({
      id: `cmd-${i}`,
      undo: async () => ({ ok: true }),
      redo: async () => ({ ok: true }),
    });
  }
  assert.equal(engine.getState().size, 100);
  assert.deepEqual(evicted, ['cmd-1', 'cmd-2', 'cmd-3']);
});

test('[撤销] history-engine：FIFO 串行队列 → 保存进行中触发撤销按序等待后执行', async () => {
  const order = [];
  let releaseSave;
  const saveGate = new Promise(resolve => { releaseSave = resolve; });
  const engine = createHistoryEngine();

  const p1 = engine.runAndPush(async () => {
    order.push('save:start');
    await saveGate;
    order.push('save:done');
    return {
      ok: true,
      command: {
        id: 'c1',
        undo: async () => { order.push('undo:c1'); return { ok: true }; },
        redo: async () => { order.push('redo:c1'); return { ok: true }; },
      },
    };
  });
  const p2 = engine.undo();
  const p3 = engine.redo();

  releaseSave();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.deepEqual(order, ['save:start', 'save:done', 'undo:c1', 'redo:c1']);
});

test('[撤销] history-engine：真冲突自动弹出已失效栈顶 → 不锁死后续无冲突历史步', async () => {
  const notices = [];
  const evicted = [];
  const executed = [];
  const engine = createHistoryEngine({
    onNotice: msg => notices.push(msg),
    onEvict: entries => evicted.push(...entries.map(e => e.id)),
  });

  engine.push({
    id: 'good-1',
    label: '修改圆角',
    validate: () => ({ ok: true }),
    undo: async () => { executed.push('good-1'); return { ok: true }; },
    redo: async () => ({ ok: true }),
  });
  engine.push({
    id: 'stale-2',
    label: '修改标题',
    validate: () => ({ ok: false, conflict: true, label: '画板 A' }),
    undo: async () => { executed.push('stale-2'); return { ok: true }; },
    redo: async () => ({ ok: true }),
  });

  const first = await engine.undo();
  assert.equal(first.ok, false);
  assert.equal(first.reason, 'conflict');
  assert.equal(first.popped, true);
  assert.deepEqual(evicted, ['stale-2']);
  assert.match(notices[0], /画板 A/);
  assert.equal(engine.getState().size, 1);

  const second = await engine.undo();
  assert.equal(second.ok, true);
  assert.deepEqual(executed, ['good-1']);
  assert.equal(engine.getState().size, 0);
});

test('[撤销] history-engine：coalesceKey 合并时间窗内连续编辑 → 超时后独立入栈', () => {
  let clock = 1000;
  const engine = createHistoryEngine({ now: () => clock, coalesceWindowMs: 1000 });

  const makeCmd = (before, after) => ({
    coalesceKey: 'style:b1:color',
    before,
    after,
    merge: (prev, next) => ({ ...next, before: prev.before }),
    undo: async () => ({ ok: true }),
    redo: async () => ({ ok: true }),
  });

  engine.push(makeCmd('#000', '#111'));
  clock = 1500;
  engine.push(makeCmd('#111', '#222'));
  assert.equal(engine.getState().size, 1);
  assert.equal(engine.getState().past[0].before, '#000');
  assert.equal(engine.getState().past[0].after, '#222');

  clock = 3000;
  engine.push(makeCmd('#222', '#333'));
  assert.equal(engine.getState().size, 2);
});

test('[撤销] history-engine：pruneWhere 精准剔除已派发条目 → 触发 onEvict 且保留未派发步骤', () => {
  const evicted = [];
  const engine = createHistoryEngine({
    onEvict: entries => evicted.push(...entries.map(e => e.id)),
  });
  engine.push({ id: 'c1', domain: 'comment', annotationId: 'a-1', undo: async () => ({ ok: true }), redo: async () => ({ ok: true }) });
  engine.push({ id: 'c2', domain: 'comment', annotationId: 'a-2', undo: async () => ({ ok: true }), redo: async () => ({ ok: true }) });
  engine.push({ id: 'b1', domain: 'board', undo: async () => ({ ok: true }), redo: async () => ({ ok: true }) });

  const removed = engine.pruneWhere(cmd => cmd.annotationId === 'a-1');
  assert.equal(removed.length, 1);
  assert.deepEqual(evicted, ['c1']);
  assert.deepEqual(engine.getState().past.map(c => c.id), ['c2', 'b1']);
});
