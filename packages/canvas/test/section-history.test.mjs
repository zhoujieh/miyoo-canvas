import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearSessionOriginParents,
  executeAddGroup,
  executeDeleteGroup,
  executeDissolveGroup,
  executeReparentScenes,
  executeUpdateGroup,
  mergeSectionAutoExpand,
  ORIGIN_PARENTS_FIELD,
  planSectionRestore,
} from '../src/canvas/section-history.mjs';
import { SECTION_PADDING, SECTION_TOP_INSET } from '../src/canvas/section-model.mjs';
import { executePropertyCommit, executePropertyRestore } from '../src/canvas/property-history.mjs';
import { createSceneModel } from '../src/workspace/scene-model.mjs';
import { createDeferredRefreshController } from '../src/canvas/deferred-refresh.mjs';
import { applyGroupOp, GROUP_OPS } from '../../server/src/edits-groups.mjs';
import { resolveLatestEtag } from '../src/canvas/dual-write.mjs';
import { validate } from '../../schema/src/index.mjs';

function createHarness(initialCanvas, initialLayout = { schema: 'miyoo/0', nodes: {} }) {
  let etagSeq = 1;
  const state = {
    data: {
      canvas: structuredClone(initialCanvas),
      view: structuredClone(initialCanvas),
      layout: structuredClone(initialLayout),
      devices: {},
      etags: { canvas: 'c1', layout: 'l1' },
    },
  };
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const reject = (status, code, path, message) => { throw Object.assign(new Error(message), { status, code, path }); };
  const helpers = {
    object,
    reject,
    requireObject: (v, fields, at, ext) => {
      if (!object(v) || Object.keys(v).some(k => !fields.includes(k) && !(ext && k.startsWith('x-')))) reject(422, 'PATCH_INVALID', at, 'bad');
    },
    requireId: (v, at) => { if (typeof v !== 'string' || !/^[a-z][a-z0-9_-]{1,63}$/.test(v)) reject(422, 'PATCH_INVALID', at, 'bad id'); },
    assignFields: (t, c) => { for (const [k, v] of Object.entries(c)) { if (v === null) delete t[k]; else t[k] = v; } },
    collectCanvasIds: d => {
      const s = new Set();
      for (const k of ['groups', 'pages', 'scenes', 'links', 'elements']) for (const x of d[k] ?? []) if (x?.id) s.add(x.id);
      return s;
    },
    removeScenesById: (d, ids) => {
      d.scenes = (d.scenes ?? []).filter(x => !ids.has(x?.id));
      for (const x of d.scenes) if (x?.variantOf && ids.has(x.variantOf)) delete x.variantOf;
      if (Array.isArray(d.links)) d.links = d.links.filter(l => !ids.has(l?.from) && !ids.has(l?.to));
    },
    resolveRestoredItems: (entries, list) => {
      for (const e of [...entries].sort((a, b) => a.index - b.index)) list.splice(Math.min(e.index, list.length), 0, structuredClone(e.item));
    },
    restoreScenesPayload: (d, body) => {
      d.scenes ??= [];
      helpers.resolveRestoredItems(body.scenes, d.scenes);
      if (body.links) { d.links ??= []; helpers.resolveRestoredItems(body.links, d.links); }
      if (body.variants) for (const v of body.variants) { const t = d.scenes.find(x => x.id === v.id); if (t) t.variantOf = v.variantOf; }
    },
  };

  async function patchDocument(name, body) {
    if (name === 'canvas') {
      const next = structuredClone(state.data.canvas);
      assert.ok(GROUP_OPS.has(body.op), `unexpected op: ${body.op}`);
      applyGroupOp(next, body, helpers);
      state.data.canvas = next;
      state.data.view = structuredClone(next);
      state.data.etags.canvas = `c${++etagSeq}`;
      return { ok: true, data: next, etag: state.data.etags.canvas };
    }
    if (name === 'layout') {
      const next = structuredClone(state.data.layout);
      next.nodes ??= {};
      for (const [id, val] of Object.entries(body.nodes)) {
        if (val === null) delete next.nodes[id];
        else {
          const merged = { ...next.nodes[id], ...val };
          for (const k of Object.keys(merged)) if (merged[k] === null) delete merged[k];
          next.nodes[id] = merged;
        }
      }
      state.data.layout = next;
      state.data.etags.layout = `l${++etagSeq}`;
      return { ok: true, data: next, etag: state.data.etags.layout };
    }
    throw new Error('unsupported doc');
  }

  return { state, patchDocument };
}

test('addGroup（打组）支持撤销与重做，并保持画板世界坐标与相对坐标一致', async () => {
  const harness = createHarness(
    {
      schema: 'miyoo/0',
      defaults: { device: { w: 200, h: 300 } },
      groups: [],
      scenes: [
        { id: 'b1', source: { kind: 'placeholder' } },
        { id: 'b2', source: { kind: 'placeholder' } },
      ],
    },
    { schema: 'miyoo/0', nodes: { b1: { x: 100, y: 200 }, b2: { x: 400, y: 200 } } },
  );
  const res = await executeAddGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    group: { id: 'sec-1', title: '新分组' },
    frame: { x: 52, y: 108, w: 596, h: 440 },
    sceneIds: ['b1', 'b2'],
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 1,
  });
  assert.equal(res.ok, true);
  assert.equal(harness.state.data.canvas.groups.length, 1);
  assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'b1').parent, 'sec-1');
  assert.deepEqual(harness.state.data.layout.nodes['sec-1'], { x: 52, y: 108, w: 596, h: 440 });
  assert.deepEqual(harness.state.data.layout.nodes.b1, { x: 48, y: 92 });

  // Undo
  const undo = await executePropertyRestore({ entry: res.entry, data: harness.state.data, patchDocument: harness.patchDocument, redo: false });
  assert.equal(undo.ok, true);
  assert.equal(harness.state.data.canvas.groups.length, 0);
  assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'b1').parent, undefined);
  assert.equal(harness.state.data.layout.nodes['sec-1'], undefined);
  assert.deepEqual(harness.state.data.layout.nodes.b1, { x: 100, y: 200 });

  // Redo
  const redo = await executePropertyRestore({ entry: res.entry, data: harness.state.data, patchDocument: harness.patchDocument, redo: true });
  assert.equal(redo.ok, true);
  assert.equal(harness.state.data.canvas.groups[0].id, 'sec-1');
  assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'b1').parent, 'sec-1');
});

test('deleteGroup 连同组内画板、连线与布局节点一并删除，撤销后完整恢复', async () => {
  const harness = createHarness(
    {
      schema: 'miyoo/0',
      groups: [{ id: 'sec-1', title: '结账' }],
      scenes: [
        { id: 'b1', parent: 'sec-1', source: { kind: 'placeholder' } },
        { id: 'b2', parent: 'sec-1', source: { kind: 'placeholder' } },
        { id: 'b3', variantOf: 'b2', source: { kind: 'placeholder' } },
      ],
      links: [{ id: 'l1', from: 'b1', to: 'b2' }],
    },
    { schema: 'miyoo/0', nodes: { 'sec-1': { x: 0, y: 0, w: 600, h: 500 }, b1: { x: 48, y: 92 }, b2: { x: 300, y: 92 } } },
  );
  const res = await executeDeleteGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    id: 'sec-1',
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 2,
  });
  assert.equal(res.ok, true);
  assert.equal(harness.state.data.canvas.groups.length, 0);
  assert.deepEqual(harness.state.data.canvas.scenes.map(s => s.id), ['b3']);
  assert.equal(harness.state.data.canvas.scenes[0].variantOf, undefined);
  assert.equal(harness.state.data.canvas.links.length, 0);
  assert.equal(harness.state.data.layout.nodes['sec-1'], undefined);
  assert.equal(harness.state.data.layout.nodes.b1, undefined);

  const undo = await executePropertyRestore({ entry: res.entry, data: harness.state.data, patchDocument: harness.patchDocument, redo: false });
  assert.equal(undo.ok, true);
  assert.equal(harness.state.data.canvas.groups[0].title, '结账');
  assert.deepEqual(harness.state.data.canvas.scenes.map(s => s.id), ['b1', 'b2', 'b3']);
  assert.equal(harness.state.data.canvas.scenes[2].variantOf, 'b2');
  assert.equal(harness.state.data.canvas.links[0].id, 'l1');
  assert.deepEqual(harness.state.data.layout.nodes['sec-1'], { x: 0, y: 0, w: 600, h: 500 });
});

