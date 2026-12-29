// @ts-check
import React, { memo } from 'react';

export const RESIZE_EDGES = ['n', 's', 'e', 'w'];
export const RESIZE_CORNERS = ['nw', 'ne', 'sw', 'se'];
export const RESIZE_HANDLES = [...RESIZE_EDGES, ...RESIZE_CORNERS];

/**
 * 统一 8 向自由缩放交互手柄组件（四条完整边缘 n/s/e/w + 四个角点 nw/ne/sw/se）：
 * - 供 Section 容器、自定义尺寸画板、自由文本与自由图片共用；
 * - 四边覆盖整条边框任意位置可拖缩放，四角具备更高命中优先级与可选可见角标。
 */
export const ResizeHandles = memo(function ResizeHandles(/** @type {any} */ {
  targetType,
  targetId,
  handles = RESIZE_HANDLES,
  showCorners = true,
  className = '',
  ariaLabelPrefix = '调整大小',
  onHandlePointerDown,
  onHandleClick,
  onHandleDoubleClick,
}) {
  const handleAttr = targetType === 'section'
    ? 'data-section-resize-handle'
    : targetType === 'board'
      ? 'data-board-resize-handle'
      : 'data-element-resize-handle';
  const idAttr = targetType === 'section'
    ? 'data-section-id'
    : targetType === 'board'
      ? 'data-board-id'
      : 'data-element-id';

  return (
    <div
      className={['canvas-resize-handles', className].filter(Boolean).join(' ')}
      data-resize-target={targetType}
      data-corners-visible={showCorners || undefined}
      aria-hidden="true"
    >
      {handles.map((/** @type {any} */ handle) => {
        const isEdge = RESIZE_EDGES.includes(handle);
        const extraAttrs = {
          [handleAttr]: handle,
          [idAttr]: targetId,
        };
        return (
          <button
            key={handle}
            type="button"
            tabIndex={-1}
            className={[
              'canvas-resize-handle',
              isEdge ? 'canvas-resize-edge' : 'canvas-resize-corner',
              `canvas-resize-handle--${handle}`,
              'nodrag',
            ].join(' ')}
            data-resize-handle={handle}
            data-resize-id={targetId}
            aria-label={`${ariaLabelPrefix} ${handle}`}
            onPointerDown={onHandlePointerDown ? (/** @type {any} */ event) => onHandlePointerDown(event, handle) : undefined}
            onClick={onHandleClick ? (/** @type {any} */ event) => onHandleClick(event, handle) : undefined}
            onDoubleClick={onHandleDoubleClick ? (/** @type {any} */ event) => onHandleDoubleClick(event, handle) : undefined}
            {...extraAttrs}
          />
        );
      })}
    </div>
  );
});
