import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { editingEvent, composingEvent } from '../review/review-tools';
import { overviewId } from '../workspace/scene-model.mjs';
import { boardGrid, boardLocalPosition } from './canvas-guides.mjs';
import {
  boardsCapturedBySectionRect,
  collectDirectChildren,
  collectSectionBoards,
  computeSectionExpandItems,
  createSectionId,
  findContainingSection,
  mergeSectionPreview,
  nextSectionTitle,
  nodeRectOf,
  planAutoArrange,
  planSectionLayoutNodes,
  resizeSectionRect,
  resolveGroupShortcutAction,
  sameRect,
  SECTION_DEFAULT_HEIGHT,
  SECTION_DEFAULT_WIDTH,
  SECTION_MIN_HEIGHT,
  SECTION_MIN_WIDTH,
  sectionContentBounds,
  unionRects,
} from './section-model.mjs';

const SECTION_DRAW_MIN_DRAG = 24;

function openLayerPresent() {
  if (typeof document === 'undefined') return false;
  const role = ':is([role="menu"],[role="dialog"],[role="listbox"])';
  return Boolean(document.querySelector('dialog[open], [popover]:popover-open' + role + ', [popover]:popover-open ' + role));
}

function collectExistingIds(canvas) {
  const ids = new Set();
  for (const key of ['groups', 'pages', 'scenes', 'links', 'elements']) {
    for (const item of canvas?.[key] ?? []) {
      if (item?.id) ids.add(item.id);
    }
  }
  return ids;
}

/**
 * 画布 Section（分组）交互 hook：
 * 负责整组拖动、8 向缩放、自由框选绘制（含框内画板自动纳组）、总览跨组拖入/拖出高亮与归属更新、
 * 显式 Section 自动外扩，以及 `⌘⇧G` 智能成组/解散和 `⇧S` 绘制分组快捷键。
 */
