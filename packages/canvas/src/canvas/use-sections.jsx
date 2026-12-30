// @ts-check
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { editingEvent, composingEvent } from '../review/review-shortcuts.mjs';
import { overviewId } from '../workspace/scene-model.mjs';
import { writeMessage } from './canvas-data';
import { boardGrid } from './canvas-guides.mjs';
import { groupBounds } from './board-selection.mjs';
import {
  collectDirectChildren,
  collectSectionBoards,
  collectSectionSnapPeers,
  computeSectionMoveDrag,
  createSectionId,
  findContainingSection,
  mergeSectionPreview,
  nextSectionTitle,
  planMultiSectionMove,
  planSectionDrawPreview,
  planSectionLayoutNodes,
  resizeSectionRect,
  resolveEnterSectionBoards,
  resolveGroupCreationPlan,
  resolveGroupShortcutAction,
  resolveSectionDrawPointerPoint,
  sameRect,
  SECTION_DRAW_MIN_HEIGHT,
  SECTION_DRAW_MIN_WIDTH,
  sectionContentBounds,
  sectionParentOrigin,
} from './section-model.mjs';
import {
  applyExtraPositionsPreview,
  buildTopLevelMoveItems,
  computeTopLevelDragPosition,
  resolveTopLevelDragMembers,
} from './top-level-selection.mjs';
import {
  candidateSectionsForBoard,
  collectExistingIds,
  computeSectionDrawGeometry,
  isSceneContainer,
  openLayerPresent,
  ownerSceneForBoard,
  resolveSectionCreationFrame,
  runAutoArrange,
  runCommitBoardDrop,
} from './use-sections-helpers.mjs';

const SECTION_DRAW_MIN_DRAG = 4;

/**
 * 画布 Section（分组）交互 hook：
 * 负责整组拖动（含对齐磁吸与间距提示）、8 向缩放（双击四边自适应贴合）、自由框选绘制（跟手选框与碰板高亮归入）、
 * 同场景跨组拖入/拖出高亮与归属更新、显式 Section 自动外扩，以及 `⌘G` 成组、`⌘⇧G` 解散和 `⇧S` 绘制分组快捷键。
 */
