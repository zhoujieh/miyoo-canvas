import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistoryEngine } from '../../src/history/history-engine.mjs';
import {
  createBoardMoveCommand,
  createPropertyHistoryCommand,
  planArrangedNodesWithSectionExpand,
} from '../../src/history/canvas-commands.mjs';
import { planPropertyRestore, executeUpdateElement } from '../../src/canvas/property-history.mjs';
import { createSceneModel } from '@miyoo/schema/layout';

test('[撤销] canvas-commands：updateElement 补齐尺寸基线校验 → 外部改高度后判 stale', async () => {
  const data = {
    canvas: { elements: [{ id: 'el-1', kind: 'text', text: '旧文本' }] },
    layout: { nodes: { 'el-1': { x: 10, y: 20, w: 120, h: 40 } } },
    etags: { canvas: 'c1', layout: 'l1' },
  };
  const patchDocument = async (name, body) => {
    if (name === 'canvas') {
      data.canvas.elements[0].text = body.changes.text;
      data.etags.canvas = 'c2';
      return { ok: true, etag: 'c2', data: structuredClone(data.canvas) };
    }
    if (name === 'layout') {
      Object.assign(data.layout.nodes['el-1'], body.nodes['el-1']);
      data.etags.layout = 'l2';
      return { ok: true, etag: 'l2', data: structuredClone(data.layout) };
    }
    return { ok: false };
  };
  const res = await executeUpdateElement({
    data,
    patchDocument,
    id: 'el-1',
    changes: { text: '新文本' },
    layoutPatch: { h: 88 },
    order: 1,
  });
  assert.equal(res.ok, true);
  assert.equal(planPropertyRestore(res.entry, data, false).ok, true);

  // 外部改动高度后必须判 stale
  data.layout.nodes['el-1'].h = 150;
  assert.deepEqual(planPropertyRestore(res.entry, data, false), { ok: false, reason: 'stale' });
});

test('[撤销] canvas-commands：多选排列触发 Section 自动外扩 → 合并为单条节点命令入栈', () => {
  const canvas = {
    defaults: { device: { w: 200, h: 300 } },
    groups: [{ id: 'sec-1', title: '分组', kind: 'section', nav: false }],
    scenes: [
      { id: 'b1', parent: 'sec-1', source: { kind: 'placeholder' } },
      { id: 'b2', parent: 'sec-1', source: { kind: 'placeholder' } },
    ],
  };
  const layout = {
    nodes: {
      'sec-1': { x: 0, y: 0, w: 500, h: 400 },
      b1: { x: 40, y: 60 },
      b2: { x: 260, y: 60 },
    },
  };
  const model = createSceneModel(canvas, layout, {});
  const movingBoards = [model.boards.get('b1'), model.boards.get('b2')];
  const previousById = { b1: { x: 40, y: 60 }, b2: { x: 260, y: 60 } };
  // 把 b2 排列到超出 sec-1 右边界的位置
  const positionsById = { b1: { x: 40, y: 60 }, b2: { x: 600, y: 60 } };

  const items = planArrangedNodesWithSectionExpand({
    data: { canvas, layout, devices: {} },
    model,
    movingBoards,
    previousById,
    positionsById,
  });
  assert.ok(items.some(item => item.id === 'b2'), '应包含移动后的画板');
  const secItem = items.find(item => item.id === 'sec-1');
  assert.ok(secItem, 'Section 外扩应合并进入同一次节点提交');
  assert.ok(secItem.after.w > secItem.before.w, 'Section 宽度应随画板排列外扩');
});

test('[撤销] canvas-commands：boardMove 与 property 混排统一单栈 → 冲突弹出不锁死后续步骤', async () => {
  const state = {
    data: {
      canvas: { scenes: [{ id: 's1', title: 'A' }] },
      layout: { nodes: { s1: { x: 100, y: 200 } } },
      etags: { canvas: 'c1', layout: 'l1' },
    },
  };
  const patchDocument = async (name, body) => {
    if (name === 'layout') {
      Object.assign(state.data.layout.nodes.s1, body.nodes.s1);
      return { ok: true, etag: 'l2', data: structuredClone(state.data.layout) };
    }
    if (name === 'canvas') {
      state.data.canvas.scenes[0].title = body.changes.title;
      return { ok: true, etag: 'c2', data: structuredClone(state.data.canvas) };
    }
    return { ok: false };
  };
  const engine = createHistoryEngine({
    getSnapshot: () => ({ data: state.data, etags: state.data.etags }),
  });

  engine.push(createBoardMoveCommand({
    entry: { id: 's1', parent: null, before: { x: 0, y: 0 }, after: { x: 100, y: 200 } },
    sceneScopeId: ':overview',
    patchDocument,
    getModel: () => ({ boards: new Map([['s1', { id: 's1', parent: null }]]) }),
  }));
  engine.push(createPropertyHistoryCommand({
    entry: { target: { scene: 's1' }, before: { title: '旧' }, after: { title: 'B' } },
    sceneScopeId: ':overview',
    patchDocument,
  }));

  // title 当前是 'A' 而非 'B' -> 栈顶属性步骤冲突自动弹出，不阻塞下面的画板移动撤销
  const r1 = await engine.undo();
  assert.equal(r1.ok, false);
  assert.equal(r1.popped, true);

  const r2 = await engine.undo();
  assert.equal(r2.ok, true);
  assert.deepEqual(state.data.layout.nodes.s1, { x: 0, y: 0 });
});
