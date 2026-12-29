// @ts-check
import React from 'react';
import { Button } from './controls';
import { Glyph, SceneWorkingArcSvg } from './icons';
import { Presence, reducedMotion } from './motion';
import './loading-overlay.css';

/**
 * 通用全覆盖画板/容器磨砂蒙层 Loading 组件：
 * - 覆盖整个父容器（position: absolute; inset: 0; z-index: 6），半透明磨砂透出底层原截图；
 * - 支持 loading / error 双态，复用 SceneWorkingArcSvg 渐隐弧 Spinner 并遵守 prefers-reduced-motion；
 * - 通过 ui/motion 的 Presence 实现平滑淡入淡出过渡，零硬编码色值、零边框线条。
 */
export function LoadingOverlay(/** @type {any} */ {
  visible = false,
  title = '',
  detail = '',
  phase = 'loading',
  actionLabel = '重试',
  onAction = null,
  compact = false,
  className = '',
  testId = 'loading-overlay',
}) {
  const isError = phase === 'error';
  const reduced = Boolean(reducedMotion());
  const spinnerSize = compact ? 32 : 40;
  const mergedClass = ['ui-loading-overlay', className].filter(Boolean).join(' ');

  return (
    <Presence
      show={Boolean(visible)}
      motion="fade"
      className={mergedClass}
      data-phase={isError ? 'error' : 'loading'}
      data-compact={compact ? 'true' : undefined}
      data-testid={testId}
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      onPointerDown={(/** @type {any} */ event) => event.stopPropagation()}
    >
      {isError ? (
        <span className="ui-loading-overlay-error-icon" aria-hidden="true">
          <Glyph name="Info" size={compact ? 20 : 24} />
        </span>
      ) : (
        <span
          className="ui-loading-overlay-spinner"
          style={/** @type {any} */ ({ '--loading-overlay-spinner-size': `${spinnerSize}px` })}
          data-reduced-motion={reduced ? 'true' : undefined}
          aria-hidden="true"
        >
          {!reduced && <SceneWorkingArcSvg size={spinnerSize} />}
          <span className="ui-loading-overlay-spinner-dot" aria-hidden="true" />
        </span>
      )}
      {(title || detail) && (
        <div className="ui-loading-overlay-copy">
          {title && <p className="ui-loading-overlay-title">{title}</p>}
          {detail && <p className="ui-loading-overlay-detail">{detail}</p>}
        </div>
      )}
      {isError && typeof onAction === 'function' && (
        <Button
          size="sm"
          variant="ghost"
          className="ui-loading-overlay-action"
          label={actionLabel || '重试'}
          data-testid={`${testId}-action`}
          onClick={(/** @type {any} */ event) => {
            event.stopPropagation();
            onAction(event);
          }}
        />
      )}
    </Presence>
  );
}
