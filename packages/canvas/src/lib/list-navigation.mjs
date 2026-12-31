// @ts-check

/**
 * 循环计算列表键盘导航（ArrowDown / ArrowUp）的下一个高亮索引。
 * @param {number} currentIndex
 * @param {string} key
 * @param {number} count
 * @returns {number}
 */
export function resolveNextListIndex(currentIndex, key, count) {
  if (!Number.isFinite(count) || count <= 0) return 0;
  if (!Number.isFinite(currentIndex) || currentIndex < 0) {
    if (key === 'ArrowDown') return 0;
    if (key === 'ArrowUp') return count - 1;
    return 0;
  }
  const safe = currentIndex < count ? currentIndex : 0;
  if (key === 'ArrowDown') return (safe + 1) % count;
  if (key === 'ArrowUp') return (safe - 1 + count) % count;
  return safe;
}

/**
 * 判断列表高亮背景胶囊是否应跳过位移动画直接 `jump`（根治边缘滚动与首尾回绕抖动）：
 * - 首次定位或 reduced-motion → jump；
 * - 列表发生了滚动（`Math.abs(nextScrollTop - prevScrollTop) > 0.5`）→ jump；
 * - 跨首尾回绕或非相邻跳转（`|nextIndex - prevIndex| > 1`）→ jump；
 * - 屏幕坐标相对变化极小（`<= 2px`）→ jump；
 * - 仅在列表未滚动且可视区内相邻移动时播放平滑滑移动画。
 * @param {{
 *   prevIndex?: number | null,
 *   nextIndex?: number,
 *   prevTop?: number | null,
 *   nextTop?: number,
 *   prevScrollTop?: number,
 *   nextScrollTop?: number,
 *   reduced?: boolean,
 * }} [options]
 * @returns {boolean}
 */
export function shouldJumpHighlightPill({
  prevIndex = null,
  nextIndex = 0,
  prevTop = null,
  nextTop = 0,
  prevScrollTop = 0,
  nextScrollTop = 0,
  reduced = false,
} = {}) {
  if (reduced || prevIndex === null || prevTop === null) return true;
  if (Math.abs(nextScrollTop - prevScrollTop) > 0.5) return true;
  if (Math.abs(nextIndex - prevIndex) > 1) return true;
  if (Math.abs((nextTop - nextScrollTop) - (prevTop - prevScrollTop)) <= 2) return true;
  return false;
}

/**
 * @typedef {{
 *   offsetParent?: unknown,
 *   offsetTop?: number,
 *   offsetHeight?: number,
 *   getBoundingClientRect?: () => { top: number, bottom: number, height: number },
 *   scrollIntoView?: (options: { block: string, inline: string }) => void,
 * }} ScrollableItemLike
 *
 * @typedef {{
 *   scrollTop: number,
 *   clientHeight?: number,
 *   querySelector?: (selector: string) => ScrollableItemLike | null,
 *   getBoundingClientRect?: () => { top: number, bottom: number, height: number },
 * }} ScrollableListLike
 */

/**
 * 公共列表滚动定位：确保高亮项完全处于滚动容器可视区内，并返回滚动前后 `scrollTop`。
 * @param {ScrollableListLike | null | undefined} listEl
 * @param {number} [activeIndex]
 * @param {{ selector?: string, pad?: number }} [options]
 * @returns {{ scrolled: boolean, prevScrollTop: number, nextScrollTop: number }}
 */
export function scrollListActiveItemIntoView(listEl, activeIndex = 0, { selector = '[data-active="true"]', pad = 4 } = {}) {
  const prevScrollTop = Number.isFinite(listEl?.scrollTop) ? /** @type {number} */ (listEl?.scrollTop) : 0;
  if (!listEl) return { scrolled: false, prevScrollTop, nextScrollTop: prevScrollTop };
  if (activeIndex <= 0) {
    const changed = prevScrollTop !== 0;
    if (changed) listEl.scrollTop = 0;
    return { scrolled: changed, prevScrollTop, nextScrollTop: 0 };
  }
  const activeEl = listEl.querySelector?.(selector);
  if (!activeEl) return { scrolled: false, prevScrollTop, nextScrollTop: prevScrollTop };
  let scrolled = false;
  if (
    activeEl.offsetParent === listEl
    && typeof activeEl.offsetTop === 'number'
    && Number.isFinite(activeEl.offsetTop)
    && typeof activeEl.offsetHeight === 'number'
    && Number.isFinite(activeEl.offsetHeight)
    && activeEl.offsetHeight > 0
    && typeof listEl.clientHeight === 'number'
    && Number.isFinite(listEl.clientHeight)
    && listEl.clientHeight > 0
  ) {
    const itemTop = activeEl.offsetTop;
    const itemBottom = itemTop + activeEl.offsetHeight;
    if (itemTop < listEl.scrollTop + pad) {
      listEl.scrollTop = Math.max(0, itemTop - pad);
      scrolled = true;
    } else if (itemBottom > listEl.scrollTop + listEl.clientHeight - pad) {
      listEl.scrollTop = itemBottom - listEl.clientHeight + pad;
      scrolled = true;
    }
  } else {
    const listRect = listEl.getBoundingClientRect?.();
    const itemRect = activeEl.getBoundingClientRect?.();
    if (listRect && itemRect && listRect.height > 0 && itemRect.height > 0) {
      const scale = (typeof listEl.clientHeight === 'number' && Number.isFinite(listEl.clientHeight) && listEl.clientHeight > 0)
        ? (listRect.height / listEl.clientHeight)
        : 1;
      const scaledPad = pad * scale;
      if (itemRect.top < listRect.top + scaledPad) {
        listEl.scrollTop -= (listRect.top + scaledPad - itemRect.top) / scale;
        scrolled = true;
      } else if (itemRect.bottom > listRect.bottom - scaledPad) {
        listEl.scrollTop += (itemRect.bottom - (listRect.bottom - scaledPad)) / scale;
        scrolled = true;
      }
    } else if (typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      scrolled = true;
    }
  }
  const nextScrollTop = Number.isFinite(listEl.scrollTop) ? listEl.scrollTop : prevScrollTop;
  return { scrolled: scrolled || Math.abs(nextScrollTop - prevScrollTop) > 0.5, prevScrollTop, nextScrollTop };
}
