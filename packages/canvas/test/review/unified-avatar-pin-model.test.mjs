import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  PIN_LIFECYCLES,
  PIN_PLACEMENTS,
  buildAnchorRestoreHint,
  derivePinLifecycle,
  derivePinVisualState,
  deriveUnifiedAvatarPins,
  resolvePinInteractionPlan,
} from '../../src/review/unified-avatar-pin-model.mjs';

test('[业务] unified-avatar-pin-model：三类来源按 anchorId 聚合成 1 枚头像钉，支持画板/分组落位与公网隔离', () => {
  const sharedAnchorId = 'anc_checkout_btn_01';
  const changeItems = [
    {
      id: 'comment:a-1',
      kind: 'comment',
      annotationId: 'a-1',
      sceneId: 'b-checkout',
      route: '/checkout',
      selector: '#buy',
      anchorId: sharedAnchorId,
      targetType: 'element',
      status: 'done',
      turnId: 'turn_1',
      updatedAt: '2026-12-23T10:00:00.000Z',
    },
    {
      id: 'style:1',
      kind: 'style',
      sceneId: 'b-checkout',
      route: '/checkout',
      selector: '#buy',
      prop: 'borderRadius',
      before: '4px',
      after: '12px',
      anchorId: sharedAnchorId,
      targetType: 'element',
      status: 'done',
      turnId: 'turn_2',
      updatedAt: '2026-12-23T10:01:00.000Z',
    },
    {
      id: 'prompt:p-1',
      kind: 'prompt',
      sceneId: 'b-checkout',
      route: '/checkout',
      selector: '#buy',
      text: '顺便加大一点内边距',
      anchorId: sharedAnchorId,
      targetType: 'element',
      status: 'notified',
      turnId: 'turn_3',
      updatedAt: '2026-12-23T10:02:00.000Z',
    },
    {
      id: 'prompt:board-1',
      kind: 'prompt',
      sceneId: 'b-home',
      text: '整体换浅色卡片风格',
      targetType: 'board',
      status: 'done',
      turnId: 'turn_board',
    },
    {
      id: 'prompt:sec-1',
      kind: 'prompt',
      sceneId: 'sec-pay',
      text: '统一本组页头间距',
      targetType: 'section',
      status: 'pending',
    },
    {
      id: 'prompt:verified-1',
      kind: 'prompt',
      sceneId: 'b-done',
      text: '已验收消失项',
      targetType: 'board',
      status: 'verified',
    },
  ];

  const pins = deriveUnifiedAvatarPins({
    changeItems,
    annotations: [{ id: 'a-1', scene: 'b-checkout', text: '按钮偏小', author: '杰哥' }],
    sectionIds: new Set(['sec-pay']),
    activeAgents: [],
  });

  // verified 项自动消失，共 3 枚钉（元素聚合 1 枚 + 画板 1 枚 + 分组 1 枚）
  assert.equal(pins.length, 3);

  const elPin = pins.find(p => p.anchorId === sharedAnchorId);
  assert.ok(elPin);
  assert.equal(elPin.placement, PIN_PLACEMENTS.ELEMENT);
  assert.equal(elPin.unverifiedCount, 3);
  assert.equal(elPin.lifecycle, PIN_LIFECYCLES.WORKING);
  assert.equal(elPin.turnId, 'turn_3');
  assert.equal(elPin.hasStyleDone, true);
  assert.equal(elPin.doneStyleItems.length, 1);

  const boardPin = pins.find(p => p.sceneId === 'b-home');
  assert.equal(boardPin.placement, PIN_PLACEMENTS.BOARD);
  assert.equal(boardPin.lifecycle, PIN_LIFECYCLES.AWAITING_VERIFY);

  const secPin = pins.find(p => p.sceneId === 'sec-pay');
  assert.equal(secPin.placement, PIN_PLACEMENTS.SECTION);
  assert.equal(secPin.lifecycle, PIN_LIFECYCLES.DRAFT);

  // 公网评审模式不派生本地 AI 头像钉
  const publicPins = deriveUnifiedAvatarPins({ changeItems, isPublicReview: true });
  assert.deepEqual(publicPins, []);

  // 全部通过后生命周期转为 verified
  assert.equal(derivePinLifecycle([{ id: 'x', kind: 'prompt', status: 'verified' }]), PIN_LIFECYCLES.VERIFIED);
});

