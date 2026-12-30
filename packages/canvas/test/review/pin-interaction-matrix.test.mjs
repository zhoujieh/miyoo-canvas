import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildAndStop, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const canvasRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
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
  PIN_HOVER_ARM_DELAY_MS,
  PIN_HOVER_PREVIEW_MAX_WIDTH,
  PIN_MATRIX_STATES,
  buildPinCapsuleContextModel,
  buildPinHoverPreviewModel,
  classifyPinMatrixState,
  isSessionPinMatrixState,
  resolvePinMatrixInteraction,
} from '../../src/review/pin-interaction-matrix.mjs';

test('[业务] 气泡 7 态交互矩阵：全部 7 种状态精确分类、Hover 统一原地形变胶囊输入框与 Click 全量进完整会话卡', () => {
  assert.equal(PIN_POPOVER_DEFAULT_PIN_SIZE, 34);
  assert.equal(HOVER_PREVIEW_LEAVE_DELAY_MS, 120);
  assert.equal(PIN_HOVER_ARM_DELAY_MS, 130);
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
      pin: { id: 'pin:style', placement: PIN_PLACEMENTS.ELEMENT, lifecycle: PIN_LIFECYCLES.DRAFT, items: [{ id: 's1', kind: 'style', status: 'pending', prop: 'borderRadius', label: '圆角', before: '4px', after: '12px' }] },
      expectBadge: '待发送', expectTone: 'accent', expectHeadline: '已调 圆角', expectSubtext: '',
    },
    {
      expectedState: PIN_MATRIX_STATES.DRAFT_COMMENT,
      pin: { id: 'pin:comment', placement: PIN_PLACEMENTS.ELEMENT, lifecycle: PIN_LIFECYCLES.DRAFT, items: [{ id: 'c1', kind: 'comment', status: 'pending', text: '按钮文案太长了' }] },
      expectBadge: '待发送', expectTone: 'neutral', expectHeadline: '按钮文案太长了', expectSubtext: '',
    },
    {
      expectedState: PIN_MATRIX_STATES.WORKING,
      pin: { id: 'pin:work', placement: PIN_PLACEMENTS.CANVAS, lifecycle: PIN_LIFECYCLES.WORKING, agentId: 'ag-1', turnId: 'turn_work', items: [{ id: 'p1', kind: 'prompt', status: 'notified', turnId: 'turn_work', text: '重排卡片' }] },
      expectBadge: '处理中', expectTone: 'working', expectHeadline: '重排卡片', expectSubtext: '正在更新网格间距…',
    },
    {
      expectedState: PIN_MATRIX_STATES.NEEDS_YOU,
      pin: { id: 'pin:ask', placement: PIN_PLACEMENTS.BOARD, lifecycle: PIN_LIFECYCLES.WORKING, hasPendingAsk: true, turnId: 'turn_ask', items: [{ id: 'p2', kind: 'prompt', status: 'acked', turnId: 'turn_ask', text: '调整顶部导航配色' }] },
      expectBadge: '等你确认', expectTone: 'warning', expectHeadline: '调整顶部导航配色', expectSubtext: '确认采用深色顶栏吗？',
    },
    {
      expectedState: PIN_MATRIX_STATES.AWAITING_VERIFY,
      pin: {
        id: 'pin:done', placement: PIN_PLACEMENTS.ELEMENT, lifecycle: PIN_LIFECYCLES.AWAITING_VERIFY, sceneId: 'b-1', route: '/detail', selector: '.hero', turnId: 'turn_done',
        anchor: { version: 2, anchorId: 'anc_done', topology: { boardId: 'b-1', route: '/detail' }, 'x-trust-domain': 'local' },
        doneStyleItems: [{ id: 's2', kind: 'style', status: 'done', prop: 'padding' }],
        items: [{ id: 'p3', kind: 'prompt', status: 'done', turnId: 'turn_done', text: '加大留白' }],
      },
      expectBadge: '待验证', expectTone: 'success', expectHeadline: '加大留白', expectSubtext: '',
    },
    {
      expectedState: PIN_MATRIX_STATES.ERROR,
      pin: { id: 'pin:err', placement: PIN_PLACEMENTS.BOARD, lifecycle: PIN_LIFECYCLES.ERROR, hasDeliveryError: true, errorMessage: '直发等待未成功完成，修改已退回', turnId: 'turn_err', items: [{ id: 'p4', kind: 'prompt', status: 'pending', turnId: 'turn_err', text: '把头图背景改成柔和渐变' }] },
      expectBadge: '已退回', expectTone: 'danger', expectHeadline: '把头图背景改成柔和渐变', expectSubtext: '发送超时未响应，已退回待发送，请换个会话重试',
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

    // Hover：已修改待验证气泡（AWAITING_VERIFY）直接展开完整态会话卡（解锁态，移出可自动收起）；其余态原地形变为胶囊输入框（composer），均绝不触发路由跳页或弹窗回放
    const hoverPlan = resolvePinMatrixInteraction({
      eventType: 'hover',
      pin: row.pin,
      currentRoute: '/home',
      anchorVisible: false,
    });
    const expectDirectCard = row.expectedState === PIN_MATRIX_STATES.AWAITING_VERIFY;
    assert.equal(hoverPlan.openHoverPreview, false);
    assert.equal(hoverPlan.openComposer, !expectDirectCard);
    assert.equal(hoverPlan.openSessionCard, expectDirectCard);
    assert.equal(hoverPlan.openFreeDraft, false);
    assert.equal(hoverPlan.locked, false);
    assert.equal(hoverPlan.targetPhase, expectDirectCard ? 'session-card' : 'composer');
    assert.equal(hoverPlan.shouldRestoreAnchor, false);
    assert.equal(hoverPlan.clearStyleItems.length, 0);
    if (row.expectedState === PIN_MATRIX_STATES.FREE_CANVAS_PARKED) {
      assert.equal(hoverPlan.draftId, 'free-1');
      assert.equal(hoverPlan.draftText, '把这里做成深色卡片');
      assert.equal(hoverPlan.isUnsentDraft, true);
    }
    if (row.expectedState === PIN_MATRIX_STATES.DRAFT_COMMENT) {
      assert.equal(hoverPlan.draftText, '按钮文案太长了');
      assert.equal(hoverPlan.isUnsentDraft, true);
    }
    if (row.expectedState === PIN_MATRIX_STATES.DRAFT_STYLE) {
      assert.equal(hoverPlan.styleSummary, '已调 圆角');
      assert.equal(hoverPlan.isUnsentDraft, true);
    }
    if (isSessionPinMatrixState(row.expectedState)) {
      assert.equal(hoverPlan.isUnsentDraft, false);
      assert.ok(buildPinCapsuleContextModel(row.pin, context));
    } else {
      assert.equal(buildPinCapsuleContextModel(row.pin, context), null);
    }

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

  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const store = createCompanionStreamStore();
  const stylePin = {
    id: 'pin:style-preview',
    placement: PIN_PLACEMENTS.ELEMENT,
    lifecycle: PIN_LIFECYCLES.DRAFT,
    items: [
      { id: 'st-1', kind: 'style', status: 'pending', prop: 'borderRadius', label: '圆角', before: '4px', after: '16px' },
    ],
  };
  const styleHoverPlan = resolvePinMatrixInteraction({ eventType: 'hover', pin: stylePin });
  const styleHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: createCompanionEntryState({
      phase: COMPANION_STATES.COMPOSER,
      focusPinId: stylePin.id,
      anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, boardId: 'b-home', point: { x: 640, y: 480 }, isUnsentDraft: true },
      styleSummary: styleHoverPlan.styleSummary,
      styleDiffs: styleHoverPlan.styleDiffs,
      pendingStyleItemIds: styleHoverPlan.pendingStyleItemIds,
    }),
    focusPin: stylePin,
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect: { left: 0, top: 0, width: 1280, height: 800 },
    onUndoPendingStyles: () => {},
    onDeleteDraftPin: () => {},
    store,
  }));
  assert.match(styleHtml, /data-testid="companion-entry-composer"/);
  assert.match(styleHtml, /data-testid="companion-style-diffs"/);
  assert.match(styleHtml, /data-testid="companion-agent-trigger"/);
  assert.doesNotMatch(styleHtml, /data-testid="companion-pin-expand-chat"/);
  assert.match(styleHtml, /data-testid="companion-delete-draft"/);
  assert.doesNotMatch(styleHtml, /data-testid="pin-hover-preview"/);

  // ERROR 会话态 Hover 胶囊：去掉顶部摘要条与 Agent 选择器，左侧单坑位展示 Maximize2 展开完整对话按钮，且不渲染草稿删除按钮
  const errorHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: createCompanionEntryState({
      phase: COMPANION_STATES.COMPOSER,
      focusPinId: pins[0].id,
      anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, boardId: 'b-home', point: { x: 640, y: 480 } },
    }),
    focusPin: pins[0],
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect: { left: 0, top: 0, width: 1280, height: 800 },
    onDeleteDraftPin: () => {},
    store,
  }));
  assert.doesNotMatch(errorHtml, /data-testid="companion-pin-context"/);
  assert.doesNotMatch(errorHtml, /data-testid="companion-agent-trigger"/);
  assert.match(errorHtml, /data-testid="companion-pin-expand-chat"[^>]*>[\s\S]*data-glyph="Maximize2"/);
  assert.doesNotMatch(errorHtml, /data-testid="companion-delete-draft"/);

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
  assert.doesNotMatch(html, /csc-bubble--user/);
  assert.match(html, /把顶栏高度改到 48px/);
  assert.doesNotMatch(html, /\[page-index\]/, '用户气泡不得裸露内部 [page-index]');
  assert.match(html, /data-bubble-tone="error"/);
  assert.doesNotMatch(html, /csc-bubble--error/);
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

  // 1.5) 底层头像钉在 morphedPinId 命中（含展开与回缩期间）标记 data-pin-morphed="true" 杜绝双头像重影
  const { WorldAvatarPinLayer } = await loadBundledModule('src/review/world-avatar-pins.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const morphedPinHtml = renderToStaticMarkup(React.createElement(WorldAvatarPinLayer, {
    pins: [],
    parkedFreeDrafts: [
      { id: 'free-a', sceneId: 's-1', worldPoint: { x: 200, y: 200 }, text: '草稿 A' },
      { id: 'free-b', sceneId: 's-1', worldPoint: { x: 320, y: 200 }, text: '草稿 B' },
    ],
    morphedPinId: 'free-a',
  }));
  assert.match(morphedPinHtml, /data-pin-id="free-a"[^>]*data-pin-morphed="true"/);
  assert.doesNotMatch(morphedPinHtml, /data-pin-id="free-b"[^>]*data-pin-morphed="true"/);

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
  // 1) 待发样式态：已移除冗余顶栏、csc-body 包裹 csc-layout、完整态可见样式前后值明细与撤销钮，且无字时发送按钮不禁用
  const styleCardHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-style',
    styleSummary: '已调 圆角',
    styleDiffs: [{ label: '圆角', before: '4px', after: '16px' }],
    pendingStyleItemIds: ['st-1'],
    onUndoPendingStyles: () => {},
    onSendFollowUp: () => true,
    store,
  }));
  const bodyIdx = styleCardHtml.indexOf('data-testid="csc-body"');
  const layoutIdx = styleCardHtml.indexOf('csc-layout');
  assert.doesNotMatch(styleCardHtml, /<header[^>]*csc-header/, '完整态会话卡不再渲染冗余顶栏');
  assert.ok(bodyIdx > 0 && layoutIdx > bodyIdx, 'csc-body 必须包裹 csc-layout');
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

