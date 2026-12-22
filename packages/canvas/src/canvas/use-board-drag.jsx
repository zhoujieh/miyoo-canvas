import { useCallback, useEffect, useRef } from 'react';
import { boardAlignment, boardDragPosition, constrainDragDelta, sameBoardPosition, snapBoardDrag } from './canvas-guides.mjs';
import { snapGroupDrag } from './board-selection.mjs';

/**
 * 计算单画板或成组画板拖动中的实时位置、对齐线与间距提示（支持 Shift 轴向锁定防吸偏）。
 */
export function computeBoardDragPosition(drag) {
  const { dx, dy, axis: lockedAxis } = constrainDragDelta({
    dx: drag.point.x - drag.origin.x,
    dy: drag.point.y - drag.origin.y,
    lockAxis: Boolean(drag.shift),
  });
  const delta = { x: dx, y: dy };
  if (drag.boards) {
    return snapGroupDrag(drag.boards, drag.board, delta, drag.peers, drag.zoom, drag.snap, { lockedAxis });
  }
  const grid = boardDragPosition(drag.board, delta, drag.zoom, drag.snap, { lockedAxis });
  return snapBoardDrag(grid, drag.board, drag.peers, drag.zoom, drag.snap, { lockedAxis });
}

/**
 * 画板（含多选成组）自由拖动交互 hook：
 * - 支持鼠标即时拖拽（4px 阈值）、触摸长按 350ms 激活、Alt 切换磁吸；
 * - 拖动中仅更新预览态，松手原子提交到 section 或 layout 保存队列。
 */
