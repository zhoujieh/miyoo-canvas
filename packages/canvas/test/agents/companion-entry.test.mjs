import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  ANCHOR_GAP_PX,
  COMPANION_ANCHOR_KINDS,
  COMPANION_PILL_SIZE,
  COMPANION_STATES,
  createCompanionEntryState,
  resolveCompanionEntryMotion,
} from '../../src/agents/companion-entry-model.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';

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
  if (node.props?.children !== undefined) {
    return findElementInTree(node.props.children, predicate);
  }
  return null;
}

test('[业务] companion-entry：空场景直接定位于左侧菜单外缘且无跨屏弹簧位移', async () => {
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const leftPanelRect = { left: 12, top: 48, width: 220, height: 640 };
  const sceneNavItemRect = { left: 20, top: 204, width: 204, height: 32 };
  const viewportRect = { left: 0, top: 0, width: 1280, height: 760 };
  const toolbarRect = { left: 1228, top: 120, width: 40, height: 360 };
  const bottomBarRect = { left: 0, top: 716, width: 1280, height: 44 };
  const store = createCompanionStreamStore();

  let capturedPortal = null;
  function PortalProbe(props) {
    const tree = CompanionEntrySurface(props);
    capturedPortal = findElementInTree(tree, el => el?.props?.['data-testid'] === 'companion-entry-portal');
    return tree;
  }

  // 1) 左侧场景菜单点击空场景：portal 直接落位 left/top（纯 px 字符串，非 MotionValue/useSpring），应用右侧方向入场
  const expectedX = leftPanelRect.left + leftPanelRect.width + ANCHOR_GAP_PX;
  const expectedY = Math.round(sceneNavItemRect.top + sceneNavItemRect.height / 2 - COMPANION_PILL_SIZE / 2);
  renderToStaticMarkup(React.createElement(PortalProbe, {
    state: createCompanionEntryState({
      phase: COMPANION_STATES.PILL,
      anchor: {
        kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE,
        sceneId: 'scene-empty',
        sceneNavItemRect,
      },
    }),
    dispatch: () => {},
    sceneId: 'scene-empty',
    viewportRect,
    leftPanelRect,
    toolbarRect,
    bottomBarRect,
    lastPointerPoint: { x: 112, y: 220 },
    store,
  }));

  assert.ok(capturedPortal, 'expected companion-entry-portal to render');
  assert.equal(capturedPortal.props['data-companion-side'], 'right');
  assert.equal(capturedPortal.props.style.left, `${expectedX}px`);
  assert.equal(capturedPortal.props.style.top, `${expectedY}px`);
  assert.equal('x' in capturedPortal.props.style, false);
  assert.equal('y' in capturedPortal.props.style, false);

  const expectedRightMotion = resolveCompanionEntryMotion({ side: 'right', reduced: false });
  assert.deepEqual(capturedPortal.props.initial, expectedRightMotion.initial);
  assert.deepEqual(capturedPortal.props.animate, expectedRightMotion.animate);
  assert.deepEqual(capturedPortal.props.exit, expectedRightMotion.exit);
  assert.deepEqual(capturedPortal.props.transition, expectedRightMotion.transition);

  // 2) 在画布空白区靠近右缘点击空场景：就近翻转到左侧直接落位，不回页面正中
  capturedPortal = null;
  renderToStaticMarkup(React.createElement(PortalProbe, {
    state: createCompanionEntryState({
      phase: COMPANION_STATES.PILL,
      anchor: {
        kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE,
        sceneId: 'scene-empty',
        sceneNavItemRect,
      },
    }),
    dispatch: () => {},
    sceneId: 'scene-empty',
    viewportRect,
    leftPanelRect,
    toolbarRect,
    bottomBarRect,
    lastPointerPoint: { x: 1120, y: 380 },
    store,
  }));

  assert.ok(capturedPortal);
  assert.equal(capturedPortal.props['data-companion-side'], 'left');
  assert.equal(capturedPortal.props.style.left, `${1120 - ANCHOR_GAP_PX - COMPANION_PILL_SIZE}px`);
  assert.equal(capturedPortal.props.style.top, `${380 - COMPANION_PILL_SIZE / 2}px`);
  assert.deepEqual(capturedPortal.props.initial, resolveCompanionEntryMotion({ side: 'left', reduced: false }).initial);
});

