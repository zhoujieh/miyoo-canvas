/**
 * 原生 App 单共享模拟器实时交互容器纯逻辑模型（零 DOM/React 强制依赖）。
 * 负责激活判定、点击/滑动手势归一化、滚轮转滑动、以及防泄漏 LRU 帧缓存。
 */

export const NATIVE_BURST_MS = 2500;
export const NATIVE_BURST_POLL_MS = 90;
export const NATIVE_IDLE_POLL_MS = 900;

function clamp01(value, fallback = 0.5) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(1, num));
}

function round4(value) {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * 判定当前画板是否应附着到本机共享模拟器进入实时交互态。
 */
export function shouldActivateNativeLive({
  board,
  selected = false,
  visible = true,
  mode = 'preview',
  isPublicReview = false,
} = {}) {
  if (isPublicReview || !selected || !visible || mode !== 'preview') return false;
  if (board?.source?.kind !== 'native-app') return false;
  if (board?.source?.liveAttach?.interactive === false) return false;
  return true;
}

/**
 * 将指针按下/抬起坐标归类为 `tap` 或 `swipe`（输出归一化 `[0, 1]` 坐标）。
 */
export function classifyPointerGesture(
  start,
  end,
  { tapMaxPx = 6, swipeMinPx = 8, durationMs = 180 } = {},
) {
  if (!start || !end) return null;
  const w = Number(start.rectWidth) > 0 ? Number(start.rectWidth) : 1;
  const h = Number(start.rectHeight) > 0 ? Number(start.rectHeight) : 1;
  const dx = Number(end.clientX) - Number(start.clientX);
  const dy = Number(end.clientY) - Number(start.clientY);
  const dist = Math.hypot(dx, dy);
  const elapsed = Number(end.timestamp) > Number(start.timestamp)
    ? Math.max(60, Math.min(1500, Math.round(Number(end.timestamp) - Number(start.timestamp))))
    : durationMs;

  if (dist <= tapMaxPx) {
    return {
      kind: 'tap',
      x: round4(clamp01((Number(end.clientX) - Number(start.rectLeft)) / w)),
      y: round4(clamp01((Number(end.clientY) - Number(start.rectTop)) / h)),
    };
  }
  if (dist >= swipeMinPx) {
    return {
      kind: 'swipe',
      x1: round4(clamp01((Number(start.clientX) - Number(start.rectLeft)) / w)),
      y1: round4(clamp01((Number(start.clientY) - Number(start.rectTop)) / h)),
      x2: round4(clamp01((Number(end.clientX) - Number(start.rectLeft)) / w)),
      y2: round4(clamp01((Number(end.clientY) - Number(start.rectTop)) / h)),
      durationMs: elapsed,
    };
  }
  return null;
}

/**
 * 将触控板双指滚动/鼠标滚轮转换为归一化手指滑动事件（`deltaY > 0` 内容下滚 = 手指上滑）。
 */
export function wheelDeltaToSwipe({
  deltaX = 0,
  deltaY = 0,
  rectWidth = 390,
  rectHeight = 844,
} = {}) {
  const dx = Number(deltaX) || 0;
  const dy = Number(deltaY) || 0;
  if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return null;
  const w = Number(rectWidth) > 0 ? Number(rectWidth) : 390;
  const h = Number(rectHeight) > 0 ? Number(rectHeight) : 844;
  const normX = Math.max(-0.35, Math.min(0.35, (-dx / w) * 0.9));
  const normY = Math.max(-0.4, Math.min(0.4, (-dy / h) * 0.9));
  const x1 = round4(clamp01(0.5 - normX / 2));
  const y1 = round4(clamp01(0.5 - normY / 2));
  const x2 = round4(clamp01(0.5 + normX / 2));
  const y2 = round4(clamp01(0.5 + normY / 2));
  return {
    kind: 'swipe',
    x1,
    y1,
    x2,
    y2,
    durationMs: 160,
  };
}

/**
 * LRU 帧 ObjectURL 缓存（自动 `revokeObjectURL` 回收旧帧，切过 50 块画板也零内存泄漏）。
 */
export function createLiveFrameCache(maxEntries = 24, { revoke = url => URL.revokeObjectURL(url) } = {}) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 24;
  const cache = new Map();

  return {
    get(boardId) {
      const entry = cache.get(boardId);
      if (!entry) return null;
      cache.delete(boardId);
      cache.set(boardId, entry);
      return entry;
    },
    set(boardId, objectUrl, etag = '') {
      const prev = cache.get(boardId);
      if (prev?.objectUrl && prev.objectUrl !== objectUrl) {
        try { revoke(prev.objectUrl); } catch { /* 忽略已释放 URL */ }
      }
      cache.delete(boardId);
      cache.set(boardId, { objectUrl, etag });
      while (cache.size > limit) {
        const [oldestKey, oldestEntry] = cache.entries().next().value;
        cache.delete(oldestKey);
        if (oldestEntry?.objectUrl) {
          try { revoke(oldestEntry.objectUrl); } catch { /* 忽略 */ }
        }
      }
    },
    delete(boardId) {
      const prev = cache.get(boardId);
      if (!prev) return false;
      cache.delete(boardId);
      if (prev.objectUrl) {
        try { revoke(prev.objectUrl); } catch { /* 忽略 */ }
      }
      return true;
    },
    clear() {
      for (const entry of cache.values()) {
        if (entry?.objectUrl) {
          try { revoke(entry.objectUrl); } catch { /* 忽略 */ }
        }
      }
      cache.clear();
    },
    size: () => cache.size,
  };
}
