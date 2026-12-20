import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { executeReorderGroups, planReorderGroupsRestore } from '../../src/canvas/scene-group-history.mjs';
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
