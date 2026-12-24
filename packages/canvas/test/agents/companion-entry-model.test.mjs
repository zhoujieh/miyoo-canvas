import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ANCHOR_GAP_PX,
  COMMENT_PIN_GAP_PX,
  COMMENT_PIN_SIZE,
  COMPANION_ANCHOR_KINDS,
  COMPANION_CARD_WIDTH,
  COMPANION_COMPOSER_HEIGHT,
  COMPANION_COMPOSER_WIDTH,
  COMPANION_ENTRY_DURATION_S,
  COMPANION_ENTRY_EASE_OUT,
  COMPANION_ENTRY_JUMP_THRESHOLD_PX,
  COMPANION_PILL_SIZE,
  COMPANION_STATES,
  EDGE_HYSTERESIS_PX,
  ELEMENT_FALLBACK_GAP_PX,
  ENTRY_MAX_TRAVEL_PX,
  HOVER_ARM_DELAY_MS,
  PIN_HOVER_SUPPRESS_RADIUS_PX,
  POINTER_SPEED_THRESHOLD,
  TOP_HEADING_EXTRA_GAP_PX,
  computeCompanionEntryOrigin,
  computeCompanionPlacement,
  computePointerSpeed,
  createCompanionEntryState,
  isCompanionDirtyLocked,
  isCompanionPointerInside,
  reduceCompanionEntry,
  resolveCompanionEntryMotion,
  shouldPromptAgentPickOnSubmit,
  shouldRecordCompanionPointerEvent,
  shouldReplayCompanionEntry,
} from '../../src/agents/companion-entry-model.mjs';

test('[业务] companion-entry-model：6 态状态机快移进 pill 必入 hover-arming（160ms 必展开、划过 leave 取消）与手势隐退', () => {
  assert.equal(HOVER_ARM_DELAY_MS, 160);
  assert.equal(POINTER_SPEED_THRESHOLD, 0.35);
  assert.equal(COMPANION_PILL_SIZE, 40);
  assert.equal(COMPANION_COMPOSER_WIDTH, 320);
  assert.equal(COMPANION_CARD_WIDTH, 420);
  assert.equal(EDGE_HYSTERESIS_PX, 28);

  assert.equal(computePointerSpeed({ x: 0, y: 0, t: 0 }, { x: 100, y: 0, t: 100 }), 1);
  assert.equal(computePointerSpeed({ x: 0, y: 0, t: 0 }, { x: 10, y: 0, t: 100 }), 0.1);

  const boardAnchor = {
    kind: COMPANION_ANCHOR_KINDS.BOARD,
    boardId: 'b-home',
    rect: { left: 400, top: 120, width: 390, height: 500 },
  };
  let state = createCompanionEntryState();
  assert.equal(state.phase, COMPANION_STATES.HIDDEN);

  state = reduceCompanionEntry(state, { type: 'SET_ANCHOR', anchor: boardAnchor });
  assert.equal(state.phase, COMPANION_STATES.PILL);

  // 快速移入 pill（即使速度远高于旧 0.35 门限）也必须立即进入 hover-arming，绝不丢弃事件
  state = reduceCompanionEntry(state, { type: 'POINTER_ENTER_PILL', speedPxPerMs: 1.8 });
  assert.equal(state.phase, COMPANION_STATES.HOVER_ARMING);

  // 若用户只是快速划过，160ms 内触发 POINTER_LEAVE 自动取消回到 pill（天然防误触）
  state = reduceCompanionEntry(state, { type: 'POINTER_LEAVE' });
  assert.equal(state.phase, COMPANION_STATES.PILL);

  // 快移进入 pill 后停住满 160ms，100% 展开为极简输入框 composer 并锁死 placementSide
  state = reduceCompanionEntry(state, { type: 'POINTER_ENTER_PILL', speedPxPerMs: 2.4 });
  assert.equal(state.phase, COMPANION_STATES.HOVER_ARMING);
  state = reduceCompanionEntry(state, { type: 'HOVER_ARM_TIMER_FIRED', side: 'bottom' });
  assert.equal(state.phase, COMPANION_STATES.COMPOSER);
  assert.equal(state.lockedSide, 'bottom');

  // 展开阶段 ③ session-card
  state = reduceCompanionEntry(state, { type: 'OPEN_SESSION_CARD', turnId: 'turn_abc', pinId: 'pin_1' });
  assert.equal(state.phase, COMPANION_STATES.SESSION_CARD);
  assert.equal(state.focusTurnId, 'turn_abc');

  // 拖拽/缩放/平移瞬间退回 hidden，手势结束恢复 pill
  state = reduceCompanionEntry(state, { type: 'GESTURE_START' });
  assert.equal(state.phase, COMPANION_STATES.HIDDEN);
  state = reduceCompanionEntry(state, { type: 'GESTURE_END' });
  assert.equal(state.phase, COMPANION_STATES.PILL);

  // 按 C 评论落点触发轻微自动居中平移（GESTURE_START -> GESTURE_END）后直接恢复 composer，不打回 pill
  let commentState = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'SET_ANCHOR',
    anchor: { kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT, draftId: 'c-pan-1', boardId: 'b-home', point: { x: 460, y: 300 } },
    autoExpandComposer: true,
  });
  assert.equal(commentState.phase, COMPANION_STATES.COMPOSER);
  commentState = reduceCompanionEntry(commentState, { type: 'GESTURE_START' });
  assert.equal(commentState.phase, COMPANION_STATES.HIDDEN);
  commentState = reduceCompanionEntry(commentState, { type: 'GESTURE_END' });
  assert.equal(commentState.phase, COMPANION_STATES.COMPOSER);
});

