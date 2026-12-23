import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkEntityFields,
  checkLayoutNodes,
  stripFrozenLayoutNodes,
} from '../../src/history/footprint.mjs';

test('[撤销] footprint：checkEntityFields 仅校验受影响字段 → 无关字段变化不误报冲突', () => {
  const scene = { id: 's1', title: '新标题', status: 'done', radius: 12 };
  assert.deepEqual(checkEntityFields(scene, { title: '新标题' }, '画板 s1'), { ok: true });

  const conflict = checkEntityFields(scene, { title: '旧标题' }, '画板 s1');
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.field, 'title');
  assert.match(conflict.message, /画板 s1/);
});

test('[撤销] footprint：frozenLayoutIds 被动固化节点不阻塞撤销且不回删为 null', () => {
  const nodes = {
    'sec-1': { x: 100, y: 200, w: 400, h: 300 },
    'sibling-frozen': { x: 999, y: 888 }, // 后续被外部移动
  };
  const expected = {
    'sec-1': { x: 100, y: 200, w: 400, h: 300 },
    'sibling-frozen': { x: 10, y: 20 },
  };

  const withoutFrozen = checkLayoutNodes(nodes, expected, { label: '分组' });
  assert.equal(withoutFrozen.ok, false);

  const withFrozen = checkLayoutNodes(nodes, expected, {
    frozenLayoutIds: ['sibling-frozen'],
    label: '分组',
  });
  assert.equal(withFrozen.ok, true);

  const stripped = stripFrozenLayoutNodes(
    { 'sec-1': null, 'sibling-frozen': null, 'board-1': { x: 0, y: 0 } },
    ['sibling-frozen'],
  );
  assert.deepEqual(stripped, { 'sec-1': null, 'board-1': { x: 0, y: 0 } });
});
