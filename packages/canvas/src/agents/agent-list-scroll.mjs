// @ts-check

/**
 * 公共列表滚动定位：确保高亮项完全处于滚动容器可视区内，并返回滚动前后 `scrollTop`。
 * @param {any} listEl
 * @param {number} [activeIndex]
 * @param {{ selector?: string, pad?: number }} [options]
 */
export function scrollListActiveItemIntoView(listEl, activeIndex = 0, { selector = '[data-active="true"]', pad = 4 } = {}) {
  const prevScrollTop = Number.isFinite(listEl?.scrollTop) ? listEl.scrollTop : 0;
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
    && Number.isFinite(activeEl.offsetTop)
    && Number.isFinite(activeEl.offsetHeight)
    && activeEl.offsetHeight > 0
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
      const scale = (Number.isFinite(listEl.clientHeight) && listEl.clientHeight > 0)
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
