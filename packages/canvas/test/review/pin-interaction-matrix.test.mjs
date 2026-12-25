import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_STATES,
  PIN_POPOVER_ENTER_DURATION_S,
  PIN_POPOVER_MOTION_DURATION_S,
  createCompanionEntryState,
  reduceCompanionEntry,
  resolvePinPopoverMotion,
} from '../../src/agents/companion-entry-model.mjs';
import { PIN_POPOVER_DEFAULT_PIN_SIZE } from '../../src/agents/companion-pin-popover-model.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';
import {
  PIN_LIFECYCLES,
  PIN_PLACEMENTS,
  derivePinVisualState,
  deriveUnifiedAvatarPins,
} from '../../src/review/unified-avatar-pin-model.mjs';
import {
  HOVER_PREVIEW_LEAVE_DELAY_MS,
  PIN_HOVER_PREVIEW_MAX_WIDTH,
  PIN_MATRIX_STATES,
  buildPinHoverPreviewModel,
  classifyPinMatrixState,
  resolvePinMatrixInteraction,
} from '../../src/review/pin-interaction-matrix.mjs';

test('[业务] 气泡 7 态交互矩阵：全部 7 种状态精确分类、Hover 唯一同构轻预览与 Click 全量进完整会话卡', () => {
  assert.equal(PIN_POPOVER_DEFAULT_PIN_SIZE, 34);
  assert.equal(HOVER_PREVIEW_LEAVE_DELAY_MS, 120);
  assert.ok(PIN_HOVER_PREVIEW_MAX_WIDTH <= 280);

  const fixtures = [
    {
      expectedState: PIN_MATRIX_STATES.FREE_CANVAS_PARKED,
      pin: { id: 'free-1', targetKind: 'free-canvas', text: '把这里做成深色卡片' },
      expectBadge: '草稿',
      expectTone: 'neutral',
      expectHeadline: '把这里做成深色卡片',
      expectSubtext: '',
    },
    {
      expectedState: PIN_MATRIX_STATES.DRAFT_STYLE,
      pin: {
        id: 'pin:style',
        placement: PIN_PLACEMENTS.ELEMENT,
        lifecycle: PIN_LIFECYCLES.DRAFT,
        items: [{ id: 's1', kind: 'style', status: 'pending', prop: 'borderRadius', label: '圆角', before: '4px', after: '12px' }],
      },
      expectBadge: '待发送',
      expectTone: 'accent',
      expectHeadline: '已调 圆角',
      expectSubtext: '',
    },
    {
      expectedState: PIN_MATRIX_STATES.DRAFT_COMMENT,
      pin: {
        id: 'pin:comment',
        placement: PIN_PLACEMENTS.ELEMENT,
        lifecycle: PIN_LIFECYCLES.DRAFT,
        items: [{ id: 'c1', kind: 'comment', status: 'pending', text: '按钮文案太长了' }],
      },
      expectBadge: '待发送',
      expectTone: 'neutral',
      expectHeadline: '按钮文案太长了',
      expectSubtext: '',
    },
    {
      expectedState: PIN_MATRIX_STATES.WORKING,
      pin: {
        id: 'pin:work',
        placement: PIN_PLACEMENTS.CANVAS,
        lifecycle: PIN_LIFECYCLES.WORKING,
        agentId: 'ag-1',
        turnId: 'turn_work',
        items: [{ id: 'p1', kind: 'prompt', status: 'notified', turnId: 'turn_work', text: '重排卡片' }],
      },
      expectBadge: '处理中',
      expectTone: 'working',
      expectHeadline: '重排卡片',
      expectSubtext: '正在更新网格间距…',
    },
    {
      expectedState: PIN_MATRIX_STATES.NEEDS_YOU,
      pin: {
        id: 'pin:ask',
        placement: PIN_PLACEMENTS.BOARD,
        lifecycle: PIN_LIFECYCLES.WORKING,
        hasPendingAsk: true,
        turnId: 'turn_ask',
        items: [{ id: 'p2', kind: 'prompt', status: 'acked', turnId: 'turn_ask', text: '调整顶部导航配色' }],
      },
      expectBadge: '等你确认',
      expectTone: 'warning',
      expectHeadline: '调整顶部导航配色',
      expectSubtext: '确认采用深色顶栏吗？',
    },
    {
      expectedState: PIN_MATRIX_STATES.AWAITING_VERIFY,
      pin: {
        id: 'pin:done',
        placement: PIN_PLACEMENTS.ELEMENT,
        lifecycle: PIN_LIFECYCLES.AWAITING_VERIFY,
        sceneId: 'b-1',
        route: '/detail',
        selector: '.hero',
        turnId: 'turn_done',
        anchor: { version: 2, anchorId: 'anc_done', topology: { boardId: 'b-1', route: '/detail' }, 'x-trust-domain': 'local' },
        doneStyleItems: [{ id: 's2', kind: 'style', status: 'done', prop: 'padding' }],
        items: [{ id: 'p3', kind: 'prompt', status: 'done', turnId: 'turn_done', text: '加大留白' }],
      },
      expectBadge: '待验证',
      expectTone: 'success',
      expectHeadline: '加大留白',
      expectSubtext: '',
    },
    {
      expectedState: PIN_MATRIX_STATES.ERROR,
      pin: {
        id: 'pin:err',
        placement: PIN_PLACEMENTS.BOARD,
        lifecycle: PIN_LIFECYCLES.ERROR,
        hasDeliveryError: true,
        errorMessage: '直发等待未成功完成，修改已退回',
        turnId: 'turn_err',
        items: [{ id: 'p4', kind: 'prompt', status: 'pending', turnId: 'turn_err', text: '把头图背景改成柔和渐变' }],
      },
      expectBadge: '已退回',
      expectTone: 'danger',
      expectHeadline: '把头图背景改成柔和渐变',
      expectSubtext: '发送超时未响应，已退回待发送，请换个会话重试',
    },
  ];

  const context = {
    agents: [{ agentId: 'ag-1', displayName: 'Claude' }],
    askUserQueue: [{ askId: 'ask_1', status: 'pending', turnId: 'turn_ask', question: '确认采用深色顶栏吗？' }],
    streamingByTurn: { turn_work: { progress: '正在更新网格间距…', status: 'streaming' } },
    turnsByScene: {
      'scene-1': [
        { turnId: 'turn_done', status: 'replied', replyExcerpt: '已将卡片内边距调整为 16px' },
      ],
    },
    sceneId: 'scene-1',
  };

  for (const row of fixtures) {
    assert.equal(classifyPinMatrixState(row.pin), row.expectedState);

    const preview = buildPinHoverPreviewModel(row.pin, context);
    assert.equal(preview.state, row.expectedState);
    assert.equal(preview.badge, row.expectBadge);
    assert.equal(preview.tone, row.expectTone);
    assert.equal(preview.headline, row.expectHeadline);
    assert.equal(preview.subtext, row.expectSubtext);
    // 全 7 态严禁右上角提示废话、Hover 内撤销钮与 diff 特化分支
    assert.equal(preview.hint, '');
    assert.equal(preview.showUndoStyle, false);
    assert.deepEqual(preview.diffs, []);
    assert.notEqual(preview.badge, 'Claude');

    // Hover 7 态一律仅出轻预览条：绝不弹 420px Chat、绝不触发路由跳页或弹窗回放
    const hoverPlan = resolvePinMatrixInteraction({
      eventType: 'hover',
      pin: row.pin,
      currentRoute: '/home',
      anchorVisible: false,
    });
    assert.equal(hoverPlan.openHoverPreview, true);
    assert.equal(hoverPlan.openSessionCard, false);
    assert.equal(hoverPlan.openComposer, false);
    assert.equal(hoverPlan.openFreeDraft, false);
    assert.equal(hoverPlan.locked, false);
    assert.equal(hoverPlan.shouldRestoreAnchor, false);
    assert.equal(hoverPlan.clearStyleItems.length, 0);

    // Click 全 7 态统一进入完整态会话卡（session-card），零极简胶囊分叉
    const clickPlan = resolvePinMatrixInteraction({
      eventType: 'click',
      pin: row.pin,
      currentRoute: '/home',
      anchorVisible: false,
    });
    assert.equal(clickPlan.openHoverPreview, false);
    assert.equal(clickPlan.locked, true);
    assert.equal(clickPlan.openSessionCard, true);
    assert.equal(clickPlan.openComposer, false);
    assert.equal(clickPlan.openFreeDraft, false);
    assert.equal(clickPlan.targetPhase, 'session-card');
    if (row.expectedState === PIN_MATRIX_STATES.DRAFT_STYLE) {
      assert.equal(clickPlan.styleSummary, '已调 圆角');
      assert.equal(clickPlan.styleDiffs.length, 1);
      assert.deepEqual(clickPlan.pendingStyleItemIds, ['s1']);
    }
    if (row.expectedState === PIN_MATRIX_STATES.FREE_CANVAS_PARKED) {
      assert.equal(clickPlan.draftId, 'free-1');
      assert.equal(clickPlan.draftText, '把这里做成深色卡片');
    }
    if (row.expectedState === PIN_MATRIX_STATES.AWAITING_VERIFY) {
      assert.equal(clickPlan.shouldRestoreAnchor, true);
      assert.equal(clickPlan.clearStyleItems.length, 1);
    }
  }
});

