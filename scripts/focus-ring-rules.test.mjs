import assert from 'node:assert/strict';
import test from 'node:test';
import { focusRingViolations } from '../packages/canvas/audit/ui-boundary.mjs';
import { findBareQueryFocusViolations } from './check-code-rules.mjs';

test('[规范] 单一出口：除 ui/shell.css 外禁止任何业务 CSS 声明非 none/0 的 outline', () => {
  assert.ok(focusRingViolations('html[data-input-modality="keyboard"] .foo:focus-visible { outline: 2px solid var(--focus-ring); }', 'ui/agent-presence.css').some(m => m.includes('[单一出口]')));
  assert.equal(focusRingViolations('html[data-input-modality="keyboard"] .foo:focus-visible { outline: 2px solid var(--focus-ring); }', 'ui/shell.css').length, 0);
  assert.equal(focusRingViolations('.ui-board-selection { outline: 1px solid Highlight; }', 'ui/motion/motion.css').length, 0);
});

test('[规范] C1：非键盘门控的 :focus / :focus-visible 可见 outline 被拦截，outline: none 与键盘门控放行', () => {
  assert.ok(focusRingViolations('.foo:focus-visible { outline: 2px solid var(--focus-ring); }', 'ui/shell.css').some(m => m.includes('[C1]')));
  assert.ok(focusRingViolations('.foo:focus { box-shadow: 0 0 0 2px var(--focus-ring); }', 'ui/shell.css').some(m => m.includes('[C1]')));
  assert.equal(focusRingViolations('html[data-input-modality="keyboard"] .foo:focus-visible { outline: 2px solid var(--focus-ring); }', 'ui/shell.css').length, 0);
  assert.equal(focusRingViolations('html[data-a11y="true"] .foo:focus { outline: 2px solid var(--focus-ring); }', 'ui/shell.css').length, 0);
  assert.equal(focusRingViolations('.foo:focus-visible { outline: none !important; }', 'ui/shell.css').length, 0);
});

test('[规范] C2：自带高亮胶囊/选中底色的列表与菜单项禁止声明非 none/0 outline', () => {
  for (const sel of ['.bm-item', '.slash-command-item', '.agent-picker-model-item', '.agent-picker-session-row', '.agent-picker-footer-action', '[role="menuitem"]', '[role="option"]', '[role="treeitem"]']) {
    const hits = focusRingViolations(`html[data-input-modality="keyboard"] ${sel}:focus-visible { outline: 2px solid var(--focus-ring); }`, 'x.css');
    assert.ok(hits.some(msg => msg.includes('[C2]')), `应拦截 ${sel}`);
    const clean = focusRingViolations(`html[data-input-modality="keyboard"] ${sel}:focus-visible { outline: none; }`, 'x.css');
    assert.equal(clean.length, 0, `应放行 ${sel} outline: none`);
  }
});

test('[规范] J1：禁止 querySelector(...).focus() 使用裸标签或逗号回退到裸标签', () => {
  assert.equal(findBareQueryFocusViolations(`row?.querySelector?.('button.bm-item-label, button')?.focus?.();`, 'a.jsx').length, 1);
  assert.equal(findBareQueryFocusViolations(`el.querySelector('button').focus();`, 'a.jsx').length, 1);
  assert.equal(findBareQueryFocusViolations(`row?.querySelector?.('button.bm-item')?.focus?.({ preventScroll: true });`, 'a.jsx').length, 0);
  assert.equal(findBareQueryFocusViolations(`el.querySelector('[role="treeitem"]').focus();`, 'a.jsx').length, 0);
});
