// @ts-check
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { animate, motion, useMotionValue, useSpring, useTransform } from 'motion/react';

const MAX_OVERFLOW = 14;
const PROGRESS_SPRING = { stiffness: 420, damping: 34, mass: 0.55 };

function readReducedMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * 借鉴 React Bits / Build UI Elastic Slider：
 * 拖拽超出轨道左右边界时，使用双曲正切阻尼计算橡皮筋拉伸量。
 */
export function computeElasticOverflow(/** @type {any} */ clientX, /** @type {any} */ rect, maxOverflow = MAX_OVERFLOW) {
  if (!rect || !(rect.width > 0) || !Number.isFinite(clientX)) {
    return { region: 'middle', overflow: 0 };
  }
  if (clientX < rect.left) {
    const raw = rect.left - clientX;
    return {
      region: 'left',
      overflow: maxOverflow * Math.tanh(raw / (maxOverflow * 2.4)),
    };
  }
  if (clientX > rect.right) {
    const raw = clientX - rect.right;
    return {
      region: 'right',
      overflow: maxOverflow * Math.tanh(raw / (maxOverflow * 2.4)),
    };
  }
  return { region: 'middle', overflow: 0 };
}

/**
 * 将指针横坐标映射到最近的离散档位索引。
 */
export function resolveEffortIndexFromClientX(/** @type {any} */ clientX, /** @type {any} */ rect, /** @type {any} */ count) {
  if (!Number.isInteger(count) || count <= 1) return 0;
  if (!rect || !(rect.width > 0) || !Number.isFinite(clientX)) return 0;
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  return Math.round(ratio * (count - 1));
}

/**
 * 计算离散档位在轨道上的百分比位置（0~100）。
 */
export function computeEffortSliderPercent(/** @type {any} */ index, /** @type {any} */ count) {
  if (!Number.isInteger(count) || count <= 1) return 100;
  const clamped = Math.max(0, Math.min(count - 1, Number.isFinite(index) ? index : 0));
  return (clamped / (count - 1)) * 100;
}

/**
 * 离散弹性推理等级滑杆（Elastic Slider）：
 * - 点击轨道/刻度或拖拽切换档位；
 * - 滑块与高亮轨道经 motion/react useSpring 丝滑跟随；
 * - 拖出左右边界时轨道产生橡皮筋阻尼拉伸，松手弹簧回弹；
 * - 完整支持键盘方向键、无障碍 slider 语义与 prefers-reduced-motion。
 */
