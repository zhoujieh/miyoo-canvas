import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import {
  executeDeleteCategory,
  executeDeleteGroup,
  executeMoveSceneToCategory,
  executeRenameCategory,
  executeReorderGroups,
  planDeleteCategoryRestore,
  planDeleteGroupRestore,
  planMoveSceneToCategoryRestore,
  planRenameCategoryRestore,
  planReorderGroupsRestore,
} from '../../src/canvas/scene-group-history.mjs';
import { restoredSectionIds } from '../../src/canvas/section-history.mjs';
import { collectHistoryProtectedAssetSrcs, findEvictedAssetSrcs } from '../../src/canvas/free-elements-model.mjs';
import {
  nextCategoryTitle,
  resolveNeighborSceneAfterDelete,
  resolveNewScenePlacement,
  shouldShowEmptyScenesGuide,
} from '../../src/workspace/scene-navigation-model.mjs';
import { createSceneModel } from '../../src/workspace/scene-model.mjs';
import {
  applyDraftSceneMove,
  computeBranchMetrics,
  moveCategoryBlock,
  planCrossCategoryMove,
  planDraftCommit,
  resolveBranchedNavGroups,
  resolveCategoryRenamePlan,
} from '../../src/workspace/branched-menu-geometry.mjs';

test('[持久化] scene-group-history：reorderGroups 提交与撤销重做基线校验（#160）', async () => {
  const calls = [];
  const data = {
    canvas: {
      schema: SCHEMA_VERSION,
      groups: [
        { id: 'scene-a', title: 'A', kind: 'free', nav: true },
        { id: 'sub-sec', title: 'S', kind: 'section', nav: false, parent: 'scene-a' },
        { id: 'scene-b', title: 'B', kind: 'free', nav: true },
        { id: 'scene-c', title: 'C', kind: 'free', nav: true },
      ],
      scenes: [],
    },
    etags: { canvas: 'e1' },
  };
  const patchDocument = async (doc, body, etag) => {
    calls.push({ doc, body, etag });
    return { ok: true, etag: 'e2' };
  };

  const invalid = await executeReorderGroups({ data, patchDocument, ids: ['scene-a', 'scene-a'], order: 1 });
  assert.equal(invalid.ok, false);
  assert.equal(calls.length, 0);

  const ok = await executeReorderGroups({ data, patchDocument, ids: ['scene-c', 'scene-a', 'scene-b'], order: 2 });
  assert.equal(ok.ok, true);
  assert.deepEqual(calls[0].body, { op: 'reorderGroups', ids: ['scene-c', 'scene-a', 'scene-b'] });
  assert.deepEqual(ok.entry.beforeIds, ['scene-a', 'sub-sec', 'scene-b', 'scene-c']);
  assert.deepEqual(ok.entry.afterIds, ['scene-c', 'sub-sec', 'scene-a', 'scene-b']);

  const afterData = {
    canvas: { groups: ok.entry.afterIds.map(id => ({ id })) },
  };
  const undoPlan = planReorderGroupsRestore(ok.entry, afterData, false);
  assert.equal(undoPlan.ok, true);
  assert.deepEqual(undoPlan.canvasBody, { op: 'reorderGroups', ids: ok.entry.beforeIds });

  const redoPlan = planReorderGroupsRestore(ok.entry, data, true);
  assert.equal(redoPlan.ok, true);
  assert.deepEqual(redoPlan.canvasBody, { op: 'reorderGroups', ids: ok.entry.afterIds });

  const stalePlan = planReorderGroupsRestore(ok.entry, { canvas: { groups: [{ id: 'scene-a' }] } }, false);
  assert.deepEqual(stalePlan, { ok: false, reason: 'stale' });
});

