import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistoryEngine } from '../../src/history/history-engine.mjs';
import {
  createStyleClearCommand,
  createStyleDeleteItemCommand,
  createStyleEditCommand,
  createStyleNoteCommand,
  pruneDeliveredStyleCommands,
} from '../../src/history/style-commands.mjs';

test('[撤销] style-commands：样式编辑/备注支持 coalesceKey 合并，单删与清空全部可逆', async () => {
  let clock = 1000;
  let currentDraft = { selector: '.btn', changes: [{ prop: 'color', after: '#111' }], note: '' };
  const engine = createHistoryEngine({ now: () => clock, coalesceWindowMs: 1500 });
  const page = { sceneId: 'b1', route: '/' };
  const target = { selector: '.btn', label: '按钮' };

  const applyStep = async ({ value }) => {
    currentDraft = value ? structuredClone(value) : null;
    return { ok: true };
  };
  const applyNote = async ({ note }) => {
    if (!currentDraft) return { ok: false };
    currentDraft = { ...currentDraft, note };
    return { ok: true };
  };

  // 1) 连续两次修改 color 合并为 1 步
  const d0 = { selector: '.btn', changes: [], note: '' };
  const d1 = { selector: '.btn', changes: [{ prop: 'color', after: '#111' }], note: '' };
  const d2 = { selector: '.btn', changes: [{ prop: 'color', after: '#222' }], note: '' };
  currentDraft = structuredClone(d2);

  engine.push(createStyleEditCommand({
    page, target, before: d0, after: d1, coalesceKey: 'style:b1:/:.btn:color',
    applyStep, getCurrentDraft: () => currentDraft,
  }));
  clock = 1500;
  engine.push(createStyleEditCommand({
    page, target, before: d1, after: d2, coalesceKey: 'style:b1:/:.btn:color',
    applyStep, getCurrentDraft: () => currentDraft,
  }));
  assert.equal(engine.getState().size, 1);

  // 2) 修改备注可撤销
  currentDraft.note = '改主色';
  engine.push(createStyleNoteCommand({
    page, target, beforeNote: '', afterNote: '改主色', coalesceKey: 'style-note:b1:/:.btn',
    applyNote, getCurrentDraft: () => currentDraft,
  }));
  assert.equal((await engine.undo()).ok, true);
  assert.equal(currentDraft.note, '');
  assert.equal((await engine.redo()).ok, true);
  assert.equal(currentDraft.note, '改主色');

  // 3) 单删未发样式可撤销
  const beforeDel = structuredClone(currentDraft);
  currentDraft = null;
  engine.push(createStyleDeleteItemCommand({
    page, target, removedProp: 'color', beforeDraft: beforeDel, afterDraft: null,
    applyStep, getCurrentDraft: () => currentDraft,
  }));
  assert.equal((await engine.undo()).ok, true);
  assert.deepEqual(currentDraft.changes, [{ prop: 'color', after: '#222' }]);

  // 4) 清空全部未发样式可撤销
  const snap = [{ page, target, draft: structuredClone(currentDraft) }];
  currentDraft = null;
  engine.push(createStyleClearCommand({
    snapshots: snap,
    restoreSnapshots: async items => { currentDraft = structuredClone(items[0].draft); return { ok: true }; },
    clearAll: async () => { currentDraft = null; return { ok: true }; },
  }));
  assert.equal((await engine.undo()).ok, true);
  assert.equal(currentDraft.changes[0].after, '#222');
});

test('[撤销] style-commands：pruneDeliveredStyleCommands 剔除已派发样式并保留未派发项', () => {
  const engine = createHistoryEngine();
  engine.push(createStyleEditCommand({
    page: { sceneId: 'b1', route: '/' },
    target: { selector: '.a' },
    before: null,
    after: { changes: [{ prop: 'color', after: 'red' }] },
    applyStep: async () => ({ ok: true }),
    getCurrentDraft: () => null,
  }));
  engine.push(createStyleEditCommand({
    page: { sceneId: 'b1', route: '/' },
    target: { selector: '.b' },
    before: null,
    after: { changes: [{ prop: 'padding', after: '8px' }] },
    applyStep: async () => ({ ok: true }),
    getCurrentDraft: () => null,
  }));

  const removed = pruneDeliveredStyleCommands(engine, {
    sceneId: 'b1',
    isStillPending: (_sid, _route, selector) => selector === '.b',
  });
  assert.equal(removed.length, 1);
  assert.equal(engine.getState().size, 1);
  assert.equal(engine.getState().past[0].selector, '.b');
});
