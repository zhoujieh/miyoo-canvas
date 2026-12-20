import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ALL_CAPABILITIES,
  COMMENTER_CAPABILITIES,
  VIEWER_CAPABILITIES,
  createCapabilityGate,
  filterShortcutGroups,
} from '../../src/workspace/capabilities.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function makeKeyEvent(key, { metaKey = false, ctrlKey = false, shiftKey = false, altKey = false } = {}) {
  let defaultPrevented = false;
  return {
    key,
    metaKey,
    ctrlKey,
    shiftKey,
    altKey,
    isComposing: false,
    repeat: false,
    target: {
      tagName: 'DIV',
      localName: 'div',
      isContentEditable: false,
      matches: () => false,
      closest: () => null,
    },
    composedPath() {
      return [this.target];
    },
    preventDefault() {
      defaultPrevented = true;
    },
    get defaultPrevented() {
      return defaultPrevented;
    },
  };
}

test('[鉴权] capabilities: runtime 未下发 capabilities 时默认按本机全量 7 项能力处理', () => {
  const gate = createCapabilityGate(undefined);
  assert.equal(gate.serverMode, 'local');
  assert.equal(gate.viewerAuthorId, null);
  assert.deepEqual([...gate.list], [...ALL_CAPABILITIES]);
  assert.equal(gate.canViewCanvas, true);
  assert.equal(gate.canEditCanvas, true);
  assert.equal(gate.canWriteAnnotation, true);
  assert.equal(gate.canManageAnnotation, true);
  assert.equal(gate.canCollaborateAgent, true);
  assert.equal(gate.canManageChanges, true);
  assert.equal(gate.canManageScenarios, true);
  assert.equal(gate.canResolveAnnotation, true);
  assert.equal(gate.canEditAnnotation({}), true);
  assert.equal(gate.canDeleteAnnotation({ 'x-reviewer-id': 'other' }), true);
  assert.equal(gate.isPatchAllowed('canvas'), true);
  assert.equal(gate.isPatchAllowed('layout'), true);
  assert.equal(gate.isPatchAllowed('annotations'), true);
  assert.equal(gate.resolveCommentSubmitAction(true), 'direct');
});

test('[鉴权] capabilities: 空数组严格按零能力处理', () => {
  const gate = createCapabilityGate({ serverMode: 'public-review', capabilities: [] });
  assert.equal(gate.serverMode, 'public-review');
  assert.equal(gate.list.length, 0);
  assert.equal(gate.canViewCanvas, false);
  assert.equal(gate.canEditCanvas, false);
  assert.equal(gate.canWriteAnnotation, false);
  assert.equal(gate.resolveCommentSubmitAction(true), 'none');
});

test('[鉴权] capabilities: 公网 Viewer 态仅允许只读查看', () => {
  const gate = createCapabilityGate({
    serverMode: 'public-review',
    capabilities: [...VIEWER_CAPABILITIES],
    viewerAuthorId: 'anon-self',
  });
  assert.equal(gate.serverMode, 'public-review');
  assert.equal(gate.canViewCanvas, true);
  assert.equal(gate.canEditCanvas, false);
  assert.equal(gate.canWriteAnnotation, false);
  assert.equal(gate.canManageAnnotation, false);
  assert.equal(gate.canCollaborateAgent, false);
  assert.equal(gate.canManageChanges, false);
  assert.equal(gate.canManageScenarios, false);
  assert.equal(gate.canResolveAnnotation, false);
  assert.equal(gate.canChangeMode('preview'), true);
  assert.equal(gate.canChangeMode('edit'), false);
  assert.equal(gate.canChangeMode('text'), false);
  assert.equal(gate.canChangeMode('section'), false);
  assert.equal(gate.canChangeMode('comment'), false);
  assert.equal(gate.isPatchAllowed('canvas'), false);
  assert.equal(gate.isPatchAllowed('layout'), false);
  assert.equal(gate.isPatchAllowed('annotations'), false);
  assert.equal(gate.canEditAnnotation({ 'x-reviewer-id': 'anon-self' }), false);
  assert.equal(gate.canDeleteAnnotation({ 'x-reviewer-id': 'anon-self' }), false);
  assert.equal(gate.resolveCommentSubmitAction(true), 'none');
});

