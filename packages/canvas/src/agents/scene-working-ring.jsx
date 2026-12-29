// @ts-check
import React, { useEffect, useRef, useState } from 'react';
import { SceneWorkingArcSvg } from '../ui/icons';
import { reducedMotion } from '../ui/motion';
import '../ui/branched-menu.css';

export const SCENE_RING_OFF_DELAY_MS = 500;

/**
 * 紧凑 14×14 纯 SVG 纤细渐隐弧 Spinner（底轨圆 + 270° 线性渐变渐隐弧，纯 GPU 匀速旋转 1.1s）。
 * 遵循减敏规范：prefers-reduced-motion: reduce 下隐藏旋转弧，降级为居中 6px 静态柔和光点。
 */
export function SceneWorkingRing(/** @type {any} */ {
  size = 14,
  color = null,
  className = '',
  label = null,
}) {
  const reduced = Boolean(reducedMotion());
  const decorative = !label;
  const resolvedSize = Number.isFinite(Number(size)) && Number(size) > 0 ? Number(size) : 14;
  const mergedClass = ['scene-working-ring', className].filter(Boolean).join(' ');
  const style = {
    '--scene-ring-size': `${resolvedSize}px`,
    ...(color ? { '--scene-ring-color': color } : null),
  };

  return (
    <span
      className={mergedClass}
      style={/** @type {any} */ (style)}
      role={decorative ? undefined : 'status'}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative ? 'true' : undefined}
      data-scene-working-ring="true"
      data-reduced-motion={reduced ? 'true' : undefined}
    >
      {!reduced && <SceneWorkingArcSvg size={resolvedSize} />}
      <span className="scene-working-ring-dot" aria-hidden="true" />
    </span>
  );
}

/**
 * 创建「点亮零延迟、熄灭微防抖」的状态控制器（便于无 React 环境纯单测与 Hook 复用）。
 * - 命中 immediateOffIds（例如明确收到 action: 'done'）时立即清除，不等防抖窗口；
 * - 仅目标短暂消失（如工具调用间隙）时延迟 offDelayMs（默认 500ms）熄灭。
 */
export function createActivityOffDelayController(/** @type {any} */ {
  initialMap = null,
  offDelayMs = SCENE_RING_OFF_DELAY_MS,
  onChange,
  setTimer = (/** @type {any} */ fn, /** @type {any} */ ms) => setTimeout(fn, ms),
  clearTimer = (/** @type {any} */ id) => clearTimeout(id),
} = {}) {
  const timers = new Map();
  let current = initialMap && typeof initialMap === 'object' ? { ...initialMap } : {};

  function clearAllTimers() {
    for (const timerId of timers.values()) {
      clearTimer(timerId);
    }
    timers.clear();
  }

  function emit(/** @type {any} */ next) {
    current = next;
    onChange?.(next);
  }

  function update(/** @type {any} */ nextMap, /** @type {any} */ { immediateOffIds = null, disabled = false } = {}) {
    if (disabled) {
      clearAllTimers();
      if (Object.keys(current).length > 0) emit({});
      return current;
    }

    const incoming = nextMap && typeof nextMap === 'object' ? nextMap : {};
    const immediateSet = immediateOffIds instanceof Set
      ? immediateOffIds
      : new Set(Array.isArray(immediateOffIds) ? immediateOffIds : []);
    const next = { ...current };
    let changed = false;

    for (const [id, value] of Object.entries(incoming)) {
      if (!value?.active) continue;
      if (timers.has(id)) {
        clearTimer(timers.get(id));
        timers.delete(id);
      }
      if (next[id] !== value) {
        next[id] = value;
        changed = true;
      }
    }

    for (const id of Object.keys(current)) {
      if (Object.hasOwn(incoming, id) && incoming[id]?.active) continue;
      if (immediateSet.has(id) || offDelayMs <= 0) {
        if (timers.has(id)) {
          clearTimer(timers.get(id));
          timers.delete(id);
        }
        delete next[id];
        changed = true;
        continue;
      }
      if (!timers.has(id)) {
        const timerId = setTimer(() => {
          timers.delete(id);
          if (!Object.hasOwn(current, id)) return;
          const updated = { ...current };
          delete updated[id];
          emit(updated);
        }, offDelayMs);
        timers.set(id, timerId);
      }
    }

    if (changed) emit(next);
    return current;
  }

  function dispose() {
    clearAllTimers();
  }

  return { update, dispose, getSnapshot: () => current };
}

/**
 * 订阅活动映射并施加「点亮零延迟、熄灭 500ms 微防抖」，explicit `done` 立即熄灭。
 */
export function useDebouncedActivityMap(
  /** @type {any} */ activityById,
  /** @type {any} */ { offDelayMs = SCENE_RING_OFF_DELAY_MS, immediateOffIds = null, disabled = false } = {},
) {
  const [displayed, setDisplayed] = useState(() => (disabled ? {} : { ...(activityById || {}) }));
  const controllerRef = useRef(/** @type {any} */ (null));

  if (!controllerRef.current) {
    controllerRef.current = createActivityOffDelayController({
      initialMap: disabled ? null : activityById,
      offDelayMs,
      onChange: setDisplayed,
    });
  }

  useEffect(() => {
    controllerRef.current?.update(activityById, { immediateOffIds, disabled });
  }, [activityById, immediateOffIds, disabled]);

  useEffect(() => () => controllerRef.current?.dispose(), []);

  return disabled ? {} : displayed;
}