test('[业务] unified-avatar-pin-model：Hover 与 Click 严分 4 步时序（Hover 绝不触发 RESTORE_ANCHOR_V2）', () => {
  const doneStyle = {
    id: 'style:1',
    kind: 'style',
    status: 'done',
    sceneId: 'b-detail',
    route: '/detail/12',
    selector: '.modal-confirm',
    prop: 'backgroundColor',
    before: '#eee',
    after: '#18181b',
  };
  const pin = {
    id: 'pin:element:anc_modal',
    anchorId: 'anc_modal',
    placement: PIN_PLACEMENTS.ELEMENT,
    sceneId: 'b-detail',
    route: '/detail/12',
    selector: '.modal-confirm',
    turnId: 'turn_modal_1',
    doneStyleItems: [doneStyle],
    anchor: {
      version: 2,
      anchorId: 'anc_modal',
      topology: { boardId: 'b-detail', route: '/detail/12' },
      trail: [{ action: 'click', target: { css: '#open-modal', text: '查看规格' }, replayable: true }],
      cropRef: { dataUrl: 'data:image/png;base64,AAA' },
      'x-trust-domain': 'local',
    },
  };

  // Hover：由头像圆形容器原地形变展开为极简胶囊输入框（composer），绝不弹 420px 会话卡，也绝不触发 RESTORE_ANCHOR_V2
  const hoverPlan = resolvePinInteractionPlan({
    eventType: 'hover',
    pin,
    currentRoute: '/home',
    anchorVisible: false,
  });
  assert.equal(hoverPlan.openHoverPreview, false);
  assert.equal(hoverPlan.openComposer, true);
  assert.equal(hoverPlan.openSessionCard, false);
  assert.equal(hoverPlan.targetPhase, 'composer');
  assert.equal(hoverPlan.clearStyleItems.length, 0);
  assert.equal(hoverPlan.shouldRestoreAnchor, false);

  // 显式 Click 且当前页面未命中锚点：锁定展开会话卡 + 撤除 done 临时样式 + 触发 RESTORE_ANCHOR_V2 自动还原二级页/弹窗现场
  const clickPlan = resolvePinInteractionPlan({
    eventType: 'click',
    pin,
    currentRoute: '/home',
    anchorVisible: false,
  });
  assert.equal(clickPlan.openSessionCard, true);
  assert.equal(clickPlan.locked, true);
  assert.equal(clickPlan.clearStyleItems.length, 1);
  assert.equal(clickPlan.shouldRestoreAnchor, true);

  // 公网信任域即使显式 Click 也绝不自动重放 trail，而是给出清晰路径提示 + 落点小图
  const publicClickPlan = resolvePinInteractionPlan({
    eventType: 'click',
    pin: { ...pin, anchor: { ...pin.anchor, 'x-trust-domain': 'public' } },
    currentRoute: '/home',
    anchorVisible: false,
  });
  assert.equal(publicClickPlan.shouldRestoreAnchor, false);
  assert.ok(publicClickPlan.fallbackHint);
  assert.match(publicClickPlan.fallbackHint.message, /\/detail\/12/);
  assert.match(publicClickPlan.fallbackHint.message, /查看规格/);
  assert.equal(publicClickPlan.fallbackHint.cropUrl, 'data:image/png;base64,AAA');

  const hint = buildAnchorRestoreHint(pin.anchor);
  assert.equal(hint.route, '/detail/12');
});