export function useBoardDrag({
  active,
  scene,
  area,
  camera,
  behavior,
  canMoveBoards,
  selectedList,
  selectedSet,
  boardMoves,
  sections,
  suppressBoardClick,
  onPreview,
  onStopCamera,
}) {
  const gestureRef = useRef(null);
  const stateRef = useRef(null);
  stateRef.current = {
    scene, area, camera, behavior, canMoveBoards, selectedList, selectedSet,
    boardMoves, sections, suppressBoardClick, onPreview, onStopCamera,
  };

  const stopBoardDrag = useCallback(({ keepPreview = false } = {}) => {
    const drag = gestureRef.current;
    if (!drag) return;
    gestureRef.current = null;
    drag.viewport.removeAttribute('data-board-press');
    clearTimeout(drag.timer);
    cancelAnimationFrame(drag.frame);
    if (drag.viewport.hasPointerCapture(drag.id)) drag.viewport.releasePointerCapture(drag.id);
    if (drag.target.hasPointerCapture(drag.id)) drag.target.releasePointerCapture(drag.id);
    if (drag.dragging && !keepPreview) stateRef.current?.onPreview(null);
    return drag;
  }, []);

  const scheduleBoardDrag = useCallback(drag => {
    if (drag.frame) return;
    drag.frame = requestAnimationFrame(() => {
      drag.frame = 0;
      const setPreview = stateRef.current.onPreview;
      if (drag.boards) {
        const { positionsById, alignment, spacing } = computeBoardDragPosition(drag);
        setPreview({
          ids: drag.movingIds,
          positionsById,
          moving: true,
          alignment: drag.snap ? alignment : null,
          spacing: drag.snap ? spacing : null,
        });
        return;
      }
      const { position, spacing } = computeBoardDragPosition(drag);
      setPreview({
        id: drag.board.id,
        position,
        moving: true,
        alignment: drag.snap ? boardAlignment({ ...drag.board, ...position }, drag.peers, drag.zoom, { markers: true }) : null,
        spacing: drag.snap ? spacing : null,
      });
    });
  }, []);

  const activateBoardDrag = useCallback(drag => {
    const current = stateRef.current;
    current.onStopCamera();
    current.behavior.current = 'free';
    drag.dragging = true;
    drag.zoom = current.camera.current.zoom;
    drag.viewport.setPointerCapture(drag.id);
    drag.viewport.focus({ preventScroll: true });
    current.suppressBoardClick.current = true;
    scheduleBoardDrag(drag);
  }, [scheduleBoardDrag]);

  useEffect(() => {
    const updateModifier = event => {
      const drag = gestureRef.current;
      if (!drag?.dragging) return;
      if (event.key === 'Alt' && drag.snap !== !event.altKey) {
        drag.snap = !event.altKey;
        scheduleBoardDrag(drag);
      } else if (event.key === 'Shift' && drag.shift !== Boolean(event.shiftKey)) {
        drag.shift = Boolean(event.shiftKey);
        scheduleBoardDrag(drag);
      }
    };
    if (!active) { stopBoardDrag(); return; }
    // 不监听 window blur 取消拖动（live iframe 抢焦点会让父窗口 blur，拖动中途被取消会回原位）；卡住的手势由 moveBoardDrag 的 buttons===0 兜底。
    window.addEventListener('keydown', updateModifier);
    window.addEventListener('keyup', updateModifier);
    return () => {
      window.removeEventListener('keydown', updateModifier);
      window.removeEventListener('keyup', updateModifier);
      stopBoardDrag();
    };
  }, [active, scheduleBoardDrag, stopBoardDrag]);

  const startBoardDrag = useCallback((event, handle) => {
    const current = stateRef.current;
    if (!current.canMoveBoards || gestureRef.current || !event.isPrimary || event.button !== 0) return;
    const id = handle.closest('[data-board]').dataset.board;
    const board = current.scene.boards.find(item => item.id === id);
    if (!board) return;
    const point = { x: event.clientX, y: event.clientY };
    const multiBoards = current.selectedSet.has(id) && current.selectedList.length >= 2
      ? current.selectedList.map(itemId => current.scene.boards.find(item => item.id === itemId)).filter(Boolean)
      : [];
    const drag = multiBoards.length >= 2
      ? (() => {
          const movingIds = new Set(multiBoards.map(item => item.id));
          return {
            id: event.pointerId,
            board,
            boards: multiBoards,
            movingIds,
            beforeMap: Object.fromEntries(multiBoards.map(item => [item.id, current.boardMoves.position(item.id)])),
            origin: point,
            point,
            snap: !event.altKey,
            shift: Boolean(event.shiftKey),
            touch: event.pointerType === 'touch' && handle.dataset.boardMoveHandle === 'surface',
            etag: current.boardMoves.etag,
            peers: current.scene.boards.filter(item => !movingIds.has(item.id)),
            viewport: current.area.current,
            target: event.target,
          };
        })()
      : {
          id: event.pointerId,
          board,
          origin: point,
          point,
          snap: !event.altKey,
          shift: Boolean(event.shiftKey),
          touch: event.pointerType === 'touch' && handle.dataset.boardMoveHandle === 'surface',
          etag: current.boardMoves.etag,
          before: current.boardMoves.position(id),
          peers: current.scene.boards.filter(item => item.id !== id),
          viewport: current.area.current,
          target: event.target,
        };
    gestureRef.current = drag;
    drag.viewport.setAttribute('data-board-press', '');
    drag.target.setPointerCapture(drag.id);
    if (drag.touch) drag.timer = setTimeout(() => activateBoardDrag(drag), 350);
  }, [activateBoardDrag]);

  const moveBoardDrag = useCallback(event => {
    const drag = gestureRef.current;
    if (drag?.id !== event.pointerId) return;
    if (event.pointerType === 'mouse' && event.buttons === 0) { stopBoardDrag(); return; }
    drag.point = { x: event.clientX, y: event.clientY };
    drag.snap = !event.altKey;
    drag.shift = Boolean(event.shiftKey);
    if (!drag.dragging) {
      if (Math.hypot(drag.point.x - drag.origin.x, drag.point.y - drag.origin.y) < (drag.touch ? 8 : 4)) return;
      if (drag.touch) { stopBoardDrag(); return; }
      activateBoardDrag(drag);
    }
    scheduleBoardDrag(drag);
  }, [activateBoardDrag, scheduleBoardDrag, stopBoardDrag]);

  const commitDropPreview = useCallback(async (lockedPreview, dropPayload, fallbackSave) => {
    const current = stateRef.current;
    current.onPreview(lockedPreview);
    let saving = null;
    try {
      const handled = await current.sections.commitBoardDrop(dropPayload);
      if (!handled) saving = fallbackSave();
    } finally {
      current.onPreview(prev => (prev === lockedPreview ? null : prev));
    }
    await saving;
  }, []);

  const dropBoard = useCallback(async event => {
    if (gestureRef.current?.id !== event.pointerId) return;
    const current = stateRef.current;
    const drag = stopBoardDrag({ keepPreview: true });
    if (!drag.dragging) {
      // 快速一拽缺少足够 pointermove：松手时按抬起点补激活（<4px 仍是点击；触摸拖动只能长按激活）。
      if (drag.touch || Math.hypot(event.clientX - drag.origin.x, event.clientY - drag.origin.y) < 4) return;
      drag.dragging = true;
      drag.zoom = current.camera.current.zoom;
      current.suppressBoardClick.current = true;
    }
    drag.point = { x: event.clientX, y: event.clientY };
    drag.snap = !event.altKey;
    drag.shift = Boolean(event.shiftKey);
    if (drag.boards) {
      const { delta: desiredDelta } = computeBoardDragPosition(drag);
      if (desiredDelta.x === 0 && desiredDelta.y === 0) { current.onPreview(null); return; }
      const currentGroup = drag.boards.map(item => current.boardMoves.boards.get(item.id) ?? item);
      const positionsById = Object.fromEntries(currentGroup.map(item => [item.id, { x: item.x + desiredDelta.x, y: item.y + desiredDelta.y }]));
      const locked = { ids: drag.movingIds, positionsById, moving: false, alignment: null, spacing: null };
      return commitDropPreview(
        locked,
        { boards: drag.boards, positionsById, beforeMap: drag.beforeMap, etag: drag.etag },
        () => current.boardMoves.moveBatch(drag.boards, drag.beforeMap, positionsById, drag.etag),
      );
    }
    const { position: desired } = computeBoardDragPosition(drag);
    if (sameBoardPosition(drag.board, desired)) { current.onPreview(null); return; }
    const locked = { id: drag.board.id, position: desired, moving: false, alignment: null, spacing: null };
    return commitDropPreview(
      locked,
      { boards: [drag.board], positionsById: { [drag.board.id]: desired }, beforeMap: { [drag.board.id]: drag.before }, etag: drag.etag },
      () => current.boardMoves.move(drag.board, drag.before, desired, drag.etag),
    );
  }, [commitDropPreview, stopBoardDrag]);

  return {
    gestureRef,
    startBoardDrag,
    moveBoardDrag,
    stopBoardDrag,
    dropBoard,
  };
}
