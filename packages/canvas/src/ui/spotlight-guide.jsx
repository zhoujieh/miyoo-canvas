// @ts-check
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { IconButton, Text } from './controls';
import { Glyph } from './icons';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from './motion';
import { useEscapeDismiss } from './use-overlay-dismiss';
import './spotlight-guide.css';

const DEFAULT_PADDING = 4;
const BUBBLE_GAP = 10;
const VIEWPORT_MARGIN = 12;
const DEFAULT_BUBBLE_WIDTH = 220;
const DEFAULT_BUBBLE_HEIGHT = 40;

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

/**
 * 根据目标元素高亮框与气泡实测宽高，按视口象限与净空间智能选择弹出方向并对四边做安全钳位。
 * @param {any} rect
 * @param {any} [opts]
 */
export function computeSpotlightBubblePosition(
  rect,
  {
    bubbleWidth = DEFAULT_BUBBLE_WIDTH,
    bubbleHeight = DEFAULT_BUBBLE_HEIGHT,
    viewportWidth = 1280,
    viewportHeight = 720,
    gap = BUBBLE_GAP,
    margin = VIEWPORT_MARGIN,
  } = {},
) {
  if (!rect) return null;
  const vw = Math.max(0, Number(rect.vw ?? viewportWidth) || 0);
  const vh = Math.max(0, Number(rect.vh ?? viewportHeight) || 0);
  const maxBubbleW = Math.max(0, vw - 2 * margin);
  const rawBW = Math.max(0, Number(bubbleWidth) || DEFAULT_BUBBLE_WIDTH);
  const bw = maxBubbleW > 0 ? Math.min(rawBW, maxBubbleW) : rawBW;
  const bh = Math.max(0, Number(bubbleHeight) || DEFAULT_BUBBLE_HEIGHT);

  const spaceTop = rect.top - margin;
  const spaceBottom = vh - rect.bottom - margin;
  const spaceLeft = rect.left - margin;
  const spaceRight = vw - rect.right - margin;

  const isBottomHalf = rect.top + rect.height / 2 > vh / 2;
  const isRightHalf = rect.left + rect.width / 2 > vw / 2;

  const fitsRight = spaceRight >= bw + gap;
  const fitsLeft = spaceLeft >= bw + gap;
  const fitsTop = spaceTop >= bh + gap;
  const fitsBottom = spaceBottom >= bh + gap;

  let placement = 'bottom';
  let rawLeft = rect.left;
  let rawTop = rect.bottom + gap;

  if (isBottomHalf && !isRightHalf) {
    if (fitsRight) {
      placement = 'right';
      rawLeft = rect.right + gap;
      rawTop = rect.top + (rect.height - bh) / 2;
    } else if (fitsTop) {
      placement = 'top';
      rawLeft = rect.left;
      rawTop = rect.top - gap - bh;
    } else {
      placement = 'bottom';
      rawLeft = rect.left;
      rawTop = rect.bottom + gap;
    }
  } else if (isBottomHalf && isRightHalf) {
    if (fitsLeft) {
      placement = 'left';
      rawLeft = rect.left - gap - bw;
      rawTop = rect.top + (rect.height - bh) / 2;
    } else if (fitsTop) {
      placement = 'top';
      rawLeft = rect.right - bw;
      rawTop = rect.top - gap - bh;
    } else {
      placement = 'bottom';
      rawLeft = rect.right - bw;
      rawTop = rect.bottom + gap;
    }
  } else if (!isBottomHalf && isRightHalf) {
    if (fitsBottom) {
      placement = 'bottom';
      rawLeft = rect.right - bw;
      rawTop = rect.bottom + gap;
    } else if (fitsLeft) {
      placement = 'left';
      rawLeft = rect.left - gap - bw;
      rawTop = rect.top + (rect.height - bh) / 2;
    } else {
      placement = 'top';
      rawLeft = rect.right - bw;
      rawTop = rect.top - gap - bh;
    }
  } else if (fitsBottom) {
    placement = 'bottom';
    rawLeft = rect.left;
    rawTop = rect.bottom + gap;
  } else if (fitsRight) {
    placement = 'right';
    rawLeft = rect.right + gap;
    rawTop = rect.top + (rect.height - bh) / 2;
  } else {
    placement = 'top';
    rawLeft = rect.left;
    rawTop = rect.top - gap - bh;
  }

  const minLeft = margin;
  const maxLeft = Math.max(margin, vw - bw - margin);
  const minTop = margin;
  const maxTop = Math.max(margin, vh - bh - margin);
  const left = Math.round(Math.min(maxLeft, Math.max(minLeft, rawLeft)));
  const top = Math.round(Math.min(maxTop, Math.max(minTop, rawTop)));

  return {
    left,
    top,
    placement,
    style: { left: `${left}px`, top: `${top}px` },
  };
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
  const bubbleRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [rect, setRect] = useState(/** @type {any} */ (null));
  const [bubbleSize, setBubbleSize] = useState({ width: DEFAULT_BUBBLE_WIDTH, height: DEFAULT_BUBBLE_HEIGHT });

  useLayoutEffect(() => {
    if (!open) {
      setRect(null);
      return undefined;
    }
    /** @type {number | null} */
    let rafId = null;
    let followFrames = 0;
    const measureNow = () => {
      setRect(measureRect(targetRef?.current, padding));
      const bubbleEl = bubbleRef.current;
      if (bubbleEl && typeof bubbleEl.getBoundingClientRect === 'function') {
        const br = bubbleEl.getBoundingClientRect();
        if (br.width > 0 && br.height > 0) {
          setBubbleSize(prev => (
            Math.abs(prev.width - br.width) < 0.5 && Math.abs(prev.height - br.height) < 0.5
              ? prev
              : { width: br.width, height: br.height }
          ));
        }
      }
    };
    const scheduleSync = (frames = 2) => {
      followFrames = Math.max(followFrames, frames);
      if (rafId !== null) return;
      const tick = () => {
        measureNow();
        followFrames -= 1;
        if (followFrames > 0) {
          rafId = window.requestAnimationFrame(tick);
        } else {
          rafId = null;
        }
      };
      rafId = window.requestAnimationFrame(tick);
    };
    measureNow();
    window.addEventListener('resize', measureNow);
    window.addEventListener('scroll', measureNow, true);
    const targetEl = targetRef?.current ?? null;
    const resizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => scheduleSync(2))
      : null;
    if (resizeObserver && targetEl) resizeObserver.observe(targetEl);
    if (resizeObserver && bubbleRef.current) resizeObserver.observe(bubbleRef.current);

    const layoutRoot = targetEl?.closest?.('.workspace-left-shell') ?? null;
    const workspaceRoot = targetEl?.closest?.('.workspace') ?? null;
    const mutationObserver = typeof MutationObserver === 'function'
      ? new MutationObserver(() => scheduleSync(12))
      : null;
    if (mutationObserver && layoutRoot) {
      mutationObserver.observe(layoutRoot, { attributes: true, attributeFilter: ['data-collapsed', 'style', 'class'] });
    }
    if (mutationObserver && workspaceRoot) {
      mutationObserver.observe(workspaceRoot, { attributes: true, attributeFilter: ['style', 'data-drawer', 'data-canvas-fullscreen'] });
    }
    const onTransition = () => scheduleSync(16);
    layoutRoot?.addEventListener?.('transitionrun', onTransition);
    layoutRoot?.addEventListener?.('transitionend', onTransition);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', measureNow);
      window.removeEventListener('scroll', measureNow, true);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      layoutRoot?.removeEventListener?.('transitionrun', onTransition);
      layoutRoot?.removeEventListener?.('transitionend', onTransition);
    };
  }, [open, targetRef, padding]);

  useLayoutEffect(() => {
    if (!open || !rect || !bubbleRef.current) return;
    const br = bubbleRef.current.getBoundingClientRect();
    if (br.width > 0 && br.height > 0) {
      setBubbleSize(prev => (
        Math.abs(prev.width - br.width) < 0.5 && Math.abs(prev.height - br.height) < 0.5
          ? prev
          : { width: br.width, height: br.height }
      ));
    }
  }, [open, rect, message]);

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
  const bubblePlacement = computeSpotlightBubblePosition(rect, {
    bubbleWidth: bubbleSize.width,
    bubbleHeight: bubbleSize.height,
  });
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
            ref={bubbleRef}
            className="ui-spotlight-bubble ui-glass"
            role="status"
            aria-live="polite"
            data-testid={`${testId}-bubble`}
            data-placement={bubblePlacement?.placement}
            style={bubblePlacement?.style}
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
