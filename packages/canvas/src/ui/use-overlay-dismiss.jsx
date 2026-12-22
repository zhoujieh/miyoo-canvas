import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import {
  bindEscapeDismiss,
  bindOutsidePointerDown,
  createHoverIntent,
} from './overlay-dismiss.mjs';

export { bindEscapeDismiss, bindOutsidePointerDown, createHoverIntent };

/**
 * 订阅 Escape 关闭浮层的公共 Hook；通过 ref 持有最新回调与守卫，避免重复解绑/重绑。
 */
export function useEscapeDismiss({
  active = true,
  target,
  capture = true,
  shouldIgnore = null,
  onEscape,
  layout = false,
} = {}) {
  const shouldIgnoreRef = useRef(shouldIgnore);
  shouldIgnoreRef.current = shouldIgnore;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  const useBindEffect = layout ? useLayoutEffect : useEffect;
  useBindEffect(() => {
    if (!active) return undefined;
    return bindEscapeDismiss({
      target,
      capture,
      shouldIgnore: event => Boolean(shouldIgnoreRef.current?.(event)),
      onEscape: event => onEscapeRef.current?.(event),
    });
  }, [active, target, capture]);
}

/**
 * 订阅外部 pointerdown 关闭浮层的公共 Hook；保留原事件阶段与冒泡语义。
 */
export function useOutsidePointerDown({
  active = true,
  target,
  capture = true,
  isInside = null,
  onOutside,
} = {}) {
  const isInsideRef = useRef(isInside);
  isInsideRef.current = isInside;
  const onOutsideRef = useRef(onOutside);
  onOutsideRef.current = onOutside;

  useEffect(() => {
    if (!active) return undefined;
    return bindOutsidePointerDown({
      target,
      capture,
      isInside: event => Boolean(isInsideRef.current?.(event)),
      onOutside: event => onOutsideRef.current?.(event),
    });
  }, [active, target, capture]);
}

/**
 * 组合浮层外部点击与 Escape 关闭监听。
 */
export function useOverlayDismiss({
  active = true,
  escapeTarget,
  pointerTarget,
  capture = true,
  shouldIgnore = null,
  isInside = null,
  onEscape,
  onOutside,
} = {}) {
  useEscapeDismiss({
    active: active && typeof onEscape === 'function',
    target: escapeTarget,
    capture,
    shouldIgnore,
    onEscape,
  });
  useOutsidePointerDown({
    active: active && typeof onOutside === 'function',
    target: pointerTarget,
    capture,
    isInside,
    onOutside,
  });
}

/**
 * 悬停离开延时意图 Hook；返回 { scheduleLeave, cancelLeave }。
 */
export function useHoverIntent({ delay = 150, onLeave } = {}) {
  const onLeaveRef = useRef(onLeave);
  onLeaveRef.current = onLeave;
  const controllerRef = useRef(null);
  if (!controllerRef.current) {
    controllerRef.current = createHoverIntent({
      delay,
      onLeave: () => onLeaveRef.current?.(),
    });
  }

  useEffect(() => () => controllerRef.current?.dispose(), []);

  const cancelLeave = useCallback(() => {
    controllerRef.current?.cancel();
  }, []);

  const scheduleLeave = useCallback(() => {
    controllerRef.current?.schedule();
  }, []);

  return { scheduleLeave, cancelLeave };
}
