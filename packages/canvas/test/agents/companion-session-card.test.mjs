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
  assert.doesNotMatch(emptyHtml, /data-testid="companion-session-switcher"/);
  assert.doesNotMatch(emptyHtml, /class="csc-header"/);
  assert.match(emptyHtml, /data-testid="companion-session-empty-state"/);
  assert.match(emptyHtml, /本场景热会话已就绪/);
  assert.doesNotMatch(emptyHtml, /aria-label="切回极简输入"/);
  assert.doesNotMatch(emptyHtml, /aria-label="收起会话"/);
  assert.match(emptyHtml, /data-testid="csc-composer-shell"[^>]*data-multiline="true"/);
  assert.match(emptyHtml, /data-testid="csc-composer-grid"[^>]*data-layout="multiline"/);
  assert.match(emptyHtml, /data-testid="companion-followup-send"/);
  assert.doesNotMatch(emptyHtml, /data-testid="companion-card-context-drawer"/);
  assert.doesNotMatch(emptyHtml, /astryx-chat-composer-drawer/);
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
  assert.match(html, /csc-composer-stack/);
  assert.match(html, /data-testid="companion-card-context-drawer"/);
  assert.match(html, /companion-context-drawer/);
  assert.match(html, /astryx-token/);
  assert.match(html, /csc-composer-shell/);
  assert.doesNotMatch(html, /data-testid="companion-hold-compare"/);
  assert.match(html, /data-testid="companion-restore-anchor"/);
  assert.match(html, /data-testid="companion-verify-item"[\s\S]*?验收通过/);
  assert.match(html, /请确认此改动是否验收通过？/);
  assert.match(html, /ui-card csc-change-row/, '验收确认条须使用标准 Card 原语');
  assert.match(html, /data-tone="warning"/, '待验收态须带 warning 提醒语义属性');
  assert.match(html, /csc-change-verify-btn/, '验收通过按钮须带提醒样式类');
  assert.match(html, /ui-card companion-ask-card/, '拍板卡须使用标准 Card 原语');
  assert.match(html, /ui-selectable-row/, '拍板选项须复用标准 SelectableRow');
  assert.doesNotMatch(html, /csc-bubble--/, '气泡不得叠加手写 csc-bubble--* 覆写类');
  assert.match(html, /data-bubble-tone="assistant"/);
  assert.doesNotMatch(html, /data-testid="companion-restore-hint"/);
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
  assert.doesNotMatch(cardMultiHtml, /data-testid="companion-card-delete-draft"/);
  assert.doesNotMatch(cardMultiHtml, /data-testid="companion-delete-draft"/);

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

