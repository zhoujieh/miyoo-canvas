import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistoryEngine } from '../../src/history/history-engine.mjs';
import {
  createBoardMoveCommand,
  createPropertyHistoryCommand,
  planArrangedNodesWithSectionExpand,
} from '../../src/history/canvas-commands.mjs';
import { executeAddElement, executePropertyCommit, planPropertyRestore, executeUpdateElement } from '../../src/canvas/property-history.mjs';
import { executeAddGroup } from '../../src/canvas/section-history.mjs';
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

test('[撤销] canvas-commands：连续 runAndPush 读取最新 liveData 与 etag → 紧接 ⌘Z 基线精准不发旧 etag', async () => {
  let canvasVer = 1;
  const state = {
    data: {
      canvas: { scenes: [{ id: 's1', title: '初始' }] },
      layout: { nodes: { s1: { x: 0, y: 0 } } },
      etags: { canvas: 'c1', layout: 'l1' },
    },
  };
  const usedCanvasEtags = [];
  const patchDocument = async (name, body, etag) => {
    if (name === 'canvas') {
      usedCanvasEtags.push(etag);
      if (etag !== state.data.etags.canvas) return { ok: false, status: 409, etag: state.data.etags.canvas };
      state.data.canvas.scenes[0].title = body.changes.title;
      canvasVer += 1;
      state.data.etags.canvas = `c${canvasVer}`;
      return { ok: true, etag: state.data.etags.canvas, data: structuredClone(state.data.canvas) };
    }
    return { ok: true, etag: state.data.etags.layout, data: structuredClone(state.data.layout) };
  };
  patchDocument.getLatestEtag = name => state.data.etags[name];

  const engine = createHistoryEngine({
    getSnapshot: () => ({ data: structuredClone(state.data), etags: { ...state.data.etags } }),
  });

  const enqueueTitle = title => engine.runAndPush(async snapshot => {
    const liveData = snapshot.data;
    const res = await executePropertyCommit({
      data: liveData,
      patchDocument,
      target: { scene: 's1' },
      changes: { title },
      getLayoutEtag: () => patchDocument.getLatestEtag('layout'),
      order: canvasVer,
    });
    return {
      ok: res.ok,
      command: res.entry ? createPropertyHistoryCommand({ entry: res.entry, patchDocument }) : null,
    };
  });

  // 连续入队两步改标题 + 紧接撤销两次
  const [p1, p2, u1, u2] = await Promise.all([
    enqueueTitle('第一步'),
    enqueueTitle('第二步'),
    engine.undo(),
    engine.undo(),
  ]);
  assert.equal(p1.ok, true);
  assert.equal(p2.ok, true);
  assert.equal(u1.ok, true);
  assert.equal(u2.ok, true);
  assert.deepEqual(usedCanvasEtags, ['c1', 'c2', 'c3', 'c4'], '每步必须严格使用最新 etag');
  assert.equal(state.data.canvas.scenes[0].title, '初始');
});

test('[撤销] element-history：addElement 自动宽度文本（含 undefined 宽高键）撤销重做不误判 stale', async () => {
  const data = {
    canvas: { elements: [] },
    layout: { nodes: {} },
    etags: { canvas: 'c1', layout: 'l1' },
  };
  const patchDocument = async (name, body) => {
    if (name === 'canvas') {
      if (body.op === 'addElement') data.canvas.elements.push(structuredClone(body.element));
      else if (body.op === 'deleteElements') data.canvas.elements = data.canvas.elements.filter(e => !body.ids.includes(e.id));
      else if (body.op === 'restoreElements') for (const s of body.elements) data.canvas.elements.splice(s.index, 0, structuredClone(s.item));
      return { ok: true, etag: 'c2', data: structuredClone(data.canvas) };
    }
    if (name === 'layout') {
      for (const [id, val] of Object.entries(body.nodes)) {
        if (val === null) delete data.layout.nodes[id];
        else data.layout.nodes[id] = Object.fromEntries(Object.entries(val).filter(([, v]) => Number.isFinite(v)));
      }
      return { ok: true, etag: 'l2', data: structuredClone(data.layout) };
    }
    return { ok: false };
  };
  const res = await executeAddElement({
    data,
    patchDocument,
    element: { id: 'txt-auto', kind: 'text', text: '自动宽文本' },
    rect: { x: 100, y: 120, w: undefined, h: 32 },
    order: 1,
  });
  assert.equal(res.ok, true);
  // 服务端落盘后 nodes['txt-auto'] 不含 w: undefined，planPropertyRestore 经 rectOf 归一化后必须通过
  assert.equal(planPropertyRestore(res.entry, data, false).ok, true);
});

