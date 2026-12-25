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
import { PIN_SIZE } from '../../src/review/review-geometry.mjs';
import {
  PIN_POPOVER_BRIDGE_SPAN_PX,
  PIN_POPOVER_CARD_WIDTH,
  PIN_POPOVER_COMPOSER_WIDTH,
  PIN_POPOVER_GAP_PX,
  PIN_POPOVER_MAX_HEIGHT_PX,
  PIN_POPOVER_MIN_HEIGHT_PX,
  buildPinPopoverStyle,
  computePinContainerMorphPlacement,
  computePinPopoverPlacement,
} from '../../src/agents/companion-pin-popover-model.mjs';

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
  return node.props?.children !== undefined ? findElementInTree(node.props.children, predicate) : null;
}

const VIEWPORT = { left: 0, top: 0, width: 1280, height: 800 };
const SAFE = { left: 260, top: 60, right: 1268, bottom: 752 };

test('[业务] companion-pin-popover-model：side=top 时 style.bottom 焊死 8px 且豁免画板/标题障碍', () => {
  const pinScreenPoint = { x: 640, y: 520 };
  const pinSize = 28; // r = 14
  const placement = computePinPopoverPlacement({
    pinScreenPoint,
    pinSize,
    viewport: VIEWPORT,
    safe: SAFE,
    phase: 'session-card',
    width: PIN_POPOVER_CARD_WIDTH,
    gap: PIN_POPOVER_GAP_PX,
  });

  // H_top = (520 - 14 - 8) - 60 = 438 >= 320 -> 确定选 top
  assert.equal(placement.side, 'top');
  assert.equal(placement.anchorEdge, 'bottom');
  assert.equal(placement.top, null);
  assert.equal(placement.bottom, Math.round(VIEWPORT.height - (520 - 14 - 8)));
  assert.equal(placement.maxHeight, Math.min(PIN_POPOVER_MAX_HEIGHT_PX, Math.max(PIN_POPOVER_MIN_HEIGHT_PX, 438)));

  // 验证卡片底边与气泡顶边实测距离恒为精确 8px（与卡片渲染高度 240/360/520 无关）
  const cardBottomY = VIEWPORT.height - placement.bottom;
  const pinTopY = pinScreenPoint.y - pinSize / 2;
  assert.equal(pinTopY - cardBottomY, 8);

  // buildPinPopoverStyle 直接输出 bottom 锚边、top: 'auto' 与 --companion-max-h
  const style = buildPinPopoverStyle(placement);
  assert.equal(style.top, 'auto');
  assert.equal(style.bottom, `${placement.bottom}px`);
  assert.equal(style['--companion-max-h'], `${placement.maxHeight}px`);
  assert.equal(style.transformOrigin, '210px 100%');
});