test('[业务] 胶囊与完整形态左侧按钮已链接显示当前 Agent 图标、未链接回退加号，且选择面板等宽于输入框', async () => {
  const { CompanionCapsule } = await loadBundledModule('src/agents/companion-capsule.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { CompanionSessionCard } = await loadBundledModule('src/agents/companion-session-card.jsx', { shimReactDom: true, jsx: 'automatic' });
  const linkedClaude = { agentId: 'claude-1', name: 'Claude', displayName: 'MiYoo · 核心业务页面', brand: 'claude', canWake: true };
  const findElement = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) { for (const c of node) { const hit = findElement(c, pred); if (hit) return hit; } return null; }
    if (pred(node)) return node;
    for (const child of [node.props?.children, node.props?.composer]) {
      const hit = child !== undefined ? findElement(child, pred) : null;
      if (hit) return hit;
    }
    return null;
  };

  // 1) 胶囊形态：已链接显示当前 Agent 图标，未链接显示加号，Popover 开启 matchAnchorWidth
  let capsulePopover = null;
  function CapsuleProbe(props) {
    const tree = CompanionCapsule(props);
    capsulePopover = findElement(tree, el => el?.props?.testId === 'companion-agent-popover');
    return tree;
  }
  const capsuleLinkedHtml = renderToStaticMarkup(React.createElement(CapsuleProbe, {
    text: '',
    targetAgent: linkedClaude,
    agents: [linkedClaude],
    sceneSessions: [linkedClaude],
  }));
  assert.match(capsuleLinkedHtml, /data-testid="companion-trigger-agent"[^>]*>[\s\S]*data-agent-brand="claude"/);
  assert.doesNotMatch(capsuleLinkedHtml, /data-testid="companion-trigger-plus"/);
  assert.equal(capsulePopover?.props?.matchAnchorWidth, true);

  const capsuleUnlinkedHtml = renderToStaticMarkup(React.createElement(CompanionCapsule, {
    text: '',
    targetAgent: null,
    agents: [],
  }));
  assert.match(capsuleUnlinkedHtml, /data-testid="companion-trigger-plus"[^>]*>[\s\S]*data-glyph="Plus"/);

  // 2) 完整形态：追问输入框左侧同样已链接显示 Agent 图标、未链接显示加号，Popover 开启 matchAnchorWidth，且左上角无重复切换入口
  const store = createCompanionStreamStore();
  let cardFollowupPopover = null;
  let cardHeaderPopover = null;
  function CardProbe(props) {
    const tree = CompanionSessionCard(props);
    cardFollowupPopover = findElement(tree, el => el?.props?.testId === 'companion-followup-agent-popover');
    cardHeaderPopover = findElement(tree, el => el?.props?.testId === 'companion-session-picker');
    return tree;
  }
  const cardLinkedHtml = renderToStaticMarkup(React.createElement(CardProbe, {
    sceneId: 'scene-1',
    activeSession: linkedClaude,
    agents: [linkedClaude],
    onSendFollowUp: () => true,
    store,
  }));
  assert.match(cardLinkedHtml, /data-testid="companion-followup-agent-trigger"[^>]*data-has-echo="true"[^>]*>[\s\S]*data-agent-brand="claude"/);
  assert.doesNotMatch(cardLinkedHtml, /data-testid="companion-session-switcher"/);
  assert.equal(cardFollowupPopover?.props?.matchAnchorWidth, true);
  assert.equal(cardHeaderPopover, null);

  const cardUnlinkedHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-1',
    activeSession: null,
    agents: [],
    onSendFollowUp: () => true,
    store,
  }));
  assert.match(cardUnlinkedHtml, /data-testid="companion-followup-agent-trigger"[^>]*>[\s\S]*data-glyph="Plus"/);
  assert.doesNotMatch(cardUnlinkedHtml, /data-testid="companion-followup-agent-trigger"[^>]*data-has-echo=/);
});

