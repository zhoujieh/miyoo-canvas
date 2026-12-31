// @ts-check
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  bindAgentPickerDismissListeners,
  computeAnchoredPopoverStyle,
  filterOnlineBots,
  normalizeBotDescriptors,
  resolveEffectivePickerView,
} from './agent-launch-model.mjs';
import { triggerAgentTitlesRefresh } from './agent-status-pill';

const EXIT_UNMOUNT_FALLBACK_MS = 400;

/**
 * 管理已展开（或退场动画中）AgentPickerPopover 的锚定定位、标题刷新、焦点恢复、外部关闭与退场卸载。
 * 仅在 Popover 激活时挂载，未点开时 0 空跑效应。
 * @param {any} params
 */
export function useAgentPickerPopover({
  open,
  anchorRef,
  triggerRef,
  triggerSelector,
  placement,
  alignment,
  matchAnchorWidth,
  focusNonce,
  trapOutsideClick,
  onClose,
  onEscapeClose,
  onOutsideClose,
  onExited,
  panelProps,
}) {
  const popoverRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const openRef = useRef(open);
  openRef.current = open;
  const hadPresenceNodeRef = useRef(false);
  const [positioned, setPositioned] = useState(/** @type {any} */ (null));

  const popoverBotCount = useMemo(() => {
    const rawBots = Array.isArray(panelProps.bots)
      ? panelProps.bots
      : (Array.isArray(panelProps.catalog?.bots) ? panelProps.catalog.bots : (Array.isArray(panelProps.launchState?.bots) ? panelProps.launchState.bots : []));
    return filterOnlineBots(normalizeBotDescriptors(rawBots)).length;
  }, [panelProps.bots, panelProps.catalog?.bots, panelProps.launchState?.bots]);

  const effectiveView = resolveEffectivePickerView({
    view: panelProps.view,
    sessionCount: panelProps.agents?.length ?? 0,
    botCount: popoverBotCount,
    canCreate: panelProps.canCreate !== false,
  });

  const updatePosition = useCallback(() => {
    if (!anchorRef?.current || typeof window === 'undefined') return;
    const anchorRect = anchorRef.current.getBoundingClientRect();
    const result = computeAnchoredPopoverStyle(anchorRect, {
      placement,
      alignment,
      popoverWidth: effectiveView === 'create' || effectiveView === 'link' ? 360 : 280,
      popoverHeight: effectiveView === 'create' || effectiveView === 'link' ? 316 : 240,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      gap: 8,
      margin: 8,
      anchorEdges: true,
      matchAnchorWidth,
    });
    if (!result) return;
    setPositioned((/** @type {any} */ prev) => (
      prev
      && prev.resolvedPlacement === result.resolvedPlacement
      && prev.style?.left === result.style.left
      && prev.style?.right === result.style.right
      && prev.style?.top === result.style.top
      && prev.style?.bottom === result.style.bottom
      && prev.style?.width === result.style.width
        ? prev
        : result
    ));
  }, [anchorRef, placement, alignment, matchAnchorWidth, effectiveView]);

  useLayoutEffect(() => {
    if (open) updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (open) {
      if (effectiveView === 'sessions' && (panelProps.agents?.length ?? 0) > 0) {
        triggerAgentTitlesRefresh();
      }
      return undefined;
    }
    const timer = setTimeout(() => {
      if (!openRef.current) onExited?.();
    }, EXIT_UNMOUNT_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [open, effectiveView, panelProps.agents?.length, onExited]);

  useEffect(() => {
    if (!open || !focusNonce || typeof requestAnimationFrame !== 'function') return undefined;
    const raf = requestAnimationFrame(() => {
      const target = /** @type {HTMLElement | null} */ (popoverRef.current?.querySelector(
        '[data-testid="agent-bot-item"][data-selected="true"], [data-testid="agent-launch-submit"]:not(:disabled, [aria-disabled="true"]), [data-testid="agent-launch-model"][data-selected="true"], [data-testid="agent-send-option"], [data-testid="agent-launch-provider"][data-selected="true"]',
      ));
      target?.focus?.({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, focusNonce, effectiveView]);

  useEffect(() => {
    if (!open) return undefined;
    return bindAgentPickerDismissListeners({
      anchorRef, triggerRef, triggerSelector, popoverRef, matchAnchorWidth,
      trapOutsideClick, onClose, onEscapeClose, onOutsideClose, onViewportChange: updatePosition,
    });
  }, [open, anchorRef, triggerRef, triggerSelector, matchAnchorWidth, trapOutsideClick, onClose, onEscapeClose, onOutsideClose, updatePosition]);

  const handlePresenceRef = useCallback((/** @type {any} */ el) => {
    if (el) {
      hadPresenceNodeRef.current = true;
    } else if (hadPresenceNodeRef.current && !openRef.current) {
      hadPresenceNodeRef.current = false;
      onExited?.();
    }
  }, [onExited]);

  return { popoverRef, openRef, positioned, effectiveView, handlePresenceRef };
}
