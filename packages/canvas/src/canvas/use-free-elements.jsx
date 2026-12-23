import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { editingEvent } from '../review/review-tools';
import { overviewId } from '../workspace/scene-model.mjs';
import { projectUrl } from './project-path.mjs';
import {
  applyPendingTextPatch,
  buildGroupMoveItems,
  canHandleCanvasPaste,
  clampFontSize,
  clampFreeText,
  commitFreeTextDraft,
  computeAutoTextHeight,
  computeFreeElementMovePosition,
  computeGroupDragPosition,
  createFreeElementId,
  DEFAULT_FREE_TEXT_WIDTH,
  extractClipboardPayload,
  hasLaidOutWorkspace,
  initialImageSize,
  initialTextSize,
  isDraftPersisted,
  isFixedWidthText,
  isUntouchedAutoWidth,
  MAX_FREE_TEXT_LENGTH,
  measureFreeTextNatural,
  MIN_FREE_TEXT_WIDTH,
  oneLineTextHeight,
  renderedTextWidth,
  resizeFreeElement,
  resizeTextWidth,
  resolveGroupDragMembers,
  resolvePasteWorldPoint,
  shouldBlurEditorOnCanvasPointerDown,
  shouldClearPendingTextPatch,
  shouldStopElementGestureOnMove,
  withMeasuredScene,
} from './free-elements-model.mjs';
import { populateEditorDom } from './free-text-markdown.mjs';
import { buildTopLevelMoveItems, computeTopLevelDragPosition, resolveTopLevelDragMembers } from './top-level-selection.mjs';

function openLayerPresent() {
  if (typeof document === 'undefined') return false;
  const role = ':is([role="menu"],[role="dialog"],[role="listbox"])';
  return Boolean(document.querySelector('dialog[open], [popover]:popover-open' + role + ', [popover]:popover-open ' + role));
}

function measureImageFile(file) {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ naturalWidth: img.naturalWidth || 320, naturalHeight: img.naturalHeight || 240 });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({ naturalWidth: 320, naturalHeight: 240 });
    };
    img.src = url;
  });
}

async function uploadPastedImage(file) {
  const response = await fetch(projectUrl('/api/assets'), {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'image/png' },
    body: file,
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.message || '图片上传失败');
  }
  return response.json();
}

function measureTextBoxHeight(text, width, fontSize = 16, container = null) {
  if (typeof document === 'undefined' || !document.body) {
    return initialTextSize(text, fontSize).h;
  }
  const host = container?.closest?.('.workspace') ?? document.body;
  const mirror = document.createElement('div');
  mirror.className = 'canvas-free-text-body';
  mirror.setAttribute('aria-hidden', 'true');
  Object.assign(mirror.style, {
    position: 'fixed',
    left: '-99999px',
    top: '0',
    visibility: 'hidden',
    pointerEvents: 'none',
    width: `${width}px`,
    height: 'auto',
    minHeight: '0',
    fontSize: `${fontSize}px`,
  });
  if (text) {
    populateEditorDom(mirror, String(text), document);
  } else {
    mirror.textContent = ' ';
  }
  host.appendChild(mirror);
  const measured = mirror.getBoundingClientRect().height || mirror.scrollHeight;
  mirror.remove();
  return computeAutoTextHeight(measured, { minH: oneLineTextHeight(fontSize) });
}

/**
 * 文本在给定最大宽度下的渲染宽度与自适应高度（高度按渲染宽度排版）。
 */
function measureTextLayout(text, maxWidth, fontSize = 16, container = null) {
  const width = renderedTextWidth(measureFreeTextNatural(text, fontSize), maxWidth);
  return { w: width, h: measureTextBoxHeight(text, width, fontSize, container) };
}

/**
 * 文本元素按实测渲染宽度的场景视图（几何用），最大宽度仍在 maxW。
 * 首次渲染早于 DOM 挂载时只能退回估算：挂载后若仍有估算值则重测一次（有上限，防止隐藏工作区下循环）。
 */
