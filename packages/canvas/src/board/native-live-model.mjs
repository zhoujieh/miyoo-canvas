// @ts-check
/**
 * 原生 App 单共享模拟器实时交互容器纯逻辑模型（零 DOM/React 强制依赖）。
 * 负责激活判定、点击/滑动手势归一化、滚轮转滑动、以及防泄漏 LRU 帧缓存。
 */

import {
  MAX_NATIVE_PARAM_KEYS,
  MAX_NATIVE_PARAM_VALUE_LENGTH,
  isForbiddenPrototypeKey,
  isValidNativePresentation,
  isValidNativeRoute,
  isValidNativeScheme,
} from '@miyoo/schema/container';
import { resolveProjectNativeApp } from '@miyoo/schema/surface-model';
import { clamp01 as sharedClamp01 } from '../canvas/shared-utils.mjs';

export const NATIVE_BURST_MS = 2500;
export const NATIVE_BURST_POLL_MS = 60;
export const NATIVE_IDLE_POLL_MS = 300;
export const NATIVE_PHASE_POLL_MS = 800;
export const NATIVE_SIM_CHANGED_EVENT = 'miyoo:native-simulators-changed';
export const NATIVE_LIVE_RELOAD_EVENT = 'miyoo:native-live-reload';
export const NATIVE_LIVE_TREE_UPDATED_EVENT = 'miyoo:native-live-tree-updated';
export const NATIVE_LIVE_LAUNCH_EVENT = 'miyoo:native-live-launch';
export const OPEN_NATIVE_PENDING_TTL_MS = 30_000;

const DEFAULT_EXPAND_GAP_X = 120;
const DEFAULT_EXPAND_GAP_Y = 64;
const VALID_NATIVE_PLATFORMS = new Set(['ios', 'android', 'harmony']);
const pendingNativeLaunches = new Map();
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
    && board?.source?.kind === 'native-app'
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
  if (board?.source?.kind !== 'native-app') return false;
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
          // 保留末尾单字节 0xFF，防止 SOI 跨分片被切断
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

/**
 * 广播/订阅画布内 `open-native` 跨端调原生事件（与 `createBackBoundaryHub` 同构）。
 */
export function createOpenNativeHub() {
  const listeners = new Set();
  return {
    subscribe(/** @type {any} */ listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(/** @type {any} */ boardId, /** @type {any} */ payload) {
      for (const listener of listeners) listener(boardId, payload);
    },
  };
}

function sanitizeParamsObject(/** @type {any} */ raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = /** @type {Record<string, any>} */ ({});
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= MAX_NATIVE_PARAM_KEYS) break;
    if (!key || isForbiddenPrototypeKey(key)) continue;
    if (typeof value === 'string') {
      if (/[\r\n\0]/.test(value)) continue;
      out[key] = value.slice(0, MAX_NATIVE_PARAM_VALUE_LENGTH);
    } else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') {
      out[key] = value;
    } else {
      continue;
    }
    count += 1;
  }
  return count > 0 ? out : null;
}

/**
 * 校验并归一化来自页面内桥的 `open-native` 消息载荷。
 */
export function sanitizeOpenNativeMessage(/** @type {any} */ data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const route = typeof data.route === 'string' && isValidNativeRoute(data.route.trim()) ? data.route.trim() : '';
  const scheme = typeof data.scheme === 'string' && isValidNativeScheme(data.scheme.trim()) ? data.scheme.trim() : '';
  const targetBoardId = typeof data.targetBoardId === 'string' && data.targetBoardId.trim()
    ? data.targetBoardId.trim().slice(0, 128) : '';
  const targetTitle = typeof data.targetTitle === 'string' && data.targetTitle.trim()
    ? data.targetTitle.trim().slice(0, 128) : '';
  if (!route && !scheme && !targetBoardId && !targetTitle) return null;

  const rawPlatform = typeof data.platform === 'string' ? data.platform.trim().toLowerCase() : '';
  const platform = VALID_NATIVE_PLATFORMS.has(rawPlatform) ? rawPlatform : '';
  const presentation = isValidNativePresentation(data.presentation) ? data.presentation : '';
  const label = typeof data.label === 'string' && data.label.trim() ? data.label.trim().slice(0, 80) : '';
  const params = sanitizeParamsObject(data.params);

  return {
    ...(route ? { route } : {}),
    ...(scheme ? { scheme } : {}),
    ...(params ? { params } : {}),
    ...(platform ? { platform } : {}),
    ...(presentation ? { presentation } : {}),
    ...(targetBoardId ? { targetBoardId } : {}),
    ...(targetTitle ? { targetTitle } : {}),
    ...(label ? { label } : {}),
  };
}

/**
 * 记录待投递给目标原生画板的动态启动参数（供刚切换/新建尚未挂载的 NativeLiveContainer 消费）。
 */
