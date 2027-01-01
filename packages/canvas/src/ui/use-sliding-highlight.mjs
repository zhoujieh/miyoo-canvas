// @ts-check
import { useLayoutEffect, useRef } from 'react';
import { animateMotionValue, SLIDING_HIGHLIGHT_SPRING, useMotionValue } from './motion';
import { resolveNextListIndex, scrollListActiveItemIntoView, shouldJumpHighlightPill } from '../lib/list-navigation.mjs';

export { resolveNextListIndex, scrollListActiveItemIntoView, shouldJumpHighlightPill, SLIDING_HIGHLIGHT_SPRING };

const PILL_SPRING = SLIDING_HIGHLIGHT_SPRING ?? Object.freeze({ type: 'spring', stiffness: 580, damping: 42, mass: 0.45 });

/**
 * 判断列表项是否处于独立已选态（Hover 胶囊落在已选行时须自动隐身不叠黑）。
 * 注意：不将 `data-active` 默认视作已选态（部分列表如 token-picker 用 `data-active` 表示键盘高亮）。
 */
export function isListOptionSelected(/** @type {any} */ element) {
  if (!element || typeof element.getAttribute !== 'function') return false;
  const dataSelected = element.getAttribute('data-selected');
  if (dataSelected !== null && dataSelected !== 'false') return true;
  if (element.getAttribute('data-bound') === 'true') return true;
  if (element.getAttribute('data-target-selected') === 'true') return true;
  return (
    element.getAttribute('aria-selected') === 'true'
    || element.getAttribute('aria-pressed') === 'true'
    || element.getAttribute('aria-checked') === 'true'
    || element.getAttribute('aria-current') === 'true'
    || element.getAttribute('aria-current') === 'page'
  );
}

/**
 * 计算目标元素相对容器内容区的位置与尺寸（支持嵌套子元素、横向/二维网格与滚动偏移）。
 */
export function measureRelativePillRect(/** @type {any} */ listEl, /** @type {any} */ activeEl) {
  if (!listEl || !activeEl) return null;
  if (typeof listEl.getBoundingClientRect === 'function' && typeof activeEl.getBoundingClientRect === 'function') {
    const listRect = listEl.getBoundingClientRect();
    const itemRect = activeEl.getBoundingClientRect();
    if (listRect && itemRect && Number.isFinite(itemRect.width) && Number.isFinite(itemRect.height)) {
      if (!(itemRect.width > 0 && itemRect.height > 0)) return null;
      const scaleX = (Number.isFinite(listEl.offsetWidth) && listEl.offsetWidth > 0 && listRect.width > 0)
        ? (listRect.width / listEl.offsetWidth)
        : 1;
      const scaleY = (Number.isFinite(listEl.offsetHeight) && listEl.offsetHeight > 0 && listRect.height > 0)
        ? (listRect.height / listEl.offsetHeight)
        : 1;
      const roundPx = (/** @type {number} */ value) => Math.round(value * 100) / 100;
      return {
        left: roundPx((itemRect.left - listRect.left) / scaleX + (Number.isFinite(listEl.scrollLeft) ? listEl.scrollLeft : 0) - (Number.isFinite(listEl.clientLeft) ? listEl.clientLeft : 0)),
        top: roundPx((itemRect.top - listRect.top) / scaleY + (Number.isFinite(listEl.scrollTop) ? listEl.scrollTop : 0) - (Number.isFinite(listEl.clientTop) ? listEl.clientTop : 0)),
        width: roundPx(itemRect.width / scaleX),
        height: roundPx(itemRect.height / scaleY),
      };
    }
  }
  if (activeEl.offsetParent !== listEl || !(activeEl.offsetHeight > 0) || !(activeEl.offsetWidth > 0)) {
    return null;
  }
  return {
    left: Number.isFinite(activeEl.offsetLeft) ? activeEl.offsetLeft : 0,
    top: activeEl.offsetTop,
    width: activeEl.offsetWidth,
    height: activeEl.offsetHeight,
  };
}

/**
 * 列表全向平滑滑动 Hover 高亮背景胶囊 Hook（复用 `@zhoujieh/miyoo-design/motion` 弹簧物理参数）。
 * - 同时平滑动画 `x`、`y`、`width`、`height` 与 `opacity`，支持纵列、横排与二维网格；
 * - 悬停在已选行上时自动 `opacity: 0` 隐身不叠黑；
 * - 边缘滚动与首尾回绕自动 jump 防抖。
 */
