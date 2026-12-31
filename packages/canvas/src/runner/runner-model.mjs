// @ts-check
/**
 * 多端体验独立全屏双引擎容器纯状态机与数据模型（零 DOM/React 强制依赖）。
 * 负责项目多端能力发现、默认打开优先级、两级切端判定（同宿主热切 vs 跨宿主重载）、
 * 舞台等比缩放计算与虚拟运行态 board/source/override 导出。
 */

import { isSystemReservedServiceId } from '@miyoo/schema/board-subdomain';
import {
  NATIVE_PLATFORMS,
  RUNNER_VIRTUAL_BOARD_ID,
  isLiveWebLikeSource,
  isProxiedServiceSource,
  listProjectNativeApps,
  normalizeNativePlatform,
} from '@miyoo/schema/surface-model';
import { listedPresetsForCategory } from '../board/devices.mjs';
import {
  DEFAULT_H5_PRESET,
  DEFAULT_TABLET_PRESET,
  NATIVE_PLATFORM_LABELS,
  RUNNER_TITLE,
  buildRunnerBoardAndSource,
  buildRunnerFrameOverride,
  isRunnerOnLoginRoute,
  normalizeSafeRelativePath,
  resolveRunnerEffectiveLogin,
  resolveRunnerStartPath,
  stripContainerQueryParams,
} from './runner-board-builder.mjs';

export const RUNNER_ENTRY_ID = 'multi-device-runner';
export const RUNNER_ICON = 'MonitorSmartphone';
export const RUNNER_ENTRY_ORDER = 7;
export const RUNNER_HIDDEN_STORAGE_PREFIX = 'miyoo-runner-hidden:';

const SCALE_SNAP_THRESHOLD = 0.98;
const SCALE_MIN = 0.2;

export const RUNNER_MODE_LABELS = Object.freeze({
  native: '端侧',
  miniapp: '小程序',
  h5: 'H5',
  tablet: '平板',
  pc: 'PC',
});

export const RUNNER_ENV_LABELS = Object.freeze({
  dev: '本地',
  test: '测试',
  staging: '预发布',
  prod: '现网',
});

/** @param {any} svc @param {'web' | 'miniapp'} kind @param {string} [fallbackHomePath] */
function buildServiceAppEntry(svc, kind, fallbackHomePath = '/') {
  const env = typeof svc.env === 'string' && Object.hasOwn(RUNNER_ENV_LABELS, svc.env) ? svc.env : null;
  const envLabel = env ? RUNNER_ENV_LABELS[/** @type {keyof typeof RUNNER_ENV_LABELS} */ (env)] : '';
  const baseLabel = (typeof svc.label === 'string' && svc.label.trim()) || svc.id;
  const label = envLabel && !baseLabel.startsWith(envLabel) ? `${envLabel} · ${baseLabel}` : baseLabel;
  const homePath = normalizeSafeRelativePath(svc.entryPath) || normalizeSafeRelativePath(fallbackHomePath) || '/';
  const loginPath = normalizeSafeRelativePath(svc.loginPath) || null;
  return {
    id: `svc:${svc.id}`,
    label,
    env,
    kind,
    serviceId: svc.id,
    homePath,
    loginPath,
    path: homePath,
    hasLoggedInCookieCheck: Boolean(svc.hasLoggedInCookieCheck),
    board: null,
  };
}

/** @param {any} data @param {any} model */
function collectAllBoards(data, model) {
  /** @type {any[]} */
  const list = [];
  const seen = new Set();
  if (model?.boards instanceof Map) {
    for (const board of model.boards.values()) {
      if (board?.id && !seen.has(board.id)) {
        seen.add(board.id);
        list.push(board);
      }
    }
  }
  const scenes = data?.view?.scenes ?? data?.canvas?.scenes ?? [];
  if (Array.isArray(scenes)) {
    for (const scene of scenes) {
      if (scene?.id && !seen.has(scene.id)) {
        seen.add(scene.id);
        list.push(scene);
      }
    }
  }
  return list;
}