test('[业务] companion-pin-popover-model：顶部空间不足自动翻 bottom 并以 style.top 焊死 8px', () => {
  // 气泡靠近顶部：H_top = (220 - 14 - 8) - 60 = 138 < 320，H_bottom = 752 - (220 + 14 + 8) = 510 >= 320
  const pinScreenPoint = { x: 640, y: 220 };
  const cardPlacement = computePinPopoverPlacement({
    pinScreenPoint,
    pinSize: 28,
    viewport: VIEWPORT,
    safe: SAFE,
    phase: 'session-card',
  });
  assert.equal(cardPlacement.side, 'bottom');
  assert.equal(cardPlacement.anchorEdge, 'top');
  assert.equal(cardPlacement.top, Math.round(220 + 14 + 8));
  assert.equal(cardPlacement.bottom, null);
  assert.equal(cardPlacement.maxHeight, 510);
  assert.equal(cardPlacement.top - (pinScreenPoint.y + 14), 8);
  assert.equal(cardPlacement.transformOrigin, '210px 0%');

  const style = buildPinPopoverStyle(cardPlacement);
  assert.equal(style.top, `${cardPlacement.top}px`);
  assert.equal(style.bottom, 'auto');

  // 同一点对极简胶囊 COMPOSER（H_comfort = 88px），H_top = 138 >= 88 -> 优先贴上方
  const composerPlacement = computePinPopoverPlacement({
    pinScreenPoint,
    pinSize: 28,
    viewport: VIEWPORT,
    safe: SAFE,
    phase: 'composer',
  });
  assert.equal(composerPlacement.side, 'top');
  assert.equal(composerPlacement.width, PIN_POPOVER_COMPOSER_WIDTH);
  assert.equal(composerPlacement.maxHeight, PIN_POPOVER_MIN_HEIGHT_PX);

  // lockedSide 锁边在净高 >= 220 时稳定保持不翻转，不足 220 时自动解除翻转
  const lockedHold = computePinPopoverPlacement({
    pinScreenPoint: { x: 640, y: 340 }, // H_top = 258 >= 220, H_bottom = 390 >= 320
    viewport: VIEWPORT,
    safe: SAFE,
    phase: 'session-card',
    lockedSide: 'top',
  });
  assert.equal(lockedHold.side, 'top');

  const lockedRelease = computePinPopoverPlacement({
    pinScreenPoint: { x: 640, y: 220 }, // H_top = 138 < 220
    viewport: VIEWPORT,
    safe: SAFE,
    phase: 'session-card',
    lockedSide: 'top',
  });
  assert.equal(lockedRelease.side, 'bottom');
});

test('[业务] companion-pin-popover-model：极端扁平视口回退 right/left 侧贴并钳位安全视口', () => {
  const flatViewport = { left: 0, top: 0, width: 1280, height: 340 };
  const flatSafe = { left: 20, top: 20, right: 1260, bottom: 320 };

  // 居中气泡：H_top = 128 < 220、H_bottom = 128 < 220 → 回退 right 侧贴
  const rightFallback = computePinPopoverPlacement({
    pinScreenPoint: { x: 500, y: 170 },
    pinSize: 28,
    viewport: flatViewport,
    safe: flatSafe,
    phase: 'session-card',
    width: 420,
  });
  assert.equal(rightFallback.side, 'right');
  assert.equal(rightFallback.anchorEdge, 'top');
  assert.equal(rightFallback.left, 500 + 14 + 8);
  assert.equal(rightFallback.bottom, null);
  assert.ok(rightFallback.top >= flatSafe.top);
  assert.ok(rightFallback.top + rightFallback.maxHeight <= flatSafe.bottom);
  assert.match(rightFallback.transformOrigin, /^0% \d+px$/);
  assert.equal(rightFallback.hoverBridge.width, 16);
  assert.equal(rightFallback.hoverBridge.height, PIN_POPOVER_BRIDGE_SPAN_PX);

  // 靠右侧气泡：右侧放不下 420 → 自动回退 left 侧贴
  const leftFallback = computePinPopoverPlacement({
    pinScreenPoint: { x: 1120, y: 170 },
    pinSize: 28,
    viewport: flatViewport,
    safe: flatSafe,
    phase: 'session-card',
    width: 420,
  });
  assert.equal(leftFallback.side, 'left');
  assert.equal(leftFallback.left + leftFallback.width, 1120 - 14 - 8);
  assert.match(leftFallback.transformOrigin, /^100% \d+px$/);
  assert.equal(leftFallback.hoverBridge.width, 16);
  assert.equal(leftFallback.hoverBridge.height, PIN_POPOVER_BRIDGE_SPAN_PX);
});