test('[业务] branched-menu-geometry：SVG 圆角分支路径与默认分组映射（#160）', () => {
  const metrics = computeBranchMetrics({ count: 3 });
  assert.equal(metrics.bodyH, 108);
  assert.equal(metrics.r, 10);
  assert.equal(metrics.endX, 32);
  assert.equal(metrics.branches.length, 3);
  assert.equal(metrics.branches[0].y, 18);
  assert.equal(metrics.branches[1].y, 54);
  assert.equal(metrics.branches[2].y, 90);
  assert.match(metrics.trunkPath, /^M 14 0 V /);
  assert.match(metrics.branches[0].branchPath, /A 10 10 0 0 0 24 /);
  assert.ok(metrics.branches[2].length > metrics.branches[0].length);

  const grouped = resolveBranchedNavGroups([{ id: 'flat', title: null, flat: true, items: [{ id: 'a' }] }]);
  assert.equal(grouped[0].title, '场景');
  const named = resolveBranchedNavGroups([
    { id: 'flow', title: '流程', items: [{ id: 'a' }] },
    { id: 'state', title: '状态', items: [{ id: 'b' }] },
  ]);
  assert.deepEqual(named.map(g => g.title), ['流程', '状态']);
});

test('[业务] scene-navigation-model：删场景后按当前顺序就近切到相邻场景（#170）', () => {
  const entries = [
    { id: 's-first', title: '一' },
    { id: 's-mid', title: '二' },
    { id: 's-last', title: '三' },
  ];
  assert.equal(resolveNeighborSceneAfterDelete(entries, 's-first')?.id, 's-mid');
  assert.equal(resolveNeighborSceneAfterDelete(entries, 's-mid')?.id, 's-last');
  assert.equal(resolveNeighborSceneAfterDelete(entries, 's-last')?.id, 's-mid');
  assert.equal(resolveNeighborSceneAfterDelete([entries[0]], 's-first'), null);
});

test('[撤销] deleteGroup：级联快照子 Section、画板、自由元素与图片延后清理（#170）', async () => {
  const imgEl = { id: 'el-img', kind: 'image', scene: 'scene-a', src: 'assets/pasted-scene-a.png' };
  const txtEl = { id: 'el-txt', kind: 'text', scene: 'sub-sec', text: '子区块便签' };
  const otherEl = { id: 'el-other', kind: 'text', scene: 'scene-b', text: '保留便签' };
  const data = {
    canvas: {
      schema: SCHEMA_VERSION,
      groups: [
        { id: 'scene-a', title: '场景 A', kind: 'free', nav: true },
        { id: 'sub-sec', title: '子区块', kind: 'section', nav: false, parent: 'scene-a' },
        { id: 'scene-b', title: '场景 B', kind: 'free', nav: true },
      ],
      pages: [{ id: 'pg-a', parent: 'scene-a', title: '页面 A' }],
      scenes: [
        { id: 'b-a', parent: 'sub-sec', title: '板 A', source: { kind: 'placeholder' } },
      ],
      links: [{ id: 'lk-a', from: 'b-a', to: 'b-a', kind: 'navigate' }],
      elements: [imgEl, txtEl, otherEl],
    },
    layout: {
      schema: SCHEMA_VERSION,
      nodes: {
        'scene-a': { x: 0, y: 0, w: 600, h: 400 },
        'sub-sec': { x: 20, y: 20, w: 300, h: 300 },
        'pg-a': { x: 10, y: 10 },
        'b-a': { x: 40, y: 40 },
        'el-img': { x: 100, y: 100, w: 200, h: 120 },
        'el-txt': { x: 120, y: 240, w: 120, h: 40 },
        'el-other': { x: 500, y: 500, w: 100, h: 40 },
      },
    },
    etags: { canvas: 'c1', layout: 'l1' },
  };
  const calls = [];
  const patchDocument = async (doc, body) => {
    calls.push({ doc, body });
    return { ok: true, etag: doc === 'canvas' ? 'c2' : 'l2' };
  };

  const res = await executeDeleteGroup({ data, patchDocument, id: 'scene-a', getLayoutEtag: () => 'l1', order: 1 });
  assert.equal(res.ok, true);
  assert.deepEqual(res.entry.subGroups.map(s => s.item.id), ['sub-sec']);
  assert.deepEqual(res.entry.elements.map(e => e.item.id), ['el-img', 'el-txt']);
  assert.equal(res.entry.layout.before['el-img'].w, 200);
  assert.equal(res.entry.layout.after['el-img'], null);
  assert.equal(res.entry.layout.after['sub-sec'], null);
  assert.equal(res.entry.layout.before['el-other'], undefined);

  // 撤销栈保留 deleteGroup 时，图片资产受保护不提前清理；出栈淘汰后才返回可清理路径
  const protectedSrcs = collectHistoryProtectedAssetSrcs({ past: [res.entry], future: [] });
  assert.deepEqual([...protectedSrcs], ['assets/pasted-scene-a.png']);
  assert.deepEqual(findEvictedAssetSrcs({ past: [res.entry], future: [] }, { past: [], future: [] }, [otherEl]), ['assets/pasted-scene-a.png']);

  const afterDeleteData = {
    canvas: { groups: [{ id: 'scene-b', title: '场景 B', kind: 'free', nav: true }], pages: [], scenes: [], links: [], elements: [otherEl] },
    layout: { nodes: { 'el-other': { x: 500, y: 500, w: 100, h: 40 } } },
  };
  const undoPlan = planDeleteGroupRestore(res.entry, afterDeleteData, false, res.entry.layout.before);
  assert.equal(undoPlan.ok, true);
  assert.equal(undoPlan.canvasBody.op, 'restoreGroup');
  assert.deepEqual(undoPlan.canvasBody.subGroups.map(s => s.item.id), ['sub-sec']);
  assert.deepEqual(undoPlan.canvasBody.elements.map(e => e.item.id), ['el-img', 'el-txt']);
});

