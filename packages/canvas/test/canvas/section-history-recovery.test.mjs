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

test('[持久化] 写前按需固化（R1/R4/R5/R7/R10）：未落盘场景建/解散分组固化父场景与兄弟，⌘Z/⌘⇧Z 零位移闭环', async () => {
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

  // 撤销 ⌘Z：被动固化节点记入 frozenLayoutIds 不回删为 null，全部画板 0px 位移
  const undoAdd = await executePropertyRestore({
    entry: addRes.entry,
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    redo: false,
  });
  assert.equal(undoAdd.ok, true);
  assert.deepEqual(harness.state.data.layout.nodes['sc-unplaced'], { x: 0, y: 0 });
  assert.deepEqual(harness.state.data.layout.nodes.m1, beforeWorld.m1);
  assert.deepEqual(harness.state.data.layout.nodes.m4, beforeWorld.m4);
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

test('[撤销] 解散分组回到原归属（✅6 / R13）：挂在 page 下的画板成组后跨刷新解散回到原 page，坐标 0px 偏移且支持撤销重做', async () => {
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

test('[撤销] 两步写盘失败兜底（✅7）：layout 409 自动拉取最新 etag 重试，重试失败/断网回滚全部 4 条分组路径与撤销路径', async () => {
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

test('[鉴权] P0-1 回归：页面下 auth / reset-password / user-session 画板成组写入对象数组 x-origin-parents，通过真实 validate 零错误', async () => {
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
