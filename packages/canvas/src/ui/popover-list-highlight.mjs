// @ts-check
import { useEffect } from 'react';
import { isListOptionSelected } from './use-sliding-highlight.mjs';

const POPOVER_LIST_SELECTOR = ':is([role="menu"], [role="listbox"])';
const POPOVER_ITEM_SELECTOR = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"]';
const HIGHLIGHTED_SELECTOR = '[data-highlighted]:not([data-highlighted="false"])';
const SELF_OWNED_SELECTOR = '[data-sliding-pill-owner="self"], .slash-command-list, .agent-picker-session-rows, .agent-picker-models-list, .scene-icon-picker-grid, .canvas-token-options, .ui-preset-listbox, .bm-nav';
const ATTR_FILTER = ['data-highlighted', 'aria-selected', 'data-selected', 'aria-checked', 'aria-current', 'data-target-selected', 'data-bound'];

/** @param {any} element */
function isDisabledItem(element) {
  if (!element || typeof element.getAttribute !== 'function') return true;
  return (
    element.getAttribute('aria-disabled') === 'true'
    || element.getAttribute('data-disabled') === 'true'
    || (typeof element.hasAttribute === 'function' && element.hasAttribute('disabled'))
  );
}

/** @param {any} element @param {any} listEl */
function belongsToList(element, listEl) {
  if (!element || !listEl) return false;
  if (typeof element.closest === 'function') {
    return element.closest(POPOVER_LIST_SELECTOR) === listEl;
  }
  return Boolean(listEl.contains?.(element));
}

/** @param {any} listEl @param {any} itemEl */
function measureItemInList(listEl, itemEl) {
  if (!listEl || !itemEl) return null;
  if (typeof listEl.getBoundingClientRect !== 'function' || typeof itemEl.getBoundingClientRect !== 'function') {
    return null;
  }
  const listRect = listEl.getBoundingClientRect();
  const itemRect = itemEl.getBoundingClientRect();
  if (!listRect || !itemRect || !(itemRect.width > 0 && itemRect.height > 0)) return null;
  const scaleX = (Number.isFinite(listEl.offsetWidth) && listEl.offsetWidth > 0 && listRect.width > 0)
    ? (listRect.width / listEl.offsetWidth)
    : 1;
  const scaleY = (Number.isFinite(listEl.offsetHeight) && listEl.offsetHeight > 0 && listRect.height > 0)
    ? (listRect.height / listEl.offsetHeight)
    : 1;
  const roundPx = (/** @type {number} */ value) => Math.round(value * 100) / 100;
  return {
    x: roundPx((itemRect.left - listRect.left) / scaleX + (Number.isFinite(listEl.scrollLeft) ? listEl.scrollLeft : 0) - (Number.isFinite(listEl.clientLeft) ? listEl.clientLeft : 0)),
    y: roundPx((itemRect.top - listRect.top) / scaleY + (Number.isFinite(listEl.scrollTop) ? listEl.scrollTop : 0) - (Number.isFinite(listEl.clientTop) ? listEl.clientTop : 0)),
    width: roundPx(itemRect.width / scaleX),
    height: roundPx(itemRect.height / scaleY),
  };
}

/** @param {any} listEl */
function isEligibleList(listEl) {
  if (!listEl || listEl.nodeType !== 1) return false;
  if (typeof listEl.matches === 'function' && !listEl.matches(POPOVER_LIST_SELECTOR)) return false;
  if (typeof listEl.closest === 'function' && !listEl.closest('[popover]')) return false;
  if (typeof listEl.matches === 'function' && listEl.matches(SELF_OWNED_SELECTOR)) return false;
  if (listEl.dataset?.slidingPillOwner === 'self') return false;
  if (listEl.querySelector?.('[data-sliding-highlight]:not([data-sliding-highlight="popover"])')) return false;
  return true;
}

/** @param {any} listEl @param {any} doc */
function injectPillElement(listEl, doc) {
  const pill = doc.createElement('div');
  pill.className = 'ui-sliding-hover-pill';
  pill.setAttribute('aria-hidden', 'true');
  pill.setAttribute('data-sliding-highlight', 'popover');
  pill.style.opacity = '0';
  listEl.classList?.add?.('ui-popover-pill-host');
  if (listEl.dataset) listEl.dataset.hasPill = 'true';
  else listEl.setAttribute?.('data-has-pill', 'true');
  if (typeof listEl.prepend === 'function') listEl.prepend(pill);
  else if (typeof listEl.insertBefore === 'function') listEl.insertBefore(pill, listEl.firstChild ?? null);
  else listEl.appendChild?.(pill);
  return pill;
}