test('[业务] 画板停泊草稿气泡支持 Hover 展开右侧胶囊输入框回填草稿内容，并贯通编辑、删除与直发闭环', async () => {
  const { InlinePinLayer } = await loadBundledModule('src/review/inline-review.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', { shimReactDom: true, jsx: 'automatic' });
  const {
    buildParkedBoardDraftAnchor,
    deleteCompanionDraftPin,
    submitCompanionPromptAction,
  } = await loadBundledModule('src/agents/use-companion-pill-interaction.jsx', { shimReactDom: true, jsx: 'automatic' });

  const findElement = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) { for (const c of node) { const hit = findElement(c, pred); if (hit) return hit; } return null; }
    if (pred(node)) return node;
    return node.props?.children !== undefined ? findElement(node.props.children, pred) : null;
  };

  // 1) InlinePinLayer 的 inline-parked-pin 透传 hover/leave/click 与 data-pin-morphed
  const hovered = [];
  const left = [];
  const clicked = [];
  let parkedBtn = null;
  function PinLayerProbe(props) {
    const tree = InlinePinLayer(props);
    parkedBtn = findElement(tree, el => el?.props?.['data-testid'] === 'inline-parked-pin');
    return tree;
  }
  const layerHtml = renderToStaticMarkup(React.createElement(PinLayerProbe, {
    pins: [],
    itemsById: new Map(),
    parked: [{ id: 'draft-board-1', scene: 'b-video', x: 320, y: 240 }],
    authorProfile: { name: '阿杰', avatar: { kind: 'preset', id: 'p1' } },
    parkedDraftHandlers: {
      expandedPinId: 'draft-board-1',
      morphedPinId: 'draft-board-1',
      onPointerDown: () => {},
      onHover: (entry, pt) => hovered.push({ id: entry.id, pt }),
      onLeave: entry => left.push(entry.id),
      onClick: (entry, pt) => clicked.push({ id: entry.id, pt }),
    },
  }));
  assert.match(layerHtml, /data-testid="inline-parked-pin"[^>]*data-pin-expanded="true"[^>]*data-pin-morphed="true"/);
  assert.ok(parkedBtn?.props?.onPointerEnter, 'inline-parked-pin 必须绑定 onPointerEnter');
  parkedBtn.props.onPointerEnter({ pointerType: 'mouse' });
  parkedBtn.props.onPointerLeave({});
  parkedBtn.props.onClick({ stopPropagation: () => {} });
  assert.deepEqual(hovered, [{ id: 'draft-board-1', pt: { x: 337, y: 223 } }]);
  assert.deepEqual(left, ['draft-board-1']);
  assert.deepEqual(clicked, [{ id: 'draft-board-1', pt: { x: 337, y: 223 } }]);

  // 2) Hover 展开 CompanionEntrySurface：向右展开胶囊输入框并回填草稿内容 + 显示删除按钮
  const parkedEntry = {
    id: 'draft-board-1',
    type: 'add',
    targetKind: 'board-element',
    text: '把视频标签背景改成浅灰',
    anchor: { scene: 'b-video', route: '/moments', point: { x: 0.4, y: 0.5 } },
  };
  const anchor = buildParkedBoardDraftAnchor(parkedEntry, { x: 320, y: 240 }, 'scene-1');
  const state = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'OPEN_COMPOSER',
    anchor,
    pinId: parkedEntry.id,
    locked: false,
  });
  const store = createCompanionStreamStore();
  const surfaceHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state,
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect: { left: 0, top: 0, width: 1280, height: 800 },
    onDeleteDraftPin: () => true,
    store,
  }));
  assert.match(surfaceHtml, /data-expand-dir="right"/);
  assert.match(surfaceHtml, /把视频标签背景改成浅灰/);
  assert.match(surfaceHtml, /data-testid="companion-delete-draft"/);

  // 2b) 首次 COMMENT_DRAFT（无论是否已输入文字，未收起过一次前）与空内容停泊草稿均不显示删除草稿气泡按钮
  const initialDraftState = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'SET_ANCHOR',
    anchor: { kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT, sceneId: 'scene-1', boardId: 'b-video', draftId: 'draft-fresh-1', point: { x: 340, y: 240 } },
    autoExpandComposer: true,
  });
  const freshDraftHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: initialDraftState,
    dispatch: () => {},
    sceneId: 'scene-1',
    initialDraftText: '刚输入还未收起的内容',
    viewportRect: { left: 0, top: 0, width: 1280, height: 800 },
    onDeleteDraftPin: () => true,
    store,
  }));
  assert.doesNotMatch(freshDraftHtml, /data-testid="companion-delete-draft"/);

  const emptyParkedState = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'OPEN_COMPOSER',
    anchor: buildParkedBoardDraftAnchor({ ...parkedEntry, id: 'draft-board-empty', text: '' }, { x: 320, y: 240 }, 'scene-1'),
    pinId: 'draft-board-empty',
    locked: false,
  });
  const emptyParkedHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: emptyParkedState,
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect: { left: 0, top: 0, width: 1280, height: 800 },
    onDeleteDraftPin: () => true,
    store,
  }));
  assert.doesNotMatch(emptyParkedHtml, /data-testid="companion-delete-draft"/);

  // 3) 直发提交与删除回收闭环
  const directCalls = [];
  const discarded = [];
  const reviewStub = {
    submitDirect: async (text, opts) => { directCalls.push({ text, opts }); return { ok: true }; },
    discardFreeDraft: id => { discarded.push(id); return true; },
  };
  const submitted = await submitCompanionPromptAction({
    text: '把视频标签背景改成浅灰并加圆角',
    anchor,
    review: reviewStub,
    targetAgent: { agentId: 'claude-1' },
  });
  assert.equal(submitted, true);
  assert.equal(directCalls.length, 1);
  assert.equal(directCalls[0].opts.parkedDraftId, 'draft-board-1');
  assert.equal(directCalls[0].opts.parkedDraft.id, 'draft-board-1');

  const deleted = await deleteCompanionDraftPin({ anchor, pinId: parkedEntry.id, review: reviewStub });
  assert.equal(deleted, true);
  assert.deepEqual(discarded, ['draft-board-1']);
});

