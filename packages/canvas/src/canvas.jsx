import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BoardContext } from './board-context';
import { CanvasAnnotations } from './canvas-review';
import { CanvasToolbar } from './canvas-toolbar';
import { useGuides } from './canvas-guides';
import { bindCanvasZoom } from './canvas-zoom-input.mjs';
import { FlowScene, clampZoom, useFlowAdapter } from './flow-adapter';
import { composingEvent, editingEvent } from './review-tools';
import { liveFrames, liveSource } from './live-budget.mjs';
import { AgentCursorsLayer } from './agent-cursors';
import { agentInScene, animateAgentFocus } from './agent-presence';

const zoomStep = 1.25;
const defaultCamera = { x: 0, y: 0, s: 0.6 };
const isSpaceKey = event => event.code === 'Space' || event.key === ' ';

function commandZoom(event) {
  if (!event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === '0') return 'zoom-fit';
  if (event.key === '-' || event.key === '−') return 'zoom-out';
  if (event.key === '+' || event.key === '=') return 'zoom-in';
}

function titleGeometry(zoom) {
  const font = Math.max(8, Math.min(14, 14 * Math.sqrt(zoom)));
  const padding = Math.max(1, Math.min(3, 3 * zoom));
  return { font, padding, height: Math.ceil(font * 1.2 + 2 * padding + 2) };
}

function fit(view, entries, ceiling) {
  if (!entries.length) return defaultCamera;
  const minLeft = Math.min(...entries.map(entry => entry.x));
  const minTop = Math.min(...entries.map(entry => entry.y));
  const width = Math.max(1, ...entries.map(entry => entry.x + (entry.type === 'board' ? entry.w : 1) - minLeft));
  const height = Math.max(1, ...entries.map(entry => entry.y + (entry.type === 'board' ? entry.h : 1) - minTop));
  const rect = view.getBoundingClientRect();
  const leftPanel = document.querySelector('.desktop-panel--left:not([inert])')?.getBoundingClientRect();
  const rightPanel = document.querySelector('.desktop-panel--right:not([inert])')?.getBoundingClientRect();
  const leftInset = leftPanel ? Math.max(0, leftPanel.right - rect.left) : 0;
  const rightInset = rightPanel ? Math.max(0, rect.right - rightPanel.left) : 0;
  const availableWidth = Math.max(44, view.clientWidth - leftInset - rightInset);
  const top = 90;
  const usable = view.clientHeight - 94 - top;
  const initial = clampZoom(Math.min(ceiling, (availableWidth - 44) / width, usable / height));
  const zoom = clampZoom(Math.min(initial, (usable - titleGeometry(initial).height) / height));
  const x = leftInset + (availableWidth - width * zoom) / 2 - minLeft * zoom;
  const y = Math.max(top, (usable - height * zoom + titleGeometry(zoom).height) / 2 + top) - minTop * zoom;
  return { x: -x / zoom, y: -y / zoom, s: zoom };
}

