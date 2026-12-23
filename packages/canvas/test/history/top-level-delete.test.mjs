import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { executeDeleteTopLevel } from '../../src/history/top-level-delete.mjs';
import { createPropertyHistoryCommand } from '../../src/history/canvas-commands.mjs';
import { createHistoryEngine } from '../../src/history/history-engine.mjs';
import { restoredSceneIds } from '../../src/canvas/property-history.mjs';

function makeMockBackend(initialCanvas, initialLayout) {
  let canvas = structuredClone(initialCanvas);
  let layout = structuredClone(initialLayout);
  let canvasRev = 1;
  let layoutRev = 1;

  const insertSorted = (list, saved) => {
    const sorted = [...saved].sort((a, b) => a.index - b.index);
    for (const entry of sorted) {
      list.splice(Math.min(entry.index, list.length), 0, structuredClone(entry.item));
    }
  };

  const applyCanvasOp = body => {
    if (body.op === 'deleteGroups') {
      const rootIds = new Set(body.ids);
      const delGroups = new Set(rootIds);
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const g of canvas.groups ?? []) {
          if (g.parent && delGroups.has(g.parent) && !delGroups.has(g.id)) {
            delGroups.add(g.id);
            expanded = true;
          }
        }
      }
      const delPages = new Set((canvas.pages ?? []).filter(p => delGroups.has(p.parent)).map(p => p.id));
      const delScenes = new Set((canvas.scenes ?? []).filter(s => delGroups.has(s.parent) || delPages.has(s.parent)).map(s => s.id));
      canvas.groups = (canvas.groups ?? []).filter(g => !delGroups.has(g.id));
      canvas.pages = (canvas.pages ?? []).filter(p => !delPages.has(p.id));
      canvas.scenes = (canvas.scenes ?? []).filter(s => !delScenes.has(s.id));
      for (const s of canvas.scenes) if (s.variantOf && delScenes.has(s.variantOf)) delete s.variantOf;
      canvas.elements = (canvas.elements ?? []).filter(e => !(e.scene && delGroups.has(e.scene)));
      canvas.links = (canvas.links ?? []).filter(l =>
        !delScenes.has(l.from) && !delScenes.has(l.to) && !delPages.has(l.from) && !delPages.has(l.to) &&
        !delGroups.has(l.from) && !delGroups.has(l.to),
      );
      return;
    }
    if (body.op === 'restoreGroups') {
      insertSorted(canvas.groups, body.groups);
      if (body.pages?.length) insertSorted(canvas.pages, body.pages);
      if (body.scenes?.length) insertSorted(canvas.scenes, body.scenes);
      if (body.links?.length) insertSorted(canvas.links, body.links);
      if (body.variants?.length) {
        for (const v of body.variants) {
          const target = canvas.scenes.find(s => s.id === v.id);
          if (target) target.variantOf = v.variantOf;
        }
      }
      if (body.elements?.length) insertSorted(canvas.elements, body.elements);
      return;
    }
    if (body.op === 'deleteMixed' || body.op === 'deleteScenes') {
      const delScenes = new Set(body.sceneIds ?? body.ids ?? []);
      const delEls = new Set(body.elementIds ?? []);
      if (delScenes.size) {
        canvas.scenes = (canvas.scenes ?? []).filter(s => !delScenes.has(s.id));
        for (const s of canvas.scenes) if (s.variantOf && delScenes.has(s.variantOf)) delete s.variantOf;
        canvas.links = (canvas.links ?? []).filter(l => !delScenes.has(l.from) && !delScenes.has(l.to));
      }
      if (delEls.size) canvas.elements = (canvas.elements ?? []).filter(e => !delEls.has(e.id));
      return;
    }
    if (body.op === 'restoreMixed' || body.op === 'restoreScenes') {
      if (body.scenes?.length) insertSorted(canvas.scenes, body.scenes);
      if (body.links?.length) insertSorted(canvas.links, body.links);
      if (body.variants?.length) {
        for (const v of body.variants) {
          const target = canvas.scenes.find(s => s.id === v.id);
          if (target) target.variantOf = v.variantOf;
        }
      }
      if (body.elements?.length) insertSorted(canvas.elements, body.elements);
      return;
    }
    throw new Error(`Unexpected canvas op: ${body.op}`);
  };

  const patchDocument = async (name, body) => {
    if (name === 'canvas') {
      applyCanvasOp(body);
      canvasRev += 1;
      return { ok: true, status: 200, etag: `c-${canvasRev}`, data: structuredClone(canvas) };
    }
    if (name === 'layout') {
      for (const [id, patch] of Object.entries(body.nodes ?? {})) {
        if (patch === null) delete layout.nodes[id];
        else layout.nodes[id] = { ...layout.nodes[id], ...patch };
      }
      layoutRev += 1;
      return { ok: true, status: 200, etag: `l-${layoutRev}`, data: structuredClone(layout) };
    }
    throw new Error(`Unexpected doc: ${name}`);
  };
  patchDocument.getLatestEtag = name => (name === 'canvas' ? `c-${canvasRev}` : `l-${layoutRev}`);
  patchDocument.withDeferredRefresh = fn => fn();

  return {
    patchDocument,
    getSnapshot: () => ({
      data: { canvas: structuredClone(canvas), layout: structuredClone(layout), devices: {}, etags: { canvas: `c-${canvasRev}`, layout: `l-${layoutRev}` } },
      etags: { canvas: `c-${canvasRev}`, layout: `l-${layoutRev}` },
    }),
    getCanvas: () => canvas,
    getLayout: () => layout,
  };
}

