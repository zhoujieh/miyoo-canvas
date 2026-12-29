// @ts-check
import { spring } from 'motion';

export const BOARD_SWAP_SPRING = {
  stiffness: 360,
  damping: 32,
  mass: 0.85,
  restDelta: 0.5,
  restSpeed: 0.5,
};

const defaultNow = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
  ? performance.now()
  : Date.now());
const defaultScheduleFrame = (/** @type {any} */ cb) => (typeof requestAnimationFrame === 'function'
  ? requestAnimationFrame(cb)
  : setTimeout(() => cb(defaultNow()), 16));
const defaultCancelFrame = (/** @type {any} */ id) => {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
  else clearTimeout(id);
};
const defaultReducedMotion = () => (
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
);

const POSITION_EPSILON = 0.01;
const VELOCITY_EPSILON = 0.01;

function normalizeMap(/** @type {any} */ record) {
  if (record instanceof Map) return record;
  const map = new Map();
  if (record && typeof record === 'object') {
    for (const [key, value] of Object.entries(record)) {
      if (value && Number.isFinite(value.x) && Number.isFinite(value.y)) {
        map.set(key, { x: value.x, y: value.y });
      }
    }
  }
  return map;
}

/**
 * 基于 Motion 原生 `spring` 生成器的世界坐标弹簧控制器：
 * - 直接驱动多个画板的世界坐标 `{ x, y }`，不操作 DOM `transform`、不重排节点；
 * - 中途变更目标时衔接当前瞬时速度，保持阻尼顺滑；
 * - 减敏模式（`prefers-reduced-motion`）与 `immediateIds`（被拖主控板）立即跳位。
 */
export function createWorldSpringController(/** @type {any} */ {
  springOptions = BOARD_SWAP_SPRING,
  isReducedMotion = defaultReducedMotion,
  now = defaultNow,
  scheduleFrame = defaultScheduleFrame,
  cancelFrame = defaultCancelFrame,
  onFrame = null,
  onSettled = null,
} = {}) {
  const entries = new Map();
  let rafId = /** @type {any} */ (null);

  const stopLoop = () => {
    if (rafId !== null) {
      cancelFrame(rafId);
      rafId = null;
    }
  };

  const snapshot = () => {
    const out = /** @type {Record<string, any>} */ ({});
    for (const [id, entry] of entries) {
      out[id] = { x: entry.x, y: entry.y };
    }
    return out;
  };

  const hasActive = () => {
    for (const entry of entries.values()) {
      if (!entry.done) return true;
    }
    return false;
  };

  const step = (/** @type {any} */ frameTime) => {
    rafId = null;
    const t = typeof frameTime === 'number' && Number.isFinite(frameTime) ? frameTime : now();
    let anyActive = false;
    for (const entry of entries.values()) {
      if (entry.done) continue;
      const elapsed = Math.max(0, t - entry.startTime);
      const dtSec = Math.max(0.001, (t - entry.lastTime) / 1000);
      const rx = entry.genX ? entry.genX.next(elapsed) : { done: true, value: entry.targetX };
      const ry = entry.genY ? entry.genY.next(elapsed) : { done: true, value: entry.targetY };
      const nextX = rx.done ? entry.targetX : rx.value;
      const nextY = ry.done ? entry.targetY : ry.value;
      entry.vx = rx.done ? 0 : (nextX - entry.x) / dtSec;
      entry.vy = ry.done ? 0 : (nextY - entry.y) / dtSec;
      entry.x = nextX;
      entry.y = nextY;
      entry.lastTime = t;
      entry.done = Boolean(rx.done && ry.done);
      if (entry.done) {
        entry.genX = null;
        entry.genY = null;
      } else {
        anyActive = true;
      }
    }
    const positions = snapshot();
    onFrame?.(positions);
    if (anyActive) {
      rafId = scheduleFrame(step);
    } else {
      onSettled?.(positions);
    }
  };

  const setTargets = (/** @type {any} */ targetsById, /** @type {any} */ { immediateIds = null, initialPositions = null } = {}) => {
    const targets = normalizeMap(targetsById);
    const initials = normalizeMap(initialPositions);
    const immediateSet = immediateIds instanceof Set ? immediateIds : new Set(immediateIds ?? []);
    const reduced = Boolean(isReducedMotion());
    const t = now();

    for (const id of [...entries.keys()]) {
      if (!targets.has(id)) entries.delete(id);
    }

    for (const [id, target] of targets) {
      const prev = entries.get(id);
      const init = initials.get(id);
      const curX = prev ? prev.x : (init ? init.x : target.x);
      const curY = prev ? prev.y : (init ? init.y : target.y);
      const vx = prev ? prev.vx : 0;
      const vy = prev ? prev.vy : 0;

      const atRest =
        Math.abs(target.x - curX) <= POSITION_EPSILON &&
        Math.abs(target.y - curY) <= POSITION_EPSILON &&
        Math.abs(vx) <= VELOCITY_EPSILON &&
        Math.abs(vy) <= VELOCITY_EPSILON;

      if (reduced || immediateSet.has(id) || atRest) {
        entries.set(id, {
          x: target.x,
          y: target.y,
          vx: 0,
          vy: 0,
          targetX: target.x,
          targetY: target.y,
          genX: null,
          genY: null,
          startTime: t,
          lastTime: t,
          done: true,
        });
        continue;
      }

      if (
        prev &&
        !prev.done &&
        Math.abs(prev.targetX - target.x) <= POSITION_EPSILON &&
        Math.abs(prev.targetY - target.y) <= POSITION_EPSILON
      ) {
        continue;
      }

      const needX = Math.abs(target.x - curX) > POSITION_EPSILON || Math.abs(vx) > VELOCITY_EPSILON;
      const needY = Math.abs(target.y - curY) > POSITION_EPSILON || Math.abs(vy) > VELOCITY_EPSILON;
      entries.set(id, {
        x: curX,
        y: curY,
        vx: needX ? vx : 0,
        vy: needY ? vy : 0,
        targetX: target.x,
        targetY: target.y,
        genX: needX ? spring({ keyframes: [curX, target.x], velocity: vx, ...springOptions }) : null,
        genY: needY ? spring({ keyframes: [curY, target.y], velocity: vy, ...springOptions }) : null,
        startTime: t,
        lastTime: t,
        done: false,
      });
    }

    const positions = snapshot();
    if (!hasActive()) {
      stopLoop();
      onFrame?.(positions);
      onSettled?.(positions);
      return positions;
    }
    onFrame?.(positions);
    if (rafId === null) {
      rafId = scheduleFrame(step);
    }
    return positions;
  };

  const snapAll = () => {
    stopLoop();
    for (const entry of entries.values()) {
      entry.x = entry.targetX;
      entry.y = entry.targetY;
      entry.vx = 0;
      entry.vy = 0;
      entry.genX = null;
      entry.genY = null;
      entry.done = true;
    }
    const positions = snapshot();
    onFrame?.(positions);
    return positions;
  };

  const stop = () => {
    stopLoop();
    entries.clear();
  };

  return {
    setTargets,
    snapAll,
    stop,
    destroy: stop,
    getPositions: snapshot,
    isRunning: () => rafId !== null,
  };
}
