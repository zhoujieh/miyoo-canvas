import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_STATES,
  createCompanionEntryState,
  reduceCompanionEntry,
} from '../../src/agents/companion-entry-model.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';

test('[业务] companion-entry：MiYooAvatar IP 入口 + 单表面三态连续形变 + 原生 ChatComposer/ChatLayout 组件族与公网隐藏', async () => {
  const { CompanionEntrySurface, preloadCompanionSessionCard } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  await preloadCompanionSessionCard();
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

  // 阶段 ① pill：使用 MiyooAvatar 品牌 IP 形象并传真实 status（有待拍板优先 needs-you，统一 MiyooStatusRing 驱动光效，无第二套 aurora 叠层）
  const pillHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: createCompanionEntryState({ phase: COMPANION_STATES.PILL, anchor }),
    dispatch: () => {},
    sceneId: 'scene-1',
    isSceneWorking: true,
    viewportRect,
    store,
  }));
  assert.match(pillHtml, /class="companion-morph-surface ui-glass"/);
  assert.match(pillHtml, /data-testid="companion-morph-surface"[^>]*data-stage="pill"/);
  assert.match(pillHtml, /data-testid="companion-entry-pill"/);
  assert.match(pillHtml, /data-miyoo-avatar=""/);
  assert.match(pillHtml, /data-status="needs-you"/);
  assert.match(pillHtml, /data-miyoo-status-ring="true"[^>]*data-status="needs-you"[^>]*data-variant="pill"/);
  assert.doesNotMatch(pillHtml, /data-testid="companion-pill-aurora"/);
  assert.match(pillHtml, /data-has-ask="true"/);
  assert.doesNotMatch(pillHtml, /data-glyph="Sparkles"/);

  // 阶段 ② composer：单一表面切为 stage="composer"，单行极简胶囊 + 左侧复用 AgentPickerPanel 按钮 + 属性摘要 + 语音 + 发送（无二选一分叉与多余三栏 Tab）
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
  assert.match(composerHtml, /data-testid="companion-agent-trigger"/);
  assert.match(composerHtml, /class="[^"]*companion-agent-trigger companion-capsule-icon-btn[^"]*"[^>]*data-testid="companion-agent-trigger"/);
  assert.match(composerHtml, /data-glyph="Plus"[^>]*data-glyph-size="18"/);
  assert.match(composerHtml, /data-testid="companion-capsule-input"/);
  assert.match(composerHtml, /data-testid="companion-style-summary"/);
  assert.match(composerHtml, /class="[^"]*companion-capsule-icon-btn[^"]*"[^>]*data-testid="companion-voice-trigger"/);
  assert.match(composerHtml, /data-glyph="Mic"[^>]*data-glyph-size="18"/);
  assert.match(composerHtml, /data-testid="companion-composer-send"/);
  assert.match(composerHtml, /data-glyph="ArrowUp"[^>]*data-glyph-size="18"/);
  assert.match(composerHtml, /data-testid="companion-hover-bridge"/);
  assert.doesNotMatch(composerHtml, /companion-plus-trigger|companion-save-comment-only|companion-agent-picker-trigger|companion-skill-picker-trigger|companion-mcp-picker-trigger/);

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
  assert.doesNotMatch(cardHtml, /data-testid="companion-hold-compare"/);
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