test('[鉴权] capabilities: 公网 Commenter 态仅允许本人 x-reviewer-id 编辑删除并降级纯保存评论', () => {
  const gate = createCapabilityGate({
    serverMode: 'public-review',
    capabilities: [...COMMENTER_CAPABILITIES],
    viewerAuthorId: 'anon-me',
  });
  assert.equal(gate.canViewCanvas, true);
  assert.equal(gate.canWriteAnnotation, true);
  assert.equal(gate.canEditCanvas, false);
  assert.equal(gate.canManageAnnotation, false);
  assert.equal(gate.canCollaborateAgent, false);
  assert.equal(gate.canManageChanges, false);
  assert.equal(gate.canManageScenarios, false);
  assert.equal(gate.canResolveAnnotation, false);
  assert.equal(gate.canChangeMode('preview'), true);
  assert.equal(gate.canChangeMode('comment'), true);
  assert.equal(gate.canChangeMode('edit'), false);
  assert.equal(gate.canChangeMode('text'), false);
  assert.equal(gate.canChangeMode('section'), false);
  assert.equal(gate.isPatchAllowed('annotations'), true);
  assert.equal(gate.isPatchAllowed('canvas'), false);
  assert.equal(gate.isPatchAllowed('layout'), false);
  // 严格比对 x-reviewer-id（旧 x-author-id / authorId 不再匹配）
  assert.equal(gate.canEditAnnotation({ 'x-reviewer-id': 'anon-me' }), true);
  assert.equal(gate.canDeleteAnnotation({ 'x-reviewer-id': 'anon-me' }), true);
  assert.equal(gate.canEditAnnotation({ 'x-reviewer-id': 'anon-other' }), false);
  assert.equal(gate.canDeleteAnnotation({ 'x-reviewer-id': 'anon-other' }), false);
  assert.equal(gate.canEditAnnotation({}), false);
  assert.equal(gate.canEditAnnotation({ 'x-author-id': 'anon-me' }), false);
  assert.equal(gate.canEditAnnotation({ authorId: 'anon-me' }), false);
  // 评论回车降级为纯保存
  assert.equal(gate.resolveCommentSubmitAction(true), 'save');
  assert.equal(gate.resolveCommentSubmitAction(false), 'save');
});

test('[鉴权] capabilities: filterShortcutGroups 按能力隐藏已禁用快捷键', async () => {
  const { SHORTCUT_GROUPS } = await loadBundledModule('src/review/review-tools.jsx');
  const labelsOf = groups => groups.flatMap(([, items]) => items.map(item => item.label));

  const viewerLabels = labelsOf(filterShortcutGroups(SHORTCUT_GROUPS, createCapabilityGate({ capabilities: ['canvas:view'] })));
  assert.ok(viewerLabels.includes('显示全部'));
  assert.ok(!viewerLabels.includes('元素编辑'));
  assert.ok(!viewerLabels.includes('文本工具'));
  assert.ok(!viewerLabels.includes('添加标注'));
  assert.ok(!viewerLabels.includes('交给 Agent'));
  assert.ok(!viewerLabels.includes('删除选中'));
  assert.ok(!viewerLabels.includes('成组'));
  assert.ok(!viewerLabels.includes('解散分组'));
  assert.ok(!viewerLabels.includes('绘制分组'));

  const fullLabels = labelsOf(filterShortcutGroups(SHORTCUT_GROUPS, createCapabilityGate(undefined)));
  assert.ok(fullLabels.includes('成组'));
  assert.ok(fullLabels.includes('解散分组'));

  const commenterLabels = labelsOf(filterShortcutGroups(SHORTCUT_GROUPS, createCapabilityGate({ capabilities: ['canvas:view', 'annotation:write'] })));
  assert.ok(commenterLabels.includes('添加标注'));
  assert.ok(commenterLabels.includes('评论换行'));
  assert.ok(!commenterLabels.includes('元素编辑'));
  assert.ok(!commenterLabels.includes('交给 Agent'));
  assert.ok(!commenterLabels.includes('仅存修改单'));
});

test('[鉴权] capabilities: dispatchReviewKeydown 在无对应能力时屏蔽 V / T / C / ⌘Z', async () => {
  const { dispatchReviewKeydown } = await loadBundledModule('src/review/review-tools.jsx');
  const calls = [];
  const actions = (overrides = {}) => ({
    active: true,
    mode: 'preview',
    changeMode: next => calls.push(`mode:${next}`),
    togglePanels: () => calls.push('togglePanels'),
    openHelp: () => calls.push('help'),
    dismissExpanded: () => false,
    dismissInspector: () => false,
    restore: () => { calls.push('restore'); return true; },
    ...overrides,
  });

  // Viewer：V / T / C / ⌘Z 全部忽略
  for (const key of ['v', 't', 'c']) {
    const ev = makeKeyEvent(key);
    assert.equal(dispatchReviewKeydown(ev, actions({ canEditCanvas: false, canWriteAnnotation: false }), () => false), false);
    assert.equal(ev.defaultPrevented, false);
  }
  const undoEv = makeKeyEvent('z', { metaKey: true });
  assert.equal(dispatchReviewKeydown(undoEv, actions({ mode: 'edit', canEditCanvas: false, canWriteAnnotation: false }), () => false), false);
  assert.deepEqual(calls, []);

  // Commenter：仅 C 生效，V / T 仍屏蔽
  assert.equal(dispatchReviewKeydown(makeKeyEvent('v'), actions({ canEditCanvas: false, canWriteAnnotation: true }), () => false), false);
  assert.equal(dispatchReviewKeydown(makeKeyEvent('t'), actions({ canEditCanvas: false, canWriteAnnotation: true }), () => false), false);
  assert.equal(dispatchReviewKeydown(makeKeyEvent('c'), actions({ canEditCanvas: false, canWriteAnnotation: true }), () => false), true);
  assert.deepEqual(calls, ['mode:comment']);
});

