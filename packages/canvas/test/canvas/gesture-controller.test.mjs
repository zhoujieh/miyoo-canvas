import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasGestureController } from '../../src/canvas/gesture-controller.mjs';

const viewportRect = { left: 100, top: 50, width: 800, height: 600 };

function makeHits(hits = []) {
  return (start, end) => ({
    box: {
      left: Math.min(start.x, end.x),
      top: Math.min(start.y, end.y),
      right: Math.max(start.x, end.x),
      bottom: Math.max(start.y, end.y),
      width: Math.abs(end.x - start.x),
      height: Math.abs(end.y - start.y),
    },
    hits,
  });
}

test('[业务] 空格平移：激活时中断进行中的框选/缩放并释放指针捕获，重复激活不重复广播', () => {
  const ctrl = createCanvasGestureController();

  // 先开启一个框选手势
  const began = ctrl.beginPointer({
    pointerId: 7,
    clientX: 120,
    clientY: 80,
    viewportRect,
    mode: 'preview',
    space: false,
    selectedList: ['b1'],
  });
  assert.equal(began.handled, true);
  assert.equal(began.kind, 'marquee');

  // 按下空格进入平移态：应清掉 marquee 手势并返回需要释放的 pointerId
  const spaceOn = ctrl.setSpacePan(true);
  assert.equal(spaceOn.changed, true);
  assert.equal(spaceOn.active, true);
  assert.equal(spaceOn.viewportAttr, 'set');
  assert.equal(spaceOn.releasePointerId, 7);
  assert.equal(spaceOn.clearMarquee, true);
  assert.equal(spaceOn.cancelZoomBox, true);
  assert.equal(spaceOn.broadcast, true);
  assert.equal(ctrl.getState().gesture, null);

  // 同状态无 sourceFrame 再次调用不触发广播
  const repeat = ctrl.setSpacePan(true);
  assert.equal(repeat.changed, false);
  assert.equal(repeat.broadcast, false);

  // 来自 iframe sourceFrame 的同步允许广播
  const fromFrame = ctrl.setSpacePan(true, { hasSourceFrame: true });
  assert.equal(fromFrame.changed, true);
  assert.equal(fromFrame.broadcast, true);

  // 空格态下拖拽画布：4px 阈值内不移动，超过阈值产生增量
  const panStart = ctrl.beginPointer({
    pointerId: 9,
    clientX: 200,
    clientY: 200,
    viewportRect,
    mode: 'preview',
    space: true,
  });
  assert.equal(panStart.kind, 'pan');
  assert.equal(panStart.preventDefault, true);
  assert.equal(ctrl.shouldKeepSpaceOnBridgeBlur({ hasFocus: true, isViewportFocused: false }), true);

  const tiny = ctrl.movePointer({ pointerId: 9, clientX: 202, clientY: 201, viewportRect, computeMarqueeHits: makeHits() });
  assert.equal(tiny.moved, false);

  const dragged = ctrl.movePointer({ pointerId: 9, clientX: 215, clientY: 210, viewportRect, computeMarqueeHits: makeHits() });
  assert.equal(dragged.kind, 'pan');
  assert.equal(dragged.moved, true);
  assert.equal(dragged.dx, 15);
  assert.equal(dragged.dy, 10);

  const ended = ctrl.endPointer({ pointerId: 9, clientX: 215, clientY: 210, viewportRect, computeMarqueeHits: makeHits() });
  assert.equal(ended.action, 'pan-end');
});

test('[业务] 框选交互：预览模式拖过阈值提交选区并置 suppressBoardClick，加选合并已有选区，未拖动视为空白点击', () => {
  const ctrl = createCanvasGestureController();

  // 1) 普通框选提交 + 防误触点击
  ctrl.beginPointer({
    pointerId: 1,
    clientX: 110,
    clientY: 70,
    viewportRect,
    mode: 'preview',
    selectedList: ['old'],
  });
  const moved = ctrl.movePointer({
    pointerId: 1,
    clientX: 260,
    clientY: 200,
    viewportRect,
    computeMarqueeHits: makeHits(['b1', 'b2']),
  });
  assert.equal(moved.kind, 'marquee');
  assert.equal(moved.moved, true);
  assert.deepEqual(moved.marquee?.selection, ['b1', 'b2']);

  const end = ctrl.endPointer({
    pointerId: 1,
    clientX: 260,
    clientY: 200,
    viewportRect,
    computeMarqueeHits: makeHits(['b1', 'b2']),
  });
  assert.equal(end.action, 'marquee-commit');
  assert.deepEqual(end.selection, ['b1', 'b2']);
  assert.equal(ctrl.getState().suppressBoardClick, true);
  assert.equal(ctrl.consumeBoardClickSuppression(0), false);
  assert.equal(ctrl.consumeBoardClickSuppression(1), true);
  assert.equal(ctrl.consumeBoardClickSuppression(1), false);

  // 2) Shift 加选模式：未拖动时不清空已有选区
  ctrl.beginPointer({
    pointerId: 2,
    clientX: 150,
    clientY: 100,
    shiftKey: true,
    viewportRect,
    mode: 'preview',
    selectedList: ['b1'],
  });
  const shiftTap = ctrl.endPointer({
    pointerId: 2,
    clientX: 151,
    clientY: 101,
    viewportRect,
    computeMarqueeHits: makeHits([]),
  });
  assert.equal(shiftTap.action, 'marquee-noop');

  // 3) 普通空白点击（未拖动）清空选区且不置 suppressBoardClick
  ctrl.beginPointer({
    pointerId: 3,
    clientX: 150,
    clientY: 100,
    viewportRect,
    mode: 'preview',
    selectedList: ['b1'],
  });
  const blankTap = ctrl.endPointer({
    pointerId: 3,
    clientX: 151,
    clientY: 101,
    viewportRect,
    computeMarqueeHits: makeHits([]),
  });
  assert.equal(blankTap.action, 'clear-selection');
  assert.equal(ctrl.getState().suppressBoardClick, false);
});

