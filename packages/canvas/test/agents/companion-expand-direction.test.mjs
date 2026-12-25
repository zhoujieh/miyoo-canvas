import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_CARD_WIDTH,
  COMPANION_COMPOSER_WIDTH,
  COMPANION_PILL_SIZE,
  COMPANION_STATES,
  computeCompanionPlacement,
  computeCompanionSafeViewport,
  computeDraggedCompanionPlacement,
  resolveHorizontalExpandDirection,
} from '../../src/agents/companion-entry-model.mjs';
import { CHANGE_STATUS, createChangeSheetState } from '../../src/inspector/change-sheet-model.mjs';

test('[业务] P0-9：AI 悬浮球停靠方位与展开方向解耦 — 五种停靠位优先向右锁左缘，贴右缘翻左锁右缘，全程 0px 漂移', () => {
  const viewport = { left: 0, top: 0, width: 1440, height: 900 };
  const leftPanelRect = { left: 12, top: 56, width: 220, height: 780 };
  const toolbarRect = { left: 1388, top: 120, width: 40, height: 420 };
  const bottomBarRect = { left: 0, top: 856, width: 1440, height: 44 };
  const safe = computeCompanionSafeViewport({ viewport, leftPanelRect, toolbarRect, bottomBarRect });

  // 1) 纯方向函数：右侧余量 >= targetWidth 一律向右；不足时才翻左
  assert.equal(resolveHorizontalExpandDirection({ pillX: 451, targetWidth: 368, safe }), 'right');
  assert.equal(resolveHorizontalExpandDirection({ pillX: safe.right - 368, targetWidth: 368, safe }), 'right');
  assert.equal(resolveHorizontalExpandDirection({ pillX: safe.right - 367, targetWidth: 368, safe }), 'left');
  assert.equal(resolveHorizontalExpandDirection({ pillX: 451, targetWidth: 368, safe, lockedExpandDir: 'left' }), 'left');

  // 2) 画板四周停靠（top / bottom / left / right）在右侧空间充足时：一律 expandDir='right'，且 Pill -> Composer -> Card -> Pill 左缘严格恒定
  const midBoard = { left: 460, top: 220, width: 320, height: 420, kind: 'active-board', boardId: 'b-mid' };
  const midAnchor = { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-mid', rect: midBoard };
  for (const side of ['top', 'bottom', 'left', 'right']) {
    const pill = computeCompanionPlacement({
      anchor: midAnchor, viewport, phase: COMPANION_STATES.PILL, obstacles: [midBoard],
      leftPanelRect, toolbarRect, bottomBarRect, lockedSide: side,
    });
    assert.equal(pill.side, side);
    assert.equal(pill.expandDir, 'right', `${side} 右侧足够时必须向右展开`);
    assert.equal(pill.growOrigin, 'left center');

    const composer = computeCompanionPlacement({
      anchor: midAnchor, viewport, phase: COMPANION_STATES.COMPOSER, obstacles: [midBoard],
      leftPanelRect, toolbarRect, bottomBarRect, lockedSide: side, lockedExpandDir: pill.expandDir,
    });
    const card = computeCompanionPlacement({
      anchor: midAnchor, viewport, phase: COMPANION_STATES.SESSION_CARD, obstacles: [midBoard],
      leftPanelRect, toolbarRect, bottomBarRect, lockedSide: side, lockedExpandDir: pill.expandDir,
    });
    const backToPill = computeCompanionPlacement({
      anchor: midAnchor, viewport, phase: COMPANION_STATES.PILL, obstacles: [midBoard],
      leftPanelRect, toolbarRect, bottomBarRect, lockedSide: side, lockedExpandDir: pill.expandDir,
    });

    assert.equal(composer.width, COMPANION_COMPOSER_WIDTH);
    assert.equal(card.width, COMPANION_CARD_WIDTH);
    assert.equal(composer.x, pill.x, `${side} 展开胶囊左缘 0px 漂移`);
    assert.equal(card.x, pill.x, `${side} 切会话卡左缘 0px 漂移`);
    assert.equal(backToPill.x, pill.x, `${side} 收起回球左缘 0px 漂移`);
  }

  // 3) 画板四周停靠（top / bottom / left / right）贴右边缘（safe.right - pillX < 368）：翻转向左，且 Pill -> Composer -> Card -> Pill 右缘严格恒定
  const edgeBoard = { left: 1090, top: 220, width: 220, height: 420, kind: 'active-board', boardId: 'b-edge' };
  const edgeAnchor = { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-edge', rect: edgeBoard };
  for (const side of ['top', 'bottom', 'left', 'right']) {
    const pill = computeCompanionPlacement({
      anchor: edgeAnchor, viewport, phase: COMPANION_STATES.PILL, obstacles: [edgeBoard],
      leftPanelRect, toolbarRect, bottomBarRect, lockedSide: side,
    });
    assert.equal(pill.side, side);
    assert.equal(pill.expandDir, 'left', `${side} 贴右缘放不下时必须翻转向左展开`);
    const pillRight = pill.x + COMPANION_PILL_SIZE;

    const composer = computeCompanionPlacement({
      anchor: edgeAnchor, viewport, phase: COMPANION_STATES.COMPOSER, obstacles: [edgeBoard],
      leftPanelRect, toolbarRect, bottomBarRect, lockedSide: side, lockedExpandDir: pill.expandDir,
    });
    const card = computeCompanionPlacement({
      anchor: edgeAnchor, viewport, phase: COMPANION_STATES.SESSION_CARD, obstacles: [edgeBoard],
      leftPanelRect, toolbarRect, bottomBarRect, lockedSide: side, lockedExpandDir: pill.expandDir,
    });
    const backToPill = computeCompanionPlacement({
      anchor: edgeAnchor, viewport, phase: COMPANION_STATES.PILL, obstacles: [edgeBoard],
      leftPanelRect, toolbarRect, bottomBarRect, lockedSide: side, lockedExpandDir: pill.expandDir,
    });

    assert.equal(composer.expandDir, 'left');
    assert.equal(card.expandDir, 'left');
    assert.equal(composer.x + composer.width, pillRight, `${side} 向左展开胶囊右缘 0px 漂移`);
    assert.equal(card.x + card.width, pillRight, `${side} 向左切会话卡右缘 0px 漂移`);
    assert.equal(backToPill.x + COMPANION_PILL_SIZE, pillRight, `${side} 收起回球右缘 0px 漂移`);
  }

  // 4) 自由拖拽停驻：右侧充足锁左缘，贴右缘翻左锁右缘
  const dragMid = { x: 451, y: 320 };
  const dragMidPill = computeDraggedCompanionPlacement({ draggedPos: dragMid, safe, phase: COMPANION_STATES.PILL });
  const dragMidComp = computeDraggedCompanionPlacement({ draggedPos: dragMid, safe, phase: COMPANION_STATES.COMPOSER, lockedExpandDir: dragMidPill.expandDir });
  const dragMidCard = computeDraggedCompanionPlacement({ draggedPos: dragMid, safe, phase: COMPANION_STATES.SESSION_CARD, lockedExpandDir: dragMidPill.expandDir });
  assert.equal(dragMidPill.expandDir, 'right');
  assert.equal(dragMidComp.x, dragMidPill.x);
  assert.equal(dragMidCard.x, dragMidPill.x);

  const dragRight = { x: safe.right - 90, y: 320 };
  const dragRightPill = computeDraggedCompanionPlacement({ draggedPos: dragRight, safe, phase: COMPANION_STATES.PILL });
  const dragRightComp = computeDraggedCompanionPlacement({ draggedPos: dragRight, safe, phase: COMPANION_STATES.COMPOSER, lockedExpandDir: dragRightPill.expandDir });
  const dragRightCard = computeDraggedCompanionPlacement({ draggedPos: dragRight, safe, phase: COMPANION_STATES.SESSION_CARD, lockedExpandDir: dragRightPill.expandDir });
  assert.equal(dragRightPill.expandDir, 'left');
  assert.equal(dragRightComp.x + dragRightComp.width, dragRightPill.x + COMPANION_PILL_SIZE);
  assert.equal(dragRightCard.x + dragRightCard.width, dragRightPill.x + COMPANION_PILL_SIZE);
});

test('[业务] P1-7 / #130Y：修改单底部整合为单行会话选择触发器 + 主发送按钮，且隐藏红字长报错文案', async () => {
  const { UnifiedChangeSheet, formatSheetAgentChipLabel } = await loadBundledModule('src/inspector/unified-change-sheet.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const agents = [
    { agentId: 'a-1', name: 'MiYoo', canWake: true, boundSceneTitles: ['1222'] },
    { agentId: 'a-2', name: 'MiYoo', canWake: true, boundSceneTitles: ['核心业务页面'] },
    { agentId: 'a-3', name: 'Claude', agentType: 'claude', canWake: true, boundSceneTitles: ['首页'] },
  ];
  assert.equal(formatSheetAgentChipLabel(agents[0], agents), '1222');
  assert.equal(formatSheetAgentChipLabel(agents[1], agents), '核心业务页面');
  assert.equal(formatSheetAgentChipLabel(agents[2], agents), 'Claude');

  const state = createChangeSheetState({
    projectId: 'proj-1',
    items: [
      { id: 'c1', kind: 'comment', annotationId: 'c1', sceneId: 's1', sceneTitle: '1222', text: '微调标题间距', status: CHANGE_STATUS.PENDING },
      { id: 'prompt:abc12345', kind: 'prompt', sceneId: 's1', sceneTitle: '1222', text: '把顶栏间距调紧凑一点', status: CHANGE_STATUS.PENDING },
    ],
  });
  state.delivery = { phase: 'error', message: '发送超时未响应，已退回待发送，请换个会话重试', inFlight: false };
  const html = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state,
    agents,
    selectedTargetAgentId: 'a-1',
    open: true,
  }));
  assert.match(html, /data-testid="change-sheet-session-trigger"[^>]*data-target-agent-id="a-1"/);
  assert.match(html, /class="change-sheet-session-trigger-label">1222</);
  assert.match(html, /data-testid="change-sheet-agent-send"[^>]*data-agent-target="a-1"/);
  assert.match(html, /data-testid="change-sheet-agent-send"[\s\S]*?data-glyph="ArrowUp"/, '发送入口应固定为圆形向上箭头按钮');
  assert.doesNotMatch(html, />重发</, '修改单发送入口不得显示重发态');
  assert.doesNotMatch(html, /data-testid="change-sheet-dispatch-label"/);
  assert.doesNotMatch(html, /change-sheet-status-error/, '底栏不得堆出红字退回长提示');
  assert.match(html, /把顶栏间距调紧凑一点/);
  assert.doesNotMatch(html, />prompt:abc12345</, '修改单卡片正文严禁裸露 prompt:<id>');

  // 返修态（存在已交付条目 + 新待发项）同样固定为圆形箭头按钮，不出现「重发」文案，且切换 Agent 面板等宽于左侧入口
  const reworkState = createChangeSheetState({
    projectId: 'proj-1',
    items: [
      { id: 'c0', kind: 'comment', annotationId: 'c0', sceneId: 's1', sceneTitle: '1222', text: '旧项', status: CHANGE_STATUS.DONE, revision: 1, deliveredRevision: 1 },
      { id: 'c2', kind: 'comment', annotationId: 'c2', sceneId: 's1', sceneTitle: '1222', text: '新项', status: CHANGE_STATUS.PENDING, revision: 1, deliveredRevision: 0 },
    ],
  });
  const capturedPickers = [];
  function collectPickers(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(collectPickers); return; }
    if (node.props?.testId === 'change-sheet-agent-picker') capturedPickers.push(node.props);
    if (node.props?.children) collectPickers(node.props.children);
  }
  function SheetProbe(props) {
    const tree = UnifiedChangeSheet(props);
    collectPickers(tree);
    return tree;
  }
  const reworkHtml = renderToStaticMarkup(React.createElement(SheetProbe, {
    state: reworkState,
    agents,
    selectedTargetAgentId: 'a-1',
    open: true,
  }));
  assert.match(reworkHtml, /data-testid="change-sheet-agent-send"[\s\S]*?data-glyph="ArrowUp"/);
  assert.doesNotMatch(reworkHtml, />重发</);
  assert.equal(capturedPickers.length, 1);
  assert.equal(capturedPickers[0].matchAnchorWidth, true, '左侧切换 Agent 面板须与入口按钮等宽');
});