test('[业务] companion-entry-model：锁焦防丢稿（Dirty Lock）与属性草稿摘要状态传递', () => {
  const pinAnchor = { kind: COMPANION_ANCHOR_KINDS.PIN, boardId: 'b-home', point: { x: 400, y: 300 } };
  let state = createCompanionEntryState();
  state = reduceCompanionEntry(state, {
    type: 'OPEN_COMPOSER',
    anchor: pinAnchor,
    pinId: 'pin:style:1',
    styleSummary: '已调 圆角、背景色',
    pendingStyleItemIds: ['style:1', 'style:2'],
    side: 'right',
  });
  assert.equal(state.phase, COMPANION_STATES.COMPOSER);
  assert.equal(state.styleSummary, '已调 圆角、背景色');
  assert.deepEqual(state.pendingStyleItemIds, ['style:1', 'style:2']);

  for (const patch of [
    { hasText: true },
    { hasText: false, isComposing: true },
    { isComposing: false, isRecording: true },
    { isRecording: false, hasOpenSubmenu: true },
  ]) {
    state = reduceCompanionEntry(state, { type: 'SET_DIRTY', patch });
    assert.equal(isCompanionDirtyLocked(state.dirty), true);
    state = reduceCompanionEntry(state, { type: 'POINTER_LEAVE' });
    assert.equal(state.phase, COMPANION_STATES.COMPOSER);
  }

  // PIN 锚点在 SUBMIT_SUCCESS / DISMISS / LEAVE_TIMER_FIRED 时一律直接退回 HIDDEN，绝不退回 PILL 冒出圆球
  state = reduceCompanionEntry(state, { type: 'SUBMIT_SUCCESS' });
  assert.equal(state.phase, COMPANION_STATES.HIDDEN);
  assert.equal(state.anchor, null);
  assert.equal(state.styleSummary, null);
  assert.deepEqual(state.pendingStyleItemIds, []);

  let pinCard = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'OPEN_SESSION_CARD',
    anchor: pinAnchor,
    pinId: 'pin:card:1',
    side: 'right',
  });
  pinCard = reduceCompanionEntry(pinCard, { type: 'POINTER_LEAVE' });
  assert.equal(pinCard.phase, COMPANION_STATES.HOVER_LEAVING);
  pinCard = reduceCompanionEntry(pinCard, { type: 'LEAVE_TIMER_FIRED' });
  assert.equal(pinCard.phase, COMPANION_STATES.HIDDEN);
  assert.equal(pinCard.anchor, null);

  let pinDismissed = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'OPEN_SESSION_CARD',
    anchor: pinAnchor,
    pinId: 'pin:card:2',
  });
  pinDismissed = reduceCompanionEntry(pinDismissed, { type: 'DISMISS' });
  assert.equal(pinDismissed.phase, COMPANION_STATES.HIDDEN);
  assert.equal(pinDismissed.anchor, null);
});