test('[业务] 气泡 7 态视觉与轻预览组件：直发失败保留用户原改动+退回说明，全 7 态 Hover 无 hint/无撤销/无 diffs 且 <= 280px', async () => {
  const pins = deriveUnifiedAvatarPins({
    changeItems: [
      { id: 'prompt:fail-1', kind: 'prompt', sceneId: 'b-home', status: 'pending', text: '把顶栏对齐' },
    ],
    changeBatches: [
      {
        batchId: 'batch-fail-1',
        status: 'delivery_failed',
        deliveryState: 'failed_not_sent',
        itemIds: ['prompt:fail-1'],
        errorMessage: '直发等待未成功完成，修改已退回「待发送」',
        updatedAt: '2026-12-24T12:00:00.000Z',
      },
    ],
  });
  assert.equal(pins.length, 1);
  assert.equal(pins[0].lifecycle, PIN_LIFECYCLES.ERROR);
  assert.equal(pins[0].hasDeliveryError, true);
  assert.deepEqual(derivePinVisualState(pins[0]), { mode: 'avatar', status: 'error' });

  const { PinHoverPreviewSurface } = await loadBundledModule('src/review/pin-hover-preview.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const stylePin = {
    id: 'pin:style-preview',
    placement: PIN_PLACEMENTS.ELEMENT,
    lifecycle: PIN_LIFECYCLES.DRAFT,
    items: [
      { id: 'st-1', kind: 'style', status: 'pending', prop: 'borderRadius', label: '圆角', before: '4px', after: '16px' },
    ],
  };
  const styleHtml = renderToStaticMarkup(React.createElement(PinHoverPreviewSurface, {
    hovered: { kind: 'pin', pin: stylePin, screenPoint: { x: 640, y: 480 }, anchorVisible: true },
    viewportRect: { left: 0, top: 0, width: 1280, height: 800 },
  }));
  assert.match(styleHtml, /data-testid="pin-hover-preview"/);
  assert.match(styleHtml, /data-matrix-state="draft-style"/);
  assert.match(styleHtml, /data-testid="pin-hover-preview-badge">待发送</);
  assert.match(styleHtml, /data-testid="pin-hover-preview-headline">已调 圆角</);
  assert.doesNotMatch(styleHtml, /pin-hover-preview-hint/);
  assert.doesNotMatch(styleHtml, /pin-hover-preview-undo/);
  assert.doesNotMatch(styleHtml, /pin-hover-preview-diffs/);
  assert.doesNotMatch(styleHtml, /data-testid="companion-session-card"/);

  // ERROR 态：主行展示用户原改动摘要，次级 subtext 展示大白话退回说明
  const errorHtml = renderToStaticMarkup(React.createElement(PinHoverPreviewSurface, {
    hovered: { kind: 'pin', pin: pins[0], screenPoint: { x: 640, y: 480 }, anchorVisible: true },
    viewportRect: { left: 0, top: 0, width: 1280, height: 800 },
  }));
  assert.match(errorHtml, /data-matrix-state="error"/);
  assert.match(errorHtml, /data-testid="pin-hover-preview-badge">已退回</);
  assert.match(errorHtml, /data-testid="pin-hover-preview-headline">把顶栏对齐</);
  assert.match(errorHtml, /data-testid="pin-hover-preview-subtext">发送超时未响应，已退回待发送，请换个会话重试</);
  assert.doesNotMatch(errorHtml, /pin-hover-preview-hint/);
  assert.doesNotMatch(errorHtml, /pin-hover-preview-undo/);

  // OPEN_SESSION_CARD 必须承接并保留样式明细与 pendingStyleItemIds，切换非样式气泡或关闭时清空
  const stylePinAnchor = { kind: COMPANION_ANCHOR_KINDS.PIN, boardId: 'b-1', anchorId: 'anc-style', point: { x: 640, y: 480 } };
  let cardState = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'OPEN_SESSION_CARD',
    anchor: stylePinAnchor,
    pinId: 'pin:style-preview',
    locked: true,
    styleSummary: '已调 圆角',
    styleDiffs: [{ label: '圆角', before: '4px', after: '16px' }],
    pendingStyleItemIds: ['st-1'],
  });
  assert.equal(cardState.phase, COMPANION_STATES.SESSION_CARD);
  assert.equal(cardState.styleSummary, '已调 圆角');
  assert.equal(cardState.styleDiffs.length, 1);
  assert.deepEqual(cardState.pendingStyleItemIds, ['st-1']);
  cardState = reduceCompanionEntry(cardState, {
    type: 'OPEN_SESSION_CARD',
    anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, boardId: 'b-1', anchorId: 'anc-other', point: { x: 500, y: 300 } },
    pinId: 'pin:other',
    locked: true,
  });
  assert.equal(cardState.styleSummary, null);
  assert.deepEqual(cardState.styleDiffs, []);
  assert.deepEqual(cardState.pendingStyleItemIds, []);
});