test('[业务] companion-pin-popover-model：水平钳位、动态 transformOrigin 与 64×16px 紧凑 hoverBridge', () => {
  // 紧贴左安全边界：卡片 left 被钳在 safe.left=260，originX 下限钳位 20px
  const nearLeft = computePinPopoverPlacement({
    pinScreenPoint: { x: 270, y: 520 },
    pinSize: 28,
    viewport: VIEWPORT,
    safe: SAFE,
    phase: 'session-card',
    width: 420,
  });
  assert.equal(nearLeft.side, 'top');
  assert.equal(nearLeft.left, 260);
  assert.equal(nearLeft.originX, 20);
  assert.equal(nearLeft.transformOrigin, '20px 100%');

  // 紧贴右安全边界：卡片 right 被钳在 safe.right=1268，originX 上限钳位 width - 20 = 400px
  const nearRight = computePinPopoverPlacement({
    pinScreenPoint: { x: 1260, y: 520 },
    pinSize: 28,
    viewport: VIEWPORT,
    safe: SAFE,
    phase: 'session-card',
    width: 420,
  });
  assert.equal(nearRight.left, 1268 - 420);
  assert.equal(nearRight.originX, 400);
  assert.equal(nearRight.transformOrigin, '400px 100%');

  // 验证 top 与 bottom 两种方向的 hoverBridge 均为紧凑 64×16px，上下各重叠 4px 桥接气泡与卡片
  const centeredTop = computePinPopoverPlacement({
    pinScreenPoint: { x: 700, y: 520 },
    pinSize: 28,
    viewport: VIEWPORT,
    safe: SAFE,
    phase: 'session-card',
  });
  assert.equal(centeredTop.hoverBridge.width, 64);
  assert.equal(centeredTop.hoverBridge.height, 16);
  assert.equal(centeredTop.hoverBridge.left, 700 - 32);
  assert.equal(centeredTop.hoverBridge.top, (520 - 14 - 8) - 4);
  assert.equal(centeredTop.hoverBridge.bottom, (520 - 14) + 4);

  const centeredBottom = computePinPopoverPlacement({
    pinScreenPoint: { x: 700, y: 200 },
    pinSize: 28,
    viewport: VIEWPORT,
    safe: SAFE,
    phase: 'session-card',
  });
  assert.equal(centeredBottom.hoverBridge.width, 64);
  assert.equal(centeredBottom.hoverBridge.height, 16);
  assert.equal(centeredBottom.hoverBridge.left, 700 - 32);
  assert.equal(centeredBottom.hoverBridge.top, (200 + 14) - 4);
  assert.equal(centeredBottom.hoverBridge.bottom, (200 + 14 + 8) + 4);

  // 非法输入安全返回 null
  assert.equal(computePinPopoverPlacement({ pinScreenPoint: null, viewport: VIEWPORT, safe: SAFE }), null);
  assert.equal(buildPinPopoverStyle(null), null);
});