test('[业务] companion-entry-model：鼠标最后落点 + 零遮挡四向最近出口打分求解器（避开画板、(i)按钮、相邻板与属性面板）', () => {
  const viewport = { left: 0, top: 0, width: 1440, height: 900 };
  const toolbarRect = { left: 1388, top: 120, width: 40, height: 420 };
  const bottomBarRect = { left: 0, top: 856, width: 1440, height: 44 };
  const boardRect = { left: 500, top: 120, width: 390, height: 600, kind: 'board' };
  const boardActionsRect = { left: 896, top: 120, width: 36, height: 76, kind: 'board-actions' };
  const boardHeadingRect = { left: 500, top: 86, width: 390, height: 30, kind: 'board-heading' };
  const baseObstacles = [boardRect, boardActionsRect, boardHeadingRect];

  // 1) 选中单画板（无偏向指针）→ 默认落画板正下方居中外侧，绝不压右上角 (i)/← 按钮
  const boardPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: boardRect },
    viewport,
    phase: COMPANION_STATES.PILL,
    obstacles: baseObstacles,
    toolbarRect,
    bottomBarRect,
  });
  assert.equal(boardPos.side, 'bottom');
  assert.equal(boardPos.overlapArea, 0);
  assert.ok(boardPos.y >= boardRect.top + boardRect.height + 10);

  // 2) 操作画板左侧元素 + 鼠标在左侧 → 自动贴画板左缘同高零遮挡出现
  const leftElementPos = computeCompanionPlacement({
    anchor: {
      kind: COMPANION_ANCHOR_KINDS.ELEMENT,
      rect: { left: 520, top: 280, width: 80, height: 36 },
      boardRect,
    },
    viewport,
    phase: COMPANION_STATES.PILL,
    obstacles: baseObstacles,
    lastPointerPoint: { x: 540, y: 298 },
    toolbarRect,
    bottomBarRect,
  });
  assert.equal(leftElementPos.side, 'left');
  assert.equal(leftElementPos.overlapArea, 0);
  assert.ok(leftElementPos.x + COMPANION_PILL_SIZE <= boardRect.left);

  // 3) 操作画板右侧元素（紧邻 .board-title-actions (i) 按钮）→ 自动贴右缘并向下滑开避开 (i) 按钮
  const rightTopElementPos = computeCompanionPlacement({
    anchor: {
      kind: COMPANION_ANCHOR_KINDS.ELEMENT,
      rect: { left: 790, top: 168, width: 80, height: 32 },
      boardRect,
    },
    viewport,
    phase: COMPANION_STATES.PILL,
    obstacles: baseObstacles,
    lastPointerPoint: { x: 830, y: 184 },
    toolbarRect,
    bottomBarRect,
  });
  assert.equal(rightTopElementPos.side, 'right');
  assert.equal(rightTopElementPos.overlapArea, 0);
  assert.ok(rightTopElementPos.y >= boardActionsRect.top + boardActionsRect.height);

  // 4) 落点打分核心原则：允许必要时遮挡非当前操作的相邻画板（绝不为了避开无关画板把入口甩到离鼠标很远），
  //    但右侧打开 StyleInspector（硬禁区）时零遮挡一票否决，立即切到无遮挡出口
  const neighborRightBoard = { left: 930, top: 120, width: 390, height: 600, kind: 'neighbor-board', boardId: 'b-other' };
  const stayNearMouseOverNeighbor = computeCompanionPlacement({
    anchor: {
      kind: COMPANION_ANCHOR_KINDS.ELEMENT,
      boardId: 'b-active',
      rect: { left: 780, top: 300, width: 90, height: 36 },
      boardRect,
    },
    viewport,
    phase: COMPANION_STATES.PILL,
    obstacles: [...baseObstacles, neighborRightBoard],
    lastPointerPoint: { x: 820, y: 318 },
    toolbarRect,
    bottomBarRect,
  });
  assert.equal(stayNearMouseOverNeighbor.side, 'right');
  assert.equal(stayNearMouseOverNeighbor.overlapArea, 0);

  const openInspectorRect = { left: 900, top: 60, width: 320, height: 780 };
  const avoidInspectorPos = computeCompanionPlacement({
    anchor: {
      kind: COMPANION_ANCHOR_KINDS.ELEMENT,
      boardId: 'b-active',
      rect: { left: 780, top: 300, width: 90, height: 36 },
      boardRect,
    },
    viewport,
    phase: COMPANION_STATES.PILL,
    obstacles: baseObstacles,
    inspectorRect: openInspectorRect,
    lastPointerPoint: { x: 820, y: 318 },
    toolbarRect,
    bottomBarRect,
  });
  assert.notEqual(avoidInspectorPos.side, 'right');
  assert.equal(avoidInspectorPos.overlapArea, 0);

  // 5) 防微动跳边滞回（28px）：旧位在 left 且零遮挡，鼠标仅向右微偏未产生 >28px 优势时维持 left
  const hysteresisHold = computeCompanionPlacement({
    anchor: {
      kind: COMPANION_ANCHOR_KINDS.ELEMENT,
      rect: { left: 655, top: 320, width: 80, height: 36 },
      boardRect,
    },
    viewport,
    phase: COMPANION_STATES.PILL,
    obstacles: baseObstacles,
    lastPointerPoint: { x: 702, y: 338 },
    prevPlacement: { side: 'left' },
    toolbarRect,
    bottomBarRect,
  });
  assert.equal(hysteresisHold.side, 'left');

  // 6) 满屏四周被相邻画板围满兜底：绝不盖住被操作元素本体与右上角 (i) 按钮
  const crowdedObstacles = [
    ...baseObstacles,
    { left: 80, top: 120, width: 410, height: 600, kind: 'board' },
    { left: 900, top: 120, width: 410, height: 600, kind: 'board' },
    { left: 500, top: 0, width: 390, height: 110, kind: 'board' },
    { left: 500, top: 730, width: 390, height: 120, kind: 'board' },
  ];
  const activeEl = { left: 600, top: 360, width: 120, height: 40 };
  const crowdedPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.ELEMENT, rect: activeEl, boardRect },
    viewport,
    phase: COMPANION_STATES.PILL,
    obstacles: crowdedObstacles,
    toolbarRect,
    bottomBarRect,
  });
  assert.ok(crowdedPos);
  // 绝不与元素本体重叠
  const overlapsActive = crowdedPos.x < activeEl.left + activeEl.width
    && crowdedPos.x + COMPANION_PILL_SIZE > activeEl.left
    && crowdedPos.y < activeEl.top + activeEl.height
    && crowdedPos.y + COMPANION_PILL_SIZE > activeEl.top;
  assert.equal(overlapsActive, false);

  // 7) 彻底删除 STANDBY（无右下角待机位）：anchor 为 null 时优雅退回 hidden；评论草稿原地精准落点展开不跳离画板
  assert.equal('STANDBY' in COMPANION_ANCHOR_KINDS, false);
  assert.equal(computeCompanionPlacement({ anchor: null, viewport, toolbarRect, bottomBarRect }), null);
  const hiddenAfterClear = reduceCompanionEntry(
    createCompanionEntryState({ phase: COMPANION_STATES.PILL, anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: boardRect } }),
    { type: 'SET_ANCHOR', anchor: null },
  );
  assert.equal(hiddenAfterClear.phase, COMPANION_STATES.HIDDEN);
  assert.equal(hiddenAfterClear.anchor, null);

  const commentDraftPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT, draftId: 'c-1', boardId: 'b-1', point: { x: 640, y: 360 } },
    viewport,
    phase: COMPANION_STATES.COMPOSER,
    obstacles: baseObstacles,
    toolbarRect,
    bottomBarRect,
  });
  assert.equal(commentDraftPos.side, 'right');
  assert.equal(commentDraftPos.x, 640 + COMMENT_PIN_SIZE / 2 + COMMENT_PIN_GAP_PX);
  assert.equal(commentDraftPos.y, 360 - COMPANION_COMPOSER_HEIGHT / 2);

  // 右侧视口空间不足时自动翻转到钉住气泡左侧
  const nearRightEdgeDraftPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT, draftId: 'c-2', boardId: 'b-1', point: { x: 1260, y: 360 } },
    viewport,
    phase: COMPANION_STATES.COMPOSER,
    obstacles: baseObstacles,
    toolbarRect,
    bottomBarRect,
  });
  assert.equal(nearRightEdgeDraftPos.side, 'left');
  assert.equal(nearRightEdgeDraftPos.x, 1260 - COMMENT_PIN_SIZE / 2 - COMMENT_PIN_GAP_PX - COMPANION_COMPOSER_WIDTH);

  // 短距入场起跳坐标：向鼠标方向约束最大距离 <= 28px，绝不横跨画布飞过来
  const farOrigin = computeCompanionEntryOrigin({
    targetX: 600,
    targetY: 300,
    pointerPoint: { x: 100, y: 300 },
  });
  assert.ok(Math.hypot(farOrigin.x - 600, farOrigin.y - 300) <= ENTRY_MAX_TRAVEL_PX + 1);
  assert.ok(farOrigin.x < 600);
  const nearOrigin = computeCompanionEntryOrigin({
    targetX: 600,
    targetY: 300,
    targetWidth: 40,
    targetHeight: 40,
    pointerPoint: { x: 632, y: 320 },
  });
  assert.ok(Math.hypot(nearOrigin.x - 600, nearOrigin.y - 300) <= 13);

  // 8) 阶段 ②/③ 展开后 lockedSide 锁死绝不跳边
  const lockedCard = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: boardRect },
    viewport,
    phase: COMPANION_STATES.SESSION_CARD,
    obstacles: baseObstacles,
    lockedSide: 'left',
    toolbarRect,
    bottomBarRect,
  });
  assert.equal(lockedCard.side, 'left');
});