test('[业务] companion-session-card：失败/退回消息严禁显示 Delivered 双勾，拉开用户/系统/报错气泡语义', async () => {
  const { CompanionSessionCard, resolveTurnPresentation } = await loadBundledModule('src/agents/companion-session-card.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 纯函数校验失败/退回与正常/系统提示三态分流（旧黑话自动归一化为大白话，且不再附加重复 errorBadge）
  const failedPres = resolveTurnPresentation({
    turnId: 't_fail',
    status: 'failed',
    replyExcerpt: '直发等待未成功完成，修改已退回「待发送」',
  });
  assert.equal(failedPres.tone, 'error');
  assert.equal(failedPres.status, undefined);
  assert.equal(failedPres.errorBadge, null);
  assert.equal(failedPres.assistantText, '发送超时未响应，已退回待发送，请换个会话重试');

  const legacyReturnedPres = resolveTurnPresentation({
    turnId: 't_legacy_return',
    status: 'replied',
    replyExcerpt: '直发等待未成功完成，修改已退回，请改发其他会话',
  });
  assert.equal(legacyReturnedPres.tone, 'error');
  assert.equal(legacyReturnedPres.status, undefined);

  const systemPres = resolveTurnPresentation({
    turnId: 't_sys',
    status: 'info',
    systemNotice: '已自动切换到本场景最新会话',
  });
  assert.equal(systemPres.tone, 'system');
  assert.equal(systemPres.status, undefined);

  const okPres = resolveTurnPresentation({
    turnId: 't_ok',
    status: 'replied',
    replyExcerpt: '已完成间距优化',
  });
  assert.equal(okPres.tone, 'assistant');
  assert.equal(okPres.status, 'delivered');

  // P2-2：普通 AI 正常回复中提及“发送失败/已退回”绝不误标为 error，也不丢失 delivered
  const normalMentionPres = resolveTurnPresentation({
    turnId: 't_normal_mention',
    status: 'replied',
    replyExcerpt: '已修复发送失败时的重试提示文案，并调整了已退回卡片的间距',
  });
  assert.equal(normalMentionPres.tone, 'assistant');
  assert.equal(normalMentionPres.status, 'delivered');

  // 系统退回模板前缀仍精准识别为 error 且绝无 Delivered
  const returnedPrefixPres = resolveTurnPresentation({
    turnId: 't_returned_prefix',
    status: 'replied',
    replyExcerpt: '直发等待未成功完成，修改已退回「待发送」',
  });
  assert.equal(returnedPrefixPres.tone, 'error');
  assert.equal(returnedPrefixPres.status, undefined);

  const store = createCompanionStreamStore();
  store.upsertSceneTurns('scene-err', [{
    turnId: 'turn_err_1',
    status: 'failed',
    replyExcerpt: '直发等待未成功完成，修改已退回「待发送」',
    messages: [{ id: 'u1', role: 'user', text: '[page-index] 把顶栏高度改到 48px' }],
    createdAt: '2026-12-24T12:00:00.000Z',
  }]);

  const html = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-err',
    onSendFollowUp: () => {},
    onClose: () => {},
    store,
  }));
  assert.match(html, /data-bubble-tone="user"/);
  assert.match(html, /csc-bubble--user/);
  assert.match(html, /把顶栏高度改到 48px/);
  assert.doesNotMatch(html, /\[page-index\]/, '用户气泡不得裸露内部 [page-index]');
  assert.match(html, /data-bubble-tone="error"/);
  assert.match(html, /csc-bubble--error/);
  assert.match(html, /data-testid="csc-error-notice"/);
  assert.match(html, /发送超时未响应，已退回待发送，请换个会话重试/);
  assert.doesNotMatch(html, /data-testid="csc-turn-error-status"/, '不再重复渲染下方红字状态行');
  assert.doesNotMatch(html, /Delivered/i);
});

