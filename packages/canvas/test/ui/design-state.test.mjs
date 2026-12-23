import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  BOARD_TITLE_HIDE_ZOOM,
  canvasDensity,
  changedFields,
  createPanelState,
  defaultInspectorGroups,
  shouldHideBoardTitles,
} from '../../src/ui/panel-state.mjs';

test('密度在 60% 和 150% 边界切换', () => {
  assert.deepEqual([0.35, 0.599, 0.6, 1.5, 1.501].map(canvasDensity),
    ['overview', 'overview', 'working', 'working', 'detail']);
});

test('画板标题与连接线在缩放低于 25% 时隐藏，Section 标题不受影响', () => {
  assert.equal(BOARD_TITLE_HIDE_ZOOM, 0.25);
  assert.deepEqual(
    [0.1, 0.249, 0.25, 0.251, 1, Number.NaN, undefined].map(shouldHideBoardTitles),
    [true, true, false, false, false, false, false],
  );
  const workspaceCss = readFileSync(new URL('../../src/workspace.css', import.meta.url), 'utf8');
  assert.match(
    workspaceCss,
    /\.canvas-plane\[data-board-titles-hidden\]\s+\.board-heading,\s*\.canvas-plane\[data-board-titles-hidden\]\s+\.board-title-actions,\s*\.canvas-plane\[data-board-titles-hidden\]\s+\.react-flow__edges,\s*\.canvas-plane\[data-board-titles-hidden\]\s+\.flow-link-leads\s*\{\s*display:\s*none;\s*\}/,
  );
  assert.doesNotMatch(workspaceCss, /\[data-board-titles-hidden\][^{]*\.section-heading/);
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