test('[业务] companion-entry-model：普通 pointermove 不改写落点（pill 不逃跑）、内部移动不误触发 leave、左右紧邻画板时 pill 紧贴 12px 且展开安全夹紧', () => {
  // 1) 普通 pointermove / mousemove 严禁改写 lastPointerPoint，仅画布/属性面板上的主动 pointerdown / click 可更新
  const canvasTarget = { closest: () => null };
  const portalTarget = { closest: sel => (sel.includes('companion-entry-portal') ? {} : null) };
  const menuTarget = { closest: sel => (sel.includes('companion-agent-popover') ? {} : null) };
  const slashTarget = { closest: sel => (sel.includes('slash-command-menu') ? {} : null) };

  assert.equal(shouldRecordCompanionPointerEvent({ type: 'pointermove', clientX: 572, clientY: 41, target: canvasTarget }), false);
  assert.equal(shouldRecordCompanionPointerEvent({ type: 'mousemove', clientX: 572, clientY: 41, target: canvasTarget }), false);
  assert.equal(shouldRecordCompanionPointerEvent({ type: 'pointerenter', clientX: 268, clientY: 12, target: canvasTarget }), false);
  assert.equal(shouldRecordCompanionPointerEvent({ type: 'pointerdown', clientX: 268, clientY: 12, target: portalTarget }), false);
  assert.equal(shouldRecordCompanionPointerEvent({ type: 'click', clientX: 268, clientY: 12, target: menuTarget }), false);
  assert.equal(shouldRecordCompanionPointerEvent({ type: 'click', clientX: 268, clientY: 12, target: slashTarget }), false);
  assert.equal(shouldRecordCompanionPointerEvent({ type: 'pointerdown', clientX: 460, clientY: 320, target: canvasTarget }), true);
  assert.equal(shouldRecordCompanionPointerEvent({ type: 'click', clientX: 460, clientY: 320, target: canvasTarget }), true);

  // 模拟：用户点选画板后，鼠标朝 pill 移动（普通 pointermove），lastPointerPoint 保持不变 → pill 坐标纹丝不动
  const viewport = { left: 0, top: 0, width: 1280, height: 720 };
  const bottomBarRect = { left: 0, top: 676, width: 1280, height: 44 };
  const toolbarRect = { left: 1228, top: 120, width: 40, height: 360 };
  const boardRect = { left: 80, top: 120, width: 320, height: 520, kind: 'board' };
  const neighborRightBoard = { left: 420, top: 120, width: 320, height: 520, kind: 'board' };
  const obstacles = [
    boardRect,
    neighborRightBoard,
    { left: 80, top: 86, width: 320, height: 30, kind: 'board-heading' },
  ];

  let recordedPointer = null;
  const dispatchPointer = ev => {
    if (shouldRecordCompanionPointerEvent(ev)) recordedPointer = { x: ev.clientX, y: ev.clientY };
  };
  dispatchPointer({ type: 'pointerdown', clientX: 140, clientY: 360, target: canvasTarget });
  const beforeHoverMove = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: boardRect },
    viewport,
    phase: COMPANION_STATES.PILL,
    obstacles,
    lastPointerPoint: recordedPointer,
    toolbarRect,
    bottomBarRect,
  });

  // 鼠标移向 pill 产生大量普通 pointermove：recordedPointer 不变，pill 位置纹丝不动
  dispatchPointer({ type: 'pointermove', clientX: 380, clientY: 100, target: canvasTarget });
  dispatchPointer({ type: 'pointermove', clientX: 572, clientY: 41, target: canvasTarget });
  const afterHoverMove = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: boardRect },
    viewport,
    phase: COMPANION_STATES.HOVER_ARMING,
    obstacles,
    lastPointerPoint: recordedPointer,
    prevPlacement: beforeHoverMove,
    toolbarRect,
    bottomBarRect,
  });
  assert.deepEqual({ x: afterHoverMove.x, y: afterHoverMove.y, side: afterHoverMove.side }, { x: beforeHoverMove.x, y: beforeHoverMove.y, side: beforeHoverMove.side });

  // 2) 左右候选不被 380px 预测框挤偏：单块画板右侧紧邻其他画板、左侧紧邻屏幕边（left=80），pill 本身紧贴左外缘 12px
  assert.equal(beforeHoverMove.side, 'left');
  assert.equal(beforeHoverMove.overlapArea, 0);
  assert.equal(boardRect.left - (beforeHoverMove.x + COMPANION_PILL_SIZE), ANCHOR_GAP_PX);

  // 展开阶段 ②（380px composer）按 lockedSide='left' 由 buildBoxForSide 向安全视口内夹紧展开
  const expandedComposer = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: boardRect },
    viewport,
    phase: COMPANION_STATES.COMPOSER,
    obstacles,
    lastPointerPoint: recordedPointer,
    lockedSide: beforeHoverMove.side,
    toolbarRect,
    bottomBarRect,
  });
  assert.equal(expandedComposer.side, 'left');
  assert.equal(expandedComposer.width, COMPANION_COMPOSER_WIDTH);
  assert.ok(expandedComposer.x >= 12);
  assert.ok(expandedComposer.x + expandedComposer.width <= toolbarRect.left - 12);

  // 3) 跨入 hoverBridge / plus-menu / 外层 popover 容器均不误触发 leave，真正离开到外部画布才触发
  const bridgeTarget = { closest: sel => (sel.includes('companion-hover-bridge') ? {} : null) };
  const popoverSurfaceTarget = { closest: sel => (sel.includes('companion-agent-popover') ? {} : null) };
  const outerPopoverHost = { closest: () => null, querySelector: sel => (sel.includes('companion-agent-popover') ? {} : null) };
  assert.equal(isCompanionPointerInside(bridgeTarget, null), true);
  assert.equal(isCompanionPointerInside(menuTarget, null), true);
  assert.equal(isCompanionPointerInside(popoverSurfaceTarget, null), true);
  assert.equal(isCompanionPointerInside(outerPopoverHost, null), true);
  assert.equal(isCompanionPointerInside(canvasTarget, null), false);

  // 4) 处于 hover-leaving 缓冲期间打开子菜单（SET_DIRTY hasOpenSubmenu: true）立即拉回 composer，绝不缩回 pill
  let leavingState = createCompanionEntryState({
    phase: COMPANION_STATES.HOVER_LEAVING,
    returnPhase: COMPANION_STATES.COMPOSER,
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: boardRect },
  });
  leavingState = reduceCompanionEntry(leavingState, { type: 'SET_DIRTY', patch: { hasOpenSubmenu: true } });
  assert.equal(leavingState.phase, COMPANION_STATES.COMPOSER);

  // 5) 在画板上方展开时避开画板标题文字（board-heading）并额外预留 10px 呼吸净空，下缘绝不蹭字
  const topBoardRect = { left: 420, top: 200, width: 390, height: 480, kind: 'active-board' };
  const topHeadingRect = { left: 420, top: 164, width: 390, height: 36, kind: 'board-heading' };
  const topObstacles = [topBoardRect, topHeadingRect];
  const topPill = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: topBoardRect },
    viewport: { left: 0, top: 0, width: 1280, height: 820 },
    phase: COMPANION_STATES.PILL,
    obstacles: topObstacles,
    lastPointerPoint: { x: 615, y: 205 },
    toolbarRect,
    bottomBarRect: { left: 0, top: 776, width: 1280, height: 44 },
  });
  assert.equal(topPill.side, 'top');
  assert.ok(
    topHeadingRect.top - (topPill.y + COMPANION_PILL_SIZE) >= ANCHOR_GAP_PX + TOP_HEADING_EXTRA_GAP_PX,
    `expected >= ${ANCHOR_GAP_PX + TOP_HEADING_EXTRA_GAP_PX}px above heading, got ${topHeadingRect.top - (topPill.y + COMPANION_PILL_SIZE)}`,
  );

  const topComposer = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: topBoardRect },
    viewport: { left: 0, top: 0, width: 1280, height: 820 },
    phase: COMPANION_STATES.COMPOSER,
    obstacles: topObstacles,
    lockedSide: 'top',
    toolbarRect,
    bottomBarRect: { left: 0, top: 776, width: 1280, height: 44 },
  });
  assert.equal(topComposer.side, 'top');
  assert.equal(topComposer.height, COMPANION_COMPOSER_HEIGHT);
  assert.ok(
    topHeadingRect.top - (topComposer.y + topComposer.height) >= ANCHOR_GAP_PX + TOP_HEADING_EXTRA_GAP_PX,
    `expected composer bottom >= ${ANCHOR_GAP_PX + TOP_HEADING_EXTRA_GAP_PX}px above heading, got ${topHeadingRect.top - (topComposer.y + topComposer.height)}`,
  );
});