test('[业务] unified-avatar-pins：撤除 done 临时样式、展开态 expandedPinId 交出共享容器及头像钉渲染', async () => {
  const {
    UnifiedAvatarPinStage,
    clearDoneStyleRulesOnBridges,
  } = await loadBundledModule('src/review/unified-avatar-pins.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const sentCommands = [];
  const fakeFrame = {
    ready: true,
    state: { route: '/checkout' },
    request: async (cmd, payload) => {
      sentCommands.push({ cmd, payload });
      return { ok: true };
    },
  };
  const fakeBridges = {
    get: id => (id === 'b-checkout' ? fakeFrame : null),
    getStack: () => null,
    entries: () => [['b-checkout', fakeFrame]],
  };
  const styleItem = {
    id: 'style:1',
    kind: 'style',
    status: 'done',
    sceneId: 'b-checkout',
    route: '/checkout',
    selector: '#buy',
    prop: 'borderRadius',
    before: '4px',
    after: '12px',
  };

  // 查看 done 态钉时立即发送 APPLY_STYLES { [prop]: null } 撤除临时草稿规则
  const clearedCount = clearDoneStyleRulesOnBridges({ bridges: fakeBridges, boards: new Map(), items: [styleItem] });
  assert.equal(clearedCount, 1);
  assert.equal(sentCommands[0].cmd, BRIDGE_COMMANDS.APPLY_STYLES);
  assert.deepEqual(sentCommands[0].payload.patch, { borderRadius: null });

  // 渲染统一头像钉：干完活（awaiting_verify）与常态草稿按原样显示圆形用户头像（mode='avatar'，不切 IP 图标、无冗余 ✓ 角标）；
  // 仅等你拍板（needs-you）或无画板承接的场景级画布气泡干活中才显示动态 MiyooAvatar
  const html = renderToStaticMarkup(React.createElement(UnifiedAvatarPinStage, {
    pins: [
      {
        id: 'pin:1',
        anchorId: 'anc_1',
        placement: PIN_PLACEMENTS.CANVAS,
        lifecycle: PIN_LIFECYCLES.WORKING,
        unverifiedCount: 3,
        kinds: ['comment', 'style', 'prompt'],
        x: 240,
        y: 300,
      },
      {
        id: 'pin:2',
        anchorId: 'anc_2',
        placement: PIN_PLACEMENTS.BOARD,
        lifecycle: PIN_LIFECYCLES.AWAITING_VERIFY,
        unverifiedCount: 1,
        kinds: ['prompt'],
        author: '阿杰',
        x: 600,
        y: 120,
      },
      {
        id: 'pin:3',
        anchorId: 'anc_3',
        placement: PIN_PLACEMENTS.CANVAS,
        lifecycle: PIN_LIFECYCLES.DRAFT,
        unverifiedCount: 1,
        kinds: ['prompt'],
        author: '小美',
        x: 720,
        y: 260,
      },
      {
        id: 'pin:4',
        anchorId: 'anc_4',
        placement: PIN_PLACEMENTS.ELEMENT,
        lifecycle: PIN_LIFECYCLES.WORKING,
        hasPendingAsk: true,
        unverifiedCount: 1,
        kinds: ['prompt'],
        x: 320,
        y: 180,
      },
    ],
  }));
  assert.match(html, /data-pin-lifecycle="working"/);
  assert.match(html, /data-pin-visual="avatar-ip"[^>]*data-avatar-status="working"/);
  assert.match(html, /data-miyoo-status-ring="true"[^>]*data-status="working"[^>]*data-variant="pin"/);
  assert.match(html, /data-miyoo-status-ring="true"[^>]*data-status="needs-you"[^>]*data-variant="pin"/);
  assert.doesNotMatch(html, /unified-avatar-pin-ring/);
  assert.doesNotMatch(html, /unified-avatar-pin-aurora/);
  assert.match(html, /data-pin-count="3"/);
  assert.match(html, /data-pin-lifecycle="awaiting_verify"[^>]*data-pin-visual="avatar"/);
  assert.doesNotMatch(html, /data-avatar-status="done"/);
  assert.doesNotMatch(html, />✓</);
  assert.match(html, /data-pin-placement="canvas"/);
  assert.match(html, /data-pin-visual="avatar"/);
  assert.match(html, /data-avatar-status="needs-you"/);

  // 展开某颗头像钉（expandedPinId）时原位保留气泡并标 data-pin-expanded="true" 高亮（彻底剥离 SharedLayoutSurface / layoutId，防止相机移动 FLIP 飞移）
  const expandedHtml = renderToStaticMarkup(React.createElement(UnifiedAvatarPinStage, {
    expandedPinId: 'pin:2',
    pins: [
      { id: 'pin:1', anchorId: 'anc_1', placement: PIN_PLACEMENTS.CANVAS, lifecycle: PIN_LIFECYCLES.DRAFT, unverifiedCount: 1, kinds: ['prompt'], wx: 240, wy: 300 },
      { id: 'pin:2', anchorId: 'anc_2', placement: PIN_PLACEMENTS.BOARD, lifecycle: PIN_LIFECYCLES.AWAITING_VERIFY, unverifiedCount: 1, kinds: ['prompt'], wx: 600, wy: 120, ox: -18, oy: 14 },
    ],
  }));
  assert.match(expandedHtml, /data-pin-id="pin:1"[^>]*data-pin-space="world"/);
  assert.match(expandedHtml, /data-pin-id="pin:2"[^>]*data-pin-expanded="true"/);
  assert.match(expandedHtml, /--pin-wx:600px;--pin-wy:120px;--pin-ox:-18px;--pin-oy:14px/);
  assert.doesNotMatch(expandedHtml, /border-radius:34px/, '彻底剥离 SharedLayoutSurface 共享形变内联样式');
  assert.doesNotMatch(expandedHtml, /data-motion-presence="pin"/);

  // 仅剩唯一头像钉展开时原位保留该气泡并标记展开高亮态
  const singleExpandedHtml = renderToStaticMarkup(React.createElement(UnifiedAvatarPinStage, {
    expandedPinId: 'pin:only',
    pins: [
      { id: 'pin:only', anchorId: 'anc_only', placement: PIN_PLACEMENTS.BOARD, lifecycle: PIN_LIFECYCLES.AWAITING_VERIFY, unverifiedCount: 1, kinds: ['prompt'], wx: 500, wy: 180 },
    ],
  }));
  assert.match(singleExpandedHtml, /data-testid="unified-avatar-pin-layer"/);
  assert.match(singleExpandedHtml, /data-pin-id="pin:only"[^>]*data-pin-expanded="true"/);
});

test('[业务] unified-avatar-pin-model：画板干活态（suppressedBoardIds）或活跃 Agent 操作中直接隐藏气泡，干完活保持原样用户头像', () => {
  const changeItems = [
    {
      id: 'comment:a-suppressed',
      kind: 'comment',
      annotationId: 'a-suppressed',
      sceneId: 'b-working',
      selector: '#hero',
      targetType: 'element',
      status: 'notified',
    },
    {
      id: 'prompt:active-item',
      kind: 'prompt',
      sceneId: 'b-other',
      selector: '#cta',
      targetType: 'element',
      status: 'notified',
    },
    {
      id: 'prompt:done-item',
      kind: 'prompt',
      sceneId: 'b-done',
      selector: '#card',
      targetType: 'element',
      status: 'done',
      author: '杰哥',
    },
  ];

  // ① 画板在 suppressedBoardIds 中或条目正被活跃 Agent（thinking/editing/generating/queued）处理时隐藏对应气泡
  for (const action of ['thinking', 'editing', 'generating', 'queued']) {
    const pins = deriveUnifiedAvatarPins({
      changeItems,
      suppressedBoardIds: new Set(['b-working']),
      activeAgents: [{ agentId: 'orca-claude', itemId: 'prompt:active-item', action }],
    });
    assert.equal(pins.length, 1);
    assert.equal(pins[0].sceneId, 'b-done');
    assert.equal(pins[0].lifecycle, PIN_LIFECYCLES.AWAITING_VERIFY);
  }

  // ② 干完活重新显现（awaiting_verify）时保持原样圆形用户头像（mode: 'avatar'），不切 IP 图标；仅 needs-you 切 avatar-ip
  const awaitingVisual = derivePinVisualState({
    placement: PIN_PLACEMENTS.ELEMENT,
    lifecycle: PIN_LIFECYCLES.AWAITING_VERIFY,
  });
  assert.deepEqual(awaitingVisual, { mode: 'avatar', status: null });

  const boardDoneVisual = derivePinVisualState({
    placement: PIN_PLACEMENTS.BOARD,
    lifecycle: PIN_LIFECYCLES.AWAITING_VERIFY,
  });
  assert.deepEqual(boardDoneVisual, { mode: 'avatar', status: null });

  const needsYouVisual = derivePinVisualState({
    placement: PIN_PLACEMENTS.ELEMENT,
    lifecycle: PIN_LIFECYCLES.WORKING,
    hasPendingAsk: true,
  });
  assert.deepEqual(needsYouVisual, { mode: 'avatar-ip', status: 'needs-you' });

  // ③ 元素/画板/分组级在 WORKING 态均保留圆形用户头像并挂接 working AI 光效环，CANVAS 仍切 avatar-ip
  for (const placement of [PIN_PLACEMENTS.ELEMENT, PIN_PLACEMENTS.BOARD, PIN_PLACEMENTS.SECTION]) {
    assert.deepEqual(
      derivePinVisualState({ placement, lifecycle: PIN_LIFECYCLES.WORKING }),
      { mode: 'avatar', status: 'working' },
    );
    assert.deepEqual(
      derivePinVisualState({ placement, lifecycle: PIN_LIFECYCLES.AWAITING_VERIFY }),
      { mode: 'avatar', status: null },
    );
  }
  assert.deepEqual(
    derivePinVisualState({ placement: PIN_PLACEMENTS.CANVAS, lifecycle: PIN_LIFECYCLES.WORKING }),
    { mode: 'avatar-ip', status: 'working' },
  );

  // ④ 修改单处于 notified/acked 批次内但条目本身仍为 pending 时，可靠推导为 WORKING
  const batchWorkingPins = deriveUnifiedAvatarPins({
    changeItems: [{
      id: 'comment:batch-in-flight',
      kind: 'comment',
      sceneId: 'b-home',
      selector: '.header-btn',
      targetType: 'element',
      status: 'pending',
      text: '把按钮改圆角',
    }],
    changeBatches: [{
      batchId: 'batch-1',
      status: 'notified',
      itemIds: ['comment:batch-in-flight'],
      updatedAt: '2026-12-29T10:00:00.000Z',
    }],
  });
  assert.equal(batchWorkingPins.length, 1);
  assert.equal(batchWorkingPins[0].lifecycle, PIN_LIFECYCLES.WORKING);
});

test('[业务] unified-avatar-pin-model：画布空白处世界坐标气泡（CANVAS）按场景过滤，并支持待拍板 needs-you 状态推导', () => {
  const pins = deriveUnifiedAvatarPins({
    changeItems: [
      {
        id: 'prompt:canvas-1',
        kind: 'prompt',
        sceneId: 'scene-a',
        targetType: 'scene',
        point: { x: 420, y: 260, space: 'world' },
        status: 'notified',
        turnId: 'turn_ask_1',
      },
      {
        id: 'prompt:canvas-other',
        kind: 'prompt',
        sceneId: 'scene-b',
        targetType: 'scene',
        point: { x: 100, y: 120, space: 'world' },
        status: 'done',
      },
    ],
    askUserQueue: [{ askId: 'ask_1', turnId: 'turn_ask_1', status: 'pending' }],
    currentSceneId: 'scene-a',
  });
  assert.equal(pins.length, 1);
  assert.equal(pins[0].placement, PIN_PLACEMENTS.CANVAS);
  assert.equal(pins[0].hasPendingAsk, true);
  assert.deepEqual(pins[0].point, { x: 420, y: 260, space: 'world' });
});

test('[业务] #130O：评论直发立即生成头像钉、空白画布世界坐标不被抑制、无坐标场景级需求不再派生或投影左上角停靠钉', async () => {
  const { computeWorldPinEntries, projectUnifiedPinToScreen } = await loadBundledModule('src/review/world-avatar-pins.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 1) 画板内按 C 评论直发后：即使修改单同步尚未到达，本地 open 标注仍立即生成元素级头像钉；在画板非活跃工作态正常显示
  const instantCommentPins = deriveUnifiedAvatarPins({
    changeItems: [],
    annotations: [{
      id: 'note-instant-1',
      scene: 'b-home',
      route: '/home',
      point: { x: 0.42, y: 0.35 },
      text: '把标题字号调大一点',
      author: '杰哥',
      status: 'open',
      createdAt: '2026-12-24T10:00:00.000Z',
    }],
    suppressedBoardIds: new Set(),
    activeAgents: [],
  });
  assert.equal(instantCommentPins.length, 1);
  assert.equal(instantCommentPins[0].placement, PIN_PLACEMENTS.ELEMENT);
  assert.equal(instantCommentPins[0].sceneId, 'b-home');
  assert.deepEqual(instantCommentPins[0].point, { x: 0.42, y: 0.35 });

  // 已在修改单中 verified 的评论不会因本地 annotations 残留而复活
  const verifiedNoResurrect = deriveUnifiedAvatarPins({
    changeItems: [{ id: 'comment:note-verified', kind: 'comment', annotationId: 'note-verified', sceneId: 'b-home', status: 'verified' }],
    annotations: [{ id: 'note-verified', scene: 'b-home', point: { x: 0.5, y: 0.5 }, status: 'open' }],
  });
  assert.equal(verifiedNoResurrect.length, 0);

  // 2) 空白画布按 C 评论直发（{ x, y, space: 'world' }）立即生成 CANVAS 钉，且不被 suppressedBoardIds 误杀
  const canvasCommentPins = deriveUnifiedAvatarPins({
    changeItems: [{
      id: 'prompt:free-c-1',
      kind: 'prompt',
      sceneId: 'scene-2',
      targetType: 'scene',
      point: { x: 640, y: 380, space: 'world' },
      status: 'notified',
    }],
    suppressedBoardIds: new Set(['scene-2']),
    currentSceneId: 'scene-2',
  });
  assert.equal(canvasCommentPins.length, 1);
  assert.equal(canvasCommentPins[0].placement, PIN_PLACEMENTS.CANVAS);
  assert.deepEqual(canvasCommentPins[0].worldPoint, { x: 640, y: 380 });

  // 3) 无坐标场景级需求（targetType: 'scene', point: null）：不再派生画布头像钉，已收归修改单入口
  const scenePromptPins = deriveUnifiedAvatarPins({
    changeItems: [
      { id: 'prompt:scene-req-1', kind: 'prompt', sceneId: 'scene-2', targetType: 'scene', point: null, status: 'notified', text: '新建结算页' },
      { id: 'prompt:scene-other', kind: 'prompt', sceneId: 'scene-1', targetType: 'scene', point: null, status: 'notified', text: '其他场景需求' },
      { id: 'prompt:scene-pending', kind: 'prompt', sceneId: 'scene-2', targetType: 'scene', point: null, status: 'pending', text: '待发场景需求' },
      { id: 'prompt:scene-done', kind: 'prompt', sceneId: 'scene-2', targetType: 'scene', point: null, status: 'done', text: '待验场景需求' },
    ],
    suppressedBoardIds: new Set(['scene-2']),
    currentSceneId: 'scene-2',
  });
  assert.equal(scenePromptPins.length, 0);

  // 即使直接传入伪造的无坐标场景级钉，projectUnifiedPinToScreen 与 computeWorldPinEntries 也绝不投影到左栏或左上角
  const fakeScenePin = { id: 'pin:board:scene-2', sceneId: 'scene-2', targetType: 'scene', placement: PIN_PLACEMENTS.BOARD, point: null };
  const fakeArea = {
    querySelector: () => null,
    getBoundingClientRect: () => ({ left: 220, top: 48, width: 1060, height: 672 }),
  };
  const fakeNavPanel = {
    inert: false,
    hidden: false,
    hasAttribute: () => false,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 220, bottom: 720, width: 220, height: 720 }),
    querySelector: sel => (sel.includes('scene-2')
      ? { getBoundingClientRect: () => ({ left: 12, top: 200, right: 208, bottom: 236, width: 196, height: 36 }) }
      : null),
  };
  const fakeDoc = {
    querySelector: sel => (sel.includes('#desktop-scenes') ? fakeNavPanel : null),
  };
  assert.equal(projectUnifiedPinToScreen(fakeScenePin, fakeArea, null, fakeDoc), null);
  assert.equal(projectUnifiedPinToScreen(fakeScenePin, fakeArea, null, { querySelector: () => null }), null);
  const computed = computeWorldPinEntries({
    pins: [fakeScenePin],
    anchorStore: { resolvePinAnchor: () => null },
    settledZoom: 1,
  });
  assert.equal(computed.entries.length, 0);
  assert.equal(computed.planeDocked.size, 0);
});

