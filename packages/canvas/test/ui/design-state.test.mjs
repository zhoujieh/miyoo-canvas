import assert from 'node:assert/strict';
import test from 'node:test';
import { canvasDensity, changedFields, createPanelState, defaultInspectorGroups } from '../../src/ui/panel-state.mjs';

test('密度在 60% 和 150% 边界切换', () => {
  assert.deepEqual([0.35, 0.599, 0.6, 1.5, 1.501].map(canvasDensity),
    ['overview', 'overview', 'working', 'working', 'detail']);
});

test('折叠状态按键独立保存，坏数据沿用默认值', () => {
  const data = new Map([['bad', '{']]);
  const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
  assert.deepEqual(createPanelState(storage, 'bad', defaultInspectorGroups).initial, defaultInspectorGroups);
  createPanelState(storage, 'inspector').save(['位置']);
  createPanelState(storage, 'scene').save(['flow']);
  assert.deepEqual(createPanelState(storage, 'inspector').initial, ['位置']);
  assert.deepEqual(createPanelState(storage, 'scene').initial, ['flow']);
});

test('字段改动去重且只计入实际分组', () => {
  assert.deepEqual([...changedFields([{ prop: 'width' }, { prop: 'color' }, { prop: 'width' }, { prop: 'opacity' }],
    { width: '宽度', opacity: '不透明度' })], ['width', 'opacity']);
});