test('[业务] 胶囊输入框外部失焦（含点进画板 iframe）立刻收起，内部点击与子菜单/提交/切窗口安全豁免', async () => {
  const { shouldDismissComposerOnBlur } = await import('../../src/agents/companion-entry-model.mjs');
  const textarea = { tagName: 'TEXTAREA' };
  const iframe = { tagName: 'IFRAME', closest: () => null };
  const insideBtn = { tagName: 'BUTTON', closest: () => null };
  const portalEl = { contains: node => node === insideBtn };
  const popoverTarget = { closest: sel => (sel.includes('companion-agent-popover') ? {} : null) };
  const otherPin = { closest: sel => (sel.includes('inline-parked-pin') ? {} : null) };

  assert.equal(shouldDismissComposerOnBlur({
    relatedTarget: null, currentTarget: textarea, portalEl,
    doc: { hasFocus: () => true, activeElement: iframe },
  }), true, '点进画板 iframe 时应立刻收起');
  assert.equal(shouldDismissComposerOnBlur({
    relatedTarget: { closest: () => null }, currentTarget: textarea, portalEl,
    doc: { hasFocus: () => true, activeElement: { tagName: 'BODY' } },
  }), true, '点击外部区域失焦时应立刻收起');

  assert.equal(shouldDismissComposerOnBlur({ internalPointerDown: true, currentTarget: textarea, portalEl }), false);
  assert.equal(shouldDismissComposerOnBlur({ relatedTarget: insideBtn, currentTarget: textarea, portalEl }), false);
  assert.equal(shouldDismissComposerOnBlur({ relatedTarget: popoverTarget, currentTarget: textarea, portalEl }), false);
  assert.equal(shouldDismissComposerOnBlur({ relatedTarget: otherPin, currentTarget: textarea, portalEl }), false);
  assert.equal(shouldDismissComposerOnBlur({ submenuOpen: true, currentTarget: textarea, portalEl }), false);
  assert.equal(shouldDismissComposerOnBlur({ submitting: true, currentTarget: textarea, portalEl }), false);
  assert.equal(shouldDismissComposerOnBlur({ composing: true, currentTarget: textarea, portalEl }), false);
  assert.equal(shouldDismissComposerOnBlur({ voiceActive: true, currentTarget: textarea, portalEl }), false);
  assert.equal(shouldDismissComposerOnBlur({
    relatedTarget: null, currentTarget: textarea, portalEl,
    doc: { hasFocus: () => false, activeElement: textarea },
  }), false);
});

