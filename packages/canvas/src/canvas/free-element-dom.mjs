// @ts-check
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { editingEvent } from '../review/review-shortcuts.mjs';
import { overviewId } from '../workspace/scene-model.mjs';
import { projectUrl, withPageTokenHeaders } from '../lib/project-path.mjs';
import {
  canHandleCanvasPaste,
  clampFreeText,
  computeAutoTextHeight,
  createFreeElementId,
  DEFAULT_FREE_TEXT_WIDTH,
  extractClipboardPayload,
  hasLaidOutWorkspace,
  initialImageSize,
  initialTextSize,
  MAX_FREE_TEXT_LENGTH,
  measureFreeTextNatural,
  oneLineTextHeight,
  renderedTextWidth,
  resolvePasteWorldPoint,
  withMeasuredScene,
} from './free-elements-model.mjs';
import { populateEditorDom } from './free-text-markdown.mjs';

export function openLayerPresent() {
  if (typeof document === 'undefined') return false;
  const role = ':is([role="menu"],[role="dialog"],[role="listbox"])';
  return Boolean(document.querySelector('dialog[open], [popover]:popover-open' + role + ', [popover]:popover-open ' + role));
}

export function measureImageFile(/** @type {any} */ file) {
  return new Promise((/** @type {any} */ resolve) => {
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

export async function uploadPastedImage(/** @type {any} */ file) {
  const response = await fetch(projectUrl('/api/assets'), {
    method: 'POST',
    headers: withPageTokenHeaders({ 'Content-Type': file.type || 'image/png' }),
    body: file,
  });
  if (!response.ok) {
    const payload = await response.json().then((/** @type {any} */ v) => v, () => null);
    throw new Error(payload?.message || '图片上传失败');
  }
  return response.json();
}

export function measureTextBoxHeight(/** @type {any} */ text, /** @type {any} */ width, fontSize = 16, /** @type {any} */ container = null) {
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

export function measureTextLayout(/** @type {any} */ text, /** @type {any} */ maxWidth, fontSize = 16, /** @type {any} */ container = null) {
  const width = renderedTextWidth(measureFreeTextNatural(text, fontSize), maxWidth);
  return { w: width, h: measureTextBoxHeight(text, width, fontSize, container) };
}

export function useMeasuredTextScene(/** @type {any} */ scene) {
  const [measureEpoch, setMeasureEpoch] = useState(0);
  const remeasures = useRef(0);
  const { measured, estimated } = useMemo(() => {
    void measureEpoch;
    let usedEstimate = false;
    const next = withMeasuredScene(scene, (/** @type {any} */ el) =>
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
      setMeasureEpoch((/** @type {any} */ epoch) => epoch + 1);
    }
  }, [measured, estimated]);
  return measured;
}

export async function handleFreeElementPasteEvent(/** @type {any} */ event, /** @type {any} */ current, /** @type {any} */ setPasteNotice) {
  if (!current.canEditCanvas || !canHandleCanvasPaste(event, {
    active: current.active,
    hasOpenLayer: openLayerPresent(),
    isEditing: editingEvent(event),
  })) return;
  const payload = /** @type {any} */ (extractClipboardPayload(event.clipboardData));
  if (!payload) return;
  event.preventDefault();

  const viewport = current.area?.current;
  if (payload.kind === 'figma-clipboard' || payload.kind === 'figma-url') {
    const pastePoint = viewport && current.adapter?.getCamera
      ? resolvePasteWorldPoint({
        pointer: current.lastPointer?.current,
        viewportRect: viewport.getBoundingClientRect(),
        camera: current.adapter.getCamera(),
      })
      : null;
    current.onFigmaPaste?.({
      kind: payload.kind,
      url: payload.kind === 'figma-url' ? payload.url : '',
      clipboardHtml: payload.kind === 'figma-clipboard' ? payload.clipboardHtml : '',
      pastePoint: pastePoint ? { x: Math.round(pastePoint.x), y: Math.round(pastePoint.y) } : null,
      targetSceneId: current.scene?.id && current.scene.id !== overviewId ? current.scene.id : null,
    });
    return;
  }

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
      setPasteNotice(/** @type {any} */ (error)?.message || '粘贴图片失败');
    }
    return;
  }

  if (payload.kind === 'text') {
    const { text, truncated } = clampFreeText(payload.text);
    const { w: renderW, h } = measureTextLayout(text, DEFAULT_FREE_TEXT_WIDTH, 16, viewport);
    const id = createFreeElementId('txt');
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