test('[业务] 气泡浮层 160ms 原位入场 + 190ms 镜像回缩动效 + Click 锁定防滑出关闭 + 收起恢复底层 AI 悬浮球', async () => {
  // 1) 气泡浮层从原 34×34px 气泡中心连续形变展开与镜像回缩（首帧 opacity: 1 零毛玻璃闪烁）
  assert.ok(PIN_POPOVER_ENTER_DURATION_S >= 0.14 && PIN_POPOVER_ENTER_DURATION_S <= 0.18);
  assert.ok(PIN_POPOVER_MOTION_DURATION_S >= 0.18 && PIN_POPOVER_MOTION_DURATION_S <= 0.2);
  const topMotion = resolvePinPopoverMotion({ side: 'top', reduced: false });
  assert.equal(topMotion.initial.opacity, 1);
  assert.ok(topMotion.initial.scale < 0.5);
  assert.equal(topMotion.initial.x, 0);
  assert.equal(topMotion.initial.y, 24);
  assert.equal(topMotion.transition.type, 'spring');
  assert.equal(topMotion.exit.opacity, 0);
  assert.ok(topMotion.exit.scale < 0.5);
  assert.equal(topMotion.exit.y, 24);
  assert.equal(topMotion.exit.transition.duration, PIN_POPOVER_MOTION_DURATION_S);

  const reducedMotion = resolvePinPopoverMotion({ side: 'top', reduced: true });
  assert.equal(reducedMotion.initial.scale, 1);
  assert.equal(reducedMotion.exit.scale, 1);

  // 1.5) P0-1 & P2-1：PinHoverPreviewSurface 使用 role="region" 可移入点击，且指针豁免仅限轻预览自身/桥接热区/当前激活气泡，不豁免随行悬浮球
  const { PinHoverPreviewSurface, isPinHoverPreviewPointerInside } = await loadBundledModule('src/review/pin-hover-preview.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const previewHtml = renderToStaticMarkup(React.createElement(PinHoverPreviewSurface, {
    hovered: {
      kind: 'pin',
      pin: {
        id: 'pin-a',
        placement: PIN_PLACEMENTS.ELEMENT,
        lifecycle: PIN_LIFECYCLES.DRAFT,
        items: [{ id: 'st-1', kind: 'style', status: 'pending', prop: 'borderRadius', label: '圆角', before: '4px', after: '12px' }],
      },
      screenPoint: { x: 420, y: 360 },
      anchorVisible: true,
    },
    viewportRect: { left: 0, top: 0, width: 1440, height: 900 },
    onClickCard: () => {},
    onUndoPendingStyles: () => {},
  }));
  assert.match(previewHtml, /role="region"/);
  assert.doesNotMatch(previewHtml, /role="tooltip"/);
  assert.equal(isPinHoverPreviewPointerInside({ closest: s => (s.includes('pin-hover-preview') ? {} : null) }, 'pin-a'), true);
  assert.equal(isPinHoverPreviewPointerInside({ closest: s => (s.includes('unified-avatar-pin') ? { getAttribute: () => 'pin-a' } : null) }, 'pin-a'), true);
  assert.equal(isPinHoverPreviewPointerInside({ closest: s => (s.includes('unified-avatar-pin') ? { getAttribute: () => 'pin-b' } : null) }, 'pin-a'), false);
  assert.equal(isPinHoverPreviewPointerInside({ closest: s => (s.includes('companion-entry-portal') ? {} : null) }, 'pin-a'), false);

  // 2) 从选中画板悬浮球 -> Click 气泡打开 Chat -> 切回极简胶囊 -> 收起后必须立即恢复底层 pill 悬浮球不消失
  const boardAnchor = { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-1', rect: { left: 320, top: 120, width: 390, height: 600 } };
  const pinAnchor = { kind: COMPANION_ANCHOR_KINDS.PIN, boardId: 'b-1', point: { x: 480, y: 360 } };

  let state = reduceCompanionEntry(createCompanionEntryState(), { type: 'SET_ANCHOR', anchor: boardAnchor });
  assert.equal(state.phase, COMPANION_STATES.PILL);

  state = reduceCompanionEntry(state, { type: 'OPEN_SESSION_CARD', anchor: pinAnchor, pinId: 'pin:b-1', locked: true });
  assert.equal(state.phase, COMPANION_STATES.SESSION_CARD);
  assert.equal(state.pinLocked, true);
  assert.deepEqual(state.baseAnchor, boardAnchor);

  // Click 锁定态：鼠标移出绝不自动关闭
  state = reduceCompanionEntry(state, { type: 'POINTER_LEAVE' });
  assert.equal(state.phase, COMPANION_STATES.SESSION_CARD);

  // Chat 内点「切回极简输入」仍保持 pinLocked 与 baseAnchor
  state = reduceCompanionEntry(state, { type: 'OPEN_COMPOSER', side: 'top' });
  assert.equal(state.phase, COMPANION_STATES.COMPOSER);
  assert.equal(state.pinLocked, true);
  assert.deepEqual(state.baseAnchor, boardAnchor);

  // 点关闭/Esc/外部收起后：立即恢复底层画板 AI 悬浮球（pill）
  state = reduceCompanionEntry(state, { type: 'DISMISS' });
  assert.equal(state.phase, COMPANION_STATES.PILL);
  assert.deepEqual(state.anchor, boardAnchor);
  assert.equal(state.focusPinId, null);
  assert.equal(state.pinLocked, false);

  // 3) AI 悬浮球入口：Chat 点最小化（OPEN_COMPOSER locked: true）后稳稳停留胶囊态，鼠标移出绝不秒关
  let pillState = reduceCompanionEntry(createCompanionEntryState(), { type: 'SET_ANCHOR', anchor: boardAnchor });
  pillState = reduceCompanionEntry(pillState, { type: 'OPEN_SESSION_CARD', side: 'right' });
  assert.equal(pillState.phase, COMPANION_STATES.SESSION_CARD);
  pillState = reduceCompanionEntry(pillState, { type: 'OPEN_COMPOSER', side: 'right', locked: true });
  assert.equal(pillState.phase, COMPANION_STATES.COMPOSER);
  assert.equal(pillState.pinLocked, true);
  // 鼠标因卡片变矮落到胶囊外触发 POINTER_LEAVE → 必须保持 COMPOSER 不进 HOVER_LEAVING
  pillState = reduceCompanionEntry(pillState, { type: 'POINTER_LEAVE' });
  assert.equal(pillState.phase, COMPANION_STATES.COMPOSER);
  // 点外部/Esc/DISMISS 后才收起回 PILL 并解除锁定
  pillState = reduceCompanionEntry(pillState, { type: 'DISMISS' });
  assert.equal(pillState.phase, COMPANION_STATES.PILL);
  assert.equal(pillState.pinLocked, false);
});

