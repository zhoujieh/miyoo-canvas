// @ts-check
/**
 * 多端体验独立全屏双引擎容器纯状态机与数据模型（零 DOM/React 强制依赖）。
 * 负责项目多端能力发现、默认打开优先级、两级切端判定（同宿主热切 vs 跨宿主重载）、
 * 舞台等比缩放计算、虚拟运行态 board/source/override 合成。
 */

import {
  NATIVE_PLATFORMS,
  RUNNER_VIRTUAL_BOARD_ID,
  isLiveWebLikeSource,
  isProxiedServiceSource,
  listProjectNativeApps,
  normalizeNativePlatform,
  runnerVirtualBoardId,
} from '@miyoo/schema/surface-model';
import { hasNavigatedAwayFromLogin } from '@miyoo/schema/service-login';
import { deviceGeometry, listedPresetsForCategory } from '../board/devices.mjs';
import { liveSource } from '../board/live-budget.mjs';

export const RUNNER_ENTRY_ID = 'multi-device-runner';
export const RUNNER_TITLE = '多端体验';
export const RUNNER_ICON = 'MonitorSmartphone';
export const RUNNER_ENTRY_ORDER = 7;
export const RUNNER_HIDDEN_STORAGE_PREFIX = 'miyoo-runner-hidden:';

export const RUNNER_MODES = Object.freeze(['native', 'miniapp', 'h5', 'tablet', 'pc']);

const DEFAULT_H5_PRESET = 'iphone-14';
const DEFAULT_MINIAPP_PRESET = 'iphone-14';
const DEFAULT_TABLET_PRESET = 'ipad-air-11';
const SCALE_SNAP_THRESHOLD = 0.98;
const SCALE_MIN = 0.2;

export const NATIVE_PLATFORM_LABELS = Object.freeze({
  ios: 'iOS',
  android: 'Android',
  harmony: '鸿蒙',
});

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

/** @param {unknown} rawPath */
function normalizeSafeRelativePath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//')) return '';
  return trimmed;
}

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

/** @param {string | null | undefined} scope */
export function runnerHiddenStorageKey(scope) {
  return `${RUNNER_HIDDEN_STORAGE_PREFIX}${scope || 'default'}`;
}

/** @param {Storage | null | undefined} storage @param {string | null | undefined} scope */
export function readRunnerHidden(storage, scope) {
  try {
    return storage?.getItem(runnerHiddenStorageKey(scope)) === 'true';
  } catch {
    return false;
  }
}

/** @param {Storage | null | undefined} storage @param {string | null | undefined} scope @param {boolean} hidden */
export function writeRunnerHidden(storage, scope, hidden) {
  try {
    const key = runnerHiddenStorageKey(scope);
    if (hidden) storage?.setItem(key, 'true');
    else storage?.removeItem(key);
  } catch { /* 存储不可用时静默降级 */ }
}

/**
 * 收集项目内全部画板（兼容 `model.boards` Map 与 `data.view.scenes` 数组）。
 * @param {any} data
 * @param {any} model
 */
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

/**
 * 发现当前项目的全部多端体验能力（端侧原生 / 小程序 / Web·H5·平板·PC 服务与入口列表）。
 * 公网评审模式下物理屏蔽原生端，仅暴露 Web / H5 / 小程序能力。
 * @param {{ data?: any, model?: any, isPublicReview?: boolean }} [params]
 */