test('dissolveGroup 仅移除外框并保持画板原世界坐标，撤销后还原分组', async () => {
  const harness = createHarness(
    {
      schema: 'miyoo/0',
      defaults: { device: { w: 200, h: 300 } },
      groups: [{ id: 'sec-1', title: '登录' }],
      scenes: [{ id: 'b1', parent: 'sec-1', source: { kind: 'placeholder' } }],
    },
    { schema: 'miyoo/0', nodes: { 'sec-1': { x: 100, y: 200, w: 400, h: 500 }, b1: { x: 48, y: 92 } } },
  );
  const beforeWorld = createSceneModel(harness.state.data.canvas, harness.state.data.layout, {}).boards.get('b1');
  const res = await executeDissolveGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    id: 'sec-1',
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 3,
  });
  assert.equal(res.ok, true);
  assert.equal(harness.state.data.canvas.groups.length, 0);
  assert.equal(harness.state.data.canvas.scenes[0].parent, undefined);
  const afterWorld = createSceneModel(harness.state.data.canvas, harness.state.data.layout, {}).boards.get('b1');
  assert.deepEqual({ x: afterWorld.x, y: afterWorld.y }, { x: beforeWorld.x, y: beforeWorld.y });

  const undo = await executePropertyRestore({ entry: res.entry, data: harness.state.data, patchDocument: harness.patchDocument, redo: false });
  assert.equal(undo.ok, true);
  assert.equal(harness.state.data.canvas.groups[0].id, 'sec-1');
  assert.equal(harness.state.data.canvas.scenes[0].parent, 'sec-1');
});

test('reparentScenes 跨组拖入自动外扩目标 Section 并支持撤销，updateGroup 修改标题支持撤销', async () => {
  const harness = createHarness(
    {
      schema: 'miyoo/0',
      defaults: { device: { w: 200, h: 300 } },
      groups: [
        { id: 's1', title: 'A', kind: 'section' },
        { id: 's2', title: 'B', kind: 'section' },
      ],
      scenes: [{ id: 'b1', parent: 's1', source: { kind: 'placeholder' } }],
    },
    { schema: 'miyoo/0', nodes: { s1: { x: 0, y: 0, w: 400, h: 500 }, s2: { x: 600, y: 0, w: 400, h: 500 }, b1: { x: 48, y: 92 } } },
  );
  const reparent = await executeReparentScenes({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    moves: [{ id: 'b1', parent: 's2', world: { x: 900, y: SECTION_TOP_INSET } }],
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 4,
  });
  assert.equal(reparent.ok, true);
  assert.equal(harness.state.data.canvas.scenes[0].parent, 's2');
  assert.equal(harness.state.data.layout.nodes.s2.w, 900 + 200 + SECTION_PADDING - 600);
  assert.deepEqual(harness.state.data.layout.nodes.b1, { x: 300, y: SECTION_TOP_INSET });

  const undoReparent = await executePropertyRestore({ entry: reparent.entry, data: harness.state.data, patchDocument: harness.patchDocument, redo: false });
  assert.equal(undoReparent.ok, true);
  assert.equal(harness.state.data.canvas.scenes[0].parent, 's1');
  assert.equal(harness.state.data.layout.nodes.s2.w, 400);

  const rename = await executeUpdateGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    id: 's1',
    changes: { title: '重命名后' },
    order: 5,
  });
  assert.equal(harness.state.data.canvas.groups[0].title, '重命名后');
  await executePropertyRestore({ entry: rename.entry, data: harness.state.data, patchDocument: harness.patchDocument, redo: false });
  assert.equal(harness.state.data.canvas.groups[0].title, 'A');
  assert.equal(planSectionRestore({ kind: 'updateGroup', id: 's1', before: { title: 'X' }, after: { title: 'Y' } }, harness.state.data, false).reason, 'stale');
});

test('mergeSectionAutoExpand 在画板尺寸增大后自动外扩显式 Section', () => {
  const afterCanvas = {
    schema: 'miyoo/0',
    groups: [{ id: 's1', title: 'S1', kind: 'section' }],
    scenes: [{ id: 'b1', parent: 's1', device: { w: 800, h: 600 } }],
  };
  const beforeLayout = { nodes: { s1: { x: 0, y: 0, w: 500, h: 500 }, b1: { x: SECTION_PADDING, y: SECTION_TOP_INSET } } };
  const merged = mergeSectionAutoExpand({ beforeLayout, afterCanvas, afterNodes: {}, beforeNodes: {} });
  assert.equal(merged.after.s1.w, 800 + SECTION_PADDING * 2);
  assert.equal(merged.after.s1.h, 600 + SECTION_TOP_INSET + SECTION_PADDING);
  assert.deepEqual(merged.before.s1, { x: 0, y: 0, w: 500, h: 500 });
});

test('updateGroup 支持 Section 圆角修改、清空恢复默认与撤销重做', async () => {
  const harness = createHarness(
    {
      schema: 'miyoo/0',
      groups: [{ id: 'sec-r', title: '圆角组' }],
      scenes: [],
    },
    { schema: 'miyoo/0', nodes: { 'sec-r': { x: 0, y: 0, w: 480, h: 360 } } },
  );
  const setRadius = await executeUpdateGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    id: 'sec-r',
    changes: { radius: 40 },
    order: 20,
  });
  assert.equal(setRadius.ok, true);
  assert.equal(harness.state.data.canvas.groups[0].radius, 40);

  const undo = await executePropertyRestore({ entry: setRadius.entry, data: harness.state.data, patchDocument: harness.patchDocument, redo: false });
  assert.equal(undo.ok, true);
  assert.equal(harness.state.data.canvas.groups[0].radius, undefined);

  const redo = await executePropertyRestore({ entry: setRadius.entry, data: harness.state.data, patchDocument: harness.patchDocument, redo: true });
  assert.equal(redo.ok, true);
  assert.equal(harness.state.data.canvas.groups[0].radius, 40);
});

test('自定义尺寸画板 8 向缩放通过 executePropertyCommit 原子持久化宽高与位置并支持一步撤销/重做', async () => {
  let etagSeq = 1;
  const state = {
    data: {
      canvas: {
        schema: 'miyoo/0',
        groups: [],
        scenes: [{ id: 'cb1', title: '自定义板', source: { kind: 'placeholder' }, device: { w: 400, h: 300 } }],
      },
      layout: { schema: 'miyoo/0', nodes: { cb1: { x: 200, y: 150 } } },
      devices: {},
      etags: { canvas: 'c1', layout: 'l1' },
    },
  };
  const patchDocument = async (name, body) => {
    if (name === 'canvas' && body.scene === 'cb1') {
      const next = structuredClone(state.data.canvas);
      const scene = next.scenes[0];
      if (body.changes.device) scene.device = { ...scene.device, ...body.changes.device };
      state.data.canvas = next;
      state.data.etags.canvas = `c${++etagSeq}`;
      return { ok: true, data: next, etag: state.data.etags.canvas };
    }
    if (name === 'layout') {
      const next = structuredClone(state.data.layout);
      for (const [id, val] of Object.entries(body.nodes)) {
        if (val === null) delete next.nodes[id];
        else next.nodes[id] = { ...next.nodes[id], ...val };
      }
      state.data.layout = next;
      state.data.etags.layout = `l${++etagSeq}`;
      return { ok: true, data: next, etag: state.data.etags.layout };
    }
    throw new Error('unexpected patch');
  };

  const commit = await executePropertyCommit({
    data: state.data,
    patchDocument,
    target: { scene: 'cb1' },
    changes: { device: { w: 480, h: 360 } },
    base: { item: state.data.canvas.scenes[0], etag: state.data.etags.canvas },
    order: 30,
    nodePositionPatch: { id: 'cb1', before: { x: 200, y: 150 }, after: { x: 120, y: 90 } },
    skipAvoidance: true,
  });
  assert.equal(commit.ok, true);
  assert.deepEqual(state.data.canvas.scenes[0].device, { w: 480, h: 360 });
  assert.deepEqual(state.data.layout.nodes.cb1, { x: 120, y: 90 });

  const undo = await executePropertyRestore({ entry: commit.entry, data: state.data, patchDocument, redo: false });
  assert.equal(undo.ok, true);
  assert.deepEqual(state.data.canvas.scenes[0].device, { w: 400, h: 300 });
  assert.deepEqual(state.data.layout.nodes.cb1, { x: 200, y: 150 });

  const redo = await executePropertyRestore({ entry: commit.entry, data: state.data, patchDocument, redo: true });
  assert.equal(redo.ok, true);
  assert.deepEqual(state.data.canvas.scenes[0].device, { w: 480, h: 360 });
  assert.deepEqual(state.data.layout.nodes.cb1, { x: 120, y: 90 });
});