test('[业务] companion-entry-model：选中元素近距落位（6000px 长画板绝不跳顶部、左右不可容纳时紧贴元素上下 10px）与 needsAgentPick 判断', () => {
  const viewport = { left: 0, top: 0, width: 1280, height: 760 };
  const toolbarRect = { left: 1228, top: 120, width: 40, height: 360 };
  const bottomBarRect = { left: 0, top: 716, width: 1280, height: 44 };

  // 1) 6000px 长画板（顶部在视口上方 -1800px，底部在 4200px），元素位于视口中部 y=360：
  //    必须在元素实时 Y 高度紧贴画板左/右外缘，绝不甩到画板顶部或底部
  const tallBoardRect = { left: 320, top: -1800, width: 520, height: 6000, kind: 'active-board', boardId: 'b-tall' };
  const midElementRect = { left: 360, top: 350, width: 140, height: 40 };
  const tallPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b-tall', rect: midElementRect, boardRect: tallBoardRect },
    viewport,
    phase: COMPANION_STATES.PILL,
    obstacles: [tallBoardRect],
    lastPointerPoint: { x: 400, y: 370 },
    toolbarRect,
    bottomBarRect,
  });
  assert.equal(tallPos.side, 'left');
  assert.equal(tallPos.x, tallBoardRect.left - ANCHOR_GAP_PX - COMPANION_PILL_SIZE);
  assert.ok(Math.abs((tallPos.y + COMPANION_PILL_SIZE / 2) - (midElementRect.top + midElementRect.height / 2)) <= 2);

  // 2) 左侧仅剩 80px 空白（容纳 40px 圆球但容不下 320px 胶囊）且右侧有检查器：PILL 态按 40×40 判断，不误判拒掉左侧
  const narrowLeftBoard = { left: 92, top: 80, width: 760, height: 600, kind: 'active-board', boardId: 'b-wide' };
  const inspectorRect = { left: 860, top: 60, width: 360, height: 650 };
  const leftEdgeFit = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b-wide', rect: { left: 140, top: 320, width: 120, height: 36 }, boardRect: narrowLeftBoard },
    viewport,
    phase: COMPANION_STATES.PILL,
    obstacles: [narrowLeftBoard],
    inspectorRect,
    lastPointerPoint: { x: 180, y: 338 },
    toolbarRect,
    bottomBarRect,
  });
  assert.equal(leftEdgeFit.side, 'left');
  assert.equal(leftEdgeFit.x, narrowLeftBoard.left - ANCHOR_GAP_PX - COMPANION_PILL_SIZE);

  // 3) 画板放大铺满视口左右外缘都无法容纳 40×40 圆球：直接紧贴所选 elementRect 上方或下方 10px 落位
  const fullWidthBoard = { left: -60, top: -400, width: 1400, height: 4000, kind: 'active-board', boardId: 'b-full' };
  const targetEl = { left: 480, top: 340, width: 160, height: 44 };
  const nearElPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b-full', rect: targetEl, boardRect: fullWidthBoard },
    viewport,
    phase: COMPANION_STATES.PILL,
    obstacles: [fullWidthBoard],
    lastPointerPoint: { x: 560, y: 360 },
    toolbarRect,
    bottomBarRect,
  });
  assert.ok(nearElPos.side === 'top' || nearElPos.side === 'bottom');
  if (nearElPos.side === 'top') {
    assert.equal(targetEl.top - (nearElPos.y + COMPANION_PILL_SIZE), ELEMENT_FALLBACK_GAP_PX);
  } else {
    assert.equal(nearElPos.y - (targetEl.top + targetEl.height), ELEMENT_FALLBACK_GAP_PX);
  }

  // 4) needsAgentPick：未关联 Agent 且存在可唤醒会话或可新建会话时必须拦截弹面板；已关联或均不可用时不弹
  assert.equal(shouldPromptAgentPickOnSubmit({ targetAgent: null, agents: [{ agentId: 'a1', canWake: true }], launchState: { available: false } }), true);
  assert.equal(shouldPromptAgentPickOnSubmit({ targetAgent: null, agents: [], launchState: { available: true } }), true);
  assert.equal(shouldPromptAgentPickOnSubmit({ targetAgent: { agentId: 'a1' }, agents: [{ agentId: 'a1', canWake: true }], launchState: { available: true } }), false);
  assert.equal(shouldPromptAgentPickOnSubmit({ targetAgent: null, agents: [{ agentId: 'a2', canWake: false }], launchState: { available: false } }), false);
  assert.equal(PIN_HOVER_SUPPRESS_RADIUS_PX, 48);

  // 5) 头像钉展开 Chat 时 hover bridge 必须覆盖头像钉原位坐标，防止容器形变滑出期间误触发 pointerleave
  const pinPt = { x: 420, y: 260 };
  const pinCard = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, point: pinPt },
    viewport,
    phase: COMPANION_STATES.SESSION_CARD,
    toolbarRect,
    bottomBarRect,
  });
  assert.ok(pinCard?.bridgeRect);
  const absBridge = {
    left: pinCard.x + pinCard.bridgeRect.left,
    top: pinCard.y + pinCard.bridgeRect.top,
    right: pinCard.x + pinCard.bridgeRect.left + pinCard.bridgeRect.width,
    bottom: pinCard.y + pinCard.bridgeRect.top + pinCard.bridgeRect.height,
  };
  assert.ok(pinPt.x >= absBridge.left && pinPt.x <= absBridge.right && pinPt.y >= absBridge.top && pinPt.y <= absBridge.bottom);
});