test('[业务] 空格平移后同步松手光标 lastPointerPoint（普通 pointermove 绝不逃跑）+ COMMENT_PIN_SIZE = 34', async () => {
  const { COMMENT_PIN_SIZE, bindCompanionPointerTracker } = await import('../../src/agents/companion-entry-model.mjs');
  assert.equal(COMMENT_PIN_SIZE, 34);

  const listeners = new Map();
  const fakeWin = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: type => listeners.delete(type),
  };
  let spacePanning = false;
  const fakeDoc = {
    querySelector: sel => (sel === '.canvas-plane[data-space-pan]' && spacePanning ? {} : null),
  };
  const committed = [];
  let currentState = createCompanionEntryState({ phase: COMPANION_STATES.PILL });
  const dispose = bindCompanionPointerTracker({
    win: fakeWin,
    doc: fakeDoc,
    getState: () => currentState,
    onCommitPoint: (pt, meta) => committed.push({ ...pt, fromSpacePan: Boolean(meta?.fromSpacePan) }),
  });

  // 普通 pointermove 绝不触发提交（防 hover 圆球逃跑）
  listeners.get('pointermove')({ clientX: 500, clientY: 300 });
  assert.equal(committed.length, 0);

  // 按住空格拖动画布：pointerup 与 keyup(Space) 均把松手后光标同步写入 lastPointerPoint
  spacePanning = true;
  currentState = createCompanionEntryState({ phase: COMPANION_STATES.HIDDEN, gestureSuppressed: true });
  listeners.get('keydown')({ code: 'Space', key: ' ' });
  listeners.get('pointermove')({ clientX: 740, clientY: 460 });
  listeners.get('pointerup')({ clientX: 742, clientY: 465 });
  assert.deepEqual(committed.at(-1), { x: 742, y: 465, fromSpacePan: true });

  spacePanning = false;
  listeners.get('pointermove')({ clientX: 760, clientY: 480 });
  listeners.get('keyup')({ code: 'Space', key: ' ' });
  assert.deepEqual(committed.at(-1), { x: 760, y: 480, fromSpacePan: true });

  // 已展开态（COMPOSER）松空格不误刷
  const countBefore = committed.length;
  currentState = createCompanionEntryState({ phase: COMPANION_STATES.COMPOSER, gestureSuppressed: false });
  listeners.get('keydown')({ code: 'Space', key: ' ' });
  listeners.get('keyup')({ code: 'Space', key: ' ' });
  assert.equal(committed.length, countBefore);

  // 失焦 blur 重置 spacePanActive，避免切窗口后普通 pointerup 误触同步
  currentState = createCompanionEntryState({ phase: COMPANION_STATES.PILL, gestureSuppressed: false });
  listeners.get('keydown')({ code: 'Space', key: ' ' });
  listeners.get('blur')();
  listeners.get('pointermove')({ clientX: 900, clientY: 500 });
  listeners.get('pointerup')({ clientX: 905, clientY: 505 });
  assert.equal(committed.length, countBefore);

  dispose();
  assert.equal(listeners.has('blur'), false);
});

