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
  assert.equal(COMPANION_PILL_SIZE, 32);

  // 指针速度计算：100px / 100ms = 1.0 px/ms（快速路过），10px / 100ms = 0.1 px/ms（缓慢停留）
  assert.equal(computePointerSpeed({ x: 0, y: 0, t: 0 }, { x: 100, y: 0, t: 100 }), 1);
  assert.equal(computePointerSpeed({ x: 0, y: 0, t: 0 }, { x: 10, y: 0, t: 100 }), 0.1);

  const boardAnchor = {
    kind: COMPANION_ANCHOR_KINDS.BOARD,
    boardId: 'b-home',
    rect: { left: 200, top: 120, width: 390, height: 844 },
  };
  let state = createCompanionEntryState();
  assert.equal(state.phase, COMPANION_STATES.HIDDEN);

  // 选中画板进入阶段 ① pill
  state = reduceCompanionEntry(state, { type: 'SET_ANCHOR', anchor: boardAnchor });
  assert.equal(state.phase, COMPANION_STATES.PILL);

  // 快速路过（0.8 px/ms >= 0.35）绝不进入 hover-arming
  state = reduceCompanionEntry(state, { type: 'POINTER_ENTER_PILL', speedPxPerMs: 0.8 });
  assert.equal(state.phase, COMPANION_STATES.PILL);

  // 慢速移入（0.2 px/ms < 0.35）进入 hover-arming
  state = reduceCompanionEntry(state, { type: 'POINTER_ENTER_PILL', speedPxPerMs: 0.2 });
  assert.equal(state.phase, COMPANION_STATES.HOVER_ARMING);

  // 160ms 到时展开至阶段 ② composer 并锁死 placementSide
  state = reduceCompanionEntry(state, { type: 'HOVER_ARM_TIMER_FIRED', side: 'right' });
  assert.equal(state.phase, COMPANION_STATES.COMPOSER);
  assert.equal(state.lockedSide, 'right');

  // 展开至阶段 ③ session-card 并记录 focusTurnId
  state = reduceCompanionEntry(state, { type: 'OPEN_SESSION_CARD', turnId: 'turn_abc', pinId: 'pin_1' });
  assert.equal(state.phase, COMPANION_STATES.SESSION_CARD);
  assert.equal(state.focusTurnId, 'turn_abc');
  assert.equal(state.focusPinId, 'pin_1');

  // 拖拽/框选/平移/缩放手势开始 → 立刻退回 hidden
  state = reduceCompanionEntry(state, { type: 'GESTURE_START' });
  assert.equal(state.phase, COMPANION_STATES.HIDDEN);
  assert.equal(state.gestureSuppressed, true);
  assert.equal(state.lockedSide, null);

  // 手势结束恢复至 pill
  state = reduceCompanionEntry(state, { type: 'GESTURE_END' });
  assert.equal(state.phase, COMPANION_STATES.PILL);
  assert.equal(state.gestureSuppressed, false);
});

test('[业务] companion-entry-model：锁焦防丢稿（Dirty Lock）与跨 hoverBridge 缓冲退场', () => {
  const anchor = {
    kind: COMPANION_ANCHOR_KINDS.ELEMENT,
    boardId: 'b-home',
    selector: '#buy',
    rect: { left: 260, top: 240, width: 120, height: 40 },
    boardRect: { left: 200, top: 100, width: 390, height: 844 },
  };
  let state = createCompanionEntryState();
  state = reduceCompanionEntry(state, { type: 'OPEN_COMPOSER', anchor, side: 'right' });
  assert.equal(state.phase, COMPANION_STATES.COMPOSER);

  // 非空文本、中文 IME 组词、录音或子菜单打开时，onPointerLeave 绝不收起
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

  // 清空所有脏锁后，离开先进入 hover-leaving，移回 surface 立即中止退场
  state = reduceCompanionEntry(state, {
    type: 'SET_DIRTY',
    patch: { hasText: false, isComposing: false, isRecording: false, hasOpenSubmenu: false },
  });
  state = reduceCompanionEntry(state, { type: 'POINTER_LEAVE' });
  assert.equal(state.phase, COMPANION_STATES.HOVER_LEAVING);

  state = reduceCompanionEntry(state, { type: 'POINTER_ENTER_SURFACE' });
  assert.equal(state.phase, COMPANION_STATES.COMPOSER);

  // 真正离开计时结束回到 pill
  state = reduceCompanionEntry(state, { type: 'POINTER_LEAVE' });
  state = reduceCompanionEntry(state, { type: 'LEAVE_TIMER_FIRED' });
  assert.equal(state.phase, COMPANION_STATES.PILL);

  // 空场景支持直接轻展开引导首句建板；直发成功后立刻收回并清脏锁
  let emptyState = createCompanionEntryState();
  emptyState = reduceCompanionEntry(emptyState, {
    type: 'SET_ANCHOR',
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-new' },
    autoExpandComposer: true,
  });
  assert.equal(emptyState.phase, COMPANION_STATES.COMPOSER);
  emptyState = reduceCompanionEntry(emptyState, { type: 'SET_DIRTY', patch: { hasText: true } });
  emptyState = reduceCompanionEntry(emptyState, { type: 'SUBMIT_SUCCESS' });
  assert.equal(emptyState.phase, COMPANION_STATES.PILL);
  assert.equal(emptyState.dirty.hasText, false);
});

