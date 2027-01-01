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
} from '../../src/canvas/section-history.mjs';
import { SECTION_PADDING, SECTION_TOP_INSET } from '../../src/canvas/section-model.mjs';
import { executePropertyCommit, executePropertyRestore } from '../../src/canvas/property-history.mjs';
import { createSceneModel } from '../../src/workspace/scene-model.mjs';
import { createDeferredRefreshController } from '../../src/canvas/deferred-refresh.mjs';
import { applyGroupOp, GROUP_OPS } from '../../../server/src/domains/changes/edits-groups.mjs';
import { resolveLatestEtag } from '../../src/canvas/dual-write.mjs';
import { validate } from '../../../schema/src/index.mjs';
import { createHarness } from '../helpers/section-history-harness.mjs';

test('[持久化] P1-1 回归：场景内建/删/解散分组触达顶层容器时，同步固化其余未落盘顶层场景与未分组画板且 ⌘Z 完全还原', async () => {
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

  // ⌘Z 撤销：被动固化节点记入 frozenLayoutIds 不回删为 null，主分组撤销且 0px 位移
  const undoRes = await executePropertyRestore({
    entry: addRes.entry,
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    redo: false,
  });
  assert.equal(undoRes.ok, true);
  assert.ok(harness.state.data.layout.nodes['sc-first']);
  assert.ok(harness.state.data.layout.nodes['sc-second']);
  assert.deepEqual(harness.state.data.layout.nodes['top-free'], beforeWorld['top-free']);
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

test('[撤销] P1-3 回归：reparentScenes 持久化维护 x-origin-parents（拖出再拖回不回窜、拖入刷新仍回原页面、解散撤销再解散仍回原页面、写盘失败完整回滚）', async () => {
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

test('[持久化] P2-2 回归：resolveLatestEtag 优先取 patchDocument.getLatestEtag(name)，避免 deferredRefresh 窗口内多余 409', async () => {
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