test('[业务] companion-anchor-dom：采集可见场景行 sceneNavItemRect 并纳入锚点签名', async () => {
  const {
    companionAnchorSignature,
    measureDomAnchor,
  } = await loadBundledModule('src/agents/companion-anchor-dom.mjs', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const prevDoc = globalThis.document;
  const prevCss = globalThis.CSS;
  try {
    globalThis.CSS = { escape: v => String(v) };
    const panelRect = { left: 12, top: 48, right: 232, bottom: 688, width: 220, height: 640 };
    let itemRect = { left: 20, top: 180, right: 224, bottom: 212, width: 204, height: 32 };
    let panelInert = false;
    let useFallbackCurrent = false;

    const panel = {
      get inert() { return panelInert; },
      hasAttribute: attr => (attr === 'inert' ? panelInert : false),
      getBoundingClientRect: () => panelRect,
      querySelector: sel => {
        if (!useFallbackCurrent && sel === '[data-scene-order-id="scene-empty"]') {
          return { getBoundingClientRect: () => itemRect };
        }
        if (useFallbackCurrent && sel === '.scene-nav-item[aria-current="true"]') {
          return { getBoundingClientRect: () => itemRect };
        }
        return null;
      },
    };

    globalThis.document = {
      querySelector: sel => {
        if (!panelInert && sel.includes('#desktop-scenes:not([inert]):not([hidden])')) return panel;
        return null;
      },
    };

    const anchor1 = measureDomAnchor({
      currentSceneId: 'scene-empty',
      sceneBoards: [],
      canCollaborateAgent: true,
      mode: 'preview',
    });
    assert.equal(anchor1.kind, COMPANION_ANCHOR_KINDS.EMPTY_SCENE);
    assert.deepEqual(anchor1.sceneNavItemRect, { left: 20, top: 180, right: 224, bottom: 212, width: 204, height: 32 });

    // 场景行垂直位移（例如滚屏或增删上方场景）必须改变 companionAnchorSignature
    const sig1 = companionAnchorSignature(anchor1);
    itemRect = { left: 20, top: 244, right: 224, bottom: 276, width: 204, height: 32 };
    const anchor2 = measureDomAnchor({
      currentSceneId: 'scene-empty',
      sceneBoards: [],
      canCollaborateAgent: true,
      mode: 'preview',
    });
    assert.notEqual(companionAnchorSignature(anchor2), sig1);

    // 回退 .scene-nav-item[aria-current="true"] 命中可见行
    useFallbackCurrent = true;
    const anchorFallback = measureDomAnchor({
      currentSceneId: 'scene-empty',
      sceneBoards: [],
      recentlyCreatedSceneId: 'scene-empty',
      canCollaborateAgent: true,
      mode: 'preview',
    });
    assert.equal(anchorFallback.kind, COMPANION_ANCHOR_KINDS.SCENE_CREATED);
    assert.equal(anchorFallback.sceneNavItemRect?.top, 244);

    // 场景行滚出 #desktop-scenes 可见区域或面板收起（inert）时忽略 sceneNavItemRect
    itemRect = { left: 20, top: 760, right: 224, bottom: 792, width: 204, height: 32 };
    const outOfView = measureDomAnchor({
      currentSceneId: 'scene-empty',
      sceneBoards: [],
      canCollaborateAgent: true,
      mode: 'preview',
    });
    assert.equal(outOfView.sceneNavItemRect, undefined);

    itemRect = { left: 20, top: 180, right: 224, bottom: 212, width: 204, height: 32 };
    panelInert = true;
    const hiddenPanel = measureDomAnchor({
      currentSceneId: 'scene-empty',
      sceneBoards: [],
      canCollaborateAgent: true,
      mode: 'preview',
    });
    assert.equal(hiddenPanel.sceneNavItemRect, undefined);
  } finally {
    globalThis.document = prevDoc;
    globalThis.CSS = prevCss;
  }
});

test('[业务] companion-entry：按 C 落点拉镜头期零半透明瞬隐、到位后从头像侧弹簧展开，且左侧展开右缘恒定无闪烁残影', async () => {
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { CompanionCapsule } = await loadBundledModule('src/agents/companion-capsule.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { UnifiedAvatarPinStage } = await loadBundledModule('src/review/unified-avatar-pins.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const store = createCompanionStreamStore();
  const viewportRect = { left: 0, top: 0, width: 1280, height: 760 };

  let capturedPortal = null;
  function PortalProbe(props) {
    const tree = CompanionEntrySurface(props);
    capturedPortal = findElementInTree(tree, el => el?.props?.['data-testid'] === 'companion-entry-portal');
    return tree;
  }

  // 1) 按 C 落点触发拉镜头期间（gestureSuppressed=true）：直接瞬隐返回空，杜绝半透明拖影
  const commentAnchor = {
    kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT,
    freeCanvas: true,
    sceneId: 'scene-1',
    draftId: 'free-draft-1',
    point: { x: 420, y: 360 },
  };
  const movingHtml = renderToStaticMarkup(React.createElement(PortalProbe, {
    state: createCompanionEntryState({
      phase: COMPANION_STATES.COMPOSER,
      anchor: commentAnchor,
      gestureSuppressed: true,
    }),
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect,
    store,
  }));
  assert.equal(movingHtml, '');
  assert.equal(capturedPortal, null);

  // 2) 镜头到位后（gestureSuppressed=false）：首帧 opacity=1 弹簧展开，transformOrigin 指向头像钉侧
  capturedPortal = null;
  renderToStaticMarkup(React.createElement(PortalProbe, {
    state: createCompanionEntryState({
      phase: COMPANION_STATES.COMPOSER,
      anchor: commentAnchor,
      gestureSuppressed: false,
    }),
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect,
    store,
  }));
  assert.ok(capturedPortal, 'expected comment draft portal after camera settles');
  assert.equal(capturedPortal.props.initial.opacity, 1);
  assert.ok(capturedPortal.props.initial.scale < 1);
  assert.equal(capturedPortal.props.transition.type, 'spring');
  assert.equal(capturedPortal.props.style.transformOrigin, 'left center');

  // 3) 停靠方位与水平展开解耦：右侧余量足时向左停靠仍向右展开（左缘恒定）；贴近右缘时翻转向左展开（右缘恒定）
  const midBoardAnchor = { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-mid', rect: { left: 820, top: 140, width: 390, height: 500 } };
  const rightEdgeAnchor = { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-edge', rect: { left: 1040, top: 140, width: 200, height: 500 } };
  const measurePortal = (anchorArg, point, phase) => {
    capturedPortal = null;
    renderToStaticMarkup(React.createElement(PortalProbe, {
      state: createCompanionEntryState({ phase, anchor: anchorArg, lockedSide: phase === COMPANION_STATES.PILL ? null : 'left' }),
      dispatch: () => {}, sceneId: 'scene-1', viewportRect, lastPointerPoint: point, store,
    }));
    assert.ok(capturedPortal);
    const left = parseInt(capturedPortal.props.style.left, 10);
    const width = capturedPortal.props.style.width ? parseInt(capturedPortal.props.style.width, 10) : (phase === COMPANION_STATES.PILL ? 44 : phase === COMPANION_STATES.SESSION_CARD ? 420 : 368);
    return { dir: capturedPortal.props['data-expand-dir'], side: capturedPortal.props['data-companion-side'], left, width, rightEdge: left + width };
  };
  const midPill = measurePortal(midBoardAnchor, { x: 825, y: 260 }, COMPANION_STATES.PILL);
  const midComp = measurePortal(midBoardAnchor, { x: 825, y: 260 }, COMPANION_STATES.COMPOSER);
  const midCard = measurePortal(midBoardAnchor, { x: 825, y: 260 }, COMPANION_STATES.SESSION_CARD);
  assert.equal(midPill.side, 'left');
  assert.equal(midPill.dir, 'right');
  assert.equal(midComp.left, midPill.left);
  assert.equal(midCard.left, midPill.left);

  const edgePill = measurePortal(rightEdgeAnchor, { x: 1045, y: 260 }, COMPANION_STATES.PILL);
  const edgeComp = measurePortal(rightEdgeAnchor, { x: 1045, y: 260 }, COMPANION_STATES.COMPOSER);
  const edgeCard = measurePortal(rightEdgeAnchor, { x: 1045, y: 260 }, COMPANION_STATES.SESSION_CARD);
  assert.equal(edgePill.dir, 'left');
  assert.equal(edgeComp.width, 368);
  assert.equal(edgeCard.width, 420);
  assert.equal(edgeComp.rightEdge, edgePill.rightEdge);
  assert.equal(edgeCard.rightEdge, edgePill.rightEdge);

  // 4) 单行态 vs 多行双栏态结构 + 发送按钮点击回调
  const submitted = [];
  let sendBtnNode = null;
  function CapsuleProbe(props) {
    const tree = CompanionCapsule(props);
    sendBtnNode = findElementInTree(tree, el => el?.props?.['data-testid'] === 'companion-composer-send');
    return tree;
  }
  const singleHtml = renderToStaticMarkup(React.createElement(CapsuleProbe, {
    text: '单行文本',
    canSubmit: true,
    voice: { availability: { visible: true }, state: { phase: 'idle' } },
    onSubmit: val => submitted.push(val),
  }));
  assert.match(singleHtml, /data-testid="companion-capsule-body"[^>]*data-layout="single"/);
  assert.doesNotMatch(singleHtml, /data-multiline="true"/);
  assert.ok(sendBtnNode, 'expected companion-composer-send button');
  assert.equal(sendBtnNode.props.isDisabled, false);
  sendBtnNode.props.onSend();
  assert.deepEqual(submitted, ['单行文本']);

  const multiHtml = renderToStaticMarkup(React.createElement(CompanionCapsule, {
    text: '第一行内容\n第二行内容',
    canSubmit: true,
    voice: { availability: { visible: true }, state: { phase: 'idle' } },
  }));
  assert.match(multiHtml, /data-testid="companion-entry-composer"[^>]*data-multiline="true"/);
  assert.match(multiHtml, /data-testid="companion-capsule-body"[^>]*data-layout="multiline"/);
  assert.match(multiHtml, /class="companion-capsule-leading"/);
  assert.match(multiHtml, /class="companion-capsule-field"/);
  assert.match(multiHtml, /class="companion-capsule-actions"/);

  // 5) 空白画布停泊头像钉与草稿钉补齐 onPointerEnter / onPointerLeave / onClick，且世界坐标统一头像钉支持 hover
  const hovered = [];
  const left = [];
  const resumed = [];
  const locked = [];
  const hoveredPins = [];
  let parkedNode = null;
  let draftNode = null;
  let canvasPinNode = null;
  const parkedEntry = { id: 'free-park-1', sceneId: 'scene-1', x: 520, y: 310, text: '未发草稿' };
  const activeDraft = { id: 'free-active-1', sceneId: 'scene-1', text: '预览草稿', hoverPreview: true };
  const worldPin = {
    id: 'pin:canvas:scene-1:400,260:prompt:1',
    anchorId: 'canvas:scene-1:400,260:prompt:1',
    placement: 'canvas',
    sceneId: 'scene-1',
    point: { x: 400, y: 260, space: 'world' },
    x: 640,
    y: 380,
    lifecycle: 'awaiting_verify',
    unverifiedCount: 1,
    items: [{ id: 'prompt:1', kind: 'prompt', status: 'done', text: '新建列表页' }],
  };
  function PinProbe(props) {
    const tree = UnifiedAvatarPinStage(props);
    parkedNode = findElementInTree(tree, el => el?.props?.['data-testid'] === 'free-canvas-parked-pin');
    draftNode = findElementInTree(tree, el => el?.props?.['data-testid'] === 'free-canvas-draft-pin');
    canvasPinNode = findElementInTree(tree, el => el?.props?.['data-testid'] === 'unified-avatar-pin');
    return tree;
  }
  renderToStaticMarkup(React.createElement(PinProbe, {
    pins: [worldPin],
    freeCanvasDraft: activeDraft,
    freeDraftPoint: { x: 560, y: 320 },
    parkedFreeDrafts: [parkedEntry],
    onHoverFreeDraft: entry => hovered.push(entry.id),
    onLeaveFreeDraft: entry => left.push(entry.id),
    onResumeFreeDraft: entry => resumed.push(entry.id),
    onLockFreeDraft: entry => locked.push(entry.id),
    onHoverPin: pin => hoveredPins.push(pin.id),
  }));
  assert.ok(parkedNode, 'expected free-canvas-parked-pin');
  assert.equal(typeof parkedNode.props.onPointerEnter, 'function');
  assert.equal(typeof parkedNode.props.onPointerLeave, 'function');
  parkedNode.props.onPointerEnter();
  parkedNode.props.onPointerLeave();
  parkedNode.props.onClick({ stopPropagation() {} });
  assert.deepEqual(hovered, ['free-park-1']);
  assert.deepEqual(left, ['free-park-1']);
  assert.deepEqual(resumed, ['free-park-1']);
  assert.ok(draftNode, 'expected free-canvas-draft-pin');
  draftNode.props.onClick({ stopPropagation() {} });
  assert.deepEqual(locked, ['free-active-1']);
  assert.ok(canvasPinNode, 'expected world-space unified-avatar-pin');
  canvasPinNode.props.onPointerEnter();
  assert.deepEqual(hoveredPins, [worldPin.id]);
});

test('[业务] companion-entry（#130J / #130O）：44×44 品牌微光球 + Motion 原生自由拖动 + 统一 MiyooStatusRing（无四角取景框）', async () => {
  const { CompanionEntrySurface, resolveCompanionPillAvatarStatus, resolveCompanionRingStatus } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const {
    PILL_DRAG_ELASTIC,
    PILL_DRAG_THRESHOLD_PX,
    PILL_DRAG_TRANSITION,
    computePillDragTilt,
  } = await loadBundledModule('src/agents/use-companion-pill-interaction.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 1) 状态推导与拖拽倾角
  assert.equal(PILL_DRAG_THRESHOLD_PX, 4);
  assert.equal(PILL_DRAG_ELASTIC, 0.14);
  assert.deepEqual(PILL_DRAG_TRANSITION, { bounceStiffness: 420, bounceDamping: 28, power: 0.25, timeConstant: 180 });
  assert.equal(resolveCompanionPillAvatarStatus({ isDragging: true, isHovering: true }), 'dragging');
  assert.equal(resolveCompanionPillAvatarStatus({ isHovering: true }), 'hover');
  assert.deepEqual([{ voiceReady: true }, { voiceReady: true, isHovering: true }, { voiceReady: true, isVoiceRecording: true, isHovering: true }, { voiceReady: true, isSceneWorking: true }, { voiceReady: true, pendingAskCount: 1 }].map(resolveCompanionPillAvatarStatus), ['voice-ready', 'hover', 'voice-recording', 'working', 'needs-you']);
  assert.equal(resolveCompanionRingStatus({ connected: false }), 'offline');
  assert.equal(resolveCompanionRingStatus({ hasError: true }), 'error');
  assert.equal(resolveCompanionRingStatus({ pendingAskCount: 1, isSceneWorking: true }), 'needs-you');
  assert.equal(resolveCompanionRingStatus({ isSceneWorking: true }), 'working');
  assert.equal(resolveCompanionRingStatus({ isHovering: true }), 'hover');
  assert.equal(resolveCompanionRingStatus({ isDone: true }), 'done');
  assert.equal(resolveCompanionRingStatus({}), 'idle');
  assert.equal(computePillDragTilt(1200), 18);
  assert.equal(computePillDragTilt(-1200), -18);
  assert.equal(computePillDragTilt(0), 0);

  // 2) 44×44 品牌微光球 + 28px MiYoo IP + 统一 MiyooStatusRing + Motion 原生 drag props（PILL 可拖，COMPOSER/COMMENT_DRAFT 禁拖）
  const viewportRect = { left: 0, top: 0, width: 1280, height: 760 };
  const boardRect = { left: 320, top: 140, width: 390, height: 480 };
  const boardAnchor = { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-home', rect: boardRect };
  const store = createCompanionStreamStore();

  let capturedSurface = null;
  function SurfaceProbe(props) {
    const tree = CompanionEntrySurface(props);
    capturedSurface = findElementInTree(tree, el => el?.props?.['data-testid'] === 'companion-morph-surface');
    return tree;
  }

  const pillHtml = renderToStaticMarkup(React.createElement(SurfaceProbe, {
    state: createCompanionEntryState({ phase: COMPANION_STATES.PILL, anchor: boardAnchor }),
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect,
    store,
  }));
  assert.ok(capturedSurface, 'expected companion-morph-surface');
  assert.equal(capturedSurface.props.animate.width, 44);
  assert.equal(capturedSurface.props.animate.borderRadius, 22);
  assert.equal(capturedSurface.props.drag, true);
  assert.equal(capturedSurface.props.dragElastic, 0.14);
  assert.deepEqual(capturedSurface.props.dragTransition, PILL_DRAG_TRANSITION);
  assert.ok(capturedSurface.props.dragConstraints && capturedSurface.props.dragConstraints.left <= 0 && capturedSurface.props.dragConstraints.right >= 0);
  assert.match(pillHtml, /data-testid="companion-pill-brand-ring"/);
  assert.match(pillHtml, /data-miyoo-status-ring="true"[^>]*data-status="idle"[^>]*data-variant="pill"/);
  assert.match(pillHtml, /data-miyoo-avatar=""[^>]*width="28"[^>]*height="28"|width="28"[^>]*height="28"[^>]*data-miyoo-avatar=""/);
  assert.doesNotMatch(pillHtml, /data-testid="companion-context-reticle"/, '彻底移除四角框选特效');
  assert.doesNotMatch(pillHtml, /data-testid="companion-pill-aurora"/, '彻底移除悬浮球第二层叠加光效');

  // 3) HOVER_ARMING 态：环切换为 hover 提亮态，绝不渲染四角框选特效
  capturedSurface = null;
  const armHtml = renderToStaticMarkup(React.createElement(SurfaceProbe, {
    state: createCompanionEntryState({ phase: COMPANION_STATES.HOVER_ARMING, anchor: boardAnchor }),
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect,
    store,
  }));
  assert.doesNotMatch(armHtml, /data-testid="companion-context-reticle"/, 'HOVER_ARMING 态绝不渲染四角取景框');
  assert.match(armHtml, /data-miyoo-status-ring="true"[^>]*data-status="hover"[^>]*data-variant="pill"/);

  // COMPOSER 态禁拖、环切为 expanded 1px 弱化常驻细边，且绝不渲染四角取景框
  capturedSurface = null;
  const composerHtml = renderToStaticMarkup(React.createElement(SurfaceProbe, {
    state: createCompanionEntryState({ phase: COMPANION_STATES.COMPOSER, anchor: boardAnchor, lockedSide: 'right' }),
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect,
    store,
  }));
  assert.equal(capturedSurface.props.drag, false);
  assert.match(composerHtml, /data-miyoo-status-ring="true"[^>]*data-variant="expanded"/);
  assert.doesNotMatch(composerHtml, /data-testid="companion-context-reticle"/, 'COMPOSER 态绝不渲染四角取景框');

  // COMMENT_DRAFT 禁拖且绝不渲染四角取景框
  capturedSurface = null;
  const commentHtml = renderToStaticMarkup(React.createElement(SurfaceProbe, {
    state: createCompanionEntryState({
      phase: COMPANION_STATES.COMPOSER,
      anchor: { kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT, draftId: 'c-1', boardId: 'b-home', point: { x: 460, y: 300 } },
    }),
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect,
    store,
  }));
  assert.equal(capturedSurface.props.drag, false);
  assert.doesNotMatch(commentHtml, /data-testid="companion-context-reticle"/, 'COMMENT_DRAFT 严禁渲染四角取景框');
});

test('[业务] companion-entry（#130K）：368px 舒展胶囊、展开保留极光细边、IP⇄+ 形变、多行防震荡滞回与精简 + 弹窗', async () => {
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const {
    CAPSULE_EXPANDED_WIDTH,
    CAPSULE_SINGLE_ROW_HEIGHT,
    CompanionCapsule,
    estimateComposerTextWidthPx,
    resolveComposerMultilineState,
    resolveLeadingIconMorph,
  } = await loadBundledModule('src/agents/companion-capsule.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 1) 宽度 368px + 44px 单行高度 + 极光细边在 pill / composer / session-card / shared-layout 四态持续保留
  assert.equal(CAPSULE_EXPANDED_WIDTH, 368);
  assert.equal(CAPSULE_SINGLE_ROW_HEIGHT, 44);

  const viewportRect = { left: 0, top: 0, width: 1280, height: 760 };
  const boardAnchor = { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-home', rect: { left: 320, top: 140, width: 390, height: 480 } };
  const store = createCompanionStreamStore();

  let capturedSurface = null;
  function SurfaceProbe(props) {
    const tree = CompanionEntrySurface(props);
    capturedSurface = findElementInTree(tree, el => el?.props?.['data-testid'] === 'companion-morph-surface');
    return tree;
  }

  const composerHtml = renderToStaticMarkup(React.createElement(SurfaceProbe, {
    state: createCompanionEntryState({ phase: COMPANION_STATES.COMPOSER, anchor: boardAnchor, lockedSide: 'right' }),
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect,
    store,
  }));
  assert.equal(capturedSurface.props.animate.width, 368);
  assert.equal(capturedSurface.props.animate.borderRadius, 24);
  assert.match(composerHtml, /data-testid="companion-pill-brand-ring"/, '展开为胶囊后持续保留极光边框');
  assert.match(composerHtml, /data-testid="companion-trigger-plus"/, '左侧触发器默认为干净 + 号');
  assert.match(composerHtml, /data-glyph="Plus"/);

  // 评论草稿态不渲染 AI 悬浮球紫蓝外环，保持纯净 .ui-glass 液态玻璃胶囊
  const commentDraftHtml = renderToStaticMarkup(React.createElement(SurfaceProbe, {
    state: createCompanionEntryState({
      phase: COMPANION_STATES.COMPOSER,
      anchor: { kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT, draftId: 'draft-1', point: { x: 480, y: 320 } },
    }),
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect,
    store,
  }));
  assert.doesNotMatch(commentDraftHtml, /data-testid="companion-pill-brand-ring"/, '评论草稿态绝不渲染紫蓝 MiyooStatusRing 外环');

  // 胶囊按钮统一走组件库 size="sm"（验证渲染树上的真实 size prop，严禁读源码文本正则）
  let capturedCapsuleTree = null;
  function CapsuleProbe(props) {
    capturedCapsuleTree = CompanionCapsule(props);
    return capturedCapsuleTree;
  }
  renderToStaticMarkup(React.createElement(CapsuleProbe, {
    text: 'hello',
    canSubmit: true,
    voice: { availability: { visible: true } },
    onChangeText: () => {},
  }));
  const voiceTrigger = findElementInTree(capturedCapsuleTree, el => el?.props?.['data-testid'] === 'companion-voice-trigger');
  const sendTrigger = findElementInTree(capturedCapsuleTree, el => el?.props?.['data-testid'] === 'companion-composer-send');
  assert.equal(voiceTrigger?.props?.size, 'sm', '语音按钮必须使用组件库 size="sm"');
  assert.equal(sendTrigger?.props?.size, 'sm', '发送按钮必须使用组件库 size="sm"');

  const cardHtml = renderToStaticMarkup(React.createElement(SurfaceProbe, {
    state: createCompanionEntryState({ phase: COMPANION_STATES.SESSION_CARD, anchor: boardAnchor, lockedSide: 'right' }),
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect,
    store,
  }));
  assert.match(cardHtml, /data-testid="companion-pill-brand-ring"/, '展开为会话卡后持续保留极光边框');

  const sharedHtml = renderToStaticMarkup(React.createElement(SurfaceProbe, {
    state: createCompanionEntryState({
      phase: COMPANION_STATES.COMPOSER,
      anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, boardId: 'b-home', point: { x: 460, y: 300 } },
      focusPinId: 'pin-shared-1',
    }),
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect,
    store,
  }));
  assert.match(sharedHtml, /data-testid="companion-pill-brand-ring"/, '共享布局展开态同样保留极光边框');

  // 2) IP ⇄ + 双向形变规则与减敏降级
  assert.deepEqual(resolveLeadingIconMorph({ fromStage: 'pill', toStage: 'composer', reduced: false }), {
    active: true,
    direction: 'pill-to-plus',
  });
  assert.deepEqual(resolveLeadingIconMorph({ fromStage: 'composer', toStage: 'pill', reduced: false }), {
    active: true,
    direction: 'plus-to-pill',
  });
  assert.deepEqual(resolveLeadingIconMorph({ fromStage: 'hidden', toStage: 'pill', reduced: false }), {
    active: false,
    direction: null,
  });
  assert.deepEqual(resolveLeadingIconMorph({ fromStage: 'pill', toStage: 'composer', reduced: true }), {
    active: false,
    direction: null,
  });

  const morphHtml = renderToStaticMarkup(React.createElement(CompanionCapsule, {
    text: '',
    morphFromPill: true,
    morphSeq: 1,
    reduced: false,
  }));
  assert.match(morphHtml, /data-testid="companion-morph-ghost-avatar"/);
  assert.match(morphHtml, /data-testid="companion-trigger-plus"/);

  const reducedMorphHtml = renderToStaticMarkup(React.createElement(CompanionCapsule, {
    text: '',
    morphFromPill: true,
    morphSeq: 1,
    reduced: true,
  }));
  assert.doesNotMatch(reducedMorphHtml, /data-testid="companion-morph-ghost-avatar"/);

  // 3) 单行 ⇄ 多行防震荡滞回：进入多行变宽后绝不在临界字数反跳单行，删至显著低于阈值或清空才平稳回归
  assert.equal(resolveComposerMultilineState({ prevMultiline: true, text: '', measuredMulti: false, singleLineWidth: 224 }), false);
  assert.equal(resolveComposerMultilineState({ prevMultiline: false, text: 'a\nb', measuredMulti: false, singleLineWidth: 224 }), true);
  assert.equal(resolveComposerMultilineState({ prevMultiline: false, text: '刚好折行文本', measuredMulti: true, singleLineWidth: 224 }), true);
  assert.equal(
    resolveComposerMultilineState({ prevMultiline: true, text: '刚好折行进入多行的文本', measuredMulti: false, singleLineWidth: 224, textWidth: 218 }),
    true,
    '变宽后刚进入多行的临界文本保持 multiline 绝不震荡回弹',
  );
  assert.equal(
    resolveComposerMultilineState({ prevMultiline: true, text: '删去少量字符仍靠近阈值', measuredMulti: false, singleLineWidth: 224, textWidth: 196 }),
    true,
    '滞回死区内继续保持 multiline',
  );
  assert.equal(
    resolveComposerMultilineState({ prevMultiline: true, text: '短句', measuredMulti: false, singleLineWidth: 224, textWidth: 140 }),
    false,
    '明显低于单行回退阈值后平稳回到单行',
  );
  assert.ok(estimateComposerTextWidthPx('中文宽度估算', 16) > estimateComposerTextWidthPx('abcdef', 16));

  // 4) + 弹窗迁移为顶层 Portal AgentPickerPopover（above + start + 8px 锚边），且单行稳态释放高度锁定
  let capturedPopover = null;
  let capturedFrame = null;
  function PopoverProbe(props) {
    const tree = CompanionCapsule(props);
    capturedPopover = findElementInTree(tree, el => el?.props?.testId === 'companion-agent-popover');
    capturedFrame = findElementInTree(tree, el => el?.props?.className === 'companion-capsule-frame');
    return tree;
  }
  renderToStaticMarkup(React.createElement(PopoverProbe, {
    text: '',
    agentPickerOpen: true,
    agents: [{ agentId: 'claude-1', name: 'Claude', groupIds: ['scene-1'] }],
    sceneSessions: [{ agentId: 'claude-1', name: 'Claude', groupIds: ['scene-1'] }],
    launchState: { available: true, agents: [{ id: 'claude', name: 'Claude', installed: true }] },
    onExpandSession: () => {},
  }));
  assert.ok(capturedPopover, 'expected AgentPickerPopover portal for companion-agent-popover');
  assert.equal(capturedPopover.props.open, true);
  assert.equal(capturedPopover.props.placement, 'above');
  assert.equal(capturedPopover.props.alignment, 'start');
  assert.equal(capturedPopover.props.popoverClassName, 'companion-agent-popover');
  assert.ok(capturedPopover.props.anchorRef, 'expected capsule anchorRef for portal positioning');
  assert.equal(capturedFrame?.type, 'div', 'companion-capsule-frame 简化为普通流式容器不再套娃高度补间');
  assert.equal(capturedFrame?.props?.animate, undefined, 'companion-capsule-frame 不再挂载 animate 高度补间');
  assert.equal(capturedPopover.props.agents.length, 1);
  assert.equal(capturedPopover.props.onExpandSession, undefined);
});

test('[业务] companion-entry（#130N）：待发样式明细前后值渲染（无回车直发）、原地撤销按钮回调与移除气泡闭环', async () => {
  const {
    PIN_LIFECYCLES,
    PIN_PLACEMENTS,
    buildStylePinDiffs,
    deriveUnifiedAvatarPins,
    resolvePinInteractionPlan,
  } = await import('../../src/review/unified-avatar-pin-model.mjs');
  const { CompanionCapsule } = await loadBundledModule('src/agents/companion-capsule.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { CompanionSessionCard } = await loadBundledModule('src/agents/companion-session-card.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { undoPendingStyleItems } = await loadBundledModule('src/agents/use-companion-workspace.jsx', { shimReactDom: true, jsx: 'automatic' });

  // 1) buildStylePinDiffs 提取结构化前后值（属性中文映射 + 去重取新 + 无 before 优雅降级）
  const styleItems = [
    { id: 's1', kind: 'style', status: 'pending', sceneId: 'b-1', route: '/', selector: '.btn', prop: 'textAlign', before: 'start', after: 'center' },
    { id: 's2', kind: 'style', status: 'pending', sceneId: 'b-1', route: '/', selector: '.btn', prop: 'borderRadius', label: '圆角', before: '8px', after: '16px' },
    { id: 's3', kind: 'style', status: 'pending', sceneId: 'b-1', route: '/', selector: '.btn', prop: 'padding', before: '', after: '12px' },
  ];
  const pin = { id: 'pin:element:anc_1', anchorId: 'anc_1', placement: PIN_PLACEMENTS.ELEMENT, sceneId: 'b-1', lifecycle: PIN_LIFECYCLES.DRAFT, items: styleItems, doneStyleItems: [] };
  const diffs = buildStylePinDiffs(pin);
  assert.deepEqual(diffs, [
    { label: '对齐', before: 'start', after: 'center' },
    { label: '圆角', before: '8px', after: '16px' },
    { label: '内边距', before: null, after: '12px' },
  ]);
  const hoverPlan = resolvePinInteractionPlan({ eventType: 'hover', pin, canCollaborateAgent: true });
  assert.equal(hoverPlan.targetPhase, 'composer');
  assert.equal(hoverPlan.openComposer, true);
  assert.equal(hoverPlan.openHoverPreview, false);
  assert.deepEqual(hoverPlan.styleDiffs, diffs);
  const plan = resolvePinInteractionPlan({ eventType: 'click', pin, canCollaborateAgent: true });
  assert.equal(plan.targetPhase, 'session-card');
  assert.equal(plan.openSessionCard, true);
  assert.equal(plan.locked, true);
  assert.deepEqual(plan.styleDiffs, diffs);
  assert.deepEqual(plan.pendingStyleItemIds, ['s1', 's2', 's3']);

  // 2) CompanionCapsule 统一复用原生语义 CompanionContextDrawer + Token 展示样式明细 + 撤销按钮（默认收起），无生硬「回车直发」；无 before 项仅渲染 label: after
  let undoCalled = 0;
  let capturedUndoBtn = null;
  let capturedDrawerProps = null;
  function CapsuleProbe(props) {
    const tree = CompanionCapsule(props);
    const drawerEl = findElementInTree(tree, el => typeof el?.type === 'function' && el?.props?.testId === 'companion-style-summary');
    capturedDrawerProps = drawerEl?.props ?? null;
    const drawerTree = drawerEl ? drawerEl.type(drawerEl.props) : tree;
    capturedUndoBtn = findElementInTree(drawerTree, el => el?.props?.['data-testid'] === 'companion-style-undo');
    return tree;
  }
  const capsuleHtml = renderToStaticMarkup(React.createElement(CapsuleProbe, {
    text: '',
    styleSummary: plan.styleSummary,
    styleDiffs: diffs,
    onUndoPendingStyles: () => { undoCalled += 1; },
  }));
  assert.equal(capturedDrawerProps?.defaultIsCollapsed, true);
  assert.match(capsuleHtml, /data-testid="companion-style-summary"/);
  assert.match(capsuleHtml, /data-collapsed="true"/);
  assert.match(capsuleHtml, /aria-expanded="false"/);
  assert.doesNotMatch(capsuleHtml, /astryx-chat-composer-drawer/);
  assert.match(capsuleHtml, /data-testid="companion-style-diffs"/);
  assert.match(capsuleHtml, /对齐: start → center/);
  assert.match(capsuleHtml, /圆角: 8px → 16px/);
  assert.match(capsuleHtml, /data-testid="companion-style-undo"/);
  assert.doesNotMatch(capsuleHtml, /回车直发/);
  assert.ok(capturedUndoBtn, 'expected companion-style-undo button');
  capturedUndoBtn.props.onClick({ stopPropagation: () => {} });
  assert.equal(undoCalled, 1);

  const singleNoBeforeHtml = renderToStaticMarkup(React.createElement(CompanionCapsule, {
    text: '',
    styleDiffs: [{ label: '内边距', before: null, after: '12px' }],
  }));
  assert.match(singleNoBeforeHtml, /内边距: 12px/);
  assert.doesNotMatch(singleNoBeforeHtml, /→/);

  const cardHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-1',
    styleDiffs: diffs.slice(0, 2),
    onSendFollowUp: () => {},
    onUndoPendingStyles: () => {},
  }));
  assert.match(cardHtml, /data-testid="companion-style-diffs"/);
  assert.match(cardHtml, /data-testid="companion-style-undo"/);

  // 3) undoPendingStyleItems 闭环：删修改单条目 + 清画板内联预览 + 裁剪场景草稿 + 气泡从画布消失
  let liveItems = [...styleItems];
  const clearedPreviewProps = [];
  const recordedDeletedIds = [];
  const prunedScenes = [];
  const res = await undoPendingStyleItems({
    itemIds: ['s1', 's2', 's3'],
    pinId: pin.id,
    unifiedPins: [pin],
    changeSheet: {
      getLatestItems: () => liveItems,
      deleteStyleItem: async id => {
        liveItems = liveItems.filter(it => it.id !== id);
        return true;
      },
    },
    styles: {
      flush: async () => {},
      recordDeleteStyleItem: item => recordedDeletedIds.push(item.id),
      clearDeletedStylePreview: item => clearedPreviewProps.push(item.prop),
      pruneDeliveredForScene: (sid, remaining) => prunedScenes.push({ sid, remainingCount: remaining.length }),
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.removedCount, 3);
  assert.deepEqual(recordedDeletedIds, ['s1', 's2', 's3']);
  assert.deepEqual(clearedPreviewProps, ['textAlign', 'borderRadius', 'padding']);
  assert.deepEqual(prunedScenes, [{ sid: 'b-1', remainingCount: 0 }]);
  assert.equal(deriveUnifiedAvatarPins({ changeItems: liveItems }).length, 0);
});