test('[业务] 全局防重叠：左侧场景/分组/画板/元素已有对应头像气泡时随行 AI 入口统一让位不显示，空间兜底也不重叠', async () => {
  const { measureDomAnchor, resolveActiveTargetPinSuppression } = await import('../../src/agents/companion-anchor-dom.mjs');
  const { createCanvasAnchorStore } = await import('../../src/canvas/canvas-anchor-store.mjs');

  const scenePin = { id: 'pin-scene-acc', placement: 'board', targetType: 'scene', sceneId: 'scene-account', items: [{ id: 'p1', targetType: 'scene' }] };
  const boardPin = { id: 'pin-board-1', placement: 'board', sceneId: 'b-home', items: [{ id: 'p2', kind: 'prompt' }] };
  const sectionPin = { id: 'pin-sec-1', placement: 'section', sceneId: 'sec-main', items: [{ id: 'p3', kind: 'prompt' }] };
  const elemPin = { id: 'pin-elem-1', placement: 'element', sceneId: 'b-home', selector: '.btn-primary', anchorId: 'anc-btn' };

  // 1) 场景级气泡（如左侧「账号管理」已有头像气泡）→ hasActiveScenePin=true 且 measureDomAnchor 返回 null
  const sceneSup = resolveActiveTargetPinSuppression({ unifiedPins: [scenePin], currentSceneId: 'scene-account' });
  assert.equal(sceneSup.hasActiveScenePin, true);
  assert.equal(measureDomAnchor({
    currentSceneId: 'scene-account', sceneBoards: [], sceneEntryVisible: true, ...sceneSup,
  }), null, '左侧场景带头像气泡时不显示 AI 入口');
  assert.ok(measureDomAnchor({
    currentSceneId: 'scene-other', sceneBoards: [], ...resolveActiveTargetPinSuppression({ unifiedPins: [scenePin], currentSceneId: 'scene-other' }),
  }), '无头像气泡的场景照常显示 AI 入口');

  // 2) 分组 / 单画板 / 元素已有对应头像气泡 → 全局统一让位
  const secSup = resolveActiveTargetPinSuppression({ unifiedPins: [sectionPin], currentSceneId: 'scene-1', selectedSection: 'sec-main' });
  assert.equal(secSup.hasActiveSectionPin, true);
  assert.equal(measureDomAnchor({ currentSceneId: 'scene-1', selectedSection: 'sec-main', ...secSup }), null);

  const boardSup = resolveActiveTargetPinSuppression({ unifiedPins: [boardPin], currentSceneId: 'scene-1', selectedBoardIds: ['b-home'] });
  assert.equal(boardSup.hasActiveBoardPin, true);
  assert.equal(measureDomAnchor({ currentSceneId: 'scene-1', selectedBoardIds: ['b-home'], ...boardSup }), null);

  // 元素在视口外退化到画板外框时，若该画板已有画板级气泡同样让位，防止右下角双气泡并存
  const degradedElemSup = resolveActiveTargetPinSuppression({
    unifiedPins: [boardPin], currentSceneId: 'scene-1',
    styles: { selectedPage: { sceneId: 'b-home' }, element: { selector: '.footer-submit' } },
  });
  assert.equal(degradedElemSup.hasActiveElementBoardPin, true);
  assert.equal(measureDomAnchor({
    currentSceneId: 'scene-1',
    styles: { selectedPage: { sceneId: 'b-home' }, element: { selector: '.footer-submit' } },
    ...degradedElemSup,
  }), null);

  const elemSup = resolveActiveTargetPinSuppression({
    unifiedPins: [elemPin], currentSceneId: 'scene-1',
    styles: { selectedPage: { sceneId: 'b-home' }, element: { selector: '.btn-primary', anchorId: 'anc-btn' } },
  });
  assert.equal(elemSup.hasActiveElementPin, true);
  assert.equal(measureDomAnchor({
    currentSceneId: 'scene-1',
    styles: { selectedPage: { sceneId: 'b-home' }, element: { selector: '.btn-primary', anchorId: 'anc-btn' } },
    ...elemSup,
  }), null);

  // 3) canvasAnchorStore 空间可见气泡投影支持 plane（场景停靠）与 world 坐标，供微光球防重叠兜底使用
  const anchorStore = createCanvasAnchorStore();
  anchorStore.setVisiblePinEntries([
    { space: 'plane', wx: 0, wy: 0, ox: 260, oy: 180 },
    { space: 'world', wx: 100, wy: 200, ox: 0, oy: 0 },
  ]);
  const pts = anchorStore.projectVisiblePinPoints({ x: 50, y: 40, zoom: 1 }, { left: 10, top: 20, width: 1200, height: 700 });
  assert.deepEqual(pts, [{ x: 270, y: 200 }, { x: 160, y: 260 }]);
});