export function EffortElasticSlider(/** @type {any} */ {
  options = [],
  value = null,
  isDisabled = false,
  label = '思考深度',
  onChange = null,
}) {
  const trackRef = useRef(/** @type {any} */ (null));
  const [reduced, setReduced] = useState(readReducedMotion);
  const [dragging, setDragging] = useState(false);
  const [region, setRegion] = useState('middle');

  const count = options.length;
  const rawIndex = options.findIndex((/** @type {any} */ item) => item.value === value);
  const activeIndex = rawIndex >= 0 ? rawIndex : 0;
  const activeOption = options[activeIndex] ?? null;
  const targetPercent = computeEffortSliderPercent(activeIndex, count);

  const rawPercent = useMotionValue(targetPercent);
  const springPercent = useSpring(rawPercent, PROGRESS_SPRING);
  const fillWidth = useTransform(springPercent, v => `${v}%`);
  const thumbLeft = useTransform(springPercent, v => `${v}%`);

  const overflow = useMotionValue(0);
  const trackScaleX = useTransform(overflow, v => {
    const width = trackRef.current?.getBoundingClientRect?.().width || 136;
    return 1 + v / Math.max(width, 64);
  });
  const trackScaleY = useTransform(overflow, v => Math.max(0.82, 1 - (v / MAX_OVERFLOW) * 0.14));

  useEffect(() => {
    if (typeof matchMedia !== 'function') return undefined;
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setReduced(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    if (reduced) {
      rawPercent.jump(targetPercent);
      springPercent.jump(targetPercent);
    } else {
      rawPercent.set(targetPercent);
    }
  }, [targetPercent, reduced, rawPercent, springPercent]);

  const commitIndex = useCallback((/** @type {any} */ nextIndex) => {
    if (isDisabled || !count) return;
    const clamped = Math.max(0, Math.min(count - 1, nextIndex));
    const nextOption = options[clamped];
    if (nextOption && nextOption.value !== value) {
      onChange?.(nextOption.value);
    }
  }, [isDisabled, count, options, value, onChange]);

  const handlePointerUpdate = useCallback((/** @type {any} */ clientX) => {
    const rect = trackRef.current?.getBoundingClientRect?.();
    if (!rect) return;
    const nextIndex = resolveEffortIndexFromClientX(clientX, rect, count);
    commitIndex(nextIndex);
    if (reduced) {
      overflow.jump(0);
      setRegion('middle');
      return;
    }
    const elastic = computeElasticOverflow(clientX, rect);
    setRegion(elastic.region);
    overflow.set(elastic.overflow);
  }, [count, commitIndex, reduced, overflow]);

  const releaseElastic = useCallback(() => {
    setDragging(false);
    setRegion('middle');
    if (reduced) {
      overflow.jump(0);
    } else {
      animate(overflow, 0, { type: 'spring', bounce: 0.45, duration: 0.36 });
    }
  }, [reduced, overflow]);

  const handlePointerDown = (/** @type {any} */ event) => {
    if (isDisabled || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
    handlePointerUpdate(event.clientX);
  };

  const handlePointerMove = (/** @type {any} */ event) => {
    if (!dragging || isDisabled) return;
    handlePointerUpdate(event.clientX);
  };

  const handlePointerUp = (/** @type {any} */ event) => {
    if (!dragging) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    releaseElastic();
  };

  const handleKeyDown = (/** @type {any} */ event) => {
    if (isDisabled || !count) return;
    if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      event.preventDefault();
      commitIndex(activeIndex + 1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      event.preventDefault();
      commitIndex(activeIndex - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      commitIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      commitIndex(count - 1);
    }
  };

  if (!count) return null;

  const transformOrigin = region === 'left'
    ? 'right center'
    : region === 'right'
      ? 'left center'
      : 'center center';

  return (
    <div
      className="effort-elastic-slider"
      data-testid="effort-elastic-slider"
      data-disabled={isDisabled ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
    >
      <div
        ref={trackRef}
        role="slider"
        tabIndex={isDisabled ? -1 : 0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, count - 1)}
        aria-valuenow={activeIndex}
        aria-valuetext={activeOption?.label || ''}
        aria-disabled={isDisabled || undefined}
        className="effort-elastic-track-hit"
        data-testid="effort-elastic-track"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={releaseElastic}
        onKeyDown={handleKeyDown}
      >
        <motion.div
          className="effort-elastic-track"
          style={reduced
            ? undefined
            : {
                scaleX: trackScaleX,
                scaleY: trackScaleY,
                transformOrigin,
              }}
        >
          <motion.div
            className="effort-elastic-fill"
            style={reduced ? { width: `${targetPercent}%` } : { width: fillWidth }}
          />
          <div className="effort-elastic-points">
            <div className="effort-elastic-ticks" aria-hidden="true">
              {options.map((/** @type {any} */ option, /** @type {any} */ idx) => (
                idx > 0 && idx < count - 1 ? (
                  <span
                    key={option.value}
                    className="effort-elastic-tick"
                    data-effort-tick={option.value}
                    data-active={idx <= activeIndex ? 'true' : undefined}
                    data-selected={idx === activeIndex ? 'true' : undefined}
                    style={{ left: `${computeEffortSliderPercent(idx, count)}%` }}
                  />
                ) : null
              ))}
            </div>
            <motion.span
              className="effort-elastic-thumb"
              data-testid="effort-elastic-thumb"
              style={reduced ? { left: `${targetPercent}%` } : { left: thumbLeft }}
              animate={reduced ? undefined : { scale: dragging ? 1.16 : 1 }}
              transition={{ type: 'spring', stiffness: 500, damping: 28 }}
            />
          </div>
        </motion.div>
      </div>
      <span className="effort-elastic-value" data-testid="effort-elastic-value">
        {activeOption?.label || ''}
      </span>
    </div>
  );
}
