// @ts-check
import { useLayoutEffect, useRef } from 'react';
import { animateMotionValue, useMotionValue } from './motion';
import { resolveNextListIndex, scrollListActiveItemIntoView, shouldJumpHighlightPill } from '../agents/agent-launch-model.mjs';

export { resolveNextListIndex, scrollListActiveItemIntoView, shouldJumpHighlightPill };

const PILL_SPRING = Object.freeze({ type: 'spring', stiffness: 580, damping: 42, mass: 0.45 });

/**
 * 列表平滑滑动高亮背景胶囊 Hook（复用 `shouldJumpHighlightPill` 边缘滚动与首尾回绕直接 jump 防抖）。
 */
export function useSlidingHighlightPill(/** @type {any} */ {
  listRef,
  activeIndex = 0,
  itemCount = 0,
  selector = '[data-active="true"]',
  pad = 4,
  reduced = false,
  resetKey = '',
  visible = true,
  autoScroll = true,
}) {
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const w = useMotionValue(0);
  const h = useMotionValue(0);
  const opacity = useMotionValue(0);
  const trackRef = useRef({ index: null, top: null, scrollTop: 0, resetKey });

  useLayoutEffect(() => {
    const listEl = listRef?.current;
    if (trackRef.current.resetKey !== resetKey) {
      trackRef.current = { index: null, top: null, scrollTop: Number.isFinite(listEl?.scrollTop) ? listEl.scrollTop : 0, resetKey };
    }
    const clearPill = (/** @type {any} */ scrollTop) => {
      opacity.jump(0);
      if (listEl?.dataset) delete listEl.dataset.hasPill;
      trackRef.current = { index: null, top: null, scrollTop, resetKey };
    };
    if (!visible || !listEl || itemCount <= 0) {
      clearPill(Number.isFinite(listEl?.scrollTop) ? listEl.scrollTop : 0);
      return undefined;
    }
    let activeAnim = /** @type {any} */ (null);
    const measure = (/** @type {any} */ allowAnimate, /** @type {any} */ allowScroll) => {
      const currentScrollTop = Number.isFinite(listEl.scrollTop) ? listEl.scrollTop : 0;
      const { prevScrollTop, nextScrollTop } = (autoScroll && allowScroll)
        ? scrollListActiveItemIntoView(listEl, activeIndex, { selector, pad })
        : { prevScrollTop: currentScrollTop, nextScrollTop: currentScrollTop };
      const activeEl = listEl.querySelector?.(selector);
      if (!activeEl || activeEl.offsetParent !== listEl || !(activeEl.offsetHeight > 0) || !(activeEl.offsetWidth > 0)) {
        clearPill(nextScrollTop);
        return;
      }
      if (listEl.dataset) listEl.dataset.hasPill = 'true';
      const nextTop = activeEl.offsetTop;
      const nextHeight = activeEl.offsetHeight;
      const nextLeft = Number.isFinite(activeEl.offsetLeft) ? activeEl.offsetLeft : 0;
      const nextWidth = activeEl.offsetWidth;
      const prev = trackRef.current;
      const jump = !allowAnimate || shouldJumpHighlightPill({
        prevIndex: prev.index,
        nextIndex: activeIndex,
        prevTop: prev.top,
        nextTop,
        prevScrollTop,
        nextScrollTop,
        reduced,
      });
      trackRef.current = { index: activeIndex, top: nextTop, scrollTop: nextScrollTop, resetKey };
      x.jump(nextLeft);
      w.jump(nextWidth);
      h.jump(nextHeight);
      opacity.jump(1);
      activeAnim?.stop?.();
      activeAnim = null;
      if (jump) {
        y.jump(nextTop);
      } else {
        activeAnim = animateMotionValue(y, nextTop, PILL_SPRING);
      }
    };
    measure(true, true);
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => measure(false, false)) : null;
    ro?.observe(listEl);
    return () => {
      ro?.disconnect?.();
      activeAnim?.stop?.();
    };
  }, [listRef, activeIndex, itemCount, selector, pad, reduced, resetKey, visible, autoScroll, x, y, w, h, opacity]);

  return { x, y, width: w, height: h, opacity };
}

/**
 * 收集左侧场景导航栏中当前展开的可见场景 ID（按视觉顺序平铺）。
 */
export function collectVisibleNavSceneIds(/** @type {any} */ groups = [], /** @type {any} */ collapsed = []) {
  const collapsedSet = new Set(Array.isArray(collapsed) ? collapsed : []);
  const ids = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    if (!group || collapsedSet.has(group.id)) continue;
    for (const item of Array.isArray(group.items) ? group.items : []) {
      if (item?.id) ids.push(item.id);
    }
  }
  return ids;
}