test('[业务] #130Z 返修回归：FREE_CANVAS_PARKED 展开抑制、发送后剥离 freeCanvas 锚点、外部点击豁免与单次点击触发', async () => {
  const createHookEnv = () => {
    const states = []; const refs = []; const effects = [];
    let si = 0; let ri = 0; let ei = 0;
    return {
      reset() { si = 0; ri = 0; ei = 0; },
      flushEffects() {
        const cleanups = effects.splice(0).map(fn => fn?.()).filter(fn => typeof fn === 'function');
        return () => cleanups.forEach(c => c());
      },
      useState(init) {
        const i = si++;
        if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
        return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next; }];
      },
      useRef(init) { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; },
      useMemo: fn => fn(),
      useCallback: fn => fn,
      useEffect: fn => { effects[ei++] = fn; },
      useLayoutEffect: fn => { effects[ei++] = fn; },
      useSyncExternalStore: (_sub, getSnap) => getSnap(),
    };
  };

  const loadWithFakeReact = async entry => {
    const built = await buildAndStop({
      absWorkingDir: canvasRoot, entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'node', jsx: 'automatic',
      plugins: [{
        name: 'fake-react-130z',
        setup(plugin) {
          plugin.onResolve({ filter: /\.css$/ }, a => ({ path: a.path, namespace: 'ignore-css' }));
          plugin.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({ contents: '', loader: 'js' }));
          plugin.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'm-rdom', namespace: 'm-rdom' }));
          plugin.onLoad({ filter: /.*/, namespace: 'm-rdom' }, () => ({ contents: 'export const createPortal = n => n; export const flushSync = fn => fn();', loader: 'js' }));
          plugin.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'm-jsx', namespace: 'm-jsx' }));
          plugin.onLoad({ filter: /.*/, namespace: 'm-jsx' }, () => ({ contents: 'export const Fragment = Symbol.for("react.fragment"); export const jsx = (type, props, key) => ({ type, props: props ?? {}, key }); export const jsxs = jsx;', loader: 'js' }));
          plugin.onResolve({ filter: /^\.\.\/ui\/(controls|motion|glyphs|icons|miyoo-status-ring|miyoo-avatar|companion-composer)$/ }, a => ({ path: a.path, namespace: 'm-ui' }));
          plugin.onLoad({ filter: /.*/, namespace: 'm-ui' }, () => ({
            contents: `
              export const MiYooProvider = ({ children }) => children; export const canvasTheme = {};
              export const AnimatePresence = ({ children }) => children; export const MOTION_DURATION = { fast: 0.12, reduced: 0.01 };
              export const MOTION_EASE = { in: [0.4, 0, 1, 1], out: [0, 0, 0.2, 1] };
              export const motion = new Proxy({}, { get: (_t, tag) => props => ({ type: String(tag), props }) });
              export const useReducedMotion = () => true; export const usePinLanding = () => {}; export const useMotionValue = v => ({ get: () => v, set: () => {}, jump: () => {}, on: () => () => {} }); export const animateMotionValue = () => ({ stop: () => {} });
              export const Button = props => ({ type: 'button', props }); export const IconButton = props => ({ type: 'button', props });
              export const TextArea = props => ({ type: 'textarea', props }); export const TextInput = props => ({ type: 'input', props });
              export const FormField = ({ children }) => children; export const FormLayout = ({ children }) => children;
              export const HStack = ({ children }) => children; export const VStack = ({ children }) => children;
              export const Card = ({ children }) => children;
              export const Text = ({ children }) => children;
              export const Glyph = props => ({ type: 'span', props }); export const MiyooStatusRing = props => ({ type: 'span', props });
              export const MiyooAvatar = props => ({ type: 'span', props }); export const AVATAR_LOOK_RADIUS_PX = 3;
              export const computeAvatarLookOffset = () => ({ x: 0, y: 0 });
              export const COMPANION_PANEL_RADIUS = 22;
              export const useUiFontScale = () => 1;
              export const resolveCompanionSurfaceRadius = ({ isComposer, multiline, hasContextBar, measuredHeight, fontScale = 1 } = {}) => (!isComposer || multiline || hasContextBar ? 22 : Math.max(22, Math.ceil((measuredHeight ?? Math.round(48 * fontScale)) / 2)));
              export const PinMorphSurface = props => ({ type: 'PinMorphSurface', props });
              export const renderPinMorphSurface = props => ({ type: 'div', props });
              export const useMeasuredMorphHeight = () => null;
              export const Popover = ({ children }) => children; export const Tooltip = ({ children }) => children;
            `,
            loader: 'js',
          }));
          plugin.onResolve({ filter: /^\.\/(companion-capsule|companion-session-card|slash-command-menu|companion-pill-button|agent-status-pill)$/ }, a => ({ path: a.path, namespace: 'm-sib' }));
          plugin.onLoad({ filter: /.*/, namespace: 'm-sib' }, () => ({
            contents: `
              export const CompanionCapsule = props => ({ type: 'CompanionCapsule', props });
              export const CompanionSessionCard = props => ({ type: 'CompanionSessionCard', props });
              export const SlashCommandMenu = props => ({ type: 'SlashCommandMenu', props });
              export const CompanionPillButton = props => ({ type: 'CompanionPillButton', props });
              export const AgentTargetIcon = props => ({ type: 'span', props });
              export const CAPSULE_SINGLE_ROW_HEIGHT = 44; export const CAPSULE_EXPANDED_WIDTH = 368;
              export const resolveLeadingIconMorph = () => ({ direction: 'none' }); export const handleSlashKeyDown = () => false;
              export const DEFAULT_COMPOSER_PLACEHOLDER = ''; export const DEFAULT_CARD_PLACEHOLDER = '';
              export const resolveCompanionPillAvatarStatus = () => 'idle'; export const resolveCompanionRingStatus = () => 'idle';
            `,
            loader: 'js',
          }));
          plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'fake-react-130z', namespace: 'fake-react-130z' }));
          plugin.onLoad({ filter: /.*/, namespace: 'fake-react-130z' }, () => ({
            contents: `
              const g = () => globalThis.__FAKE_REACT_130Z__;
              export const useState = (...a) => g().useState(...a); export const useRef = (...a) => g().useRef(...a);
              export const useMemo = (...a) => g().useMemo(...a); export const useCallback = (...a) => g().useCallback(...a);
              export const useEffect = (...a) => g().useEffect(...a); export const useLayoutEffect = (...a) => g().useLayoutEffect(...a);
              export const useInsertionEffect = (...a) => g().useEffect(...a); export const useSyncExternalStore = (...a) => g().useSyncExternalStore(...a);
              export const useReducer = (r, initArg, init) => { const [s, setS] = g().useState(() => (typeof init === 'function' ? init(initArg) : initArg)); return [s, a => setS(prev => r(prev, a))]; }; export const useTransition = () => [false, fn => fn()];
              export const startTransition = fn => fn(); export const useOptimistic = v => [v, () => {}];
              export const useImperativeHandle = () => {}; export const useDeferredValue = v => v; export const useDebugValue = () => {};
              export const use = ctx => ctx?._currentValue; export const useId = () => ':r0:';
              export const createContext = v => ({ _currentValue: v, Provider: ({ children }) => children }); export const useContext = ctx => ctx?._currentValue;
              export const forwardRef = fn => fn; export class Component {} export const lazy = fn => fn; export const Suspense = ({ children }) => children;
              export const isValidElement = x => Boolean(x && typeof x === 'object' && 'type' in x);
              export const cloneElement = (el, props) => ({ ...el, props: { ...(el?.props ?? {}), ...(props ?? {}) } });
              export const Children = { toArray: x => (Array.isArray(x) ? x : x == null ? [] : [x]) };
              export const createElement = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } });
              export const Fragment = Symbol.for('react.fragment'); export const memo = fn => fn;
              export default { Component, lazy, Suspense, startTransition, createElement, createContext, useContext, forwardRef, isValidElement, cloneElement, Children, Fragment, memo, use, useId, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useInsertionEffect, useSyncExternalStore, useReducer, useTransition, useOptimistic, useImperativeHandle, useDeferredValue, useDebugValue };
            `,
            loader: 'js',
          }));
        },
      }],
    });
    return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`);
  };

  // 1) Hover 预填孤儿自由草稿打开胶囊 → 未聚焦未改动时不触发 Dirty Lock，移出可平滑回缩；点击胶囊内头像平滑切到完整会话卡
  const findElement = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) { for (const c of node) { const hit = findElement(c, pred); if (hit) return hit; } return null; }
    if (pred(node)) return node;
    return node.props?.children !== undefined ? findElement(node.props.children, pred) : null;
  };
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', { shimReactDom: true, jsx: 'automatic' });
  const store = createCompanionStreamStore();

  let hoverFreeState = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'OPEN_COMPOSER', pinId: 'free-park-1', locked: false,
    anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, sceneId: 'scene-free', boardId: null, freeCanvas: true, isUnsentDraft: true, draftId: 'free-park-1', draftText: '把这里做成深色卡片', worldPoint: { x: 300, y: 200 }, point: { x: 480, y: 360 } },
  });
  // 未聚焦时离开 Hover 进入 HOVER_LEAVING 并最终收起
  const leavingState = reduceCompanionEntry(hoverFreeState, { type: 'POINTER_LEAVE' });
  assert.equal(leavingState.phase, COMPANION_STATES.HOVER_LEAVING);
  assert.equal(reduceCompanionEntry(leavingState, { type: 'LEAVE_TIMER_FIRED' }).phase, COMPANION_STATES.HIDDEN);
  // 聚焦输入框（hasInputFocus: true）后移出鼠标保持锁定不误关
  const focusedHoverState = reduceCompanionEntry(hoverFreeState, { type: 'SET_DIRTY', patch: { hasInputFocus: true } });
  assert.equal(reduceCompanionEntry(focusedHoverState, { type: 'POINTER_LEAVE' }).phase, COMPANION_STATES.COMPOSER);

  // Hover 胶囊内回填文字、具备删除钮与查看完整对话头像钮，点击头像钮切到锁定态 OPEN_SESSION_CARD
  let hoverCapsuleEl = null;
  const hoverActions = [];
  function HoverCapsuleProbe(props) {
    const tree = CompanionEntrySurface(props);
    hoverCapsuleEl = findElement(tree, el => el?.props && typeof el.props.onExpandSession === 'function' && 'pinContext' in el.props);
    return tree;
  }
  const hoverFreeHtml = renderToStaticMarkup(React.createElement(HoverCapsuleProbe, {
    state: hoverFreeState, dispatch: a => hoverActions.push(a), sceneId: 'scene-free',
    viewportRect: { left: 0, top: 0, width: 1280, height: 800 }, onDeleteDraftPin: () => true, store,
  }));
  assert.match(hoverFreeHtml, /把这里做成深色卡片/);
  assert.match(hoverFreeHtml, /data-testid="companion-delete-draft"/);
  assert.match(hoverFreeHtml, /data-testid="companion-agent-trigger"/);
  assert.doesNotMatch(hoverFreeHtml, /data-testid="companion-pin-expand-chat"/);
  hoverCapsuleEl.props.onExpandSession();
  assert.equal(hoverActions.at(-1)?.type, 'OPEN_SESSION_CARD');
  assert.equal(hoverActions.at(-1)?.locked, true);

  // 2) P1-2：停泊自由草稿发送成功后剥离 freeCanvas/draftId/draftText，移除顶栏删除按钮，且 focusPinId/pinLocked/lockedSide 稳定不闪烁
  let entryState = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'OPEN_SESSION_CARD', pinId: 'free-park-1', locked: true, side: 'right',
    anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, sceneId: 'scene-free', boardId: null, freeCanvas: true, isUnsentDraft: true, draftId: 'free-park-1', draftText: '把这里做成深色卡片', worldPoint: { x: 300, y: 200 }, point: { x: 480, y: 360 } },
  });
  const dispatched = [];
  let cardEl = null;
  function EntryProbe(props) {
    const tree = CompanionEntrySurface(props);
    cardEl = findElement(tree, el => el?.props && typeof el.props.onSendFollowUp === 'function' && 'initialFollowUpText' in el.props);
    return tree;
  }
  const beforeSendHtml = renderToStaticMarkup(React.createElement(EntryProbe, { state: entryState, dispatch: a => dispatched.push(a), sceneId: 'scene-free', viewportRect: { left: 0, top: 0, width: 1280, height: 800 }, onSendFollowUp: async () => true, onDeleteDraftPin: async () => true, store }));
  assert.doesNotMatch(beforeSendHtml, /data-testid="companion-card-delete-draft"/);
  assert.equal(typeof cardEl.props.onDeleteDraft, 'function');
  assert.equal(cardEl.props.initialFollowUpText, '把这里做成深色卡片');
  assert.equal(await cardEl.props.onSendFollowUp('把这里做成深色卡片'), true);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'SUBMIT_SUCCESS', '无待拍板提问时发送成功应主动收起面板');

  const askFreeStore = createCompanionStreamStore();
  askFreeStore.applyAskUserEvent({
    type: 'created',
    ask: { askId: 'ask-free-1', sceneId: 'scene-free', question: '请选择配色', options: [{ id: 'dark', label: '深色' }] },
  });
  const askDispatched = [];
  let askCardEl = null;
  function AskEntryProbe(props) {
    const tree = CompanionEntrySurface(props);
    askCardEl = findElement(tree, el => el?.props && typeof el.props.onSendFollowUp === 'function' && 'initialFollowUpText' in el.props);
    return tree;
  }
  renderToStaticMarkup(React.createElement(AskEntryProbe, { state: entryState, dispatch: a => askDispatched.push(a), sceneId: 'scene-free', viewportRect: { left: 0, top: 0, width: 1280, height: 800 }, onSendFollowUp: async () => true, onDeleteDraftPin: async () => true, store: askFreeStore }));
  assert.equal(await askCardEl.props.onSendFollowUp('把这里做成深色卡片'), true);
  assert.equal(askDispatched.length, 1);
  assert.equal(askDispatched[0].type, 'OPEN_SESSION_CARD');
  assert.equal('freeCanvas' in askDispatched[0].anchor, false);
  assert.equal('draftId' in askDispatched[0].anchor, false);
  assert.equal('draftText' in askDispatched[0].anchor, false);
  entryState = reduceCompanionEntry(entryState, askDispatched[0]);
  assert.equal(entryState.focusPinId, 'free-park-1');
  assert.equal(entryState.pinLocked, true);
  assert.equal(entryState.lockedSide, 'right');
  cardEl = null;
  const afterSendHtml = renderToStaticMarkup(React.createElement(EntryProbe, { state: entryState, dispatch: () => {}, sceneId: 'scene-free', viewportRect: { left: 0, top: 0, width: 1280, height: 800 }, onSendFollowUp: async () => true, onDeleteDraftPin: async () => true, store: askFreeStore }));
  assert.doesNotMatch(afterSendHtml, /data-testid="companion-card-delete-draft"/, '完整态不渲染草稿删除按钮');
  assert.equal(cardEl.props.onDeleteDraft, null, '发送转正式会话后剥离草稿删除回调');
  assert.equal(cardEl.props.initialFollowUpText, '');
  assert.equal(cardEl.props.initialFollowUpKey, '');

  // 3) P1-3：停泊自由草稿气泡单次点击仅触发一次 onResumeFreeDraft，且 listenPin 外部点击豁免 free-canvas-parked-pin
  const { WorldAvatarPinLayer } = await loadBundledModule('src/review/world-avatar-pins.jsx', { shimReactDom: true, jsx: 'automatic' });
  let parkedBtn = null;
  const resumedIds = [];
  function ParkedPinProbe(props) {
    const inner = (WorldAvatarPinLayer?.type ?? WorldAvatarPinLayer)(props);
    const tree = typeof inner?.type === 'function' ? inner.type(inner.props) : inner;
    parkedBtn = findElement(tree, el => el?.props?.['data-testid'] === 'free-canvas-parked-pin');
    return tree;
  }
  renderToStaticMarkup(React.createElement(ParkedPinProbe, { pins: [], parkedFreeDrafts: [{ id: 'free-park-click', sceneId: 'scene-free', worldPoint: { x: 460, y: 320 }, text: '未发草稿' }], onResumeFreeDraft: e => resumedIds.push(e.id) }));
  let downStopped = false; let clickStopped = false;
  parkedBtn.props.onPointerDown({ stopPropagation() { downStopped = true; } });
  assert.equal(downStopped, true);
  assert.deepEqual(resumedIds, []);
  parkedBtn.props.onClick({ stopPropagation() { clickStopped = true; } });
  assert.equal(clickStopped, true);
  assert.deepEqual(resumedIds, ['free-park-click']);

  const entryHookEnv = createHookEnv();
  globalThis.__FAKE_REACT_130Z__ = entryHookEnv;
  const prevWin = globalThis.window;
  const winListeners = new Map();
  globalThis.window = {
    addEventListener: (t, fn) => winListeners.set(t, fn), removeEventListener: t => winListeners.delete(t),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    document: { documentElement: { dataset: {}, style: {} } },
  };
  let cleanupEffects = () => {};
  try {
    const { CompanionEntrySurface: LiveEntrySurface } = await loadWithFakeReact('src/agents/companion-entry.jsx');
    const dismissCalls = [];
    entryHookEnv.reset();
    LiveEntrySurface({ state: entryState, dispatch: a => dismissCalls.push(a), sceneId: 'scene-free', viewportRect: { left: 0, top: 0, width: 1280, height: 800 }, store });
    cleanupEffects = entryHookEnv.flushEffects();
    dismissCalls.length = 0;
    const pointerDownHandler = winListeners.get('pointerdown');
    assert.equal(typeof pointerDownHandler, 'function');
    pointerDownHandler({ target: { closest: sel => (sel.includes('[data-testid="free-canvas-parked-pin"]') ? {} : null) } });
    assert.equal(dismissCalls.length, 0, '点击 free-canvas-parked-pin 不得误关当前浮层');
    pointerDownHandler({ target: { closest: () => null } });
    assert.equal(dismissCalls.length, 1);
    assert.equal(dismissCalls[0].type, 'DISMISS');
    assert.equal(dismissCalls[0].hideCompletely, true, '点击外部收起头像钉浮层应完全隐藏');
    assert.equal(dismissCalls[0].forceHideAll, true, '点击外部收起头像钉浮层应强制透传 forceHideAll');
    const dismissedState = reduceCompanionEntry(entryState, dismissCalls[0]);
    assert.equal(dismissedState.phase, COMPANION_STATES.HIDDEN);
    assert.equal(dismissedState.anchor, null);
  } finally {
    cleanupEffects();
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    delete globalThis.__FAKE_REACT_130Z__;
  }
});
