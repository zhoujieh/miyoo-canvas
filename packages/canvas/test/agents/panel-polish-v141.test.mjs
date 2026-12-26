import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  handleSessionListKeyDown,
  resolveNextListIndex,
  scrollListActiveItemIntoView,
  shouldJumpHighlightPill,
} from '../../src/agents/agent-launch-model.mjs';

test('[业务] 边缘滚动与首尾回绕防抖：shouldJumpHighlightPill 与 scrollListActiveItemIntoView', () => {
  // 首次定位或 reduced-motion → 直接 jump
  assert.equal(shouldJumpHighlightPill({ prevIndex: null, nextIndex: 0, prevTop: null, nextTop: 10 }), true);
  assert.equal(shouldJumpHighlightPill({ prevIndex: 0, nextIndex: 1, prevTop: 10, nextTop: 44, reduced: true }), true);

  // 可视区内相邻移动且未滚动 → 允许平滑滑动
  assert.equal(shouldJumpHighlightPill({ prevIndex: 0, nextIndex: 1, prevTop: 10, nextTop: 44, prevScrollTop: 0, nextScrollTop: 0 }), false);
  assert.equal(shouldJumpHighlightPill({ prevIndex: 2, nextIndex: 1, prevTop: 78, nextTop: 44, prevScrollTop: 0, nextScrollTop: 0 }), false);

  // 边缘触发滚动（scrollTop 变化 > 0.5）→ 跳过位移动画直接 jump，根治抖动
  assert.equal(shouldJumpHighlightPill({ prevIndex: 4, nextIndex: 5, prevTop: 146, nextTop: 180, prevScrollTop: 0, nextScrollTop: 34 }), true);

  // 跨首尾回绕（|nextIndex - prevIndex| > 1）→ 直接 jump
  assert.equal(shouldJumpHighlightPill({ prevIndex: 5, nextIndex: 0, prevTop: 180, nextTop: 10, prevScrollTop: 34, nextScrollTop: 0 }), true);

  // 屏幕坐标相对变化极小（<= 2px）→ 直接 jump
  assert.equal(shouldJumpHighlightPill({ prevIndex: 1, nextIndex: 2, prevTop: 44, nextTop: 46, prevScrollTop: 0, nextScrollTop: 0 }), true);

  // scrollListActiveItemIntoView 正确回报滚动前后 scrollTop
  const listEl = {
    scrollTop: 0,
    clientHeight: 120,
    querySelector: sel => (sel === '[data-active="true"]' ? { offsetParent: listEl, offsetTop: 130, offsetHeight: 34 } : null),
  };
  const result = scrollListActiveItemIntoView(listEl, 4, { pad: 4 });
  assert.equal(result.scrolled, true);
  assert.equal(result.prevScrollTop, 0);
  assert.equal(result.nextScrollTop, 130 + 34 - 120 + 4);
  assert.equal(listEl.scrollTop, result.nextScrollTop);
});

test('[业务] Agent 选择列表键盘 ArrowDown/ArrowUp/Enter 循环导航与高亮胶囊渲染', async () => {
  const { AgentPickerPanel } = await loadBundledModule('src/agents/agent-picker-popover.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const sessions = [
    { agentId: 'a1', agentType: 'claude', name: 'Claude', sessionTitle: '会话一' },
    { agentId: 'a2', agentType: 'codex', name: 'Codex', sessionTitle: '会话二' },
  ];

  // 循环索引计算
  assert.equal(resolveNextListIndex(0, 'ArrowDown', 4), 1);
  assert.equal(resolveNextListIndex(3, 'ArrowDown', 4), 0);
  assert.equal(resolveNextListIndex(0, 'ArrowUp', 4), 3);

  // handleSessionListKeyDown 覆盖会话、新建、关联与修饰键忽略
  let movedTo = null;
  let selected = null;
  let created = 0;
  let linked = 0;
  const baseOpts = {
    sessions,
    canCreate: true,
    hasActions: true,
    onMove: idx => { movedTo = idx; },
    onSelectSession: agent => { selected = agent; },
    onCreate: () => { created += 1; },
    onOpenLink: () => { linked += 1; },
  };
  assert.equal(handleSessionListKeyDown({ key: 'ArrowDown', metaKey: true }, { ...baseOpts, activeIndex: 0 }), false);
  assert.equal(handleSessionListKeyDown({ key: 'ArrowDown', preventDefault() {}, stopPropagation() {} }, { ...baseOpts, activeIndex: 0 }), true);
  assert.equal(movedTo, 1);
  assert.equal(handleSessionListKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} }, { ...baseOpts, activeIndex: 1 }), true);
  assert.equal(selected?.agentId, 'a2');
  assert.equal(handleSessionListKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} }, { ...baseOpts, activeIndex: 2 }), true);
  assert.equal(created, 1);
  assert.equal(handleSessionListKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} }, { ...baseOpts, activeIndex: 3 }), true);
  assert.equal(linked, 1);

  // SSR 渲染包含高亮胶囊与初始激活行
  const html = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'sessions',
    selectedAgentId: 'a2',
    agents: sessions,
    canCreate: true,
  }));
  assert.match(html, /data-testid="agent-picker-active-pill"/);
  assert.match(html, /data-agent-session-entry="a2"[^>]*data-active="true"/);
});

test('[业务] 评论光标 CommentPointerAvatar 使用独立内层 GPU 过渡层且保持外层跟手坐标', async () => {
  const { CommentPointerAvatar } = await loadBundledModule('src/review/inline-review.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const html = renderToStaticMarkup(React.createElement(CommentPointerAvatar, {
    visible: true,
    point: { x: 312, y: 248 },
    authorProfile: { name: '测试' },
  }));
  assert.match(html, /data-testid="comment-pointer-avatar"[^>]*translate:312px 248px/);
  assert.match(html, /class="canvas-comment-pointer-motion"/);
  assert.match(html, /class="canvas-comment-pointer-shell"/);

  const hiddenHtml = renderToStaticMarkup(React.createElement(CommentPointerAvatar, {
    visible: false,
    point: { x: 312, y: 248 },
    authorProfile: { name: '测试' },
  }));
  assert.equal(hiddenHtml, '');
});