test('解散分组或将画板拖出分组转为未分组时（即使存在位于下方的新增分组）世界坐标严格原地不动', async () => {
  const harness = createHarness(
    {
      schema: 'miyoo/0',
      defaults: { device: { w: 320, h: 480 } },
      groups: [
        { id: 'sec-top', title: '上方分组', kind: 'flow' },
        { id: 'sec-mid', title: '中部干扰分组', kind: 'free' },
      ],
      scenes: [
        { id: 'b-top', parent: 'sec-top', source: { kind: 'placeholder' } },
        { id: 'b-mid', parent: 'sec-mid', source: { kind: 'placeholder' } },
        { id: 'b-loose', source: { kind: 'placeholder' } },
      ],
    },
    {
      schema: 'miyoo/0',
      nodes: {
        'sec-top': { x: 100, y: 40, w: 460, h: 640 },
        'b-top': { x: 48, y: 92 },
        'sec-mid': { x: 100, y: 900, w: 460, h: 640 },
        'b-mid': { x: 48, y: 92 },
        'b-loose': { x: 760, y: 120 },
      },
    },
  );

  // 1) 解散 sec-top：b-top 与既有未分组板 b-loose 的世界坐标都必须严格不变
  const beforeModel = createSceneModel(harness.state.data.canvas, harness.state.data.layout, {});
  const topBefore = { x: beforeModel.boards.get('b-top').x, y: beforeModel.boards.get('b-top').y };
  const looseBefore = { x: beforeModel.boards.get('b-loose').x, y: beforeModel.boards.get('b-loose').y };

  const dissolve = await executeDissolveGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    id: 'sec-top',
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 10,
  });
  assert.equal(dissolve.ok, true);

  const afterDissolveModel = createSceneModel(harness.state.data.canvas, harness.state.data.layout, {});
  assert.deepEqual(
    { x: afterDissolveModel.boards.get('b-top').x, y: afterDissolveModel.boards.get('b-top').y },
    topBefore,
  );
  assert.deepEqual(
    { x: afterDissolveModel.boards.get('b-loose').x, y: afterDissolveModel.boards.get('b-loose').y },
    looseBefore,
  );
  assert.deepEqual(harness.state.data.layout.nodes['b-top'], topBefore);

  // 2) 将 b-mid 从 sec-mid 拖出到未分组目标世界坐标 (1200, 100)：严格落在 (1200, 100)，零瞬移
  const targetWorld = { x: 1200, y: 100 };
  const reparentOut = await executeReparentScenes({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    moves: [{ id: 'b-mid', parent: null, world: targetWorld }],
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 11,
  });
  assert.equal(reparentOut.ok, true);
  assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'b-mid').parent, undefined);
  assert.deepEqual(harness.state.data.layout.nodes['b-mid'], targetWorld);

  const afterOutModel = createSceneModel(harness.state.data.canvas, harness.state.data.layout, {});
  assert.deepEqual(
    { x: afterOutModel.boards.get('b-mid').x, y: afterOutModel.boards.get('b-mid').y },
    targetWorld,
  );
  assert.deepEqual(
    { x: afterOutModel.boards.get('b-top').x, y: afterOutModel.boards.get('b-top').y },
    topBefore,
  );
  assert.deepEqual(
    { x: afterOutModel.boards.get('b-loose').x, y: afterOutModel.boards.get('b-loose').y },
    looseBefore,
  );

  // 3) 撤销拖出与撤销解散均可完整还原
  const undoOut = await executePropertyRestore({ entry: reparentOut.entry, data: harness.state.data, patchDocument: harness.patchDocument, redo: false });
  assert.equal(undoOut.ok, true);
  assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'b-mid').parent, 'sec-mid');

  const undoDissolve = await executePropertyRestore({ entry: dissolve.entry, data: harness.state.data, patchDocument: harness.patchDocument, redo: false });
  assert.equal(undoDissolve.ok, true);
  assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'b-top').parent, 'sec-top');
});

test('场景内子 Section（非原点父场景）创建、解散回退父场景、拖出与撤销/重做均保持世界坐标不变', async () => {
  const harness = createHarness(
    {
      schema: 'miyoo/0',
      defaults: { device: { w: 200, h: 300 } },
      groups: [{ id: 'sc-main', title: '主场景', kind: 'flow' }],
      scenes: [{ id: 'b1', parent: 'sc-main', source: { kind: 'placeholder' } }],
    },
    { schema: 'miyoo/0', nodes: { 'sc-main': { x: 100, y: 200 }, b1: { x: 50, y: 80 } } },
  );

  // b1 初始世界坐标 (150, 280)
  const worldBefore = createSceneModel(harness.state.data.canvas, harness.state.data.layout, {}).boards.get('b1');
  assert.deepEqual({ x: worldBefore.x, y: worldBefore.y }, { x: 150, y: 280 });

  // 在 sc-main 下创建子 Section（世界 frame x=120, y=220, w=400, h=500 -> 相对 sc-main 局部 x=20, y=20）
  const addRes = await executeAddGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    group: { id: 'sub-sec', title: '子分组', kind: 'section', nav: false, parent: 'sc-main' },
    frame: { x: 120, y: 220, w: 400, h: 500 },
    sceneIds: ['b1'],
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 1,
  });
  assert.equal(addRes.ok, true);
  assert.deepEqual(harness.state.data.layout.nodes['sub-sec'], { x: 20, y: 20, w: 400, h: 500 });
  assert.deepEqual(harness.state.data.layout.nodes.b1, { x: 30, y: 60 });
  const worldAfterAdd = createSceneModel(harness.state.data.canvas, harness.state.data.layout, {}).boards.get('b1');
  assert.deepEqual({ x: worldAfterAdd.x, y: worldAfterAdd.y }, { x: 150, y: 280 });

  // 解散 sub-sec：sc-main 保留，b1 回到 sc-main 且世界坐标仍为 (150, 280)
  const dissolveRes = await executeDissolveGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    id: 'sub-sec',
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 2,
  });
  assert.equal(dissolveRes.ok, true);
  assert.deepEqual(harness.state.data.canvas.groups.map(g => g.id), ['sc-main']);
  assert.equal(harness.state.data.canvas.scenes[0].parent, 'sc-main');
  assert.deepEqual(harness.state.data.layout.nodes.b1, { x: 50, y: 80 });
  const worldAfterDissolve = createSceneModel(harness.state.data.canvas, harness.state.data.layout, {}).boards.get('b1');
  assert.deepEqual({ x: worldAfterDissolve.x, y: worldAfterDissolve.y }, { x: 150, y: 280 });

  // 撤销解散 -> 恢复 sub-sec 与 b1 相对坐标
  const undoDissolve = await executePropertyRestore({ entry: dissolveRes.entry, data: harness.state.data, patchDocument: harness.patchDocument, redo: false });
  assert.equal(undoDissolve.ok, true);
  assert.equal(harness.state.data.canvas.scenes[0].parent, 'sub-sec');
  assert.equal(harness.state.data.canvas.groups.find(g => g.id === 'sub-sec')?.parent, 'sc-main');

  // 将 b1 从 sub-sec 拖出回 sc-main 目标世界坐标 (600, 400) -> 相对 sc-main 局部 (500, 200)
  const outRes = await executeReparentScenes({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    moves: [{ id: 'b1', parent: 'sc-main', world: { x: 600, y: 400 } }],
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 3,
  });
  assert.equal(outRes.ok, true);
  assert.equal(harness.state.data.canvas.scenes[0].parent, 'sc-main');
  assert.deepEqual(harness.state.data.layout.nodes.b1, { x: 500, y: 200 });
  const worldAfterOut = createSceneModel(harness.state.data.canvas, harness.state.data.layout, {}).boards.get('b1');
  assert.deepEqual({ x: worldAfterOut.x, y: worldAfterOut.y }, { x: 600, y: 400 });
});

test('createDeferredRefreshController 支持嵌套引用计数、单次合并刷新与抛错可靠归零恢复', async () => {
  let flushCount = 0;
  const controller = createDeferredRefreshController(async () => {
    flushCount += 1;
  });

  assert.equal(controller.isDeferred(), false);
  assert.equal(controller.getDepth(), 0);

  // 嵌套事务仅在最外层结束时执行一次 flush
  await controller.run(async () => {
    assert.equal(controller.isDeferred(), true);
    assert.equal(controller.getDepth(), 1);
    controller.markDirty();
    await controller.run(async () => {
      assert.equal(controller.getDepth(), 2);
      controller.markDirty();
    });
    assert.equal(controller.getDepth(), 1);
    assert.equal(flushCount, 0, '内层退出时尚未归零，不应提前刷新');
  });
  assert.equal(controller.getDepth(), 0);
  assert.equal(controller.isDeferred(), false);
  assert.equal(flushCount, 1, '最外层退出时合并为单次刷新');

  // 中途抛错：计数器必须归零且仍执行一次 flush 兜底同步，并继续抛出原异常
  await assert.rejects(
    controller.run(async () => {
      assert.equal(controller.getDepth(), 1);
      throw new Error('simulated layout failure');
    }),
    /simulated layout failure/,
  );
  assert.equal(controller.getDepth(), 0, '抛错后计数器必须归零');
  assert.equal(controller.isDeferred(), false);
  assert.equal(flushCount, 2, '抛错后仍应执行一次兜底刷新');

  // 恢复后后续事务正常工作
  await controller.run(async () => {
    controller.markDirty();
  });
  assert.equal(controller.getDepth(), 0);
  assert.equal(flushCount, 3);
});