test('[业务] #130T-W2：WorldAvatarPinLayer 纯代数世界坐标输出与稳态避让偏移，零 SharedLayoutSurface', async () => {
  const { createCanvasAnchorStore } = await import('../../src/canvas/canvas-anchor-store.mjs');
  const { computeWorldPinEntries, WorldAvatarPinStage } = await loadBundledModule('src/review/world-avatar-pins.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const anchorStore = createCanvasAnchorStore();
  anchorStore.syncScene({
    scene: {
      boards: [{ id: 'b-1', x: 100, y: 200, w: 390, h: 844, device: { w: 390, h: 844, bottom: 0 } }],
      captions: [],
    },
  });

  const pins = [
    { id: 'pin:canvas:1', anchorId: 'c1', placement: PIN_PLACEMENTS.CANVAS, worldPoint: { x: 260, y: 340 }, lifecycle: PIN_LIFECYCLES.DRAFT, unverifiedCount: 1, kinds: ['prompt'] },
    { id: 'pin:board:1', anchorId: 'b1', placement: PIN_PLACEMENTS.BOARD, sceneId: 'b-1', lifecycle: PIN_LIFECYCLES.AWAITING_VERIFY, unverifiedCount: 2, kinds: ['prompt'] },
    { id: 'pin:el:1', anchorId: 'e1', placement: PIN_PLACEMENTS.ELEMENT, sceneId: 'b-1', point: { x: 0.5, y: 0.25 }, lifecycle: PIN_LIFECYCLES.WORKING, hasPendingAsk: true, unverifiedCount: 1, kinds: ['comment'] },
    { id: 'pin:el:2', anchorId: 'e2', placement: PIN_PLACEMENTS.ELEMENT, sceneId: 'b-1', point: { x: 0.5, y: 0.25 }, lifecycle: PIN_LIFECYCLES.DRAFT, unverifiedCount: 1, kinds: ['style'] },
  ];

  const { entries, avoidOffsets } = computeWorldPinEntries({ pins, anchorStore, settledZoom: 1 });
  assert.equal(entries.length, 4);
  const canvasEntry = entries.find(e => e.id === 'pin:canvas:1');
  assert.deepEqual({ space: canvasEntry.space, wx: canvasEntry.wx, wy: canvasEntry.wy, ox: canvasEntry.ox, oy: canvasEntry.oy }, { space: 'world', wx: 260, wy: 340, ox: 17, oy: -17 });
  const boardEntry = entries.find(e => e.id === 'pin:board:1');
  assert.deepEqual({ space: boardEntry.space, wx: boardEntry.wx, wy: boardEntry.wy, ox: boardEntry.ox, oy: boardEntry.oy }, { space: 'world', wx: 100, wy: 200, ox: -25, oy: 17 });
  // 重叠元素钉通过稳态避让偏移 --pin-ox/--pin-oy 散开而不篡改世界坐标
  const el1 = entries.find(e => e.id === 'pin:el:1');
  const el2 = entries.find(e => e.id === 'pin:el:2');
  assert.equal(el1.wx, 295);
  assert.equal(el1.wy, 411);
  assert.equal(el2.wx, 295);
  assert.equal(el2.wy, 411);
  assert.ok(avoidOffsets.size >= 1 && Math.hypot(el1.ox - el2.ox, el1.oy - el2.oy) >= 34);

  const html = renderToStaticMarkup(React.createElement(WorldAvatarPinStage, { entries, expandedPinId: 'pin:el:1' }));
  assert.match(html, /class="world-anchor-layer unified-pin-layer"/);
  assert.match(html, /data-pin-id="pin:el:1"[^>]*data-pin-expanded="true"/);
  assert.match(html, /data-miyoo-status-ring="true"[^>]*data-status="needs-you"[^>]*data-variant="pin"/);
  assert.match(html, /width="26"[^>]*height="26"/);
  assert.match(html, /--pin-wx:295px;--pin-wy:411px/);
});

test('[业务] unified-avatar-pin-model：剔除已删画板孤儿项，无选择器伪 element 自愈归并画板/场景单气泡', () => {
  const pins = deriveUnifiedAvatarPins({
    boardIds: new Set(['page-publish']),
    sceneGroupIds: new Set(['g-album-core']),
    currentSceneId: 'g-album-core',
    changeItems: [
      { id: 'prompt:pub-1', kind: 'prompt', sceneId: 'page-publish', targetType: 'board', anchorId: 'anc_pub', status: 'done', text: '加顶部导航栏' },
      // 模拟历史追问误带 anchorId 导致 targetType='element' 但无 selector/point/anchor → 必须合并入同一画板单气泡，绝不分裂多气泡
      { id: 'prompt:pub-2', kind: 'prompt', sceneId: 'page-publish', targetType: 'element', anchorId: 'anc_pub', selector: null, point: null, anchor: null, status: 'done', text: '用新组件重构发布页' },
      // 模拟场景组上误标 targetType='element' → 自愈为场景级 targetType='scene' 停靠钉
      { id: 'prompt:scene-corrupt', kind: 'prompt', sceneId: 'g-album-core', targetType: 'element', anchorId: 'anc_scene', selector: null, point: null, anchor: null, status: 'done', text: '重排场景矩阵' },
      // 已删除画板的孤儿条目与 scene_missing 条目 → 彻底过滤不生成孤儿气泡
      { id: 'prompt:missing-1', kind: 'prompt', sceneId: 'deleted-board', targetType: 'board', anchorState: 'scene_missing', status: 'done', text: '旧板指令' },
      { id: 'comment:orphan-1', kind: 'comment', annotationId: 'a-orphan', sceneId: 'deleted-board-2', point: { x: 0.5, y: 0.5 }, status: 'done', text: '旧板评论' },
    ],
    annotations: [
      { id: 'a-raw-orphan', scene: 'deleted-board-3', point: { x: 0.3, y: 0.4 }, status: 'open', text: '未同步孤立标注' },
    ],
  });

  assert.equal(pins.length, 1);
  const pubPin = pins.find(p => p.sceneId === 'page-publish');
  assert.ok(pubPin);
  assert.equal(pubPin.placement, PIN_PLACEMENTS.BOARD);
  assert.equal(pubPin.unverifiedCount, 2, '同画板多条画板级及自愈追问必须聚合成唯一气泡');

  const scenePin = pins.find(p => p.sceneId === 'g-album-core');
  assert.equal(scenePin, undefined, '无坐标场景组条目收归修改单，不再派生左上角停靠气泡');
});

test('[业务] 空画布 :overview 场景级无坐标指令不派生头像钉且不投影到左上角，保留带 worldPoint 的自由画布钉', async () => {
  const { projectUnifiedPinToScreen } = await loadBundledModule('src/review/world-avatar-pins.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const pins = deriveUnifiedAvatarPins({
    currentSceneId: ':overview',
    changeItems: [
      // 需求看板「生成初版需求看板概览」：:overview + targetType: scene + point: null → 不应派生
      { id: 'prompt:req-init', kind: 'prompt', sceneId: ':overview', targetType: 'scene', point: null, status: 'pending', text: '生成初版需求看板概览' },
      // 带真实 worldPoint 的自由画布 :overview 钉 → 必须保留
      { id: 'prompt:free-1', kind: 'prompt', sceneId: ':overview', targetType: 'free-canvas', worldPoint: { x: 240, y: 180 }, status: 'done', text: '这里加一个说明框' },
    ],
  });

  assert.equal(pins.length, 1);
  assert.equal(pins[0].placement, PIN_PLACEMENTS.CANVAS);
  assert.deepEqual(pins[0].worldPoint, { x: 240, y: 180 });

  // 双重兜底：即使传入伪造的 :overview 场景级钉，projectUnifiedPinToScreen 也绝不投影到左上角 (left+32, top+72)
  const fakeArea = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 800 }) };
  const fakeAnchorStore = { projectPinToScreen: () => null };
  const fakeCameraStore = { getSnapshot: () => null };
  const fakeDoc = { querySelector: () => null };
  const projected = projectUnifiedPinToScreen(
    { id: 'pin:overview-scene', sceneId: ':overview', targetType: 'scene', placement: PIN_PLACEMENTS.BOARD, point: null },
    fakeArea,
    null,
    fakeDoc,
    { anchorStore: fakeAnchorStore, cameraStore: fakeCameraStore, planeRect: { left: 0, top: 0, width: 1200, height: 800 } },
  );
  assert.equal(projected, null);
});
