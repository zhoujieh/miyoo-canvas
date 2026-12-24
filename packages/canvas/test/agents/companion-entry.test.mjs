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
