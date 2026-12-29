// @ts-check
import { useCallback, useEffect, useRef } from 'react';
import { createWorldSpringController } from '../ui/motion';
import { boardAlignment, boardDragPosition, constrainDragDelta, sameBoardPosition, snapBoardDrag } from './canvas-guides.mjs';
import { snapGroupDrag } from './board-selection.mjs';
import {
  computeSwapSlotPositions,
  createSwapSession,
  isSwapOrderChanged,
  reorderSwapIds,
  resolveSwapTargetIndex,
} from './board-swap.mjs';
import { buildGroupMoveItems, resolveGroupDragMembers } from './free-elements-model.mjs';
import {
  buildTopLevelMoveItems,
  computeTopLevelDragPosition,
  resolveTopLevelDragMembers,
} from './top-level-selection.mjs';

/**
 * 计算单画板或成组画板拖动中的实时位置、对齐线与间距提示（支持 Shift 轴向锁定防吸偏）。
 */
export function computeBoardDragPosition(/** @type {any} */ drag) {
  const { dx, dy, axis: lockedAxis } = constrainDragDelta({
    dx: drag.point.x - drag.origin.x,
    dy: drag.point.y - drag.origin.y,
    lockAxis: Boolean(drag.shift),
  });
  const delta = { x: dx, y: dy };
  if (drag.items?.length) {
    return snapGroupDrag(drag.items, drag.board, delta, drag.peers, drag.zoom, drag.snap, { lockedAxis });
  }
  if (drag.boards) {
    return snapGroupDrag(drag.boards, drag.board, delta, drag.peers, drag.zoom, drag.snap, { lockedAxis });
  }
  const grid = boardDragPosition(drag.board, delta, drag.zoom, drag.snap, { lockedAxis });
  return snapBoardDrag(grid, drag.board, drag.peers, drag.zoom, drag.snap, { lockedAxis });
}

/**
 * 多选画板换位交互控制器（封装 Motion 世界坐标弹簧驱动、Esc 取消弹回、未换位零写入与原子落盘协调）。
 */
