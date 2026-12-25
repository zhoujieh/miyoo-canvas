import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  ANCHOR_GAP_PX,
  COMMENT_PIN_GAP_PX,
  COMMENT_PIN_SIZE,
  COMPANION_ANCHOR_KINDS,
  COMPANION_CARD_WIDTH,
  COMPANION_COMPOSER_HEIGHT,
  COMPANION_COMPOSER_WIDTH,
  COMPANION_ENTRY_EASE_OUT,
  COMPANION_ENTRY_JUMP_THRESHOLD_PX,
  COMPANION_ENTRY_SPRING,
  COMPANION_PILL_SIZE,
  COMPANION_STATES,
  EDGE_HYSTERESIS_PX,
  ELEMENT_FALLBACK_GAP_PX,
  HOVER_ARM_DELAY_MS,
  PIN_HOVER_SUPPRESS_RADIUS_PX,
  POINTER_SPEED_THRESHOLD,
  TOP_HEADING_EXTRA_GAP_PX,
  computeCompanionPlacement,
  computeCompanionSafeViewport,
  computeDraggedCompanionPlacement,
  computePillDragConstraints,
  computePinPopoverPlacement,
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

function overlapsRect(pos, rect) {
  const right = rect.right ?? (rect.left + rect.width);
  const bottom = rect.bottom ?? (rect.top + rect.height);
  return pos.x < right && (pos.x + pos.width) > rect.left && pos.y < bottom && (pos.y + pos.height) > rect.top;
}

function assertZeroOverlap(pos, rects, label = '') {
  assert.equal(pos.overlapArea, 0, `${label}: expected overlapArea 0`);
  for (const rect of rects) {
    assert.equal(overlapsRect(pos, rect), false, `${label}: box (${pos.x},${pos.y},${pos.width}x${pos.height}) overlaps (${rect.left},${rect.top},${rect.width}x${rect.height})`);
  }
}

test('[业务] companion-entry-model：6 态状态机快移进 pill 必入 hover-arming、手势隐退与锁焦防丢稿', () => {
  assert.equal(HOVER_ARM_DELAY_MS, 160);
  assert.equal(POINTER_SPEED_THRESHOLD, 0.35);
  assert.equal(COMPANION_PILL_SIZE, 44);
  assert.equal(COMPANION_COMPOSER_WIDTH, 368);
  assert.equal(COMPANION_COMPOSER_HEIGHT, 44);
  assert.equal(COMPANION_CARD_WIDTH, 420);
  assert.equal(EDGE_HYSTERESIS_PX, 28);
  assert.equal(computePointerSpeed({ x: 0, y: 0, t: 0 }, { x: 100, y: 0, t: 100 }), 1);
  assert.equal(computePointerSpeed({ x: 0, y: 0, t: 0 }, { x: 10, y: 0, t: 100 }), 0.1);

  const boardAnchor = { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-home', rect: { left: 400, top: 120, width: 390, height: 500 } };
  let state = createCompanionEntryState();
  assert.equal(state.phase, COMPANION_STATES.HIDDEN);

  state = reduceCompanionEntry(state, { type: 'SET_ANCHOR', anchor: boardAnchor });
  assert.equal(state.phase, COMPANION_STATES.PILL);
  state = reduceCompanionEntry(state, { type: 'POINTER_ENTER_PILL', speedPxPerMs: 1.8 });
  assert.equal(state.phase, COMPANION_STATES.HOVER_ARMING);
  state = reduceCompanionEntry(state, { type: 'POINTER_LEAVE' });
  assert.equal(state.phase, COMPANION_STATES.PILL);
  state = reduceCompanionEntry(state, { type: 'POINTER_ENTER_PILL', speedPxPerMs: 2.4 });
  state = reduceCompanionEntry(state, { type: 'HOVER_ARM_TIMER_FIRED', side: 'bottom' });
  assert.equal(state.phase, COMPANION_STATES.COMPOSER);
  assert.equal(state.lockedSide, 'bottom');

  state = reduceCompanionEntry(state, { type: 'OPEN_SESSION_CARD', turnId: 'turn_abc', pinId: 'pin_1' });
  assert.equal(state.phase, COMPANION_STATES.SESSION_CARD);
  assert.equal(state.focusTurnId, 'turn_abc');

  state = reduceCompanionEntry(state, { type: 'GESTURE_START' });
  assert.equal(state.phase, COMPANION_STATES.HIDDEN);
  state = reduceCompanionEntry(state, { type: 'GESTURE_END' });
  assert.equal(state.phase, COMPANION_STATES.PILL);

  let commentState = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'SET_ANCHOR',
    anchor: { kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT, draftId: 'c-pan-1', boardId: 'b-home', point: { x: 460, y: 300 } },
    autoExpandComposer: true,
  });
  commentState = reduceCompanionEntry(commentState, { type: 'GESTURE_START' });
  assert.equal(commentState.phase, COMPANION_STATES.HIDDEN);
  commentState = reduceCompanionEntry(commentState, { type: 'GESTURE_END' });
  assert.equal(commentState.phase, COMPANION_STATES.COMPOSER);

  // Dirty Lock 与 PIN 退场规则
  const pinAnchor = { kind: COMPANION_ANCHOR_KINDS.PIN, boardId: 'b-home', point: { x: 400, y: 300 } };
  let pinState = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'OPEN_COMPOSER',
    anchor: pinAnchor,
    pinId: 'pin:style:1',
    styleSummary: '已调 圆角、背景色',
    pendingStyleItemIds: ['style:1', 'style:2'],
    side: 'right',
  });
  assert.equal(pinState.styleSummary, '已调 圆角、背景色');
  assert.deepEqual(pinState.pendingStyleItemIds, ['style:1', 'style:2']);
  for (const patch of [
    { hasText: true },
    { hasText: false, isComposing: true },
    { isComposing: false, isRecording: true },
    { isRecording: false, hasOpenSubmenu: true },
  ]) {
    pinState = reduceCompanionEntry(pinState, { type: 'SET_DIRTY', patch });
    assert.equal(isCompanionDirtyLocked(pinState.dirty), true);
    pinState = reduceCompanionEntry(pinState, { type: 'POINTER_LEAVE' });
    assert.equal(pinState.phase, COMPANION_STATES.COMPOSER);
  }
  pinState = reduceCompanionEntry(pinState, { type: 'SUBMIT_SUCCESS' });
  assert.equal(pinState.phase, COMPANION_STATES.HIDDEN);
  assert.equal(pinState.anchor, null);

  let pinCard = reduceCompanionEntry(createCompanionEntryState(), { type: 'OPEN_SESSION_CARD', anchor: pinAnchor, pinId: 'pin:card:1', side: 'right' });
  pinCard = reduceCompanionEntry(pinCard, { type: 'POINTER_LEAVE' });
  assert.equal(pinCard.phase, COMPANION_STATES.HOVER_LEAVING);
  pinCard = reduceCompanionEntry(pinCard, { type: 'LEAVE_TIMER_FIRED' });
  assert.equal(pinCard.phase, COMPANION_STATES.HIDDEN);

  const pinDismissed = reduceCompanionEntry(
    reduceCompanionEntry(createCompanionEntryState(), { type: 'OPEN_SESSION_CARD', anchor: pinAnchor, pinId: 'pin:card:2' }),
    { type: 'DISMISS' },
  );
  assert.equal(pinDismissed.phase, COMPANION_STATES.HIDDEN);

  // 新建场景自动展开不继承旧画板 placementSide 作为 lockedSide
  const createdState = reduceCompanionEntry(
    createCompanionEntryState({ phase: COMPANION_STATES.HIDDEN, placementSide: 'bottom' }),
    { type: 'SET_ANCHOR', anchor: { kind: COMPANION_ANCHOR_KINDS.SCENE_CREATED, sceneId: 'scene-new' }, autoExpandComposer: true },
  );
  assert.equal(createdState.phase, COMPANION_STATES.COMPOSER);
  assert.equal(createdState.lockedSide, null);
});

