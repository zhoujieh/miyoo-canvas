import React, { useEffect, useRef, useState } from 'react';
import { motion, reducedMotion } from '../ui/motion';
import '../ui/branched-menu.css';

export const SCENE_RING_OFF_DELAY_MS = 500;
const RING_SPIN_TRANSITION = { duration: 0.9, ease: 'linear', repeat: Infinity };

/**
 * 紧凑 16×16 场景工作态圆环指示器（底环低透明 + 旋转弧线，随单/多 Agent 活跃色着墨）。
 * 遵循 ui/motion 与减敏规范：prefers-reduced-motion: reduce 下禁用无限旋转，降级为静态高亮环。
 */
export function SceneWorkingRing({
  size = 16,
  color = null,
  className = '',
  label = null,
}) {
  const reduced = Boolean(reducedMotion());
  const mergedClass = ['scene-working-ring', className].filter(Boolean).join(' ');
  const style = color ? { '--scene-ring-color': color } : undefined;
  const decorative = !label;

  return (
    <motion.svg
      className={mergedClass}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      style={style}
      role={decorative ? undefined : 'status'}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative ? 'true' : undefined}
      data-scene-working-ring="true"
      data-reduced-motion={reduced ? 'true' : undefined}
      animate={reduced ? undefined : { rotate: 360 }}
      transition={reduced ? undefined : RING_SPIN_TRANSITION}
    >
      <circle
        className="scene-working-ring-track"
        cx="8"
        cy="8"
        r="6"
        strokeWidth="1.75"
      />
      <circle
        className="scene-working-ring-arc"
        cx="8"
        cy="8"
        r="6"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeDasharray={reduced ? undefined : '12 26'}
      />
    </motion.svg>
  );
}

/**
 * 创建「点亮零延迟、熄灭微防抖」的状态控制器（便于无 React 环境纯单测与 Hook 复用）。
 * - 命中 immediateOffIds（例如明确收到 action: 'done'）时立即清除，不等防抖窗口；
 * - 仅目标短暂消失（如工具调用间隙）时延迟 offDelayMs（默认 500ms）熄灭。
 */
export function createActivityOffDelayController({
  initialMap = null,
  offDelayMs = SCENE_RING_OFF_DELAY_MS,
  onChange,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = id => clearTimeout(id),
} = {}) {
  const timers = new Map();
  let current = initialMap && typeof initialMap === 'object' ? { ...initialMap } : {};

  function clearAllTimers() {
    for (const timerId of timers.values()) {
      clearTimer(timerId);
    }
    timers.clear();
  }

  function emit(next) {
    current = next;
    onChange?.(next);
  }

  function update(nextMap, { immediateOffIds = null, disabled = false } = {}) {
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
  activityById,
  { offDelayMs = SCENE_RING_OFF_DELAY_MS, immediateOffIds = null, disabled = false } = {},
) {
  const [displayed, setDisplayed] = useState(() => (disabled ? {} : { ...(activityById || {}) }));
  const controllerRef = useRef(null);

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