test('双步分组写盘与撤销重做通过 deferredRefresh 原子合并刷新，拦截中间态 SSE 不出现坐标撕裂', async () => {
  const harness = createHarness(
    {
      schema: 'miyoo/0',
      defaults: { device: { w: 200, h: 300 } },
      groups: [
        { id: 'sec-a', title: '分组 A', kind: 'section', nav: false },
        { id: 'sec-b', title: '分组 B', kind: 'section', nav: false },
      ],
      scenes: [
        { id: 'b1', parent: 'sec-a', source: { kind: 'placeholder' } },
      ],
    },
    {
      schema: 'miyoo/0',
      nodes: {
        'sec-a': { x: 100, y: 100, w: 600, h: 600 },
        'sec-b': { x: 1200, y: 300, w: 600, h: 600 },
        b1: { x: 100, y: 144 },
      },
    },
  );

  // rendered 模拟 React state，每次 flush 原子拉取最新 canvas + layout
  let rendered = structuredClone(harness.state.data);
  const renderedWorldHistory = [];
  let flushCount = 0;
  let sseIntercepted = 0;
  let failNextLayout = false;

  const controller = createDeferredRefreshController(async () => {
    flushCount += 1;
    rendered = structuredClone(harness.state.data);
    const model = createSceneModel(rendered.canvas, rendered.layout, {});
    const b1 = model.boards.get('b1');
    renderedWorldHistory.push(b1 ? { x: b1.x, y: b1.y, parent: b1.parent ?? null } : null);
  });

  function simulateSse() {
    if (controller.isDeferred()) {
      sseIntercepted += 1;
      controller.markDirty();
      return;
    }
    flushCount += 1;
    rendered = structuredClone(harness.state.data);
  }

  async function atomicPatchDocument(name, body, etag, options) {
    if (name === 'layout' && failNextLayout) {
      failNextLayout = false;
      throw new Error('layout write failed');
    }
    const res = await harness.patchDocument(name, body, etag);
    // 模拟服务端落盘后立刻推送 SSE
    simulateSse();
    if (options?.deferRefresh || controller.isDeferred()) {
      controller.markDirty();
    } else {
      rendered = structuredClone(harness.state.data);
      flushCount += 1;
    }
    return res;
  }
  atomicPatchDocument.withDeferredRefresh = fn => controller.run(fn);

  // 1) 将 b1 从 sec-a 移入 sec-b（原点 1200, 300），目标世界坐标 (1320, 444)
  const moveRes = await executeReparentScenes({
    data: rendered,
    patchDocument: atomicPatchDocument,
    moves: [{ id: 'b1', parent: 'sec-b', world: { x: 1320, y: 444 } }],
    getLayoutEtag: () => rendered.etags.layout,
    order: 1,
  });
  assert.equal(moveRes.ok, true);
  assert.equal(flushCount, 1, '双步 reparentScenes 仅应触发 1 次原子刷新');
  assert.equal(sseIntercepted, 2, '窗口内两次 SSE 均应被暂缓拦截');
  assert.deepEqual(renderedWorldHistory, [{ x: 1320, y: 444, parent: 'sec-b' }]);

  // 2) 解散 sec-b：b1 世界坐标保持 (1320, 444) 且无中间态跳动
  const dissolveRes = await executeDissolveGroup({
    data: rendered,
    patchDocument: atomicPatchDocument,
    id: 'sec-b',
    getLayoutEtag: () => rendered.etags.layout,
    order: 2,
  });
  assert.equal(dissolveRes.ok, true);
  assert.equal(flushCount, 2);
  assert.deepEqual(renderedWorldHistory.at(-1), { x: 1320, y: 444, parent: null });

  // 3) 撤销解散 sec-b：通过 executePropertyRestore 同样原子合并刷新
  const undoRes = await executePropertyRestore({
    entry: dissolveRes.entry,
    data: rendered,
    patchDocument: atomicPatchDocument,
    redo: false,
  });
  assert.equal(undoRes.ok, true);
  assert.equal(flushCount, 3);
  assert.deepEqual(renderedWorldHistory.at(-1), { x: 1320, y: 444, parent: 'sec-b' });

  // 4) 第二步 layout 写入失败兜底：自动回滚第一步 canvas 改动，计数器可靠归零并仍触发 flush 同步磁盘状态
  failNextLayout = true;
  const rollbackRes = await executeAddGroup({
    data: rendered,
    patchDocument: atomicPatchDocument,
    group: { id: 'sec-c', title: '分组 C', kind: 'section', nav: false },
    frame: { x: 1220, y: 344, w: 400, h: 500 },
    sceneIds: ['b1'],
    getLayoutEtag: () => rendered.etags.layout,
    order: 3,
  });
  assert.equal(rollbackRes.ok, false, '第二步失败应返回 ok: false');
  assert.equal(rollbackRes.rolledBack, true, '第二步失败应自动回滚第一步 canvas 改动');
  assert.match(rollbackRes.result.diagnostics[0].message, /已自动回滚/);
  assert.equal(harness.state.data.canvas.groups.some(g => g.id === 'sec-c'), false, '新建的 sec-c 应已被回滚删除');
  assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'b1').parent, 'sec-b', 'b1 归属应回滚回 sec-b');
  assert.equal(controller.getDepth(), 0, '失败路径计数器也必须归零');
  assert.equal(controller.isDeferred(), false);
  assert.equal(flushCount, 4, '失败路径仍执行一次兜底刷新保持与磁盘一致');
});

test('写前按需固化（R1/R4/R5/R7/R10）：未落盘场景建/解散分组固化父场景与兄弟，⌘Z/⌘⇧Z 零位移闭环', async () => {
  // 1) 未落盘前置场景（6 块未落盘画板）+ 后置已落盘场景（覆盖 R1/R4/R5/R7）
  const harness = createHarness(
    {
      schema: 'miyoo/0',
      defaults: { device: { w: 390, h: 844 } },
      groups: [
        { id: 'sc-unplaced', title: '未落盘场景', kind: 'flow' },
        { id: 'sc-placed', title: '后置已落盘场景', kind: 'flow' },
      ],
      scenes: [
        { id: 'm1', parent: 'sc-unplaced', source: { kind: 'placeholder' } },
        { id: 'm2', parent: 'sc-unplaced', source: { kind: 'placeholder' } },
        { id: 'm3', parent: 'sc-unplaced', source: { kind: 'placeholder' } },
        { id: 'm4', parent: 'sc-unplaced', source: { kind: 'placeholder' } },
        { id: 'p1', parent: 'sc-placed', source: { kind: 'placeholder' } },
      ],
    },
    {
      schema: 'miyoo/0',
      nodes: {
        'sc-placed': { x: 0, y: 1500 },
        p1: { x: 0, y: 0 },
      },
    },
  );
  const snapshotWorld = () => {
    const model = createSceneModel(harness.state.data.canvas, harness.state.data.layout, {});
    return Object.fromEntries(
      ['m1', 'm2', 'm3', 'm4', 'p1'].map(id => [id, { x: model.boards.get(id).x, y: model.boards.get(id).y }]),
    );
  };
  const beforeWorld = snapshotWorld();

  // 框住中间 2 块画板 m2/m3 成组，且分组高度向下延伸可能触及 sc-placed
  const m2 = beforeWorld.m2;
  const m3 = beforeWorld.m3;
  const addRes = await executeAddGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    group: { id: 'sec-mid', title: '中间组', kind: 'section', nav: false, parent: 'sc-unplaced' },
    frame: { x: m2.x - 100, y: m2.y - 144, w: (m3.x + 390 - m2.x) + 200, h: 1600 },
    sceneIds: ['m2', 'm3'],
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 100,
  });
  assert.equal(addRes.ok, true);
  // 写前固化：父场景 sc-unplaced 及同容器未固化兄弟 m1/m4 全部写入 layout，且 before 记录为 null
  assert.deepEqual(harness.state.data.layout.nodes['sc-unplaced'], { x: 0, y: 0 });
  assert.deepEqual(harness.state.data.layout.nodes.m1, beforeWorld.m1);
  assert.deepEqual(harness.state.data.layout.nodes.m4, beforeWorld.m4);
  assert.equal(addRes.entry.layout.before['sc-unplaced'], null);
  assert.equal(addRes.entry.layout.before.m1, null);
  assert.equal(addRes.entry.layout.before.m4, null);
  assert.deepEqual(snapshotWorld(), beforeWorld, '成组后所有画板世界坐标必须 0px 位移');

  // 撤销 ⌘Z：固化条目精确删回 undefined，全部画板 0px 位移
  const undoAdd = await executePropertyRestore({
    entry: addRes.entry,
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    redo: false,
  });
  assert.equal(undoAdd.ok, true);
  assert.equal(harness.state.data.layout.nodes['sc-unplaced'], undefined);
  assert.equal(harness.state.data.layout.nodes.m1, undefined);
  assert.equal(harness.state.data.layout.nodes.m4, undefined);
  assert.deepEqual(snapshotWorld(), beforeWorld, '撤销后世界坐标必须 0px 位移');

  // 重做 ⌘⇧Z：再次精确恢复且 0px 位移
  const redoAdd = await executePropertyRestore({
    entry: addRes.entry,
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    redo: true,
  });
  assert.equal(redoAdd.ok, true);
  assert.deepEqual(snapshotWorld(), beforeWorld, '重做后世界坐标必须 0px 位移');

  // 2) R5：模拟存量数据里仅 sec-mid/m2/m3 已落盘、m1/m4 仍未落盘时解散分组，解散写前固化 m1/m4，顺序不乱
  delete harness.state.data.layout.nodes.m1;
  delete harness.state.data.layout.nodes.m4;
  const beforeDissolveWorld = snapshotWorld();
  const dissolveRes = await executeDissolveGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    id: 'sec-mid',
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 101,
  });
  assert.equal(dissolveRes.ok, true);
  assert.deepEqual(harness.state.data.layout.nodes.m1, beforeDissolveWorld.m1);
  assert.deepEqual(harness.state.data.layout.nodes.m4, beforeDissolveWorld.m4);
  assert.deepEqual(snapshotWorld(), beforeDissolveWorld, '解散后未落盘兄弟顺序与世界坐标必须严格保持不变');

  // 3) R10：顶层（:overview）新建顶层 Section 时，固化顶层未落盘场景与 :ungrouped 未落盘画板
  const topHarness = createHarness(
    {
      schema: 'miyoo/0',
      defaults: { device: { w: 300, h: 400 } },
      groups: [{ id: 'sc-top', title: '顶层场景', kind: 'state' }],
      scenes: [
        { id: 't1', parent: 'sc-top', source: { kind: 'placeholder' } },
        { id: 'u1', source: { kind: 'placeholder' } },
      ],
    },
    { schema: 'miyoo/0', nodes: {} },
  );
  const topModelBefore = createSceneModel(topHarness.state.data.canvas, topHarness.state.data.layout, {});
  const t1Before = { x: topModelBefore.boards.get('t1').x, y: topModelBefore.boards.get('t1').y };
  const u1Before = { x: topModelBefore.boards.get('u1').x, y: topModelBefore.boards.get('u1').y };
  const topAdd = await executeAddGroup({
    data: topHarness.state.data,
    patchDocument: topHarness.patchDocument,
    group: { id: 'sec-top-empty', title: '顶层空框', kind: 'section', nav: false },
    frame: { x: 600, y: 100, w: 480, h: 360 },
    sceneIds: [],
    getLayoutEtag: () => topHarness.state.data.etags.layout,
    order: 102,
  });
  assert.equal(topAdd.ok, true);
  assert.ok(topHarness.state.data.layout.nodes['sc-top'], '顶层建分组应固化顶层未落盘场景');
  assert.deepEqual(topHarness.state.data.layout.nodes.u1, u1Before, '顶层建分组应固化 :ungrouped 未落盘画板');
  const topModelAfter = createSceneModel(topHarness.state.data.canvas, topHarness.state.data.layout, {});
  assert.deepEqual({ x: topModelAfter.boards.get('t1').x, y: topModelAfter.boards.get('t1').y }, t1Before);
  assert.deepEqual({ x: topModelAfter.boards.get('u1').x, y: topModelAfter.boards.get('u1').y }, u1Before);
});