export function useSlidingHighlightPill(/** @type {any} */ {
  listRef,
  activeIndex = 0,
  itemCount = 0,
  selector = '[data-active="true"]',
  resolveElement = null,
  isSelected = isListOptionSelected,
  onSelectedRow = null,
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
  const trackRef = useRef({ index: /** @type {number | null} */ (null), top: /** @type {number | null} */ (null), left: /** @type {number | null} */ (null), scrollTop: 0, scrollLeft: 0, resetKey });

  useLayoutEffect(() => {
    const listEl = listRef?.current;
    if (trackRef.current.resetKey !== resetKey) {
      trackRef.current = {
        index: null,
        top: null,
        left: null,
        scrollTop: Number.isFinite(listEl?.scrollTop) ? listEl.scrollTop : 0,
        scrollLeft: Number.isFinite(listEl?.scrollLeft) ? listEl.scrollLeft : 0,
        resetKey,
      };
    }
    const clearPill = (/** @type {number} */ scrollTop, /** @type {number} */ scrollLeft) => {
      opacity.jump(0);
      if (listEl?.dataset) delete listEl.dataset.hasPill;
      trackRef.current = { index: null, top: null, left: null, scrollTop, scrollLeft, resetKey };
    };
    if (!visible || !listEl || itemCount <= 0) {
      clearPill(
        Number.isFinite(listEl?.scrollTop) ? listEl.scrollTop : 0,
        Number.isFinite(listEl?.scrollLeft) ? listEl.scrollLeft : 0,
      );
      return undefined;
    }
    /** @type {any[]} */
    let activeAnims = [];
    const stopAnims = () => {
      for (const anim of activeAnims) anim?.stop?.();
      activeAnims = [];
    };
    const measure = (/** @type {boolean} */ allowAnimate, /** @type {boolean} */ allowScroll) => {
      const currentScrollTop = Number.isFinite(listEl.scrollTop) ? listEl.scrollTop : 0;
      const currentScrollLeft = Number.isFinite(listEl.scrollLeft) ? listEl.scrollLeft : 0;
      const { prevScrollTop, nextScrollTop } = (autoScroll && allowScroll && !resolveElement)
        ? scrollListActiveItemIntoView(listEl, activeIndex, { selector, pad })
        : { prevScrollTop: currentScrollTop, nextScrollTop: currentScrollTop };
      const activeEl = typeof resolveElement === 'function'
        ? resolveElement(listEl)
        : listEl.querySelector?.(selector);
      const rect = measureRelativePillRect(listEl, activeEl);
      if (!activeEl || !rect) {
        clearPill(nextScrollTop, currentScrollLeft);
        return;
      }
      if (listEl.dataset) listEl.dataset.hasPill = 'true';
      const selected = typeof onSelectedRow === 'boolean'
        ? onSelectedRow
        : (typeof isSelected === 'function' ? Boolean(isSelected(activeEl)) : false);
      const prev = trackRef.current;
      const movedX = prev.left !== null && Math.abs(rect.left - prev.left) > 2;
      const jump = !allowAnimate || (shouldJumpHighlightPill({
        prevIndex: prev.index,
        nextIndex: activeIndex,
        prevTop: prev.top,
        nextTop: rect.top,
        prevScrollTop,
        nextScrollTop,
        reduced,
      }) && !(movedX && !reduced && prev.index !== null && Math.abs(activeIndex - prev.index) === 1 && Math.abs(nextScrollTop - prevScrollTop) <= 0.5));
      trackRef.current = {
        index: activeIndex,
        top: rect.top,
        left: rect.left,
        scrollTop: nextScrollTop,
        scrollLeft: currentScrollLeft,
        resetKey,
      };
      stopAnims();
      opacity.jump(selected ? 0 : 1);
      if (jump) {
        x.jump(rect.left);
        y.jump(rect.top);
        w.jump(rect.width);
        h.jump(rect.height);
      } else {
        activeAnims = [
          animateMotionValue(x, rect.left, PILL_SPRING),
          animateMotionValue(y, rect.top, PILL_SPRING),
          animateMotionValue(w, rect.width, PILL_SPRING),
          animateMotionValue(h, rect.height, PILL_SPRING),
        ];
      }
    };
    measure(true, true);
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => measure(false, false)) : null;
    ro?.observe(listEl);
    return () => {
      ro?.disconnect?.();
      stopAnims();
    };
  }, [listRef, activeIndex, itemCount, selector, resolveElement, isSelected, onSelectedRow, pad, reduced, resetKey, visible, autoScroll, x, y, w, h, opacity]);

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