test('[撤销] history-engine：getState 引用稳定且 addElement（文本/图片）与 addGroup（Section）入栈后 canUndo/canRedo 即时切换', async () => {
  const data = {
    canvas: { groups: [], scenes: [], elements: [] },
    layout: { nodes: {} },
    etags: { canvas: 'c1', layout: 'l1' },
  };
  const patchDocument = async (name, body) => {
    if (name === 'canvas') {
      if (body.op === 'addElement') data.canvas.elements.push(structuredClone(body.element));
      else if (body.op === 'deleteElements') data.canvas.elements = data.canvas.elements.filter(e => !body.ids.includes(e.id));
      else if (body.op === 'restoreElements') for (const s of body.elements) data.canvas.elements.splice(s.index, 0, structuredClone(s.item));
      else if (body.op === 'addGroup') data.canvas.groups.push(structuredClone(body.group));
      else if (body.op === 'dissolveGroup') data.canvas.groups = data.canvas.groups.filter(g => g.id !== body.id);
      return { ok: true, etag: 'c2', data: structuredClone(data.canvas) };
    }
    if (name === 'layout') {
      for (const [id, val] of Object.entries(body.nodes)) {
        if (val === null) delete data.layout.nodes[id];
        else data.layout.nodes[id] = structuredClone(val);
      }
      return { ok: true, etag: 'l2', data: structuredClone(data.layout) };
    }
    return { ok: false };
  };
  const engine = createHistoryEngine({ getSnapshot: () => ({ data: structuredClone(data), etags: { ...data.etags } }) });
  const initialState = engine.getState();
  assert.equal(engine.getState(), initialState, '无变化时 getState 必须返回稳定引用');
  assert.equal(initialState.canUndo, false);
  assert.equal(initialState.canRedo, false);

  await engine.runAndPush(async snap => {
    const res = await executeAddElement({ data: snap.data, patchDocument, element: { id: 'el-img', kind: 'image', src: '/a.png' }, rect: { x: 10, y: 20, w: 200, h: 120 }, order: 1 });
    return { ok: res.ok, command: createPropertyHistoryCommand({ entry: res.entry, patchDocument }) };
  });
  assert.equal(engine.getState().canUndo, true);
  assert.equal(engine.getState().canRedo, false);

  await engine.runAndPush(async snap => {
    const res = await executeAddGroup({ data: snap.data, patchDocument, group: { id: 'sec-1', title: '分组1', kind: 'section', nav: false }, frame: { x: 0, y: 0, w: 400, h: 300 }, sceneIds: [], order: 2 });
    return { ok: res.ok, command: createPropertyHistoryCommand({ entry: res.entry, patchDocument }) };
  });
  assert.equal(data.canvas.groups.length, 1);
  assert.equal(engine.getState().size, 2);

  assert.equal((await engine.undo()).ok, true);
  assert.equal(data.canvas.groups.length, 0);
  assert.equal(engine.getState().canUndo, true);
  assert.equal(engine.getState().canRedo, true);

  assert.equal((await engine.redo()).ok, true);
  assert.equal(data.canvas.groups.length, 1);
  assert.equal(engine.getState().canRedo, false);
});
