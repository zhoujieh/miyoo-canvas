// @ts-check
import { useCallback, useEffect, useRef, useState } from 'react';
import { useMotionValue, useSpring } from '../ui/motion';
import { groupProjectsByStage } from './project-list-model.mjs';

const DRAG_THRESHOLD_PX = 5;
const HYSTERESIS_PX = 16;
const TILT_SPRING = { stiffness: 320, damping: 26, mass: 0.6 };
const TILT_RESET_DELAY_MS = 80;

/** @param {number} vx */
export function computeDragTiltDeg(vx) {
  return Number.isFinite(vx) ? Math.tanh(vx / 800) * 3.5 : 0;
}

/**
 * Detect nearest ancestor creating a containing block for `position: fixed` descendants
 * (e.g. an open `<dialog>` drawer during slide transform) so floating cards stay 1:1 aligned.
 * @param {HTMLElement | null} el
 */
function measureFixedOriginOffset(el) {
  let node = el?.parentElement ?? null;
  while (node && node !== document.documentElement) {
    const cs = getComputedStyle(node);
    const isContainingBlock = (cs.transform && cs.transform !== 'none')
      || (cs.perspective && cs.perspective !== 'none')
      || (cs.filter && cs.filter !== 'none')
      || (cs.backdropFilter && cs.backdropFilter !== 'none')
      || /\b(?:paint|layout|strict|content)\b/.test(cs.contain || '');
    if (isContainingBlock) {
      const r = node.getBoundingClientRect();
      return { x: r.left, y: r.top };
    }
    node = node.parentElement;
  }
  return { x: 0, y: 0 };
}

/** @param {EventTarget | null} target */
function isInteractiveTarget(target) {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('button, a, [role="menu"], [role="menuitem"]'));
}

/**
 * Resolve insertion index against stable un-ghosted card midpoints with hysteresis.
 * @param {number} pointerY
 * @param {number[]} midpoints
 * @param {number | null} prevIndex
 * @param {number} [hysteresisPx]
 */
export function resolveStableDropIndex(pointerY, midpoints, prevIndex = null, hysteresisPx = HYSTERESIS_PX) {
  if (!midpoints.length) return 0;
  let index = midpoints.length;
  for (let i = 0; i < midpoints.length; i++) {
    if (pointerY < midpoints[i]) {
      index = i;
      break;
    }
  }
  if (prevIndex === null || prevIndex === index || prevIndex < 0 || prevIndex > midpoints.length) return index;
  if (index > prevIndex && prevIndex < midpoints.length && pointerY <= midpoints[prevIndex] + hysteresisPx) return prevIndex;
  if (index < prevIndex && prevIndex - 1 >= 0 && pointerY >= midpoints[prevIndex - 1] - hysteresisPx) return prevIndex;
  return index;
}

/**
 * @param {HTMLElement} columnContentEl
 * @param {Array<HTMLElement | null>} visibleCardEls
 */
function measureColumnMidpoints(columnContentEl, visibleCardEls) {
  const rect = columnContentEl.getBoundingClientRect();
  const paddingTop = Number.parseFloat(getComputedStyle(columnContentEl).paddingTop) || 0;
  const stackEl = columnContentEl.firstElementChild;
  const stackStyles = stackEl instanceof HTMLElement ? getComputedStyle(stackEl) : null;
  const gap = stackStyles ? (Number.parseFloat(stackStyles.rowGap || stackStyles.gap) || 8) : 8;
  let cursorY = rect.top + paddingTop - columnContentEl.scrollTop;
  /** @type {number[]} */
  const midpoints = [];
  for (const cardEl of visibleCardEls) {
    const height = cardEl ? cardEl.offsetHeight : 0;
    midpoints.push(cursorY + height / 2);
    cursorY += height + gap;
  }
  return midpoints;
}

/**
 * @param {{ columnEls: Map<string, HTMLElement>, cardEls: Map<string, HTMLElement>, columns: Record<string, any[]>, px: number, py: number, draggedSlug: string, prevTarget: { stage: string, index: number, beforeSlug: string | null } | null }} params
 */
function findCardDropTarget({ columnEls, cardEls, columns, px, py, draggedSlug, prevTarget }) {
  for (const [colId, el] of columnEls.entries()) {
    const rect = el.getBoundingClientRect();
    if (px < rect.left || px > rect.right || py < rect.top || py > rect.bottom) continue;
    const visibleItems = (columns[colId] ?? []).filter(item => item.slug !== draggedSlug);
    const midpoints = measureColumnMidpoints(el, visibleItems.map(item => cardEls.get(item.slug) ?? null));
    const prevIndex = prevTarget && prevTarget.stage === colId ? prevTarget.index : null;
    const index = resolveStableDropIndex(py, midpoints, prevIndex);
    return { stage: colId, index, beforeSlug: index < visibleItems.length ? visibleItems[index].slug : null };
  }
  return null;
}

/**
 * Pointer-based card drag hook with MotionValues, velocity-driven tilt spring, and zero per-frame React renders.
 * @param {{ groupedProjects: Record<string, any[]>, projectsRef: { current: any[] | null }, reduced?: boolean, disabled?: boolean, onOpen: (project: any) => void, onPersistMove: (slug: string, toStage: string, toIndex: number | undefined) => Promise<void> }} options
 */