test('[业务] companion-anchor-dom & placement：大型 Section 整框采集与五向点击几何矩阵 → 精确落最近外缘且与内部画板零重叠', async () => {
  const { collectCompanionLiveObstacles, measureDomAnchor } = await loadBundledModule('src/agents/companion-anchor-dom.mjs', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const viewport = { left: 0, top: 0, width: 1440, height: 900 };
  const toolbarRect = { left: 1388, top: 120, width: 40, height: 420 };
  const bottomBarRect = { left: 0, top: 856, width: 1440, height: 44 };
  const sectionRect = { left: 120, top: 180, right: 1120, bottom: 720, width: 1000, height: 540 };
  const titleCapsuleRect = { left: 120, top: 144, right: 1120, bottom: 172, width: 1000, height: 28 };
  const phone1 = { left: 160, top: 220, right: 500, bottom: 680, width: 340, height: 460 };
  const phone2 = { left: 540, top: 220, right: 880, bottom: 680, width: 340, height: 460 };

  // 验证 DOM 采集拿到整个 [data-section] 容器外框，绝非顶部 .section-title-capsule，并将标题胶囊收集为避障矩形
  const prevDoc = globalThis.document;
  const prevCss = globalThis.CSS;
  let sectionAnchor;
  let liveObstacles;
  try {
    globalThis.CSS = { escape: v => String(v) };
    const titleNode = { getBoundingClientRect: () => titleCapsuleRect };
    const sectionNode = {
      getBoundingClientRect: () => sectionRect,
      querySelector: sel => (sel.includes('section-title-capsule') ? titleNode : null),
    };
    const boardNodes = [
      { getBoundingClientRect: () => phone1, closest: () => ({ dataset: { board: 'b-phone-1' } }) },
      { getBoundingClientRect: () => phone2, closest: () => ({ dataset: { board: 'b-phone-2' } }) },
    ];
    globalThis.document = {
      querySelector: sel => {
        if (sel === '[data-section="sec-main"]') return sectionNode;
        if (sel === '[data-section="sec-main"] .section-title-capsule') return titleNode;
        return null;
      },
      querySelectorAll: sel => {
        if (sel === '[data-board] .board-surface') return boardNodes;
        if (sel === '.section-title-capsule') return [titleNode];
        return [];
      },
    };
    sectionAnchor = measureDomAnchor({ currentSceneId: 'scene-1', selectedSection: 'sec-main' });
    liveObstacles = collectCompanionLiveObstacles(sectionAnchor, globalThis.document);
  } finally {
    globalThis.document = prevDoc;
    globalThis.CSS = prevCss;
  }

  assert.equal(sectionAnchor.kind, COMPANION_ANCHOR_KINDS.SECTION);
  assert.deepEqual(sectionAnchor.rect, sectionRect);
  assert.equal(sectionAnchor.titleRect, undefined);
  assert.equal(liveObstacles.filter(o => o.kind === 'neighbor-board').length, 2);
  assert.equal(liveObstacles.some(o => o.kind === 'section-actions'), false);

  const avoidSet = [sectionRect, phone1, phone2, toolbarRect, bottomBarRect];
  const placeSection = (point, extra = {}) => computeCompanionPlacement({
    anchor: sectionAnchor,
    viewport,
    phase: COMPANION_STATES.PILL,
    obstacles: liveObstacles,
    lastPointerPoint: point,
    toolbarRect,
    bottomBarRect,
    ...extra,
  });

  // 1) 点击 Section 右下角空白处 → 落在右外缘、Y 对齐鼠标、与内部两块手机画板零重叠
  const bottomRight = placeSection({ x: 1060, y: 650 });
  assert.equal(bottomRight.side, 'right');
  assert.equal(bottomRight.x, sectionRect.right + ANCHOR_GAP_PX);
  assert.equal(bottomRight.y + COMPANION_PILL_SIZE / 2, 650);
  assertZeroOverlap(bottomRight, avoidSet, 'section bottom-right');

  // 2) 点击 Section 左下角 → 落在左外缘、Y 对齐鼠标、零遮挡
  const bottomLeft = placeSection({ x: 150, y: 640 });
  assert.equal(bottomLeft.side, 'left');
  assert.equal(bottomLeft.x, sectionRect.left - ANCHOR_GAP_PX - COMPANION_PILL_SIZE);
  assert.equal(bottomLeft.y + COMPANION_PILL_SIZE / 2, 640);
  assertZeroOverlap(bottomLeft, avoidSet, 'section bottom-left');

  // 3) 点击 Section 左上角 → 落在左外缘、Y 对齐鼠标、零遮挡
  const topLeft = placeSection({ x: 150, y: 220 });
  assert.equal(topLeft.side, 'left');
  assert.equal(topLeft.x, sectionRect.left - ANCHOR_GAP_PX - COMPANION_PILL_SIZE);
  assert.equal(topLeft.y + COMPANION_PILL_SIZE / 2, 220);
  assertZeroOverlap(topLeft, avoidSet, 'section top-left');

  // 4) 点击 Section 底部中间 → 落在底外缘、X 对齐鼠标、零遮挡
  const bottomCenter = placeSection({ x: 620, y: 690 });
  assert.equal(bottomCenter.side, 'bottom');
  assert.equal(bottomCenter.y, sectionRect.bottom + ANCHOR_GAP_PX);
  assert.equal(bottomCenter.x + COMPANION_PILL_SIZE / 2, 620);
  assertZeroOverlap(bottomCenter, avoidSet, 'section bottom-center');

  // 5) 点击 Section 顶部中间 → 直接紧贴顶外缘 10px（允许盖住标题胶囊，不再额外上跳避让）
  const topCenter = placeSection({ x: 620, y: 196 });
  assert.equal(topCenter.side, 'top');
  assert.equal(topCenter.y, sectionRect.top - ANCHOR_GAP_PX - COMPANION_PILL_SIZE);
  assert.equal(topCenter.x + COMPANION_PILL_SIZE / 2, 620);
  assertZeroOverlap(topCenter, avoidSet, 'section top-center');

  // 6) Section 右侧有外部相邻画板或属性面板挡道 → 硬避障零重叠自动切到底外缘，绝不压任何画板
  const externalRightBoard = { left: 1140, top: 200, width: 220, height: 500, kind: 'neighbor-board', boardId: 'b-ext' };
  const blockedRight = placeSection({ x: 1060, y: 650 }, { obstacles: [...liveObstacles, externalRightBoard] });
  assert.equal(blockedRight.side, 'bottom');
  assertZeroOverlap(blockedRight, [...avoidSet, externalRightBoard], 'section right blocked by external board');
});

test('[业务] companion-placement：单画板/多画板/元素硬避障四向求解与 COMMENT_DRAFT 垂直居中对齐（y - 21）', () => {
  const viewport = { left: 0, top: 0, width: 1440, height: 900 };
  const toolbarRect = { left: 1388, top: 120, width: 40, height: 420 };
  const bottomBarRect = { left: 0, top: 856, width: 1440, height: 44 };
  const boardRect = { left: 500, top: 120, width: 390, height: 600, kind: 'active-board', boardId: 'b-active' };
  const boardActionsRect = { left: 896, top: 120, width: 36, height: 76, kind: 'board-actions', boardId: 'b-active' };
  const boardHeadingRect = { left: 500, top: 86, width: 390, height: 30, kind: 'board-heading', boardId: 'b-active' };
  const baseObstacles = [boardRect, boardActionsRect, boardHeadingRect];

  // 1) 单画板无指针 → 默认正下方外侧零遮挡
  const boardPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-active', rect: boardRect },
    viewport, phase: COMPANION_STATES.PILL, obstacles: baseObstacles, toolbarRect, bottomBarRect,
  });
  assert.equal(boardPos.side, 'bottom');
  assertZeroOverlap(boardPos, baseObstacles, 'single board default');
  assert.ok(boardPos.y >= boardRect.top + boardRect.height + ANCHOR_GAP_PX);

  // 2) 多画板（BOARDS）合并外框 → 随鼠标落点选最近外缘且不压任意一块画板
  const b1 = { left: 260, top: 140, width: 360, height: 540, kind: 'active-board', boardId: 'b1' };
  const b2 = { left: 660, top: 140, width: 360, height: 540, kind: 'active-board', boardId: 'b2' };
  const multiAnchor = {
    kind: COMPANION_ANCHOR_KINDS.BOARDS,
    boardId: 'b1',
    boardIds: ['b1', 'b2'],
    rect: { left: 260, top: 140, width: 760, height: 540 },
  };
  const multiRight = computeCompanionPlacement({
    anchor: multiAnchor, viewport, phase: COMPANION_STATES.PILL, obstacles: [b1, b2],
    lastPointerPoint: { x: 980, y: 400 }, toolbarRect, bottomBarRect,
  });
  assert.equal(multiRight.side, 'right');
  assert.equal(multiRight.x, 1020 + ANCHOR_GAP_PX);
  assertZeroOverlap(multiRight, [b1, b2], 'multi-board right');
  const multiLeft = computeCompanionPlacement({
    anchor: multiAnchor, viewport, phase: COMPANION_STATES.PILL, obstacles: [b1, b2],
    lastPointerPoint: { x: 300, y: 400 }, toolbarRect, bottomBarRect,
  });
  assert.equal(multiLeft.side, 'left');
  assert.equal(multiLeft.x, 260 - ANCHOR_GAP_PX - COMPANION_PILL_SIZE);
  assertZeroOverlap(multiLeft, [b1, b2], 'multi-board left');

  // 3) 左侧元素 & 右上近 (i) 按钮元素
  const leftElPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b-active', rect: { left: 520, top: 280, width: 80, height: 36 }, boardRect },
    viewport, phase: COMPANION_STATES.PILL, obstacles: baseObstacles,
    lastPointerPoint: { x: 540, y: 298 }, toolbarRect, bottomBarRect,
  });
  assert.equal(leftElPos.side, 'left');
  assertZeroOverlap(leftElPos, baseObstacles, 'left element');

  const rightTopElPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b-active', rect: { left: 790, top: 168, width: 80, height: 32 }, boardRect },
    viewport, phase: COMPANION_STATES.PILL, obstacles: baseObstacles,
    lastPointerPoint: { x: 830, y: 184 }, toolbarRect, bottomBarRect,
  });
  assert.equal(rightTopElPos.side, 'right');
  assert.ok(rightTopElPos.y >= boardActionsRect.top + boardActionsRect.height);
  assertZeroOverlap(rightTopElPos, baseObstacles, 'right-top element clears actions');

  // 4) 第 1 级硬避障零重叠：右侧相邻画板间距不足（压板）或打开 Inspector 时切到零重叠出口；间距充足时留在鼠标右侧
  const tightNeighbor = { left: 930, top: 120, width: 390, height: 600, kind: 'neighbor-board', boardId: 'b-tight' };
  const avoidTightNeighbor = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b-active', rect: { left: 780, top: 300, width: 90, height: 36 }, boardRect },
    viewport, phase: COMPANION_STATES.PILL, obstacles: [...baseObstacles, tightNeighbor],
    lastPointerPoint: { x: 820, y: 318 }, toolbarRect, bottomBarRect,
  });
  assert.equal(avoidTightNeighbor.side, 'left');
  assertZeroOverlap(avoidTightNeighbor, [...baseObstacles, tightNeighbor], 'avoid tight neighbor board');

  const clearNeighbor = { left: 960, top: 120, width: 390, height: 600, kind: 'neighbor-board', boardId: 'b-clear' };
  const fitRightBeforeNeighbor = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b-active', rect: { left: 780, top: 300, width: 90, height: 36 }, boardRect },
    viewport, phase: COMPANION_STATES.PILL, obstacles: [...baseObstacles, clearNeighbor],
    lastPointerPoint: { x: 820, y: 318 }, toolbarRect, bottomBarRect,
  });
  assert.equal(fitRightBeforeNeighbor.side, 'right');
  assertZeroOverlap(fitRightBeforeNeighbor, [...baseObstacles, clearNeighbor], 'fit right before spaced neighbor');

  const openInspectorRect = { left: 900, top: 60, width: 320, height: 780 };
  const avoidInspector = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b-active', rect: { left: 780, top: 300, width: 90, height: 36 }, boardRect },
    viewport, phase: COMPANION_STATES.PILL, obstacles: baseObstacles, inspectorRect: openInspectorRect,
    lastPointerPoint: { x: 820, y: 318 }, toolbarRect, bottomBarRect,
  });
  assert.equal(avoidInspector.side, 'left');
  assertZeroOverlap(avoidInspector, [...baseObstacles, openInspectorRect], 'avoid inspector');

  // 5) 28px 防微动滞回 & 四周被相邻画板围满时元素兜底绝不压元素本体
  const hysteresisHold = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b-active', rect: { left: 655, top: 320, width: 80, height: 36 }, boardRect },
    viewport, phase: COMPANION_STATES.PILL, obstacles: baseObstacles,
    lastPointerPoint: { x: 702, y: 338 }, prevPlacement: { side: 'left' }, toolbarRect, bottomBarRect,
  });
  assert.equal(hysteresisHold.side, 'left');

  const activeEl = { left: 600, top: 360, width: 120, height: 40 };
  const crowdedPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b-active', rect: activeEl, boardRect },
    viewport, phase: COMPANION_STATES.PILL,
    obstacles: [
      ...baseObstacles,
      { left: 80, top: 120, width: 410, height: 600, kind: 'neighbor-board' },
      { left: 900, top: 120, width: 410, height: 600, kind: 'neighbor-board' },
    ],
    toolbarRect, bottomBarRect,
  });
  assert.ok(crowdedPos.side === 'top' || crowdedPos.side === 'bottom');
  assert.equal(overlapsRect(crowdedPos, activeEl), false);

  // 6) 无 STANDBY 待机位；COMMENT_DRAFT 使用 44px 单行视觉高度严格居中对齐 anchor.point.y - 22
  assert.equal('STANDBY' in COMPANION_ANCHOR_KINDS, false);
  assert.equal(computeCompanionPlacement({ anchor: null, viewport, toolbarRect, bottomBarRect }), null);
  const commentDraftPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT, draftId: 'c-1', boardId: 'b-1', point: { x: 640, y: 360 } },
    viewport, phase: COMPANION_STATES.COMPOSER, obstacles: baseObstacles, toolbarRect, bottomBarRect,
  });
  assert.equal(commentDraftPos.side, 'right');
  assert.equal(commentDraftPos.height, 44);
  assert.equal(commentDraftPos.x, 640 + COMMENT_PIN_SIZE / 2 + COMMENT_PIN_GAP_PX);
  assert.equal(commentDraftPos.y, 360 - 22);

  const nearRightDraft = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT, draftId: 'c-2', boardId: 'b-1', point: { x: 1260, y: 360 } },
    viewport, phase: COMPANION_STATES.COMPOSER, obstacles: baseObstacles, toolbarRect, bottomBarRect,
  });
  assert.equal(nearRightDraft.side, 'left');
  assert.equal(nearRightDraft.x, 1260 - COMMENT_PIN_SIZE / 2 - COMMENT_PIN_GAP_PX - COMPANION_COMPOSER_WIDTH);
  assert.equal(nearRightDraft.y, 360 - 22);

  // 7) 展开阶段 lockedSide 锁死绝不跳边
  const lockedCard = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: boardRect },
    viewport, phase: COMPANION_STATES.SESSION_CARD, obstacles: baseObstacles,
    lockedSide: 'left', toolbarRect, bottomBarRect,
  });
  assert.equal(lockedCard.side, 'left');
});

