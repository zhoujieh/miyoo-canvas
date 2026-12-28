// @ts-check
import React, { useEffect, useLayoutEffect, useState } from 'react';
import { IconButton, Text } from './controls';
import { Glyph } from './icons';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from './motion';
import { useEscapeDismiss } from './use-overlay-dismiss';
import './spotlight-guide.css';

const DEFAULT_PADDING = 4;
const BUBBLE_GAP = 10;
const VIEWPORT_MARGIN = 12;

function measureRect(/** @type {any} */ target, /** @type {any} */ padding) {
  if (!target || typeof target.getBoundingClientRect !== 'function') return null;
  const r = target.getBoundingClientRect();
  if (!r || (r.width === 0 && r.height === 0)) return null;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const left = Math.max(0, r.left - padding);
  const top = Math.max(0, r.top - padding);
  const right = Math.min(vw, r.right + padding);
  const bottom = Math.min(vh, r.bottom + padding);
  return { left, top, right, bottom, width: right - left, height: bottom - top, vw, vh };
}

export function buildCutoutClipPath(/** @type {any} */ rect) {
  if (!rect) return undefined;
  const { left, top, right, bottom, width, height } = rect;
  const vw = rect.vw ?? (typeof window !== 'undefined' ? window.innerWidth : Math.max(right, 1280));
  const vh = rect.vh ?? (typeof window !== 'undefined' ? window.innerHeight : Math.max(bottom, 720));
  const r = Math.max(0, Math.min(width, height) / 2);
  const outer = `M 0 0 H ${vw} V ${vh} H 0 Z`;
  const inner = r > 0
    ? `M ${left + r} ${top} H ${right - r} A ${r} ${r} 0 0 1 ${right} ${top + r} V ${bottom - r} A ${r} ${r} 0 0 1 ${right - r} ${bottom} H ${left + r} A ${r} ${r} 0 0 1 ${left} ${bottom - r} V ${top + r} A ${r} ${r} 0 0 1 ${left + r} ${top} Z`
    : '';
  return `path(evenodd, '${outer}${inner ? ` ${inner}` : ''}')`;
}

function bubblePosition(/** @type {any} */ rect) {
  if (!rect) return null;
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const top = Math.round(rect.bottom + BUBBLE_GAP);
  const right = Math.max(VIEWPORT_MARGIN, Math.round(viewportWidth - rect.right));
  return { top: `${top}px`, right: `${right}px` };
}

/**
 * 构造聚光灯提示气泡与高亮环动效配置：
 * - 毛玻璃入场保持首帧 opacity: 1（仅位移/微缩过渡）；
 * - 退场单独指定 exit 时长与 ease-in，避免被入场 opacity duration: 0 覆盖导致 0ms 瞬断。
 */
export function getSpotlightMotionConfig(/** @type {any} */ { reduced = false } = {}) {
  const exitTransition = {
    duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.exit,
    ease: MOTION_EASE.in,
  };
  return {
    bubbleInitial: reduced ? { opacity: 0 } : { opacity: 1, y: -4, scale: 0.98 },
    bubbleAnimate: { opacity: 1, y: 0, scale: 1 },
    bubbleExit: reduced
      ? { opacity: 0, transition: exitTransition }
      : { opacity: 0, y: -4, scale: 0.98, transition: exitTransition },
    ringInitial: reduced ? { opacity: 0 } : { opacity: 1, scale: 0.96 },
    ringAnimate: { opacity: 1, scale: 1 },
    ringExit: { opacity: 0, transition: exitTransition },
    enterTransition: reduced
      ? { duration: MOTION_DURATION.reduced, ease: MOTION_EASE.out }
      : {
          default: { duration: MOTION_DURATION.base, ease: MOTION_EASE.out },
          opacity: { duration: 0 },
        },
  };
}

/**
 * 通用聚光灯首次引导组件（收口于 src/ui/）：
 * - 通过 evenodd clip-path 挖空目标按钮，保留原生点击/悬停直达；
 * - 毛玻璃提示气泡入场首帧 opacity: 1，支持双主题与 prefers-reduced-motion；
 * - 焦点环仅在 html[data-input-modality="keyboard"] 下显现；
 * - 点击目标按钮、气泡关闭按钮或遮罩空白处即刻收起。
 */
export function SpotlightGuide(/** @type {any} */ {
  open,
  targetRef,
  message,
  onDismiss,
  padding = DEFAULT_PADDING,
  testId = 'spotlight-guide',
}) {
  const reduced = Boolean(useReducedMotion());
  const [rect, setRect] = useState(/** @type {any} */ (null));

  useLayoutEffect(() => {
    if (!open) {
      setRect(null);
      return undefined;
    }
    const update = () => setRect(measureRect(targetRef?.current, padding));
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    const observer = typeof ResizeObserver === 'function' && targetRef?.current
      ? new ResizeObserver(update)
      : null;
    if (observer && targetRef.current) observer.observe(targetRef.current);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      observer?.disconnect();
    };
  }, [open, targetRef, padding]);

  useEscapeDismiss({
    active: open,
    capture: true,
    onEscape: (/** @type {any} */ event) => {
      event.stopPropagation();
      onDismiss?.('escape');
    },
  });

  useEffect(() => {
    if (!open) return undefined;
    const target = targetRef?.current;
    const onTargetClick = () => onDismiss?.('target');
    target?.addEventListener('click', onTargetClick, true);
    return () => {
      target?.removeEventListener('click', onTargetClick, true);
    };
  }, [open, targetRef, onDismiss]);

  const clipPath = buildCutoutClipPath(rect);
  const bubbleStyle = bubblePosition(rect);
  const motionConfig = getSpotlightMotionConfig({ reduced });

  return (
    <AnimatePresence>
      {open && rect && (
        <div className="ui-spotlight-layer" data-testid={testId} role="presentation">
          <motion.div
            className="ui-spotlight-scrim"
            data-testid={`${testId}-scrim`}
            style={{ clipPath }}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.fast, ease: MOTION_EASE.out }}
            onClick={() => onDismiss?.('scrim')}
          />
          <motion.div
            className="ui-spotlight-ring"
            aria-hidden="true"
            style={{
              left: `${rect.left}px`,
              top: `${rect.top}px`,
              width: `${rect.width}px`,
              height: `${rect.height}px`,
            }}
            initial={motionConfig.ringInitial}
            animate={motionConfig.ringAnimate}
            exit={motionConfig.ringExit}
            transition={motionConfig.enterTransition}
          />
          <motion.div
            className="ui-spotlight-bubble ui-glass"
            role="status"
            aria-live="polite"
            data-testid={`${testId}-bubble`}
            style={bubbleStyle ?? undefined}
            initial={motionConfig.bubbleInitial}
            animate={motionConfig.bubbleAnimate}
            exit={motionConfig.bubbleExit}
            transition={motionConfig.enterTransition}
            onClick={event => event.stopPropagation()}
          >
            <Text size="sm" className="ui-spotlight-message">{message}</Text>
            <IconButton
              tool
              size="sm"
              label="关闭引导"
              className="ui-spotlight-close"
              data-testid={`${testId}-close`}
              icon={<Glyph name="X" size={14} />}
              onClick={() => onDismiss?.('close')}
            />
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
