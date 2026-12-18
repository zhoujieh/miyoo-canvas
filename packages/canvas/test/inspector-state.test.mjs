import assert from 'node:assert/strict';
import test from 'node:test';
import {
  closeInspectorState,
  initialInspectorState,
  inspectBoardInspectorState,
  selectBoardInspectorState,
  togglePinInspectorState,
} from '../src/workspace/inspector-state.mjs';

test('默认未固定时：选中画板不自动打开，点击入口打开，再点/切选/点空白/点关闭均收起', () => {
  let state = initialInspectorState({ pinned: false, hasBoard: true });
  assert.deepEqual(state, { pinned: false, open: false, showingBoard: false });

  // 选中画板不自动打开
  state = selectBoardInspectorState(state, { id: 'b1', mode: 'preview', user: true });
  assert.equal(state.open, false);

  // 点击入口图标打开
  state = inspectBoardInspectorState(state, { id: 'b1', prevSelected: 'b1' });
  assert.deepEqual(state, { pinned: false, open: true, showingBoard: true });

  // 再点同一画板入口收起
  state = inspectBoardInspectorState(state, { id: 'b1', prevSelected: 'b1' });
  assert.equal(state.open, false);

  // 重新打开后，切选其他画板或点空白处均收起
  state = inspectBoardInspectorState(state, { id: 'b1', prevSelected: 'b1' });
  assert.equal(state.open, true);
  state = selectBoardInspectorState(state, { id: 'b2', mode: 'preview', user: true });
  assert.equal(state.open, false);

  state = inspectBoardInspectorState(state, { id: 'b2', prevSelected: 'b2' });
  assert.equal(state.open, true);
  state = selectBoardInspectorState(state, { id: null, mode: 'preview', user: true });
  assert.equal(state.open, false);
});

test('已固定时：切换画板保持打开，点空白暂时隐藏，下次选中任意画板自动展开，点×或取消固定重置', () => {
  let state = initialInspectorState({ pinned: true, hasBoard: true });
  assert.deepEqual(state, { pinned: true, open: true, showingBoard: true });

  // 切换画板保持打开
  state = selectBoardInspectorState(state, { id: 'b2', mode: 'preview', user: true });
  assert.deepEqual(state, { pinned: true, open: true, showingBoard: true });

  // 点空白取消选中时暂时隐藏，保留 pinned 状态
  state = selectBoardInspectorState(state, { id: null, mode: 'preview', user: true });
  assert.deepEqual(state, { pinned: true, open: false, showingBoard: false });

  // 下次选中任意画板自动展开
  state = selectBoardInspectorState(state, { id: 'b3', mode: 'preview', user: true });
  assert.deepEqual(state, { pinned: true, open: true, showingBoard: true });

  // 点右上角 × 取消固定并关闭
  state = closeInspectorState();
  assert.deepEqual(state, { pinned: false, open: false, showingBoard: false });

  // 再次固定后点击钉住按钮可取消固定
  state = togglePinInspectorState({ pinned: false, open: true, showingBoard: true });
  assert.equal(state.pinned, true);
  state = togglePinInspectorState(state);
  assert.equal(state.pinned, false);
});

test('双击标题传入 keepOpen 时：面板已打开保持打开，不因 toggle 误关', () => {
  let state = inspectBoardInspectorState(
    { pinned: false, open: false, showingBoard: false },
    { id: 'b1', prevSelected: 'b1', keepOpen: true },
  );
  assert.deepEqual(state, { pinned: false, open: true, showingBoard: true });

  state = inspectBoardInspectorState(state, { id: 'b1', prevSelected: 'b1', keepOpen: true });
  assert.deepEqual(state, { pinned: false, open: true, showingBoard: true });
});
