// @ts-check
import { useEffect } from 'react';

const PANE_DOCK_OVERLAY_SELECTOR = '.slash-command-menu, .agent-picker-popover, [data-agent-picker-popover], [data-pane-dock-overlay]';
const PANE_HOST_SELECTOR = '.workspace-right-pane, .req-board-root, .comp-lib-root';

/**
 * 判定滚动/点击事件目标是否位于底部 Dock 与其关联浮层之外，用于自动收起会话列表。
 * @param {EventTarget | null | undefined} target
 * @param {{ contains?: (node: any) => boolean } | null | undefined} dockEl
 * @returns {boolean}
 */
export function shouldAutoCollapsePaneDock(target, dockEl) {
  if (!target) return false;
  if (dockEl && typeof dockEl.contains === 'function' && dockEl.contains(target)) {
    return false;
  }
  const node = /** @type {any} */ (target);
  const el = typeof node.closest === 'function' ? node : node.parentElement;
  if (el && typeof el.closest === 'function' && el.closest(PANE_DOCK_OVERLAY_SELECTOR)) {
    return false;
  }
  return true;
}

/**
 * 在 Dock 会话卡片展开期间监听宿主容器的外部滚动/点击事件，自动收起卡片。
 * @param {{ expanded: boolean, dockRef: import('react').RefObject<any>, dispatch: (action: any) => void }} params
 */
export function usePaneDockAutoCollapse({ expanded, dockRef, dispatch }) {
  useEffect(() => {
    if (!expanded) return undefined;
    const rootEl = dockRef.current;
    if (!rootEl) return undefined;
    const paneHost = rootEl.closest?.(PANE_HOST_SELECTOR) ?? rootEl.parentElement;
    if (!paneHost || typeof paneHost.addEventListener !== 'function') return undefined;
    const handleOutsideInteract = (/** @type {Event} */ event) => {
      if (!shouldAutoCollapsePaneDock(event.target, dockRef.current)) return;
      dispatch({ type: 'PATCH', patch: { expanded: false } });
    };
    paneHost.addEventListener('scroll', handleOutsideInteract, { capture: true, passive: true });
    paneHost.addEventListener('wheel', handleOutsideInteract, { capture: true, passive: true });
    paneHost.addEventListener('touchmove', handleOutsideInteract, { capture: true, passive: true });
    paneHost.addEventListener('pointerdown', handleOutsideInteract, { capture: true });
    return () => {
      paneHost.removeEventListener('scroll', handleOutsideInteract, { capture: true });
      paneHost.removeEventListener('wheel', handleOutsideInteract, { capture: true });
      paneHost.removeEventListener('touchmove', handleOutsideInteract, { capture: true });
      paneHost.removeEventListener('pointerdown', handleOutsideInteract, { capture: true });
    };
  }, [expanded, dockRef, dispatch]);
}
