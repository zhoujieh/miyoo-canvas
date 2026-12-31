// @ts-check
/**
 * 多端体验虚拟运行态 board / source / frame-override 合成与登录态路径分流纯逻辑。
 */

import {
  RUNNER_VIRTUAL_BOARD_ID,
  normalizeNativePlatform,
  runnerVirtualBoardId,
} from '@miyoo/schema/surface-model';
import { hasNavigatedAwayFromLogin } from '@miyoo/schema/service-login';
import { deviceGeometry } from '../board/devices.mjs';
import { liveSource } from '../board/live-budget.mjs';

export const RUNNER_TITLE = '多端体验';
export const DEFAULT_H5_PRESET = 'iphone-14';
export const DEFAULT_MINIAPP_PRESET = 'iphone-14';
export const DEFAULT_TABLET_PRESET = 'ipad-air-11';

export const NATIVE_PLATFORM_LABELS = Object.freeze({
  ios: 'iOS',
  android: 'Android',
  harmony: '鸿蒙',
});

/** @param {unknown} rawPath */
export function normalizeSafeRelativePath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//')) return '';
  return trimmed;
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
 * 判定当前 H5/平板场景是否应激活服务声明的 App 容器：
 * 多端体验的 H5 / 平板模式代表真实移动/平板浏览器，默认走 `host: 'browser'`（不注入 App WebView 参数），
 * 仅当入口显式声明 `app-ios` / `app-android` / `app-harmony` 时才激活 App 容器。
 * @param {{ mode?: string, serviceContainerKind?: string | null, entryHost?: string | null }} params
 */
function shouldUseRunnerAppContainer({ mode, serviceContainerKind = null, entryHost = null }) {
  return (mode === 'h5' || mode === 'tablet')
    && serviceContainerKind === 'app'
    && (entryHost === 'app-ios' || entryHost === 'app-android' || entryHost === 'app-harmony');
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
 * 按登录态自动分流产品启动路径。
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
 * 根据端侧平台与设备型号名推断最贴合的画板外壳预设（覆盖 iPhone / iPad / Android / 折叠屏）。
 * @param {string} platform
 * @param {string} [deviceName]
 */
export function inferNativeDevicePreset(platform, deviceName = '') {
  const name = String(deviceName ?? '').toLowerCase();
  if (name.includes('ipad')) {
    if (name.includes('mini')) return 'ipad-mini';
    if (name.includes('13')) return 'ipad-pro-13';
    return 'ipad-air-11';
  }
  if (name.includes('iphone')) {
    if (name.includes('duo')) return (name.includes('unfold') || name.includes('内屏')) ? 'iphone-duo-unfolded' : 'iphone-duo-outer';
    if (name.includes('max') || name.includes('plus')) return 'iphone-16-pro-max';
    if (name.includes('air')) return 'iphone-air';
    if (name.includes('se')) return 'iphone-se';
    if (/\b(16|17|18)\b/.test(name)) return 'iphone-16-pro';
    return 'iphone-15-pro';
  }
  if (name.includes('tablet') || name.includes('pad') || /\btab\b/.test(name)) return 'tablet';
  if (name.includes('fold')) return 'iphone-duo-unfolded';
  if (platform === 'android') return 'pixel-8';
  if (platform === 'harmony') return 'phone';
  return 'iphone-15-pro';
}

/** @param {any} params */
function buildNativeRunnerTarget({ state, capabilities, data, defaultBoardTheme, selectedNativeDevice = null }) {
  const platform = normalizeNativePlatform(state?.nativePlatform, 'ios');
  const appConfig = capabilities.nativeByPlatform.get(platform) ?? null;
  const nativePoster = capabilities.nativePosterByPlatform?.get(platform) ?? null;
  const explicitDeviceId = typeof selectedNativeDevice?.id === 'string' && selectedNativeDevice.id.trim()
    ? selectedNativeDevice.id.trim()
    : (typeof state?.nativeDeviceByPlatform?.[platform] === 'string' ? state.nativeDeviceByPlatform[platform].trim() : '');
  const preset = inferNativeDevicePreset(platform, selectedNativeDevice?.name || '');
  const geom = deviceGeometry({ device: preset }, null, null, data?.devices);
  const boardId = runnerVirtualBoardId(platform);
  const board = {
    id: boardId,
    title: selectedNativeDevice?.name || `${NATIVE_PLATFORM_LABELS[/** @type {keyof typeof NATIVE_PLATFORM_LABELS} */ (platform)] || platform} 模拟器`,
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
        ...(explicitDeviceId ? { deviceId: explicitDeviceId } : {}),
      },
    },
  };
  const nativeTarget = {
    platform,
    ...(appConfig?.bundleId ? { bundleId: appConfig.bundleId } : {}),
    ...(appConfig?.appId ? { appId: appConfig.appId } : {}),
    ...(appConfig?.entryRoute ? { route: appConfig.entryRoute } : {}),
    ...(appConfig?.entryScheme ? { scheme: appConfig.entryScheme } : {}),
    ...(explicitDeviceId ? { deviceId: explicitDeviceId } : {}),
    viewport: { w: geom.w, h: geom.h },
  };
  return { board, source: null, nativeTarget, appConfig, nativePoster, entry: null, adaptive: false };
}

/**
 * 为当前多端体验状态合成虚拟 `board` 与 `source`（供 `DeviceFrame` / `NativeLiveContainer` 直接消费）。
 * @param {any} params
 */
export function buildRunnerBoardAndSource({ state, capabilities, data, previews = null, stageSize = { w: 1280, h: 800 }, hasLoginCookie = null, startPathOverride = null, selectedNativeDevice = null }) {
  const mode = state?.mode ?? 'h5';
  const defaultBoardTheme = data?.canvas?.defaults?.theme === 'dark' ? 'dark' : 'light';

  if (mode === 'native') {
    return buildNativeRunnerTarget({ state, capabilities, data, defaultBoardTheme, selectedNativeDevice });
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

  const geom = mode === 'pc'
    ? {
      ...deviceGeometry({ device: 'desktop' }, null, null, data?.devices),
      w: Math.max(640, Math.round(stageSize?.w || 1280)),
      h: Math.max(480, Math.round(stageSize?.h || 800)),
      isPc: true,
      kind: 'pc',
      category: 'pc',
    }
    : deviceGeometry(
      {
        device: mode === 'miniapp'
          ? DEFAULT_MINIAPP_PRESET
          : (mode === 'tablet' ? (state?.tabletPreset || DEFAULT_TABLET_PRESET) : (state?.h5Preset || DEFAULT_H5_PRESET)),
        context: { orientation: mode === 'miniapp' ? 'portrait' : orientation },
      },
      null,
      null,
      data?.devices,
    );

  const startPath = normalizeSafeRelativePath(startPathOverride) || resolveRunnerStartPath({ entry, hasLoginCookie });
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