export function useProjectKanbanDrag({ groupedProjects, projectsRef, reduced = false, disabled = false, onOpen, onPersistMove }) {
  const [drag, setDrag] = useState(/** @type {any} */ (null));
  const dragX = useMotionValue(0);
  const dragY = useMotionValue(0);
  const rawTilt = useMotionValue(0);
  const dragRotate = useSpring(rawTilt, TILT_SPRING);
  const domRefs = useRef({ cols: new Map(), cards: new Map(), colCbs: new Map(), cardCbs: new Map() });
  const teardownRef = useRef(/** @type {(() => void) | null} */ (null));
  const stateRef = useRef({ columns: groupedProjects, reduced, disabled });
  stateRef.current = { columns: groupedProjects, reduced, disabled };

  const isDraggingState = drag !== null;
  useEffect(() => {
    if (!isDraggingState) return;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';
    return () => { document.body.style.userSelect = prevUserSelect; };
  }, [isDraggingState]);

  useEffect(() => () => { teardownRef.current?.(); teardownRef.current = null; }, []);

  const getColumnRef = useCallback((/** @type {string} */ id) => {
    let cb = domRefs.current.colCbs.get(id);
    if (!cb) {
      cb = (/** @type {HTMLElement | null} */ el) => { if (el) domRefs.current.cols.set(id, el); else domRefs.current.cols.delete(id); };
      domRefs.current.colCbs.set(id, cb);
    }
    return cb;
  }, []);

  const getCardRef = useCallback((/** @type {string} */ slug) => {
    let cb = domRefs.current.cardCbs.get(slug);
    if (!cb) {
      cb = (/** @type {HTMLElement | null} */ el) => { if (el) domRefs.current.cards.set(slug, el); else domRefs.current.cards.delete(slug); };
      domRefs.current.cardCbs.set(slug, cb);
    }
    return cb;
  }, []);

  const handleCardPointerDown = useCallback((/** @type {any} */ event, /** @type {any} */ project) => {
    if (stateRef.current.disabled || event.button !== 0 || isInteractiveTarget(event.target)) return;
    const el = domRefs.current.cards.get(project.slug);
    if (!el) return;

    teardownRef.current?.();
    const startX = event.clientX;
    const startY = event.clientY;
    const rect = el.getBoundingClientRect();
    const fixedOrigin = measureFixedOriginOffset(el);
    const offsetX = startX - rect.left;
    const offsetY = startY - rect.top;
    let isDragging = false;
    let lastSample = { x: startX, t: performance.now() };
    /** @type {ReturnType<typeof setTimeout> | null} */
    let tiltTimer = null;
    /** @type {{ stage: string, index: number, beforeSlug: string | null } | null} */
    let lastTarget = null;

    const resetTilt = () => {
      if (tiltTimer !== null) { clearTimeout(tiltTimer); tiltTimer = null; }
      rawTilt.set(0);
    };
    const cleanup = () => {
      resetTilt();
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      teardownRef.current = null;
    };
    const updateTilt = (/** @type {number} */ clientX) => {
      const now = performance.now();
      const dt = Math.max(8, now - lastSample.t);
      const vx = ((clientX - lastSample.x) / dt) * 1000;
      lastSample = { x: clientX, t: now };
      if (stateRef.current.reduced) { resetTilt(); return; }
      rawTilt.set(computeDragTiltDeg(vx));
      if (tiltTimer !== null) clearTimeout(tiltTimer);
      tiltTimer = setTimeout(() => { tiltTimer = null; rawTilt.set(0); }, TILT_RESET_DELAY_MS);
    };
    const onPointerMove = (/** @type {PointerEvent} */ moveEvent) => {
      if (!isDragging) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < DRAG_THRESHOLD_PX) return;
        isDragging = true;
        lastSample = { x: moveEvent.clientX, t: performance.now() };
        rawTilt.set(0);
        dragX.set(moveEvent.clientX - offsetX - fixedOrigin.x);
        dragY.set(moveEvent.clientY - offsetY - fixedOrigin.y);
        lastTarget = findCardDropTarget({ columnEls: domRefs.current.cols, cardEls: domRefs.current.cards, columns: stateRef.current.columns, px: moveEvent.clientX, py: moveEvent.clientY, draggedSlug: project.slug, prevTarget: null });
        setDrag({ slug: project.slug, width: rect.width, height: rect.height, target: lastTarget });
        moveEvent.preventDefault();
        return;
      }
      moveEvent.preventDefault();
      dragX.set(moveEvent.clientX - offsetX - fixedOrigin.x);
      dragY.set(moveEvent.clientY - offsetY - fixedOrigin.y);
      updateTilt(moveEvent.clientX);
      const nextTarget = findCardDropTarget({ columnEls: domRefs.current.cols, cardEls: domRefs.current.cards, columns: stateRef.current.columns, px: moveEvent.clientX, py: moveEvent.clientY, draggedSlug: project.slug, prevTarget: lastTarget });
      if ((nextTarget?.stage ?? null) !== (lastTarget?.stage ?? null) || (nextTarget?.index ?? null) !== (lastTarget?.index ?? null)) {
        lastTarget = nextTarget;
        setDrag({ slug: project.slug, width: rect.width, height: rect.height, target: nextTarget });
      }
    };
    const onPointerUp = () => {
      cleanup();
      if (!isDragging) { onOpen(project); return; }
      const finalTarget = lastTarget;
      setDrag(null);
      if (!finalTarget) return;
      const targetList = (groupProjectsByStage(projectsRef.current ?? [], { query: '', status: 'all', sort: 'manual' })[finalTarget.stage] ?? []).filter(item => item.slug !== project.slug);
      const found = finalTarget.beforeSlug ? targetList.findIndex(item => item.slug === finalTarget.beforeSlug) : -1;
      void onPersistMove(project.slug, finalTarget.stage, found >= 0 ? found : targetList.length);
    };
    const onPointerCancel = () => { cleanup(); setDrag(null); };

    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    teardownRef.current = cleanup;
  }, [dragX, dragY, onOpen, onPersistMove, projectsRef, rawTilt]);

  return { drag, dragX, dragY, dragRotate, getColumnRef, getCardRef, handleCardPointerDown };
}