test('[业务] companion-entry-model：pointermove 不改写落点、内部跨区不误 leave、画板上方净空与悬停锁边', () => {
  const canvasTarget = { closest: () => null };
  const portalTarget = { closest: sel => (sel.includes('companion-entry-portal') ? {} : null) };
  const menuTarget = { closest: sel => (sel.includes('companion-agent-popover') ? {} : null) };
  const slashTarget = { closest: sel => (sel.includes('slash-command-menu') ? {} : null) };

  assert.equal(shouldRecordCompanionPointerEvent({ type: 'pointermove', clientX: 572, clientY: 41, target: canvasTarget }), false);
  assert.equal(shouldRecordCompanionPointerEvent({ type: 'mousemove', clientX: 572, clientY: 41, target: canvasTarget }), false);
  assert.equal(shouldRecordCompanionPointerEvent({ type: 'pointerdown', clientX: 268, clientY: 12, target: portalTarget }), false);
  assert.equal(shouldRecordCompanionPointerEvent({ type: 'click', clientX: 268, clientY: 12, target: menuTarget }), false);
  assert.equal(shouldRecordCompanionPointerEvent({ type: 'click', clientX: 268, clientY: 12, target: slashTarget }), false);
  assert.equal(shouldRecordCompanionPointerEvent({ type: 'pointerdown', clientX: 460, clientY: 320, target: canvasTarget }), true);
  assert.equal(shouldRecordCompanionPointerEvent({ type: 'click', clientX: 460, clientY: 320, target: canvasTarget }), true);

  const viewport = { left: 0, top: 0, width: 1280, height: 720 };
  const bottomBarRect = { left: 0, top: 676, width: 1280, height: 44 };
  const toolbarRect = { left: 1228, top: 120, width: 40, height: 360 };
  const boardRect = { left: 80, top: 120, width: 320, height: 520, kind: 'active-board' };
  const neighborRightBoard = { left: 420, top: 120, width: 320, height: 520, kind: 'neighbor-board' };
  const obstacles = [boardRect, neighborRightBoard, { left: 80, top: 86, width: 320, height: 30, kind: 'board-heading' }];

  let recordedPointer = null;
  const dispatchPointer = ev => { if (shouldRecordCompanionPointerEvent(ev)) recordedPointer = { x: ev.clientX, y: ev.clientY }; };
  dispatchPointer({ type: 'pointerdown', clientX: 140, clientY: 360, target: canvasTarget });
  const beforeHoverMove = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: boardRect },
    viewport, phase: COMPANION_STATES.PILL, obstacles, lastPointerPoint: recordedPointer, toolbarRect, bottomBarRect,
  });
  dispatchPointer({ type: 'pointermove', clientX: 380, clientY: 100, target: canvasTarget });
  const afterHoverMove = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: boardRect },
    viewport, phase: COMPANION_STATES.HOVER_ARMING, obstacles, lastPointerPoint: recordedPointer, prevPlacement: beforeHoverMove, toolbarRect, bottomBarRect,
  });
  assert.deepEqual({ x: afterHoverMove.x, y: afterHoverMove.y, side: afterHoverMove.side }, { x: beforeHoverMove.x, y: beforeHoverMove.y, side: beforeHoverMove.side });
  assert.equal(beforeHoverMove.side, 'left');
  assert.equal(boardRect.left - (beforeHoverMove.x + COMPANION_PILL_SIZE), ANCHOR_GAP_PX);

  const expandedComposer = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: boardRect },
    viewport, phase: COMPANION_STATES.COMPOSER, obstacles, lastPointerPoint: recordedPointer, lockedSide: beforeHoverMove.side, toolbarRect, bottomBarRect,
  });
  assert.equal(expandedComposer.side, 'left');
  assert.equal(expandedComposer.width, COMPANION_COMPOSER_WIDTH);
  assert.ok(expandedComposer.x >= 12 && expandedComposer.x + expandedComposer.width <= toolbarRect.left - 12);

  // 内部跨区不误 leave & hover-leaving 打开子菜单拉回 composer
  assert.equal(isCompanionPointerInside({ closest: sel => (sel.includes('companion-hover-bridge') ? {} : null) }, null), true);
  assert.equal(isCompanionPointerInside(menuTarget, null), true);
  assert.equal(isCompanionPointerInside({ closest: () => null, querySelector: sel => (sel.includes('companion-agent-popover') ? {} : null) }, null), true);
  assert.equal(isCompanionPointerInside(canvasTarget, null), false);

  const recovered = reduceCompanionEntry(
    createCompanionEntryState({ phase: COMPANION_STATES.HOVER_LEAVING, returnPhase: COMPANION_STATES.COMPOSER, anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: boardRect } }),
    { type: 'SET_DIRTY', patch: { hasOpenSubmenu: true } },
  );
  assert.equal(recovered.phase, COMPANION_STATES.COMPOSER);

  // 画板上方允许直接盖住 board-heading，紧贴画板上缘 10px 落位不额外跳开
  const topBoardRect = { left: 420, top: 200, width: 390, height: 480, kind: 'active-board' };
  const topHeadingRect = { left: 420, top: 164, width: 390, height: 36, kind: 'board-heading' };
  const topPill = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: topBoardRect },
    viewport: { left: 0, top: 0, width: 1280, height: 820 },
    phase: COMPANION_STATES.PILL, obstacles: [topBoardRect, topHeadingRect],
    lastPointerPoint: { x: 615, y: 205 }, toolbarRect, bottomBarRect: { left: 0, top: 776, width: 1280, height: 44 },
  });
  assert.equal(topPill.side, 'top');
  assert.equal(topPill.y, topBoardRect.top - ANCHOR_GAP_PX - COMPANION_PILL_SIZE);

  const topComposer = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, rect: topBoardRect },
    viewport: { left: 0, top: 0, width: 1280, height: 820 },
    phase: COMPANION_STATES.COMPOSER, obstacles: [topBoardRect, topHeadingRect],
    lockedSide: 'top', toolbarRect, bottomBarRect: { left: 0, top: 776, width: 1280, height: 44 },
  });
  assert.equal(topComposer.side, 'top');
  assert.equal(topComposer.height, COMPANION_COMPOSER_HEIGHT);
  assert.equal(topComposer.y, topBoardRect.top - ANCHOR_GAP_PX - topComposer.height);
});