test('[业务] companion-entry：PIN 双向形变表面锚定 34×34 头像圆形容器边界（展开与回缩对称 + 边界碰撞翻转）', async () => {
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  assert.equal(PIN_SIZE, 34);

  // 纯函数几何校验：默认向右上方原地舒展，collapsed 目标精确对齐 34×34 圆形（r = 17）
  const morphTopRight = computePinContainerMorphPlacement({
    pinScreenPoint: { x: 640, y: 520 },
    pinSize: PIN_SIZE,
    viewport: VIEWPORT,
    safe: SAFE,
    phase: 'composer',
    width: PIN_POPOVER_COMPOSER_WIDTH,
  });
  assert.equal(morphTopRight.side, 'top');
  assert.equal(morphTopRight.expandDir, 'right');
  assert.equal(morphTopRight.anchorEdge, 'bottom');
  assert.equal(morphTopRight.left, 640 - 17);
  assert.equal(morphTopRight.pinLeft, 640 - 17);
  assert.equal(morphTopRight.bottom, VIEWPORT.height - (520 + 17));
  assert.equal(morphTopRight.collapsedBottom, VIEWPORT.height - (520 + 17));
  assert.equal(morphTopRight.pinSize, 34);
  assert.equal(morphTopRight.pinRadius, 17);

  // 靠右边界自动翻左展开，右缘贴齐 px + 17，回缩目标仍精确回到 px - 17
  const morphNearRight = computePinContainerMorphPlacement({
    pinScreenPoint: { x: 1180, y: 520 },
    pinSize: PIN_SIZE,
    viewport: VIEWPORT,
    safe: SAFE,
    phase: 'session-card',
    width: PIN_POPOVER_CARD_WIDTH,
  });
  assert.equal(morphNearRight.expandDir, 'left');
  assert.equal(morphNearRight.left, 1180 + 17 - PIN_POPOVER_CARD_WIDTH);
  assert.equal(morphNearRight.right, VIEWPORT.width - (1180 + 17));
  assert.equal(morphNearRight.collapsedRight, VIEWPORT.width - (1180 + 17));
  assert.equal(morphNearRight.pinLeft, 1180 - 17);

  const store = createCompanionStreamStore();
  let capturedPortal = null;
  let capturedBridge = null;
  function PinPopoverProbe(props) {
    const tree = CompanionEntrySurface(props);
    capturedPortal = findElementInTree(tree, el => el?.props?.['data-testid'] === 'companion-entry-portal');
    capturedBridge = findElementInTree(tree, el => el?.props?.['data-testid'] === 'companion-hover-bridge');
    return tree;
  }

  // 1) 气泡在中下部（py = 520）：side='top'，直接锚定头像底边 py + 17，variants 含 collapsed(34×34, r=17) ⇄ expanded(420)
  const topState = createCompanionEntryState({
    phase: COMPANION_STATES.SESSION_CARD,
    anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, boardId: 'b-1', point: { x: 640, y: 520 } },
    focusPinId: 'pin:board:b-1',
  });
  renderToStaticMarkup(React.createElement(PinPopoverProbe, {
    state: topState, dispatch: () => {}, sceneId: 'scene-1', viewportRect: VIEWPORT, store,
  }));
  assert.equal(capturedPortal.props['data-companion-side'], 'top');
  assert.equal(capturedPortal.props['data-anchor-edge'], 'bottom');
  assert.equal(capturedPortal.props.style.top, 'auto');
  assert.equal(capturedPortal.props.style.bottom, `${VIEWPORT.height - (520 + 17)}px`);
  assert.ok(parseInt(capturedPortal.props.style['--companion-max-h'], 10) >= 160);
  assert.equal(capturedPortal.props.initial, 'enterStart');
  assert.equal(capturedPortal.props.animate, 'expanded');
  assert.equal(capturedPortal.props.exit, 'collapsed');
  assert.equal(capturedPortal.props.variants.enterStart.opacity, 1);
  assert.equal(capturedPortal.props.variants.collapsed.opacity, 1);
  assert.equal(capturedPortal.props.variants.collapsed.width, 34);
  assert.equal(capturedPortal.props.variants.collapsed.height, 34);
  assert.equal(capturedPortal.props.variants.collapsed.borderRadius, 22);
  assert.equal(capturedPortal.props.variants.expanded.borderRadius, 22);
  assert.equal(capturedBridge.props.style.width, '54px');
  assert.equal(capturedBridge.props.style.height, '54px');

  // 2) 气泡在视口顶部（py = 120）：自动翻 side='bottom'，锚定头像顶边 py - 17 向下展开
  capturedPortal = null; capturedBridge = null;
  const bottomState = createCompanionEntryState({
    phase: COMPANION_STATES.SESSION_CARD,
    anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, boardId: 'b-1', point: { x: 640, y: 120 } },
    focusPinId: 'pin:board:b-2',
  });
  renderToStaticMarkup(React.createElement(PinPopoverProbe, {
    state: bottomState, dispatch: () => {}, sceneId: 'scene-1', viewportRect: VIEWPORT, store,
  }));
  assert.equal(capturedPortal.props['data-companion-side'], 'bottom');
  assert.equal(capturedPortal.props['data-anchor-edge'], 'top');
  assert.equal(capturedPortal.props.style.top, `${120 - 17}px`);
  assert.equal(capturedPortal.props.style.bottom, 'auto');

  // 3) 展开中的 PIN 浮层遇到轻微相机平移（GESTURE_START）不粗暴拍灭，保护实时跟随与 Dirty Lock 草稿
  assert.equal(reduceCompanionEntry(topState, { type: 'GESTURE_START' }).phase, COMPANION_STATES.SESSION_CARD);
});

