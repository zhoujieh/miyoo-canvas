/**
 * 绑定 Escape 键关闭监听器；保留原有 capture / shouldIgnore / 冒泡控制语义。
 */
export function bindEscapeDismiss({
  target = typeof window !== 'undefined' ? window : null,
  capture = true,
  shouldIgnore = null,
  onEscape,
} = {}) {
  if (!target?.addEventListener || typeof onEscape !== 'function') return () => {};
  const listener = event => {
    if (event.key !== 'Escape') return;
    if (shouldIgnore?.(event)) return;
    onEscape(event);
  };
  target.addEventListener('keydown', listener, capture);
  return () => target.removeEventListener('keydown', listener, capture);
}

/**
 * 绑定外部 pointerdown 关闭监听器；isInside 返回 true 时忽略此次点击。
 */
export function bindOutsidePointerDown({
  target = typeof document !== 'undefined' ? document : null,
  capture = true,
  isInside = null,
  onOutside,
} = {}) {
  if (!target?.addEventListener || typeof onOutside !== 'function') return () => {};
  const listener = event => {
    if (isInside?.(event)) return;
    onOutside(event);
  };
  target.addEventListener('pointerdown', listener, capture);
  return () => target.removeEventListener('pointerdown', listener, capture);
}

/**
 * 悬停离开延时意图控制器：避免鼠标短暂穿过缝隙或 iframe 边界时浮层立即闪烁关闭。
 */
export function createHoverIntent({
  delay = 150,
  onLeave,
  setTimer = (...args) => setTimeout(...args),
  clearTimer = id => clearTimeout(id),
} = {}) {
  let timer = null;

  const cancel = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const schedule = () => {
    if (timer !== null) return;
    timer = setTimer(() => {
      timer = null;
      onLeave?.();
    }, delay);
  };

  return {
    cancel,
    schedule,
    dispose: cancel,
  };
}