export function createBoardSwapController(/** @type {any} */ {
  onPreview,
  onCommitDrop,
  createSpring = createWorldSpringController,
} = {}) {
  /** @type {any} */
  let spring = null;
  let settleToken = 0;
  /** @type {any} */
  let activeMeta = null;

  const ensureSpring = () => {
    if (spring) return spring;
    spring = createSpring({
      onFrame: (/** @type {any} */ positionsById) => {
        if (!activeMeta) return;
        onPreview?.({
          ids: activeMeta.movingIds,
          positionsById,
          moving: activeMeta.moving,
          swapping: activeMeta.swapping,
          activeId: activeMeta.activeId,
          alignment: null,
          spacing: null,
        });
      },
      onSettled: () => {
        if (!activeMeta?.settling) return;
        activeMeta.springDone = true;
        if (activeMeta.commitDone && activeMeta.token === settleToken) {
          activeMeta = null;
          onPreview?.(null);
        }
      },
    });
    return spring;
  };

  const stop = (/** @type {any} */ { clearPreview = false } = {}) => {
    settleToken += 1;
    activeMeta = null;
    spring?.stop();
    if (clearPreview) onPreview?.(null);
  };

  const update = (/** @type {any} */ drag) => {
    const zoom = drag.zoom > 0 ? drag.zoom : 1;
    const activePos = {
      x: drag.board.x + (drag.point.x - drag.origin.x) / zoom,
      y: drag.board.y + (drag.point.y - drag.origin.y) / zoom,
    };
    const activeCenter = {
      x: activePos.x + drag.board.w / 2,
      y: activePos.y + drag.board.h / 2,
    };
    const nextIndex = resolveSwapTargetIndex(drag.session, activeCenter, drag.currentIndex);
    if (nextIndex !== drag.currentIndex) {
      drag.currentIndex = nextIndex;
      drag.currentOrder = reorderSwapIds(drag.session.initialOrder, drag.board.id, nextIndex);
    }
    const slotTargets = computeSwapSlotPositions(drag.session, drag.currentOrder);
    const targets = { ...slotTargets, [drag.board.id]: activePos };
    activeMeta = {
      movingIds: drag.movingIds,
      activeId: drag.board.id,
      moving: true,
      swapping: true,
      settling: false,
      springDone: false,
      commitDone: false,
      token: settleToken,
    };
    ensureSpring().setTargets(targets, {
      immediateIds: [drag.board.id],
      initialPositions: drag.session.beforeWorldById,
    });
    return targets;
  };

  const settleBack = (/** @type {any} */ drag) => {
    const token = ++settleToken;
    activeMeta = {
      movingIds: drag.movingIds,
      activeId: drag.board.id,
      moving: true,
      swapping: true,
      settling: true,
      springDone: false,
      commitDone: true,
      token,
    };
    ensureSpring().setTargets(drag.session.beforeWorldById, {
      initialPositions: drag.session.beforeWorldById,
    });
  };

  const drop = async (/** @type {any} */ drag) => {
    // 松手时按抬起点再校准一次目标槽位，防止快速甩动丢最后一步。
    const zoom = drag.zoom > 0 ? drag.zoom : 1;
    const activePos = {
      x: drag.board.x + (drag.point.x - drag.origin.x) / zoom,
      y: drag.board.y + (drag.point.y - drag.origin.y) / zoom,
    };
    const activeCenter = {
      x: activePos.x + drag.board.w / 2,
      y: activePos.y + drag.board.h / 2,
    };
    const nextIndex = resolveSwapTargetIndex(drag.session, activeCenter, drag.currentIndex);
    if (nextIndex !== drag.currentIndex) {
      drag.currentIndex = nextIndex;
      drag.currentOrder = reorderSwapIds(drag.session.initialOrder, drag.board.id, nextIndex);
    }

    if (!isSwapOrderChanged(drag.session.initialOrder, drag.currentOrder)) {
      settleBack(drag);
      return { committed: false, order: drag.currentOrder };
    }

    const finalPositions = computeSwapSlotPositions(drag.session, drag.currentOrder);
    const token = ++settleToken;
    const meta = {
      movingIds: drag.movingIds,
      activeId: drag.board.id,
      moving: false,
      swapping: true,
      settling: true,
      springDone: false,
      commitDone: false,
      token,
    };
    activeMeta = meta;
    ensureSpring().setTargets(finalPositions, {
      initialPositions: drag.session.beforeWorldById,
    });
    try {
      await onCommitDrop?.(drag, finalPositions);
    } finally {
      meta.commitDone = true;
      if (meta.springDone && activeMeta === meta && token === settleToken) {
        activeMeta = null;
        onPreview?.(null);
      }
    }
    return { committed: true, order: drag.currentOrder, positionsById: finalPositions };
  };

  return {
    update,
    cancel: settleBack,
    drop,
    stop,
    destroy: () => {
      stop({ clearPreview: false });
      spring?.destroy();
      spring = null;
    },
  };
}

/**
 * 画板（含多选成组）自由拖动交互 hook：
 * - 支持鼠标即时拖拽（4px 阈值）、触摸长按 350ms 激活、Alt 切换磁吸；
 * - 拖动中仅更新预览态，松手原子提交到 section 或 layout 保存队列。
 */
