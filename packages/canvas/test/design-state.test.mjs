import assert from 'node:assert/strict';
import test from 'node:test';
import { canvasDensity, changedFields, createPanelState, defaultInspectorGroups } from '../src/ui/panel-state.mjs';
import { distributeLabels, roundedEdgePath, routeEdge } from '../src/edge-routing.mjs';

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

test('连线用可避让的直角路径，在转折处生成圆角', () => {
  const source = { id: 'a', x: 0, y: 0, w: 120, h: 100 };
  const obstacle = { id: 'b', x: 210, y: -20, w: 120, h: 120 };
  const target = { id: 'c', x: 430, y: 0, w: 120, h: 100 };
  const boards = [source, obstacle, target];
  const route = routeEdge(source, target, boards);
  assert.deepEqual(route.crossing, []);
  assert.match(roundedEdgePath(route.points), / Q /);
  const labels = distributeLabels([{ id: 'a-c', route, label: '确认' }], boards, 0.8);
  assert.ok(labels.has('a-c'));
});
