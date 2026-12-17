import { useCallback, useEffect, useRef, useState } from 'react';
import { editingEvent } from '../review/review-tools';
import { overviewId } from '../workspace/scene-model.mjs';
import { boardAlignment, boardDragPosition, snapBoardDrag } from './canvas-guides.mjs';
import { installDragDebug } from './drag-debug.mjs';
import { projectUrl } from './project-path.mjs';
import {
  canHandleCanvasPaste,
  clampFontSize,
  clampFreeText,
  computeAutoTextHeight,
  createFreeElementId,
  DEFAULT_FREE_TEXT_WIDTH,
  extractClipboardPayload,
  initialImageSize,
  initialTextSize,
  MAX_FREE_TEXT_LENGTH,
  MIN_FREE_TEXT_HEIGHT,
  oneLineTextHeight,
  MIN_FREE_TEXT_WIDTH,
  resizeFreeElement,
  resolvePasteWorldPoint,
} from './free-elements-model.mjs';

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
  mirror.textContent = text ? String(text) : ' ';
  host.appendChild(mirror);
  const measured = mirror.getBoundingClientRect().height || mirror.scrollHeight;
  mirror.remove();
  return computeAutoTextHeight(measured, { minH: oneLineTextHeight(fontSize) });
}

export function useFreeElements({
  active,
  scene,
  mode,
  onMode,
  area,
  adapter,
  lastPointer,
  history,
  boardMoves,
  onSelect,
  onElementPreview,
}) {
  const [editingElementId, setEditingElementId] = useState(null);
  const [draftElement, setDraftElement] = useState(null);
  const [pasteNotice, setPasteNotice] = useState('');
  const gestureRef = useRef(null);
  const frameRef = useRef(0);

  const latestRef = useRef({});
  latestRef.current = { active, scene, mode, onMode, area, adapter, lastPointer, history, boardMoves, onSelect, draftElement };

  useEffect(() => () => cancelAnimationFrame(frameRef.current), []);
  useEffect(() => installDragDebug(area.current), [area]);

  useEffect(() => {
    if (!pasteNotice) return;
    const timer = setTimeout(() => setPasteNotice(''), 3200);
    return () => clearTimeout(timer);
  }, [pasteNotice]);

  useEffect(() => {
    async function onPaste(event) {
      const current = latestRef.current;
      if (!canHandleCanvasPaste(event, {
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
        const w = DEFAULT_FREE_TEXT_WIDTH;
        const h = measureTextBoxHeight(text, w, 16, viewport);
        const id = createFreeElementId('txt');
        const rect = { x: Math.round(point.x - w / 2), y: Math.round(point.y - h / 2), w, h };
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
      ...(scene.id !== overviewId ? { scene: scene.id } : {}),
      text: '',
      x,
      y,
      w: DEFAULT_FREE_TEXT_WIDTH,
      h: oneLineTextHeight(),
    };
    setDraftElement(draft);
    setEditingElementId(id);
    onSelect?.(id, true);
  }, [adapter, area, onSelect, scene.id]);

  const onCommitElementText = useCallback(async (id, nextText) => {
    setEditingElementId(null);
    const draft = latestRef.current.draftElement;
    if (draft?.id === id) {
      setDraftElement(null);
      latestRef.current.onMode?.('preview');
      if (!nextText.trim()) {
        latestRef.current.onSelect?.(null, true);
        return;
      }
      const { text, truncated } = clampFreeText(nextText);
      const w = Number.isFinite(draft.w) ? draft.w : DEFAULT_FREE_TEXT_WIDTH;
      const h = measureTextBoxHeight(text, w, draft.fontSize ?? 16, latestRef.current.area?.current);
      const outcome = await latestRef.current.history?.addElement({
        id,
        kind: 'text',
        ...(draft.scene ? { scene: draft.scene } : {}),
        ...(Number.isFinite(draft.fontSize) && draft.fontSize !== 16 ? { fontSize: draft.fontSize } : {}),
        text,
      }, { x: draft.x, y: draft.y, w, h });
      if (outcome?.ok) {
        latestRef.current.onSelect?.(id, true);
        if (truncated) setPasteNotice(`文本超过 ${MAX_FREE_TEXT_LENGTH} 字上限，已自动截断。`);
      } else if (outcome) latestRef.current.history?.report(outcome);
      return;
    }

    const existing = (latestRef.current.scene?.elements ?? []).find(item => item.id === id);
    if (!existing) return;
    if (!nextText.trim()) {
      const outcome = await latestRef.current.history?.deleteElements([id]);
      if (outcome?.ok) latestRef.current.onSelect?.(null, true);
      else if (outcome) latestRef.current.history?.report(outcome);
      return;
    }
    const { text, truncated } = clampFreeText(nextText);
    const nextH = measureTextBoxHeight(text, existing.w, existing.fontSize ?? 16, latestRef.current.area?.current);
    if (text !== existing.text || nextH !== existing.h) {
      const changes = text !== existing.text ? { text } : {};
      const layoutPatch = nextH !== existing.h ? { h: nextH } : null;
      const outcome = await latestRef.current.history?.updateElement(id, changes, layoutPatch);
      if (outcome?.ok && truncated) setPasteNotice(`文本超过 ${MAX_FREE_TEXT_LENGTH} 字上限，已自动截断。`);
      else if (outcome && !outcome.ok) latestRef.current.history?.report(outcome);
    }
  }, []);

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
          const h = measureTextBoxHeight(existing.text, existing.w, target, latestRef.current.area?.current);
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

  const onCancelElementEdit = useCallback(id => {
    setEditingElementId(null);
    if (latestRef.current.draftElement?.id === id) {
      setDraftElement(null);
      latestRef.current.onMode?.('preview');
      latestRef.current.onSelect?.(null, true);
    }
  }, []);

  function startElementDrag(event, element) {
    if (gestureRef.current || !event.isPrimary || event.button !== 0) return false;
    const peers = [
      ...(scene.boards ?? []),
      ...(scene.elements ?? []).filter(item => item.id !== element.id),
    ];
    gestureRef.current = {
      kind: 'move',
      pointerId: event.pointerId,
      element,
      peers,
      origin: { x: event.clientX, y: event.clientY },
      point: { x: event.clientX, y: event.clientY },
      zoom: adapter.getCamera().s,
      etag: boardMoves?.etag,
      baseline: boardMoves?.rect?.(element.id) ?? null,
      snap: !event.altKey,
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

  function scheduleElementPreview(gesture) {
    if (frameRef.current) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0;
      const g = gestureRef.current;
      if (!g || !g.dragging) return;
      const delta = { x: g.point.x - g.origin.x, y: g.point.y - g.origin.y };
      if (g.kind === 'resize') {
        const isText = g.element.kind === 'text';
        const next = resizeFreeElement(g.element, g.handle, delta, g.zoom, {
          lockAspect: g.lockAspect,
          widthOnly: isText,
          minW: isText ? MIN_FREE_TEXT_WIDTH : 24,
          minH: isText ? oneLineTextHeight(g.element.fontSize) : 24,
          measureHeight: isText
            ? nextW => measureTextBoxHeight(g.element.text, nextW, g.element.fontSize ?? 16, area.current)
            : undefined,
        });
        onElementPreview?.({ id: g.element.id, ...next, alignment: null, spacing: [] });
      } else {
        const grid = boardDragPosition(g.element, delta, g.zoom, g.snap);
        const { position, spacing } = snapBoardDrag(grid, g.element, g.peers, g.zoom, g.snap);
        const alignment = g.snap ? boardAlignment({ ...g.element, ...position }, g.peers, g.zoom, { markers: true }) : null;
        onElementPreview?.({
          id: g.element.id,
          x: position.x,
          y: position.y,
          w: g.element.w,
          h: g.element.h,
          alignment,
          spacing: g.snap ? spacing : [],
        });
      }
    });
  }

  function moveElementGesture(event) {
    const g = gestureRef.current;
    if (!g || g.pointerId !== event.pointerId) return false;
    g.point = { x: event.clientX, y: event.clientY };
    g.snap = !event.altKey;
    if (g.kind === 'resize') {
      g.lockAspect = g.element.kind === 'image';
    }
    if (!g.dragging) {
      if (Math.hypot(g.point.x - g.origin.x, g.point.y - g.origin.y) < 4) return true;
      g.dragging = true;
      area.current?.setPointerCapture?.(event.pointerId);
      onSelect?.(g.element.id, true);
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
    if (lateMove) onSelect?.(g.element.id, true);
    const delta = { x: event.clientX - g.origin.x, y: event.clientY - g.origin.y };
    const beforeRect = { x: g.element.x, y: g.element.y, w: g.element.w, h: g.element.h };
    let afterRect;
    if (g.kind === 'resize') {
      const isText = g.element.kind === 'text';
      afterRect = resizeFreeElement(g.element, g.handle, delta, g.zoom, {
        lockAspect: g.element.kind === 'image',
        widthOnly: isText,
        minW: isText ? MIN_FREE_TEXT_WIDTH : 24,
        minH: isText ? oneLineTextHeight(g.element.fontSize) : 24,
        measureHeight: isText
          ? nextW => measureTextBoxHeight(g.element.text, nextW, g.element.fontSize ?? 16, area.current)
          : undefined,
      });
    } else {
      const snap = !event.altKey;
      const grid = boardDragPosition(g.element, delta, g.zoom, snap);
      const { position } = snapBoardDrag(grid, g.element, g.peers, g.zoom, snap);
      afterRect = { x: position.x, y: position.y, w: g.element.w, h: g.element.h };
    }
    const changed = afterRect.x !== beforeRect.x || afterRect.y !== beforeRect.y ||
      afterRect.w !== beforeRect.w || afterRect.h !== beforeRect.h;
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
    if (mode === 'text' && !space && event.isPrimary && event.button === 0 &&
        !event.target.closest('[data-canvas-controls], [data-element], textarea')) {
      event.preventDefault();
      // 正在编辑时点空白只负责提交当前文本（失焦触发），不另起新草稿，避免丢字。
      if (editingElementId) {
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        if (active?.matches?.('[data-testid="free-text-editor"]')) active.blur();
        return true;
      }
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
    editingElementId,
    draftElement,
    pasteNotice,
    setFontSize,
    handlePointerDown,
    moveElementGesture,
    stopElementGesture,
    endElementGesture,
    recapture: pointerId => Boolean(gestureRef.current?.dragging && gestureRef.current.pointerId === pointerId),
    flowProps: {
      editingElementId,
      onStartEditElement: setEditingElementId,
      onCommitElementText,
      onCancelElementEdit,
      onStartResizeElement: startElementResize,
    },
  };
}