/**
 * 处理 `create` 视图模型列表键盘上下循环移动 hover 光标、Enter 提交选中或确认关闭，以及左右键推理等级切换。
 * - ArrowUp / ArrowDown 仅通过 onMove 移动 hover 光标，不直接修改已选模型；
 * - Enter：若 hoveredIndex 指向非当前已选模型且提供 onSelectModel，则先提交选中并保持面板打开；否则执行原有确认/关闭。
 */
export function handleModelListKeyDown(/** @type {any} */ event, /** @type {any} */ {
  models = [],
  activeIndex = 0,
  hoveredIndex = null,
  selectedIndex = -1,
  onMove = null,
  onSelectModel = null,
  busy = false,
  effortOptions = [],
  effortValue = null,
  onEffortChange = null,
  showSubmitButton = true,
  hasPendingSubmit = false,
  canConfirm = false,
  onConfirm = null,
  onConfirmClose = null,
} = {}) {
  if (!event || event.defaultPrevented || event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.target?.closest?.('.agent-picker-rail')) return false;
  if (event.key === 'Enter' && !event.shiftKey) {
    if (event.target?.closest?.('[data-testid="agent-picker-switch-sessions"], [data-testid="agent-link-existing-trigger"], [data-testid="agent-launch-retry"], [data-testid="agent-launch-models-error"]')) return false;
    if (event.target?.closest?.('input, textarea, select') && !onConfirm && !onConfirmClose) return false;
    if (
      hoveredIndex !== null
      && Number.isInteger(hoveredIndex)
      && hoveredIndex >= 0
      && hoveredIndex < models.length
      && hoveredIndex !== selectedIndex
      && typeof onSelectModel === 'function'
    ) {
      if (busy) return false;
      event.preventDefault?.();
      event.stopPropagation?.();
      onSelectModel(models[hoveredIndex], hoveredIndex);
      return true;
    }
    if (showSubmitButton || hasPendingSubmit) {
      if (!canConfirm || busy || typeof onConfirm !== 'function') return false;
      event.preventDefault?.();
      event.stopPropagation?.();
      onConfirm();
      return true;
    }
    if (canConfirm && !busy && typeof onConfirmClose === 'function') {
      event.preventDefault?.();
      event.stopPropagation?.();
      onConfirmClose();
      return true;
    }
    return false;
  }
  if (event.target?.closest?.('[role="slider"], .effort-elastic-track-hit, input, textarea, select')) return false;
  if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && models.length) {
    event.preventDefault?.();
    event.stopPropagation?.();
    onMove?.(resolveNextListIndex(activeIndex, event.key, models.length));
    return true;
  }
  if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !busy && effortOptions.length > 1 && typeof onEffortChange === 'function') {
    event.preventDefault?.();
    event.stopPropagation?.();
    const cur = effortOptions.findIndex((/** @type {any} */ opt) => opt?.value === effortValue);
    const safeCur = cur >= 0 ? cur : 0;
    const next = Math.max(0, Math.min(effortOptions.length - 1, safeCur + (event.key === 'ArrowRight' ? 1 : -1)));
    if (next !== safeCur) onEffortChange(effortOptions[next].value);
    return true;
  }
  return false;
}

/**
 * 仅在左侧场景导航栏 `.bm-nav` 焦点范围内处理 ArrowUp/ArrowDown/Enter（绝不拦截 Alt+Arrow 排序与输入框编辑）。
 */
export function handleSceneNavKeyDown(/** @type {any} */ event, /** @type {any} */ {
  visibleIds = [],
  activeIndex = 0,
  editing = false,
  onMove = null,
  onSwitch = null,
} = {}) {
  if (!event || editing || event.defaultPrevented || event.nativeEvent?.isComposing || event.keyCode === 229) return false;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  if (event.target?.closest?.('input, textarea, select, [contenteditable="true"]')) return false;
  if (!Array.isArray(visibleIds) || visibleIds.length === 0) return false;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault?.();
    const nextIdx = resolveNextListIndex(activeIndex, event.key, visibleIds.length);
    onMove?.(nextIdx, visibleIds[nextIdx]);
    return true;
  }
  if (event.key === 'Enter') {
    const row = event.target?.closest?.('.bm-item-row');
    if (!row) return false;
    const safeIdx = Math.max(0, Math.min(activeIndex, visibleIds.length - 1));
    const targetId = visibleIds[safeIdx];
    if (targetId && onSwitch) {
      event.preventDefault?.();
      onSwitch(targetId);
      return true;
    }
  }
  return false;
}