/** @param {any} listEl @param {any} doc @param {any} win @param {() => boolean} prefersReduced */
function bindPopoverList(listEl, doc, win, prefersReduced) {
  const pill = injectPillElement(listEl, doc);
  /** @type {{ pill: any, currentItem: any, hasPositioned: boolean, observer: any, moveTo: (itemEl: any, snap?: boolean) => void, detach: () => void }} */
  const entry = { pill, currentItem: null, hasPositioned: false, observer: null, moveTo: () => {}, detach: () => {} };

  const hide = () => {
    entry.currentItem = null;
    pill.style.opacity = '0';
  };

  /** @param {any} itemEl @param {boolean} [snap] */
  const moveTo = (itemEl, snap = false) => {
    if (!itemEl || !belongsToList(itemEl, listEl) || isDisabledItem(itemEl) || isListOptionSelected(itemEl)) {
      hide();
      return;
    }
    const rect = measureItemInList(listEl, itemEl);
    if (!rect) { hide(); return; }
    const shouldSnap = snap || !entry.hasPositioned || prefersReduced();
    if (shouldSnap && pill.dataset) pill.dataset.pillSnap = 'true';
    pill.style.width = `${rect.width}px`;
    pill.style.height = `${rect.height}px`;
    pill.style.transform = `translate3d(${rect.x}px, ${rect.y}px, 0)`;
    if (shouldSnap) {
      void pill.offsetWidth;
      if (pill.dataset) delete pill.dataset.pillSnap;
    }
    pill.style.opacity = '1';
    entry.currentItem = itemEl;
    entry.hasPositioned = true;
  };
  entry.moveTo = moveTo;

  /** @param {any} event */
  const onPointer = event => {
    const item = event?.target?.closest?.(POPOVER_ITEM_SELECTOR);
    if (!item || !belongsToList(item, listEl)) { hide(); return; }
    moveTo(item, false);
  };
  const onScroll = () => { if (entry.currentItem) moveTo(entry.currentItem, true); };
  const syncHighlighted = () => {
    const highlighted = listEl.querySelector?.(HIGHLIGHTED_SELECTOR);
    if (highlighted && belongsToList(highlighted, listEl)) { moveTo(highlighted, false); return; }
    if (entry.currentItem && isListOptionSelected(entry.currentItem)) hide();
  };

  listEl.addEventListener?.('pointermove', onPointer);
  listEl.addEventListener?.('pointerover', onPointer);
  listEl.addEventListener?.('pointerleave', hide);
  listEl.addEventListener?.('scroll', onScroll, { passive: true });

  const MutationObs = win?.MutationObserver ?? globalThis.MutationObserver;
  if (typeof MutationObs === 'function') {
    entry.observer = new MutationObs(() => {
      if (!entry.currentItem || isListOptionSelected(entry.currentItem)) { syncHighlighted(); return; }
      const highlighted = listEl.querySelector?.(HIGHLIGHTED_SELECTOR);
      if (highlighted && belongsToList(highlighted, listEl)) moveTo(highlighted, false);
    });
    entry.observer.observe(listEl, { attributes: true, subtree: true, attributeFilter: ATTR_FILTER });
  }

  entry.detach = () => {
    entry.observer?.disconnect?.();
    listEl.removeEventListener?.('pointermove', onPointer);
    listEl.removeEventListener?.('pointerover', onPointer);
    listEl.removeEventListener?.('pointerleave', hide);
    listEl.removeEventListener?.('scroll', onScroll);
    pill.remove?.();
    listEl.classList?.remove?.('ui-popover-pill-host');
    if (listEl.dataset) delete listEl.dataset.hasPill;
    else listEl.removeAttribute?.('data-has-pill');
  };

  syncHighlighted();
  return entry;
}