test('[业务] 点击通过后若气泡无剩余未验条目，面板立即收起，多条目聚合气泡则待最后一条通过后再收起', async () => {
  const { shouldDismissPinAfterVerify } = await import('../../src/agents/companion-entry-model.mjs');
  const pinState = createCompanionEntryState({
    phase: 'session-card',
    pinLocked: true,
    focusPinId: 'pin-1',
    anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, boardId: 'b-home', point: { x: 500, y: 360 } },
  });

  // 1) 单条目气泡点击「通过」→ 气泡消失，面板应立即关闭
  assert.equal(shouldDismissPinAfterVerify({
    state: pinState,
    focusPin: { id: 'pin-1', items: [{ id: 'it-1', status: 'done' }] },
    verifiedItemId: 'it-1',
  }), true);

  // 2) 多条目聚合气泡先通过第 1 条 → 仍有剩余未验条目，面板暂保持打开；通过最后 1 条 → 立即关闭
  assert.equal(shouldDismissPinAfterVerify({
    state: pinState,
    focusPin: { id: 'pin-1', items: [{ id: 'it-1', status: 'done' }, { id: 'it-2', status: 'replied' }] },
    verifiedItemId: 'it-1',
  }), false);
  assert.equal(shouldDismissPinAfterVerify({
    state: pinState,
    focusPin: { id: 'pin-1', items: [{ id: 'it-1', status: 'verified' }, { id: 'it-2', status: 'replied' }] },
    verifiedItemId: 'it-2',
  }), true);

  // 3) 气泡本身已消失（focusPin=null）→ 立即关闭；非气泡面板（普通画板会话）不误关
  assert.equal(shouldDismissPinAfterVerify({ state: pinState, focusPin: null, verifiedItemId: 'it-1' }), true);
  assert.equal(shouldDismissPinAfterVerify({
    state: createCompanionEntryState({ phase: 'session-card', anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-home' } }),
    focusPin: null,
    verifiedItemId: 'it-1',
  }), false);
});

test('[业务] 评论打点拉镜头期间（liveCamera.moving=true）先在原位彻底消失，停稳后于新位置全新挂载零残影', async () => {
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { InlineReviewOverlay } = await loadBundledModule('src/review/inline-review.jsx', { shimReactDom: true, jsx: 'automatic' });
  const store = createCompanionStreamStore();
  const makeCameraStore = moving => ({
    subscribe: () => () => {},
    getSnapshot: () => ({ x: 0, y: 0, zoom: 1, moving }),
    getPlane: () => null,
  });
  const commentState = createCompanionEntryState({
    phase: 'composer',
    anchor: { kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT, draftId: 'draft-pan-1', boardId: 'b-1', point: { x: 420, y: 300 } },
  });

  // 1) liveCamera.moving=true 时即使 layoutSnapshot 尚未同步，胶囊也立刻卸载返回空
  const movingHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: commentState, dispatch: () => {}, sceneId: 'scene-1',
    viewportRect: { left: 0, top: 0, width: 1280, height: 800 },
    cameraStore: makeCameraStore(true),
    layoutSnapshot: { cameraMoving: false },
    store,
  }));
  assert.equal(movingHtml, '', '相机移动期间胶囊必须彻底卸载，绝不残留旧帧');

  // 2) InlineReviewOverlay 的 inline-draft-pin 在 moving=true 时也同步隐藏，停稳后重新渲染
  const movingPinHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true, pins: [], itemsById: new Map(), bounds: { left: 0, top: 0, right: 1280, bottom: 800 },
    authorProfile: { name: '阿杰', avatar: { kind: 'preset', id: 'p1' } },
    draft: { type: 'add', id: 'draft-pan-1', text: '' }, draftPoint: { x: 420, y: 300 }, moving: true, hideDraftComposer: true,
  }));
  assert.doesNotMatch(movingPinHtml, /data-testid="inline-draft-pin"/);

  const settledPinHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true, pins: [], itemsById: new Map(), bounds: { left: 0, top: 0, right: 1280, bottom: 800 },
    authorProfile: { name: '阿杰', avatar: { kind: 'preset', id: 'p1' } },
    draft: { type: 'add', id: 'draft-pan-1', text: '' }, draftPoint: { x: 640, y: 360 }, moving: false, hideDraftComposer: true,
  }));
  assert.match(settledPinHtml, /data-testid="inline-draft-pin"/);

  // 3) 停稳后在新的落点坐标重新渲染胶囊（且不带外层 height 压扁锁定）
  const settledState = createCompanionEntryState({
    phase: 'composer',
    anchor: { kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT, draftId: 'draft-pan-1', boardId: 'b-1', point: { x: 640, y: 360 } },
  });
  const settledHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: settledState, dispatch: () => {}, sceneId: 'scene-1',
    viewportRect: { left: 0, top: 0, width: 1280, height: 800 },
    cameraStore: makeCameraStore(false),
    layoutSnapshot: { cameraMoving: false },
    store,
  }));
  assert.match(settledHtml, /data-testid="companion-entry-composer"/);
});