test('[业务] shouldShowEmptyScenesGuide：无导航场景但含未分组画板/Section/自由元素时不显示全屏引导（#170）', () => {
  const emptyModel = { boards: new Map(), sections: new Map(), elements: new Map() };
  assert.equal(shouldShowEmptyScenesGuide([], emptyModel), true);
  assert.equal(shouldShowEmptyScenesGuide([{ id: 's1', title: '场景 1' }], emptyModel), false);
  assert.equal(shouldShowEmptyScenesGuide([], { ...emptyModel, boards: new Map([['b1', {}]]) }), false);
  assert.equal(shouldShowEmptyScenesGuide([], { ...emptyModel, sections: new Map([['sec-1', {}]]) }), false);
  assert.equal(shouldShowEmptyScenesGuide([], { ...emptyModel, elements: new Map([['el-1', {}]]) }), false);
});

test('[撤销] category 管理：重命名默认组/显式组、整组排序与整组级联删除恢复（#160）', async () => {
  const imgA = { id: 'el-img-a', kind: 'image', scene: 'scene-a', src: 'assets/pasted-cat-a.png' };
  const elC = { id: 'el-c', kind: 'text', scene: 'scene-c', text: '保留' };
  const data = {
    canvas: {
      schema: SCHEMA_VERSION,
      groups: [
        { id: 'scene-a', title: 'A', kind: 'free', nav: true },
        { id: 'scene-b', title: 'B', kind: 'free', nav: true },
        { id: 'sub-sec', title: 'S', kind: 'section', nav: false, parent: 'scene-a' },
        { id: 'scene-c', title: 'C', kind: 'free', nav: true, category: '管理' },
      ],
      pages: [],
      scenes: [{ id: 'b-a', parent: 'sub-sec', title: '板 A', source: { kind: 'placeholder' } }],
      links: [],
      elements: [imgA, elC],
    },
    layout: {
      schema: SCHEMA_VERSION,
      nodes: {
        'scene-a': { x: 0, y: 0, w: 400, h: 300 },
        'sub-sec': { x: 10, y: 10, w: 200, h: 200 },
        'b-a': { x: 20, y: 20 },
        'el-img-a': { x: 50, y: 50, w: 100, h: 80 },
      },
    },
    etags: { canvas: 'e1', layout: 'l1' },
  };
  const calls = [];
  const patchDocument = async (doc, body) => {
    calls.push({ doc, body });
    return { ok: true, etag: doc === 'canvas' ? 'e2' : 'l2' };
  };

  // 1) 重命名默认虚拟组「场景」->「核心流程」，并校验单一显式 category 不回退为「场景」
  const planRename = resolveCategoryRenamePlan([{ id: 'scene-a' }, { id: 'scene-b' }], ' 核心流程 ', '场景');
  assert.equal(planRename.commit, true);
  assert.deepEqual(planRename.items, [{ id: 'scene-a', category: '核心流程' }, { id: 'scene-b', category: '核心流程' }]);
  const renameRes = await executeRenameCategory({ data, patchDocument, items: planRename.items, order: 1 });
  assert.equal(renameRes.ok, true);
  assert.deepEqual(renameRes.entry.beforeItems, [{ id: 'scene-a', category: null }, { id: 'scene-b', category: null }]);
  const renamedCanvas = {
    ...data.canvas,
    groups: data.canvas.groups.map(g => (g.id === 'scene-a' || g.id === 'scene-b' ? { ...g, category: '核心流程' } : g)),
  };
  const undoRename = planRenameCategoryRestore(renameRes.entry, { canvas: renamedCanvas }, false);
  assert.equal(undoRename.ok, true);
  assert.deepEqual(undoRename.canvasBody, { op: 'updateGroupsCategory', items: [{ id: 'scene-a', category: null }, { id: 'scene-b', category: null }] });

  const singleExplicit = createSceneModel({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'scene-a', title: 'A', kind: 'free', nav: true, category: '核心流程' }],
    scenes: [],
  }, { schema: SCHEMA_VERSION, nodes: {} }, {});
  assert.equal(singleExplicit.navigation[0].title, '核心流程');

  // 2) 整组排序保持组内顺序不变，且 createSceneModel 按 groups[] 真实顺序输出分组
  const navGroups = [
    { id: 'uncategorized', items: [{ id: 'scene-a' }, { id: 'scene-b' }] },
    { id: 'category:管理', items: [{ id: 'scene-c' }] },
  ];
  assert.deepEqual(moveCategoryBlock(navGroups, 'category:管理', 'uncategorized', 'before'), ['scene-c', 'scene-a', 'scene-b']);
  const reorderedModel = createSceneModel({
    schema: SCHEMA_VERSION,
    groups: [
      { id: 'scene-c', title: 'C', kind: 'free', nav: true, category: '管理' },
      { id: 'scene-a', title: 'A', kind: 'free', nav: true },
      { id: 'scene-b', title: 'B', kind: 'free', nav: true },
    ],
    scenes: [],
  }, { schema: SCHEMA_VERSION, nodes: {} }, {});
  assert.deepEqual(reorderedModel.navigation.map(g => g.id), ['category:管理', 'uncategorized']);

  // 3) 整组删除：原子级联子 Section/画板/自由图片，撤销栈期间保护资产，出栈后可清理，⌘Z 恢复并记录 activeSceneId
  const delRes = await executeDeleteCategory({
    data, patchDocument, ids: ['scene-a', 'scene-b'], activeSceneId: 'scene-b', getLayoutEtag: () => 'l1', order: 2,
  });
  assert.equal(delRes.ok, true);
  assert.equal(delRes.entry.activeSceneId, 'scene-b');
  assert.deepEqual(delRes.entry.groups.map(g => g.item.id), ['scene-a', 'scene-b', 'sub-sec']);
  assert.deepEqual([...collectHistoryProtectedAssetSrcs({ past: [delRes.entry], future: [] })], ['assets/pasted-cat-a.png']);
  assert.deepEqual(findEvictedAssetSrcs({ past: [delRes.entry], future: [] }, { past: [], future: [] }, [elC]), ['assets/pasted-cat-a.png']);

  const afterDel = {
    canvas: { groups: [{ id: 'scene-c', title: 'C', kind: 'free', nav: true, category: '管理' }], pages: [], scenes: [], links: [], elements: [elC] },
    layout: { nodes: {} },
  };
  const undoDel = planDeleteCategoryRestore(delRes.entry, afterDel, false, delRes.entry.layout.before);
  assert.equal(undoDel.ok, true);
  assert.equal(undoDel.canvasBody.op, 'restoreGroups');
  assert.equal(undoDel.canvasBody.groups.length, 3);
  assert.equal(undoDel.canvasBody.elements.length, 1);

  // 全删空场景时 shouldShowEmptyScenesGuide 为 true
  assert.equal(shouldShowEmptyScenesGuide([], { boards: new Map(), sections: new Map(), elements: new Map() }), true);
  // P2：deleteCategory 撤销恢复 ≥2 场景时不返回选中 ID（避免误开 inspectorOpen）
  assert.deepEqual(restoredSectionIds(delRes.entry, false), []);
});

