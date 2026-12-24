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

test('[业务] companion-entry：MiYooAvatar IP 入口 + 单表面三态连续形变 + 原生 ChatComposer/ChatLayout 组件族与公网隐藏', async () => {
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const store = createCompanionStreamStore();
  store.upsertSceneTurns('scene-1', [{
    turnId: 'turn_100',
    sessionId: 'sess_1',
    replyExcerpt: '已将主按钮圆角改为 **12px**',
    messages: [
      { id: 'm1', role: 'user', text: '把按钮改圆润点' },
      { id: 't1', role: 'assistant', kind: 'tool_call', name: 'edit_style', status: 'complete', text: 'Button.css' },
    ],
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
    rect: { left: 400, top: 120, width: 390, height: 500 },
  };
  const viewportRect = { left: 0, top: 0, width: 1280, height: 720 };

  // 阶段 ① pill：使用 MiyooAvatar 品牌 IP 形象（无 Sparkles），干活时外圈套 AgentAuroraGlow，挂在唯一单表面容器内
  const pillHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: createCompanionEntryState({ phase: COMPANION_STATES.PILL, anchor }),
    dispatch: () => {},
    sceneId: 'scene-1',
    isSceneWorking: true,
    viewportRect,
    store,
  }));
  assert.match(pillHtml, /data-testid="companion-morph-surface"[^>]*data-stage="pill"/);
  assert.match(pillHtml, /data-testid="companion-entry-pill"/);
  assert.match(pillHtml, /data-miyoo-avatar=""/);
  assert.match(pillHtml, /data-testid="companion-pill-aurora"/);
  assert.match(pillHtml, /data-has-ask="true"/);
  assert.doesNotMatch(pillHtml, /data-glyph="Sparkles"/);

  // 阶段 ② composer：单一表面切为 stage="composer"，内嵌原生 ChatComposer + 唯一左侧 + 菜单 + ChatComposerDrawer 属性摘要 + ChatSendButton（无下方零散药丸条）
  const composerHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: createCompanionEntryState({
      phase: COMPANION_STATES.COMPOSER,
      anchor,
      lockedSide: 'bottom',
      styleSummary: '已调 圆角、背景色',
      pendingStyleItemIds: ['style:1', 'style:2'],
    }),
    dispatch: () => {},
    sceneId: 'scene-1',
    sceneTitle: '首页',
    viewportRect,
    voice: { availability: { visible: true }, state: { phase: 'idle' } },
    store,
  }));
  assert.match(composerHtml, /data-testid="companion-morph-surface"[^>]*data-stage="composer"/);
  assert.match(composerHtml, /data-testid="companion-entry-composer"/);
  assert.match(composerHtml, /data-testid="companion-plus-trigger"/);
  assert.match(composerHtml, /data-testid="companion-style-summary"/);
  assert.match(composerHtml, /data-testid="companion-voice-trigger"/);
  assert.match(composerHtml, /data-testid="companion-composer-send"/);
  assert.match(composerHtml, /data-testid="companion-hover-bridge"/);
  assert.doesNotMatch(composerHtml, /companion-agent-picker-trigger|companion-skill-picker-trigger|companion-mcp-picker-trigger/);

  // 阶段 ③ session-card：完整复用原生 ChatLayout + ChatMessageList + ChatToolCalls + ChatMessageMetadata + Markdown + ask-user
  const cardHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: createCompanionEntryState({
      phase: COMPANION_STATES.SESSION_CARD,
      anchor,
      lockedSide: 'bottom',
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
  assert.match(cardHtml, /data-testid="companion-morph-surface"[^>]*data-stage="session-card"/);
  assert.match(cardHtml, /data-testid="companion-session-card"/);
  assert.match(cardHtml, /id="turn-turn_100"/);
  assert.match(cardHtml, /data-highlighted="true"/);
  assert.match(cardHtml, /edit_style/);
  assert.match(cardHtml, /data-testid="companion-long-conversation-hint"/);
  assert.match(cardHtml, /data-testid="companion-hold-compare"/);
  assert.match(cardHtml, /data-testid="companion-restore-anchor"/);
  assert.match(cardHtml, /data-testid="companion-verify-item"/);
  assert.match(cardHtml, /data-testid="companion-ask-user-card"/);
  assert.match(cardHtml, /阴影强度选哪档/);

  // 公网评审模式彻底隐藏随行 AI 入口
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

test('[业务] companion-entry：.workspace-statusbar 正确识别为底栏避障且相机 fitView/ResizeObserver 单帧 rAF 重测坐标', async () => {
  const { COMPANION_CHROME_SELECTORS, readCompanionChromeRects } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { observeCompanionPlaneLayout } = await loadBundledModule('src/agents/companion-anchor-dom.mjs', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 1) 验证真实底栏类名 `.workspace-statusbar` 被正确读取，而非拼错的 `.workspace-status-bar`
  assert.equal(COMPANION_CHROME_SELECTORS.bottomBar, '.workspace-statusbar');
  const statusbarRect = { left: 0, top: 676, width: 1280, height: 44, right: 1280, bottom: 720 };
  const toolbarRect = { left: 1228, top: 120, width: 40, height: 360, right: 1268, bottom: 480 };
  const queriedSelectors = [];
  const mockDoc = {
    querySelector(sel) {
      queriedSelectors.push(sel);
      if (sel === '.workspace-statusbar') return { getBoundingClientRect: () => statusbarRect };
      if (sel === '.canvas-controls') return { getBoundingClientRect: () => toolbarRect };
      return null;
    },
  };
  const chromeRects = readCompanionChromeRects(mockDoc);
  assert.deepEqual(chromeRects.bottomBarRect, statusbarRect);
  assert.deepEqual(chromeRects.toolbarRect, toolbarRect);
  assert.equal(queriedSelectors.includes('.workspace-status-bar'), false);
  assert.equal(queriedSelectors.includes('.workspace-statusbar'), true);

  // 2) 验证首屏 fitView 相机 style 变化、ResizeObserver 与画板移动结束均触发单帧 rAF 重测（无 60fps 空转）
  const attrs = new Set();
  const mutCallbacks = [];
  const resizeCallbacks = [];
  const observedTargets = [];
  const flowViewport = { id: 'rf-viewport' };
  const plane = {
    hasAttribute: name => attrs.has(name),
    querySelector: sel => (sel === '.react-flow__viewport' ? flowViewport : null),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  class FakeMutationObserver {
    constructor(cb) { mutCallbacks.push(cb); }
    observe(target) { observedTargets.push(target); }
    disconnect() {}
  }
  class FakeResizeObserver {
    constructor(cb) { resizeCallbacks.push(cb); }
    observe() {}
    disconnect() {}
  }
  const frames = [];
  const gestureEvents = [];
  const remeasures = [];
  const dispose = observeCompanionPlaneLayout({
    plane,
    win: { addEventListener: () => {}, removeEventListener: () => {} },
    onGestureChange: busy => gestureEvents.push(busy),
    onRemeasure: info => remeasures.push(info),
    MutationObserverCtor: FakeMutationObserver,
    ResizeObserverCtor: FakeResizeObserver,
    scheduleFrame: cb => { frames.push(cb); return frames.length; },
    cancelFrame: () => {},
  });

  assert.equal(observedTargets.includes(plane), true);
  assert.equal(observedTargets.includes(flowViewport), true);

  // 模拟首屏 fitView 连续写入相机 CSS 变量与 viewport transform → 合并为 1 帧 rAF 重测
  mutCallbacks[0]();
  mutCallbacks[0]();
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(remeasures.length, 1);
  assert.equal(remeasures[0].bumpLayout, true);

  // 模拟画板拖拽开始 → 抑制重测并派发 GESTURE_START；拖拽结束 → 派发 GESTURE_END 并触发单帧 rAF 重测
  attrs.add('data-board-moving');
  mutCallbacks[0]();
  assert.deepEqual(gestureEvents, [true]);
  assert.equal(frames.length, 0);

  attrs.delete('data-board-moving');
  mutCallbacks[0]();
  assert.deepEqual(gestureEvents, [true, false]);
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(remeasures.length, 2);

  // 模拟 ResizeObserver 触发 → 调度单帧 rAF 重测
  resizeCallbacks[0]();
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(remeasures.length, 3);

  dispose();
});