export function Canvas({ scene, selected, onSelect, overlays, onToggleOverlays, scope, cameraSession, initialView, title,
  mode, onMode, review, bridges, runtime, onOpenInspector, onOpenReview, inspecting, boardFocus, agents }) {
  const sceneAgents = useMemo(() => agents.filter(agent => agentInScene(agent, scene)), [agents, scene]);
  const area = useRef(null);
  const gesture = useRef(null);
  const lastPointer = useRef(null);
  const guidePaint = useRef(null);
  const clusterZoom = useRef(0);
  useLayoutEffect(() => () => cancelAnimationFrame(clusterZoom.current), []);
  const [saved] = useState(() => cameraSession.view(scene.id));
  const [initialCamera] = useState(() => {
    if (saved) return { x: -saved.x / saved.zoom, y: -saved.y / saved.zoom, s: saved.zoom };
    if (initialView && (initialView.x || initialView.y)) {
      return { x: initialView.x ?? 0, y: initialView.y ?? 0, s: clampZoom(initialView.zoom ?? 0.6) };
    }
    return defaultCamera;
  });
  const behavior = useRef(initialCamera !== defaultCamera ? 'free' : 'fit');
  const fitCeiling = useRef(clampZoom(initialView?.zoom ?? 0.9));
  const [zoom, setZoom] = useState(initialCamera.s);
  const camera = useRef({ x: -initialCamera.x * initialCamera.s, y: -initialCamera.y * initialCamera.s, zoom: initialCamera.s });
  const sources = useMemo(() => {
    const services = new Map(runtime?.services.map(service => [service.id, service]));
    return new Map(scene.boards.flatMap(board => {
      const source = liveSource(board, services);
      return source ? [[board.id, source]] : [];
    }));
  }, [scene, runtime]);
  const [live, setLive] = useState(() => new Set());
  const updateLive = useCallback(() => {
    if (!sources.size) {
      setLive(previous => previous.size ? new Set() : previous);
      return;
    }
    const bounds = area.current.getBoundingClientRect();
    const left = document.querySelector('.desktop-panel--left:not([inert])')?.getBoundingClientRect();
    const right = document.querySelector('.desktop-panel--right:not([inert])')?.getBoundingClientRect();
    const next = liveFrames(scene.boards, sources, {
      left: Math.max(0, left ? left.right - bounds.left : 0), top: 0,
      right: Math.min(bounds.width, right ? right.left - bounds.left : bounds.width), bottom: bounds.height,
    }, camera.current, selected, runtime?.policy.liveBudget);
    setLive(previous => previous.size === next.size && [...next].every(id => previous.has(id)) ? previous : next);
  }, [runtime, scene, selected, sources]);
  useLayoutEffect(updateLive, [updateLive, overlays]);
  const adapter = useFlowAdapter(initialCamera, viewport => {
    camera.current = viewport;
    const title = titleGeometry(viewport.zoom);
    const style = area.current.style;
    style.setProperty('--board-title-font', title.font / viewport.zoom + 'px');
    style.setProperty('--board-title-padding', title.padding / viewport.zoom + 'px');
    style.setProperty('--board-title-height', title.height / viewport.zoom + 'px');
    style.setProperty('--canvas-caption-font', Math.max(16, title.font + 4) / viewport.zoom + 'px');
    style.setProperty('--canvas-caption-gap', (title.height + Math.max(8, 12 * viewport.zoom)) / viewport.zoom + 'px');
    style.setProperty('--canvas-highlight-width', Math.max(0.9, 1.25 * viewport.zoom) + 'px');
    style.setProperty('--board-outline-width', Math.max(0.9, 1.25 * viewport.zoom) / viewport.zoom + 'px');
    style.setProperty('--board-outline-idle', 1 / viewport.zoom + 'px');
    style.setProperty('--grid-x', (viewport.x % 18 + 18) % 18 + 'px');
    style.setProperty('--grid-y', (viewport.y % 18 + 18) % 18 + 'px');
    style.setProperty('--miyoo-camera-x', viewport.x + 'px');
    style.setProperty('--miyoo-camera-y', viewport.y + 'px');
    style.setProperty('--miyoo-camera-zoom', viewport.zoom);
    setZoom(viewport.zoom);
    updateLive();
    guidePaint.current?.();
    cameraSession.update(scene.id, viewport);
  });
  const guides = useGuides({ scope, scene: scene.id, camera, area, overlaysVisible: overlays });
  useLayoutEffect(() => { guidePaint.current = guides.paint; }, [guides.paint]);

  const fitView = useCallback((which, id = selected, animate = false) => {
    const target = scene.boards.find(board => board.id === id) ?? scene.boards[0];
    const focus = which === 'focus' && Boolean(target);
    behavior.current = focus ? 'focus' : 'fit';
    const next = fit(area.current, focus ? [target] : [...scene.boards, ...scene.captions], focus ? 1 : fitCeiling.current);
    if (!animate) return adapter.setCamera(next);
    behavior.current = 'free';
    animateAgentFocus(adapter, next, clusterZoom, () => { behavior.current = 'focus'; });
  }, [adapter, scene, selected]);

  const fitRef = useRef(fitView);
  useLayoutEffect(() => { fitRef.current = fitView; }, [fitView]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      const viewport = area.current;
      if (behavior.current !== 'free') fitRef.current(behavior.current);
      updateLive();
    });
    observer.observe(area.current);
    for (const panel of document.querySelectorAll('.desktop-panel')) observer.observe(panel);
    return () => observer.disconnect();
  }, [overlays, updateLive]);

  const zoomAt = useCallback((resolveZoom, x, y, dx = 0, dy = 0) => {
    behavior.current = 'free';
    const previous = adapter.getCamera();
    const s = clampZoom(resolveZoom(previous.s));
    adapter.setCamera({
      x: previous.x + x / previous.s - (x + dx) / s,
      y: previous.y + y / previous.s - (y + dy) / s,
      s,
    });
  }, [adapter]);
  const zoomAroundCenter = useCallback(resolveZoom => {
    cancelAnimationFrame(clusterZoom.current);
    const viewport = area.current;
    const rect = viewport.getBoundingClientRect();
    const left = document.querySelector('.desktop-panel--left:not([inert])')?.getBoundingClientRect();
    const right = document.querySelector('.desktop-panel--right:not([inert])')?.getBoundingClientRect();
    const leftInset = Math.max(0, left ? left.right - rect.left : 0);
    const rightInset = Math.max(0, right ? rect.right - right.left : 0);
    zoomAt(resolveZoom, (viewport.clientWidth + leftInset - rightInset) / 2, viewport.clientHeight / 2);
  }, [zoomAt]);

  function expandCluster({ x, y }) {
    cancelAnimationFrame(clusterZoom.current);
    const bounds = area.current.getBoundingClientRect();
    const initial = adapter.getCamera().s;
    const target = Math.max(1, Math.min(1.5, initial * 2));
    const apply = scale => zoomAt(() => scale, x - bounds.left, y - bounds.top);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return apply(target);
    const start = performance.now();
    const animate = now => {
      const t = Math.min(1, (now - start) / 200);
      apply(initial + (target - initial) * (1 - (1 - t) ** 3));
      if (t < 1) clusterZoom.current = requestAnimationFrame(animate);
    };
    clusterZoom.current = requestAnimationFrame(animate);
  }

  const runZoomCommand = useCallback(action => {
    if (action === 'zoom-fit') {
      cancelAnimationFrame(clusterZoom.current);
      fitCeiling.current = 0.9;
      fitView('fit');
    } else if (action === 'zoom-out') zoomAroundCenter(previous => previous / zoomStep);
    else if (action === 'zoom-in') zoomAroundCenter(previous => previous * zoomStep);
  }, [fitView, zoomAroundCenter]);

  const selectedFrame = bridges.get(selected);
  const selectedDocument = selectedFrame?.documentKey;
  useEffect(() => {
    if (!selectedDocument) return;
    return selectedFrame.subscribeInspection(message => {
      if (message.type === 'shortcut' && ['zoom-fit', 'zoom-in', 'zoom-out'].includes(message.key)) runZoomCommand(message.key);
    });
  }, [selectedFrame, selectedDocument, runZoomCommand]);

  const select = useCallback(id => {
    behavior.current = 'free';
    onSelect(id);
  }, [onSelect]);
  const follow = useCallback((id, animate) => {
    cancelAnimationFrame(clusterZoom.current);
    select(id);
    fitView('focus', id, animate);
  }, [select, fitView]);

  const focused = useRef(null);
  useLayoutEffect(() => {
    if (boardFocus && focused.current !== boardFocus && scene.boards.some(board => board.id === boardFocus.id)) {
      focused.current = boardFocus;
      follow(boardFocus.id, boardFocus.animate);
    }
  }, [boardFocus, follow, scene]);

  const pan = useCallback((dx, dy) => {
    cancelAnimationFrame(clusterZoom.current);
    behavior.current = 'free';
    const previous = adapter.getCamera();
    adapter.setCamera({ ...previous, x: previous.x - dx / previous.s, y: previous.y - dy / previous.s });
  }, [adapter]);

  useEffect(() => {
    const viewport = area.current;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    const releaseSpace = () => viewport.removeAttribute('data-space-pan');
    window.addEventListener('keydown', event => {
      if (event.defaultPrevented || composingEvent(event) || editingEvent(event) ||
        document.querySelector('dialog[open]') || event.target.closest?.('[role="menu"]')) return;
      const command = commandZoom(event);
      if (command) {
        event.preventDefault();
        runZoomCommand(command);
      }
      if (!isSpaceKey(event) || event.altKey || event.ctrlKey || event.metaKey ||
          (!viewport.matches(':hover') && !viewport.contains(event.target)) ||
          event.target.closest?.('button,a,[role="button"]')) return;
      event.preventDefault();
      viewport.setAttribute('data-space-pan', '');
    }, options);
    window.addEventListener('keyup', event => { if (isSpaceKey(event)) releaseSpace(); }, options);
    window.addEventListener('blur', releaseSpace, options);
    document.addEventListener('visibilitychange', () => { if (document.hidden) releaseSpace(); }, options);
    viewport.addEventListener('pointermove', event => {
      lastPointer.current = { x: event.clientX, y: event.clientY };
    }, options);
    viewport.addEventListener('pointerleave', () => { lastPointer.current = null; }, options);
    const stopZoom = bindCanvasZoom(viewport, {
      pointAt(x, y, event) {
        if (event.target.closest?.('[data-canvas-controls]')) return;
        const point = Number.isFinite(x) && Number.isFinite(y) ? { x, y } : lastPointer.current;
        const hit = point && document.elementFromPoint(point.x, point.y);
        if (hit && viewport.contains(hit) && !hit.closest('[data-canvas-controls]')) return point;
      },
      zoom({ x, y, factor, dx, dy }) {
        cancelAnimationFrame(clusterZoom.current);
        const rect = viewport.getBoundingClientRect();
        zoomAt(previous => previous * factor, x - rect.left, y - rect.top, dx, dy);
      },
      pageHeight: () => viewport.clientHeight,
      onTouchStart() {
        const current = gesture.current;
        gesture.current = null;
        if (current && viewport.hasPointerCapture(current.id)) viewport.releasePointerCapture(current.id);
      },
      onOtherWheel(event) {
        if (event.target.closest?.('[data-canvas-controls]') || event.metaKey || event.ctrlKey) return;
        event.preventDefault();
        pan(-event.deltaX, -event.deltaY);
      },
    });
    return () => { controller.abort(); stopZoom(); releaseSpace(); };
  }, [pan, runZoomCommand, zoomAt]);

  function beginPan(event) {
    const space = area.current.hasAttribute('data-space-pan');
    if (!event.isPrimary || event.button !== 0 || event.target.closest('[data-canvas-controls]') ||
        (!space && event.target.closest('button,a,input,textarea,select,[contenteditable],[data-board-surface],[data-guide-id]'))) return;
    if (space) event.preventDefault();
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false, blank: !space };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
  }
  function movePan(event) {
    const previous = gesture.current;
    if (!previous || previous.id !== event.pointerId) return;
    const dx = event.clientX - previous.x, dy = event.clientY - previous.y;
    if (!previous.moved && Math.hypot(dx, dy) < 4) return;
    gesture.current = { ...previous, x: event.clientX, y: event.clientY, moved: true };
    pan(dx, dy);
  }
  function endPan(event) {
    const previous = gesture.current;
    if (previous?.id !== event.pointerId) return;
    gesture.current = null;
    if (previous.blank && !previous.moved) {
      review.leave();
      onSelect(null);
      guides.setSelected(null);
    }
  }

  function addAnnotation(board, point) {
    if (area.current.hasAttribute('data-space-pan')) return;
    behavior.current = 'free';
    review.add(board, point);
  }

  return <>
    <section ref={area} className="canvas-plane" tabIndex={-1} aria-label={title + ' · 场景画布'} data-mode={mode}
      onPointerDown={beginPan} onPointerMove={event => { guides.move(event); movePan(event); }}
      onPointerUp={event => { guides.end(event); endPan(event); }}
      onLostPointerCapture={event => {
        guides.end(event);
        if (gesture.current?.id === event.pointerId) gesture.current = null;
      }}>
      <BoardContext area={area} guides={guides} bridges={bridges} onFocusBoard={follow}>
        <div className="canvas-grid" aria-hidden="true" />
        <FlowScene adapter={adapter} scene={scene} selected={selected} onSelect={select} onFollow={follow} overlays={overlays} agents={sceneAgents}
          onAnnotate={mode === 'comment' ? addAnnotation : undefined} mode={mode} inspecting={inspecting} sources={sources} live={live} bridges={bridges} />
        {guides.guideLayer}
      </BoardContext>
      <AgentCursorsLayer agents={sceneAgents} scene={scene} />
      <CanvasToolbar zoom={zoom} onZoom={level => zoomAroundCenter(() => level)} onZoomCommand={runZoomCommand}
        onFocus={scene.boards.length ? () => follow(scene.boards.find(board => board.id === selected)?.id ?? scene.boards[0].id) : undefined}
        overlays={overlays} onToggleOverlays={onToggleOverlays}
        mode={mode} onMode={onMode} onOpenInspector={onOpenInspector} onOpenReview={onOpenReview} />
    </section>
    <CanvasAnnotations scene={scene} review={review} bridges={bridges} area={area}
      visible={overlays && mode !== 'edit'} onZoomCluster={expandCluster} />
  </>;
}