test('[撤销] 跨分组拖拽、新建归属当前分组与新建分组命名（#160）', async () => {
  const nav = [
    { id: 'category:前台', title: '前台', items: [{ id: 's1' }, { id: 's2' }] },
    { id: 'category:新分组', title: '新分组', items: [{ id: 's3' }] },
    { id: 'uncategorized', title: null, items: [{ id: 's4' }] },
  ];
  assert.equal(nextCategoryTitle(nav), '新分组 2');
  const allGroups = [
    { id: 's1', title: '1', category: '前台' },
    { id: 's2', title: '2', category: '前台' },
    { id: 's3', title: '3', category: '新分组' },
    { id: 's4', title: '4' },
  ];
  assert.deepEqual(resolveNewScenePlacement(nav, allGroups, 's1'), { category: '前台', kind: 'free', index: 2 });
  assert.deepEqual(resolveNewScenePlacement(nav, allGroups, 's4'), { category: null, kind: 'free', index: 4 });
  const kindNav = [
    { id: 'flow', title: '用户使用场景', items: [{ id: 'f1' }, { id: 'f2' }] },
    { id: 'state', title: '交互状态展示', items: [{ id: 'st1' }] },
    { id: 'category:定制', title: '定制', items: [{ id: 'c1' }] },
    { id: 'uncategorized', title: null, items: [{ id: 'u1' }] },
  ];
  const kindGroups = [
    { id: 'f1', title: '购物主流程', kind: 'flow' },
    { id: 'f2', title: '订单管理', kind: 'flow' },
    { id: 'st1', title: '错误态验收', kind: 'state' },
    { id: 'c1', title: '自定义场景', kind: 'free', category: '定制' },
    { id: 'u1', title: '未分类场景', kind: 'free' },
  ];
  assert.deepEqual(resolveNewScenePlacement(kindNav, kindGroups, 'f1'), { category: null, kind: 'flow', index: 2 });
  assert.deepEqual(resolveNewScenePlacement(kindNav, kindGroups, 'st1'), { category: null, kind: 'state', index: 3 });
  assert.deepEqual(resolveNewScenePlacement(kindNav, kindGroups, 'c1'), { category: '定制', kind: 'free', index: 4 });
  assert.deepEqual(resolveNewScenePlacement(kindNav, kindGroups, 'u1'), { category: null, kind: 'free', index: 5 });
  assert.deepEqual(resolveNewScenePlacement([], [], ':overview'), { category: null, kind: 'free', index: 0 });
  const mergedModel = createSceneModel({
    schema: SCHEMA_VERSION,
    groups: [
      { id: 'f1', title: '购物主流程', kind: 'flow', nav: true },
      { id: 'f2', title: '订单管理', kind: 'flow', nav: true, category: '交互状态展示' },
      { id: 'st1', title: '异常与边界', kind: 'state', nav: true },
    ],
    scenes: [],
  }, { schema: SCHEMA_VERSION, nodes: {} }, {});
  assert.deepEqual(mergedModel.navigation.map(g => ({ id: g.id, ids: g.items.map(i => i.id) })), [
    { id: 'flow', ids: ['f1'] },
    { id: 'state', ids: ['f2', 'st1'] },
  ], '拖入内置分类交互状态展示后应合并进同一分组而非产生重复分组');

  // 实时 draftGroups 多容器预览重排与单次提交计划（防乒乓 & 留空壳）
  const draftInit = [
    { id: 'flow', title: '用户使用场景', items: [{ id: 'f1' }, { id: 'f2' }] },
    { id: 'state', title: '交互状态展示', items: [{ id: 'st1' }] },
  ];
  assert.equal(applyDraftSceneMove(draftInit, 'f1', 'f1', 'scene'), draftInit);
  assert.equal(applyDraftSceneMove(draftInit, 'f1', 'flow', 'category'), draftInit);
  const sameMoved = applyDraftSceneMove(draftInit, 'f1', 'f2', 'scene');
  assert.deepEqual(sameMoved.map(g => g.items.map(i => i.id)), [['f2', 'f1'], ['st1']]);
  assert.deepEqual(planDraftCommit(draftInit, sameMoved, 'f1'), { kind: 'same', ids: ['f2', 'f1'] });
  const crossCat = applyDraftSceneMove(draftInit, 'st1', 'flow', 'category');
  assert.deepEqual(crossCat.map(g => g.items.map(i => i.id)), [['f1', 'f2', 'st1'], []], '源组拖空暂留空壳防乒乓');
  assert.deepEqual(planDraftCommit(draftInit, crossCat, 'st1'), {
    kind: 'cross',
    plan: { id: 'st1', category: '用户使用场景', ids: ['f1', 'f2', 'st1'] },
  });
  const crossScene = applyDraftSceneMove(draftInit, 'f2', 'st1', 'scene', false);
  assert.deepEqual(crossScene.map(g => g.items.map(i => i.id)), [['f1'], ['f2', 'st1']]);
  assert.deepEqual(planDraftCommit(draftInit, draftInit, 'f1'), { kind: 'none' });

  // 跨分组拖到目标分组标题末尾 & 拖到目标分组指定场景后
  const toCatEnd = planCrossCategoryMove(nav, 's1', 'category:新分组', 'category');
  assert.deepEqual(toCatEnd, { id: 's1', category: '新分组', ids: ['s2', 's3', 's1', 's4'] });
  const toUncat = planCrossCategoryMove(nav, 's2', 's4', 'scene', 'after');
  assert.deepEqual(toUncat, { id: 's2', category: null, ids: ['s1', 's3', 's4', 's2'] });
  assert.equal(planCrossCategoryMove(nav, 's1', 's2', 'scene', 'after'), null);

  const data = { canvas: { schema: SCHEMA_VERSION, groups: allGroups }, etags: { canvas: 'e1' } };
  const patchDocument = async () => ({ ok: true, etag: 'e2' });
  const moved = await executeMoveSceneToCategory({ data, patchDocument, ...toCatEnd, order: 1 });
  assert.equal(moved.ok, true);
  assert.equal(moved.entry.beforeCategory, '前台');
  assert.equal(moved.entry.afterCategory, '新分组');

  const afterData = {
    canvas: {
      groups: toCatEnd.ids.map(id => {
        const item = allGroups.find(g => g.id === id);
        return id === 's1' ? { ...item, category: '新分组' } : item;
      }),
    },
  };
  const undoPlan = planMoveSceneToCategoryRestore(moved.entry, afterData, false);
  assert.equal(undoPlan.ok, true);
  assert.deepEqual(undoPlan.canvasBody, {
    op: 'moveSceneToCategory', id: 's1', category: '前台', ids: ['s1', 's2', 's3', 's4'],
  });
});
