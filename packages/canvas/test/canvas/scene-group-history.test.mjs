import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { executeDeleteGroup, executeReorderGroups, planDeleteGroupRestore, planReorderGroupsRestore } from '../../src/canvas/scene-group-history.mjs';
import { collectHistoryProtectedAssetSrcs, findEvictedAssetSrcs } from '../../src/canvas/free-elements-model.mjs';
import { resolveNeighborSceneAfterDelete, shouldShowEmptyScenesGuide } from '../../src/workspace/scene-navigation-model.mjs';
import { computeBranchMetrics, resolveBranchedNavGroups } from '../../src/workspace/branched-menu-geometry.mjs';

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
  assert.equal(metrics.bodyH, 120);
  assert.equal(metrics.r, 10);
  assert.equal(metrics.endX, 32);
  assert.equal(metrics.branches.length, 3);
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