test('[业务] 画板拖拽防误触点击与 lostpointercapture 重捕获判断', () => {
  const ctrl = createCanvasGestureController();

  // 子 hook 通过 suppressBoardClickRef 标记拖拽结束后抑制 click
  ctrl.suppressBoardClickRef.current = true;
  assert.equal(ctrl.getState().suppressBoardClick, true);
  assert.equal(ctrl.consumeBoardClickSuppression(1), true);
  assert.equal(ctrl.getState().suppressBoardClick, false);

  // 再次 beginPointer 自动复位 suppressBoardClick
  ctrl.markSuppressBoardClick(true);
  ctrl.beginPointer({
    pointerId: 11,
    clientX: 120,
    clientY: 80,
    viewportRect,
    mode: 'preview',
  });
  assert.equal(ctrl.getState().suppressBoardClick, false);

  // buttons !== 0 时框选/画板拖拽允许重捕获
  assert.equal(ctrl.shouldRecapture({ pointerId: 11, buttons: 1 }), true);
  assert.equal(ctrl.shouldRecapture({ pointerId: 11, buttons: 0 }), false);
  assert.equal(ctrl.shouldRecapture({ pointerId: 99, buttons: 1, boardGesture: { id: 99, dragging: true } }), true);

  // lostCapture 且坐标归零 (0, 0) 时安全回退到上一次记录的 current
  ctrl.movePointer({
    pointerId: 11,
    clientX: 250,
    clientY: 180,
    viewportRect,
    computeMarqueeHits: makeHits(['b3']),
  });
  let seenEnd = null;
  const lostEnd = ctrl.endPointer({
    pointerId: 11,
    clientX: 0,
    clientY: 0,
    viewportRect,
    lostCapture: true,
    computeMarqueeHits: (start, end) => {
      seenEnd = end;
      return makeHits(['b3'])(start, end);
    },
  });
  assert.equal(lostEnd.action, 'marquee-commit');
  assert.deepEqual(seenEnd, { x: 150, y: 130 });
});

test('[业务] 手势取消、Escape 退出、切场景竞态重置与评论自由画布点击', () => {
  const ctrl = createCanvasGestureController();

  // Escape 仅取消 marquee 或 zoom，不影响 pan
  ctrl.beginPointer({ pointerId: 5, clientX: 140, clientY: 90, viewportRect, mode: 'preview' });
  const escMarquee = ctrl.handleEscape();
  assert.equal(escMarquee.handled, true);
  assert.equal(escMarquee.kind, 'marquee');
  assert.equal(escMarquee.releasePointerId, 5);
  assert.equal(ctrl.getState().gesture, null);

  // Zoom 手势通过 gestureRef 写入后可被 cancelPointer 与 Escape 清理
  ctrl.gestureRef.current = { id: 6, kind: 'zoom', start: { x: 10, y: 10 }, current: { x: 40, y: 40 }, moved: true, altKey: false };
  const cancelled = ctrl.cancelPointer(6);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.cancelZoomBox, true);
  assert.equal(ctrl.getState().gesture, null);

  // 切场景 resetForScene 清理所有瞬态状态与空格态
  ctrl.setSpacePan(true);
  ctrl.setHostPick(true);
  ctrl.markSuppressBoardClick(true);
  const reset = ctrl.resetForScene();
  assert.equal(reset.spacePan.active, false);
  assert.equal(ctrl.getState().spacePan, false);
  assert.equal(ctrl.getState().suppressBoardClick, false);

  // 切出 preview 模式时 syncMode 清除 hostPick 与 marquee
  const modeSync = ctrl.syncMode({ active: true, mode: 'comment' });
  assert.equal(modeSync.hostPick.changed, true);
  assert.equal(modeSync.hostPick.active, false);

  // comment 模式下空白点击触发 free-canvas-chat（安全区内仅清 pointer）
  ctrl.beginPointer({ pointerId: 8, clientX: 300, clientY: 220, viewportRect, mode: 'comment' });
  const chatEnd = ctrl.endPointer({
    pointerId: 8,
    clientX: 300,
    clientY: 220,
    viewportRect,
    mode: 'comment',
    canFreeCanvasChat: true,
    inCommentSafeZone: false,
    computeMarqueeHits: makeHits(),
  });
  assert.equal(chatEnd.action, 'free-canvas-chat');
  assert.deepEqual(chatEnd.clientPoint, { x: 300, y: 220 });

  ctrl.beginPointer({ pointerId: 10, clientX: 300, clientY: 220, viewportRect, mode: 'comment' });
  const safeEnd = ctrl.endPointer({
    pointerId: 10,
    clientX: 300,
    clientY: 220,
    viewportRect,
    mode: 'comment',
    canFreeCanvasChat: true,
    inCommentSafeZone: true,
    computeMarqueeHits: makeHits(),
  });
  assert.equal(safeEnd.action, 'comment-safe-zone');
});
