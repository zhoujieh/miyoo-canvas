// @ts-check
/**
 * 原生 App 单共享模拟器实时交互容器纯逻辑模型（零 DOM/React 强制依赖）。
 * 负责激活判定、点击/滑动手势归一化、滚轮转滑动、防泄漏 LRU 帧缓存与世代号快照落盘校验。
 */

import { clamp01 as sharedClamp01 } from '../canvas/shared-utils.mjs';
import { isNativeAppSurface } from './surface-drivers.mjs';

export { isNativeAppSurface };

export {
  buildExpandedNativeSceneAndLink,
  clearPendingNativeLaunches,
  consumePendingNativeLaunch,
  createOpenNativeHub,
  findMatchingNativeBoard,
  formatNativePresentationLabel,
  formatNativeTargetDisplayName,
  peekPendingNativeLaunch,
  sanitizeOpenNativeMessage,
  setPendingNativeLaunch,
} from './native-live-expand-model.mjs';

export const NATIVE_BURST_MS = 2500;
export const NATIVE_BURST_POLL_MS = 60;
export const NATIVE_IDLE_POLL_MS = 300;
export const NATIVE_PHASE_POLL_MS = 800;
export const NATIVE_SIM_CHANGED_EVENT = 'miyoo:native-simulators-changed';
export const NATIVE_LIVE_RELOAD_EVENT = 'miyoo:native-live-reload';
export const NATIVE_LIVE_TREE_UPDATED_EVENT = 'miyoo:native-live-tree-updated';
export const NATIVE_LIVE_LAUNCH_EVENT = 'miyoo:native-live-launch';

const MJPEG_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const liveUiTreeCache = new Map();

export function setLatestLiveUiTree(/** @type {any} */ boardId, /** @type {any} */ uiTree) {
  if (!boardId) return;
  if (uiTree && typeof uiTree === 'object') liveUiTreeCache.set(boardId, uiTree);
  else liveUiTreeCache.delete(boardId);
}

export function getLatestLiveUiTree(/** @type {any} */ boardId) {
  return boardId ? (liveUiTreeCache.get(boardId) ?? null) : null;
}

/**
 * 筛选当前场景首个需要后台静默预热的原生画板（公网评审模式或禁止交互时跳过）。
 */
export function findScenePrewarmBoard(/** @type {any} */ scene, /** @type {any} */ { isPublicReview = false } = {}) {
  if (isPublicReview || !Array.isArray(scene?.boards)) return null;
  return scene.boards.find((/** @type {any} */ board) => (
    board?.id
    && isNativeAppSurface(board)
    && board?.source?.liveAttach?.interactive !== false
  )) ?? null;
}

/**
 * 将原生实时会话启动阶段转换为全覆盖蒙层标题与副提示文案。
 */
export function formatNativeLiveOverlayCopy(/** @type {any} */ { phase, deviceName = '', bundleId = '', message = '' } = {}) {
  const title = formatNativeLivePhaseLabel({ phase, deviceName, bundleId, message });
  if (phase === 'booting_simulator') {
    return { title, detail: '首次启动模拟器约需 15–20 秒' };
  }
  if (phase === 'launching_app') {
    return { title, detail: bundleId ? '冷启动应用约需数秒，请稍候' : '即将进入实时画面' };
  }
  if (phase === 'connecting') {
    return { title, detail: '即将进入实时画面' };
  }
  if (phase === 'error') {
    return { title: '模拟器连接失败', detail: message || '共享模拟器连接失败' };
  }
  return { title, detail: '' };
}

/**
 * 将原生实时会话启动阶段转换为简明中文进度文案。
 */
export function formatNativeLivePhaseLabel(/** @type {any} */ { phase, deviceName = '', bundleId = '', message = '' } = {}) {
  if (phase === 'booting_simulator') {
    return message || (deviceName ? `正在启动 ${deviceName}…` : '正在启动模拟器…');
  }
  if (phase === 'launching_app') {
    return message || (bundleId ? `正在打开 ${bundleId}…` : '正在打开目标页面…');
  }
  if (phase === 'connecting') {
    return message || '正在连接共享模拟器…';
  }
  if (phase === 'live' || phase === 'streaming') {
    return '正在加载首帧…';
  }
  if (phase === 'error') {
    return message || '共享模拟器连接失败';
  }
  return '';
}