test('[业务] companion-entry-model：6 类锚定定位、24px 滞回翻转、元素滚出退化与防撞 StyleInspector', () => {
  assert.equal(EDGE_HYSTERESIS_PX, 24);
  const viewport = { left: 0, top: 0, width: 1280, height: 720 };
  const toolbarRect = { left: 1228, top: 120, width: 40, height: 420 };

  // 1) 空场景中心偏上
  const emptyPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 's-1' },
    viewport,
    phase: COMPANION_STATES.COMPOSER,
    toolbarRect,
  });
  assert.equal(emptyPos.side, 'center');
  assert.equal(Number.isInteger(emptyPos.x), true);
  assert.equal(Number.isInteger(emptyPos.y), true);
  assert.ok(emptyPos.y < viewport.height / 2);

  // 2) 元素滚出可视区退化到画板右上角外侧
  const degradedPos = computeCompanionPlacement({
    anchor: {
      kind: COMPANION_ANCHOR_KINDS.ELEMENT,
      rect: { left: 260, top: 1200, width: 100, height: 40 },
      boardRect: { left: 200, top: 100, width: 390, height: 500 },
    },
    viewport,
    phase: COMPANION_STATES.PILL,
    toolbarRect,
  });
  assert.equal(degradedPos.degradedToBoard, true);
  assert.equal(degradedPos.side, 'right');
  assert.equal(degradedPos.x, Math.round(590 + 10));
  assert.equal(degradedPos.y, 100);

  // 3) 撞上右侧 StyleInspector 时自动翻转到左侧
  const inspectorRect = { left: 600, top: 80, width: 300, height: 540 };
  const flippedPos = computeCompanionPlacement({
    anchor: {
      kind: COMPANION_ANCHOR_KINDS.ELEMENT,
      rect: { left: 500, top: 180, width: 90, height: 36 },
      boardRect: { left: 200, top: 80, width: 390, height: 500 },
    },
    viewport,
    phase: COMPANION_STATES.COMPOSER,
    inspectorRect,
    toolbarRect,
  });
  assert.equal(flippedPos.side, 'left');
  assert.ok(flippedPos.bridgeRect && flippedPos.bridgeRect.width > 0);

  // 4) 24px 滞回缓冲：右缘仅溢出 12px（<= 24px）且 prevSide='right' 时维持右侧不乒乓跳边
  const tightRightBoard = {
    kind: COMPANION_ANCHOR_KINDS.BOARD,
    rect: { left: 500, top: 100, width: 358, height: 500 }, // right = 858, rightSpace = 1216 - 868 = 348 (< 360 by 12px)
  };
  const hysteresisHold = computeCompanionPlacement({
    anchor: tightRightBoard,
    viewport,
    phase: COMPANION_STATES.COMPOSER,
    prevSide: 'right',
    toolbarRect,
  });
  assert.equal(hysteresisHold.side, 'right');

  // 当右缘溢出 40px（> 24px）且左侧放得下时才真正翻转到左侧
  const overflowRightBoard = {
    kind: COMPANION_ANCHOR_KINDS.BOARD,
    rect: { left: 500, top: 100, width: 390, height: 500 }, // right = 890, rightSpace = 1216 - 900 = 316 (< 360 by 44px)
  };
  const flippedAfterHysteresis = computeCompanionPlacement({
    anchor: overflowRightBoard,
    viewport,
    phase: COMPANION_STATES.COMPOSER,
    prevSide: 'right',
    toolbarRect,
  });
  assert.equal(flippedAfterHysteresis.side, 'left');

  // 5) 进入阶段 ③ 后 lockedSide='right' 严禁左右翻转，超底缘仅纵向夹紧上移
  const lockedBottomClamp = computeCompanionPlacement({
    anchor: {
      kind: COMPANION_ANCHOR_KINDS.BOARD,
      rect: { left: 500, top: 620, width: 390, height: 500 },
    },
    viewport,
    phase: COMPANION_STATES.SESSION_CARD,
    lockedSide: 'right',
    toolbarRect,
  });
  assert.equal(lockedBottomClamp.side, 'right');
  assert.ok(lockedBottomClamp.y + lockedBottomClamp.height <= viewport.height - 12);
  assert.equal(lockedBottomClamp.width, Math.min(COMPANION_CARD_WIDTH, viewport.width));
  assert.equal(COMPANION_COMPOSER_WIDTH, 360);
});