/** @param {any} data @param {any[]} boards @param {boolean} isPublicReview */
function collectNativeCapabilities(data, boards, isPublicReview) {
  /** @type {any[]} */
  let nativeApps = [];
  if (!isPublicReview) {
    if (Array.isArray(data?.runtime?.nativeApps) && data.runtime.nativeApps.length > 0) {
      nativeApps = data.runtime.nativeApps.filter((/** @type {any} */ item) => Boolean(normalizeNativePlatform(item?.platform, '')));
    } else {
      nativeApps = listProjectNativeApps({ canvas: data?.view ?? data?.canvas ?? null });
    }
  }
  const nativeByPlatform = new Map(nativeApps.map((/** @type {any} */ app) => [app.platform, app]));
  /** @type {Map<string, string>} */
  const nativePosterByPlatform = new Map();
  for (const board of boards) {
    const src = board?.source;
    if (src?.kind !== 'native-app') continue;
    const pf = normalizeNativePlatform(src.platform, '');
    if (!pf || nativePosterByPlatform.has(pf)) continue;
    const poster = (typeof src.snapshotSrc === 'string' && src.snapshotSrc.trim())
      || (typeof board.poster === 'string' && board.poster.trim())
      || '';
    if (poster) nativePosterByPlatform.set(pf, poster);
  }
  return { nativeApps, nativeByPlatform, nativePosterByPlatform };
}

/** @param {any} svc */
function isBuiltinReservedService(svc) {
  return Boolean(svc?.builtin === true || isSystemReservedServiceId(svc?.id));
}