export function useBoardDrag(/** @type {any} */ {
  active,
  data,
  model,
  scene,
  elements,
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
  const gestureRef = useRef(/** @type {any} */ (null));
  const stateRef = useRef(/** @type {any} */ (null));
  stateRef.current = {
    data, model, scene, elements, area, camera, behavior, canMoveBoards, selectedList, selectedSet,
    boardMoves, sections, suppressBoardClick, onPreview, onStopCamera,
  };

  const swapControllerRef = useRef(/** @type {any} */ (null));
  if (!swapControllerRef.current) {
    swapControllerRef.current = createBoardSwapController({
      onPreview: (/** @type {any} */ next) => stateRef.current?.onPreview(next),
      onCommitDrop: async (/** @type {any} */ drag, /** @type {any} */ finalPositions) => {
        const current = stateRef.current;
        const dropPayload = {
          boards: drag.boards,
          positionsById: finalPositions,
          beforeMap: drag.beforeMap,
          etag: drag.etag,
        };
        const handled = await current.sections.commitBoardDrop(dropPayload);
        if (!handled) {
          await current.boardMoves.moveBatch(drag.boards, drag.beforeMap, finalPositions, drag.etag);
        }
      },
    });
  }

  const stopBoardDrag = useCallback((/** @type {any} */ { keepPreview = false, animateBack = false } = {}) => {
    const drag = gestureRef.current;
    if (!drag) {
      if (!keepPreview) swapControllerRef.current?.stop({ clearPreview: false });
      return;
    }
    gestureRef.current = null;
    drag.viewport.removeAttribute('data-board-press');
    clearTimeout(drag.timer);
    cancelAnimationFrame(drag.frame);
    if (drag.viewport.hasPointerCapture(drag.id)) drag.viewport.releasePointerCapture(drag.id);
    if (drag.target.hasPointerCapture(drag.id)) drag.target.releasePointerCapture(drag.id);
    if (drag.kind === 'swap') {
      if (drag.dragging && animateBack && !keepPreview) {
        swapControllerRef.current?.cancel(drag);
      } else if (!keepPreview) {
        swapControllerRef.current?.stop({ clearPreview: true });
      }
      return drag;
    }
    if (drag.dragging && !keepPreview) stateRef.current?.onPreview(null);
    return drag;
  }, []);

  const scheduleBoardDrag = useCallback((/** @type {any} */ drag) => {
    if (drag.frame) return;
    drag.frame = requestAnimationFrame(() => {
      drag.frame = 0;
      if (drag.kind === 'swap') {
        swapControllerRef.current?.update(drag);
        return;
      }
      const setPreview = stateRef.current.onPreview;
      if (drag.hasSections) {
        const { positionsById, sectionIds, sectionPreview, alignment, spacing } = computeTopLevelDragPosition(drag);
        setPreview({
          ids: drag.movingIds,
          positionsById,
          moving: true,
          hasSections: true,
          sectionIds,
          sectionPreview,
          ...(drag.hasElements ? { hasElements: true } : {}),
          alignment: drag.snap ? alignment : null,
          spacing: drag.snap ? spacing : null,
        });
        return;
      }
      if (drag.boards) {
        const { positionsById, alignment, spacing } = /** @type {any} */ (computeBoardDragPosition(drag));
        setPreview({
          ids: drag.movingIds,
          positionsById,
          moving: true,
          ...(drag.hasElements ? { hasElements: true } : {}),
          alignment: drag.snap ? alignment : null,
          spacing: drag.snap ? spacing : null,
        });
        return;
      }
      const { position, spacing } = /** @type {any} */ (computeBoardDragPosition(drag));
      setPreview({
        id: drag.board.id,
        position,
        moving: true,
        alignment: drag.snap ? boardAlignment({ ...drag.board, ...position }, drag.peers, drag.zoom, { markers: true }) : null,
        spacing: drag.snap ? spacing : null,
      });
    });
  }, []);

  const activateBoardDrag = useCallback((/** @type {any} */ drag) => {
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
    const updateModifier = (/** @type {any} */ event) => {
      const drag = gestureRef.current;
      if (!drag?.dragging || drag.kind === 'swap') return;
      if (event.key === 'Alt' && drag.snap !== !event.altKey) {
        drag.snap = !event.altKey;
        scheduleBoardDrag(drag);
      } else if (event.key === 'Shift' && drag.shift !== Boolean(event.shiftKey)) {
        drag.shift = Boolean(event.shiftKey);
        scheduleBoardDrag(drag);
      }
    };
    if (!active) { stopBoardDrag(); swapControllerRef.current?.stop({ clearPreview: true }); return; }
    // 不监听 window blur 取消拖动（live iframe 抢焦点会让父窗口 blur，拖动中途被取消会回原位）；卡住的手势由 moveBoardDrag 的 buttons===0 兜底。
    window.addEventListener('keydown', updateModifier);
    window.addEventListener('keyup', updateModifier);
    return () => {
      window.removeEventListener('keydown', updateModifier);
      window.removeEventListener('keyup', updateModifier);
      stopBoardDrag();
      swapControllerRef.current?.destroy();
    };
  }, [active, scheduleBoardDrag, stopBoardDrag]);

  const startBoardSwap = useCallback((/** @type {any} */ event, /** @type {any} */ handle) => {
    const current = stateRef.current;
    if (!current.canMoveBoards || gestureRef.current || !event.isPrimary || event.button !== 0) return;
    swapControllerRef.current?.stop({ clearPreview: false });
    const id = handle.dataset.boardSwapHandle || handle.closest('[data-board]')?.dataset.board;
    if (!id || !current.selectedSet.has(id) || current.selectedList.length < 2) return;
    const multiBoards = current.selectedList
      .map((/** @type {any} */ itemId) => current.scene.boards.find((/** @type {any} */ item) => item.id === itemId))
      .filter(Boolean);
    if (multiBoards.length < 2) return;
    const board = multiBoards.find((/** @type {any} */ item) => item.id === id);
    if (!board) return;
    const session = createSwapSession(multiBoards, id);
    if (!session) return;
    const point = { x: event.clientX, y: event.clientY };
    const movingIds = new Set(multiBoards.map((/** @type {any} */ item) => item.id));
    const drag = {
      kind: 'swap',
      id: event.pointerId,
      board,
      boards: multiBoards,
      movingIds,
      beforeMap: Object.fromEntries(multiBoards.map((/** @type {any} */ item) => [item.id, current.boardMoves.position(item.id)])),
      session,
      currentIndex: session.initialIndex,
      currentOrder: session.initialOrder,
      origin: point,
      point,
      touch: false,
      etag: current.boardMoves.etag,
      viewport: current.area.current,
      target: event.target,
      dragging: false,
      frame: 0,
    };
    gestureRef.current = drag;
    drag.viewport.setAttribute('data-board-press', '');
    drag.target.setPointerCapture(drag.id);
    event.stopPropagation();
  }, []);

  const startBoardDrag = useCallback((/** @type {any} */ event, /** @type {any} */ handle) => {
    const current = stateRef.current;
    if (!current.canMoveBoards || gestureRef.current || !event.isPrimary || event.button !== 0) return;
    swapControllerRef.current?.stop({ clearPreview: false });
    const id = handle.closest('[data-board]').dataset.board;
    const board = current.scene.boards.find((/** @type {any} */ item) => item.id === id);
    if (!board) return;
    const point = { x: event.clientX, y: event.clientY };
    const allElements = current.elements ?? current.scene.elements ?? [];
    const mixed = resolveTopLevelDragMembers({
      selectedList: current.selectedList,
      selectedSet: current.selectedSet,
      triggerId: id,
      model: current.model,
      scene: current.scene,
      boards: current.scene.boards,
      elements: allElements,
    });
    const group = mixed?.hasSections ? mixed : resolveGroupDragMembers({
      selectedList: current.selectedList,
      selectedSet: current.selectedSet,
      triggerId: id,
      boards: current.scene.boards,
      elements: allElements,
    });
    /** @type {any} */
    const groupAny = group;
    /** @type {any} */
    const drag = groupAny
      ? {
          id: event.pointerId,
          board,
          ...(groupAny.hasSections ? {
            hasSections: true,
            sections: groupAny.sections,
            sectionIds: groupAny.sectionIds,
            originFrames: groupAny.originFrames,
            extraItems: groupAny.extraItems,
          } : {}),
          boards: groupAny.boards,
          elements: groupAny.elements,
          items: groupAny.items,
          movingIds: groupAny.movingIds,
          hasElements: groupAny.hasElements,
          beforeMap: Object.fromEntries(groupAny.boards.map((/** @type {any} */ item) => [item.id, current.boardMoves.position(item.id)])),
          beforeById: groupAny.hasElements || groupAny.hasSections
            ? Object.fromEntries((groupAny.hasSections ? groupAny.extraItems : groupAny.items).map((/** @type {any} */ item) => [item.id, current.boardMoves.rect?.(item.id) ?? null]))
            : null,
          origin: point,
          point,
          snap: !event.altKey,
          shift: Boolean(event.shiftKey),
          touch: event.pointerType === 'touch' && handle.dataset.boardMoveHandle === 'surface',
          etag: current.boardMoves.etag,
          peers: groupAny.hasSections
            ? groupAny.peers
            : groupAny.hasElements
              ? [...current.scene.boards, ...allElements].filter((/** @type {any} */ item) => !groupAny.movingIds.has(item.id))
              : current.scene.boards.filter((/** @type {any} */ item) => !groupAny.movingIds.has(item.id)),
          viewport: current.area.current,
          target: event.target,
        }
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
          peers: current.scene.boards.filter((/** @type {any} */ item) => item.id !== id),
          viewport: current.area.current,
          target: event.target,
        };
    gestureRef.current = drag;
    drag.viewport.setAttribute('data-board-press', '');
    drag.target.setPointerCapture(drag.id);
    if (drag.touch) drag.timer = setTimeout(() => activateBoardDrag(drag), 350);
  }, [activateBoardDrag]);

  const moveBoardDrag = useCallback((/** @type {any} */ event) => {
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

  const commitDropPreview = useCallback(async (/** @type {any} */ lockedPreview, /** @type {any} */ dropPayload, /** @type {any} */ fallbackSave) => {
    const current = stateRef.current;
    current.onPreview(lockedPreview);
    let saving = null;
    try {
      const handled = await current.sections.commitBoardDrop(dropPayload);
      if (!handled) saving = fallbackSave();
    } finally {
      current.onPreview((/** @type {any} */ prev) => (prev === lockedPreview ? null : prev));
    }
    await saving;
  }, []);

  const dropBoard = useCallback(async (/** @type {any} */ event) => {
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
    if (drag.kind === 'swap') {
      return swapControllerRef.current?.drop(drag);
    }
    drag.snap = !event.altKey;
    drag.shift = Boolean(event.shiftKey);
    if (drag.hasSections) {
      const { delta: desiredDelta, sectionIds, sectionPreview } = computeTopLevelDragPosition(drag);
      if (desiredDelta.x === 0 && desiredDelta.y === 0) { current.onPreview(null); return; }
      const items = buildTopLevelMoveItems({
        sections: drag.sections,
        originFrames: drag.originFrames,
        boards: drag.boards,
        elements: drag.elements,
        delta: desiredDelta,
        beforeById: drag.beforeById,
        model: current.model,
        existingNodes: current.data?.layout?.nodes ?? {},
      });
      if (!items.length) { current.onPreview(null); return; }
      const positionsById = Object.fromEntries(drag.extraItems.map((/** @type {any} */ item) => [
        item.id,
        { x: item.x + desiredDelta.x, y: item.y + desiredDelta.y },
      ]));
      const locked = { ids: drag.movingIds, positionsById, moving: false, hasSections: true, sectionIds, sectionPreview, hasElements: drag.hasElements, alignment: null, spacing: null };
      current.onPreview(locked);
      const saving = current.boardMoves.moveNodes(items, drag.etag);
      current.onPreview((/** @type {any} */ prev) => (prev === locked ? null : prev));
      await saving;
      return;
    }
    if (drag.hasElements) {
      const { delta: desiredDelta } = /** @type {any} */ (computeBoardDragPosition(drag));
      if (desiredDelta.x === 0 && desiredDelta.y === 0) { current.onPreview(null); return; }
      const items = buildGroupMoveItems({
        boards: drag.boards,
        elements: drag.elements,
        delta: desiredDelta,
        beforeById: drag.beforeById,
        model: current.model,
      });
      if (!items.length) { current.onPreview(null); return; }
      const positionsById = Object.fromEntries(drag.items.map((/** @type {any} */ item) => [
        item.id,
        { x: item.x + desiredDelta.x, y: item.y + desiredDelta.y },
      ]));
      const locked = { ids: drag.movingIds, positionsById, moving: false, hasElements: true, alignment: null, spacing: null };
      current.onPreview(locked);
      const saving = current.boardMoves.moveNodes(items, drag.etag);
      current.onPreview((/** @type {any} */ prev) => (prev === locked ? null : prev));
      await saving;
      return;
    }
    if (drag.boards) {
      const { delta: desiredDelta } = /** @type {any} */ (computeBoardDragPosition(drag));
      if (desiredDelta.x === 0 && desiredDelta.y === 0) { current.onPreview(null); return; }
      const currentGroup = drag.boards.map((/** @type {any} */ item) => current.boardMoves.boards.get(item.id) ?? item);
      const positionsById = Object.fromEntries(currentGroup.map((/** @type {any} */ item) => [item.id, { x: item.x + desiredDelta.x, y: item.y + desiredDelta.y }]));
      const locked = { ids: drag.movingIds, positionsById, moving: false, alignment: null, spacing: null };
      return commitDropPreview(
        locked,
        { boards: drag.boards, positionsById, beforeMap: drag.beforeMap, etag: drag.etag },
        () => current.boardMoves.moveBatch(drag.boards, drag.beforeMap, positionsById, drag.etag),
      );
    }
    const { position: desired } = /** @type {any} */ (computeBoardDragPosition(drag));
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
    startBoardSwap,
    moveBoardDrag,
    stopBoardDrag,
    dropBoard,
  };
}
