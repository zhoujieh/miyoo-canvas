// @ts-check
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlignmentLayer } from '../ui/icons';
import { MotionList } from '../ui/motion';
import { editingEvent } from '../review/review-shortcuts.mjs';
import { guideScreenPosition, guideWorldPosition, readGuides, writeGuides } from './canvas-guides.mjs';
import { createGuideCommand } from '../history/guide-commands.mjs';
import { safeRandomUUID } from '@miyoo/schema/uuid';
import { getSafeStorage } from '../lib/shared-utils.mjs';

const getStorage = () => getSafeStorage('local');

export function useGuides(/** @type {any} */ { scope, scene, camera, area, overlaysVisible, alignment, spacing, historyEngine = null }) {
  const [state, setState] = useState(() => readGuides(getStorage(), scope, scene));
  const [selected, setSelected] = useState(/** @type {any} */ (null));
  const layer = useRef(/** @type {any} */ (null));
  const drag = useRef(/** @type {any} */ (null));
  const latest = useRef(state); latest.current = state;
  const loadedKeyRef = useRef(`${scope ?? ''}\0${scene ?? ''}`);
  const scopeSceneRef = useRef({ scope, scene });
  scopeSceneRef.current = { scope, scene };
  const historyRef = useRef(historyEngine);
  historyRef.current = historyEngine;
  useEffect(() => {
    const key = `${scope ?? ''}\0${scene ?? ''}`;
    if (loadedKeyRef.current === key) return;
    loadedKeyRef.current = key;
    drag.current = null;
    setSelected(null);
    const next = readGuides(getStorage(), scope, scene);
    latest.current = next;
    setState(next);
  }, [scope, scene]);
  const syncSceneGuides = (/** @type {any} */ targetScope, /** @type {any} */ targetScene, /** @type {any} */ next) => {
    if (scopeSceneRef.current.scope === targetScope && scopeSceneRef.current.scene === targetScene) {
      latest.current = next;
      setState(next);
      setSelected(null);
    }
  };
  const pushGuideHistory = (/** @type {any} */ label, /** @type {any} */ beforeLines, /** @type {any} */ afterLines, /** @type {any} */ visibleAfter = undefined) => {
    const engine = historyRef.current;
    if (!engine) return;
    const cmd = /** @type {any} */ (createGuideCommand)({
      scope: scopeSceneRef.current.scope,
      sceneScopeId: scopeSceneRef.current.scene,
      label,
      beforeLines,
      afterLines,
      visibleAfter,
      storage: getStorage(),
      onSyncSceneGuides: syncSceneGuides,
    });
    if (cmd) engine.push(cmd);
  };
  const update = (/** @type {any} */ fn, /** @type {any} */ historyLabel = null) => {
    const beforeLines = latest.current.lines;
    const next = fn(latest.current);
    latest.current = next;
    setState(next);
    writeGuides(getStorage(), scope, scene, next);
    if (historyLabel) pushGuideHistory(historyLabel, beforeLines, next.lines, next.visible);
  };
  const paint = () => {
    const ratio = window.devicePixelRatio || 1;
    const rect = area.current.getBoundingClientRect();
    layer.current?.querySelectorAll('[data-guide-id]').forEach((/** @type {any} */ node) => {
      const line = latest.current.lines.find((/** @type {any} */ item) => item.id === node.dataset.guideId);
      if (!line) return;
      const position = guideScreenPosition(line, camera.current, 0, ratio, line.axis === 'x' ? rect.left : rect.top);
      node.style.setProperty('--guide-position', position + 'px');
      node.style.setProperty('--guide-scale', String(1 / ratio));
    });
    for (const line of alignment ?? []) {
      const node = layer.current?.querySelector(`[data-alignment-id="${line.id}"]`);
      if (!node) continue;
      const vertical = line.axis === 'x';
      const position = guideScreenPosition(line, camera.current, 0, ratio, vertical ? rect.left : rect.top);
      const span = (/** @type {any} */ value) => guideScreenPosition({ axis: vertical ? 'y' : 'x', value },
        camera.current, 0, ratio, vertical ? rect.top : rect.left);
      const start = Math.max(8, span(line.from) - 8);
      const end = Math.max(start, Math.min((vertical ? rect.height : rect.width) - 8, span(line.to) + 8));
      const stroke = node.querySelector('line');
      for (const [attribute, value] of Object.entries(vertical
        ? { x1: position, x2: position, y1: start, y2: end }
        : { x1: start, x2: end, y1: position, y2: position })) stroke.setAttribute(attribute, value);
      node.querySelectorAll('circle').forEach((/** @type {any} */ mark, /** @type {any} */ index) => {
        const edge = span(line.markers[index]);
        mark.setAttribute('cx', vertical ? position : edge);
        mark.setAttribute('cy', vertical ? edge : position);
      });
    }
    for (const guide of spacing ?? []) {
      const node = layer.current?.querySelector(`[data-spacing-id="${guide.id}"]`);
      if (!node) continue;
      const horizontal = guide.axis === 'x';
      const toX = (/** @type {any} */ value) => guideScreenPosition({ axis: 'x', value }, camera.current, 0, ratio, rect.left);
      const toY = (/** @type {any} */ value) => guideScreenPosition({ axis: 'y', value }, camera.current, 0, ratio, rect.top);
      const x1 = horizontal ? toX(guide.from) : toX(guide.cross);
      const x2 = horizontal ? toX(guide.to) : x1;
      const y1 = horizontal ? toY(guide.cross) : toY(guide.from);
      const y2 = horizontal ? y1 : toY(guide.to);
      const spanLine = node.querySelector('line[data-board-spacing]');
      for (const [attr, val] of Object.entries({ x1, x2, y1, y2 })) spanLine?.setAttribute(attr, val);
      const startCap = node.querySelector('line[data-board-spacing-cap="start"]');
      const endCap = node.querySelector('line[data-board-spacing-cap="end"]');
      if (horizontal) {
        for (const [attr, val] of Object.entries({ x1, x2: x1, y1: y1 - 4, y2: y1 + 4 })) startCap?.setAttribute(attr, val);
        for (const [attr, val] of Object.entries({ x1: x2, x2, y1: y1 - 4, y2: y1 + 4 })) endCap?.setAttribute(attr, val);
      } else {
        for (const [attr, val] of Object.entries({ x1: x1 - 4, x2: x1 + 4, y1, y2: y1 })) startCap?.setAttribute(attr, val);
        for (const [attr, val] of Object.entries({ x1: x1 - 4, x2: x1 + 4, y1: y2, y2 })) endCap?.setAttribute(attr, val);
      }
      const cx = (x1 + x2) / 2;
      const cy = (y1 + y2) / 2;
      const box = node.querySelector('rect');
      const text = node.querySelector('text');
      const labelWidth = Math.max(26, guide.label.length * 7 + 10);
      box?.setAttribute('x', cx - labelWidth / 2);
      box?.setAttribute('y', cy - 9);
      box?.setAttribute('width', labelWidth);
      box?.setAttribute('height', 18);
      text?.setAttribute('x', cx);
      text?.setAttribute('y', cy);
    }
  };
  useLayoutEffect(paint, [state, selected, overlaysVisible, alignment, spacing, area, camera]);
  const paintRef = useRef(paint); paintRef.current = paint;
  const updateRef = useRef(update); updateRef.current = update;
  useEffect(() => {
    /** @type {any} */
    let media, lastRatio = window.devicePixelRatio || 1;
    const onResolutionChange = () => { subscribe(); paintRef.current(); };
    const subscribe = () => {
      media?.removeEventListener('change', onResolutionChange);
      lastRatio = window.devicePixelRatio || 1;
      media = window.matchMedia?.(`(resolution: ${lastRatio}dppx)`);
      media?.addEventListener('change', onResolutionChange);
    };
    const resize = () => paintRef.current();
    subscribe();
    const checkRatio = window.setInterval(() => { if ((window.devicePixelRatio || 1) !== lastRatio) onResolutionChange(); }, 250);
    window.addEventListener('resize', resize);
    return () => { clearInterval(checkRatio); media?.removeEventListener('change', onResolutionChange); window.removeEventListener('resize', resize); };
  }, []);
  useEffect(() => {
    const key = (/** @type {any} */ event) => {
      if (event.key === 'Escape') { setSelected(null); return; }
      if (!selected || !['Delete', 'Backspace'].includes(event.key) || event.defaultPrevented || event.isComposing || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      if (editingEvent(event)) return;
      event.preventDefault(); updateRef.current((/** @type {any} */ old) => ({ ...old, lines: old.lines.filter((/** @type {any} */ line) => line.id !== selected) }), '删除辅助线'); setSelected(null);
    };
    window.addEventListener('keydown', key); return () => window.removeEventListener('keydown', key);
  }, [selected]);
  const add = (/** @type {any} */ axis, /** @type {any} */ clientX, /** @type {any} */ clientY) => {
    const rect = area.current.getBoundingClientRect();
    const value = guideWorldPosition(axis, clientX - rect.left, clientY - rect.top, camera.current, 0);
    update((/** @type {any} */ old) => ({ lines: [...old.lines, { id: safeRandomUUID(), axis, value }], visible: true }), '添加辅助线');
  };
  const remove = (/** @type {any} */ id) => { update((/** @type {any} */ old) => ({ ...old, lines: old.lines.filter((/** @type {any} */ line) => line.id !== id) }), '删除辅助线'); setSelected(null); };
  const start = (/** @type {any} */ event, /** @type {any} */ line) => {
    if (event.button !== 0 || !event.isPrimary || area.current.hasAttribute('data-space-pan')) return;
    event.preventDefault(); event.stopPropagation(); area.current.focus({ preventScroll: true }); setSelected(line.id);
    drag.current = { id: event.pointerId, line, x: event.clientX, y: event.clientY, moved: false, beforeLines: structuredClone(latest.current.lines) };
    area.current.setPointerCapture(event.pointerId);
    area.current.setAttribute('data-guide-drag', '');
  };
  const move = (/** @type {any} */ event) => {
    const d = drag.current; if (!d || d.id !== event.pointerId) return;
    if (!d.moved && Math.hypot(event.clientX - d.x, event.clientY - d.y) <= 3) return;
    d.moved = true;
    const rect = area.current.getBoundingClientRect();
    const value = guideWorldPosition(d.line.axis, event.clientX - rect.left, event.clientY - rect.top, camera.current, 0);
    const old = latest.current;
    const next = { ...old, lines: old.lines.map((/** @type {any} */ line) => line.id === d.line.id ? { ...line, value } : line) };
    latest.current = next;
    setState(next);
  };
  const end = (/** @type {any} */ event) => {
    const d = drag.current;
    if (d?.id !== event.pointerId) return;
    drag.current = null; area.current.removeAttribute('data-guide-drag');
    writeGuides(getStorage(), scope, scene, latest.current);
    if (d.moved) pushGuideHistory('移动辅助线', d.beforeLines, latest.current.lines);
  };
  const guideLayer = <section ref={layer} className="canvas-guides" aria-label="画布辅助线">{overlaysVisible && state.visible && state.lines.map((/** @type {any} */ line) =>
    <div key={line.id} data-guide-id={line.id} data-guide-axis={line.axis} data-selected={selected === line.id} className="canvas-guide"
      onPointerDown={(/** @type {any} */ event) => start(event, line)}><i /></div>
  )}<AlignmentLayer>
    <MotionList as="g" motion="guide" items={alignment ?? []} itemKey={(/** @type {any} */ line) => line.id} renderItem={(/** @type {any} */ line) =>
      <g data-alignment-id={line.id}>
        <line data-board-alignment="" vectorEffect="non-scaling-stroke" />
        <circle r={1.5} /><circle r={1.5} />
      </g>} />
    {(spacing ?? []).map((/** @type {any} */ guide) => (
      <g key={guide.id} data-spacing-id={guide.id} className="canvas-spacing-guide">
        <line data-board-spacing="" vectorEffect="non-scaling-stroke" />
        <line data-board-spacing-cap="start" vectorEffect="non-scaling-stroke" />
        <line data-board-spacing-cap="end" vectorEffect="non-scaling-stroke" />
        <rect rx={4} ry={4} />
        <text textAnchor="middle" dominantBaseline="central">{guide.label}</text>
      </g>
    ))}
  </AlignmentLayer></section>;
  return { state, selected, setSelected, add, remove, clear: () => { update((/** @type {any} */ old) => ({ ...old, lines: [] }), '清空辅助线'); setSelected(null); },
    toggle: () => update((/** @type {any} */ old) => ({ ...old, visible: !old.visible })), paint, move, end, guideLayer };
}