test('[业务] companion-session-card：底部抽屉仅承载待发样式/已选能力，不重复展示会话已有改动项', async () => {
  const { CompanionSessionCard } = await loadBundledModule('src/agents/companion-session-card.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const store = createCompanionStreamStore();

  // 1) 仅存在已关联会话改动点（无待发样式、无已选能力）：不重复渲染底部抽屉
  const linkedOnlyHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-drawer-linked-only',
    focusItems: [
      { id: 'n1', kind: 'comment', status: 'pending', text: '把按钮圆角再柔和些' },
      { id: 'n2', kind: 'comment', status: 'done', text: '底部改为自然渐变过渡' },
    ],
    onSendFollowUp: () => true,
    store,
  }));
  assert.doesNotMatch(linkedOnlyHtml, /data-testid="companion-card-context-drawer"/);
  assert.doesNotMatch(linkedOnlyHtml, /个改动点/);

  // 2) 待发样式改动：默认收起为组件库原生「项样式改动」计数抽屉，不带冗余前置图标
  const styleHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-drawer-style',
    styleDiffs: [
      { label: '圆角', before: '4px', after: '12px' },
      { label: '内边距', before: '8px', after: '12px' },
    ],
    onUndoPendingStyles: () => {},
    onSendFollowUp: () => true,
    store,
  }));
  assert.match(styleHtml, /data-testid="companion-card-context-drawer"/);
  assert.match(styleHtml, /companion-context-drawer/);
  assert.match(styleHtml, /data-collapsed="true"/);
  assert.match(styleHtml, /<button type="button"[^>]*aria-expanded="false"/);
  assert.match(styleHtml, /companion-context-drawer-count[^>]*>2<\/span>/);
  assert.match(styleHtml, /项样式改动/);

  // 3) 混合样式改动 + 已选 Skill：归类为「项上下文」且展开区 Token 不带冗余前置图标
  const mixedHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-drawer-mixed',
    styleDiffs: [{ label: '圆角', before: '4px', after: '12px' }],
    selectedSkills: ['review'],
    onUndoPendingStyles: () => {},
    onRemoveSkill: () => {},
    onSendFollowUp: () => true,
    store,
  }));
  assert.match(mixedHtml, /<button type="button"[^>]*aria-expanded="false"/);
  assert.match(mixedHtml, /项上下文/);
  assert.match(mixedHtml, /圆角: 4px → 12px/);
  assert.match(mixedHtml, /\/review/);
  assert.doesNotMatch(mixedHtml, /data-glyph="SlidersHorizontal"/);
});

test('[业务] companion-session-card：打开 Agent 选择面板后激活输入框立即关闭选择面板', async () => {
  const { CompanionSessionCard } = await loadBundledModule('src/agents/companion-session-card.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const store = createCompanionStreamStore();
  let capturedInput = null;
  let capturedShell = null;
  const findEl = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const child of node) { const hit = findEl(child, pred); if (hit) return hit; }
      return null;
    }
    if (pred(node)) return node;
    for (const val of Object.values(node.props ?? {})) {
      if (val && typeof val === 'object') { const hit = findEl(val, pred); if (hit) return hit; }
    }
    return null;
  };
  function Probe(props) {
    const tree = CompanionSessionCard(props);
    capturedInput = findEl(tree, el => el?.props?.['data-testid'] === 'companion-followup-input');
    capturedShell = findEl(tree, el => el?.props?.['data-testid'] === 'csc-composer-shell');
    return tree;
  }
  renderToStaticMarkup(React.createElement(Probe, {
    sceneId: 'scene-picker-focus-close',
    onSendFollowUp: () => true,
    store,
  }));
  assert.equal(typeof capturedInput?.props?.onFocus, 'function', '输入框必须绑定 onFocus 以在激活时关闭 Agent 面板');
  assert.equal(typeof capturedInput?.props?.onPointerDown, 'function', '输入框必须绑定 onPointerDown 以在已聚焦再点入时关闭 Agent 面板');
  assert.equal(typeof capturedShell?.props?.onClick, 'function', '输入壳空白区点击激活也必须同步关闭 Agent 面板');
});