function makeRichCanvas() {
  return {
    canvas: {
      defaults: { device: { w: 200, h: 300 } },
      groups: [
        { id: 'sec-a', title: '分组 A', kind: 'section', nav: false },
        { id: 'sec-b', title: '分组 B', kind: 'section', nav: false },
      ],
      pages: [{ id: 'page-b', title: '子页 B', parent: 'sec-b' }],
      scenes: [
        { id: 'a1', parent: 'sec-a' },
        { id: 'b1', parent: 'page-b' },
        { id: 'free-1' },
        { id: 'surv-1', variantOf: 'free-1' },
      ],
      links: [
        { id: 'l-cross', from: 'a1', to: 'free-1' },
        { id: 'l-free', from: 'free-1', to: 'surv-1' },
      ],
      elements: [
        { id: 'el-in-sec', kind: 'image', scene: 'sec-a', src: 'assets/in-sec.png', naturalWidth: 100, naturalHeight: 100 },
        { id: 'el-free', kind: 'image', src: 'assets/free.png', naturalWidth: 100, naturalHeight: 100 },
      ],
    },
    layout: {
      nodes: {
        'sec-a': { x: 100, y: 100, w: 400, h: 400 },
        a1: { x: 40, y: 60 },
        'sec-b': { x: 700, y: 100, w: 400, h: 400 },
        'page-b': { x: 40, y: 60 },
        b1: { x: 0, y: 0 },
        'free-1': { x: 100, y: 700 },
        'surv-1': { x: 400, y: 700 },
        'el-in-sec': { x: 120, y: 120, w: 100, h: 100 },
        'el-free': { x: 650, y: 700, w: 100, h: 100 },
      },
    },
  };
}