test('[业务] companion-placement：6000px 长画板元素不甩飞、满屏画板元素退回上下 10px、锁边不跳侧与头像钉 hoverBridge', () => {
  const viewport = { left: 0, top: 0, width: 1280, height: 760 };
  const toolbarRect = { left: 1228, top: 120, width: 40, height: 360 };
  const bottomBarRect = { left: 0, top: 716, width: 1280, height: 44 };

  // 1) 6000px 长画板：紧贴左外缘且 Y 严格对齐元素中心
  const tallBoard = { left: 320, top: -1800, width: 520, height: 6000, kind: 'active-board', boardId: 'b-tall' };
  const midEl = { left: 360, top: 350, width: 140, height: 40 };
  const tallPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b-tall', rect: midEl, boardRect: tallBoard },
    viewport, phase: COMPANION_STATES.PILL, obstacles: [tallBoard],
    lastPointerPoint: { x: 400, y: 370 }, toolbarRect, bottomBarRect,
  });
  assert.equal(tallPos.side, 'left');
  assert.equal(tallPos.x, tallBoard.left - ANCHOR_GAP_PX - COMPANION_PILL_SIZE);
  assert.ok(Math.abs((tallPos.y + COMPANION_PILL_SIZE / 2) - (midEl.top + midEl.height / 2)) <= 1);
  assertZeroOverlap(tallPos, [tallBoard, midEl], '6000px tall board element');

  // 2) 左侧仅剩 80px 空白 + 右侧检查器：PILL 态贴左侧 12px，悬停展开 strictly lockedSide='left'
  const narrowLeftBoard = { left: 92, top: 80, width: 760, height: 600, kind: 'active-board', boardId: 'b-wide' };
  const inspectorRect = { left: 860, top: 60, width: 360, height: 650 };
  const elAnchor = { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b-wide', rect: { left: 140, top: 320, width: 120, height: 36 }, boardRect: narrowLeftBoard };
  const leftEdgePill = computeCompanionPlacement({
    anchor: elAnchor, viewport, phase: COMPANION_STATES.PILL, obstacles: [narrowLeftBoard],
    inspectorRect, lastPointerPoint: { x: 180, y: 338 }, toolbarRect, bottomBarRect,
  });
  assert.equal(leftEdgePill.side, 'left');
  assert.equal(leftEdgePill.x, narrowLeftBoard.left - ANCHOR_GAP_PX - COMPANION_PILL_SIZE);

  const lockedExpand = computeCompanionPlacement({
    anchor: elAnchor, viewport, phase: COMPANION_STATES.COMPOSER, obstacles: [narrowLeftBoard],
    inspectorRect, lastPointerPoint: { x: 180, y: 338 }, lockedSide: leftEdgePill.side, toolbarRect, bottomBarRect,
  });
  assert.equal(lockedExpand.side, 'left');
  assert.ok(lockedExpand.x + lockedExpand.width <= inspectorRect.left - 12);

  // 3) 满屏画板左右放不下：退回紧贴 elementRect 上/下方 10px 且不压元素本身
  const fullWidthBoard = { left: -60, top: -400, width: 1400, height: 4000, kind: 'active-board', boardId: 'b-full' };
  const targetEl = { left: 480, top: 340, width: 160, height: 44 };
  const nearElPos = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b-full', rect: targetEl, boardRect: fullWidthBoard },
    viewport, phase: COMPANION_STATES.PILL, obstacles: [fullWidthBoard],
    lastPointerPoint: { x: 560, y: 360 }, toolbarRect, bottomBarRect,
  });
  assert.ok(nearElPos.side === 'top' || nearElPos.side === 'bottom');
  assert.equal(overlapsRect(nearElPos, targetEl), false);
  const elGap = nearElPos.side === 'top'
    ? targetEl.top - (nearElPos.y + COMPANION_PILL_SIZE)
    : nearElPos.y - (targetEl.top + targetEl.height);
  assert.equal(elGap, ELEMENT_FALLBACK_GAP_PX);

  // 4) needsAgentPick 判断 & PIN 独立交由 computePinPopoverPlacement 紧贴 8px 求解（旧 computeCompanionPlacement 不再处理 PIN）
  assert.equal(shouldPromptAgentPickOnSubmit({ targetAgent: null, agents: [{ agentId: 'a1', canWake: true }], launchState: { available: false } }), true);
  assert.equal(shouldPromptAgentPickOnSubmit({ targetAgent: null, agents: [], launchState: { available: true } }), true);
  assert.equal(shouldPromptAgentPickOnSubmit({ targetAgent: { agentId: 'a1' }, agents: [{ agentId: 'a1', canWake: true }], launchState: { available: true } }), false);
  assert.equal(shouldPromptAgentPickOnSubmit({ targetAgent: null, agents: [{ agentId: 'a2', canWake: false }], launchState: { available: false } }), false);
  assert.equal(PIN_HOVER_SUPPRESS_RADIUS_PX, 48);

  const pinPt = { x: 420, y: 420 };
  const safe = computeCompanionSafeViewport({ viewport, toolbarRect, bottomBarRect });
  assert.equal(computeCompanionPlacement({ anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, point: pinPt }, viewport, phase: COMPANION_STATES.SESSION_CARD, toolbarRect, bottomBarRect }), null);

  // 5) 独立气泡浮层求解：默认居中向上（top）紧贴 8px + 64×16 悬停桥，上方空间不足翻 bottom，极端扁平视口兜底 right/left
  const pinMid = { x: 600, y: 420 };
  const pinTop = computePinPopoverPlacement({ pinScreenPoint: pinMid, pinSize: 34, viewport, safe, phase: COMPANION_STATES.COMPOSER });
  assert.equal(pinTop.side, 'top');
  assert.equal(pinTop.anchorEdge, 'bottom');
  assert.equal(viewport.height - pinTop.bottom, pinMid.y - 17 - 8);
  assert.equal(pinTop.hoverBridge.width, 64);
  assert.equal(pinTop.hoverBridge.height, 16);
  assert.ok(pinMid.x >= pinTop.hoverBridge.left && pinMid.x <= pinTop.hoverBridge.right);

  const pinNearTop = { x: 600, y: 72 };
  const pinBottom = computePinPopoverPlacement({ pinScreenPoint: pinNearTop, pinSize: 34, viewport, safe, phase: COMPANION_STATES.COMPOSER });
  assert.equal(pinBottom.side, 'bottom');
  assert.equal(pinBottom.anchorEdge, 'top');
  assert.equal(pinBottom.top, pinNearTop.y + 17 + 8);
  assert.ok(pinNearTop.y + 17 >= pinBottom.hoverBridge.top && pinNearTop.y + 17 <= pinBottom.hoverBridge.bottom);

  const shortVp = { left: 0, top: 0, width: 1280, height: 340 };
  const shortSafe = computeCompanionSafeViewport({ viewport: shortVp });
  assert.equal(computePinPopoverPlacement({ pinScreenPoint: { x: 400, y: 170 }, pinSize: 34, viewport: shortVp, safe: shortSafe, phase: COMPANION_STATES.SESSION_CARD }).side, 'right');
  assert.equal(computePinPopoverPlacement({ pinScreenPoint: { x: 980, y: 170 }, pinSize: 34, viewport: shortVp, safe: shortSafe, phase: COMPANION_STATES.SESSION_CARD }).side, 'left');
});