test('[业务] companion-entry-model：空场景左侧菜单停靠与画布内就近四向停靠 → 不落画布正中', () => {
  const viewport = { left: 0, top: 0, width: 1280, height: 760 };
  const leftPanelRect = { left: 12, top: 48, width: 220, height: 640 };
  const toolbarRect = { left: 1228, top: 120, width: 40, height: 360 };
  const bottomBarRect = { left: 0, top: 716, width: 1280, height: 44 };
  const sceneNavItemRect = { left: 20, top: 196, width: 204, height: 32 };

  // 1) 点击左侧场景菜单进入空场景：停靠 leftPanel.right + gap，Y 轴对齐当前场景行垂直中心
  const leftDockPill = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-empty', sceneNavItemRect },
    viewport,
    phase: COMPANION_STATES.PILL,
    leftPanelRect,
    toolbarRect,
    bottomBarRect,
    lastPointerPoint: { x: 110, y: 212 },
  });
  assert.equal(leftDockPill.side, 'right');
  assert.equal(leftDockPill.growOrigin, 'left center');
  assert.equal(leftDockPill.x, leftPanelRect.left + leftPanelRect.width + ANCHOR_GAP_PX);
  assert.equal(leftDockPill.y, Math.round(sceneNavItemRect.top + sceneNavItemRect.height / 2 - COMPANION_PILL_SIZE / 2));

  // 2) 新建场景自动展开 Composer：同样停靠在左侧菜单右缘并向右生长，Y 对齐场景行
  const createdComposer = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.SCENE_CREATED, sceneId: 'scene-new', sceneNavItemRect },
    viewport,
    phase: COMPANION_STATES.COMPOSER,
    leftPanelRect,
    toolbarRect,
    bottomBarRect,
    lastPointerPoint: null,
  });
  assert.equal(createdComposer.side, 'right');
  assert.equal(createdComposer.growOrigin, 'left center');
  assert.equal(createdComposer.x, leftPanelRect.left + leftPanelRect.width + ANCHOR_GAP_PX);
  assert.equal(createdComposer.y, Math.round(sceneNavItemRect.top + sceneNavItemRect.height / 2 - COMPANION_COMPOSER_HEIGHT / 2));

  // 3) 左侧菜单内点击但无 sceneNavItemRect（如条目滚出视口）：回退对齐 lastPointerPoint.y
  const leftDockPointerY = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-scroll' },
    viewport,
    phase: COMPANION_STATES.PILL,
    leftPanelRect,
    toolbarRect,
    bottomBarRect,
    lastPointerPoint: { x: 160, y: 420 },
  });
  assert.equal(leftDockPointerY.side, 'right');
  assert.equal(leftDockPointerY.x, leftPanelRect.left + leftPanelRect.width + ANCHOR_GAP_PX);
  assert.equal(leftDockPointerY.y, 420 - COMPANION_PILL_SIZE / 2);

  // 4) 鼠标明确点击在画布内部空白区：就近停靠在鼠标落点旁，自动按剩余空间选右/左/下/上
  const canvasClickLeftHalf = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-empty', sceneNavItemRect },
    viewport,
    phase: COMPANION_STATES.PILL,
    leftPanelRect,
    toolbarRect,
    bottomBarRect,
    lastPointerPoint: { x: 520, y: 460 },
  });
  assert.equal(canvasClickLeftHalf.side, 'right');
  assert.equal(canvasClickLeftHalf.x, 520 + ANCHOR_GAP_PX);
  assert.equal(canvasClickLeftHalf.y, 460 - COMPANION_PILL_SIZE / 2);

  // 靠近右侧工具栏点击：自动翻到鼠标左侧展开，绝不遮挡工具栏也不甩回页面正中
  const canvasClickNearRight = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-empty', sceneNavItemRect },
    viewport,
    phase: COMPANION_STATES.COMPOSER,
    leftPanelRect,
    toolbarRect,
    bottomBarRect,
    lastPointerPoint: { x: 1120, y: 380 },
  });
  assert.equal(canvasClickNearRight.side, 'left');
  assert.equal(canvasClickNearRight.growOrigin, 'right center');
  assert.equal(canvasClickNearRight.x, 1120 - ANCHOR_GAP_PX - COMPANION_COMPOSER_WIDTH);
  assert.ok(canvasClickNearRight.x + canvasClickNearRight.width <= toolbarRect.left - 12);

  // 窄视口左右均不足以容纳 320px：按上下剩余空间选 bottom 或 top
  const narrowVp = { left: 0, top: 0, width: 420, height: 600 };
  const narrowBottom = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-narrow' },
    viewport: narrowVp,
    phase: COMPANION_STATES.COMPOSER,
    lastPointerPoint: { x: 210, y: 180 },
  });
  assert.equal(narrowBottom.side, 'bottom');
  assert.equal(narrowBottom.y, 180 + ANCHOR_GAP_PX);

  const narrowTop = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-narrow' },
    viewport: narrowVp,
    phase: COMPANION_STATES.COMPOSER,
    lastPointerPoint: { x: 210, y: 560 },
  });
  assert.equal(narrowTop.side, 'top');
  assert.equal(narrowTop.y, 560 - ANCHOR_GAP_PX - COMPANION_COMPOSER_HEIGHT);

  // 5) 既无左侧菜单停靠依据又无有效画布落点：才走安全区居中偏上兜底
  const centerFallback = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-bare' },
    viewport,
    phase: COMPANION_STATES.PILL,
    toolbarRect,
    bottomBarRect,
    lastPointerPoint: null,
  });
  assert.equal(centerFallback.side, 'center');
  assert.equal(centerFallback.growOrigin, 'center center');
});

