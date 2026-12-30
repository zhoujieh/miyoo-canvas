// @ts-check
import { useCallback, useEffect, useRef, useState } from 'react';
import { useMotionValue } from '../ui/motion';

const DRAG_THRESHOLD_PX = 5;
const COL_HYSTERESIS_PX = 20;

/** @param {EventTarget | null} target */
function isExcludedHeaderTarget(target) {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('button, a, [role="button"], [role="menu"], [role="menuitem"], [aria-haspopup], [data-info-tip]'));
}

/**
 * Resolve target column slot index from horizontal pointer position using hysteresis.
 * @param {number} pointerX
 * @param {number[]} midpoints
 * @param {number | null} prevIndex
 * @param {number} [hysteresisPx]
 */
export function resolveStableColumnIndex(pointerX, midpoints, prevIndex = null, hysteresisPx = COL_HYSTERESIS_PX) {
  if (!midpoints.length) return 0;
  let index = midpoints.length - 1;
  for (let i = 0; i < midpoints.length; i++) {
    if (pointerX < midpoints[i]) {
      index = i;
      break;
    }
  }
  if (prevIndex === null || prevIndex === index || prevIndex < 0 || prevIndex >= midpoints.length) {
    return index;
  }
  if (index > prevIndex && pointerX <= midpoints[prevIndex] + hysteresisPx) return prevIndex;
  if (index < prevIndex && prevIndex - 1 >= 0 && pointerX >= midpoints[prevIndex - 1] - hysteresisPx) return prevIndex;
  return index;
}

/**
 * Pointer-based horizontal column drag hook using MotionValues (mutually exclusive with card drag).
 * @param {{ columnOrder: string[], disabled?: boolean, onPersistColumnOrder: (nextOrder: string[]) => Promise<void> }} options
 */
export function useProjectColumnDrag({ columnOrder, disabled = false, onPersistColumnOrder }) {
  const [colDrag, setColDrag] = useState(/** @type {{ id: string, width: number, height: number, targetIndex: number } | null} */ (null));
  const colX = useMotionValue(0);
  const colY = useMotionValue(0);
  const boardRef = useRef(/** @type {HTMLElement | null} */ (null));
  const slotEls = useRef(new Map());
  const refCbs = useRef(new Map());
  const teardownRef = useRef(/** @type {(() => void) | null} */ (null));
  const orderRef = useRef(columnOrder);
  orderRef.current = columnOrder;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  const isDraggingCol = colDrag !== null;
  useEffect(() => {
    if (!isDraggingCol) return;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';
    return () => {
      document.body.style.userSelect = prevUserSelect;
    };
  }, [isDraggingCol]);

  useEffect(() => () => {
    teardownRef.current?.();
    teardownRef.current = null;
  }, []);

  const getSlotRef = useCallback((/** @type {string} */ id) => {
    let cb = refCbs.current.get(id);
    if (!cb) {
      cb = (/** @type {HTMLElement | null} */ el) => {
        if (el) slotEls.current.set(id, el);
        else slotEls.current.delete(id);
      };
      refCbs.current.set(id, cb);
    }
    return cb;
  }, []);

  const handleHeaderPointerDown = useCallback((/** @type {any} */ event, /** @type {string} */ colId) => {
    if (disabledRef.current || event.button !== 0 || isExcludedHeaderTarget(event.target)) return;
    const slotEl = slotEls.current.get(colId);
    const boardEl = boardRef.current;
    if (!slotEl || !boardEl) return;

    const currentOrder = orderRef.current;
    const startIndex = currentOrder.indexOf(colId);
    if (startIndex < 0) return;

    teardownRef.current?.();
    const startX = event.clientX;
    const startY = event.clientY;
    const rect = slotEl.getBoundingClientRect();
    const offsetX = startX - rect.left;
    const offsetY = startY - rect.top;

    // Capture baseline horizontal centers once on grab (immune to Motion transforms during drag).
    const baselineCenters = currentOrder.map(id => {
      const el = slotEls.current.get(id);
      const r = el ? el.getBoundingClientRect() : rect;
      return r.left + r.width / 2;
    });

    let isDragging = false;
    let lastIndex = startIndex;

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
        colX.set(moveEvent.clientX - offsetX);
        colY.set(moveEvent.clientY - offsetY);
        lastIndex = resolveStableColumnIndex(moveEvent.clientX, baselineCenters, startIndex);
        setColDrag({ id: colId, width: rect.width, height: rect.height, targetIndex: lastIndex });
        moveEvent.preventDefault();
        return;
      }
      moveEvent.preventDefault();
      colX.set(moveEvent.clientX - offsetX);
      colY.set(moveEvent.clientY - offsetY);
      const nextIndex = resolveStableColumnIndex(moveEvent.clientX, baselineCenters, lastIndex);
      if (nextIndex !== lastIndex) {
        lastIndex = nextIndex;
        setColDrag({ id: colId, width: rect.width, height: rect.height, targetIndex: nextIndex });
      }
    };

    const onPointerUp = () => {
      cleanup();
      if (!isDragging) return;
      const finalIndex = lastIndex;
      setColDrag(null);
      if (finalIndex === startIndex) return;
      const rest = orderRef.current.filter(item => item !== colId);
      rest.splice(Math.max(0, Math.min(finalIndex, rest.length)), 0, colId);
      void onPersistColumnOrder(rest);
    };

    const onPointerCancel = () => {
      cleanup();
      setColDrag(null);
    };

    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    teardownRef.current = cleanup;
  }, [colX, colY, onPersistColumnOrder]);

  return { colDrag, colX, colY, boardRef, getSlotRef, handleHeaderPointerDown };
}