test('解散分组回到原归属（✅6 / R13）：挂在 page 下的画板成组后跨刷新解散回到原 page，坐标 0px 偏移且支持撤销重做', async () => {
  clearSessionOriginParents();
  const harness = createHarness(
    {
      schema: 'miyoo/0',
      defaults: { device: { w: 300, h: 400 } },
      groups: [{ id: 'sc-main', title: '主场景', kind: 'flow' }],
      pages: [{ id: 'page-1', title: '登录页', parent: 'sc-main' }],
      scenes: [
        { id: 'p1', parent: 'page-1', source: { kind: 'placeholder' } },
        { id: 'p2', parent: 'page-1', source: { kind: 'placeholder' } },
      ],
    },
    {
      schema: 'miyoo/0',
      nodes: {
        'sc-main': { x: 100, y: 50 },
        'page-1': { x: 200, y: 120 },
        p1: { x: 0, y: 0 },
        p2: { x: 460, y: 0 },
      },
    },
  );
  const worldOf = id => {
    const b = createSceneModel(harness.state.data.canvas, harness.state.data.layout, {}).boards.get(id);
    return { x: b.x, y: b.y };
  };
  const p2Before = worldOf('p2'); // { x: 760, y: 170 }

  // 1) 将 page-1 下的 p2 成组，自动把原页面归属持久化到合法扩展字段 x-origin-parents
  const addRes = await executeAddGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    group: { id: 'sec-p', title: '页内组', kind: 'section', nav: false, parent: 'sc-main' },
    frame: { x: p2Before.x - 100, y: p2Before.y - 144, w: 500, h: 644 },
    sceneIds: ['p2'],
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 200,
  });
  assert.equal(addRes.ok, true);
  assert.deepEqual(harness.state.data.canvas.groups.find(g => g.id === 'sec-p')[ORIGIN_PARENTS_FIELD], [{ id: 'p2', parent: 'page-1' }]);
  assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'p2').parent, 'sec-p');
  assert.deepEqual(worldOf('p2'), p2Before);

  // 模拟页面刷新：清空运行态内存映射，验证完全依赖持久化 x-origin-parents
  clearSessionOriginParents();

  // 2) 解散 sec-p：p2 回到原页面 page-1（而非 sc-main），且世界坐标 0px 偏移
  const dissolveRes = await executeDissolveGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    id: 'sec-p',
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 201,
  });
  assert.equal(dissolveRes.ok, true);
  assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'p2').parent, 'page-1');
  assert.deepEqual(harness.state.data.layout.nodes.p2, { x: 460, y: 0 });
  assert.deepEqual(worldOf('p2'), p2Before);

  // 3) 撤销解散 -> 回到 sec-p；重做解散 -> 再次回到 page-1
  const undoDissolve = await executePropertyRestore({
    entry: dissolveRes.entry,
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    redo: false,
  });
  assert.equal(undoDissolve.ok, true);
  assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'p2').parent, 'sec-p');
  assert.deepEqual(worldOf('p2'), p2Before);

  const redoDissolve = await executePropertyRestore({
    entry: dissolveRes.entry,
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    redo: true,
  });
  assert.equal(redoDissolve.ok, true);
  assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'p2').parent, 'page-1');
  assert.deepEqual(worldOf('p2'), p2Before);

  // 4) 若原页面已不存在，解散安全降级回父场景 sc-main，不抛 422 且坐标不变
  await executePropertyRestore({
    entry: dissolveRes.entry,
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    redo: false,
  });
  harness.state.data.canvas.pages = [];
  harness.state.data.view.pages = [];
  const fallbackDissolve = await executeDissolveGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    id: 'sec-p',
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 202,
  });
  assert.equal(fallbackDissolve.ok, true);
  assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'p2').parent, 'sc-main');
  assert.deepEqual(worldOf('p2'), p2Before);
});