test('[业务] companion-placement：空场景左侧菜单停靠与画布空白区就近落位 → 不误落画布正中', () => {
  const viewport = { left: 0, top: 0, width: 1280, height: 760 };
  const leftPanelRect = { left: 12, top: 48, width: 220, height: 640 };
  const toolbarRect = { left: 1228, top: 120, width: 40, height: 360 };
  const bottomBarRect = { left: 0, top: 716, width: 1280, height: 44 };
  const sceneNavItemRect = { left: 20, top: 196, width: 204, height: 32 };

  // 1) 左侧菜单点击空场景 → 停靠 leftPanel.right + gap，Y 对齐场景行中心
  const leftDockPill = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-empty', sceneNavItemRect },
    viewport, phase: COMPANION_STATES.PILL, leftPanelRect, toolbarRect, bottomBarRect,
    lastPointerPoint: { x: 110, y: 212 },
  });
  assert.equal(leftDockPill.side, 'right');
  assert.equal(leftDockPill.growOrigin, 'left center');
  assert.equal(leftDockPill.x, leftPanelRect.left + leftPanelRect.width + ANCHOR_GAP_PX);
  assert.equal(leftDockPill.y, Math.round(sceneNavItemRect.top + sceneNavItemRect.height / 2 - COMPANION_PILL_SIZE / 2));

  // 2) 新建场景自动展开 Composer → 同样停靠左栏右缘（42px 单行高度垂直居中）
  const createdComposer = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.SCENE_CREATED, sceneId: 'scene-new', sceneNavItemRect },
    viewport, phase: COMPANION_STATES.COMPOSER, leftPanelRect, toolbarRect, bottomBarRect, lastPointerPoint: null,
  });
  assert.equal(createdComposer.side, 'right');
  assert.equal(createdComposer.x, leftPanelRect.left + leftPanelRect.width + ANCHOR_GAP_PX);
  assert.equal(createdComposer.y, Math.round(sceneNavItemRect.top + sceneNavItemRect.height / 2 - COMPANION_COMPOSER_HEIGHT / 2));

  // 3) 左侧菜单点击但无场景行矩形 → 回退对齐鼠标 Y
  const leftDockPointerY = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-scroll' },
    viewport, phase: COMPANION_STATES.PILL, leftPanelRect, toolbarRect, bottomBarRect,
    lastPointerPoint: { x: 160, y: 420 },
  });
  assert.equal(leftDockPointerY.side, 'right');
  assert.equal(leftDockPointerY.x, leftPanelRect.left + leftPanelRect.width + ANCHOR_GAP_PX);
  assert.equal(leftDockPointerY.y, 420 - COMPANION_PILL_SIZE / 2);

  // 4) 画布空白区点击 → 就近落位，按四周剩余空间选最宽松方向
  const canvasRight = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-empty', sceneNavItemRect },
    viewport, phase: COMPANION_STATES.PILL, leftPanelRect, toolbarRect, bottomBarRect,
    lastPointerPoint: { x: 520, y: 460 },
  });
  assert.equal(canvasRight.side, 'right');
  assert.equal(canvasRight.x, 520 + ANCHOR_GAP_PX);
  assert.equal(canvasRight.y, 460 - COMPANION_PILL_SIZE / 2);

  const canvasNearRight = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-empty', sceneNavItemRect },
    viewport, phase: COMPANION_STATES.COMPOSER, leftPanelRect, toolbarRect, bottomBarRect,
    lastPointerPoint: { x: 1120, y: 380 },
  });
  assert.equal(canvasNearRight.side, 'left');
  assert.equal(canvasNearRight.x, 1120 - ANCHOR_GAP_PX - COMPANION_COMPOSER_WIDTH);

  const narrowVp = { left: 0, top: 0, width: 420, height: 600 };
  const narrowBottom = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-narrow' },
    viewport: narrowVp, phase: COMPANION_STATES.COMPOSER, lastPointerPoint: { x: 210, y: 180 },
  });
  assert.equal(narrowBottom.side, 'bottom');
  assert.equal(narrowBottom.y, 180 + ANCHOR_GAP_PX);

  const narrowTop = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-narrow' },
    viewport: narrowVp, phase: COMPANION_STATES.COMPOSER, lastPointerPoint: { x: 210, y: 560 },
  });
  assert.equal(narrowTop.side, 'top');
  assert.equal(narrowTop.y, 560 - ANCHOR_GAP_PX - COMPANION_COMPOSER_HEIGHT);

  // 5) 无左栏也无点击落点 → 安全区居中偏上兜底
  const centerFallback = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-bare' },
    viewport, phase: COMPANION_STATES.PILL, toolbarRect, bottomBarRect, lastPointerPoint: null,
  });
  assert.equal(centerFallback.side, 'center');
  assert.equal(centerFallback.expandDir, 'right');
  assert.equal(centerFallback.growOrigin, 'left center');
});