describe('顶层混合批量删除与单步撤销/重做', () => {
  test('[撤销] deleteTopLevel：一次删除 Section + 自由画板 + 自由元素并支持完整单步撤销与重做', async () => {
    const { canvas, layout } = makeRichCanvas();
    const backend = makeMockBackend(canvas, layout);
    const restoredCalls = [];
    const engine = createHistoryEngine({ getSnapshot: backend.getSnapshot });

    const res = await executeDeleteTopLevel({
      data: backend.getSnapshot().data,
      patchDocument: backend.patchDocument,
      groupIds: ['sec-a', 'sec-b'],
      // 故意混入子板 a1 测试防重复删除
      sceneIds: ['a1', 'free-1'],
      elementIds: ['el-in-sec', 'el-free'],
      getLayoutEtag: () => backend.patchDocument.getLatestEtag('layout'),
      order: 1,
    });
    assert.equal(res.ok, true);
    const cmd = createPropertyHistoryCommand({
      entry: res.entry,
      patchDocument: backend.patchDocument,
      onRestore: (ids, _entry, redo) => restoredCalls.push({ ids, redo }),
    });
    // 图片资产 GC 保护同时覆盖分组内级联图片与自由图片
    assert.deepEqual([...cmd.assetSrcs].sort(), ['assets/free.png', 'assets/in-sec.png']);
    engine.push(cmd);

    assert.deepEqual(backend.getCanvas().groups, []);
    assert.deepEqual(backend.getCanvas().pages, []);
    assert.deepEqual(backend.getCanvas().scenes.map(s => s.id), ['surv-1']);
    assert.equal(backend.getCanvas().scenes[0].variantOf, undefined);
    assert.deepEqual(backend.getCanvas().links, []);
    assert.deepEqual(backend.getCanvas().elements, []);
    assert.deepEqual(Object.keys(backend.getLayout().nodes), ['surv-1']);

    // 撤销一次恢复全部对象、跨界连线、变体关联与布局坐标
    const undoRes = await engine.undo();
    assert.equal(undoRes.ok, true);
    assert.deepEqual(backend.getCanvas(), canvas);
    assert.deepEqual(backend.getLayout(), layout);
    assert.deepEqual(restoredSceneIds(res.entry, false), ['sec-a', 'sec-b', 'free-1', 'el-free']);
    assert.deepEqual(restoredCalls.at(-1), { ids: ['sec-a', 'sec-b', 'free-1', 'el-free'], redo: false });

    // 重做一次再次完整删除
    const redoRes = await engine.redo();
    assert.equal(redoRes.ok, true);
    assert.deepEqual(backend.getCanvas().groups, []);
    assert.deepEqual(backend.getCanvas().scenes.map(s => s.id), ['surv-1']);
    assert.deepEqual(backend.getCanvas().elements, []);
    assert.deepEqual(restoredSceneIds(res.entry, true), []);
  });

  test('[撤销] deleteTopLevel：仅多选多个 Section 时单步删除与撤销/重做', async () => {
    const { canvas, layout } = makeRichCanvas();
    const backend = makeMockBackend(canvas, layout);
    const engine = createHistoryEngine({ getSnapshot: backend.getSnapshot });

    const res = await executeDeleteTopLevel({
      data: backend.getSnapshot().data,
      patchDocument: backend.patchDocument,
      groupIds: ['sec-a', 'sec-b'],
      sceneIds: [],
      elementIds: [],
      getLayoutEtag: () => backend.patchDocument.getLatestEtag('layout'),
      order: 2,
    });
    assert.equal(res.ok, true);
    engine.push(createPropertyHistoryCommand({ entry: res.entry, patchDocument: backend.patchDocument }));

    assert.deepEqual(backend.getCanvas().groups, []);
    assert.deepEqual(backend.getCanvas().scenes.map(s => s.id), ['free-1', 'surv-1']);
    assert.deepEqual(backend.getCanvas().elements.map(e => e.id), ['el-free']);

    await engine.undo();
    assert.deepEqual(backend.getCanvas(), canvas);
    assert.deepEqual(backend.getLayout(), layout);
  });

  test('[撤销] deleteTopLevel：撤销前目标被外部重建时识别冲突并跳过', async () => {
    const { canvas, layout } = makeRichCanvas();
    const backend = makeMockBackend(canvas, layout);
    const engine = createHistoryEngine({ getSnapshot: backend.getSnapshot });

    const res = await executeDeleteTopLevel({
      data: backend.getSnapshot().data,
      patchDocument: backend.patchDocument,
      groupIds: ['sec-a'],
      sceneIds: ['free-1'],
      elementIds: ['el-free'],
      order: 3,
    });
    assert.equal(res.ok, true);
    engine.push(createPropertyHistoryCommand({ entry: res.entry, patchDocument: backend.patchDocument }));

    // 外部修改存活节点之外的冲突：把 sec-a 的坐标写回
    backend.getLayout().nodes['sec-a'] = { x: 999, y: 999, w: 400, h: 400 };
    const undoRes = await engine.undo();
    assert.equal(undoRes.ok, false);
    assert.equal(undoRes.reason, 'conflict');
    assert.equal(undoRes.popped, true);
  });

  test('[撤销] deleteTopLevel：混选删除含主画板 B1 的 Section 与组外变体画板 B2 → 撤销不报 422 且完整复原 variantOf', async () => {
    const canvas = {
      schema: SCHEMA_VERSION,
      groups: [{ id: 'sec-a', title: '分组 A', kind: 'section', nav: false }],
      scenes: [
        { id: 'b1', parent: 'sec-a', title: '主画板 B1', source: { kind: 'placeholder' } },
        { id: 'b2', title: '组外变体 B2', variantOf: 'b1', source: { kind: 'placeholder' } },
      ],
      links: [],
      elements: [],
    };
    const layout = {
      schema: SCHEMA_VERSION,
      nodes: {
        'sec-a': { x: 0, y: 0, w: 500, h: 500 },
        b1: { x: 40, y: 60 },
        b2: { x: 700, y: 60 },
      },
    };
    const backend = makeMockBackend(canvas, layout);
    // 严格校验 restoreScenes 不允许带指向不存在主画板的 variantOf（模拟服务端 422）
    const strictPatch = async (name, body, etag, opts) => {
      if (name === 'canvas' && (body.op === 'restoreScenes' || body.op === 'restoreMixed')) {
        const curIds = new Set(backend.getCanvas().scenes.map(s => s.id));
        const incomingIds = new Set((body.scenes ?? []).map(s => s.item?.id));
        for (const s of body.scenes ?? []) {
          if (s.item?.variantOf && !curIds.has(s.item.variantOf) && !incomingIds.has(s.item.variantOf)) {
            return { ok: false, status: 422, diagnostics: [{ level: 'error', message: 'variantOf 目标不存在' }] };
          }
        }
      }
      return backend.patchDocument(name, body, etag, opts);
    };
    strictPatch.withDeferredRefresh = backend.patchDocument.withDeferredRefresh;
    strictPatch.getLatestEtag = backend.patchDocument.getLatestEtag;

    const engine = createHistoryEngine({ getSnapshot: backend.getSnapshot });
    const res = await executeDeleteTopLevel({
      data: backend.getSnapshot().data,
      patchDocument: strictPatch,
      groupIds: ['sec-a'],
      sceneIds: ['b2'],
      elementIds: [],
      order: 10,
    });
    assert.equal(res.ok, true);
    assert.equal(res.entry.scenes[0].item.variantOf, undefined, 'afterStep1Scenes 应剥离跨组 variantOf');
    assert.deepEqual(res.entry.groupVariants, [{ id: 'b2', variantOf: 'b1' }]);

    engine.push(createPropertyHistoryCommand({ entry: res.entry, patchDocument: strictPatch }));
    const undoRes = await engine.undo();
    assert.equal(undoRes.ok, true);
    assert.equal(backend.getCanvas().scenes.find(s => s.id === 'b2')?.variantOf, 'b1');

    const redoRes = await engine.redo();
    assert.equal(redoRes.ok, true);
    assert.equal(backend.getCanvas().scenes.length, 0);
  });
});