test('[业务] companion-entry：.workspace-statusbar 正确识别为底栏避障且 observeWorkspaceChrome 单帧 rAF 订阅相机与壳层（零 style 监听）', async () => {
  const { COMPANION_CHROME_SELECTORS, readCompanionChromeRects } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { observeWorkspaceChrome } = await loadBundledModule('src/agents/companion-anchor-dom.mjs', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { createCanvasCameraStore } = await import('../../src/canvas/canvas-camera-store.mjs');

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

  // 2) 验证 observeWorkspaceChrome 不再监听 .canvas-plane style 或 .react-flow__viewport，仅订阅壳层 ResizeObserver 与 cameraStore 停稳
  const attrs = new Set();
  const mutCallbacks = [];
  const resizeCallbacks = [];
  const observedTargets = [];
  const observedFilters = [];
  const flowViewport = { id: 'rf-viewport' };
  const plane = {
    hasAttribute: name => attrs.has(name),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720 }),
    querySelector: sel => (sel === '.react-flow__viewport' ? flowViewport : null),
  };
  class FakeMutationObserver {
    constructor(cb) { mutCallbacks.push(cb); }
    observe(target, opts) { observedTargets.push(target); observedFilters.push(opts?.attributeFilter ?? []); }
    disconnect() {}
  }
  class FakeResizeObserver {
    constructor(cb) { resizeCallbacks.push(cb); }
    observe() {}
    disconnect() {}
  }
  const cameraStore = createCanvasCameraStore({ x: 0, y: 0, zoom: 1, moving: false });
  const frames = [];
  const gestureEvents = [];
  const remeasures = [];
  const dispose = observeWorkspaceChrome({
    plane,
    doc: mockDoc,
    win: { addEventListener: () => {}, removeEventListener: () => {} },
    cameraStore,
    onGestureChange: busy => gestureEvents.push(busy),
    onRemeasure: info => remeasures.push(info),
    MutationObserverCtor: FakeMutationObserver,
    ResizeObserverCtor: FakeResizeObserver,
    scheduleFrame: cb => { frames.push(cb); return frames.length; },
    cancelFrame: () => {},
  });

  assert.equal(observedTargets.includes(plane), true);
  assert.equal(observedTargets.includes(flowViewport), false, '严禁监听 .react-flow__viewport');
  assert.equal(observedFilters.some(f => f.includes('style')), false, '严禁监听 .canvas-plane style');

  // 初始挂载合并 1 帧 rAF 重测
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(remeasures.length, 1);

  // 模拟相机移动 → 派发 GESTURE_START；停稳后 → 派发 GESTURE_END 并合并单帧 rAF 重测
  cameraStore.update({ x: 40, y: 20, zoom: 1.2 }, { moving: true, syncDom: false });
  assert.deepEqual(gestureEvents, [true]);
  assert.equal(frames.length, 0);

  cameraStore.setMoving(false);
  assert.deepEqual(gestureEvents, [true, false]);
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(remeasures.length, 2);
  assert.equal(remeasures[1].bumpLayout, true);

  // 模拟画板拖拽开始/结束
  attrs.add('data-board-moving');
  mutCallbacks[0]([]);
  assert.deepEqual(gestureEvents, [true, false, true]);
  assert.equal(frames.length, 0);

  attrs.delete('data-board-moving');
  mutCallbacks[0]([]);
  assert.deepEqual(gestureEvents, [true, false, true, false]);
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(remeasures.length, 3);

  // 模拟 ResizeObserver 触发 → 调度单帧 rAF 重测
  resizeCallbacks[0]();
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(remeasures.length, 4);

  dispose();
  cameraStore.dispose();
});

