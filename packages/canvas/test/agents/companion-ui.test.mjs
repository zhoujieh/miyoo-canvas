import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_STATES,
  createCompanionEntryState,
} from '../../src/agents/companion-entry-model.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';

test('[业务] companion-entry：三段形态渲染（pill / composer / session-card）、整数像素 translate3d、ask-user 与公网隐藏', async () => {
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const store = createCompanionStreamStore();
  store.upsertSceneTurns('scene-1', [{
    turnId: 'turn_100',
    sessionId: 'sess_1',
    replyExcerpt: '已将主按钮圆角改为 **12px**',
    messages: [{ id: 'm1', role: 'user', text: '把按钮改圆润点' }],
    createdAt: '2026-12-23T10:00:00.000Z',
  }]);
  store.applyAskUserEvent({
    type: 'created',
    ask: {
      askId: 'ask_ui_1',
      question: '阴影强度选哪档？',
      options: [
        { id: 'opt_1', label: '轻柔阴影' },
        { id: 'opt_2', label: '中等阴影' },
      ],
      multiSelect: false,
      allowCustom: true,
      turnId: 'turn_100',
    },
  });

  const anchor = {
    kind: COMPANION_ANCHOR_KINDS.BOARD,
    boardId: 'b-1',
    rect: { left: 200.4, top: 120.7, width: 390, height: 600 },
  };
  const viewportRect = { left: 0, top: 0, width: 1280, height: 720 };

  // 阶段 ① pill：输出整数像素 translate3d 且展示待拍板红点
  const pillHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: createCompanionEntryState({ phase: COMPANION_STATES.PILL, anchor }),
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect,
    store,
  }));
  assert.match(pillHtml, /data-testid="companion-entry-pill"/);
  assert.match(pillHtml, /data-has-ask="true"/);
  assert.match(pillHtml, /translate3d\(\d+px,\s*\d+px,\s*0\)/);

  // 阶段 ② composer：包含极简输入框、能力选择器、会话展开按钮与透明 hoverBridge
  const composerHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: createCompanionEntryState({ phase: COMPANION_STATES.COMPOSER, anchor, lockedSide: 'right' }),
    dispatch: () => {},
    sceneId: 'scene-1',
    sceneTitle: '首页',
    viewportRect,
    store,
  }));
  assert.match(composerHtml, /data-testid="companion-entry-composer"/);
  assert.match(composerHtml, /data-testid="companion-composer-input"/);
  assert.match(composerHtml, /data-testid="companion-capabilities-picker"/);
  assert.match(composerHtml, /data-testid="companion-hover-bridge"/);

  // 阶段 ③ session-card：展示对话流、#turn-turn_100 高亮、按住对比改前、回到现场、通过、长对话温和提示与 ask-user 拍板卡片
  const cardHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: createCompanionEntryState({
      phase: COMPANION_STATES.SESSION_CARD,
      anchor,
      lockedSide: 'right',
      focusTurnId: 'turn_100',
    }),
    dispatch: () => {},
    sceneId: 'scene-1',
    sceneTitle: '首页',
    targetAgent: { agentId: 'orca-claude', name: 'Claude', longConversationHint: true },
    changeItems: [{
      id: 'style:1',
      kind: 'style',
      status: 'done',
      turnId: 'turn_100',
      prop: 'borderRadius',
      label: '圆角',
      before: '4px',
      after: '12px',
      selector: '#buy',
    }],
    viewportRect,
    onHoldCompareStart: () => {},
    onHoldCompareEnd: () => {},
    onRestoreAnchor: () => {},
    onVerifyItem: () => {},
    onSendFollowUp: () => {},
    store,
  }));
  assert.match(cardHtml, /data-testid="companion-session-card"/);
  assert.match(cardHtml, /id="turn-turn_100"/);
  assert.match(cardHtml, /data-highlighted="true"/);
  assert.match(cardHtml, /data-testid="companion-long-conversation-hint"/);
  assert.match(cardHtml, /data-testid="companion-hold-compare"/);
  assert.match(cardHtml, /data-testid="companion-restore-anchor"/);
  assert.match(cardHtml, /data-testid="companion-verify-item"/);
  assert.match(cardHtml, /data-testid="companion-ask-user-card"/);
  assert.match(cardHtml, /阴影强度选哪档/);

  // 公网评审模式（canCollaborateAgent: false）彻底隐藏随行 AI 入口
  const publicHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: createCompanionEntryState({ phase: COMPANION_STATES.COMPOSER, anchor }),
    dispatch: () => {},
    sceneId: 'scene-1',
    canCollaborateAgent: false,
    viewportRect,
    store,
  }));
  assert.equal(publicHtml, '');
});