export function setPendingNativeLaunch(/** @type {any} */ boardId, /** @type {any} */ payload, /** @type {any} */ now = Date.now()) {
  if (!boardId || !payload || typeof payload !== 'object') return;
  pendingNativeLaunches.set(boardId, {
    ...(payload.overrideRoute ? { overrideRoute: payload.overrideRoute } : (payload.route ? { overrideRoute: payload.route } : {})),
    ...(payload.overrideScheme ? { overrideScheme: payload.overrideScheme } : (payload.scheme ? { overrideScheme: payload.scheme } : {})),
    ...(payload.params ? { params: payload.params } : {}),
    ...(payload.presentation ? { presentation: payload.presentation } : {}),
    requestedAt: now,
  });
}

export function peekPendingNativeLaunch(/** @type {any} */ boardId, /** @type {any} */ now = Date.now()) {
  if (!boardId) return null;
  const entry = pendingNativeLaunches.get(boardId);
  if (!entry) return null;
  if (now - entry.requestedAt > OPEN_NATIVE_PENDING_TTL_MS) {
    pendingNativeLaunches.delete(boardId);
    return null;
  }
  return entry;
}

export function consumePendingNativeLaunch(/** @type {any} */ boardId, /** @type {any} */ now = Date.now()) {
  const entry = peekPendingNativeLaunch(boardId, now);
  if (!entry) return null;
  pendingNativeLaunches.delete(boardId);
  return entry;
}

export function clearPendingNativeLaunches(/** @type {any} */ boardId) {
  if (boardId) pendingNativeLaunches.delete(boardId);
  else pendingNativeLaunches.clear();
}