function findElementInTree(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElementInTree(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (predicate(node)) return node;
  if (node.props) {
    for (const key of ['children', 'footerActions', 'input', 'sendActions', 'sendButton', 'drawer', 'content']) {
      if (node.props[key] !== undefined) {
        const hit = findElementInTree(node.props[key], predicate);
        if (hit) return hit;
      }
    }
  }
  return null;
}

test('[业务] companion-entry：点击左侧模型/会话选择器阻止冒泡、同步锁定 Dirty Lock 保持单行胶囊展开且复用 AgentPickerPanel', async () => {
  const { CompanionEntrySurface, resolveCompanionPillAvatarStatus } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { CompanionCapsule } = await loadBundledModule('src/agents/companion-capsule.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  assert.equal(resolveCompanionPillAvatarStatus({ pendingAskCount: 1, isSceneWorking: true }), 'needs-you');
  assert.equal(resolveCompanionPillAvatarStatus({ pendingAskCount: 0, isSceneWorking: true }), 'working');
  assert.equal(resolveCompanionPillAvatarStatus({ pendingAskCount: 0, isSceneWorking: false, isHovering: true }), 'hover');
  assert.equal(resolveCompanionPillAvatarStatus({ pendingAskCount: 0, isSceneWorking: false, isHovering: false }), 'idle');

  const store = createCompanionStreamStore();
  const anchor = {
    kind: COMPANION_ANCHOR_KINDS.BOARD,
    boardId: 'b-1',
    rect: { left: 400, top: 180, width: 390, height: 500 },
  };
  let state = createCompanionEntryState({
    phase: COMPANION_STATES.COMPOSER,
    anchor,
    lockedSide: 'top',
  });
  const dispatched = [];
  const dispatch = action => {
    dispatched.push(action);
    state = reduceCompanionEntry(state, action);
  };

  let capturedSurface = null;
  let capturedCapsule = null;
  function SurfaceProbe() {
    const tree = CompanionEntrySurface({
      state,
      dispatch,
      sceneId: 'scene-1',
      sceneTitle: '动态浏览页',
      agents: [{ agentId: 'orca-claude', name: 'Claude', groupIds: ['scene-1'] }],
      targetAgent: { agentId: 'orca-claude', name: 'Claude', groupIds: ['scene-1'] },
      viewportRect: { left: 0, top: 0, width: 1280, height: 720 },
      store,
    });
    capturedSurface = findElementInTree(tree, el => el?.props?.['data-testid'] === 'companion-morph-surface');
    capturedCapsule = findElementInTree(tree, el => typeof el?.type === 'function' && el.type.name === 'CompanionCapsule');
    return tree;
  }
  const initialHtml = renderToStaticMarkup(React.createElement(SurfaceProbe));
  assert.match(initialHtml, /data-testid="companion-entry-composer"/);
  assert.match(initialHtml, /data-testid="companion-agent-trigger"/);
  assert.ok(capturedSurface?.props?.onPointerLeave);
  assert.ok(capturedCapsule?.props?.onAgentPickerOpenChange);

  let capturedPopover = null;
  let capturedTriggerBtn = null;
  function CapsuleProbe() {
    const capsuleTree = CompanionCapsule({
      ...capturedCapsule.props,
    });
    capturedPopover = findElementInTree(capsuleTree, el => el?.props?.testId === 'companion-agent-popover');
    capturedTriggerBtn = findElementInTree(capsuleTree, el => el?.props?.['data-testid'] === 'companion-agent-trigger');
    return capsuleTree;
  }
  renderToStaticMarkup(React.createElement(CapsuleProbe));
  assert.ok(capturedTriggerBtn?.props?.onPointerDown);
  assert.ok(capturedTriggerBtn?.props?.onClick);
  assert.equal(capturedPopover.props.placement, 'above');
  assert.equal(capturedPopover.props.alignment, 'start');
  assert.equal(capturedPopover.props.popoverClassName, 'companion-agent-popover');

  let pointerDownStopped = false;
  let clickStopped = false;
  capturedTriggerBtn.props.onPointerDown({ stopPropagation: () => { pointerDownStopped = true; } });
  capturedTriggerBtn.props.onClick({ stopPropagation: () => { clickStopped = true; } });

  assert.equal(pointerDownStopped, true);
  assert.equal(clickStopped, true);
  assert.equal(state.dirty.hasOpenSubmenu, true);
  assert.equal(state.phase, COMPANION_STATES.COMPOSER);

  // 即使紧接着触发 surface onPointerLeave，也绝不收起 composer
  capturedSurface.props.onPointerLeave({
    relatedTarget: { closest: () => null, querySelector: () => null },
  });
  assert.equal(state.phase, COMPANION_STATES.COMPOSER);
  assert.equal(dispatched.some(a => a.type === 'POINTER_LEAVE'), false);

  assert.equal(typeof capturedPopover.props.onClose, 'function');
  assert.equal(typeof capturedPopover.props.onSelectSession, 'function');
  assert.equal(capturedPopover.props.onExpandSession, undefined);
});

test('[业务] 回归：评论落点重复重渲染不触发 React #185、点空白隐藏无待机位、按 V 选元素即现入口且改属性落气泡、评论按权限分流', async () => {
  const {
    companionAnchorSignature,
    measureDomAnchor,
    shouldSyncCompanionAnchor,
  } = await loadBundledModule('src/agents/companion-anchor-dom.mjs', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { InlineReviewOverlay } = await loadBundledModule('src/review/inline-review.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { deriveUnifiedAvatarPins, resolvePinInteractionPlan } = await loadBundledModule('src/review/unified-avatar-pin-model.mjs', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const prevDoc = globalThis.document;
  const prevCss = globalThis.CSS;
  try {
    const boardSurfaceRect = { left: 320, top: 140, right: 710, bottom: 700, width: 390, height: 560 };
    const deviceContentRect = { left: 320, top: 140, right: 710, bottom: 700, width: 390, height: 560 };
    globalThis.CSS = { escape: s => String(s) };
    globalThis.document = {
      querySelectorAll: () => [],
      querySelector(sel) {
        if (sel.includes('.device-content') || sel.includes('.device-layer-body')) {
          return { getBoundingClientRect: () => deviceContentRect };
        }
        if (sel.includes('.board-surface')) {
          return { getBoundingClientRect: () => boardSurfaceRect };
        }
        return null;
      },
    };

    // 1) 按 C 落点产生 review.draft={ type: 'add' }，连续 80 次重渲染（每次重建 review/styles 新对象引用）：
    //    SET_ANCHOR 仅派发 1 次，绝不死循环触发 React #185
    let state = createCompanionEntryState();
    let lastSig = '';
    let lastAutoExpandedKey = '';
    let dispatchCount = 0;

    for (let renderIdx = 0; renderIdx < 80; renderIdx += 1) {
      const freshReview = {
        draft: { type: 'add', id: 'draft-login-1', text: '', anchor: { scene: 'board-login', point: { x: 0.4, y: 0.5 } } },
      };
      const freshStyles = { element: null, selectedPage: null };
      const anchor = measureDomAnchor({
        currentSceneId: 'scene-auth',
        sceneBoards: [{ id: 'board-login' }],
        selectedBoardIds: ['board-login'],
        styles: freshStyles,
        review: freshReview,
        canCollaborateAgent: true,
        mode: 'comment',
      });
      assert.equal(anchor?.kind, COMPANION_ANCHOR_KINDS.COMMENT_DRAFT);
      const nextSig = companionAnchorSignature(anchor);
      const decision = shouldSyncCompanionAnchor({
        nextSig,
        lastSig,
        anchor,
        currentSceneId: 'scene-auth',
        lastAutoExpandedKey,
      });
      if (decision.shouldDispatch) {
        dispatchCount += 1;
        lastSig = nextSig;
        lastAutoExpandedKey = decision.nextAutoExpandedKey;
        state = reduceCompanionEntry(state, {
          type: 'SET_ANCHOR',
          anchor,
          autoExpandComposer: decision.autoExpandComposer,
        });
      }
    }
    assert.equal(dispatchCount, 1);
    assert.equal(state.phase, COMPANION_STATES.COMPOSER);
    assert.equal(state.anchor?.kind, COMPANION_ANCHOR_KINDS.COMMENT_DRAFT);

    // 2) 无选中对象 / 点击空白画布：measureDomAnchor 返回 null，phase 优雅隐藏（绝不退回右下角 STANDBY）
    const blankAnchor = measureDomAnchor({
      currentSceneId: 'scene-auth',
      sceneBoards: [{ id: 'board-login' }],
      selectedBoardIds: [],
      selectedSection: null,
      styles: null,
      review: { draft: null },
      canCollaborateAgent: true,
      mode: 'preview',
    });
    assert.equal(blankAnchor, null);
    state = reduceCompanionEntry(state, { type: 'SET_ANCHOR', anchor: blankAnchor, forceClear: true });
    assert.equal(state.phase, COMPANION_STATES.HIDDEN);
    const hiddenHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
      state,
      dispatch: () => {},
      sceneId: 'scene-auth',
      viewportRect: { left: 0, top: 0, width: 1280, height: 720 },
      store: createCompanionStreamStore(),
    }));
    assert.equal(hiddenHtml, '');

    // 3) 按 V 选中页面内元素本身即出现 ELEMENT 入口（无需等待改属性）；一旦修改属性同时在元素原地落统一头像气泡，Hover 展开带摘要的阶段 ② 输入框
    const editElementAnchor = measureDomAnchor({
      currentSceneId: 'scene-auth',
      sceneBoards: [{ id: 'board-login' }],
      selectedBoardIds: ['board-login'],
      styles: {
        element: { selector: '#login-btn', tag: 'button', text: '登录' },
        selectedPage: { sceneId: 'board-login', route: '/login' },
        anchorRect: { x: 80, y: 200, w: 160, h: 44 },
      },
      bridges: { get: () => ({ state: { viewport: { w: 390, h: 560 } } }) },
      review: { draft: null },
      canCollaborateAgent: true,
      mode: 'edit',
    });
    assert.equal(editElementAnchor?.kind, COMPANION_ANCHOR_KINDS.ELEMENT);
    assert.equal(editElementAnchor?.selector, '#login-btn');
    assert.equal(editElementAnchor?.boardId, 'board-login');

    // 手势（拖拽/平移/缩放）开始立即隐藏，结束若仍选中则恢复 pill
    let gestureState = reduceCompanionEntry(createCompanionEntryState(), { type: 'SET_ANCHOR', anchor: editElementAnchor });
    assert.equal(gestureState.phase, COMPANION_STATES.PILL);
    gestureState = reduceCompanionEntry(gestureState, { type: 'GESTURE_START' });
    assert.equal(gestureState.phase, COMPANION_STATES.HIDDEN);
    gestureState = reduceCompanionEntry(gestureState, { type: 'GESTURE_END' });
    assert.equal(gestureState.phase, COMPANION_STATES.PILL);

    const pinsAfterStyleEdit = deriveUnifiedAvatarPins({
      changeItems: [{
        id: 'style:1',
        kind: 'style',
        status: 'pending',
        sceneId: 'board-login',
        route: '/login',
        selector: '#login-btn',
        prop: 'borderRadius',
        label: '圆角',
        before: '4px',
        after: '12px',
        anchorId: 'anc-btn-1',
      }],
      annotations: [],
      isPublicReview: false,
    });
    assert.equal(pinsAfterStyleEdit.length, 1);
    const hoverStylePin = resolvePinInteractionPlan({
      eventType: 'hover',
      pin: pinsAfterStyleEdit[0],
      isPublicReview: false,
      canCollaborateAgent: true,
    });
    assert.equal(hoverStylePin.targetPhase, 'composer');
    assert.equal(hoverStylePin.openComposer, true);
    assert.equal(hoverStylePin.openHoverPreview, false);
    assert.match(hoverStylePin.styleSummary, /圆角/);
    const clickStylePin = resolvePinInteractionPlan({
      eventType: 'click',
      pin: pinsAfterStyleEdit[0],
      isPublicReview: false,
      canCollaborateAgent: true,
    });
    assert.equal(clickStylePin.targetPhase, 'session-card');
    assert.equal(clickStylePin.openSessionCard, true);
    assert.equal(clickStylePin.locked, true);
    assert.deepEqual(clickStylePin.pendingStyleItemIds, ['style:1']);

    // 4) 按 C 评论权限分流：有权限走统一三态浮窗（InlineReviewOverlay 隐藏旧框/旧钉），公网无权限回退默认纯评论框与纯评论钉
    const commentState = createCompanionEntryState({
      phase: COMPANION_STATES.COMPOSER,
      anchor: {
        kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT,
        sceneId: 'scene-auth',
        boardId: 'board-login',
        draftId: 'draft-login-1',
        point: { x: 476, y: 420 },
      },
    });
    const localCompanionHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
      state: commentState,
      dispatch: () => {},
      sceneId: 'scene-auth',
      canCollaborateAgent: true,
      viewportRect: { left: 0, top: 0, width: 1280, height: 720 },
      store: createCompanionStreamStore(),
    }));
    assert.match(localCompanionHtml, /data-testid="companion-entry-composer"/);
    assert.match(localCompanionHtml, /data-testid="companion-agent-trigger"/);
    assert.match(localCompanionHtml, /data-testid="companion-capsule-input"/);
    assert.doesNotMatch(localCompanionHtml, /companion-save-comment-only/);

    // 5) 按 C 点击画布空白处/画板外：生成 freeCanvas=true 的 COMMENT_DRAFT 并自动展开单行胶囊；选中元素已有属性气泡时随行圆球让位
    const freeCanvasAnchor = measureDomAnchor({
      currentSceneId: 'scene-auth',
      sceneBoards: [{ id: 'board-login' }],
      freeCanvasDraft: {
        id: 'free-1',
        sceneId: 'scene-auth',
        worldPoint: { x: 240, y: 180 },
        clientPoint: { x: 520, y: 310 },
      },
      canCollaborateAgent: true,
      mode: 'comment',
    });
    assert.equal(freeCanvasAnchor?.kind, COMPANION_ANCHOR_KINDS.COMMENT_DRAFT);
    assert.equal(freeCanvasAnchor?.freeCanvas, true);
    assert.equal(freeCanvasAnchor?.draftId, 'free-1');

    const yieldedElementAnchor = measureDomAnchor({
      currentSceneId: 'scene-auth',
      sceneBoards: [{ id: 'board-login' }],
      selectedBoardIds: ['board-login'],
      styles: {
        element: { selector: '#login-btn', tag: 'button', text: '登录' },
        selectedPage: { sceneId: 'board-login', route: '/login' },
        anchorRect: { x: 80, y: 200, w: 160, h: 44 },
      },
      hasActiveElementPin: true,
      canCollaborateAgent: true,
      mode: 'edit',
    });
    assert.equal(yieldedElementAnchor, null);

    const localInlineHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
      visible: true,
      showPassivePins: false,
      hideDraftComposer: true,
      pins: [{ id: 'a-1', scene: 'board-login', x: 420, y: 360 }],
      draft: { type: 'add', id: 'draft-login-1', text: '', anchor: { scene: 'board-login', point: { x: 0.4, y: 0.5 } } },
      draftPoint: { x: 476, y: 420 },
      itemsById: new Map([['a-1', { id: 'a-1', scene: 'board-login', text: '旧评论', author: '杰哥', createdAt: 1 }]]),
      bounds: { left: 0, top: 0, right: 1280, bottom: 720 },
      authorProfile: { name: '杰哥' },
    }));
    assert.doesNotMatch(localInlineHtml, /data-testid="inline-comment-composer"/);
    assert.doesNotMatch(localInlineHtml, /data-annotation-pin-id="a-1"/);

    const publicCompanionHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
      state: commentState,
      dispatch: () => {},
      sceneId: 'scene-auth',
      canCollaborateAgent: false,
      viewportRect: { left: 0, top: 0, width: 1280, height: 720 },
      store: createCompanionStreamStore(),
    }));
    assert.equal(publicCompanionHtml, '');

    const publicInlineHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
      visible: true,
      showPassivePins: true,
      hideDraftComposer: false,
      pins: [{ id: 'a-1', scene: 'board-login', x: 420, y: 360 }],
      draft: { type: 'add', id: 'draft-login-1', text: '', anchor: { scene: 'board-login', point: { x: 0.4, y: 0.5 } } },
      draftPoint: { x: 476, y: 420 },
      itemsById: new Map([['a-1', { id: 'a-1', scene: 'board-login', text: '旧评论', author: '访客', createdAt: 1 }]]),
      bounds: { left: 0, top: 0, right: 1280, bottom: 720 },
      authorProfile: { name: '访客' },
    }));
    assert.match(publicInlineHtml, /data-testid="inline-comment-composer"/);
    assert.match(publicInlineHtml, /data-annotation-pin-id="a-1"/);

    // 6) 统一气泡 IP/头像状态切换：working 态渲染带真实 status 的 MiyooAvatar（无星芒），静默 draft 常态自然切换为用户头像 ReviewAvatar
    const { UnifiedAvatarPinStage } = await loadBundledModule('src/review/unified-avatar-pins.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });
    const workingPinHtml = renderToStaticMarkup(React.createElement(UnifiedAvatarPinStage, {
      pins: [{
        id: 'pin:canvas:scene-1',
        anchorId: 'canvas:scene-1',
        placement: 'canvas',
        sceneId: 'scene-1',
        lifecycle: 'working',
        unverifiedCount: 1,
        kinds: ['prompt'],
        x: 680,
        y: 660,
        items: [{ id: 'prompt:1', kind: 'prompt', status: 'notified' }],
      }],
    }));
    assert.match(workingPinHtml, /data-miyoo-avatar=""/);
    assert.match(workingPinHtml, /data-status="working"/);
    assert.doesNotMatch(workingPinHtml, /data-glyph="Sparkles"/);

    const idlePinHtml = renderToStaticMarkup(React.createElement(UnifiedAvatarPinStage, {
      pins: [{
        id: 'pin:board:b-2',
        anchorId: 'board:b-2',
        placement: 'board',
        sceneId: 'b-2',
        lifecycle: 'awaiting_verify',
        unverifiedCount: 1,
        kinds: ['prompt'],
        x: 680,
        y: 660,
        items: [{ id: 'prompt:2', kind: 'prompt', status: 'done' }],
      }],
    }));
    assert.match(idlePinHtml, /data-pin-visual="avatar"/);
    assert.doesNotMatch(idlePinHtml, /data-miyoo-avatar=""/);
    assert.doesNotMatch(idlePinHtml, /data-glyph="Sparkles"/);
  } finally {
    globalThis.document = prevDoc;
    globalThis.CSS = prevCss;
  }
});

