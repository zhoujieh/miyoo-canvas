import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';

test('[业务] companion-session-card：Astryx ChatLayout 三段式单滚动层、官方 EmptyState 与内置滚动按钮', async () => {
  const { CompanionSessionCard } = await loadBundledModule('src/agents/companion-session-card.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const store = createCompanionStreamStore();

  // 空会话态：渲染 Astryx EmptyState，无多余外层滚动容器 companion-session-layout-host
  const emptyHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-empty',
    sceneTitle: '设置页',
    activeSession: { agentId: 'orca-claude', name: 'Claude' },
    onSendFollowUp: () => {},
    onCollapseToComposer: () => {},
    onClose: () => {},
    store,
  }));

  assert.match(emptyHtml, /data-testid="companion-session-card"/);
  assert.match(emptyHtml, /data-testid="companion-session-switcher"/);
  assert.match(emptyHtml, /data-testid="companion-session-empty-state"/);
  assert.match(emptyHtml, /本场景热会话已就绪/);
  assert.match(emptyHtml, /aria-label="切回极简输入"/);
  assert.match(emptyHtml, /aria-label="收起会话"/);
  assert.match(emptyHtml, /csc-composer-shell/);
  assert.match(emptyHtml, /data-testid="companion-followup-send"/);
  assert.doesNotMatch(emptyHtml, /csc-context-strip/);
  assert.doesNotMatch(emptyHtml, /astryx-chat-composer/);
  assert.doesNotMatch(emptyHtml, /companion-session-layout-host/);
  assert.doesNotMatch(emptyHtml, /companion-session-body/);
  assert.doesNotMatch(emptyHtml, /companion-long-conversation-hint/);
});

test('[业务] companion-session-card：消息流、高亮轮次、长对话提示、改动动作、拍板卡与 Wave 2 斜杠插槽', async () => {
  const { CompanionSessionCard } = await loadBundledModule('src/agents/companion-session-card.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const store = createCompanionStreamStore();
  store.upsertSceneTurns('scene-1', [{
    turnId: 'turn_200',
    sessionId: 'sess_2',
    replyExcerpt: '已完成圆角与间距调整',
    messages: [
      { id: 'u1', role: 'user', text: '把卡片间距调松一点' },
      { id: 't1', role: 'assistant', kind: 'tool_call', name: 'edit_css', status: 'complete', text: 'card.css' },
    ],
    createdAt: '2026-12-23T10:00:00.000Z',
  }]);
  store.applyAskUserEvent({
    type: 'created',
    ask: {
      askId: 'ask_card_1',
      question: '需要同步调整移动端吗？',
      options: [{ id: 'yes', label: '同步调整' }],
      turnId: 'turn_200',
    },
  });

  let slashContext = null;
  const html = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-1',
    sceneTitle: '首页',
    focusTurnId: 'turn_200',
    activeSession: { agentId: 'orca-claude', name: 'Claude', longConversationHint: true },
    styleSummary: '已调 圆角 12px',
    changeItems: [{
      id: 'style:2',
      kind: 'style',
      status: 'done',
      turnId: 'turn_200',
      prop: 'padding',
      label: '内边距',
      before: '8px',
      after: '16px',
      selector: '.card',
    }],
    restoreNotice: { message: '已回到改前元素位置' },
    voiceVisible: true,
    onToggleVoice: () => {},
    onCreateSession: async () => ({ ok: true }),
    onSendFollowUp: () => {},
    onRestoreAnchor: () => {},
    onVerifyItem: () => {},
    onClose: () => {},
    renderSlashMenu: ctx => {
      slashContext = ctx;
      return React.createElement('div', { 'data-testid': 'mock-slash-menu' }, '/commands');
    },
    onInputKeyDown: () => {},
    inputCaretChange: () => {},
    store,
  }));

  assert.match(html, /role="log"/);
  assert.match(html, /id="turn-turn_200"/);
  assert.match(html, /data-highlighted="true"/);
  assert.match(html, /edit_css/);
  assert.match(html, /data-testid="companion-long-conversation-hint"/);
  assert.match(html, /csc-context-strip/);
  assert.match(html, /data-testid="companion-card-context-drawer"/);
  assert.match(html, /csc-composer-shell/);
  assert.doesNotMatch(html, /astryx-chat-composer/);
  assert.doesNotMatch(html, /data-testid="companion-hold-compare"/);
  assert.match(html, /data-testid="companion-restore-anchor"/);
  assert.match(html, /data-testid="companion-verify-item"/);
  assert.match(html, /data-testid="companion-restore-hint"/);
  assert.match(html, /data-testid="companion-ask-user-card"/);
  assert.match(html, /data-testid="companion-followup-voice-trigger"/);
  assert.match(html, /data-testid="companion-slash-menu-slot"/);
  assert.match(html, /data-testid="mock-slash-menu"/);
  assert.equal(typeof slashContext?.setValue, 'function');
  assert.equal(slashContext?.isDisabled, false);
  assert.doesNotMatch(html, /companion-session-layout-host/);
  assert.doesNotMatch(html, /companion-session-body/);
  assert.doesNotMatch(html, /companion-session-empty-state/);

  // 静态 slashMenu ReactNode 也应正常渲染
  const staticMenuHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-1',
    onSendFollowUp: () => {},
    onClose: () => {},
    slashMenu: React.createElement('div', { 'data-testid': 'static-slash-menu' }, 'static'),
    store,
  }));
  assert.match(staticMenuHtml, /data-testid="static-slash-menu"/);
});

test('[业务] companion-session-card：无轮次回退改动项、语音录音/转写态与无协作权限隐藏输入框', async () => {
  const { CompanionSessionCard } = await loadBundledModule('src/agents/companion-session-card.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const store = createCompanionStreamStore();

  const fallbackHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-fallback',
    focusItems: [{
      id: 'note:1',
      kind: 'comment',
      status: 'pending',
      text: '把标题再靠左一点',
      selector: '.title',
    }],
    voicePhase: 'recording',
    voiceElapsedMs: 3000,
    onSendFollowUp: () => {},
    onRestoreAnchor: () => {},
    onClose: () => {},
    store,
  }));
  assert.match(fallbackHtml, /data-change-item-id="note:1"/);
  assert.match(fallbackHtml, /data-testid="companion-followup-voice-pill"/);
  assert.match(fallbackHtml, /csc-aux-stack--standalone/);
  assert.doesNotMatch(fallbackHtml, /companion-session-empty-state/);

  const readOnlyHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-readonly',
    canCollaborateAgent: false,
    onSendFollowUp: () => {},
    onClose: () => {},
    store,
  }));
  assert.match(readOnlyHtml, /data-testid="companion-session-empty-state"/);
  assert.doesNotMatch(readOnlyHtml, /data-testid="companion-followup-send"/);
  assert.doesNotMatch(readOnlyHtml, /csc-footer/);
});
