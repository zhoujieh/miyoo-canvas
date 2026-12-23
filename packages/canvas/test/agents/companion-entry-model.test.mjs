import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_CARD_WIDTH,
  COMPANION_COMPOSER_WIDTH,
  COMPANION_PILL_SIZE,
  COMPANION_STATES,
  EDGE_HYSTERESIS_PX,
  HOVER_ARM_DELAY_MS,
  POINTER_SPEED_THRESHOLD,
  computeCompanionPlacement,
  computePointerSpeed,
  createCompanionEntryState,
  isCompanionDirtyLocked,
  reduceCompanionEntry,
} from '../../src/agents/companion-entry-model.mjs';

test('[业务] companion-entry-model：6 态状态机防误触、速度门限(<0.35px/ms)、160ms 延迟与手势瞬间隐退', () => {
  assert.equal(HOVER_ARM_DELAY_MS, 160);
  assert.equal(POINTER_SPEED_THRESHOLD, 0.35);
  assert.equal(COMPANION_PILL_SIZE, 40);
  assert.equal(COMPANION_COMPOSER_WIDTH, 380);
  assert.equal(COMPANION_CARD_WIDTH, 400);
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

  // 快速路过（>= 0.35 px/ms）绝不误触发
  state = reduceCompanionEntry(state, { type: 'POINTER_ENTER_PILL', speedPxPerMs: 0.8 });
  assert.equal(state.phase, COMPANION_STATES.PILL);

  // 慢速悬停进入 hover-arming → 160ms 到时展开 composer 并锁死 placementSide
  state = reduceCompanionEntry(state, { type: 'POINTER_ENTER_PILL', speedPxPerMs: 0.2 });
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

  state = reduceCompanionEntry(state, { type: 'SUBMIT_SUCCESS' });
  assert.equal(state.phase, COMPANION_STATES.PILL);
  assert.equal(state.styleSummary, null);
  assert.deepEqual(state.pendingStyleItemIds, []);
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

  // 4) 右侧存在相邻画板或打开的 StyleInspector → 零遮挡一票否决，自动切换到无遮挡出口（左侧或下方）
  const neighborRightBoard = { left: 930, top: 120, width: 390, height: 600, kind: 'board' };
  const avoidNeighborPos = computeCompanionPlacement({
    anchor: {
      kind: COMPANION_ANCHOR_KINDS.ELEMENT,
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
  assert.notEqual(avoidNeighborPos.side, 'right');
  assert.equal(avoidNeighborPos.overlapArea, 0);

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

  // 7) 默认待机态（standby）：安静落在画布右下角安全区，不挡右侧工具栏与底栏
  const standbyPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.STANDBY, sceneId: 'scene-1' },
    viewport,
    phase: COMPANION_STATES.PILL,
    toolbarRect,
    bottomBarRect,
  });
  assert.ok(standbyPos.x + COMPANION_PILL_SIZE <= toolbarRect.left - 12);
  assert.ok(standbyPos.y + COMPANION_PILL_SIZE <= bottomBarRect.top - 12);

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