/**
 * 全局原生浮层菜单/下拉框滑动 Hover 胶囊接管控制器：
 * - 自动接管打开的 `[popover] :is([role="menu"], [role="listbox"])`（覆盖 Astryx Selector / DropdownMenu / ContextMenu / MoreMenu）；
 * - 跟踪指针 `pointermove`/`pointerover` 与键盘 `[data-highlighted]` 变更；
 * - 落在已选行时自动 `opacity: 0` 隐身不叠黑；
 * - 关闭或卸载时干净回收节点、事件与 MutationObserver，零泄漏；遵守 `prefers-reduced-motion: reduce`。
 */
export function createPopoverListHighlightController({
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  isReducedMotion = null,
} = {}) {
  /** @type {Map<any, ReturnType<typeof bindPopoverList>>} */
  const bindings = new Map();
  let destroyed = false;
  const prefersReduced = () => (typeof isReducedMotion === 'function'
    ? Boolean(/** @type {() => boolean} */ (isReducedMotion)())
    : Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches));

  /** @param {any} listEl */
  const detachList = listEl => {
    const entry = bindings.get(listEl);
    if (!entry) return;
    bindings.delete(listEl);
    entry.detach();
  };
  /** @param {any} listEl */
  const attachList = listEl => {
    if (destroyed || bindings.has(listEl) || !isEligibleList(listEl) || !doc?.createElement) return null;
    const entry = bindPopoverList(listEl, doc, win, prefersReduced);
    bindings.set(listEl, entry);
    return entry;
  };
  /** @param {any} popoverEl */
  const attachInsidePopover = popoverEl => {
    if (!popoverEl) return;
    if (popoverEl.matches?.(POPOVER_LIST_SELECTOR)) attachList(popoverEl);
    for (const listEl of popoverEl.querySelectorAll?.(POPOVER_LIST_SELECTOR) ?? []) attachList(listEl);
  };
  /** @param {any} popoverEl */
  const detachInsidePopover = popoverEl => {
    if (!popoverEl) return;
    for (const listEl of [...bindings.keys()]) {
      if (listEl === popoverEl || popoverEl.contains?.(listEl)) detachList(listEl);
    }
  };
  /** @param {any} event */
  const onToggle = event => {
    const target = event?.target;
    if (!target || (typeof target.matches === 'function' && !target.matches('[popover]'))) return;
    const isClosed = event?.newState === 'closed' || (event?.newState !== 'open' && target.matches?.(':popover-open') === false);
    if (isClosed) detachInsidePopover(target);
    else attachInsidePopover(target);
  };
  /** @param {any} event */
  const onLazyPointer = event => {
    const target = event?.target;
    const listEl = target?.closest?.(POPOVER_LIST_SELECTOR);
    if (!listEl || bindings.has(listEl)) return;
    const entry = attachList(listEl);
    const item = target?.closest?.(POPOVER_ITEM_SELECTOR);
    if (entry && item && belongsToList(item, listEl)) entry.moveTo(item, true);
  };

  /** @type {any} */
  let rootObserver = null;
  if (doc) {
    doc.addEventListener?.('toggle', onToggle, true);
    doc.addEventListener?.('pointerover', onLazyPointer, true);
    doc.addEventListener?.('pointermove', onLazyPointer, true);
    for (const popoverEl of doc.querySelectorAll?.('[popover]:popover-open') ?? []) attachInsidePopover(popoverEl);
    const MutationObs = win?.MutationObserver ?? globalThis.MutationObserver;
    if (typeof MutationObs === 'function' && doc.body) {
      rootObserver = new MutationObs(records => {
        for (const record of records) {
          for (const removed of record.removedNodes ?? []) {
            if (removed?.nodeType === 1) detachInsidePopover(removed);
          }
        }
      });
      rootObserver.observe(doc.body, { childList: true, subtree: true });
    }
  }

  return {
    attachList,
    detachList,
    attachInsidePopover,
    detachInsidePopover,
    getActiveCount: () => bindings.size,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      rootObserver?.disconnect?.();
      doc?.removeEventListener?.('toggle', onToggle, true);
      doc?.removeEventListener?.('pointerover', onLazyPointer, true);
      doc?.removeEventListener?.('pointermove', onLazyPointer, true);
      for (const listEl of [...bindings.keys()]) detachList(listEl);
    },
  };
}

/** 挂载于工作区根的全局原生浮层滑动 Hover 胶囊监听组件（无 DOM 输出）。 */
export function PopoverListHighlightObserver() {
  useEffect(() => {
    const controller = createPopoverListHighlightController();
    return () => controller.destroy();
  }, []);
  return null;
}