test('[业务] companion-entry-model：resolveCompanionEntryMotion 四向/居中/减敏与重播判定', () => {
  const rightMotion = resolveCompanionEntryMotion({ side: 'right', reduced: false });
  assert.deepEqual(rightMotion.initial, { opacity: 0, scale: 0.94, x: -6, y: 0 });
  assert.deepEqual(rightMotion.animate, { opacity: 1, scale: 1, x: 0, y: 0 });
  assert.deepEqual(rightMotion.exit, { opacity: 0, scale: 0.94, x: -6, y: 0 });
  assert.equal(rightMotion.transition.duration, COMPANION_ENTRY_DURATION_S);
  assert.deepEqual(rightMotion.transition.ease, COMPANION_ENTRY_EASE_OUT);

  assert.deepEqual(resolveCompanionEntryMotion({ side: 'left', reduced: false }).initial, { opacity: 0, scale: 0.94, x: 6, y: 0 });
  assert.deepEqual(resolveCompanionEntryMotion({ side: 'bottom', reduced: false }).initial, { opacity: 0, scale: 0.94, x: 0, y: -6 });
  assert.deepEqual(resolveCompanionEntryMotion({ side: 'top', reduced: false }).initial, { opacity: 0, scale: 0.94, x: 0, y: 6 });
  assert.deepEqual(resolveCompanionEntryMotion({ side: 'center', reduced: false }).initial, { opacity: 0, scale: 0.92, x: 0, y: 0 });

  const reducedMotion = resolveCompanionEntryMotion({ side: 'right', reduced: true });
  assert.deepEqual(reducedMotion.initial, { opacity: 0, scale: 1, x: 0, y: 0 });
  assert.deepEqual(reducedMotion.animate, { opacity: 1, scale: 1, x: 0, y: 0 });
  assert.deepEqual(reducedMotion.exit, { opacity: 0, scale: 1, x: 0, y: 0 });
  assert.equal(reducedMotion.transition.duration, 0.06);

  // 同目标展开/收缩（pill ↔ composer）即便坐标移动超过 36px 也绝不重播 entryNonce
  assert.equal(COMPANION_ENTRY_JUMP_THRESHOLD_PX, 36);
  assert.equal(shouldReplayCompanionEntry({
    prev: { visible: true, targetKey: 'board:b1', stage: 'pill', x: 348, y: 200 },
    next: { visible: true, targetKey: 'board:b1', stage: 'composer', x: 68, y: 200 },
  }), false);
  // 同阶段坐标跳变超过 36px 或切换目标 → 重播原位方向入场
  assert.equal(shouldReplayCompanionEntry({
    prev: { visible: true, targetKey: 'empty:s1', stage: 'pill', x: 244, y: 200 },
    next: { visible: true, targetKey: 'empty:s1', stage: 'pill', x: 620, y: 340 },
  }), true);
  assert.equal(shouldReplayCompanionEntry({
    prev: { visible: true, targetKey: 'board:b1', stage: 'pill', x: 244, y: 200 },
    next: { visible: true, targetKey: 'board:b2', stage: 'pill', x: 244, y: 200 },
  }), true);
  assert.equal(shouldReplayCompanionEntry({
    prev: { visible: true, targetKey: 'board:b1', stage: 'pill', x: 244, y: 200 },
    next: { visible: true, targetKey: 'board:b1', stage: 'pill', x: 260, y: 210 },
  }), false);
});