test('[业务] companion-capsule：40px 展开首帧空输入绝不误撑高，宽度到位后按实际宽度重测 scrollHeight', async () => {
  const {
    CAPSULE_SINGLE_LINE_HEIGHT,
    measureCapsuleTextareaHeight,
    resolveSlashMenuPlacement,
  } = await loadBundledModule('src/agents/companion-capsule.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 靠近视口顶部（top < 240）时自动翻转向下展开，避免被顶边裁切
  assert.equal(resolveSlashMenuPlacement({ top: 120 }), 'bottom');
  assert.equal(resolveSlashMenuPlacement({ top: 239 }), 'bottom');
  assert.equal(resolveSlashMenuPlacement({ top: 240 }), 'top');
  assert.equal(resolveSlashMenuPlacement({ top: 420 }), 'top');
  assert.equal(resolveSlashMenuPlacement(null), 'top');

  // 模拟从 40px 圆形入口展开首帧：若读取 scrollHeight 会误报 140px
  let scrollHeightReads = 0;
  let currentScrollHeight = 140;
  const fakeTextarea = {
    style: { height: '', overflowY: '' },
    get scrollHeight() {
      scrollHeightReads += 1;
      return currentScrollHeight;
    },
  };

  // 空文本时绝不读 scrollHeight，直接锁定单行高度
  const emptyRes = measureCapsuleTextareaHeight(fakeTextarea, '');
  assert.equal(scrollHeightReads, 0);
  assert.equal(emptyRes.height, CAPSULE_SINGLE_LINE_HEIGHT);
  assert.equal(emptyRes.multiline, false);
  assert.equal(fakeTextarea.style.height, `${CAPSULE_SINGLE_LINE_HEIGHT}px`);
  assert.equal(fakeTextarea.style.overflowY, 'hidden');

  // 有多行文本且宽度展开到 320px 后按实际 scrollHeight 自然撑高
  currentScrollHeight = 64;
  const multiRes = measureCapsuleTextareaHeight(fakeTextarea, '第一行\n第二行');
  assert.equal(scrollHeightReads, 1);
  assert.equal(multiRes.height, 64);
  assert.equal(multiRes.multiline, true);
  assert.equal(fakeTextarea.style.height, '64px');
  assert.equal(fakeTextarea.style.overflowY, 'hidden');

  // 超出最大高度后封顶 140px 并开启纵向滚动
  currentScrollHeight = 220;
  const cappedRes = measureCapsuleTextareaHeight(fakeTextarea, '很长很长的多行文本\n'.repeat(10));
  assert.equal(cappedRes.height, 140);
  assert.equal(cappedRes.multiline, true);
  assert.equal(fakeTextarea.style.height, '140px');
  assert.equal(fakeTextarea.style.overflowY, 'auto');
});

test('[业务] 左侧切回已有场景级头像气泡的场景时，即使签名已被清空也必清旧场景锚点不残留 AI 入口', async () => {
  const { shouldSyncCompanionAnchor } = await loadBundledModule('src/agents/companion-anchor-dom.mjs', { jsx: 'automatic' });
  const res = shouldSyncCompanionAnchor({
    nextSig: '',
    lastSig: '',
    anchor: null,
    hasCurrentAnchor: true,
    currentSceneId: 'g-album-core',
  });
  assert.equal(res.shouldDispatch, true, '旧场景 anchor 仍存在且新场景返回 null 时必须派发清空');
  const idleRes = shouldSyncCompanionAnchor({
    nextSig: '',
    lastSig: '',
    anchor: null,
    hasCurrentAnchor: false,
    currentSceneId: 'g-album-core',
  });
  assert.equal(idleRes.shouldDispatch, false, '本就无 anchor 时保持幂等不重复派发');
});