test('[业务] companion-entry-model：弹簧入场动效（毛玻璃首帧 opacity:1 直出）、短距直线滑移（≤220px）与超距/跨板串行隐现', () => {
  const rightMotion = resolveCompanionEntryMotion({ side: 'right', reduced: false });
  assert.deepEqual(rightMotion.initial, { opacity: 1, scale: 0.88, x: -6, y: 0 });
  assert.deepEqual(rightMotion.animate, { opacity: 1, scale: 1, x: 0, y: 0 });
  assert.deepEqual(rightMotion.exit, { opacity: 0, scale: 0.9, x: 0, y: 0, transition: { duration: 0.075, ease: [0.4, 0, 1, 1] } });
  assert.deepEqual(rightMotion.transition, COMPANION_ENTRY_SPRING);
  assert.equal(rightMotion.transition.type, 'spring');
  assert.equal(rightMotion.transition.stiffness, 460);
  assert.equal(rightMotion.transition.damping, 28);
  assert.equal(rightMotion.transition.mass, 0.7);

  assert.deepEqual(resolveCompanionEntryMotion({ side: 'left', reduced: false }).initial, { opacity: 1, scale: 0.88, x: 6, y: 0 });
  assert.deepEqual(resolveCompanionEntryMotion({ side: 'bottom', reduced: false }).initial, { opacity: 1, scale: 0.88, x: 0, y: -6 });
  assert.deepEqual(resolveCompanionEntryMotion({ side: 'top', reduced: false }).initial, { opacity: 1, scale: 0.88, x: 0, y: 6 });
  assert.deepEqual(resolveCompanionEntryMotion({ side: 'center', reduced: false }).initial, { opacity: 1, scale: 0.88, x: 0, y: 0 });

  const reducedMotion = resolveCompanionEntryMotion({ side: 'right', reduced: true });
  assert.deepEqual(reducedMotion.initial, { opacity: 1, scale: 1, x: 0, y: 0 });
  assert.deepEqual(reducedMotion.animate, { opacity: 1, scale: 1, x: 0, y: 0 });
  assert.deepEqual(reducedMotion.exit, { opacity: 0, scale: 1, x: 0, y: 0, transition: { duration: 0.05, ease: COMPANION_ENTRY_EASE_OUT } });
  assert.equal(reducedMotion.transition.duration, 0.06);
  assert.deepEqual(reducedMotion.transition.ease, COMPANION_ENTRY_EASE_OUT);

  // 同目标在 PILL / HOVER_ARMING / COMPOSER / SESSION_CARD / HOVER_LEAVING 之间展开收缩（含 side=left 280px 坐标跳变）绝不重播
  assert.equal(COMPANION_ENTRY_JUMP_THRESHOLD_PX, 220);
  for (const [prev, next] of [
    [{ visible: true, targetKey: 'board:b1', stage: 'pill', x: 348, y: 200 }, { visible: true, targetKey: 'board:b1', stage: 'composer', x: 68, y: 200 }],
    [{ visible: true, targetKey: 'board:b1', stage: 'composer', x: 68, y: 200 }, { visible: true, targetKey: 'board:b1', stage: 'session-card', x: 12, y: 200 }],
    [{ visible: true, targetKey: 'board:b1', stage: 'session-card', x: 12, y: 200 }, { visible: true, targetKey: 'board:b1', stage: 'pill', x: 348, y: 200 }],
    [{ visible: true, targetKey: 'board:b1', stage: 'composer', x: 68, y: 200 }, { visible: true, targetKey: 'board:b1', stage: 'pill', x: 348, y: 200 }],
    [{ visible: true, targetKey: 'board:b1', phase: COMPANION_STATES.HOVER_ARMING, x: 348, y: 200 }, { visible: true, targetKey: 'board:b1', phase: COMPANION_STATES.COMPOSER, x: 68, y: 200 }],
    [{ visible: true, targetKey: 'board:b1', phase: COMPANION_STATES.HOVER_LEAVING, x: 68, y: 200 }, { visible: true, targetKey: 'board:b1', phase: COMPANION_STATES.PILL, x: 348, y: 200 }],
    [{ visible: true, targetKey: 'board:b1', stage: 'composer', x: 68, y: 200 }, { visible: true, targetKey: 'board:b1', stage: 'composer', x: 180, y: 200 }],
  ]) {
    assert.equal(shouldReplayCompanionEntry({ prev, next }), false);
  }

  // 远距离（> 220px）或展开胶囊跨目标切换 → 返回 true（走 mode="wait" 原位快速消失后新落点弹入，绝不横飞或留残影）
  assert.equal(shouldReplayCompanionEntry({ prev: { visible: true, targetKey: 'empty:s1', stage: 'pill', x: 244, y: 200 }, next: { visible: true, targetKey: 'empty:s1', stage: 'pill', x: 620, y: 340 } }), true);
  assert.equal(shouldReplayCompanionEntry({ prev: { visible: true, targetKey: 'board:b1', stage: 'pill', x: 244, y: 200 }, next: { visible: true, targetKey: 'board:b2', stage: 'pill', x: 560, y: 200 } }), true);
  assert.equal(shouldReplayCompanionEntry({ prev: { visible: true, targetKey: 'board:b1', stage: 'composer', x: 915, y: 300 }, next: { visible: true, targetKey: 'board:b2', stage: 'pill', x: 1007, y: 260 } }), true);
  // 近距离（≤ 220px，含相邻画板缝隙切换）→ 返回 false（保持单实例沿最短直线平滑滑移，零残影）
  assert.equal(shouldReplayCompanionEntry({ prev: { visible: true, targetKey: 'board:b1', stage: 'pill', x: 915, y: 300 }, next: { visible: true, targetKey: 'board:b2', stage: 'pill', x: 1007, y: 260 } }), false);
  assert.equal(shouldReplayCompanionEntry({ prev: { visible: true, targetKey: 'board:b1', stage: 'pill', x: 244, y: 200 }, next: { visible: true, targetKey: 'board:b1', stage: 'pill', x: 260, y: 210 } }), false);
  // 未锁脏的展开胶囊切到另一画板 → 同步回归 PILL，不把旧胶囊带到新画板
  const expandedOnB1 = createCompanionEntryState({ phase: COMPANION_STATES.COMPOSER, anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b1' } });
  assert.equal(reduceCompanionEntry(expandedOnB1, { type: 'SET_ANCHOR', anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b2' } }).phase, COMPANION_STATES.PILL);
});

test('[业务] companion-placement（#130J）：安全视口拖拽边界约束与释放停驻位置自然向外展开', () => {
  const viewport = { left: 0, top: 0, width: 1280, height: 760 };
  const leftPanelRect = { left: 12, top: 48, width: 220, height: 640 };
  const toolbarRect = { left: 1228, top: 120, width: 40, height: 360 };
  const bottomBarRect = { left: 0, top: 716, width: 1280, height: 44 };
  const safe = computeCompanionSafeViewport({ viewport, leftPanelRect, toolbarRect, bottomBarRect });
  assert.equal(safe.left, 244);
  assert.equal(safe.right, 1216);
  assert.equal(safe.top, 12);
  assert.equal(safe.bottom, 704);

  // 拖拽约束严格限制在安全视口内，严禁拖出屏幕外
  const constraints = computePillDragConstraints({ pillX: 500, pillY: 300, safe });
  assert.equal(500 + constraints.left, safe.left);
  assert.equal(500 + constraints.right + COMPANION_PILL_SIZE, safe.right);
  assert.equal(300 + constraints.top, safe.top);
  assert.equal(300 + constraints.bottom + COMPANION_PILL_SIZE, safe.bottom);

  // 释放停驻在左侧区：悬停/点击展开胶囊自然向右展开
  const leftRest = computeDraggedCompanionPlacement({ draggedPos: { x: 280, y: 260 }, safe, phase: COMPANION_STATES.PILL });
  assert.equal(leftRest.x, 280);
  assert.equal(leftRest.y, 260);
  assert.equal(leftRest.width, COMPANION_PILL_SIZE);
  assert.equal(leftRest.side, 'right');

  const expandRight = computeDraggedCompanionPlacement({ draggedPos: { x: 280, y: 260 }, safe, phase: COMPANION_STATES.COMPOSER });
  assert.equal(expandRight.side, 'right');
  assert.equal(expandRight.x, 280);
  assert.equal(expandRight.width, COMPANION_COMPOSER_WIDTH);

  // 释放停驻靠近右缘：展开胶囊自然向左展开且右缘对齐悬浮球右缘
  const rightDragPos = { x: 1120, y: 260 };
  const expandLeft = computeDraggedCompanionPlacement({ draggedPos: rightDragPos, safe, phase: COMPANION_STATES.COMPOSER });
  assert.equal(expandLeft.side, 'left');
  assert.equal(expandLeft.x + expandLeft.width, rightDragPos.x + COMPANION_PILL_SIZE);

  // 释放停驻靠近底缘：展开会话卡自然向上展开，不出安全底边
  const bottomDragPos = { x: 400, y: 650 };
  const expandUpCard = computeDraggedCompanionPlacement({ draggedPos: bottomDragPos, safe, phase: COMPANION_STATES.SESSION_CARD });
  assert.ok(expandUpCard.growOrigin.endsWith('bottom'));
  assert.ok(expandUpCard.y >= safe.top && expandUpCard.y + expandUpCard.height <= safe.bottom);

  // 越界坐标自动钳位回安全视口内
  const clamped = computeDraggedCompanionPlacement({ draggedPos: { x: -100, y: 9999 }, safe, phase: COMPANION_STATES.PILL });
  assert.equal(clamped.x, safe.left);
  assert.equal(clamped.y, safe.bottom - COMPANION_PILL_SIZE);
});

test('[业务] companion-placement（#130L）：容器选中态行为落点优先空白区落位，碰壁再走四向正交外缘避让', () => {
  const viewport = { left: 0, top: 0, width: 1440, height: 900 };
  const leftPanelRect = { left: 16, top: 72, width: 240, height: 760 };
  const toolbarRect = { left: 1388, top: 120, width: 40, height: 420 };
  const bottomBarRect = { left: 0, top: 856, width: 1440, height: 44 };
  const boardRect = { left: 280, top: 160, width: 320, height: 520, kind: 'active-board', boardId: 'b-left' };
  const boardActionsRect = { left: 606, top: 160, width: 36, height: 76, kind: 'board-actions', boardId: 'b-left' };
  const obstacles = [boardRect, boardActionsRect];
  const allAvoid = [...obstacles, leftPanelRect, toolbarRect, bottomBarRect];
  const boardAnchor = { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-left', rect: boardRect };
  const place = (anchor, point, extra = {}) => computeCompanionPlacement({
    anchor, viewport, phase: COMPANION_STATES.PILL, obstacles, lastPointerPoint: point, leftPanelRect, toolbarRect, bottomBarRect, ...extra,
  });

  // 1) 右侧大空白区零遮挡 → 直接停在落点附近（绝不拽回画板右缘 612），原位展开 368×48 保持 lockedSide
  const blankRightPill = place(boardAnchor, { x: 820, y: 420 });
  assert.equal(blankRightPill.side, 'right');
  assert.equal(blankRightPill.x, 820 + ANCHOR_GAP_PX);
  assert.equal(blankRightPill.y, 420 - COMPANION_PILL_SIZE / 2);
  assertZeroOverlap(blankRightPill, allAvoid, 'board blank-right pill');

  const blankRightComposer = place(boardAnchor, { x: 820, y: 420 }, { phase: COMPANION_STATES.COMPOSER, lockedSide: blankRightPill.side });
  assert.deepEqual({ side: blankRightComposer.side, x: blankRightComposer.x, y: blankRightComposer.y, w: blankRightComposer.width, h: blankRightComposer.height },
    { side: 'right', x: blankRightPill.x, y: blankRightPill.y, w: 368, h: 44 });
  assertZeroOverlap(blankRightComposer, allAvoid, 'board blank-right composer');

  // 2) 靠右工具栏空白区自动选 left；窄竖条按上下空间选 bottom / top
  const blankLeftPill = place(boardAnchor, { x: 1260, y: 420 });
  assert.equal(blankLeftPill.side, 'left');
  assert.equal(blankLeftPill.x, 1260 - ANCHOR_GAP_PX - COMPANION_PILL_SIZE);
  assertZeroOverlap(blankLeftPill, allAvoid, 'board near-right blank');

  const narrowVp = { left: 0, top: 0, width: 420, height: 820 };
  const smallBoard = { left: 20, top: 360, width: 120, height: 100, kind: 'active-board', boardId: 'b-sm' };
  const smallAnchor = { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-sm', rect: smallBoard };
  assertZeroOverlap(computeCompanionPlacement({ anchor: smallAnchor, viewport: narrowVp, obstacles: [smallBoard], lastPointerPoint: { x: 210, y: 120 } }), [smallBoard], 'narrow top');
  assertZeroOverlap(computeCompanionPlacement({ anchor: smallAnchor, viewport: narrowVp, obstacles: [smallBoard], lastPointerPoint: { x: 210, y: 740 } }), [smallBoard], 'narrow bottom');

  // 3) SECTION / BOARDS 外部空白落点同样就近停驻
  const sectionRect = { left: 280, top: 180, width: 420, height: 480 };
  const sectionBlank = place({ kind: COMPANION_ANCHOR_KINDS.SECTION, sectionId: 'sec-1', rect: sectionRect }, { x: 960, y: 380 }, { obstacles: [boardRect] });
  assert.ok(Math.abs(sectionBlank.x - 960) <= ANCHOR_GAP_PX + COMPANION_PILL_SIZE);
  assertZeroOverlap(sectionBlank, [sectionRect, boardRect, leftPanelRect, toolbarRect, bottomBarRect], 'section blank');
  const boardsBlank = place({ kind: COMPANION_ANCHOR_KINDS.BOARDS, boardId: 'b-left', boardIds: ['b-left', 'b-2'], rect: sectionRect }, { x: 920, y: 360 }, { obstacles: [boardRect] });
  assert.ok(Math.abs(boardsBlank.x - 920) <= ANCHOR_GAP_PX + COMPANION_PILL_SIZE);
  assertZeroOverlap(boardsBlank, [sectionRect, boardRect, leftPanelRect, toolbarRect, bottomBarRect], 'boards blank');

  // 4) 碰壁回退（画板内 / 操作栏 / 左栏 / 狭缝）→ 退回四向正交外缘零重叠
  const hitBoard = place(boardAnchor, { x: 560, y: 420 });
  assert.equal(hitBoard.side, 'right');
  assert.equal(hitBoard.x, boardRect.left + boardRect.width + ANCHOR_GAP_PX);
  assertZeroOverlap(hitBoard, allAvoid, 'hit board');
  assertZeroOverlap(place(boardAnchor, { x: 620, y: 190 }), allAvoid, 'hit actions');
  const hitLeft = place(boardAnchor, { x: 120, y: 300 });
  assert.ok(hitLeft.x >= leftPanelRect.left + leftPanelRect.width + 12);
  assertZeroOverlap(hitLeft, allAvoid, 'hit left panel');
  const tightNeighbor = { left: 632, top: 160, width: 320, height: 520, kind: 'neighbor-board', boardId: 'b-right' };
  const hitGap = place(boardAnchor, { x: 616, y: 420 }, { obstacles: [...obstacles, tightNeighbor] });
  assert.equal(hitGap.side, 'bottom');
  assertZeroOverlap(hitGap, [...allAvoid, tightNeighbor], 'narrow gap');
});