test('两步写盘失败兜底（✅7）：layout 409 自动拉取最新 etag 重试，重试失败/断网回滚全部 4 条分组路径与撤销路径', async () => {
  const baseCanvas = {
    schema: 'miyoo/0',
    defaults: { device: { w: 200, h: 300 } },
    groups: [
      { id: 'sec-1', title: '分组 1', kind: 'section', nav: false },
      { id: 'sec-2', title: '分组 2', kind: 'section', nav: false },
    ],
    scenes: [
      { id: 'b1', parent: 'sec-1', source: { kind: 'placeholder' } },
      { id: 'b2', source: { kind: 'placeholder' } },
    ],
  };
  const baseLayout = {
    schema: 'miyoo/0',
    nodes: {
      'sec-1': { x: 0, y: 0, w: 400, h: 500 },
      'sec-2': { x: 600, y: 0, w: 400, h: 500 },
      b1: { x: 100, y: 144 },
      b2: { x: 1200, y: 0 },
    },
  };

  // 1) 409 冲突自动拉取最新 layout etag 重试成功
  {
    const harness = createHarness(baseCanvas, baseLayout);
    // 模拟服务端 layout etag 已被并发更新为 l-server-new，而客户端闭包还持有 l1
    let serverLayoutEtag = 'l-server-new';
    const seenLayoutEtags = [];
    const flakyPatch = async (name, body, etag) => {
      if (name === 'layout') {
        seenLayoutEtags.push(etag);
        if (etag !== serverLayoutEtag) {
          return { ok: false, status: 409, code: 'ETAG_CONFLICT', etag: serverLayoutEtag };
        }
        const res = await harness.patchDocument(name, body, etag);
        serverLayoutEtag = res.etag;
        return res;
      }
      return harness.patchDocument(name, body, etag);
    };
    const addRes = await executeAddGroup({
      data: harness.state.data,
      patchDocument: flakyPatch,
      group: { id: 'sec-retry', title: '重试成功', kind: 'section', nav: false },
      frame: { x: 1100, y: -144, w: 400, h: 544 },
      sceneIds: ['b2'],
      getLayoutEtag: () => 'l1',
      order: 300,
    });
    assert.equal(addRes.ok, true);
    assert.deepEqual(seenLayoutEtags, ['l1', 'l-server-new'], '遇到 409 应自动用最新 layout etag 重试并成功');
    assert.equal(harness.state.data.canvas.groups.some(g => g.id === 'sec-retry'), true);
    assert.equal(harness.state.data.layout.nodes['sec-retry'].x, 1100);
  }

  // 2) 409 持续冲突（超过最大重试上限）自动回滚 deleteGroup / dissolveGroup / reparentScenes
  for (const scenario of ['deleteGroup', 'dissolveGroup', 'reparentScenes']) {
    const harness = createHarness(baseCanvas, baseLayout);
    const snapshotCanvas = structuredClone(harness.state.data.canvas);
    let conflictSeq = 0;
    let layoutAttempts = 0;
    const always409LayoutPatch = async (name, body, etag) => {
      if (name === 'layout') {
        layoutAttempts += 1;
        return { ok: false, status: 409, code: 'ETAG_CONFLICT', etag: `l-conflict-${++conflictSeq}` };
      }
      return harness.patchDocument(name, body, etag);
    };
    always409LayoutPatch.fetchLatestEtag = async docName => (
      docName === 'canvas' ? harness.state.data.etags.canvas : `l-fetch-${++conflictSeq}`
    );

    let outcome;
    if (scenario === 'deleteGroup') {
      outcome = await executeDeleteGroup({
        data: harness.state.data,
        patchDocument: always409LayoutPatch,
        id: 'sec-1',
        getLayoutEtag: () => harness.state.data.etags.layout,
        order: 301,
      });
    } else if (scenario === 'dissolveGroup') {
      outcome = await executeDissolveGroup({
        data: harness.state.data,
        patchDocument: always409LayoutPatch,
        id: 'sec-1',
        getLayoutEtag: () => harness.state.data.etags.layout,
        order: 302,
      });
    } else {
      outcome = await executeReparentScenes({
        data: harness.state.data,
        patchDocument: always409LayoutPatch,
        moves: [{ id: 'b1', parent: 'sec-2', world: { x: 700, y: 144 } }],
        getLayoutEtag: () => harness.state.data.etags.layout,
        order: 303,
      });
    }
    assert.equal(outcome.ok, false, `${scenario} 持续 409 必须失败`);
    assert.equal(outcome.rolledBack, true, `${scenario} 必须自动回滚第一步 canvas`);
    assert.equal(layoutAttempts, 3, `${scenario} 应在首次尝试 + 最多 2 次重试后停止，避免死循环`);
    assert.deepEqual(harness.state.data.canvas, snapshotCanvas, `${scenario} 回滚后 canvas.json 应与操作前完全一致`);
  }

  // 3) property-history executePropertyRestore 写 layout 改用最新 getLayoutEtag，且 409 重试失败时回滚第一步 canvas
  {
    const harness = createHarness(baseCanvas, baseLayout);
    const dissolveRes = await executeDissolveGroup({
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      id: 'sec-1',
      getLayoutEtag: () => harness.state.data.etags.layout,
      order: 310,
    });
    assert.equal(dissolveRes.ok, true);

    // 构造带旧闭包 data.etags.layout 的快照，但 getLayoutEtag 返回最新 etag
    const staleClosureData = structuredClone(harness.state.data);
    staleClosureData.etags.layout = 'l-stale-closure';
    const liveLayoutEtag = harness.state.data.etags.layout;
    const usedEtags = [];
    const strictEtagPatch = async (name, body, etag) => {
      if (name === 'layout') {
        usedEtags.push(etag);
        if (etag !== liveLayoutEtag) return { ok: false, status: 409, code: 'ETAG_CONFLICT' };
      }
      return harness.patchDocument(name, body, etag);
    };
    const undoRes = await executePropertyRestore({
      entry: dissolveRes.entry,
      data: staleClosureData,
      patchDocument: strictEtagPatch,
      redo: false,
      getLayoutEtag: () => liveLayoutEtag,
    });
    assert.equal(undoRes.ok, true);
    assert.deepEqual(usedEtags, [liveLayoutEtag], 'executePropertyRestore 必须直接读取最新 getLayoutEtag 而非旧闭包');
    assert.equal(harness.state.data.canvas.groups.some(g => g.id === 'sec-1'), true);

    // 重做撤销路径：layout 断网抛错时自动回滚第一步 canvas 改动
    const canvasBeforeRedo = structuredClone(harness.state.data.canvas);
    const brokenLayoutPatch = async (name, body, etag) => {
      if (name === 'layout') throw new Error('network down');
      return harness.patchDocument(name, body, etag);
    };
    const redoFailed = await executePropertyRestore({
      entry: dissolveRes.entry,
      data: harness.state.data,
      patchDocument: brokenLayoutPatch,
      redo: true,
      getLayoutEtag: () => harness.state.data.etags.layout,
    });
    assert.equal(redoFailed.ok, false);
    assert.equal(redoFailed.rolledBack, true);
    assert.deepEqual(harness.state.data.canvas, canvasBeforeRedo, '撤销/重做第二步 layout 断网时必须回滚第一步 canvas');
  }
});

test('P0-1 回归：页面下 auth / reset-password / user-session 画板成组写入对象数组 x-origin-parents，通过真实 validate 零错误', async () => {
  clearSessionOriginParents();
  const harness = createHarness(
    {
      schema: 'miyoo/0',
      defaults: { device: { w: 300, h: 400 } },
      groups: [{ id: 'sc-auth', title: '登录流程', kind: 'flow' }],
      pages: [{ id: 'page-login', title: '登录页', parent: 'sc-auth' }],
      scenes: [
        { id: 'auth', parent: 'page-login', source: { kind: 'placeholder' } },
        { id: 'reset-password', parent: 'page-login', source: { kind: 'placeholder' } },
        { id: 'user-session', parent: 'page-login', source: { kind: 'placeholder' } },
      ],
    },
    { schema: 'miyoo/0', nodes: {} },
  );

  const addRes = await executeAddGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    group: { id: 'sec-cred', title: '凭据相关', kind: 'section', nav: false, parent: 'sc-auth' },
    frame: { x: -100, y: -144, w: 1400, h: 644 },
    sceneIds: ['auth', 'reset-password', 'user-session'],
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 400,
  });
  assert.equal(addRes.ok, true);
  const savedGroup = harness.state.data.canvas.groups.find(g => g.id === 'sec-cred');
  assert.ok(Array.isArray(savedGroup[ORIGIN_PARENTS_FIELD]), 'x-origin-parents 必须写为固定属性名的对象数组');
  assert.deepEqual(savedGroup[ORIGIN_PARENTS_FIELD], [
    { id: 'auth', parent: 'page-login' },
    { id: 'reset-password', parent: 'page-login' },
    { id: 'user-session', parent: 'page-login' },
  ]);

  const diagnostics = await validate({ canvas: harness.state.data.canvas });
  const errors = diagnostics.filter(item => item.level === 'error');
  assert.deepEqual(errors, [], `不应触发 CREDENTIAL_IN_REPO 或任何校验错误: ${JSON.stringify(errors)}`);
});