test('[业务] #130 关口②回归：pinMorph 收起/展开 overflow 裁切、1440px 右净宽 388px 统一翻左防横跳与胶囊占位文案防截断', async () => {
  const { renderPinMorphSurface } = await loadBundledModule('src/ui/companion-composer.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 1) renderPinMorphSurface 常规与 reduced 分支：session-card 全程保持 overflow: hidden（防止异步撑高时边框滞后），composer 仅 transitionEnd 放开 visible
  const pinMorph = computePinContainerMorphPlacement({
    pinScreenPoint: { x: 640, y: 520 },
    pinSize: PIN_SIZE,
    viewport: VIEWPORT,
    safe: SAFE,
    phase: 'session-card',
    width: PIN_POPOVER_CARD_WIDTH,
  });
  for (const reduced of [false, true]) {
    const surface = renderPinMorphSurface({
      surfaceKey: `pin-morph-${reduced ? 'reduced' : 'normal'}`,
      phase: 'session-card',
      stageName: 'session-card',
      pinMorph,
      targetRadius: 22,
      reduced,
      children: null,
    });
    assert.equal(surface.props.variants.collapsed.overflow, 'hidden');
    assert.equal(surface.props.variants.collapsed.borderRadius, 22);
    assert.equal(surface.props.variants.expanded.overflow, 'hidden');
    assert.equal(surface.props.variants.expanded.borderRadius, 22);
    assert.equal(surface.props.variants.expanded.transitionEnd, undefined);
  }
  const sizedSurface = renderPinMorphSurface({
    surfaceKey: 'pin-morph-height',
    phase: 'session-card',
    stageName: 'session-card',
    pinMorph,
    targetRadius: 22,
    targetHeight: 520,
    reduced: false,
    children: null,
  });
  assert.equal(sizedSurface.props.variants.expanded.height, 520);
  const composerSurface = renderPinMorphSurface({
    surfaceKey: 'pin-morph-height-composer',
    phase: 'composer',
    stageName: 'composer',
    pinMorph,
    targetRadius: 22,
    targetHeight: 93,
    reduced: false,
    children: null,
  });
  assert.equal(composerSurface.props.variants.expanded.height, 93);
  assert.equal(composerSurface.props.variants.expanded.borderRadius, 22);
  assert.equal(composerSurface.props.variants.expanded.transitionEnd, undefined);
  assert.equal(composerSurface.props.variants.enterStart.opacity, 1);
  assert.equal(composerSurface.props.variants.collapsed.opacity, 1);

  const leftMorph = computePinContainerMorphPlacement({
    pinScreenPoint: { x: 1180, y: 520 },
    pinSize: PIN_SIZE,
    viewport: VIEWPORT,
    safe: SAFE,
    phase: 'session-card',
    width: PIN_POPOVER_CARD_WIDTH,
  });
  const leftExpandSurface = renderPinMorphSurface({
    surfaceKey: 'pin-morph-left-expand',
    phase: 'session-card',
    stageName: 'session-card',
    pinMorph: leftMorph,
    targetRadius: 22,
    targetHeight: 360,
    reduced: false,
    children: null,
  });
  assert.equal(leftExpandSurface.props.style.left, 'auto');
  assert.equal(leftExpandSurface.props.style.right, `${leftMorph.right}px`);
  assert.equal(leftExpandSurface.props.variants.enterStart.x, 0, '向左展开须原生钉死 right 边缘，零 translateX 竞态');
  assert.equal(leftExpandSurface.props.variants.collapsed.x, 0, '向左收缩须原生钉死 right 边缘，零 translateX 残影');

  // 2) 1440×900 下右侧净宽精确 388px（368 < 388 < 420）：Hover composer 与 Click session-card 均判 expandDir='left' 且右缘钉死同一坐标
  const vp1440 = { left: 0, top: 0, width: 1440, height: 900 };
  const safe1440 = { left: 0, top: 0, right: 1440, bottom: 900 };
  const pinScreenPoint = { x: 1440 - 388 + 17, y: 520 };
  const hoverMorph = computePinContainerMorphPlacement({
    pinScreenPoint,
    pinSize: PIN_SIZE,
    viewport: vp1440,
    safe: safe1440,
    phase: 'composer',
    width: PIN_POPOVER_COMPOSER_WIDTH,
  });
  const cardMorph = computePinContainerMorphPlacement({
    pinScreenPoint,
    pinSize: PIN_SIZE,
    viewport: vp1440,
    safe: safe1440,
    phase: 'session-card',
    width: PIN_POPOVER_CARD_WIDTH,
  });
  assert.equal(hoverMorph.availableSpace.right, 388);
  assert.equal(cardMorph.availableSpace.right, 388);
  assert.equal(hoverMorph.expandDir, 'left');
  assert.equal(cardMorph.expandDir, 'left');
  assert.equal(hoverMorph.left + hoverMorph.width, pinScreenPoint.x + 17);
  assert.equal(cardMorph.left + cardMorph.width, pinScreenPoint.x + 17);

  // lockedExpandDir='right' 在右侧净宽 388 < 420 时也不允许锁定右翻
  const lockedAttempt = computePinContainerMorphPlacement({
    pinScreenPoint,
    pinSize: PIN_SIZE,
    viewport: vp1440,
    safe: safe1440,
    phase: 'composer',
    width: PIN_POPOVER_COMPOSER_WIDTH,
    lockedExpandDir: 'right',
  });
  assert.equal(lockedAttempt.expandDir, 'left');

  // 2b) 垂直方向预留完整会话卡舒适高度：上部区域（hTop=215 < 320，hBottom=685）胶囊与完整态均锚定 top 边向下展开，绝不中途翻转闪烁
  const upperPinPoint = { x: 280, y: 198 };
  const upperHoverMorph = computePinContainerMorphPlacement({
    pinScreenPoint: upperPinPoint, pinSize: PIN_SIZE, viewport: vp1440, safe: safe1440,
    phase: 'composer', width: PIN_POPOVER_COMPOSER_WIDTH,
  });
  const upperCardMorph = computePinContainerMorphPlacement({
    pinScreenPoint: upperPinPoint, pinSize: PIN_SIZE, viewport: vp1440, safe: safe1440,
    phase: 'session-card', width: PIN_POPOVER_CARD_WIDTH,
  });
  assert.equal(upperHoverMorph.side, 'bottom');
  assert.equal(upperCardMorph.side, 'bottom');
  assert.equal(upperHoverMorph.anchorEdge, 'top');
  assert.equal(upperCardMorph.anchorEdge, 'top');
  assert.equal(upperHoverMorph.top, upperCardMorph.top, '从胶囊展开为完整形态时顶锚边必须保持一致');

  // 3) 会话态头像钉 Hover 胶囊：去掉顶部上下文条与 Agent 选择器，左侧单坑位渲染 Maximize2 展开按钮并精简占位文案
  const store = createCompanionStreamStore();
  const hoverFocusPin = {
    id: 'pin:board:b-1',
    placement: 'board',
    lifecycle: 'awaiting_verify',
    turnId: 'turn-1',
    items: [{ id: 'p1', kind: 'prompt', status: 'done', turnId: 'turn-1', text: '加大留白' }],
  };
  const hoverState = createCompanionEntryState({
    phase: COMPANION_STATES.COMPOSER,
    anchor: {
      kind: COMPANION_ANCHOR_KINDS.PIN,
      boardId: 'b-1',
      point: { x: 640, y: 520 },
    },
    focusPinId: hoverFocusPin.id,
  });
  const html = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: hoverState,
    focusPin: hoverFocusPin,
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect: VIEWPORT,
    store,
  }));
  assert.match(html, /继续追问，\/ 选工具/);
  assert.doesNotMatch(html, /companion-pin-context/);
  assert.doesNotMatch(html, /companion-pin-avatar-trigger/);
  assert.doesNotMatch(html, /data-testid="companion-agent-trigger"/);
  assert.match(html, /data-testid="companion-pin-expand-chat"[^>]*>[\s\S]*data-glyph="Maximize2"/);
});