/** @param {any[]} services @param {any[]} boards */
function collectWebEntries(services, boards) {
  /** @type {any[]} */
  const webEntries = [];
  for (const svc of services) {
    if (!svc?.id || isBuiltinReservedService(svc)) continue;
    if (!((svc.proxy !== false && svc.proxyOrigin) || svc.origin)) continue;
    webEntries.push(buildServiceAppEntry(svc, 'web', '/'));
  }
  if (webEntries.length > 0) return webEntries;

  const seenOrigins = new Set();
  for (const board of boards) {
    const src = board?.source;
    if (src?.kind !== 'url' || typeof src.url !== 'string' || !src.url) continue;
    let parsed;
    try { parsed = new URL(src.url); } catch { continue; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    if (seenOrigins.has(parsed.origin)) continue;
    seenOrigins.add(parsed.origin);
    webEntries.push({
      id: `url:${parsed.origin}`,
      label: parsed.host,
      env: null,
      kind: 'web',
      serviceId: null,
      homePath: '/',
      loginPath: null,
      path: '/',
      url: `${parsed.origin}/`,
      hasLoggedInCookieCheck: false,
      board: null,
    });
  }
  return webEntries;
}

/** @param {any[]} services @param {Map<string, any>} serviceMap @param {any[]} boards */
function collectMiniappEntries(services, serviceMap, boards) {
  /** @type {any[]} */
  const miniappEntries = [];
  const seenKeys = new Set();
  for (const svc of services) {
    if (!svc?.id || isBuiltinReservedService(svc) || svc.container?.kind !== 'miniapp') continue;
    if (!((svc.proxy !== false && svc.proxyOrigin) || svc.origin)) continue;
    const key = `svc:${svc.id}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    miniappEntries.push(buildServiceAppEntry(svc, 'miniapp', '/'));
  }
  for (const board of boards) {
    const src = board?.source;
    if (src?.kind !== 'miniapp' || !isLiveWebLikeSource(src)) continue;
    if (isProxiedServiceSource(src)) {
      const svc = serviceMap.get(src.service);
      if (!svc || isBuiltinReservedService(svc)) continue;
      const key = `svc:${svc.id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      miniappEntries.push(buildServiceAppEntry(svc, 'miniapp', src.entryPath || '/'));
    } else if (typeof src.url === 'string' && src.url) {
      let parsed;
      try { parsed = new URL(src.url); } catch { continue; }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const key = `url:${parsed.origin}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const rootPath = normalizeSafeRelativePath(src.entryPath) || '/';
      miniappEntries.push({
        id: key,
        label: parsed.host,
        env: null,
        kind: 'miniapp',
        serviceId: null,
        homePath: rootPath,
        loginPath: null,
        path: rootPath,
        url: `${parsed.origin}${rootPath}`,
        hasLoggedInCookieCheck: false,
        board: null,
      });
    }
  }
  return miniappEntries;
}

/** @param {any[]} boards @param {Map<string, any>} serviceMap */
function collectUnboundServiceIds(boards, serviceMap) {
  /** @type {string[]} */
  const unboundServiceIds = [];
  const seen = new Set();
  for (const board of boards) {
    const src = board?.source;
    if (!isProxiedServiceSource(src)) continue;
    if (isSystemReservedServiceId(src.service)) continue;
    const svc = serviceMap.get(src.service);
    const hasEndpoint = Boolean(svc && ((svc.proxy !== false && svc.proxyOrigin) || svc.origin));
    if (!hasEndpoint && !seen.has(src.service)) {
      seen.add(src.service);
      unboundServiceIds.push(src.service);
    }
  }
  return unboundServiceIds;
}

/**
 * 发现当前项目的全部多端体验能力（端侧原生 / 小程序 / Web·H5·平板·PC 服务与入口列表）。
 * 公网评审模式下物理屏蔽原生端，仅暴露 Web / H5 / 小程序能力。
 * @param {{ data?: any, model?: any, isPublicReview?: boolean }} [params]
 */
export function discoverRunnerCapabilities({ data = null, model = null, isPublicReview = false } = {}) {
  const services = (Array.isArray(data?.runtime?.services) ? data.runtime.services : [])
    .filter((/** @type {any} */ svc) => svc && !isBuiltinReservedService(svc));
  const serviceMap = new Map(services.map((/** @type {any} */ s) => [s.id, s]));
  const boards = collectAllBoards(data, model);
  const { nativeApps, nativeByPlatform, nativePosterByPlatform } = collectNativeCapabilities(data, boards, isPublicReview);
  const webEntries = collectWebEntries(services, boards);
  const miniappEntries = collectMiniappEntries(services, serviceMap, boards);
  const unboundServiceIds = collectUnboundServiceIds(boards, serviceMap);

  const hasNative = !isPublicReview && nativeApps.length > 0;
  const hasMiniapp = miniappEntries.length > 0;
  const hasWeb = webEntries.length > 0;
  const hasAnyContent = hasNative || hasMiniapp || hasWeb;

  return {
    isPublicReview: Boolean(isPublicReview),
    services,
    serviceMap,
    nativeApps,
    nativeByPlatform,
    nativePosterByPlatform,
    miniappEntries,
    webEntries,
    unboundServiceIds,
    hasNative,
    hasMiniapp,
    hasWeb,
    hasAnyContent,
  };
}

/**
 * 判断左栏「多端体验」入口是否应渲染。
 * @param {{ isPublicReview?: boolean, hidden?: boolean, hasContent?: boolean }} [params]
 */
export function shouldShowRunnerEntry({ isPublicReview = false, hidden = false, hasContent = false } = {}) {
  if (!hasContent) return false;
  if (!isPublicReview && hidden) return false;
  return true;
}

/**
 * 根据项目多端能力与运行模式计算容器初始状态。
 * @param {{ capabilities: ReturnType<typeof discoverRunnerCapabilities>, isPublicReview?: boolean }} params
 */
export function resolveInitialRunnerState({ capabilities, isPublicReview = false }) {
  const nativePlatform = capabilities.nativeApps[0]?.platform ?? 'ios';
  const defaultMiniappEntry = capabilities.miniappEntries[0] ?? null;
  const defaultWebEntry = capabilities.webEntries[0] ?? capabilities.miniappEntries[0] ?? null;

  let mode = 'h5';
  if (!isPublicReview && capabilities.hasNative) mode = 'native';
  else if (capabilities.hasMiniapp) mode = 'miniapp';
  else if (capabilities.hasWeb) mode = 'h5';

  const activeEntry = mode === 'miniapp' ? (defaultMiniappEntry ?? defaultWebEntry) : (defaultWebEntry ?? defaultMiniappEntry);

  return {
    mode,
    nativePlatform,
    h5Preset: DEFAULT_H5_PRESET,
    tabletPreset: DEFAULT_TABLET_PRESET,
    orientation: 'portrait',
    entryId: activeEntry?.id ?? '',
  };
}

/**
 * 计算容器当前场景对应的宿主标识，用于两级切端判定（同宿主热切 vs 跨宿主重载）。
 * @param {{ mode: string, entryId?: string, serviceId?: string | null, serviceContainerKind?: string | null, entryHost?: string | null }} target
 */
export function resolveRunnerHostKey(target) {
  if (!target) return '';
  if (target.mode === 'pc') return 'pc';
  if (target.mode === 'miniapp') return 'miniapp';
  if (target.mode === 'native') return `native:${target.entryId || ''}`;
  const isExplicitAppHost = target.entryHost === 'app-ios' || target.entryHost === 'app-android' || target.entryHost === 'app-harmony';
  return target.serviceContainerKind === 'app' && isExplicitAppHost ? 'browser-app' : 'browser';
}

/**
 * 两级切端判定：同宿主热切（`'hot'`）vs 跨宿主重载（`'reload'`）。
 * @param {{ mode: string, entryId?: string, serviceId?: string | null, serviceContainerKind?: string | null } | null} prev
 * @param {{ mode: string, entryId?: string, serviceId?: string | null, serviceContainerKind?: string | null } | null} next
 * @returns {'hot' | 'reload'}
 */
export function classifyRunnerSwitch(prev, next) {
  if (!prev || !next) return 'reload';
  if (prev.mode === 'native' || next.mode === 'native') return 'reload';
  if ((prev.entryId ?? '') !== (next.entryId ?? '')) return 'reload';
  if ((prev.serviceId ?? null) !== (next.serviceId ?? null)) return 'reload';
  return resolveRunnerHostKey(prev) === resolveRunnerHostKey(next) ? 'hot' : 'reload';
}

/**
 * 计算舞台等比自适应缩放比例：`Math.min(1, availW / shellW, availH / shellH)`，`> 0.98` 吸附为 `1`。
 * @param {{ availW: number, availH: number, shellW: number, shellH: number, adaptive?: boolean }} params
 */
export function computeStageScale({ availW, availH, shellW, shellH, adaptive = false }) {
  if (adaptive) return 1;
  const aw = Number(availW);
  const ah = Number(availH);
  const sw = Number(shellW);
  const sh = Number(shellH);
  if (!Number.isFinite(aw) || !Number.isFinite(ah) || !Number.isFinite(sw) || !Number.isFinite(sh) || aw <= 0 || ah <= 0 || sw <= 0 || sh <= 0) {
    return 1;
  }
  const raw = Math.min(1, aw / sw, ah / sh);
  if (raw > SCALE_SNAP_THRESHOLD) return 1;
  return Math.max(SCALE_MIN, Math.round(raw * 1000) / 1000);
}

export function getRunnerDeviceOptions(/** @type {'mobile' | 'tablet'} */ category) {
  return listedPresetsForCategory(category).map(([id, preset]) => ({
    value: id,
    label: preset.label || id,
  }));
}

export {
  NATIVE_PLATFORMS,
  NATIVE_PLATFORM_LABELS,
  RUNNER_TITLE,
  RUNNER_VIRTUAL_BOARD_ID,
  buildRunnerBoardAndSource,
  buildRunnerFrameOverride,
  isRunnerOnLoginRoute,
  resolveRunnerEffectiveLogin,
  resolveRunnerStartPath,
  stripContainerQueryParams,
};
