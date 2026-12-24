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

  // 3) 左侧停靠（side=left）从 PILL → COMPOSER → SESSION_CARD 原地展开：右缘（left + width）严格恒定
  const boardAnchor = {
    kind: COMPANION_ANCHOR_KINDS.BOARD,
    boardId: 'b-right',
    rect: { left: 820, top: 140, width: 390, height: 500 },
  };
  const measureRightEdge = phase => {
    capturedPortal = null;
    renderToStaticMarkup(React.createElement(PortalProbe, {
      state: createCompanionEntryState({
        phase,
        anchor: boardAnchor,
        lockedSide: phase === COMPANION_STATES.PILL ? null : 'left',
      }),
      dispatch: () => {},
      sceneId: 'scene-1',
      viewportRect,
      lastPointerPoint: { x: 825, y: 260 },
      store,
    }));
    assert.ok(capturedPortal);
    assert.equal(capturedPortal.props['data-companion-side'], 'left');
    const left = parseInt(capturedPortal.props.style.left, 10);
    const width = parseInt(capturedPortal.props.style.width, 10);
    return { left, width, rightEdge: left + width };
  };
  const pillBox = measureRightEdge(COMPANION_STATES.PILL);
  const composerBox = measureRightEdge(COMPANION_STATES.COMPOSER);
  const cardBox = measureRightEdge(COMPANION_STATES.SESSION_CARD);
  assert.equal(pillBox.width, 40);
  assert.equal(composerBox.width, 320);
  assert.equal(cardBox.width, 420);
  assert.equal(composerBox.rightEdge, pillBox.rightEdge);
  assert.equal(cardBox.rightEdge, pillBox.rightEdge);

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