/**
 * 判断原生实时容器是否应展示阶段/报错浮条（首帧绘制前持续覆盖进度，绝不闪现空桌面或黑屏）。
 */
export function shouldShowNativeLiveStatus(/** @type {any} */ { attachPhase = 'idle', hasLiveCanvasFrame = false } = {}) {
  if (attachPhase === 'connecting' || attachPhase === 'booting_simulator' || attachPhase === 'launching_app' || attachPhase === 'error') {
    return true;
  }
  return attachPhase === 'live' && !hasLiveCanvasFrame;
}

const clamp01 = (/** @type {any} */ value, fallback = 0.5) => sharedClamp01(value, fallback, { coerce: true });

function round4(/** @type {any} */ value) {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * 判定当前画板是否应附着到本机共享模拟器进入实时交互态。
 */
export function shouldActivateNativeLive(/** @type {any} */ {
  board,
  selected = false,
  visible = true,
  interactive = true,
  mode = 'preview',
  isPublicReview = false,
} = {}) {
  if (isPublicReview || !selected || !visible || !interactive || mode !== 'preview') return false;
  if (!isNativeAppSurface(board)) return false;
  if (board?.source?.liveAttach?.interactive === false) return false;
  return true;
}

/**
 * 将指针按下/抬起坐标归类为 `tap` 或 `swipe`（输出归一化 `[0, 1]` 坐标）。
 * 支持可选 `stageScale`：舞台等比缩小时按逻辑尺寸校准 `tapMaxPx` / `swipeMinPx` 阈值。
 */
export function classifyPointerGesture(
  /** @type {any} */ start,
  /** @type {any} */ end,
  /** @type {any} */ { tapMaxPx = 6, swipeMinPx = 8, durationMs = 180, stageScale = 1 } = {},
) {
  if (!start || !end) return null;
  const safeScale = Number.isFinite(stageScale) && stageScale > 0 ? stageScale : 1;
  const w = Number(start.rectWidth) > 0 ? Number(start.rectWidth) : 1;
  const h = Number(start.rectHeight) > 0 ? Number(start.rectHeight) : 1;
  const dx = Number(end.clientX) - Number(start.clientX);
  const dy = Number(end.clientY) - Number(start.clientY);
  const logicalDist = Math.hypot(dx, dy) / safeScale;
  const elapsed = Number(end.timestamp) > Number(start.timestamp)
    ? Math.max(60, Math.min(1500, Math.round(Number(end.timestamp) - Number(start.timestamp))))
    : durationMs;

  if (logicalDist <= tapMaxPx) {
    return {
      kind: 'tap',
      x: round4(clamp01((Number(end.clientX) - Number(start.rectLeft)) / w)),
      y: round4(clamp01((Number(end.clientY) - Number(start.rectTop)) / h)),
    };
  }
  if (logicalDist >= swipeMinPx) {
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
 * 支持可选 `stageScale`：缩放态下按逻辑尺寸归一化滚轮位移，避免幅度失真。
 */
export function wheelDeltaToSwipe(/** @type {any} */ {
  deltaX = 0,
  deltaY = 0,
  rectWidth = 390,
  rectHeight = 844,
  stageScale = 1,
} = {}) {
  const dx = Number(deltaX) || 0;
  const dy = Number(deltaY) || 0;
  if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return null;
  const safeScale = Number.isFinite(stageScale) && stageScale > 0 ? stageScale : 1;
  const rawW = Number(rectWidth) > 0 ? Number(rectWidth) : 390;
  const rawH = Number(rectHeight) > 0 ? Number(rectHeight) : 844;
  const w = rawW / safeScale;
  const h = rawH / safeScale;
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
export function createLiveFrameCache(maxEntries = 24, /** @type {any} */ { revoke = (/** @type {any} */ url) => URL.revokeObjectURL(url) } = {}) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 24;
  const cache = new Map();

  return {
    get(/** @type {any} */ boardId) {
      const entry = cache.get(boardId);
      if (!entry) return null;
      cache.delete(boardId);
      cache.set(boardId, entry);
      return entry;
    },
    set(/** @type {any} */ boardId, /** @type {any} */ objectUrl, etag = '') {
      const prev = cache.get(boardId);
      if (prev?.objectUrl && prev.objectUrl !== objectUrl) {
        try { revoke(prev.objectUrl); } catch { /* 忽略已释放 URL */ }
      }
      cache.delete(boardId);
      cache.set(boardId, { objectUrl, etag });
      while (cache.size > limit) {
        const first = cache.entries().next().value;
        if (!first) break;
        const [oldestKey, oldestEntry] = first;
        cache.delete(oldestKey);
        if (oldestEntry?.objectUrl) {
          try { revoke(oldestEntry.objectUrl); } catch { /* 忽略 */ }
        }
      }
    },
    delete(/** @type {any} */ boardId) {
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

/**
 * 异步 `canvas.toBlob` 定格帧落盘（单调世代号校验）：
 * 若切换会话、切画板或组件卸载导致 `isEpochCurrent(expectedEpoch)` 失效，则丢弃晚到旧帧，不创建 ObjectURL、不覆盖新状态。
 */
export function persistCanvasSnapshotWithEpoch(/** @type {any} */ {
  canvas,
  boardId,
  etag = '',
  frameCache,
  expectedEpoch,
  isEpochCurrent,
  createObjectUrl = (/** @type {Blob} */ blob) => URL.createObjectURL(blob),
  onCommit = null,
}) {
  if (!canvas || typeof canvas.toBlob !== 'function') return false;
  canvas.toBlob((/** @type {any} */ blob) => {
    if (!blob || !(blob.size > 0)) return;
    if (typeof isEpochCurrent === 'function' && !isEpochCurrent(expectedEpoch)) return;
    const url = createObjectUrl(blob);
    frameCache?.set?.(boardId, url, etag);
    onCommit?.(url);
  }, 'image/jpeg', 0.8);
  return true;
}

/**
 * 从 `multipart/x-mixed-replace` 或裸 MJPEG 字节流中增量切分完整 JPEG 帧（`0xFF 0xD8` .. `0xFF 0xD9`）。
 * 自带 8 MiB 缓冲上限防止异常流泄漏内存。
 */
export function createMjpegChunkParser(/** @type {any} */ onFrame, /** @type {any} */ { maxBufferBytes = MJPEG_MAX_BUFFER_BYTES } = {}) {
  let buf = new Uint8Array(0);

  function append(/** @type {any} */ chunk) {
    if (!chunk?.length) return;
    if (buf.length === 0) {
      buf = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    } else {
      const next = new Uint8Array(buf.length + chunk.length);
      next.set(buf, 0);
      next.set(chunk, buf.length);
      buf = next;
    }
    if (buf.length > maxBufferBytes) {
      buf = buf.subarray(buf.length - Math.min(buf.length, maxBufferBytes));
    }
  }

  function findMarker(/** @type {any} */ data, /** @type {any} */ b0, /** @type {any} */ b1, start = 0) {
    for (let i = start; i + 1 < data.length; i += 1) {
      if (data[i] === b0 && data[i + 1] === b1) return i;
    }
    return -1;
  }

  return {
    push(/** @type {any} */ chunk) {
      append(chunk);
      for (;;) {
        const soi = findMarker(buf, 0xff, 0xd8, 0);
        if (soi === -1) {
          buf = buf.length && buf[buf.length - 1] === 0xff ? buf.subarray(buf.length - 1) : new Uint8Array(0);
          return;
        }
        const eoi = findMarker(buf, 0xff, 0xd9, soi + 2);
        if (eoi === -1) {
          if (soi > 0) buf = buf.slice(soi);
          return;
        }
        const frame = buf.slice(soi, eoi + 2);
        buf = buf.slice(eoi + 2);
        onFrame?.(frame);
      }
    },
    reset() {
      buf = new Uint8Array(0);
    },
  };
}