test('P1-1 回归：场景内建/删/解散分组触达顶层容器时，同步固化其余未落盘顶层场景与未分组画板且 ⌘Z 完全还原', async () => {
  const harness = createHarness(
    {
      schema: 'miyoo/0',
      defaults: { device: { w: 300, h: 400 } },
      groups: [
        { id: 'sc-first', title: '未落盘场景 A', kind: 'flow' },
        { id: 'sc-second', title: '未落盘场景 B', kind: 'flow' },
      ],
      scenes: [
        { id: 'a1', parent: 'sc-first', source: { kind: 'placeholder' } },
        { id: 'a2', parent: 'sc-first', source: { kind: 'placeholder' } },
        { id: 'b1', parent: 'sc-second', source: { kind: 'placeholder' } },
        { id: 'top-free', source: { kind: 'placeholder' } },
      ],
    },
    { schema: 'miyoo/0', nodes: {} },
  );

  const snapshotWorld = () => {
    const m = createSceneModel(harness.state.data.canvas, harness.state.data.layout, {});
    return Object.fromEntries([...m.boards.entries()].map(([id, b]) => [id, { x: b.x, y: b.y }]));
  };
  const beforeWorld = snapshotWorld();

  const addRes = await executeAddGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    group: { id: 'sec-a', title: 'A 内分组', kind: 'section', nav: false, parent: 'sc-first' },
    frame: { x: beforeWorld.a1.x - 100, y: beforeWorld.a1.y - 144, w: 500, h: 644 },
    sceneIds: ['a1'],
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 500,
  });
  assert.equal(addRes.ok, true);
  assert.ok(harness.state.data.layout.nodes['sc-first'], '应固化当前父场景 sc-first');
  assert.ok(harness.state.data.layout.nodes['sc-second'], '应同步固化未落盘顶层兄弟场景 sc-second');
  assert.deepEqual(harness.state.data.layout.nodes['top-free'], beforeWorld['top-free'], '应同步固化未落盘 :ungrouped 画板');
  assert.equal(addRes.entry.layout.before['sc-second'], null);
  assert.equal(addRes.entry.layout.before['top-free'], null);
  assert.deepEqual(snapshotWorld(), beforeWorld, '成组后所有画板世界坐标必须 0px 位移');

  // ⌘Z 撤销：所有固化条目精确还原为未落盘（undefined），0px 位移
  const undoRes = await executePropertyRestore({
    entry: addRes.entry,
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    redo: false,
  });
  assert.equal(undoRes.ok, true);
  assert.equal(harness.state.data.layout.nodes['sc-first'], undefined);
  assert.equal(harness.state.data.layout.nodes['sc-second'], undefined);
  assert.equal(harness.state.data.layout.nodes['top-free'], undefined);
  assert.deepEqual(snapshotWorld(), beforeWorld, '撤销后世界坐标必须 0px 位移');

  // 再次成组后，模拟 sc-second 与 top-free 仍未落盘时解散/删除分组，同样必须固化两者
  const redoRes = await executePropertyRestore({
    entry: addRes.entry,
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    redo: true,
  });
  assert.equal(redoRes.ok, true);
  delete harness.state.data.layout.nodes['sc-second'];
  delete harness.state.data.layout.nodes['top-free'];
  const beforeDissolveWorld = snapshotWorld();

  const dissolveRes = await executeDissolveGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    id: 'sec-a',
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 501,
  });
  assert.equal(dissolveRes.ok, true);
  assert.ok(harness.state.data.layout.nodes['sc-second'], '解散分组应同步固化未落盘顶层兄弟场景');
  assert.deepEqual(harness.state.data.layout.nodes['top-free'], beforeDissolveWorld['top-free'], '解散分组应同步固化未落盘 :ungrouped 画板');
  assert.deepEqual(snapshotWorld(), beforeDissolveWorld, '解散后所有画板 0px 位移');
});

test('P1-3 回归：reparentScenes 持久化维护 x-origin-parents（拖出再拖回不回窜、拖入刷新仍回原页面、解散撤销再解散仍回原页面、写盘失败完整回滚）', async () => {
  clearSessionOriginParents();
  const baseCanvas = {
    schema: 'miyoo/0',
    defaults: { device: { w: 300, h: 400 } },
    groups: [
      { id: 'sc-main', title: '主场景', kind: 'flow' },
      { id: 'sec-1', title: '分组 1', kind: 'section', nav: false, parent: 'sc-main' },
    ],
    pages: [{ id: 'page-1', title: '子页面', parent: 'sc-main' }],
    scenes: [
      { id: 'p1', parent: 'page-1', source: { kind: 'placeholder' } },
      { id: 'p2', parent: 'page-1', source: { kind: 'placeholder' } },
    ],
  };
  const baseLayout = {
    schema: 'miyoo/0',
    nodes: {
      'sc-main': { x: 0, y: 0 },
      'sec-1': { x: 0, y: 0, w: 600, h: 700 },
      'page-1': { x: 900, y: 0 },
      p1: { x: 0, y: 0 },
      p2: { x: 460, y: 0 },
    },
  };

  // (a) 从 page-1 拖入已有 sec-1 -> 模拟刷新（清空内存）-> 解散 -> 仍回 page-1
  {
    const harness = createHarness(baseCanvas, baseLayout);
    const dragIn = await executeReparentScenes({
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      moves: [{ id: 'p1', parent: 'sec-1', world: { x: 100, y: 144 } }],
      getLayoutEtag: () => harness.state.data.etags.layout,
      order: 600,
    });
    assert.equal(dragIn.ok, true);
    assert.deepEqual(
      harness.state.data.canvas.groups.find(g => g.id === 'sec-1')[ORIGIN_PARENTS_FIELD],
      [{ id: 'p1', parent: 'page-1' }],
      '拖入已有分组应持久化 x-origin-parents 数组',
    );
    clearSessionOriginParents();

    // 解散 -> 撤销 -> 清空内存模拟刷新 -> 再解散，仍必须回到 page-1
    const dissolve1 = await executeDissolveGroup({
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      id: 'sec-1',
      getLayoutEtag: () => harness.state.data.etags.layout,
      order: 601,
    });
    assert.equal(dissolve1.ok, true);
    assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'p1').parent, 'page-1');

    const undoDissolve = await executePropertyRestore({
      entry: dissolve1.entry,
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      redo: false,
    });
    assert.equal(undoDissolve.ok, true);
    assert.deepEqual(
      harness.state.data.canvas.groups.find(g => g.id === 'sec-1')[ORIGIN_PARENTS_FIELD],
      [{ id: 'p1', parent: 'page-1' }],
      '撤销解散应完整保留持久化 x-origin-parents',
    );
    clearSessionOriginParents();

    const dissolve2 = await executeDissolveGroup({
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      id: 'sec-1',
      getLayoutEtag: () => harness.state.data.etags.layout,
      order: 602,
    });
    assert.equal(dissolve2.ok, true);
    assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'p1').parent, 'page-1', '二次解散仍应回到原页面');
  }

  // (b) 拖出 sec-1 成为场景自由画板 -> 持久化清理 x-origin-parents -> 再拖回 sec-1 -> 解散回到 sc-main 不回窜
  {
    const harness = createHarness(baseCanvas, baseLayout);
    const dragIn = await executeReparentScenes({
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      moves: [{ id: 'p1', parent: 'sec-1', world: { x: 100, y: 144 } }],
      getLayoutEtag: () => harness.state.data.etags.layout,
      order: 610,
    });
    assert.equal(dragIn.ok, true);

    const dragOut = await executeReparentScenes({
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      moves: [{ id: 'p1', parent: 'sc-main', world: { x: 1800, y: 0 } }],
      getLayoutEtag: () => harness.state.data.etags.layout,
      order: 611,
    });
    assert.equal(dragOut.ok, true);
    assert.equal(
      harness.state.data.canvas.groups.find(g => g.id === 'sec-1')[ORIGIN_PARENTS_FIELD],
      undefined,
      '拖出分组应持久化清理该画板的 x-origin-parents 条目',
    );

    // 撤销拖出 -> 还原 x-origin-parents；重做拖出 -> 再次清理
    const undoOut = await executePropertyRestore({
      entry: dragOut.entry,
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      redo: false,
    });
    assert.equal(undoOut.ok, true);
    assert.deepEqual(
      harness.state.data.canvas.groups.find(g => g.id === 'sec-1')[ORIGIN_PARENTS_FIELD],
      [{ id: 'p1', parent: 'page-1' }],
    );
    const redoOut = await executePropertyRestore({
      entry: dragOut.entry,
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      redo: true,
    });
    assert.equal(redoOut.ok, true);
    assert.equal(harness.state.data.canvas.groups.find(g => g.id === 'sec-1')[ORIGIN_PARENTS_FIELD], undefined);

    // 再拖回 sec-1（此时来源是 sc-main 而非 page-1），解散应回到 sc-main
    const dragBack = await executeReparentScenes({
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      moves: [{ id: 'p1', parent: 'sec-1', world: { x: 100, y: 144 } }],
      getLayoutEtag: () => harness.state.data.etags.layout,
      order: 612,
    });
    assert.equal(dragBack.ok, true);
    assert.equal(harness.state.data.canvas.groups.find(g => g.id === 'sec-1')[ORIGIN_PARENTS_FIELD], undefined);

    const dissolve = await executeDissolveGroup({
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      id: 'sec-1',
      getLayoutEtag: () => harness.state.data.etags.layout,
      order: 613,
    });
    assert.equal(dissolve.ok, true);
    assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'p1').parent, 'sc-main', '不得因脏归属误回窜 page-1');
  }

  // (c) 第 2 步 layout 写盘失败时，完整回滚 reparentScenes 与 x-origin-parents
  {
    const harness = createHarness(baseCanvas, baseLayout);
    const snapshotCanvas = structuredClone(harness.state.data.canvas);
    const brokenLayoutPatch = async (name, body, etag) => {
      if (name === 'layout') throw new Error('network down');
      return harness.patchDocument(name, body, etag);
    };
    const failed = await executeReparentScenes({
      data: harness.state.data,
      patchDocument: brokenLayoutPatch,
      moves: [{ id: 'p1', parent: 'sec-1', world: { x: 100, y: 144 } }],
      getLayoutEtag: () => harness.state.data.etags.layout,
      order: 620,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.rolledBack, true);
    assert.deepEqual(harness.state.data.canvas, snapshotCanvas, 'layout 失败应同时回滚 parent 与 x-origin-parents');
  }
});