function stripSchemeQuery(/** @type {any} */ raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  return trimmed.split(/[?#]/, 1)[0].replace(/\/+$/, '');
}

function normalizeRouteKey(/** @type {any} */ raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.split(/[?#]/, 1)[0].replace(/\/+$/, '') || '/';
}

function normalizeTitleKey(/** @type {any} */ raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function isNativeBoard(/** @type {any} */ board) {
  return board?.source?.kind === 'native-app';
}

function matchesNativeTarget(/** @type {any} */ board, /** @type {any} */ payload) {
  if (!isNativeBoard(board)) return false;
  if (payload.targetBoardId && board.id === payload.targetBoardId) return true;
  const src = board.source ?? {};
  if (payload.scheme && src.scheme && stripSchemeQuery(src.scheme) === stripSchemeQuery(payload.scheme)) {
    return true;
  }
  if (payload.route && src.route && normalizeRouteKey(src.route) === normalizeRouteKey(payload.route)) {
    return true;
  }
  if (payload.targetTitle && board.title && normalizeTitleKey(board.title) === normalizeTitleKey(payload.targetTitle)) {
    return true;
  }
  return false;
}

function pickByPlatform(/** @type {any} */ candidates, /** @type {any} */ platform) {
  if (!candidates.length) return null;
  if (!platform) return candidates[0];
  return candidates.find((/** @type {any} */ b) => String(b?.source?.platform ?? '').toLowerCase() === platform) ?? candidates[0];
}

/**
 * 按优先级匹配场景中已有原生画板：
 * 1. 源画板已有外连线指向的原生画板且 route/scheme/title/targetBoardId 匹配；
 * 2. `payload.targetBoardId` 直接命中的原生画板；
 * 3. 同场景下 `source.kind === 'native-app'` 且 route/scheme/title 匹配的画板。
 */
export function findMatchingNativeBoard(/** @type {any} */ { sourceBoardId, boards = [], edges = [], payload } = {}) {
  if (!payload || !Array.isArray(boards) || !boards.length) return null;
  const boardById = new Map(boards.filter((/** @type {any} */ b) => b?.id).map((/** @type {any} */ b) => [b.id, b]));
  const platform = payload.platform ? String(payload.platform).toLowerCase() : '';

  if (sourceBoardId && Array.isArray(edges) && edges.length) {
    const linked = [];
    const seen = new Set();
    for (const edge of edges) {
      if (edge?.from !== sourceBoardId || !edge?.to || seen.has(edge.to)) continue;
      const target = boardById.get(edge.to);
      if (target && matchesNativeTarget(target, payload)) {
        seen.add(edge.to);
        linked.push(target);
      }
    }
    if (linked.length) return pickByPlatform(linked, platform);
  }

  if (payload.targetBoardId) {
    const direct = boardById.get(payload.targetBoardId);
    if (direct && isNativeBoard(direct)) return direct;
  }

  const sceneMatches = boards.filter((/** @type {any} */ board) => matchesNativeTarget(board, payload));
  return pickByPlatform(sceneMatches, platform);
}

export function formatNativePresentationLabel(/** @type {any} */ presentation) {
  if (presentation === 'sheet') return '半屏弹窗';
  if (presentation === 'modal') return '原生弹窗';
  return '原生页面';
}

export function formatNativeTargetDisplayName(/** @type {any} */ payload) {
  if (!payload) return '原生页面';
  if (payload.targetTitle) return payload.targetTitle;
  if (payload.label) return payload.label;
  if (payload.route) return payload.route;
  if (payload.scheme) return payload.scheme.split(/[?#]/, 1)[0];
  return payload.targetBoardId || '原生页面';
}

function makeUniqueId(/** @type {any} */ base, /** @type {any} */ existingIds, /** @type {any} */ fallback) {
  const safe = String(base || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || fallback;
  if (!existingIds.has(safe)) return safe;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${safe}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `${safe}-${Date.now().toString(36)}`;
}

function devicePresetForPlatform(/** @type {any} */ platform) {
  if (platform === 'android') return 'pixel-8';
  if (platform === 'harmony') return 'phone';
  return 'iphone-15-pro';
}

function liveAttachModeForPlatform(/** @type {any} */ platform) {
  if (platform === 'android') return 'emulator';
  if (platform === 'harmony') return 'previewer';
  return 'simulator';
}

function computeRightPlacement(/** @type {any} */ sourceBoard, /** @type {any} */ sceneBoards = [], targetW = 393, targetH = 852) {
  const baseX = (Number(sourceBoard?.x) || 0) + (Number(sourceBoard?.w) || targetW) + DEFAULT_EXPAND_GAP_X;
  const baseY = Number(sourceBoard?.y) || 0;
  let y = baseY;
  for (let attempt = 0; attempt < 24; attempt += 1) {
    const overlaps = sceneBoards.some((/** @type {any} */ other) => {
      if (!other || other.id === sourceBoard?.id) return false;
      const ox = Number(other.x) || 0;
      const oy = Number(other.y) || 0;
      const ow = Number(other.w) || targetW;
      const oh = Number(other.h) || targetH;
      return baseX < ox + ow + 24 && baseX + targetW + 24 > ox && y < oy + oh + 24 && y + targetH + 24 > oy;
    });
    if (!overlaps) break;
    y += targetH + DEFAULT_EXPAND_GAP_Y;
  }
  return { x: Math.round(baseX), y: Math.round(y) };
}

/**
 * 构造一键展开生成的原生画板、连线与右侧世界坐标。
 */
export function buildExpandedNativeSceneAndLink(/** @type {any} */ {
  sourceBoard,
  rawSourceScene = null,
  sceneBoards = [],
  payload,
  existingIds = new Set(),
  projectNativeApps = null,
  canvas = null,
  profile = null,
}) {
  const ids = new Set(existingIds);
  const platform = VALID_NATIVE_PLATFORMS.has(payload?.platform)
    ? payload.platform
    : (sourceBoard?.context?.host === 'app-android' ? 'android'
      : (sourceBoard?.context?.host === 'app-harmony' ? 'harmony' : 'ios'));
  const presentation = isValidNativePresentation(payload?.presentation) ? payload.presentation : '';
  const targetName = formatNativeTargetDisplayName(payload);
  const slugHint = payload?.targetBoardId || payload?.route || payload?.scheme || targetName;
  const sceneId = payload?.targetBoardId && !ids.has(payload.targetBoardId) && /^[a-z0-9][a-z0-9-]{1,47}$/i.test(payload.targetBoardId)
    ? payload.targetBoardId
    : makeUniqueId(`native-${slugHint}`, ids, 'native-page');
  ids.add(sceneId);
  const linkId = makeUniqueId(`link-${sourceBoard?.id ?? 'src'}-${sceneId}`, ids, 'link-native');

  const resolvedFromList = Array.isArray(projectNativeApps)
    ? projectNativeApps.find((/** @type {any} */ item) => item?.platform === platform) ?? null
    : null;
  const resolvedProjectApp = resolvedFromList ?? resolveProjectNativeApp({
    profile,
    canvas: canvas ?? (sceneBoards.length ? { scenes: sceneBoards } : null),
    platform,
  });
  const bundleId = (typeof payload?.bundleId === 'string' && payload.bundleId.trim())
    || resolvedProjectApp?.bundleId
    || '';
  const appId = (typeof payload?.appId === 'string' && payload.appId.trim())
    || resolvedProjectApp?.appId
    || '';

  const source = {
    kind: 'native-app',
    platform,
    ...(bundleId ? { bundleId } : {}),
    ...(appId ? { appId } : {}),
    ...(payload?.route ? { route: payload.route } : {}),
    ...(payload?.scheme ? { scheme: payload.scheme } : {}),
    ...(presentation ? { presentation } : {}),
    liveAttach: {
      mode: liveAttachModeForPlatform(platform),
      interactive: true,
    },
  };
  const parent = rawSourceScene?.parent || sourceBoard?.parent;
  const scene = {
    id: sceneId,
    title: targetName.slice(0, 40),
    ...(parent ? { parent } : {}),
    device: devicePresetForPlatform(platform),
    source,
  };
  const linkLabel = (payload?.label || payload?.targetTitle || formatNativePresentationLabel(presentation)).slice(0, 24);
  const link = {
    id: linkId,
    kind: 'navigate',
    from: sourceBoard.id,
    to: sceneId,
    label: linkLabel,
  };
  const worldPos = computeRightPlacement(
    sourceBoard,
    sceneBoards,
    Number(sourceBoard?.w) || 393,
    Number(sourceBoard?.h) || 852,
  );
  return { scene, link, worldPos };
}