export function discoverRunnerCapabilities({ data = null, model = null, isPublicReview = false } = {}) {
  const services = Array.isArray(data?.runtime?.services) ? data.runtime.services : [];
  const serviceMap = new Map(services.map((/** @type {any} */ s) => [s.id, s]));
  const boards = collectAllBoards(data, model);

  // 原生端仅本地模式可见；优先使用服务端三层合并结果 `runtime.nativeApps`，缺失时前端兜底从 canvas 解析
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

  /** @type {any[]} */
  const miniappEntries = [];
  /** @type {any[]} */
  const webEntries = [];
  const seenMiniappKeys = new Set();

  // 1. 按项目已绑定服务构建完整产品应用环境列表（绝不平铺 canvas.scenes 里的局部画板）
  for (const svc of services) {
    if (!svc?.id) continue;
    const hasProxyOrOrigin = Boolean((svc.proxy !== false && svc.proxyOrigin) || svc.origin);
    if (!hasProxyOrOrigin) continue;
    webEntries.push(buildServiceAppEntry(svc, 'web', '/'));
  }

  // 2. 仅当项目无任何已绑定服务时，才从直连外部 URL 画板按 origin 聚合出应用根入口
  if (webEntries.length === 0) {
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
  }

  // 3. 小程序按项目级根入口聚合：自动发现 container.kind === 'miniapp' 服务与画布内小程序源（均不罗列局部画板）
  for (const svc of services) {
    if (!svc?.id || svc.container?.kind !== 'miniapp') continue;
    const hasProxyOrOrigin = Boolean((svc.proxy !== false && svc.proxyOrigin) || svc.origin);
    if (!hasProxyOrOrigin) continue;
    const key = `svc:${svc.id}`;
    if (seenMiniappKeys.has(key)) continue;
    seenMiniappKeys.add(key);
    miniappEntries.push(buildServiceAppEntry(svc, 'miniapp', '/'));
  }
  for (const board of boards) {
    const src = board?.source;
    if (src?.kind !== 'miniapp' || !isLiveWebLikeSource(src)) continue;
    if (isProxiedServiceSource(src)) {
      const svc = serviceMap.get(src.service);
      if (!svc) continue;
      const key = `svc:${svc.id}`;
      if (seenMiniappKeys.has(key)) continue;
      seenMiniappKeys.add(key);
      miniappEntries.push(buildServiceAppEntry(svc, 'miniapp', src.entryPath || '/'));
    } else if (typeof src.url === 'string' && src.url) {
      let parsed;
      try { parsed = new URL(src.url); } catch { continue; }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const key = `url:${parsed.origin}`;
      if (seenMiniappKeys.has(key)) continue;
      seenMiniappKeys.add(key);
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

  // 收集画布中引用但未在 profile.services 中绑定本地地址的服务 ID（供空态精准提示）
  /** @type {string[]} */
  const unboundServiceIds = [];
  const seenUnboundIds = new Set();
  for (const board of boards) {
    const src = board?.source;
    if (!isProxiedServiceSource(src)) continue;
    const svc = serviceMap.get(src.service);
    const hasEndpoint = Boolean(svc && ((svc.proxy !== false && svc.proxyOrigin) || svc.origin));
    if (!hasEndpoint && !seenUnboundIds.has(src.service)) {
      seenUnboundIds.add(src.service);
      unboundServiceIds.push(src.service);
    }
  }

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
 * 根据项目多端能力与运行模式计算容器初始状态：
 * - 本地模式：优先端侧模拟器（项目首个已配置/发现的平台）→ 小程序 → 纯 H5 → 平板 → PC；
 * - 公网评审模式：严禁端侧模拟器，按 小程序 → 纯 H5 → 平板 → PC 落地。
 * @param {{ capabilities: ReturnType<typeof discoverRunnerCapabilities>, isPublicReview?: boolean }} params
 */
export function resolveInitialRunnerState({ capabilities, isPublicReview = false }) {
  const nativePlatform = capabilities.nativeApps[0]?.platform ?? 'ios';
  const defaultMiniappEntry = capabilities.miniappEntries[0] ?? null;
  const defaultWebEntry = capabilities.webEntries[0] ?? capabilities.miniappEntries[0] ?? null;

  let mode = 'h5';
  if (!isPublicReview && capabilities.hasNative) {
    mode = 'native';
  } else if (capabilities.hasMiniapp) {
    mode = 'miniapp';
  } else if (capabilities.hasWeb) {
    mode = 'h5';
  } else {
    mode = 'h5';
  }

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
 * @param {{ mode: string, entryId?: string, serviceId?: string | null, serviceContainerKind?: string | null }} target
 */
export function resolveRunnerHostKey(target) {
  if (!target) return '';
  if (target.mode === 'pc') return 'pc';
  if (target.mode === 'miniapp') return 'miniapp';
  if (target.mode === 'native') return `native:${target.entryId || ''}`;
  // h5 与 tablet 共用 Web 移动端/平板浏览器宿主（若服务本身声明 app 容器则保持一致）
  return target.serviceContainerKind === 'app' ? 'browser-app' : 'browser';
}

/**
 * 两级切端判定：
 * - `'hot'`：同宿主仅改尺寸/机型/横竖屏/PC 视口 → 走 `applySafeArea` 零重载热切；
 * - `'reload'`：跨宿主（PC ↔ H5/小程序、浏览器 ↔ App、服务或入口 URL 变更）→ 清理旧容器 query 后重载 iframe。
 * @param {{ mode: string, entryId?: string, serviceId?: string | null, serviceContainerKind?: string | null } | null} prev
 * @param {{ mode: string, entryId?: string, serviceId?: string | null, serviceContainerKind?: string | null } | null} next
 * @returns {'hot' | 'reload'}
 */
export function classifyRunnerSwitch(prev, next) {
  if (!prev || !next) return 'reload';
  if (prev.mode === 'native' || next.mode === 'native') return 'reload';
  if ((prev.entryId ?? '') !== (next.entryId ?? '')) return 'reload';
  if ((prev.serviceId ?? null) !== (next.serviceId ?? null)) return 'reload';
  const prevHost = resolveRunnerHostKey(prev);
  const nextHost = resolveRunnerHostKey(next);
  return prevHost === nextHost ? 'hot' : 'reload';
}

/**
 * 跨宿主切换时清理 URL 中由旧容器自动注入的 query 参数（如 `fullscreenParam`、`__miyoo_board` 等）。
 * @param {string} rawUrl
 * @param {any} [service]
 */
export function stripContainerQueryParams(rawUrl, service = null) {
  if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl;
  let parsed;
  try {
    parsed = new URL(rawUrl, 'http://localhost');
  } catch {
    return rawUrl;
  }
  const hasOrigin = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl);
  parsed.searchParams.delete('__miyoo_board');
  const fullscreenParam = service?.container?.fullscreenParam ?? service?.container?.fullscreen?.param;
  if (typeof fullscreenParam === 'string' && fullscreenParam) {
    parsed.searchParams.delete(fullscreenParam);
  }
  const queryMap = service?.container?.query;
  if (queryMap && typeof queryMap === 'object' && !Array.isArray(queryMap)) {
    for (const key of Object.keys(queryMap)) {
      if (key) parsed.searchParams.delete(key);
    }
  }
  if (hasOrigin) return parsed.href;
  return parsed.pathname + parsed.search + parsed.hash;
}

/**
 * 计算舞台等比自适应缩放比例：`Math.min(1, availW / shellW, availH / shellH)`，`> 0.98` 吸附为 `1`。
 * PC 自适应模式固定返回 `1`。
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

/**
 * 判定当前 H5/平板场景是否应激活服务声明的 App 容器（保留 JSBridge、容器参数与页面栈）。
 * @param {{ mode?: string, serviceContainerKind?: string | null, entryHost?: string | null }} params
 */
export function shouldUseRunnerAppContainer({ mode, serviceContainerKind = null, entryHost = null }) {
  return (mode === 'h5' || mode === 'tablet')
    && serviceContainerKind === 'app'
    && entryHost !== 'browser';
}

/**
 * 生成发送给 `/api/frame-context` 的 `X-Miyoo-Frame-Override` 白名单对象。
 * @param {{ mode: string, h5Preset?: string, tabletPreset?: string, orientation?: string, serviceId?: string | null, serviceContainerKind?: string | null, entryHost?: string | null }} state
 */
export function buildRunnerFrameOverride(state) {
  if (!state || state.mode === 'native') return null;
  if (state.mode === 'pc') {
    return {
      devicePreset: 'desktop',
      host: 'pc',
      orientation: 'landscape',
      ...(state.serviceId ? { serviceId: state.serviceId } : {}),
    };
  }
  if (state.mode === 'miniapp') {
    return {
      devicePreset: DEFAULT_MINIAPP_PRESET,
      host: 'miniapp',
      orientation: 'portrait',
      safeAreaMode: 'cover',
      ...(state.serviceId ? { serviceId: state.serviceId } : {}),
    };
  }
  const useAppContainer = shouldUseRunnerAppContainer({
    mode: state.mode,
    serviceContainerKind: state.serviceContainerKind ?? null,
    entryHost: state.entryHost ?? null,
  });
  const explicitAppHost = useAppContainer
    && (state.entryHost === 'app-ios' || state.entryHost === 'app-android' || state.entryHost === 'app-harmony')
    ? state.entryHost
    : null;
  const hostField = useAppContainer ? (explicitAppHost ? { host: explicitAppHost } : {}) : { host: 'browser' };

  if (state.mode === 'tablet') {
    return {
      devicePreset: state.tabletPreset || DEFAULT_TABLET_PRESET,
      ...hostField,
      orientation: state.orientation === 'landscape' ? 'landscape' : 'portrait',
      safeAreaMode: 'cover',
      ...(state.serviceId ? { serviceId: state.serviceId } : {}),
    };
  }
  return {
    devicePreset: state.h5Preset || DEFAULT_H5_PRESET,
    ...hostField,
    orientation: state.orientation === 'landscape' ? 'landscape' : 'portrait',
    safeAreaMode: 'cover',
    ...(state.serviceId ? { serviceId: state.serviceId } : {}),
  };
}

/**
 * 结合 Cookie 探测值与会话内实测结果（跳离登录页 / 真实 401）计算最终生效的登录态布尔值。
 * 会话内实测结果优先级高于静态 Cookie 探测，防止登录 Cookie 名偏差导致死锁在登录页。
 * @param {{ probedHasLoginCookie?: boolean | null, sessionOverride?: boolean | null }} [params]
 * @returns {boolean | null}
 */
export function resolveRunnerEffectiveLogin({ probedHasLoginCookie = null, sessionOverride = null } = {}) {
  if (sessionOverride === true || sessionOverride === false) return sessionOverride;
  return probedHasLoginCookie === true || probedHasLoginCookie === false ? probedHasLoginCookie : null;
}

/**
 * 判断当前帧路由是否正停留在服务的 loginPath 登录页。
 * @param {{ entry?: any, currentRoute?: string | null }} [params]
 */
export function isRunnerOnLoginRoute({ entry = null, currentRoute = null } = {}) {
  const loginPath = normalizeSafeRelativePath(entry?.loginPath);
  if (!loginPath || typeof currentRoute !== 'string' || !currentRoute) return false;
  return !hasNavigatedAwayFromLogin(loginPath, currentRoute);
}

/**
 * 按登录态自动分流产品启动路径：
 * - 未登录（`hasLoginCookie === false`）且服务声明了 `loginPath` → 从登录页开始；
 * - 已登录、无 `loginPath` 或探测态未知（`null`）→ 直接从产品真实首页（`homePath || '/'`）开始。
 * @param {{ entry?: any, hasLoginCookie?: boolean | null }} [params]
 */
export function resolveRunnerStartPath({ entry = null, hasLoginCookie = null } = {}) {
  if (hasLoginCookie === false) {
    const loginPath = normalizeSafeRelativePath(entry?.loginPath);
    if (loginPath) return loginPath;
  }
  return normalizeSafeRelativePath(entry?.homePath ?? entry?.path) || '/';
}

/**
 * 为当前多端体验状态合成虚拟 `board` 与 `source`（供 `DeviceFrame` / `NativeLiveContainer` 直接消费）。
 * @param {{
 *   state: any,
 *   capabilities: ReturnType<typeof discoverRunnerCapabilities>,
 *   data: any,
 *   previews?: any,
 *   stageSize?: { w: number, h: number },
 *   hasLoginCookie?: boolean | null,
 * }} params
 */
export function buildRunnerBoardAndSource({ state, capabilities, data, previews = null, stageSize = { w: 1280, h: 800 }, hasLoginCookie = null }) {
  const mode = state?.mode ?? 'h5';
  const defaultBoardTheme = data?.canvas?.defaults?.theme === 'dark' ? 'dark' : 'light';

  if (mode === 'native') {
    const platform = normalizeNativePlatform(state?.nativePlatform, 'ios');
    const appConfig = capabilities.nativeByPlatform.get(platform) ?? null;
    const nativePoster = capabilities.nativePosterByPlatform?.get(platform) ?? null;
    const preset = platform === 'android' ? 'pixel-8' : (platform === 'harmony' ? 'phone' : 'iphone-15-pro');
    const geom = deviceGeometry({ device: preset }, null, null, data?.devices);
    const boardId = runnerVirtualBoardId(platform);
    const board = {
      id: boardId,
      title: `${NATIVE_PLATFORM_LABELS[/** @type {keyof typeof NATIVE_PLATFORM_LABELS} */ (platform)] || platform} 模拟器`,
      theme: defaultBoardTheme,
      device: geom,
      surfaceKind: 'native-app',
      ...(nativePoster ? { poster: nativePoster } : {}),
      source: {
        kind: 'native-app',
        platform,
        ...(appConfig?.bundleId ? { bundleId: appConfig.bundleId } : {}),
        ...(appConfig?.appId ? { appId: appConfig.appId } : {}),
        ...(appConfig?.entryRoute ? { route: appConfig.entryRoute } : {}),
        ...(appConfig?.entryScheme ? { scheme: appConfig.entryScheme } : {}),
        ...(nativePoster ? { snapshotSrc: nativePoster } : {}),
        liveAttach: {
          mode: platform === 'android' ? 'emulator' : (platform === 'harmony' ? 'previewer' : 'simulator'),
          interactive: true,
        },
      },
    };
    const nativeTarget = {
      platform,
      ...(appConfig?.bundleId ? { bundleId: appConfig.bundleId } : {}),
      ...(appConfig?.appId ? { appId: appConfig.appId } : {}),
      ...(appConfig?.entryRoute ? { route: appConfig.entryRoute } : {}),
      ...(appConfig?.entryScheme ? { scheme: appConfig.entryScheme } : {}),
      viewport: { w: geom.w, h: geom.h },
    };
    return { board, source: null, nativeTarget, appConfig, nativePoster, entry: null, adaptive: false };
  }

  const pool = mode === 'miniapp'
    ? capabilities.miniappEntries
    : (capabilities.webEntries.length > 0 ? capabilities.webEntries : capabilities.miniappEntries);
  const entry = pool.find((/** @type {any} */ item) => item.id === state?.entryId) ?? pool[0] ?? null;
  if (!entry) {
    return { board: null, source: null, nativeTarget: null, appConfig: null, nativePoster: null, entry: null, adaptive: false };
  }

  const service = entry.serviceId ? (capabilities.serviceMap.get(entry.serviceId) ?? null) : null;
  const orientation = state?.orientation === 'landscape' ? 'landscape' : 'portrait';
  const adaptive = mode === 'pc';
  const entryHost = entry?.board?.context?.host ?? null;
  const useAppContainer = shouldUseRunnerAppContainer({
    mode,
    serviceContainerKind: service?.container?.kind ?? null,
    entryHost,
  });
  const boardTheme = entry?.board?.theme ?? defaultBoardTheme;

  let geom;
  if (mode === 'pc') {
    const basePc = deviceGeometry({ device: 'desktop' }, null, null, data?.devices);
    geom = {
      ...basePc,
      w: Math.max(640, Math.round(stageSize?.w || 1280)),
      h: Math.max(480, Math.round(stageSize?.h || 800)),
      isPc: true,
      kind: 'pc',
      category: 'pc',
    };
  } else {
    const preset = mode === 'miniapp'
      ? DEFAULT_MINIAPP_PRESET
      : (mode === 'tablet' ? (state?.tabletPreset || DEFAULT_TABLET_PRESET) : (state?.h5Preset || DEFAULT_H5_PRESET));
    geom = deviceGeometry(
      { device: preset, context: { orientation: mode === 'miniapp' ? 'portrait' : orientation } },
      null,
      null,
      data?.devices,
    );
  }

  const startPath = resolveRunnerStartPath({ entry, hasLoginCookie });
  const rawSourceSpec = entry.serviceId
    ? { kind: mode === 'miniapp' ? 'miniapp' : 'url', service: entry.serviceId, path: startPath }
    : { kind: mode === 'miniapp' ? 'miniapp' : 'url', url: entry.url };

  const explicitAppHost = useAppContainer
    && (entryHost === 'app-ios' || entryHost === 'app-android' || entryHost === 'app-harmony')
    ? entryHost
    : null;
  const board = {
    id: RUNNER_VIRTUAL_BOARD_ID,
    title: entry.label || RUNNER_TITLE,
    theme: boardTheme,
    device: geom,
    surfaceKind: mode === 'miniapp' ? 'miniapp' : 'web',
    context: {
      ...(mode === 'pc' ? { host: 'pc' } : (useAppContainer ? (explicitAppHost ? { host: explicitAppHost } : {}) : { host: 'browser' })),
      ...(useAppContainer && typeof entry?.board?.context?.clientType === 'string' && entry.board.context.clientType ? { clientType: entry.board.context.clientType } : {}),
      ...(useAppContainer && typeof entry?.board?.context?.version === 'string' && entry.board.context.version ? { version: entry.board.context.version } : {}),
      ...(mode !== 'pc' && mode !== 'miniapp' && orientation === 'landscape' ? { orientation: 'landscape' } : {}),
      ...(mode !== 'pc' ? { safeAreaMode: 'cover' } : {}),
    },
    source: rawSourceSpec,
  };

  const resolvedSource = liveSource(board, capabilities.serviceMap, previews, data?.runtime);
  const cleanedSource = (!useAppContainer && resolvedSource?.url)
    ? { ...resolvedSource, url: stripContainerQueryParams(resolvedSource.url, service) }
    : resolvedSource;

  return { board, source: cleanedSource, nativeTarget: null, appConfig: null, nativePoster: null, entry, adaptive };
}

export function getRunnerDeviceOptions(/** @type {'mobile' | 'tablet'} */ category) {
  return listedPresetsForCategory(category).map(([id, preset]) => ({
    value: id,
    label: preset.label || id,
  }));
}

export { NATIVE_PLATFORMS, RUNNER_VIRTUAL_BOARD_ID, runnerVirtualBoardId };