export function useSections({
  active,
  data,
  model,
  scene,
  mode,
  onMode,
  area,
  camera,
  adapter,
  canMoveBoards,
  selectedList,
  boardPreview,
  boardMoves,
  propertyHistory,
  suppressBoardClick,
  onSelect,
  onInspectSection,
  onChooseScene,
  onStopCamera,
}) {
  const [sectionPreview, setSectionPreview] = useState(null);
  const [drawPreview, setDrawPreview] = useState(null);
  const gestureRef = useRef(null);
  const stateRef = useRef(null);
  stateRef.current = {
    active, data, model, scene, mode, onMode, area, camera, adapter, canMoveBoards,
    selectedList, boardMoves, propertyHistory, suppressBoardClick, onSelect,
    onInspectSection, onChooseScene, onStopCamera,
  };

  const stopGesture = useCallback(() => {
    const drag = gestureRef.current;
    if (!drag) return null;
    gestureRef.current = null;
    cancelAnimationFrame(drag.frame);
    if (drag.viewport?.hasPointerCapture?.(drag.pointerId)) {
      try { drag.viewport.releasePointerCapture(drag.pointerId); } catch { /* 忽略已失效捕获 */ }
    }
    if (drag.target?.hasPointerCapture?.(drag.pointerId)) {
      try { drag.target.releasePointerCapture(drag.pointerId); } catch { /* 忽略已失效捕获 */ }
    }
    if (drag.kind === 'draw') setDrawPreview(null);
    else if (drag.dragging) setSectionPreview(null);
    return drag;
  }, []);

  useEffect(() => {
    if (!active) stopGesture();
    return () => { stopGesture(); };
  }, [active, stopGesture]);

  const computeDragResult = useCallback(drag => {
    const zoom = drag.zoom > 0 ? drag.zoom : 1;
    const rawDx = (drag.point.x - drag.origin.x) / zoom;
    const rawDy = (drag.point.y - drag.origin.y) / zoom;
    const snap = drag.snap;
    const align = value => (snap ? Math.round(value / boardGrid) * boardGrid : Math.round(value));
    if (drag.kind === 'resize') {
      const nextFrame = resizeSectionRect(drag.originFrame, drag.handle, { x: rawDx, y: rawDy }, drag.minBounds, { snap });
      return { frame: nextFrame, delta: { x: 0, y: 0 } };
    }
    const dx = align(rawDx);
    const dy = align(rawDy);
    return {
      frame: { ...drag.originFrame, x: drag.originFrame.x + dx, y: drag.originFrame.y + dy },
      delta: { x: dx, y: dy },
    };
  }, []);

  const computeDrawRects = useCallback(drag => {
    const rect = drag.viewport?.getBoundingClientRect?.();
    const cam = stateRef.current?.adapter?.getCamera?.() ?? { x: 0, y: 0, s: 1 };
    const zoom = cam.s > 0 ? cam.s : 1;
    const leftClient = Math.min(drag.origin.x, drag.point.x);
    const topClient = Math.min(drag.origin.y, drag.point.y);
    const rightClient = Math.max(drag.origin.x, drag.point.x);
    const bottomClient = Math.max(drag.origin.y, drag.point.y);
    const box = rect
      ? {
          left: leftClient - rect.left,
          top: topClient - rect.top,
          width: rightClient - leftClient,
          height: bottomClient - topClient,
        }
      : { left: 0, top: 0, width: rightClient - leftClient, height: bottomClient - topClient };
    const align = value => (drag.snap ? Math.round(value / boardGrid) * boardGrid : Math.round(value));
    const wx1 = rect ? cam.x + (leftClient - rect.left) / zoom : 0;
    const wy1 = rect ? cam.y + (topClient - rect.top) / zoom : 0;
    const wx2 = rect ? cam.x + (rightClient - rect.left) / zoom : 0;
    const wy2 = rect ? cam.y + (bottomClient - rect.top) / zoom : 0;
    const x = align(wx1);
    const y = align(wy1);
    const w = Math.max(0, align(wx2) - x);
    const h = Math.max(0, align(wy2) - y);
    return { box, worldRect: { x, y, w, h } };
  }, []);

  const schedulePreview = useCallback(drag => {
    if (drag.frame) return;
    drag.frame = requestAnimationFrame(() => {
      drag.frame = 0;
      if (drag.kind === 'draw') {
        setDrawPreview(computeDrawRects(drag));
        return;
      }
      const { frame, delta } = computeDragResult(drag);
      setSectionPreview({
        id: drag.section.id,
        frame,
        delta,
        moving: drag.kind === 'move',
        resizing: drag.kind === 'resize',
      });
    });
  }, [computeDragResult, computeDrawRects]);

  const handlePointerDown = useCallback((event, space) => {
    const current = stateRef.current;
    if (gestureRef.current || space || !event.isPrimary || event.button !== 0) return false;
    if (current.mode === 'section') {
      if (event.target.closest?.('[data-canvas-controls]')) return false;
      const point = { x: event.clientX, y: event.clientY };
      const drag = {
        kind: 'draw',
        pointerId: event.pointerId,
        origin: point,
        point,
        snap: !event.altKey,
        dragging: false,
        viewport: current.area.current,
        target: current.area.current,
        frame: 0,
      };
      gestureRef.current = drag;
      try { current.area.current?.setPointerCapture?.(drag.pointerId); } catch { /* 忽略 */ }
      current.area.current?.focus?.({ preventScroll: true });
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
    if (!current.canMoveBoards || current.mode !== 'preview') return false;
    if (event.target.closest?.('.section-title-info')) return false;

    const resizeHandle = event.target.closest?.('[data-section-resize-handle]');
    const moveHandle = !resizeHandle ? event.target.closest?.('[data-section-move-handle]') : null;
    if (!resizeHandle && !moveHandle) return false;
    if (event.target.closest?.('[data-board], [data-element]')) return false;

    const sectionEl = (resizeHandle ?? moveHandle).closest?.('[data-section]');
    const id = sectionEl?.dataset?.section;
    const section = id ? current.model?.sections?.get(id) : null;
    if (!section?.frame) return false;

    const boards = collectSectionBoards(current.model, id);
    const point = { x: event.clientX, y: event.clientY };
    const drag = {
      kind: resizeHandle ? 'resize' : 'move',
      handle: resizeHandle?.dataset?.sectionResizeHandle ?? null,
      pointerId: event.pointerId,
      section,
      originFrame: { ...section.frame },
      minBounds: resizeHandle ? sectionContentBounds(boards) : null,
      origin: point,
      point,
      snap: !event.altKey,
      dragging: false,
      zoom: current.camera.current?.zoom || 1,
      etag: current.boardMoves.etag,
      viewport: current.area.current,
      target: event.target,
      frame: 0,
    };
    gestureRef.current = drag;
    try { drag.target.setPointerCapture?.(drag.pointerId); } catch { /* 忽略不支持捕获的节点 */ }
    event.stopPropagation();
    return true;
  }, []);

  const handlePointerMove = useCallback(event => {
    const drag = gestureRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.pointerType === 'mouse' && event.buttons === 0) {
      stopGesture();
      return;
    }
    drag.point = { x: event.clientX, y: event.clientY };
    drag.snap = !event.altKey;
    if (!drag.dragging) {
      if (Math.hypot(drag.point.x - drag.origin.x, drag.point.y - drag.origin.y) < 4) return;
      stateRef.current.onStopCamera?.();
      drag.dragging = true;
      if (drag.kind !== 'draw') {
        drag.zoom = stateRef.current.camera.current?.zoom || 1;
        if (drag.kind === 'resize' && !stateRef.current.selectedList?.includes(drag.section.id)) {
          stateRef.current.onSelect?.(drag.section.id, true, { shiftKey: false });
        }
        try { drag.viewport?.setPointerCapture?.(drag.pointerId); } catch { /* 忽略 */ }
      }
      if (stateRef.current.suppressBoardClick) stateRef.current.suppressBoardClick.current = true;
    }
    schedulePreview(drag);
  }, [schedulePreview, stopGesture]);

  const createGroup = useCallback(async ({ boardIds = null, worldPoint = null, frame: explicitFrame = null } = {}) => {
    const current = stateRef.current;
    if (current.propertyHistory?.pending || !current.data?.canvas || !current.model) return null;
    const candidateIds = boardIds ?? current.selectedList.filter(id => current.model.boards.has(id));
    const pickedBoards = [...new Set(candidateIds)]
      .map(id => current.model.boards.get(id))
      .filter(Boolean);

    const existingIds = collectExistingIds(current.data.canvas);
    const id = createSectionId(existingIds, 'section');
    const title = nextSectionTitle(current.data.canvas.groups ?? []);
    let frame = explicitFrame;
    if (!frame) {
      if (pickedBoards.length > 0) {
        frame = sectionContentBounds(pickedBoards);
      } else if (worldPoint && Number.isFinite(worldPoint.x) && Number.isFinite(worldPoint.y)) {
        frame = {
          x: Math.round(worldPoint.x - SECTION_DEFAULT_WIDTH / 2),
          y: Math.round(worldPoint.y - SECTION_DEFAULT_HEIGHT / 2),
          w: SECTION_DEFAULT_WIDTH,
          h: SECTION_DEFAULT_HEIGHT,
        };
      } else {
        const cam = current.adapter?.getCamera?.() ?? { x: 0, y: 0, s: 1 };
        const rect = current.area.current?.getBoundingClientRect?.() ?? { width: 1200, height: 800 };
        const zoom = cam.s > 0 ? cam.s : 1;
        const cx = cam.x + rect.width / (2 * zoom);
        const cy = cam.y + rect.height / (2 * zoom);
        frame = {
          x: Math.round(cx - SECTION_DEFAULT_WIDTH / 2),
          y: Math.round(cy - SECTION_DEFAULT_HEIGHT / 2),
          w: SECTION_DEFAULT_WIDTH,
          h: SECTION_DEFAULT_HEIGHT,
        };
      }
    }

    const result = await current.propertyHistory.addGroup(
      { id, title, kind: 'section' },
      frame,
      pickedBoards.map(board => board.id),
    );
    if (!result?.ok) {
      if (result) current.propertyHistory.report(result);
      return null;
    }
    if (current.scene.id !== overviewId) {
      current.onChooseScene?.({ id: overviewId, title: '全部场景' });
    }
    current.onSelect?.(id, true);
    return id;
  }, []);

  const handlePointerUp = useCallback(async event => {
    if (gestureRef.current?.pointerId !== event.pointerId) return;
    const drag = stopGesture();
    if (!drag) return;
    const current = stateRef.current;
    if (drag.kind === 'draw') {
      drag.point = { x: event.clientX, y: event.clientY };
      drag.snap = !event.altKey;
      const dist = Math.hypot(drag.point.x - drag.origin.x, drag.point.y - drag.origin.y);
      current.onMode?.('preview');
      if (dist < SECTION_DRAW_MIN_DRAG) return;
      const { worldRect } = computeDrawRects(drag);
      const captured = boardsCapturedBySectionRect(current.scene?.boards ?? [], worldRect);
      const drawnFrame = {
        x: worldRect.x,
        y: worldRect.y,
        w: Math.max(SECTION_MIN_WIDTH, worldRect.w),
        h: Math.max(SECTION_MIN_HEIGHT, worldRect.h),
      };
      if (captured.length > 0) {
        const content = sectionContentBounds(captured);
        const finalFrame = unionRects(drawnFrame, content);
        await createGroup({ boardIds: captured.map(b => b.id), frame: finalFrame });
      } else {
        await createGroup({ boardIds: [], frame: drawnFrame });
      }
      return;
    }
    if (!drag.dragging) return;
    drag.point = { x: event.clientX, y: event.clientY };
    drag.snap = !event.altKey;
    const { frame: nextFrame, delta } = computeDragResult(drag);
    if (sameRect(drag.originFrame, nextFrame)) return;

    const section = current.model?.sections?.get(drag.section.id) ?? drag.section;
    const directChildren = collectDirectChildren(current.model, section.id);
    const existingNodes = current.data?.layout?.nodes ?? {};
    const items = planSectionLayoutNodes({
      section,
      nextFrame,
      directChildren,
      existingNodes,
      shiftChildrenBy: drag.kind === 'move' ? delta : { x: 0, y: 0 },
    });
    await current.boardMoves.moveNodes(items, drag.etag);
  }, [computeDragResult, computeDrawRects, createGroup, stopGesture]);

  const handleKeyDown = useCallback(event => {
    if (event.key === 'Escape') {
      if (gestureRef.current) {
        const wasDraw = gestureRef.current.kind === 'draw';
        stopGesture();
        if (wasDraw) stateRef.current?.onMode?.('preview');
        event.preventDefault();
        return true;
      }
      if (stateRef.current?.mode === 'section') {
        stateRef.current.onMode?.('preview');
        event.preventDefault();
        return true;
      }
    }
    return false;
  }, [stopGesture]);

  const dissolveGroup = useCallback(async id => {
    const current = stateRef.current;
    if (!id || current.propertyHistory?.pending) return null;
    const result = await current.propertyHistory.dissolveGroup(id);
    if (result?.ok) {
      if (current.selectedList.includes(id)) current.onSelect?.(null, true);
    } else if (result) {
      current.propertyHistory.report(result);
    }
    return result;
  }, []);

  const deleteGroup = useCallback(async id => {
    const current = stateRef.current;
    if (!id || current.propertyHistory?.pending) return null;
    const result = await current.propertyHistory.deleteGroup(id);
    if (result?.ok) {
      if (current.selectedList.includes(id)) current.onSelect?.(null, true);
    } else if (result) {
      current.propertyHistory.report(result);
    }
    return result;
  }, []);

  // ⌘⇧G / Ctrl+Shift+G 智能成组（选中 1+ 画板）或解散分组（选中 Section）；Shift+S 切换自由框选绘制分组模式。
  useEffect(() => {
    if (!active) return;
    const onKeyDown = event => {
      if (event.defaultPrevented || event.repeat || composingEvent(event) || editingEvent(event) || openLayerPresent()) return;
      const current = stateRef.current;
      const key = event.key.toLowerCase();
      if (!event.altKey && event.shiftKey && event.metaKey !== event.ctrlKey && key === 'g') {
        if (current.mode !== 'preview') return;
        const action = resolveGroupShortcutAction({ selectedList: current.selectedList, model: current.model });
        if (!action) return;
        event.preventDefault();
        if (action.action === 'dissolve') void dissolveGroup(action.sectionId);
        else if (action.action === 'group') void createGroup({ boardIds: action.boardIds });
      } else if (!event.altKey && !event.metaKey && !event.ctrlKey && event.shiftKey && key === 's') {
        if (current.mode !== 'preview' && current.mode !== 'section') return;
        event.preventDefault();
        current.onMode?.(current.mode === 'section' ? 'preview' : 'section');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, createGroup, dissolveGroup]);

  // 拖动画板落位时：总览视角下支持跨 Section 拖入/拖出改归属；显式 Section 内超出边界则自动外扩。
  const commitBoardDrop = useCallback(async ({ boards, positionsById, beforeMap, etag }) => {
    const current = stateRef.current;
    if (!current.model || !current.data || !boards?.length) return false;
    const existingNodes = current.data.layout?.nodes ?? {};

    if (current.scene.id === overviewId) {
      const moves = [];
      let anyParentChanged = false;
      for (const board of boards) {
        const target = positionsById[board.id];
        if (!target) continue;
        const targetRect = { x: target.x, y: target.y, w: board.w, h: board.h };
        const hit = findContainingSection(targetRect, current.model.sections);
        const targetSectionId = hit?.id ?? null;
        const currentGroupId = current.model.groupOf(board.id);
        const currentSectionId = currentGroupId && !currentGroupId.startsWith(':') ? currentGroupId : null;
        if (targetSectionId !== currentSectionId) anyParentChanged = true;
        moves.push({ id: board.id, parent: targetSectionId, world: target });
      }
      if (anyParentChanged) {
        const result = await current.propertyHistory.reparentScenes(moves);
        if (result && !result.ok) current.propertyHistory.report(result);
        return true;
      }
    }

    // 检查是否有显式 Section 需要随画板移动自动外扩。
    const overrides = new Map();
    const touchedSectionIds = new Set();
    for (const board of boards) {
      const target = positionsById[board.id];
      if (!target) continue;
      overrides.set(board.id, target);
      const gid = current.model.groupOf(board.id);
      if (gid && current.model.sections?.has(gid)) touchedSectionIds.add(gid);
    }
    const mergedById = new Map();
    for (const board of boards) {
      const target = positionsById[board.id];
      if (!target) continue;
      const before = beforeMap?.[board.id] ?? nodeRectOf(existingNodes[board.id]);
      const after = boardLocalPosition(current.model, board, target);
      mergedById.set(board.id, { id: board.id, before, after });
    }
    let expandedAny = false;
    for (const sectionId of touchedSectionIds) {
      const section = current.model.sections.get(sectionId);
      const expandItems = computeSectionExpandItems({ section, model: current.model, existingNodes, boardOverrides: overrides });
      if (!expandItems) continue;
      expandedAny = true;
      for (const item of expandItems) {
        mergedById.set(item.id, item);
      }
    }
    if (!expandedAny) return false;
    await current.boardMoves.moveNodes([...mergedById.values()], etag);
    return true;
  }, []);

  // 总览拖动过程中实时计算画板悬停的目标 Section 高亮。
  const dropTargetId = useMemo(() => {
    if (!boardPreview?.moving || scene.id !== overviewId || !model?.sections?.size) return null;
    const leadId = boardPreview.id ?? (boardPreview.ids ? [...boardPreview.ids][0] : null);
    if (!leadId) return null;
    const leadBoard = model.boards.get(leadId);
    const pos = boardPreview.position ?? boardPreview.positionsById?.[leadId];
    if (!leadBoard || !pos) return null;
    const hit = findContainingSection({ x: pos.x, y: pos.y, w: leadBoard.w, h: leadBoard.h }, model.sections);
    const curGroup = model.groupOf(leadId);
    const curSection = curGroup && !curGroup.startsWith(':') ? curGroup : null;
    return hit && hit.id !== curSection ? hit.id : null;
  }, [boardPreview, scene.id, model]);

  const applyPreview = useCallback(baseScene => {
    let next = baseScene;
    if (sectionPreview) next = mergeSectionPreview(next, sectionPreview, model);
    if (dropTargetId) next = mergeSectionPreview(next, { dropTargetId }, model);
    return next;
  }, [sectionPreview, dropTargetId, model]);

  const isRecapturable = useCallback(pointerId => Boolean(
    gestureRef.current?.pointerId === pointerId && gestureRef.current.dragging,
  ), []);

  const autoArrange = useCallback(async (scopeOverride = null) => {
    const current = stateRef.current;
    if (!current?.model || !current?.boardMoves) return { ok: false, movedCount: 0 };
    const selectedBoards = (current.selectedList ?? []).filter(id => current.model.boards?.has(id));
    let scope = scopeOverride;
    if (!scope) {
      if (selectedBoards.length >= 2) {
        scope = { kind: 'selection', boardIds: selectedBoards };
      } else if (current.selectedList?.length === 1 && current.model.sections?.has(current.selectedList[0])) {
        scope = { kind: 'section', sectionId: current.selectedList[0] };
      } else {
        scope = { kind: 'scene', sceneId: current.scene?.id ?? overviewId };
      }
    } else if (scope.kind === 'selection' && !scope.boardIds?.length) {
      scope = { kind: 'selection', boardIds: selectedBoards };
    } else if (scope.kind === 'scene' && !scope.sceneId) {
      scope = { kind: 'scene', sceneId: current.scene?.id ?? overviewId };
    }
    const plan = planAutoArrange({
      model: current.model,
      links: current.data?.view?.links ?? current.data?.canvas?.links ?? [],
      existingNodes: current.data?.layout?.nodes ?? {},
      scope,
    });
    if (!plan.items.length) return { ok: true, movedCount: 0 };
    await current.boardMoves.moveNodes(plan.items, current.boardMoves.etag);
    return { ok: true, movedCount: plan.movedBoardIds.length };
  }, []);

  return {
    movingSectionId: sectionPreview?.moving ? sectionPreview.id : null,
    drawPreview,
    isActive: Boolean(sectionPreview?.moving || sectionPreview?.resizing || drawPreview),
    hasSection: id => Boolean(stateRef.current?.model?.sections?.has(id)),
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    stopGesture,
    handleKeyDown,
    isRecapturable,
    commitBoardDrop,
    applyPreview,
    createGroup,
    dissolveGroup,
    deleteGroup,
    autoArrange,
    clientToWorld(clientX, clientY) {
      const rect = area.current?.getBoundingClientRect?.();
      const cam = adapter?.getCamera?.() ?? { x: 0, y: 0, s: 1 };
      const zoom = cam.s > 0 ? cam.s : 1;
      if (!rect) return null;
      return { x: cam.x + (clientX - rect.left) / zoom, y: cam.y + (clientY - rect.top) / zoom };
    },
  };
}