export function useSections(/** @type {any} */ {
  active, data, model, scene, elements = null, mode, onMode, area, camera, adapter,
  canMoveBoards, selectedList, boardPreview, boardMoves, propertyHistory,
  suppressBoardClick, onSelect, onInspectSection, onStopCamera, onSectionGuides,
}) {
  const [sectionPreview, setSectionPreview] = useState(/** @type {any} */ (null));
  const [drawPreview, setDrawPreview] = useState(/** @type {any} */ (null));
  const [notice, setNotice] = useState('');
  const gestureRef = useRef(/** @type {any} */ (null));
  const noticeTimerRef = useRef(0);
  const stateRef = useRef(/** @type {any} */ (null));
  stateRef.current = {
    active, data, model, scene, elements, mode, onMode, area, camera, adapter, canMoveBoards,
    selectedList, boardMoves, propertyHistory, suppressBoardClick, onSelect,
    onInspectSection, onStopCamera, onSectionGuides,
  };

  const showNotice = useCallback((/** @type {any} */ message) => {
    clearTimeout(noticeTimerRef.current);
    setNotice(message || '');
    if (message) {
      noticeTimerRef.current = setTimeout(() => {
        setNotice((/** @type {any} */ prev) => (prev === message ? '' : prev));
      }, 3500);
    }
  }, []);

  useEffect(() => () => clearTimeout(noticeTimerRef.current), []);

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
    else if (drag.dragging) {
      setSectionPreview(null);
      stateRef.current?.onSectionGuides?.(null);
    }
    return drag;
  }, []);

  useEffect(() => {
    if (!active) stopGesture();
    return () => { stopGesture(); };
  }, [active, stopGesture]);

  const computeDragResult = useCallback((/** @type {any} */ drag) => {
    const zoom = drag.zoom > 0 ? drag.zoom : 1;
    const rawDelta = { x: drag.point.x - drag.origin.x, y: drag.point.y - drag.origin.y };
    const snap = drag.snap;
    if (drag.kind === 'resize') {
      const nextFrame = resizeSectionRect(
        drag.originFrame,
        drag.handle,
        { x: rawDelta.x / zoom, y: rawDelta.y / zoom },
        drag.minBounds,
        { snap },
      );
      return { frame: nextFrame, framesById: null, delta: { x: 0, y: 0 }, alignment: null, spacing: [] };
    }
    if (drag.mixed) {
      return computeTopLevelDragPosition({
        items: drag.mixed.items, sections: drag.sections, originFrames: drag.originFrames, extraItems: drag.mixed.extraItems,
        primary: drag.section, origin: drag.origin, point: drag.point, peers: drag.peers, zoom: drag.zoom, snap: drag.snap, shift: drag.shift,
      });
    }
    return computeSectionMoveDrag(drag);
  }, []);

  const computeDrawGeometry = useCallback((/** @type {any} */ drag) => computeSectionDrawGeometry(drag, stateRef.current), []);

  const schedulePreview = useCallback((/** @type {any} */ drag) => {
    if (drag.frame) return;
    drag.frame = requestAnimationFrame(() => {
      drag.frame = 0;
      const { frame, framesById, extraPositionsById, delta, alignment, spacing } = /** @type {any} */ (computeDragResult(drag));
      setSectionPreview({
        id: drag.section.id,
        ids: drag.sectionIds,
        frame,
        framesById,
        extraPositionsById: extraPositionsById ?? null,
        extraMovingIds: drag.mixed?.extraMovingIds ?? null,
        hasBoards: Boolean(drag.mixed?.hasBoards),
        delta,
        moving: drag.kind === 'move',
        resizing: drag.kind === 'resize',
      });
      stateRef.current?.onSectionGuides?.(drag.kind === 'move' ? { alignment, spacing } : null);
    });
  }, [computeDragResult]);

  const handlePointerDown = useCallback((/** @type {any} */ event, /** @type {any} */ space) => {
    const current = stateRef.current;
    if (!current.canMoveBoards || gestureRef.current || space || !event.isPrimary || event.button !== 0) return false;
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
    /** @type {any} */
    const mixed = !resizeHandle ? resolveTopLevelDragMembers({
      selectedList: current.selectedList, triggerId: id, model: current.model, scene: current.scene,
      boards: current.scene?.boards ?? [], elements: current.elements ?? current.scene?.elements ?? [],
    }) : null;
    const hasMixed = Boolean(mixed?.hasMixedTopLevel);
    const selectedSections = !resizeHandle && current.selectedList?.includes(id)
      ? current.selectedList.map((/** @type {any} */ sid) => current.model?.sections?.get(sid)).filter((/** @type {any} */ sec) => sec?.frame)
      : [];
    const dragSections = hasMixed ? mixed.sections : (selectedSections.length > 1 ? selectedSections : [section]);
    const sectionIds = hasMixed ? mixed.sectionIds : new Set(dragSections.map((/** @type {any} */ sec) => sec.id));
    const originFrames = hasMixed ? mixed.originFrames : new Map(dragSections.map((/** @type {any} */ sec) => [sec.id, { ...sec.frame }]));
    const groupFrame = hasMixed
      ? mixed.groupFrame
      : (dragSections.length > 1 ? groupBounds(dragSections.map((/** @type {any} */ sec) => ({ id: sec.id, ...sec.frame }))) : { ...section.frame });
    const drag = {
      kind: resizeHandle ? 'resize' : 'move',
      handle: resizeHandle?.dataset?.sectionResizeHandle ?? null,
      pointerId: event.pointerId,
      section,
      sections: dragSections,
      sectionIds,
      originFrame: { ...section.frame },
      originFrames,
      groupFrame,
      ...(hasMixed ? { mixed, beforeById: Object.fromEntries(mixed.extraItems.map((/** @type {any} */ item) => [item.id, current.boardMoves.rect?.(item.id) ?? null])) } : {}),
      minBounds: resizeHandle ? sectionContentBounds(boards, { includeHeading: false }) : null,
      peers: resizeHandle ? [] : (hasMixed ? mixed.peers : collectSectionSnapPeers(current.model, current.scene, sectionIds)),
      origin: point,
      point,
      snap: !event.altKey,
      shift: Boolean(event.shiftKey),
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

  const handlePointerMove = useCallback((/** @type {any} */ event) => {
    const drag = gestureRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.pointerType === 'mouse' && event.buttons === 0) {
      stopGesture();
      return;
    }
    drag.point = { x: event.clientX, y: event.clientY };
    drag.snap = !event.altKey;
    drag.shift = Boolean(event.shiftKey);
    if (drag.kind === 'draw') {
      if (!drag.dragging) {
        if (Math.hypot(drag.point.x - drag.origin.x, drag.point.y - drag.origin.y) < SECTION_DRAW_MIN_DRAG) return;
        stateRef.current.onStopCamera?.();
        drag.dragging = true;
        if (stateRef.current.suppressBoardClick) stateRef.current.suppressBoardClick.current = true;
      }
      setDrawPreview(computeDrawGeometry(drag));
      return;
    }
    if (!drag.dragging) {
      if (Math.hypot(drag.point.x - drag.origin.x, drag.point.y - drag.origin.y) < 4) return;
      stateRef.current.onStopCamera?.();
      drag.dragging = true;
      drag.zoom = stateRef.current.camera.current?.zoom || 1;
      if (drag.kind === 'resize' && !stateRef.current.selectedList?.includes(drag.section.id)) {
        stateRef.current.onSelect?.(drag.section.id, true, { shiftKey: false });
      }
      try { drag.viewport?.setPointerCapture?.(drag.pointerId); } catch { /* 忽略 */ }
      if (stateRef.current.suppressBoardClick) stateRef.current.suppressBoardClick.current = true;
    }
    schedulePreview(drag);
  }, [computeDrawGeometry, schedulePreview, stopGesture]);

  const createGroup = useCallback(async (/** @type {any} */ {
    boardIds = null,
    worldPoint = null,
    frame: explicitFrame = null,
    source = 'select',
    blockedCount = 0,
  } = {}) => {
    const current = stateRef.current;
    if (!current.canMoveBoards || current.propertyHistory?.pending || !current.data?.canvas || !current.model) return null;
    const candidateIds = boardIds ?? current.selectedList.filter((/** @type {any} */ id) => current.model.boards.has(id));
    const plan = resolveGroupCreationPlan({
      boardIds: candidateIds,
      model: current.model,
      activeSceneId: current.scene?.id ?? null,
      source,
      blockedCount,
    });
    if (!plan.ok) {
      showNotice(plan.message);
      return null;
    }

    const pickedBoards = plan.boardIds
      .map((/** @type {any} */ id) => current.model.boards.get(id))
      .filter(Boolean);

    const existingIds = collectExistingIds(current.data.canvas);
    const id = createSectionId(existingIds, 'section');
    const title = nextSectionTitle(current.data.canvas.groups ?? []);
    const frame = resolveSectionCreationFrame({ explicitFrame, pickedBoards, worldPoint, current });

    const parentSceneId = plan.parentSceneId ?? undefined;
    const result = await current.propertyHistory.addGroup(
      { id, title, kind: 'section', nav: false, ...(parentSceneId ? { parent: parentSceneId } : {}) },
      frame,
      pickedBoards.map((/** @type {any} */ board) => board.id),
    );
    if (!result?.ok) {
      if (result) {
        current.propertyHistory.report(result);
        showNotice(writeMessage(result));
      }
      return null;
    }
    if (plan.warning) showNotice(plan.warning);
    current.onSelect?.(id, true);
    return id;
  }, [showNotice]);

  const handlePointerUp = useCallback(async (/** @type {any} */ event, /** @type {any} */ options = {}) => {
    if (gestureRef.current?.pointerId !== event.pointerId) return;
    const drag = stopGesture();
    if (!drag) return;
    const current = stateRef.current;
    const lostCapture = Boolean(options?.lostCapture);
    if (drag.kind === 'draw') {
      drag.point = resolveSectionDrawPointerPoint(drag, event, { lostCapture });
      drag.snap = !event.altKey;
      const dist = Math.hypot(drag.point.x - drag.origin.x, drag.point.y - drag.origin.y);
      current.onMode?.('preview');
      if (dist < SECTION_DRAW_MIN_DRAG) return;
      const rawDraw = computeDrawGeometry(drag);
      const drawPlan = planSectionDrawPreview({
        boards: current?.scene?.boards ?? [],
        worldRect: rawDraw.worldRect,
        model: current?.model ?? null,
        minW: SECTION_DRAW_MIN_WIDTH,
        minH: SECTION_DRAW_MIN_HEIGHT,
      });
      let frame = drawPlan.frame;
      if (drawPlan.capturedIds.length === 0 && drag.snap && frame) {
        const align = (/** @type {any} */ value) => Math.round(value / boardGrid) * boardGrid;
        const x = align(rawDraw.worldRect.x);
        const y = align(rawDraw.worldRect.y);
        const w = Math.max(SECTION_DRAW_MIN_WIDTH, align(rawDraw.worldRect.x + rawDraw.worldRect.w) - x);
        const h = Math.max(SECTION_DRAW_MIN_HEIGHT, align(rawDraw.worldRect.y + rawDraw.worldRect.h) - y);
        frame = { x, y, w, h };
      }
      await createGroup({
        boardIds: drawPlan.capturedIds,
        frame,
        source: 'draw',
        blockedCount: drawPlan.blockedIds.length,
      });
      return;
    }
    if (!drag.dragging) return;
    drag.point = resolveSectionDrawPointerPoint(drag, event, { lostCapture });
    drag.snap = !event.altKey;
    drag.shift = Boolean(event.shiftKey);
    const { frame: nextFrame, delta } = computeDragResult(drag);
    if (sameRect(drag.originFrame, nextFrame)) return;

    const existingNodes = current.data?.layout?.nodes ?? {};
    if (drag.kind === 'move' && drag.mixed) {
      const items = buildTopLevelMoveItems({
        sections: drag.sections, originFrames: drag.originFrames, boards: drag.mixed.boards,
        elements: drag.mixed.elements, delta, beforeById: drag.beforeById, model: current.model, existingNodes,
      });
      if (items.length) await current.boardMoves.moveNodes(items, drag.etag);
      return;
    }
    if (drag.kind === 'move' && drag.sections?.length > 1) {
      const items = planMultiSectionMove({
        sections: drag.sections,
        originFrames: drag.originFrames,
        delta,
        model: current.model,
        existingNodes,
      });
      if (items.length) await current.boardMoves.moveNodes(items, drag.etag);
      return;
    }

    const section = current.model?.sections?.get(drag.section.id) ?? drag.section;
    const directChildren = collectDirectChildren(current.model, section.id);
    const items = planSectionLayoutNodes({
      section,
      nextFrame,
      directChildren,
      existingNodes,
      shiftChildrenBy: drag.kind === 'move' ? delta : { x: 0, y: 0 },
      parentOrigin: sectionParentOrigin(current.model, section),
    });
    await current.boardMoves.moveNodes(items, drag.etag);
  }, [computeDragResult, computeDrawGeometry, createGroup, stopGesture]);

  const handleKeyDown = useCallback((/** @type {any} */ event) => {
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

  const dissolveGroup = useCallback(async (/** @type {any} */ id) => {
    const current = stateRef.current;
    if (!current.canMoveBoards || !id || current.propertyHistory?.pending) return null;
    const result = await current.propertyHistory.dissolveGroup(id);
    if (result?.ok) {
      if (current.selectedList.includes(id)) current.onSelect?.(null, true);
    } else if (result) {
      current.propertyHistory.report(result);
      showNotice(writeMessage(result));
    }
    return result;
  }, [showNotice]);

  const deleteGroup = useCallback(async (/** @type {any} */ id) => {
    const current = stateRef.current;
    if (!current.canMoveBoards || !id || current.propertyHistory?.pending) return null;
    const result = await current.propertyHistory.deleteGroup(id);
    if (result?.ok) {
      if (current.selectedList.includes(id)) current.onSelect?.(null, true);
    } else if (result) {
      current.propertyHistory.report(result);
      showNotice(writeMessage(result));
    }
    return result;
  }, [showNotice]);

  // ⌘G / Ctrl+G 成组（选中 1+ 画板），⌘⇧G / Ctrl+Shift+G 解散分组（单选 Section）；Shift+S 切换自由框选绘制分组模式；Enter 选中分组内全部画板。
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (/** @type {any} */ event) => {
      if (event.defaultPrevented || event.repeat || composingEvent(event) || editingEvent(event) || openLayerPresent()) return;
      const current = stateRef.current;
      if (event.key === 'Enter' && !event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
        if (current.mode !== 'preview') return;
        if (event.target?.closest?.('[data-canvas-controls], button:not(.section-title-btn), a, [role="button"]:not(.section-title-btn)')) return;
        const boardIds = resolveEnterSectionBoards({ selectedList: current.selectedList, model: current.model });
        if (!boardIds) return;
        event.preventDefault();
        event.stopPropagation();
        current.onSelect?.(boardIds, true);
        return;
      }
      if (!current.canMoveBoards) return;
      const key = event.key.toLowerCase();
      if (!event.altKey && event.metaKey !== event.ctrlKey && key === 'g') {
        if (current.mode !== 'preview') return;
        const action = resolveGroupShortcutAction({
          selectedList: current.selectedList,
          model: current.model,
          shift: event.shiftKey,
        });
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
    const updateDragModifier = (/** @type {any} */ event) => {
      const drag = gestureRef.current;
      if (!drag?.dragging || drag.kind !== 'move') return;
      if (event.key === 'Alt' && drag.snap !== !event.altKey) {
        drag.snap = !event.altKey;
        schedulePreview(drag);
      } else if (event.key === 'Shift' && drag.shift !== Boolean(event.shiftKey)) {
        drag.shift = Boolean(event.shiftKey);
        schedulePreview(drag);
      }
    };
    window.addEventListener('keydown', updateDragModifier);
    window.addEventListener('keyup', updateDragModifier);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keydown', updateDragModifier);
      window.removeEventListener('keyup', updateDragModifier);
    };
  }, [active, createGroup, dissolveGroup, schedulePreview]);

  // 拖动画板落位时：总览或场景视角下支持同场景跨 Section 拖入/拖出改归属；显式 Section 内超出边界则自动外扩。
  const commitBoardDrop = useCallback((/** @type {any} */ payload) => runCommitBoardDrop(stateRef.current, payload, showNotice), [showNotice]);

  // 拖动过程中实时计算画板悬停的同场景目标 Section 高亮。
  const dropTargetId = useMemo(() => {
    if (!boardPreview?.moving || boardPreview?.hasElements || boardPreview?.hasSections || !model?.sections?.size) return null;
    if (scene.id !== overviewId && !isSceneContainer(model, scene.id)) return null;
    const leadId = boardPreview.id ?? (boardPreview.ids ? [...boardPreview.ids][0] : null);
    if (!leadId) return null;
    const leadBoard = model.boards.get(leadId);
    const pos = boardPreview.position ?? boardPreview.positionsById?.[leadId];
    if (!leadBoard || !pos) return null;
    const ownerSceneId = ownerSceneForBoard(model, scene.id, leadId);
    const candidates = candidateSectionsForBoard(model, ownerSceneId);
    const hit = findContainingSection({ x: pos.x, y: pos.y, w: leadBoard.w, h: leadBoard.h }, candidates);
    const curSection = model.sectionOf ? (model.sectionOf(leadId) ?? null) : null;
    return hit && hit.id !== curSection ? hit.id : null;
  }, [boardPreview, scene.id, model]);

  const applyPreview = useCallback((/** @type {any} */ baseScene, /** @type {any} */ extraSectionPreview = null) => {
    let next = baseScene;
    if (sectionPreview) next = mergeSectionPreview(next, sectionPreview, model);
    if (extraSectionPreview) next = mergeSectionPreview(next, extraSectionPreview, model);
    if (sectionPreview?.extraPositionsById) next = applyExtraPositionsPreview(next, sectionPreview.extraPositionsById);
    if (dropTargetId) next = mergeSectionPreview(next, { dropTargetId }, model);
    return next;
  }, [sectionPreview, dropTargetId, model]);

  const isRecapturable = useCallback((/** @type {any} */ pointerId) => Boolean(
    gestureRef.current?.pointerId === pointerId && gestureRef.current.dragging,
  ), []);

  const autoArrange = useCallback((/** @type {any} */ scopeOverride = null) => runAutoArrange(stateRef.current, scopeOverride), []);

  const fitSectionToContent = useCallback(async (/** @type {any} */ id) => {
    const current = stateRef.current;
    if (!current?.canMoveBoards || !current?.model || !current?.boardMoves || !id) return false;
    const section = current.model.sections?.get(id);
    if (!section?.frame) return false;
    const boards = collectSectionBoards(current.model, id);
    const bounds = sectionContentBounds(boards, { includeHeading: false });
    if (!bounds) return false;
    const left = Math.floor(bounds.x / boardGrid) * boardGrid;
    const top = Math.floor(bounds.y / boardGrid) * boardGrid;
    const right = Math.ceil((bounds.x + bounds.w) / boardGrid) * boardGrid;
    const bottom = Math.ceil((bounds.y + bounds.h) / boardGrid) * boardGrid;
    const nextFrame = {
      x: left,
      y: top,
      w: Math.max(SECTION_DRAW_MIN_WIDTH, right - left),
      h: Math.max(SECTION_DRAW_MIN_HEIGHT, bottom - top),
    };
    if (sameRect(section.frame, nextFrame)) return false;
    const directChildren = collectDirectChildren(current.model, section.id);
    const existingNodes = current.data?.layout?.nodes ?? {};
    const items = planSectionLayoutNodes({
      section,
      nextFrame,
      directChildren,
      existingNodes,
      shiftChildrenBy: { x: 0, y: 0 },
      parentOrigin: sectionParentOrigin(current.model, section),
    });
    if (!items.length) return false;
    await current.boardMoves.moveNodes(items, current.boardMoves.etag);
    return true;
  }, []);

  return {
    movingSectionId: sectionPreview?.moving
      ? (sectionPreview.ids?.size > 1 ? sectionPreview.ids : sectionPreview.id)
      : null,
    movingIds: sectionPreview?.moving
      ? new Set([...(sectionPreview.ids ?? []), ...(sectionPreview.extraMovingIds ?? [])])
      : null,
    hasMovingBoards: Boolean(sectionPreview?.moving && sectionPreview?.hasBoards),
    drawPreview,
    notice,
    isActive: Boolean(sectionPreview?.moving || sectionPreview?.resizing || drawPreview),
    hasSection: (/** @type {any} */ id) => Boolean(stateRef.current?.model?.sections?.has(id)),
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
    fitSectionToContent,
    autoArrange,
    clientToWorld(/** @type {any} */ clientX, /** @type {any} */ clientY) {
      const rect = area.current?.getBoundingClientRect?.();
      const cam = adapter?.getCamera?.() ?? { x: 0, y: 0, s: 1 };
      const zoom = cam.s > 0 ? cam.s : 1;
      if (!rect) return null;
      return { x: cam.x + (clientX - rect.left) / zoom, y: cam.y + (clientY - rect.top) / zoom };
    },
  };
}