test('[业务] companion-entry-model：元素悬停展开严格锁边不跳侧且新建场景不继承旧边位', () => {
  const viewport = { left: 0, top: 0, width: 1280, height: 760 };
  const toolbarRect = { left: 1228, top: 120, width: 40, height: 360 };
  const bottomBarRect = { left: 0, top: 716, width: 1280, height: 44 };
  const narrowLeftBoard = { left: 92, top: 80, width: 760, height: 600, kind: 'active-board', boardId: 'b-wide' };
  const inspectorRect = { left: 860, top: 60, width: 360, height: 650 };
  const elAnchor = {
    kind: COMPANION_ANCHOR_KINDS.ELEMENT,
    boardId: 'b-wide',
    rect: { left: 140, top: 320, width: 120, height: 36 },
    boardRect: narrowLeftBoard,
  };

  const pillPos = computeCompanionPlacement({
    anchor: elAnchor,
    viewport,
    phase: COMPANION_STATES.PILL,
    obstacles: [narrowLeftBoard],
    inspectorRect,
    lastPointerPoint: { x: 180, y: 338 },
    toolbarRect,
    bottomBarRect,
  });
  assert.equal(pillPos.side, 'left');

  // hover 展开为 320px composer 时严格保持 lockedSide='left'，绝不瞬间跳去 top，且不压住右侧检查器
  const expandedPos = computeCompanionPlacement({
    anchor: elAnchor,
    viewport,
    phase: COMPANION_STATES.COMPOSER,
    obstacles: [narrowLeftBoard],
    inspectorRect,
    lastPointerPoint: { x: 180, y: 338 },
    lockedSide: pillPos.side,
    toolbarRect,
    bottomBarRect,
  });
  assert.equal(expandedPos.side, 'left');
  assert.ok(expandedPos.x + expandedPos.width <= inspectorRect.left - 12);

  // 新建场景自动展开不继承前一个画板的 placementSide='bottom' 作为 lockedSide
  const prevBoardState = createCompanionEntryState({
    phase: COMPANION_STATES.HIDDEN,
    placementSide: 'bottom',
  });
  const createdState = reduceCompanionEntry(prevBoardState, {
    type: 'SET_ANCHOR',
    anchor: { kind: COMPANION_ANCHOR_KINDS.SCENE_CREATED, sceneId: 'scene-new' },
    autoExpandComposer: true,
  });
  assert.equal(createdState.phase, COMPANION_STATES.COMPOSER);
  assert.equal(createdState.lockedSide, null);
});