test('P2-1 回归：afterNodes[id] 保留原有 w / h，避免紧接 ⌘Z 误判 stale', async () => {
  const harness = createHarness(
    {
      schema: 'miyoo/0',
      defaults: { device: { w: 300, h: 400 } },
      groups: [{ id: 'sc-main', title: '主场景', kind: 'flow' }],
      scenes: [
        { id: 'b1', parent: 'sc-main', source: { kind: 'placeholder' } },
      ],
    },
    {
      schema: 'miyoo/0',
      nodes: {
        'sc-main': { x: 0, y: 0 },
        b1: { x: 200, y: 200, w: 360, h: 640 },
      },
    },
  );

  const addRes = await executeAddGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    group: { id: 'sec-sized', title: '带尺寸画板', kind: 'section', nav: false, parent: 'sc-main' },
    frame: { x: 100, y: 56, w: 560, h: 884 },
    sceneIds: ['b1'],
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 700,
  });
  assert.equal(addRes.ok, true);
  assert.deepEqual(addRes.entry.layout.after.b1, { x: 100, y: 144, w: 360, h: 640 });
  assert.deepEqual(harness.state.data.layout.nodes.b1, { x: 100, y: 144, w: 360, h: 640 });

  const undoAdd = await executePropertyRestore({
    entry: addRes.entry,
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    redo: false,
  });
  assert.equal(undoAdd.ok, true, '紧接 ⌘Z 不得因缺少 w/h 误判 stale');
  assert.deepEqual(harness.state.data.layout.nodes.b1, { x: 200, y: 200, w: 360, h: 640 });

  // 解散路径同样保留 w/h
  await executePropertyRestore({
    entry: addRes.entry,
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    redo: true,
  });
  const dissolveRes = await executeDissolveGroup({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    id: 'sec-sized',
    getLayoutEtag: () => harness.state.data.etags.layout,
    order: 701,
  });
  assert.equal(dissolveRes.ok, true);
  assert.deepEqual(dissolveRes.entry.layout.after.b1, { x: 200, y: 200, w: 360, h: 640 });
  const undoDissolve = await executePropertyRestore({
    entry: dissolveRes.entry,
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    redo: false,
  });
  assert.equal(undoDissolve.ok, true, '解散后紧接 ⌘Z 不得误判 stale');
});

test('P2-2 回归：resolveLatestEtag 优先取 patchDocument.getLatestEtag(name)，避免 deferredRefresh 窗口内多余 409', async () => {
  const patchDocument = {
    getLatestEtag: name => (name === 'layout' ? 'l-fresh-ref' : null),
    fetchLatestEtag: async () => 'l-network-fetch',
  };
  const resolved = await resolveLatestEtag({
    getEtag: () => 'l-stale-render-ref',
    patchDocument,
    name: 'layout',
    fallback: 'l-fallback',
    preferFetch: false,
  });
  assert.equal(resolved, 'l-fresh-ref');
});

test('二轮 ✅4：executeAddGroup 自动避让相邻冲突分组（含子板/子页）及级联自由画板，并支持单步 ⌘Z 精确还原', async () => {
  // 同一排相邻两组画板 + 右侧自由画板 + 远处不冲突画板
  const makeBase = () => ({
    canvas: {
      schema: 'miyoo/0',
      defaults: { device: { w: 320, h: 480 } },
      groups: [{ id: 'sc-main', title: '主场景', kind: 'flow' }],
      pages: [],
      scenes: [
        { id: 'b1', parent: 'sc-main', source: { kind: 'placeholder' } },
        { id: 'b2', parent: 'sc-main', source: { kind: 'placeholder' } },
        { id: 'b3', parent: 'sc-main', source: { kind: 'placeholder' } },
        { id: 'b4', parent: 'sc-main', source: { kind: 'placeholder' } },
        { id: 'b5', parent: 'sc-main', source: { kind: 'placeholder' } },
        { id: 'b-far', parent: 'sc-main', source: { kind: 'placeholder' } },
      ],
    },
    layout: {
      schema: 'miyoo/0',
      nodes: {
        'sc-main': { x: 0, y: 0 },
        b1: { x: 0, y: 0 },
        b2: { x: 480, y: 0 },
        b3: { x: 960, y: 0 },
        b4: { x: 1440, y: 0 },
        b5: { x: 1920, y: 0 },
        'b-far': { x: 3000, y: 0 },
      },
    },
  });

  // 顺序 A：先成组左侧 (b1, b2) -> 再成组右侧 (b3, b4)
  {
    const base = makeBase();
    const harness = createHarness(base.canvas, base.layout);
    const first = await executeAddGroup({
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      group: { id: 'sec-left', title: '左组', kind: 'section', nav: false, parent: 'sc-main' },
      frame: { x: -100, y: -144, w: 1000, h: 724 },
      sceneIds: ['b1', 'b2'],
      getLayoutEtag: () => harness.state.data.etags.layout,
      order: 800,
    });
    assert.equal(first.ok, true);
    const layoutAfterFirst = structuredClone(harness.state.data.layout);

    const second = await executeAddGroup({
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      group: { id: 'sec-right', title: '右组', kind: 'section', nav: false, parent: 'sc-main' },
      frame: { x: 860, y: -144, w: 1000, h: 724 },
      sceneIds: ['b3', 'b4'],
      getLayoutEtag: () => harness.state.data.etags.layout,
      order: 801,
    });
    assert.equal(second.ok, true);
    const model = createSceneModel(harness.state.data.canvas, harness.state.data.layout, {});
    const leftF = model.sections.get('sec-left').frame;
    const rightF = model.sections.get('sec-right').frame;
    assert.equal(leftF.x, -100, '左侧分组保持不动');
    assert.equal(rightF.x, leftF.x + leftF.w + 48, '右侧分组应向右推开留出 48px 安全距');
    assert.equal(model.boards.get('b3').x, 960 + 88, '右侧分组内部画板 b3 随组整体平移');
    assert.equal(model.boards.get('b4').x, 1440 + 88, '右侧分组内部画板 b4 随组整体平移');
    assert.equal(model.boards.get('b5').x, rightF.x + rightF.w + 48, '右侧自由画板 b5 应级联向右推开');
    assert.equal(model.boards.get('b-far').x, 3000, '不冲突画板 b-far 保持 0px 位移');

    const undoSecond = await executePropertyRestore({
      entry: second.entry,
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      redo: false,
    });
    assert.equal(undoSecond.ok, true, '单步 ⌘Z 应精确还原');
    assert.deepEqual(harness.state.data.layout, layoutAfterFirst);
    assert.equal(harness.state.data.canvas.groups.some(g => g.id === 'sec-right'), false);
    assert.equal(harness.state.data.canvas.scenes.find(s => s.id === 'b3').parent, 'sc-main');
  }

  // 顺序 B：先成组右侧 (b3, b4) -> 再成组左侧 (b1, b2)
  {
    const base = makeBase();
    const harness = createHarness(base.canvas, base.layout);
    const first = await executeAddGroup({
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      group: { id: 'sec-right', title: '右组', kind: 'section', nav: false, parent: 'sc-main' },
      frame: { x: 860, y: -144, w: 1000, h: 724 },
      sceneIds: ['b3', 'b4'],
      getLayoutEtag: () => harness.state.data.etags.layout,
      order: 810,
    });
    assert.equal(first.ok, true);
    const layoutAfterFirst = structuredClone(harness.state.data.layout);

    const second = await executeAddGroup({
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      group: { id: 'sec-left', title: '左组', kind: 'section', nav: false, parent: 'sc-main' },
      frame: { x: -100, y: -144, w: 1000, h: 724 },
      sceneIds: ['b1', 'b2'],
      getLayoutEtag: () => harness.state.data.etags.layout,
      order: 811,
    });
    assert.equal(second.ok, true);
    const model = createSceneModel(harness.state.data.canvas, harness.state.data.layout, {});
    const leftF = model.sections.get('sec-left').frame;
    const rightF = model.sections.get('sec-right').frame;
    assert.equal(leftF.x, -100, '左侧新分组保持原地不动');
    assert.equal(rightF.x, leftF.x + leftF.w + 48, '右侧已有分组应向右推开留出 48px 安全距');
    assert.equal(model.boards.get('b3').x, 960 + 88);
    assert.equal(model.boards.get('b4').x, 1440 + 88);
    assert.equal(model.boards.get('b5').x, rightF.x + rightF.w + 48);
    assert.equal(model.boards.get('b-far').x, 3000);

    const undoSecond = await executePropertyRestore({
      entry: second.entry,
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      redo: false,
    });
    assert.equal(undoSecond.ok, true, '单步 ⌘Z 应精确还原');
    assert.deepEqual(harness.state.data.layout, layoutAfterFirst);
  }
});