test('[业务] CompanionSessionCard：顶栏与独立滚动裁切壳隔离边界，且支持待发样式无字直发与自由草稿预填', async () => {
  const { CompanionSessionCard } = await loadBundledModule('src/agents/companion-session-card.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const store = createCompanionStreamStore();
  // 1) 待发样式态：顶栏与 csc-body 独立分离、完整态可见样式前后值明细与撤销钮，且无字时发送按钮不禁用
  const styleCardHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-style',
    styleSummary: '已调 圆角',
    styleDiffs: [{ label: '圆角', before: '4px', after: '16px' }],
    pendingStyleItemIds: ['st-1'],
    onUndoPendingStyles: () => {},
    onSendFollowUp: () => true,
    store,
  }));
  const headerCloseIdx = styleCardHtml.indexOf('</header>');
  const bodyIdx = styleCardHtml.indexOf('data-testid="csc-body"');
  const layoutIdx = styleCardHtml.indexOf('csc-layout');
  assert.ok(headerCloseIdx > 0 && bodyIdx > headerCloseIdx && layoutIdx > bodyIdx, 'csc-body 必须位于 csc-header 之后且包裹 csc-layout');
  assert.match(styleCardHtml, /data-testid="companion-style-diffs"/);
  assert.match(styleCardHtml, /data-testid="companion-style-undo"/);
  assert.doesNotMatch(styleCardHtml, /data-testid="companion-followup-send"[^>]*disabled/);

  // 2) 自由画布停泊草稿态：预填正文到追问输入框
  const freeCardHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-free',
    initialFollowUpText: '把这里做成深色卡片',
    initialFollowUpKey: 'free-1',
    onSendFollowUp: () => true,
    store,
  }));
  assert.match(freeCardHtml, /把这里做成深色卡片/);
});
