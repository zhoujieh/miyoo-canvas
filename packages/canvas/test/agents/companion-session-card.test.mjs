import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  createCompanionEntryState,
  reduceCompanionEntry,
} from '../../src/agents/companion-entry-model.mjs';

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
  assert.match(html, /data-testid="mock-slash-menu"/);
  assert.equal(typeof slashContext?.setValue, 'function');
  assert.equal(typeof slashContext?.anchorRef, 'object');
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

test('[业务] 统一输入框无换行长文本自动折行（操作栏独占一行 + 加号左下角）及孤儿草稿显式删除/清空自动回收', async () => {
  const { shouldInitialComposerMultiline } = await loadBundledModule('src/ui/companion-composer.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { CompanionCapsule } = await loadBundledModule('src/agents/companion-capsule.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { CompanionSessionCard } = await loadBundledModule('src/agents/companion-session-card.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { deleteCompanionDraftPin } = await loadBundledModule('src/agents/use-companion-pill-interaction.jsx', { shimReactDom: true, jsx: 'automatic' });

  // 1) 无 \n 但超出单行宽度的长文本首帧立即进入 multiline（操作栏独占底行，+ 在 leading 左下角）
  const longAutoWrapText = '是的发生的发生的发生的发生的发生的发生的发生的发生的发生的发生的发生的';
  assert.equal(longAutoWrapText.includes('\n'), false);
  assert.equal(shouldInitialComposerMultiline(longAutoWrapText, 240), true);
  assert.equal(shouldInitialComposerMultiline('短文字', 240), false);

  const capsuleMultiHtml = renderToStaticMarkup(React.createElement(CompanionCapsule, {
    text: longAutoWrapText,
    canSubmit: true,
    onDeleteDraft: () => {},
  }));
  assert.match(capsuleMultiHtml, /data-testid="companion-entry-composer"[^>]*data-multiline="true"/);
  assert.match(capsuleMultiHtml, /data-testid="companion-capsule-body"[^>]*data-layout="multiline"/);
  assert.match(capsuleMultiHtml, /companion-capsule-leading[^>]*>[\s\S]*data-testid="companion-agent-trigger"/);

  const store = createCompanionStreamStore();
  const cardMultiHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-wrap',
    initialFollowUpText: longAutoWrapText,
    initialFollowUpKey: 'free-wrap-1',
    onSendFollowUp: () => true,
    onDeleteDraft: () => true,
    store,
  }));
  assert.match(cardMultiHtml, /data-testid="csc-composer-shell"[^>]*data-multiline="true"/);
  assert.match(cardMultiHtml, /data-testid="csc-composer-grid"[^>]*data-layout="multiline"/);
  assert.match(cardMultiHtml, /data-testid="companion-followup-agent-trigger"/);
  assert.match(cardMultiHtml, /data-testid="companion-card-delete-draft"/);

  // 2) 孤儿自由草稿实时文字同步、显式点击删除与清空文字关闭自动回收
  const findElement = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) { for (const c of node) { const hit = findElement(c, pred); if (hit) return hit; } return null; }
    if (pred(node)) return node;
    return node.props?.children !== undefined ? findElement(node.props.children, pred) : null;
  };
  let parkedList = [{ id: 'free-orphan-1', targetKind: 'free-canvas', text: '孤儿草稿文字' }];
  const fakeReview = {
    discardFreeDraft: id => { parkedList = parkedList.filter(e => e.id !== id); return true; },
    updateParkedDraftText: (id, next) => { parkedList = parkedList.map(e => (e.id === id ? { ...e, text: next } : e)); return true; },
  };

  let capturedCard = null;
  const actions = [];
  const orphanState = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'OPEN_SESSION_CARD', pinId: 'free-orphan-1', locked: true,
    anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, sceneId: 'scene-1', boardId: null, freeCanvas: true, isUnsentDraft: true, draftId: 'free-orphan-1', draftText: '孤儿草稿文字', point: { x: 500, y: 360 } },
  });
  function OrphanCardProbe(props) {
    const tree = CompanionEntrySurface(props);
    capturedCard = findElement(tree, el => el?.props && typeof el.props.onChangeFollowUpText === 'function');
    return tree;
  }
  renderToStaticMarkup(React.createElement(OrphanCardProbe, {
    state: orphanState,
    dispatch: a => actions.push(a),
    sceneId: 'scene-1',
    viewportRect: { left: 0, top: 0, width: 1280, height: 800 },
    onChangeFreeDraftText: (id, next) => fakeReview.updateParkedDraftText(id, next),
    onDeleteDraftPin: opts => deleteCompanionDraftPin({ ...opts, review: fakeReview }),
    onSendFollowUp: async () => true,
    store,
  }));

  capturedCard.props.onChangeFollowUpText('修改后的草稿');
  assert.equal(parkedList[0].text, '修改后的草稿');

  capturedCard.props.onChangeFollowUpText('   ');
  capturedCard.props.onClose();
  assert.equal(parkedList.length, 0, '清空孤儿草稿并关闭卡片后必须自动回收移除该气泡');
  assert.equal(actions.at(-1)?.type, 'DISMISS');

  parkedList = [{ id: 'free-orphan-2', targetKind: 'free-canvas', text: '非空孤儿草稿' }];
  const orphanState2 = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'OPEN_SESSION_CARD', pinId: 'free-orphan-2', locked: true,
    anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, sceneId: 'scene-1', boardId: null, freeCanvas: true, isUnsentDraft: true, draftId: 'free-orphan-2', draftText: '非空孤儿草稿', point: { x: 500, y: 360 } },
  });
  actions.length = 0;
  renderToStaticMarkup(React.createElement(OrphanCardProbe, {
    state: orphanState2,
    dispatch: a => actions.push(a),
    sceneId: 'scene-1',
    viewportRect: { left: 0, top: 0, width: 1280, height: 800 },
    onDeleteDraftPin: opts => deleteCompanionDraftPin({ ...opts, review: fakeReview }),
    onSendFollowUp: async () => true,
    store,
  }));
  await capturedCard.props.onDeleteDraft();
  assert.equal(parkedList.length, 0, '显式点击删除按钮必须立即移除非空孤儿草稿');
  assert.equal(actions.at(-1)?.type, 'DISMISS');
});

test('[业务] 终态轮次自动清理残留 streamingByTurn 且不回放旧消息流式动画', async () => {
  const { resolveTurnPresentation } = await loadBundledModule('src/agents/companion-session-card.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const staleStream = { status: 'streaming', text: '旧流文本' };
  const repliedPres = resolveTurnPresentation({
    turnId: 'turn-done',
    status: 'replied',
    replyExcerpt: '已完成修改',
  }, staleStream);
  assert.equal(repliedPres.isStreaming, false);
  assert.equal(repliedPres.status, 'delivered');
  assert.equal(repliedPres.assistantText, '已完成修改');

  const store = createCompanionStreamStore({ scheduleFrame: fn => { fn(); return 1; }, cancelFrame: () => {} });
  store.pushStreamDelta('turn-done', { replaceText: '生成中…', status: 'streaming' });
  assert.equal(store.getSnapshot().streamingByTurn['turn-done']?.status, 'streaming');
  store.upsertSceneTurns('scene-1', [{
    turnId: 'turn-done',
    status: 'replied',
    replyExcerpt: '已完成修改',
    createdAt: '2026-12-24T12:00:00.000Z',
  }]);
  assert.equal(store.getSnapshot().streamingByTurn['turn-done'], undefined);
});