function useMeasuredTextScene(scene) {
  const [measureEpoch, setMeasureEpoch] = useState(0);
  const remeasures = useRef(0);
  const { measured, estimated } = useMemo(() => {
    let usedEstimate = false;
    const next = withMeasuredScene(scene, el =>
      measureFreeTextNatural(el.text, el.fontSize ?? 16, { onEstimate: () => { usedEstimate = true; } }),
    );
    return { measured: next, estimated: usedEstimate };
  }, [scene, measureEpoch]);
  useLayoutEffect(() => {
    if (!estimated) {
      remeasures.current = 0;
      return;
    }
    if (remeasures.current < 3 && hasLaidOutWorkspace()) {
      remeasures.current += 1;
      setMeasureEpoch(epoch => epoch + 1);
    }
  }, [measured, estimated]);
  return measured;
}

export function useFreeElements({
  active,
  data = null,
  scene: rawScene,
  model,
  mode,
  onMode,
  area,
  adapter,
  lastPointer,
  history,
  boardMoves,
  selectedList = [],
  selectedSet = null,
  suppressBoardClick = null,
  onSelect,
  onElementPreview,
  canEditCanvas = true,
}) {
  const scene = useMeasuredTextScene(rawScene);
  const [editingElementId, setEditingElementId] = useState(null);
  const [draftElement, setDraftElement] = useState(null);
  const [draftSelected, setDraftSelected] = useState(false);
  const [pendingTextPatch, setPendingTextPatch] = useState(null);
  const [pasteNotice, setPasteNotice] = useState('');
  const gestureRef = useRef(null);
  const frameRef = useRef(0);

  const latestRef = useRef({});
  latestRef.current = { active, data, scene, model, mode, onMode, area, adapter, lastPointer, history, boardMoves, selectedList, selectedSet, suppressBoardClick, onSelect, draftElement, canEditCanvas };

  const clearDraftSelection = useCallback(() => setDraftSelected(false), []);

  // 已落盘且已落位的草稿或已有文本覆盖同步到位后自动清除乐观过渡态，避免提前消失、跳回 (0,0) 或闪回旧内容。
  useEffect(() => {
    if (!draftElement || editingElementId === draftElement.id) return;
    if (isDraftPersisted(rawScene?.elements, draftElement.id)) {
      setDraftElement(old => (old?.id === draftElement.id ? null : old));
      setDraftSelected(false);
    }
  }, [draftElement, editingElementId, rawScene?.elements]);

  useEffect(() => {
    if (shouldClearPendingTextPatch(pendingTextPatch, rawScene?.elements)) {
      setPendingTextPatch(old => (old === pendingTextPatch ? null : old));
    }
  }, [pendingTextPatch, rawScene?.elements]);

  const displayScene = useMemo(
    () => applyPendingTextPatch(scene, pendingTextPatch),
    [pendingTextPatch, scene],
  );

  useEffect(() => () => cancelAnimationFrame(frameRef.current), []);

  useEffect(() => {
    if (!pasteNotice) return;
    const timer = setTimeout(() => setPasteNotice(''), 3200);
    return () => clearTimeout(timer);
  }, [pasteNotice]);

  useEffect(() => {
    async function onPaste(event) {
      const current = latestRef.current;
      if (!current.canEditCanvas || !canHandleCanvasPaste(event, {
        active: current.active,
        hasOpenLayer: openLayerPresent(),
        isEditing: editingEvent(event),
      })) return;
      const payload = extractClipboardPayload(event.clipboardData);
      if (!payload) return;
      event.preventDefault();

      const viewport = current.area.current;
      if (!viewport || !current.history) return;
      if (current.history.pending) {
        setPasteNotice('正在保存上一次修改，请稍后再粘贴。');
        return;
      }
      const point = resolvePasteWorldPoint({
        pointer: current.lastPointer.current,
        viewportRect: viewport.getBoundingClientRect(),
        camera: current.adapter.getCamera(),
      });
      const sceneScope = current.scene.id !== overviewId ? { scene: current.scene.id } : {};

      if (payload.kind === 'image') {
        try {
          const [{ naturalWidth, naturalHeight }, uploaded] = await Promise.all([
            measureImageFile(payload.file),
            uploadPastedImage(payload.file),
          ]);
          const { w, h } = initialImageSize(naturalWidth, naturalHeight);
          const id = createFreeElementId('img');
          const rect = { x: Math.round(point.x - w / 2), y: Math.round(point.y - h / 2), w, h };
          const outcome = await current.history.addElement({
            id,
            kind: 'image',
            ...sceneScope,
            src: uploaded.src,
            naturalWidth,
            naturalHeight,
          }, rect);
          if (outcome?.ok) current.onSelect?.(id, true);
          else if (outcome) current.history.report(outcome);
        } catch (error) {
          setPasteNotice(error?.message || '粘贴图片失败');
        }
        return;
      }

      if (payload.kind === 'text') {
        const { text, truncated } = clampFreeText(payload.text);
        const { w: renderW, h } = measureTextLayout(text, DEFAULT_FREE_TEXT_WIDTH, 16, viewport);
        const id = createFreeElementId('txt');
        // 粘贴文本默认自动宽度（不落盘 w），按渲染宽度居中；后续拖动手柄后转为固定宽度。
        const rect = { x: Math.round(point.x - renderW / 2), y: Math.round(point.y - h / 2), h };
        const outcome = await current.history.addElement({
          id,
          kind: 'text',
          ...sceneScope,
          text,
        }, rect);
        if (outcome?.ok) {
          current.onSelect?.(id, true);
          if (truncated) setPasteNotice(`文本超过 ${MAX_FREE_TEXT_LENGTH} 字上限，已自动截断。`);
        } else if (outcome) current.history.report(outcome);
      }
    }

    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  const startTextAtClientPoint = useCallback((clientX, clientY) => {
    const viewport = area.current;
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    const cam = adapter.getCamera();
    const x = Math.round(cam.x + (clientX - rect.left) / cam.s);
    const y = Math.round(cam.y + (clientY - rect.top) / cam.s);
    const id = createFreeElementId('txt');
    const draft = {
      id,
      kind: 'text',
      type: 'element',
      fixedWidth: false,
      ...(scene.id !== overviewId ? { scene: scene.id } : {}),
      text: '',
      x,
      y,
      w: MIN_FREE_TEXT_WIDTH,
      h: oneLineTextHeight(),
    };
    setDraftElement(draft);
    setDraftSelected(true);
    setEditingElementId(id);
    onSelect?.(id, true);
  }, [adapter, area, onSelect, scene.id]);

  const refocusCanvasIfNeeded = useCallback(() => {
    if (typeof document === 'undefined') return;
    const activeEl = document.activeElement;
    if (!activeEl || activeEl === document.body || activeEl.matches?.('[data-testid="free-text-editor"]') || activeEl.closest?.('[data-testid="free-text-editor"]')) {
      latestRef.current.area?.current?.focus?.({ preventScroll: true });
    }
  }, []);

  const onCommitElementText = useCallback(async (id, nextText) => {
    setEditingElementId(null);
    const draft = latestRef.current.draftElement;
    if (draft?.id === id) {
      await commitFreeTextDraft({
        draft,
        nextText,
        measureLayout: (value, fontSize) => measureTextLayout(value, DEFAULT_FREE_TEXT_WIDTH, fontSize, latestRef.current.area?.current),
        setDraftElement,
        setDraftSelected,
        onMode: latestRef.current.onMode,
        onSelect: latestRef.current.onSelect,
        refocus: refocusCanvasIfNeeded,
        history: latestRef.current.history,
        getElements: () => latestRef.current.scene?.elements ?? [],
        onTruncated: () => setPasteNotice(`文本超过 ${MAX_FREE_TEXT_LENGTH} 字上限，已自动截断。`),
      });
      return;
    }

    const existing = (latestRef.current.scene?.elements ?? []).find(item => item.id === id);
    if (!existing) return;
    if (!nextText.trim()) {
      const outcome = await latestRef.current.history?.deleteElements([id]);
      if (outcome?.ok) {
        latestRef.current.onSelect?.(null, true);
        refocusCanvasIfNeeded();
      } else if (outcome) latestRef.current.history?.report(outcome);
      return;
    }
    latestRef.current.onSelect?.(id, true);
    refocusCanvasIfNeeded();
    const { text, truncated } = clampFreeText(nextText);
    const fontSize = existing.fontSize ?? 16;
    const isFixed = isFixedWidthText(existing);
    const measured = isFixed ? null : measureTextLayout(text, DEFAULT_FREE_TEXT_WIDTH, fontSize, latestRef.current.area?.current);
    const nextW = isFixed ? existing.w : measured.w;
    const nextH = isFixed
      ? measureTextBoxHeight(text, existing.w, fontSize, latestRef.current.area?.current)
      : measured.h;
    if (text !== existing.text || nextH !== existing.h) {
      const changes = text !== existing.text ? { text } : {};
      const layoutPatch = nextH !== existing.h ? { h: nextH } : null;
      const patch = { id, text, w: nextW, h: nextH, settled: false };
      setPendingTextPatch(patch);
      try {
        const outcome = await latestRef.current.history?.updateElement(id, changes, layoutPatch);
        if (outcome?.ok) {
          patch.settled = true;
          if (truncated) setPasteNotice(`文本超过 ${MAX_FREE_TEXT_LENGTH} 字上限，已自动截断。`);
          const latestEl = (latestRef.current.scene?.elements ?? []).find(el => el?.id === id);
          if (!latestEl || (latestEl.text === text && latestEl.h === nextH)) {
            setPendingTextPatch(old => (old === patch ? null : old));
          }
        } else {
          setPendingTextPatch(old => (old === patch ? null : old));
          if (outcome) latestRef.current.history?.report(outcome);
        }
      } catch (error) {
        setPendingTextPatch(old => (old === patch ? null : old));
        throw error;
      }
    }
  }, [refocusCanvasIfNeeded]);

  // 字号调整：新建草稿直接改草稿；已落盘文本走属性历史 updateElement（高度按新字号重算，撤销重做一致）。
  // 连续点击合并为「最后一次目标值」串行应用，避免被「正在保存另一项修改」吞掉。
  const fontJob = useRef({ running: false, next: null });
  const setFontSize = useCallback(async (ids, value) => {
    const size = clampFontSize(value);
    const draft = latestRef.current.draftElement;
    if (draft && ids.includes(draft.id)) {
      setDraftElement(old => (old ? { ...old, fontSize: size } : old));
      return;
    }
    const job = fontJob.current;
    job.next = { ids, size };
    if (job.running) return;
    job.running = true;
    try {
      while (job.next) {
        const { ids: targets, size: target } = job.next;
        job.next = null;
        for (const id of targets) {
          const existing = (latestRef.current.scene?.elements ?? []).find(item => item.id === id);
          if (!existing || existing.kind !== 'text' || (existing.fontSize ?? 16) === target) continue;
          const h = isFixedWidthText(existing)
            ? measureTextBoxHeight(existing.text, existing.w, target, latestRef.current.area?.current)
            : measureTextLayout(existing.text, DEFAULT_FREE_TEXT_WIDTH, target, latestRef.current.area?.current).h;
          let outcome = await latestRef.current.history?.updateElement(id, { fontSize: target }, { h });
          // 上一项保存尚未结束（属性历史串行）：稍等重试，避免点击被吞。
          for (let retry = 0; retry < 20 && outcome && !outcome.ok &&
            outcome.diagnostics?.some(item => item.message === '正在保存另一项修改。'); retry++) {
            await new Promise(resolve => setTimeout(resolve, 100));
            outcome = await latestRef.current.history?.updateElement(id, { fontSize: target }, { h });
          }
          if (outcome && !outcome.ok) latestRef.current.history?.report(outcome);
          await new Promise(resolve => setTimeout(resolve, 30));
        }
      }
    } finally {
      job.running = false;
    }
  }, []);

  const resetTextAutoWidth = useCallback(async ids => {
    const targets = Array.isArray(ids) ? ids : [ids];
    const current = latestRef.current;
    for (const id of targets) {
      const existing = (current.scene?.elements ?? []).find(item => item.id === id);
      if (!existing || existing.kind !== 'text' || !isFixedWidthText(existing)) continue;
      const { h } = measureTextLayout(existing.text, DEFAULT_FREE_TEXT_WIDTH, existing.fontSize ?? 16, current.area?.current);
      const beforeRect = { x: existing.x, y: existing.y, w: existing.w, h: existing.h };
      const afterRect = { x: existing.x, y: existing.y, h };
      await current.boardMoves?.moveElement(
        existing,
        beforeRect,
        afterRect,
        current.boardMoves?.etag,
        current.boardMoves?.rect?.(existing.id) ?? null,
      );
    }
  }, []);

  const onCancelElementEdit = useCallback(id => {
    setEditingElementId(null);
    if (latestRef.current.draftElement?.id === id) {
      setDraftElement(null);
      setDraftSelected(false);
      latestRef.current.onMode?.('preview');
      latestRef.current.onSelect?.(null, true);
      refocusCanvasIfNeeded();
      return;
    }
    const existing = (latestRef.current.scene?.elements ?? []).find(item => item.id === id);
    if (existing) latestRef.current.onSelect?.(id, true);
    refocusCanvasIfNeeded();
  }, [refocusCanvasIfNeeded]);

  function startElementDrag(event, element) {
    if (gestureRef.current || !event.isPrimary || event.button !== 0) return false;
    const allElements = scene.elements ?? [];
    const mixed = resolveTopLevelDragMembers({ selectedList, selectedSet, triggerId: element.id, model, scene, boards: scene.boards ?? [], elements: allElements });
    const group = mixed?.hasSections ? mixed : resolveGroupDragMembers({ selectedList, selectedSet, triggerId: element.id, boards: scene.boards ?? [], elements: allElements });
    const peers = group?.hasSections
      ? group.peers
      : group
        ? [...(scene.boards ?? []), ...allElements].filter(item => !group.movingIds.has(item.id))
        : [...(scene.boards ?? []), ...allElements.filter(item => item.id !== element.id)];
    const beforeById = group
      ? Object.fromEntries((group.hasSections ? group.extraItems : group.items).map(item => [item.id, boardMoves?.rect?.(item.id) ?? null]))
      : null;
    gestureRef.current = {
      kind: 'move',
      pointerId: event.pointerId,
      element,
      group,
      beforeById,
      peers,
      origin: { x: event.clientX, y: event.clientY },
      point: { x: event.clientX, y: event.clientY },
      zoom: adapter.getCamera().s,
      etag: boardMoves?.etag,
      baseline: boardMoves?.rect?.(element.id) ?? null,
      snap: !event.altKey,
      shift: Boolean(event.shiftKey),
      dragging: false,
    };
    return true;
  }

  function startElementResize(event, element, handle) {
    if (gestureRef.current || !event.isPrimary || event.button !== 0) return;
    gestureRef.current = {
      kind: 'resize',
      pointerId: event.pointerId,
      element,
      handle,
      naturalW: element.kind === 'text'
        ? (element.naturalW ?? measureFreeTextNatural(element.text, element.fontSize ?? 16))
        : undefined,
      origin: { x: event.clientX, y: event.clientY },
      point: { x: event.clientX, y: event.clientY },
      zoom: adapter.getCamera().s,
      etag: boardMoves?.etag,
      baseline: boardMoves?.rect?.(element.id) ?? null,
      lockAspect: element.kind === 'image',
      dragging: true,
    };
    area.current?.setPointerCapture?.(event.pointerId);
  }

  function resizeGeometry(g, delta) {
    if (g.element.kind !== 'text') {
      return resizeFreeElement(g.element, g.handle, delta, g.zoom, { lockAspect: g.lockAspect, minW: 24, minH: 24 });
    }
    const fontSize = g.element.fontSize ?? 16;
    return resizeTextWidth(g.element, g.handle, delta, g.zoom, {
      naturalW: g.naturalW,
      minW: MIN_FREE_TEXT_WIDTH,
      minH: oneLineTextHeight(g.element.fontSize),
      measureHeight: renderW => measureTextBoxHeight(g.element.text, renderW, fontSize, area.current),
    });
  }

  function scheduleElementPreview(gesture) {
    if (frameRef.current) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0;
      const g = gestureRef.current;
      if (!g || !g.dragging) return;
      const delta = { x: g.point.x - g.origin.x, y: g.point.y - g.origin.y };
      if (g.kind === 'resize') {
        const next = resizeGeometry(g, delta);
        onElementPreview?.({ id: g.element.id, ...next, alignment: null, spacing: [] });
      } else if (g.group?.hasSections) {
        const res = computeTopLevelDragPosition({ items: g.group.items, sections: g.group.sections, originFrames: g.group.originFrames, extraItems: g.group.extraItems, primary: g.element, origin: g.origin, point: g.point, peers: g.peers, zoom: g.zoom, snap: g.snap, shift: g.shift });
        onElementPreview?.({ ids: g.group.movingIds, positionsById: res.positionsById, moving: true, hasBoards: g.group.hasBoards, hasElements: true, hasSections: true, sectionIds: res.sectionIds, sectionPreview: res.sectionPreview, alignment: res.alignment, spacing: res.spacing });
      } else if (g.group) {
        const { positionsById, alignment, spacing } = computeGroupDragPosition({
          items: g.group.items,
          primary: g.element,
          origin: g.origin,
          point: g.point,
          peers: g.peers,
          zoom: g.zoom,
          snap: g.snap,
          shift: g.shift,
        });
        onElementPreview?.({
          ids: g.group.movingIds,
          positionsById,
          moving: true,
          hasBoards: g.group.hasBoards,
          hasElements: true,
          alignment,
          spacing,
        });
      } else {
        const { position, alignment, spacing } = computeFreeElementMovePosition(
          g.element, g.origin, g.point, g.peers, g.zoom, { snap: g.snap, shift: g.shift },
        );
        onElementPreview?.({
          id: g.element.id,
          x: position.x,
          y: position.y,
          w: g.element.w,
          h: g.element.h,
          alignment,
          spacing,
        });
      }
    });
  }

  const schedulePreviewRef = useRef(null);
  schedulePreviewRef.current = scheduleElementPreview;

  useEffect(() => {
    if (!active) return;
    const updateModifier = event => {
      const g = gestureRef.current;
      if (!g?.dragging || g.kind !== 'move') return;
      if (event.key === 'Alt' && g.snap !== !event.altKey) {
        g.snap = !event.altKey;
        schedulePreviewRef.current?.(g);
      } else if (event.key === 'Shift' && g.shift !== Boolean(event.shiftKey)) {
        g.shift = Boolean(event.shiftKey);
        schedulePreviewRef.current?.(g);
      }
    };
    window.addEventListener('keydown', updateModifier);
    window.addEventListener('keyup', updateModifier);
    return () => {
      window.removeEventListener('keydown', updateModifier);
      window.removeEventListener('keyup', updateModifier);
    };
  }, [active]);

  function moveElementGesture(event) {
    const g = gestureRef.current;
    if (!g || g.pointerId !== event.pointerId) return false;
    if (shouldStopElementGestureOnMove(g, event)) {
      stopElementGesture();
      return false;
    }
    g.point = { x: event.clientX, y: event.clientY };
    g.snap = !event.altKey;
    g.shift = Boolean(event.shiftKey);
    if (g.kind === 'resize') {
      g.lockAspect = g.element.kind === 'image';
    }
    if (!g.dragging) {
      if (Math.hypot(g.point.x - g.origin.x, g.point.y - g.origin.y) < 4) return true;
      g.dragging = true;
      area.current?.setPointerCapture?.(event.pointerId);
      if (g.group) {
        if (suppressBoardClick) suppressBoardClick.current = true;
      } else {
        onSelect?.(g.element.id, true);
      }
    }
    scheduleElementPreview(g);
    return true;
  }

  function stopElementGesture({ keepPreview = false } = {}) {
    const g = gestureRef.current;
    if (!g) return null;
    gestureRef.current = null;
    cancelAnimationFrame(frameRef.current);
    frameRef.current = 0;
    if (area.current?.hasPointerCapture?.(g.pointerId)) {
      area.current.releasePointerCapture(g.pointerId);
    }
    if (!keepPreview) onElementPreview?.(null);
    return g;
  }

  async function endElementGesture(event) {
    const g = gestureRef.current;
    if (!g || g.pointerId !== event.pointerId) return false;
    // 松手后保留预览（与画板拖动一致），待布局保存并刷新后再清除，避免保存期间弹回旧位置。
    // 快速一拽时可能没有足够的 pointermove：松手时按抬起点补激活移动（≥4px），否则视为点击。
    const lateMove = !g.dragging && g.kind === 'move' &&
      Math.hypot(event.clientX - g.origin.x, event.clientY - g.origin.y) >= 4;
    stopElementGesture({ keepPreview: g.dragging || lateMove });
    if (!g.dragging && !lateMove) return true;
    if (lateMove) {
      if (g.group) {
        if (suppressBoardClick) suppressBoardClick.current = true;
      } else {
        onSelect?.(g.element.id, true);
      }
    }
    if (g.group?.hasSections) {
      const { delta: moveDelta } = computeTopLevelDragPosition({ items: g.group.items, sections: g.group.sections, originFrames: g.group.originFrames, primary: g.element, origin: g.origin, point: { x: event.clientX, y: event.clientY }, peers: g.peers, zoom: g.zoom, snap: !event.altKey, shift: Boolean(event.shiftKey) });
      if (moveDelta.x === 0 && moveDelta.y === 0) { onElementPreview?.(null); return true; }
      const items = buildTopLevelMoveItems({ sections: g.group.sections, originFrames: g.group.originFrames, boards: g.group.boards, elements: g.group.elements, delta: moveDelta, beforeById: g.beforeById, model: latestRef.current.model, existingNodes: latestRef.current.data?.layout?.nodes ?? {} });
      const saving = boardMoves?.moveNodes(items, g.etag);
      onElementPreview?.(null);
      await saving;
      return true;
    }
    if (g.group) {
      const { delta: moveDelta } = computeGroupDragPosition({
        items: g.group.items,
        primary: g.element,
        origin: g.origin,
        point: { x: event.clientX, y: event.clientY },
        peers: g.peers,
        zoom: g.zoom,
        snap: !event.altKey,
        shift: Boolean(event.shiftKey),
      });
      if (moveDelta.x === 0 && moveDelta.y === 0) {
        onElementPreview?.(null);
        return true;
      }
      const items = buildGroupMoveItems({
        boards: g.group.boards,
        elements: g.group.elements,
        delta: moveDelta,
        beforeById: g.beforeById,
        model: latestRef.current.model,
      });
      const saving = boardMoves?.moveNodes(items, g.etag);
      onElementPreview?.(null);
      await saving;
      return true;
    }
    const delta = { x: event.clientX - g.origin.x, y: event.clientY - g.origin.y };
    const isAutoText = g.element.kind === 'text' && !isFixedWidthText(g.element);
    const beforeRect = isAutoText
      ? { x: g.element.x, y: g.element.y, h: g.element.h }
      : { x: g.element.x, y: g.element.y, w: g.element.w, h: g.element.h };
    let afterRect;
    let autoWidthUntouched = false;
    if (g.kind === 'resize') {
      const next = resizeGeometry(g, delta);
      // 自动宽文本的新宽度与高度/纵坐标均等于当前渲染值（如点住手柄原地抬起）视为未变化，不落盘固定宽、不进撤销栈。
      autoWidthUntouched = isUntouchedAutoWidth(g.element, next.w) && next.h === beforeRect.h && next.y === beforeRect.y;
      // 拖动宽度或高度后即落盘固定尺寸。
      afterRect = { x: next.x, y: next.y, w: next.w, h: next.h };
    } else {
      const snap = !event.altKey;
      const shift = Boolean(event.shiftKey);
      const { position } = computeFreeElementMovePosition(
        g.element, g.origin, { x: event.clientX, y: event.clientY }, g.peers, g.zoom, { snap, shift },
      );
      afterRect = isAutoText
        ? { x: position.x, y: position.y, h: g.element.h }
        : { x: position.x, y: position.y, w: g.element.w, h: g.element.h };
    }
    const changed = !autoWidthUntouched && (afterRect.x !== beforeRect.x || afterRect.y !== beforeRect.y ||
      afterRect.w !== beforeRect.w || afterRect.h !== beforeRect.h);
    if (!changed) {
      onElementPreview?.(null);
      return true;
    }
    // 乐观保存：moveElement 同步登记乐观布局，预览在同一批渲染内清除，保存期间可继续拖动，失败才回退并提示。
    const saving = boardMoves?.moveElement(g.element, beforeRect, afterRect, g.etag, g.baseline);
    onElementPreview?.(null);
    await saving;
    return true;
  }

  function handlePointerDown(event, space) {
    if (!canEditCanvas) return false;
    // 正在编辑文本时点画布空白区域直接失焦提交并保持选中，不启动画布框选/清选，避免按下闪选框、松手又清选。
    if (shouldBlurEditorOnCanvasPointerDown({
      canEditCanvas,
      space,
      isPrimary: event.isPrimary,
      button: event.button,
      editingElementId,
      mode,
      target: event.target,
    })) {
      event.preventDefault();
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      if (activeEl?.closest?.('[data-testid="free-text-editor"]')) activeEl.blur();
      return true;
    }
    if (mode === 'text' && !space && event.isPrimary && event.button === 0 &&
        !event.target.closest('[data-canvas-controls], [data-element], textarea')) {
      event.preventDefault();
      startTextAtClientPoint(event.clientX, event.clientY);
      return true;
    }
    const elHandle = event.target.closest('[data-element-move-handle]');
    if (elHandle && !space && !event.target.closest('[data-element-resize-handle]')) {
      const element = scene.elements?.find(item => item.id === elHandle.dataset.elementMoveHandle);
      if (element && startElementDrag(event, element)) return true;
    }
    return false;
  }

  return {
    geometryScene: displayScene,
    editingElementId,
    draftElement,
    draftSelected,
    clearDraftSelection,
    pasteNotice,
    setFontSize,
    resetTextAutoWidth,
    handlePointerDown,
    moveElementGesture,
    stopElementGesture,
    endElementGesture,
    recapture: pointerId => Boolean(gestureRef.current?.dragging && gestureRef.current.pointerId === pointerId),
    flowProps: {
      editingElementId: canEditCanvas ? editingElementId : null,
      onStartEditElement: canEditCanvas ? setEditingElementId : undefined,
      onCommitElementText: canEditCanvas ? onCommitElementText : undefined,
      onCancelElementEdit: canEditCanvas ? onCancelElementEdit : undefined,
      onStartResizeElement: canEditCanvas ? startElementResize : undefined,
      onResetTextAutoWidth: canEditCanvas ? (id => { void resetTextAutoWidth([id]); }) : undefined,
    },
  };
}
