// @ts-check
/**
 * 原生 App `open-native` 跨端调原生事件总线、待投递启动参数缓存与右侧画板一键展开模型。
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
import { isNativeAppSurface } from './surface-drivers.mjs';

const OPEN_NATIVE_PENDING_TTL_MS = 30_000;

const DEFAULT_EXPAND_GAP_X = 120;
const DEFAULT_EXPAND_GAP_Y = 64;
const VALID_NATIVE_PLATFORMS = new Set(['ios', 'android', 'harmony']);
const pendingNativeLaunches = new Map();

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
  return isNativeAppSurface(board);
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
