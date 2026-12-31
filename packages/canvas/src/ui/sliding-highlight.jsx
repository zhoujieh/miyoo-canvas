// @ts-check
import React from 'react';
import { motion, useSlidingHighlight } from './motion';
import { isListOptionSelected } from './use-sliding-highlight.mjs';

const DEFAULT_SELECTOR = 'button, a, [role="option"], [role="radio"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="tab"]';

/**
 * 全站共用全向（X/Y/W/H）滑动 Hover 胶囊 Hook（直接封装 `@zhoujieh/miyoo-design/motion` `useSlidingHighlight`）。
 * @param {{
 *   itemSelector?: string,
 *   isSelected?: (element: HTMLElement) => boolean,
 *   enabled?: boolean,
 * }} [options]
 */
export function useListSlidingHighlight({
  itemSelector = DEFAULT_SELECTOR,
  isSelected = isListOptionSelected,
  enabled = true,
} = {}) {
  return useSlidingHighlight({ itemSelector, isSelected, enabled });
}

/**
 * 全向滑动 Hover 胶囊渲染层（配合 `useListSlidingHighlight` 或 `useSlidingHighlight` 的 `pillProps`）。
 * @param {{
 *   pillProps: any,
 *   className?: string,
 * }} props
 */
export function SlidingHighlightPill({ pillProps, className = '' }) {
  const merged = ['ui-sliding-hover-pill', className].filter(Boolean).join(' ');
  const { borderRadius: _inheritRadius, ...restStyle } = pillProps?.style ?? {};
  return <motion.span {...pillProps} style={restStyle} className={merged} />;
}

/**
 * 带全向滑动 Hover 胶囊的通用选择列表容器（标记 `data-sliding-pill-owner="self"` 防全局 observer 重复注入）。
 * @param {{
 *   as?: any,
 *   className?: string,
 *   pillClassName?: string,
 *   itemSelector?: string,
 *   isSelected?: (element: HTMLElement) => boolean,
 *   enabled?: boolean,
 *   children: any,
 *   [key: string]: any,
 * }} props
 */
export function SlidingHighlightList({
  as: Element = 'div',
  className = '',
  pillClassName = '',
  itemSelector = DEFAULT_SELECTOR,
  isSelected = isListOptionSelected,
  enabled = true,
  children,
  ...rest
}) {
  const highlight = useListSlidingHighlight({ itemSelector, isSelected, enabled });
  const merged = ['ui-popover-pill-host', className].filter(Boolean).join(' ');
  return (
    <Element
      ref={highlight.containerRef}
      {...highlight.containerProps}
      data-sliding-pill-owner="self"
      className={merged}
      {...rest}
    >
      <SlidingHighlightPill pillProps={highlight.pillProps} className={pillClassName} />
      {children}
    </Element>
  );
}
