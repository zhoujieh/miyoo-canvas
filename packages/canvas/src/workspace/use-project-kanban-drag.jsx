// @ts-check
import { useCallback, useEffect, useRef, useState } from 'react';
import { groupProjectsByStage } from './project-list-model.mjs';

const DRAG_THRESHOLD_PX = 5;

/** @param {EventTarget | null} target */
function isInteractiveTarget(target) {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('button, a, [role="menu"], [role="menuitem"], .project-board-card-menu'));
}

/**
 * Pointer-based drag & drop hook for the 4-column project kanban board.
 * @param {{ groupedProjects: Record<string, any[]>, projectsRef: { current: any[] | null }, onOpen: (project: any) => void, onPersistMove: (slug: string, toStage: string, toIndex: number | undefined) => Promise<void> }} options
 */
export function useProjectKanbanDrag({ groupedProjects, projectsRef, onOpen, onPersistMove }) {
  const [drag, setDrag] = useState(/** @type {any} */ (null));
  const columnEls = useRef(new Map());
  const cardEls = useRef(new Map());
  const columnRefCbs = useRef(new Map());
  const cardRefCbs = useRef(new Map());
  const teardownRef = useRef(/** @type {(() => void) | null} */ (null));
  const columnsRef = useRef(groupedProjects);
  columnsRef.current = groupedProjects;

  useEffect(() => () => {
    teardownRef.current?.();
    teardownRef.current = null;
  }, []);

  const getColumnRef = useCallback((/** @type {string} */ id) => {
    let cb = columnRefCbs.current.get(id);
    if (!cb) {
      cb = (/** @type {HTMLElement | null} */ el) => {
        if (el) columnEls.current.set(id, el);
        else columnEls.current.delete(id);
      };
      columnRefCbs.current.set(id, cb);
    }
    return cb;
  }, []);

  const getCardRef = useCallback((/** @type {string} */ slug) => {
    let cb = cardRefCbs.current.get(slug);
    if (!cb) {
      cb = (/** @type {HTMLElement | null} */ el) => {
        if (el) cardEls.current.set(slug, el);
        else cardEls.current.delete(slug);
      };
      cardRefCbs.current.set(slug, cb);
    }
    return cb;
  }, []);

  const computeDropTarget = useCallback((/** @type {number} */ px, /** @type {number} */ py, /** @type {string} */ draggedSlug) => {
    for (const [colId, el] of columnEls.current.entries()) {
      const rect = el.getBoundingClientRect();
      if (px < rect.left || px > rect.right || py < rect.top || py > rect.bottom) continue;
      const visibleItems = (columnsRef.current[colId] ?? []).filter(item => item.slug !== draggedSlug);
      let index = visibleItems.length;
      let beforeSlug = null;
      for (let i = 0; i < visibleItems.length; i++) {
        const cardEl = cardEls.current.get(visibleItems[i].slug);
        if (!cardEl) continue;
        const cardRect = cardEl.getBoundingClientRect();
        if (py < cardRect.top + cardRect.height / 2) {
          index = i;
          beforeSlug = visibleItems[i].slug;
          break;
        }
      }
      return { stage: colId, index, beforeSlug };
    }
    return null;
  }, []);

  const handleCardPointerDown = useCallback((/** @type {any} */ event, /** @type {any} */ project) => {
    if (event.button !== 0 || isInteractiveTarget(event.target)) return;
    const el = cardEls.current.get(project.slug);
    if (!el) return;

    teardownRef.current?.();
    const startX = event.clientX;
    const startY = event.clientY;
    const rect = el.getBoundingClientRect();
    const offsetX = startX - rect.left;
    const offsetY = startY - rect.top;
    let isDragging = false;
    /** @type {{ stage: string, index: number, beforeSlug: string | null } | null} */
    let lastTarget = null;

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      teardownRef.current = null;
    };

    const onPointerMove = (/** @type {PointerEvent} */ moveEvent) => {
      if (!isDragging) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < DRAG_THRESHOLD_PX) return;
        isDragging = true;
      }
      moveEvent.preventDefault();
      lastTarget = computeDropTarget(moveEvent.clientX, moveEvent.clientY, project.slug);
      setDrag({
        slug: project.slug,
        width: rect.width,
        height: rect.height,
        offsetX,
        offsetY,
        pointerX: moveEvent.clientX,
        pointerY: moveEvent.clientY,
        target: lastTarget,
      });
    };

    const onPointerUp = () => {
      cleanup();
      setDrag(null);
      if (!isDragging) {
        onOpen(project);
        return;
      }
      const finalTarget = lastTarget;
      if (!finalTarget) return;
      const allProjects = projectsRef.current ?? [];
      const manualMap = groupProjectsByStage(allProjects, { query: '', status: 'all', sort: 'manual' });
      const targetList = (manualMap[finalTarget.stage] ?? []).filter(item => item.slug !== project.slug);
      let fullIndex = targetList.length;
      if (finalTarget.beforeSlug) {
        const beforeSlug = finalTarget.beforeSlug;
        const found = targetList.findIndex(item => item.slug === beforeSlug);
        if (found >= 0) fullIndex = found;
      }
      void onPersistMove(project.slug, finalTarget.stage, fullIndex);
    };

    const onPointerCancel = () => {
      cleanup();
      setDrag(null);
    };

    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    teardownRef.current = cleanup;
  }, [computeDropTarget, onOpen, onPersistMove, projectsRef]);

  return { drag, getColumnRef, getCardRef, handleCardPointerDown };
}
