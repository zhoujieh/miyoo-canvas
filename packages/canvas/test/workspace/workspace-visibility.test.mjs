import assert from 'node:assert/strict';
import test from 'node:test';
import { initialWorkspaceVisibility, workspaceVisibility } from '../../src/workspace/workspace-visibility.mjs';

test('导航按钮只收起导航，快捷键继续同步隐藏和恢复叠层', () => {
  const collapsed = workspaceVisibility(initialWorkspaceVisibility, 'toggle-navigation');
  assert.deepEqual(collapsed, { navigation: false, overlays: true });
  const hidden = workspaceVisibility(collapsed, 'toggle-overlays');
  assert.deepEqual(hidden, { navigation: false, overlays: false });
  assert.deepEqual(workspaceVisibility(hidden, 'pin-navigation'), { navigation: true, overlays: false });
  assert.deepEqual(workspaceVisibility(hidden, 'toggle-overlays'), initialWorkspaceVisibility);
});