test('[鉴权] capabilities: CanvasToolbar 按能力隐藏编辑与标注入口', async () => {
  const { CanvasToolbar } = await loadBundledModule('src/canvas/canvas-toolbar.jsx');

  const viewerHtml = renderToStaticMarkup(React.createElement(CanvasToolbar, {
    mode: 'preview',
    onMode: () => {},
    onZoomCommand: () => {},
    onToggleOverlays: () => {},
    onCreateGroup: null,
    onAutoArrange: null,
    canEditCanvas: false,
    canWriteAnnotation: false,
  }));
  assert.match(viewerHtml, /预览 \/ 抓手/);
  assert.match(viewerHtml, /显示全部/);
  assert.doesNotMatch(viewerHtml, /属性编辑/);
  assert.doesNotMatch(viewerHtml, /添加标注/);
  assert.doesNotMatch(viewerHtml, /aria-label="文本"/);
  assert.doesNotMatch(viewerHtml, /绘制分组/);

  const commenterHtml = renderToStaticMarkup(React.createElement(CanvasToolbar, {
    mode: 'preview',
    onMode: () => {},
    onZoomCommand: () => {},
    onToggleOverlays: () => {},
    onCreateGroup: null,
    onAutoArrange: null,
    canEditCanvas: false,
    canWriteAnnotation: true,
  }));
  assert.match(commenterHtml, /添加标注/);
  assert.doesNotMatch(commenterHtml, /属性编辑/);
  assert.doesNotMatch(commenterHtml, /aria-label="文本"/);
  assert.doesNotMatch(commenterHtml, /绘制分组/);
});

test('[鉴权] capabilities: CommentComposerBar 无直发回调时降级为纯保存单按钮', async () => {
  const { CommentComposerBar } = await loadBundledModule('src/review/comment-components.jsx');
  const html = renderToStaticMarkup(React.createElement(CommentComposerBar, {
    value: '修改按钮边距',
    onChange: () => {},
    onSubmit: () => {},
  }));
  assert.match(html, /data-testid="comment-save-only"/);
  assert.doesNotMatch(html, /data-testid="comment-direct-dispatch"/);
  assert.doesNotMatch(html, /交给 Agent/);
  assert.match(html, /placeholder="添加评论…"/);
});

test('[鉴权] capabilities: InlineCommentBubble 在 Viewer / Commenter 下正确裁剪解决、回复与本人编辑删除按钮', async () => {
  const { InlineCommentBubble } = await loadBundledModule('src/review/inline-review.jsx');
  const gateCommenter = createCapabilityGate({
    serverMode: 'public-review',
    capabilities: [...COMMENTER_CAPABILITIES],
    viewerAuthorId: 'anon-me',
  });
  const note = {
    id: 'a-1',
    scene: 'home',
    point: { x: 0.5, y: 0.5 },
    text: '我的评论',
    author: '访客甲',
    'x-reviewer-id': 'anon-me',
    createdAt: '2026-12-19T00:00:00.000Z',
    'x-replies': [
      {
        id: 'r-other',
        text: '他人的回复',
        author: '访客乙',
        'x-reviewer-id': 'anon-other',
        createdAt: '2026-12-19T00:05:00.000Z',
      },
    ],
  };

  // Commenter：本人主评论有「更多操作」，他人回复无「更多操作」，无「验收通过/标记已完结」
  const commenterHtml = renderToStaticMarkup(React.createElement(InlineCommentBubble, {
    note,
    replying: true,
    canWriteAnnotation: gateCommenter.canWriteAnnotation,
    canManageAnnotation: gateCommenter.canManageAnnotation,
    canEditEntry: gateCommenter.canEditAnnotation,
    onSendReply: () => {},
    onEnqueueReplyFiles: () => {},
  }));
  assert.equal((commenterHtml.match(/aria-label="更多操作"/g) ?? []).length, 1);
  assert.doesNotMatch(commenterHtml, /data-testid="comment-complete-action"/);
  assert.match(commenterHtml, /data-testid="inline-reply-form"/);
  assert.doesNotMatch(commenterHtml, /data-testid="comment-direct-dispatch"/);

  // Viewer：无更多操作、无标记已完结、无回复输入条、无附件上传按钮
  const viewerHtml = renderToStaticMarkup(React.createElement(InlineCommentBubble, {
    note,
    replying: true,
    canWriteAnnotation: false,
    canManageAnnotation: false,
    canEditEntry: () => false,
  }));
  assert.doesNotMatch(viewerHtml, /aria-label="更多操作"/);
  assert.doesNotMatch(viewerHtml, /data-testid="comment-complete-action"/);
  assert.doesNotMatch(viewerHtml, /data-testid="inline-reply-form"/);
  assert.doesNotMatch(viewerHtml, /aria-label="添加附件"/);
});
