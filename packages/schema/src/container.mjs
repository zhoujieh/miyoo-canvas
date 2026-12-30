import { deviceGeometry, resolveBoardDefaults } from './layout/devices.mjs';
import {
  DEFAULT_MINIAPP_CAPSULE,
  NATIVE_PRESENTATIONS,
  normalizeBoardSurface,
  normalizeNativePlatform,
  surfaceUnitForBoard,
} from './surface-model.mjs';

export { NATIVE_PRESENTATIONS };
export { MAX_SAFE_AREA_ADAPT_BASE, MAX_SAFE_AREA_ADAPT_CSS_LENGTH, MAX_SAFE_AREA_ADAPT_RULES, MAX_SAFE_AREA_ADAPT_SELECTOR_LENGTH, SAFE_AREA_ADAPT_EDGES, SAFE_AREA_ADAPT_MODES, compileSafeAreaAdaptCss, validateSafeAreaAdapt } from './safe-area-adapt.mjs';

export const CONTAINER_MATCH_VALUES = Object.freeze(['all', 'explicit-app']);
export const SAFE_AREA_MODES = Object.freeze(['auto', 'inset', 'cover']);
export const FORBIDDEN_PROTOTYPE_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));
export const BUILTIN_CONTAINER_TEMPLATE_VARS = Object.freeze(new Set(['top', 'right', 'bottom', 'left']));
export const MAX_NATIVE_ROUTE_LENGTH = 512;
export const MAX_NATIVE_SCHEME_LENGTH = 1024;
export const MAX_NATIVE_PARAM_KEYS = 32;
export const MAX_NATIVE_PARAM_VALUE_LENGTH = 512;

const DANGEROUS_NATIVE_SCHEME_RE = /^(?:javascript|vbscript|data|file|blob|about|chrome|devtools):/i;
const NATIVE_DISALLOWED_CHARS_RE = /[\s\p{Cc}\\"'`<>|;]/u;
const NATIVE_SCHEME_SYNTAX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+$/;
/** @type {Set<string>} */
const NATIVE_PRESENTATION_SET = new Set(NATIVE_PRESENTATIONS);

/** @param {unknown} value */
export function isValidNativePresentation(value) {
  return typeof value === 'string' && NATIVE_PRESENTATION_SET.has(value);
}

/**
 * 校验原生页面路由（route）合法性：限制长度、禁控制字符/空白/引号/管道/分号、禁前导 `-` 与危险协议。
 * @param {unknown} value
 */
export function isValidNativeRoute(value) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_NATIVE_ROUTE_LENGTH) return false;
  if (value.startsWith('-') || value.startsWith('//') || value.includes('://')) return false;
  if (NATIVE_DISALLOWED_CHARS_RE.test(value)) return false;
  if (DANGEROUS_NATIVE_SCHEME_RE.test(value)) return false;
  return true;
}

/**
 * 校验原生 Deep Link Scheme 合法性：限制长度与协议格式，严禁危险协议与控制/注入字符。
 * @param {unknown} value
 */
export function isValidNativeScheme(value) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_NATIVE_SCHEME_LENGTH) return false;
  if (value.startsWith('-')) return false;
  if (NATIVE_DISALLOWED_CHARS_RE.test(value)) return false;
  if (DANGEROUS_NATIVE_SCHEME_RE.test(value)) return false;
  return NATIVE_SCHEME_SYNTAX_RE.test(value);
}

/** @param {unknown} pathValue */
function hasForbiddenPathSegment(pathValue) {
  if (typeof pathValue !== 'string' || !pathValue) return false;
  return pathValue.split('.').some(seg => isForbiddenPrototypeKey(seg));
}

/** @type {Readonly<Record<string, Readonly<{ portrait: Readonly<{ top: number, right: number, bottom: number, left: number }>, landscape: Readonly<{ top: number, right: number, bottom: number, left: number }>, tablet: Readonly<{ top: number, right: number, bottom: number, left: number }> }>>>} */
export const PLATFORM_DEFAULT_SAFE_AREAS = Object.freeze({
  ios: Object.freeze({
    portrait: Object.freeze({ top: 47, right: 0, bottom: 34, left: 0 }),
    landscape: Object.freeze({ top: 0, right: 47, bottom: 21, left: 47 }),
    tablet: Object.freeze({ top: 24, right: 0, bottom: 20, left: 0 }),
  }),
  android: Object.freeze({
    portrait: Object.freeze({ top: 24, right: 0, bottom: 24, left: 0 }),
    landscape: Object.freeze({ top: 24, right: 0, bottom: 24, left: 0 }),
    tablet: Object.freeze({ top: 24, right: 0, bottom: 24, left: 0 }),
  }),
  harmony: Object.freeze({
    portrait: Object.freeze({ top: 38, right: 0, bottom: 28, left: 0 }),
    landscape: Object.freeze({ top: 0, right: 38, bottom: 28, left: 38 }),
    tablet: Object.freeze({ top: 24, right: 0, bottom: 24, left: 0 }),
  }),
});

const ZERO_SAFE_AREA = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });

/** @param {unknown} key */
export function isForbiddenPrototypeKey(key) {
  return typeof key === 'string' && FORBIDDEN_PROTOTYPE_KEYS.has(key);
}

/**
 * 检查容器配置对象中是否包含原型污染键（__proto__ / constructor / prototype）
 * 或将原型键作为桥全局名 / 原生对象名 / 方法名 / webkitHandler 名写入。
 * @param {any} container
 * @param {string} [at]
 */
export function findContainerPrototypePollution(container, at = '') {
  /** @type {Array<{ path: string, code: string, message: string }>} */
  const hits = [];
  /**
   * @param {any} node
   * @param {string} pointer
   */
  const walk = (node, pointer) => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${pointer}/${index}`));
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const key of Object.keys(node)) {
      const childAt = `${pointer}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
      if (isForbiddenPrototypeKey(key)) {
        hits.push({ path: childAt, code: 'PROTOTYPE_POLLUTION_FORBIDDEN', message: `容器配置禁止使用原型链保留键：${key}` });
        continue;
      }
      walk(node[key], childAt);
    }
  };
  walk(container, at);
  const bridge = container?.bridge;
  if (bridge && typeof bridge === 'object' && !Array.isArray(bridge)) {
    const namedProps = [
      ['global', `${at}/bridge/global`, bridge.global],
      ['webkitHandler', `${at}/bridge/legacy/webkitHandler`, bridge.legacy?.webkitHandler],
      ['nativeObject', `${at}/bridge/legacy/nativeObject`, bridge.legacy?.nativeObject],
      ['nativeMethod', `${at}/bridge/legacy/nativeMethod`, bridge.legacy?.nativeMethod],
    ];
    for (const [label, pointer, val] of namedProps) {
      if (isForbiddenPrototypeKey(val)) {
        hits.push({ path: pointer, code: 'PROTOTYPE_POLLUTION_FORBIDDEN', message: `容器桥 ${label} 禁止使用原型链保留名：${val}` });
      }
    }
    /**
     * @param {any} spec
     * @param {string} specAt
     */
    const checkSpecPaths = (spec, specAt) => {
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return;
      for (const field of ['urlPath', 'routePath', 'schemePath']) {
        if (hasForbiddenPathSegment(spec[field])) {
          hits.push({ path: `${specAt}/${field}`, code: 'PROTOTYPE_POLLUTION_FORBIDDEN', message: `容器桥 ${field} 禁止包含原型链保留键：${spec[field]}` });
        }
      }
      if (spec.paramPaths && typeof spec.paramPaths === 'object' && !Array.isArray(spec.paramPaths)) {
        for (const [paramKey, paramPath] of Object.entries(spec.paramPaths)) {
          if (hasForbiddenPathSegment(paramPath)) {
            hits.push({
              path: `${specAt}/paramPaths/${paramKey.replaceAll('~', '~0').replaceAll('/', '~1')}`,
              code: 'PROTOTYPE_POLLUTION_FORBIDDEN',
              message: `容器桥 paramPaths.${paramKey} 禁止包含原型链保留键：${paramPath}`,
            });
          }
        }
      }
    };
    if (bridge.handlers && typeof bridge.handlers === 'object' && !Array.isArray(bridge.handlers)) {
      for (const [handlerName, handler] of Object.entries(bridge.handlers)) {
        if (hasForbiddenPathSegment(handler?.methodPath)) {
          hits.push({
            path: `${at}/bridge/handlers/${handlerName.replaceAll('~', '~0').replaceAll('/', '~1')}/methodPath`,
            code: 'PROTOTYPE_POLLUTION_FORBIDDEN',
            message: `容器桥 methodPath 禁止包含原型链保留键：${handler.methodPath}`,
          });
        }
        if (handler?.methods && typeof handler.methods === 'object' && !Array.isArray(handler.methods)) {
          for (const [methodName, spec] of Object.entries(handler.methods)) {
            checkSpecPaths(spec, `${at}/bridge/handlers/${handlerName.replaceAll('~', '~0').replaceAll('/', '~1')}/methods/${methodName.replaceAll('~', '~0').replaceAll('/', '~1')}`);
          }
        }
      }
    }
    if (bridge.legacy?.calls && typeof bridge.legacy.calls === 'object' && !Array.isArray(bridge.legacy.calls)) {
      for (const [callKey, spec] of Object.entries(bridge.legacy.calls)) {
        checkSpecPaths(spec, `${at}/bridge/legacy/calls/${callKey.replaceAll('~', '~0').replaceAll('/', '~1')}`);
      }
    }
  }
  return hits;
}

/** @param {unknown} host */
export function isAppHost(host) {
  return host === 'app-ios' || host === 'app-android' || host === 'app-harmony';
}

/** @param {any} context */
export function boardDeclaresAppContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return false;
  if (isAppHost(context.host)) return true;
  if (typeof context.clientType === 'string' && context.clientType.trim()) return true;
  if (typeof context.version === 'string' && context.version.trim()) return true;
  return false;
}

/**
 * 判定服务的容器配置是否对当前画板上下文生效。
 * 前后端（proxy containerPayload、board-snapshots、canvas isAdapterApp）统一复用此函数。
 * @param {any} container
 * @param {any} context
 */
export function containerMatchesContext(container, context) {
  if (!container || typeof container !== 'object' || Array.isArray(container)) return false;
  const kind = container.kind === 'app' ? 'app' : 'browser';
  if (kind === 'app' && context?.host === 'browser') return false;
  if (container.match === 'explicit-app') {
    return isAppHost(context?.host);
  }
  return true;
}

/**
 * @param {any} container
 * @param {any} context
 */
export function isAppContainerActive(container, context) {
  return Boolean(container?.kind === 'app' && containerMatchesContext(container, context));
}

/** @param {unknown} value */
export function normalizeSafeAreaMode(value) {
  if (value === 'auto' || value === 'inset' || value === 'cover') return value;
  return undefined;
}

/** @param {{ boardMode?: unknown, serviceMode?: unknown }} [options] */
export function resolveDeclaredSafeAreaMode({ boardMode, serviceMode } = {}) {
  const board = normalizeSafeAreaMode(boardMode);
  if (board) return board;
  return normalizeSafeAreaMode(serviceMode) ?? 'auto';
}

/**
 * @param {any} container
 * @param {any} context
 */
export function isAppFullscreenActive(container, context) {
  if (!isAppContainerActive(container, context)) return false;
  const param = typeof container?.fullscreen?.param === 'string'
    ? container.fullscreen.param.trim()
    : (typeof container?.fullscreenParam === 'string' ? container.fullscreenParam.trim() : '');
  return Boolean(param);
}

/**
 * 统一解析 Web / H5 移动与平板画板的生效安全区适配模式（'inset' | 'cover'）。
 * - PC、原生（native-app）、小程序（miniapp）、图片/占位画板豁免，统一返回 'cover'（不内缩容器）。
 * - 显式声明 'inset' 或 'cover'（画板 context.safeAreaMode 优先于服务 service.safeAreaMode）时直接采用。
 * - 声明或回退为 'auto' 时：仅当 pageViewportFit === 'cover' 或 isAppFullscreen 为真时返回 'cover'，其余一律返回 'inset'。
 * @param {{ boardMode?: unknown, serviceMode?: unknown, pageViewportFit?: unknown, isAppFullscreen?: boolean, isPc?: boolean, surfaceKind?: string }} [options]
 */
export function resolveEffectiveSafeAreaMode({
  boardMode, serviceMode, pageViewportFit, isAppFullscreen = false, isPc = false, surfaceKind = 'web',
} = {}) {
  if (isPc === true) return 'cover';
  if (surfaceKind && surfaceKind !== 'web') return 'cover';
  const declared = resolveDeclaredSafeAreaMode({ boardMode, serviceMode });
  if (declared === 'inset' || declared === 'cover') return declared;
  const fit = typeof pageViewportFit === 'string' ? pageViewportFit.trim().toLowerCase() : 'auto';
  if (fit === 'cover' || Boolean(isAppFullscreen)) return 'cover';
  return 'inset';
}

/**
 * 合并项目级 canvas.json 的无凭证服务容器与安全区声明与本机 profile.json 服务配置。
 * 本机 profile.json 优先：若本机服务显式配置了 container 或 safeAreaMode，则以本机为准覆盖项目级声明。
 * @param {any} profile
 * @param {any} canvas
 */
export function mergeProfileServicesWithCanvas(profile, canvas) {
  if (!profile || typeof profile !== 'object' || !Array.isArray(profile.services) || !Array.isArray(canvas?.services) || !canvas.services.length) {
    return profile;
  }
  const projectServices = new Map();
  for (const svc of canvas.services) {
    if (!svc || typeof svc.id !== 'string') continue;
    /** @type {Record<string, any>} */
    const inherited = {};
    if (svc.container && typeof svc.container === 'object' && !Array.isArray(svc.container)) {
      inherited.container = svc.container;
    }
    const mode = normalizeSafeAreaMode(svc.safeAreaMode);
    if (mode) inherited.safeAreaMode = mode;
    if (Object.keys(inherited).length) projectServices.set(svc.id, inherited);
  }
  if (!projectServices.size) return profile;

  let changed = false;
  const services = profile.services.map(/** @param {any} service */ service => {
    if (!service || typeof service !== 'object') return service;
    const inherited = projectServices.get(service.id);
    if (!inherited) return service;
    let next = service;
    if (inherited.container && !(Object.hasOwn(service, 'container') && service.container !== undefined)) {
      next = { ...next, container: inherited.container };
      changed = true;
    }
    if (inherited.safeAreaMode && !(Object.hasOwn(service, 'safeAreaMode') && service.safeAreaMode !== undefined)) {
      next = { ...next, safeAreaMode: inherited.safeAreaMode };
      changed = true;
    }
    return next;
  });
  return changed ? { ...profile, services } : profile;
}

/**
 * 按画板设备预设或几何信息推断 App 容器客户端类型（ios / android / harmony）。
 * PC 桌面设备返回 undefined，不强行注入 App 参数。
 * @param {any} device
 * @returns {'ios' | 'android' | 'harmony' | undefined}
 */
export function inferClientTypeFromDevice(device) {
  if (!device) return undefined;
  if (typeof device === 'string') {
    const id = device.trim().toLowerCase();
    if (!id) return undefined;
    if (id === 'desktop' || id.startsWith('desktop-') || id === 'pc') return undefined;
    if (id.startsWith('harmony-') || id === 'harmony' || id.startsWith('mate-') || id.startsWith('pura-')) return 'harmony';
    if (id.startsWith('iphone-') || id === 'iphone' || id.startsWith('ipad-') || id === 'ipad') return 'ios';
    if (id.startsWith('pixel-') || id === 'pixel' || id.startsWith('galaxy-') || id === 'galaxy') return 'android';
    if (id === 'phone' || id === 'phone-small' || id === 'phone-compact' || id === 'tablet') return 'ios';
    return undefined;
  }
  if (typeof device !== 'object') return undefined;
  if (device.isPc === true || device.kind === 'pc' || device.category === 'pc') return undefined;
  if (typeof device.presetId === 'string' && device.presetId.trim()) {
    const byPreset = inferClientTypeFromDevice(device.presetId);
    if (byPreset) return byPreset;
  }
  if (device.kind === 'phone' || device.kind === 'tablet' || device.category === 'mobile' || device.category === 'tablet') {
    return 'ios';
  }
  return undefined;
}

/**
 * 解析 App 容器生效的 clientType（服务端首帧与画布运行态切机型唯一真相源）。
 * @param {any} container
 * @param {any} context
 * @param {any} device
 */
export function resolveContainerClientType(container, context, device) {
  if (!isAppContainerActive(container, context)) return undefined;
  if (device && typeof device === 'object' && (device.isPc === true || device.kind === 'pc' || device.category === 'pc')) {
    return undefined;
  }
  if (typeof device === 'string') {
    const id = device.trim().toLowerCase();
    if (id === 'desktop' || id.startsWith('desktop-') || id === 'pc') return undefined;
  }
  if (typeof context?.clientType === 'string' && context.clientType.trim()) {
    return context.clientType.trim();
  }
  if (context?.host === 'app-ios') return 'ios';
  if (context?.host === 'app-android') return 'android';
  if (context?.host === 'app-harmony') return 'harmony';
  const defaultClientType = typeof container?.defaults?.clientType === 'string' && container.defaults.clientType.trim()
    ? container.defaults.clientType.trim()
    : (typeof container?.clientType === 'string' && container.clientType.trim() ? container.clientType.trim() : '');
  if (defaultClientType) return defaultClientType;
  return inferClientTypeFromDevice(device);
}

/** @param {number} val */
function roundSafeInset(val) {
  return Number.isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : 0;
}

/**
 * @param {string} platform
 * @param {any} geom
 * @param {any} explicitSafeArea
 */
function derivePlatformSafeArea(platform, geom, explicitSafeArea) {
  const table = PLATFORM_DEFAULT_SAFE_AREAS[platform] ?? PLATFORM_DEFAULT_SAFE_AREAS.ios;
  const presetBase = geom.kind === 'tablet'
    ? table.tablet
    : (geom.orientation === 'landscape' ? table.landscape : table.portrait);
  const top = Number.isFinite(explicitSafeArea?.top) ? explicitSafeArea.top : presetBase.top;
  const right = Number.isFinite(explicitSafeArea?.right) ? explicitSafeArea.right : presetBase.right;
  const bottom = Number.isFinite(explicitSafeArea?.bottom) ? explicitSafeArea.bottom : presetBase.bottom;
  const left = Number.isFinite(explicitSafeArea?.left) ? explicitSafeArea.left : presetBase.left;
  return {
    top: roundSafeInset(top), right: roundSafeInset(right), bottom: roundSafeInset(bottom), left: roundSafeInset(left),
  };
}

/**
 * @param {any} board
 * @param {Record<string, any>} params
 * @param {any} [extOptions]
 */
function resolveRuntimeDefaultsAndDevices(board, params, extOptions) {
  const inlineOpts = params?.options && typeof params.options === 'object' ? params.options : undefined;
  const optObj = extOptions && typeof extOptions === 'object' ? extOptions : inlineOpts;
  const canvas = params?.canvas
    ?? optObj?.canvas
    ?? (optObj && !Object.hasOwn(optObj, 'canvas') && !Object.hasOwn(optObj, 'customDevices')
      && (optObj.defaults !== undefined || Array.isArray(optObj.scenes) || Array.isArray(optObj.groups))
      ? optObj
      : undefined);
  const customDevices = params?.customDevices ?? params?.devices ?? optObj?.customDevices ?? optObj?.devices ?? undefined;
  const defaults = canvas ? resolveBoardDefaults(board, canvas) : undefined;
  return { defaults, customDevices };
}

/**
 * 多端统一画板容器运行时上下文唯一解析入口（Web / 小程序 / iOS / Android / HarmonyOS）
 * 统一推导：设备几何、`isPc`、生效 `platform/clientType`、度量单位、`safeArea` 以及小程序默认 `87x32` 右上角胶囊禁区
 * @param {{ service?: any, board?: any, device?: any, isPc?: boolean, canvas?: any, customDevices?: Record<string, any>, devices?: Record<string, any>, options?: { canvas?: any, customDevices?: Record<string, any>, devices?: Record<string, any> } }} [params]
 * @param {{ canvas?: any, customDevices?: Record<string, any>, devices?: Record<string, any> }} [options]
 */
export function resolveBoardRuntimeContext(params = {}, options = undefined) {
  const { service = null, board = null, device = undefined, isPc = undefined } = params ?? {};
  const { defaults, customDevices } = resolveRuntimeDefaultsAndDevices(board, params, options);
  const hasExplicitDeviceOnBoard = board?.device !== undefined || device !== undefined || defaults?.device !== undefined;
  const isPrecomputedGeom = Boolean(
    device && typeof device === 'object'
    && Number.isFinite(device.w) && Number.isFinite(device.h)
    && Number.isFinite(device.top) && Number.isFinite(device.bottom),
  );
  const geom = isPrecomputedGeom
    ? device
    : deviceGeometry({ ...(board ?? {}), ...(device !== undefined ? { device } : {}) }, undefined, defaults, customDevices);

  const effectiveIsPc = typeof isPc === 'boolean' ? isPc : Boolean(geom.isPc);
  const container = service?.container ?? null;
  const context = board?.context && typeof board.context === 'object' ? board.context : {};
  const surface = normalizeBoardSurface(board ?? {}, { viewport: { w: geom.w, h: geom.h } });
  const surfaceKind = surface.kind;
  const unit = surfaceUnitForBoard(board ?? {});
  const appContainerActive = !effectiveIsPc && isAppContainerActive(container, context);

  let platform;
  let clientType;
  if (effectiveIsPc) {
    platform = 'pc';
    clientType = undefined;
  } else if (surfaceKind === 'native-app') {
    platform = normalizeNativePlatform(board?.source?.platform, 'ios');
    clientType = platform;
  } else {
    const inferredHostPlatform = context.host === 'app-ios'
      ? 'ios'
      : context.host === 'app-android'
        ? 'android'
        : context.host === 'app-harmony'
          ? 'harmony'
          : (typeof context.clientType === 'string' && ['ios', 'android', 'harmony'].includes(context.clientType.trim().toLowerCase())
              ? context.clientType.trim().toLowerCase()
              : undefined);
    clientType = resolveContainerClientType(container, context, geom) ?? inferredHostPlatform;
    const devicePlatform = inferClientTypeFromDevice(geom) ?? 'ios';
    platform = surfaceKind === 'miniapp'
      ? (clientType ?? devicePlatform)
      : (clientType ?? (isAppHost(context.host) ? inferredHostPlatform : 'web'));
  }

  let safeArea;
  if (effectiveIsPc) {
    safeArea = { ...ZERO_SAFE_AREA };
  } else if (!hasExplicitDeviceOnBoard && (platform === 'android' || platform === 'harmony' || platform === 'ios')) {
    safeArea = derivePlatformSafeArea(platform, geom, context.safeArea);
  } else {
    safeArea = {
      top: roundSafeInset(geom.top), right: roundSafeInset(geom.right),
      bottom: roundSafeInset(geom.bottom), left: roundSafeInset(geom.left),
    };
  }

  let capsuleSafeArea = null;
  if (!effectiveIsPc && surfaceKind === 'miniapp' && board?.source?.capsuleSafeArea?.enabled !== false) {
    const rawCap = board?.source?.capsuleSafeArea ?? {};
    const width = Number.isFinite(rawCap.width ?? rawCap.w) && (rawCap.width ?? rawCap.w) >= 0
      ? Number(rawCap.width ?? rawCap.w)
      : DEFAULT_MINIAPP_CAPSULE.width;
    const height = Number.isFinite(rawCap.height ?? rawCap.h) && (rawCap.height ?? rawCap.h) >= 0
      ? Number(rawCap.height ?? rawCap.h)
      : DEFAULT_MINIAPP_CAPSULE.height;
    const right = Number.isFinite(rawCap.right) && rawCap.right >= 0
      ? Number(rawCap.right)
      : DEFAULT_MINIAPP_CAPSULE.right;
    const top = Number.isFinite(rawCap.top ?? rawCap.y) && (rawCap.top ?? rawCap.y) >= 0
      ? Number(rawCap.top ?? rawCap.y)
      : (safeArea.top > 0 ? roundSafeInset(safeArea.top + 4) : 24);
    const x = Number.isFinite(rawCap.x) ? Math.max(0, Number(rawCap.x)) : Math.max(0, roundSafeInset(geom.w - right - width));
    capsuleSafeArea = {
      enabled: true, width, height, top, right,
      rect: { x, y: top, w: width, h: height, unit: 'px' },
    };
  }

  const isApp = !effectiveIsPc && (
    surfaceKind === 'native-app'
    || surfaceKind === 'miniapp'
    || isAppHost(context.host)
    || appContainerActive
  );
  const stack = !effectiveIsPc && (
    surfaceKind === 'miniapp'
      ? surface.pageStack?.mode !== 'single'
      : Boolean((isAppHost(context.host) || appContainerActive) && context.navigation !== 'single')
  );

  const version = typeof context.version === 'string' && context.version.trim()
    ? context.version.trim()
    : (typeof container?.defaults?.version === 'string' && container.defaults.version.trim()
        ? container.defaults.version.trim()
        : undefined);

  return {
    boardId: typeof board?.id === 'string' ? board.id : '',
    surfaceKind,
    platform,
    clientType,
    unit,
    isPc: effectiveIsPc,
    isApp,
    appContainerActive,
    stack,
    viewport: {
      w: geom.w,
      h: geom.h,
      ...(surface.designWidth ? { designWidth: surface.designWidth } : {}),
    },
    device: {
      w: geom.w, h: geom.h, kind: geom.kind, category: geom.category,
      isPc: effectiveIsPc, orientation: geom.orientation, presetId: geom.presetId ?? null,
    },
    safeArea,
    capsuleSafeArea,
    templateVars: {
      top: String(safeArea.top), right: String(safeArea.right),
      bottom: String(safeArea.bottom), left: String(safeArea.left),
      ...(clientType ? { clientType } : {}),
      ...(version ? { version } : {}),
    },
  };
}

/** @param {any} container */
export function collectContainerTemplateVars(container) {
  /** @type {Set<string>} */
  const vars = new Set();
  if (!container || typeof container !== 'object' || Array.isArray(container)) return vars;
  /** @param {any} value */
  const scan = value => {
    if (typeof value === 'string') {
      for (const match of value.matchAll(/\$\{(\w+)\}/g)) {
        vars.add(match[1]);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) scan(item);
      return;
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) scan(item);
    }
  };
  if (container.query && typeof container.query === 'object') scan(container.query);
  if (container.storage && typeof container.storage === 'object') scan(container.storage);
  const handlers = container.bridge?.handlers;
  if (handlers && typeof handlers === 'object' && !Array.isArray(handlers)) {
    for (const handler of Object.values(handlers)) {
      const methods = handler?.methods;
      if (!methods || typeof methods !== 'object' || Array.isArray(methods)) continue;
      for (const spec of Object.values(methods)) {
        if (spec && typeof spec === 'object' && spec.response !== undefined) {
          scan(spec.response);
        }
      }
    }
  }
  return vars;
}

/**
 * @param {any} container
 * @param {any[]} [activeBoards]
 */
export function findMissingContainerTemplateVars(container, activeBoards = []) {
  if (!container || typeof container !== 'object' || Array.isArray(container) || container.kind !== 'app') {
    return [];
  }
  const referenced = collectContainerTemplateVars(container);
  if (!referenced.size) return [];
  const defaults = container.defaults && typeof container.defaults === 'object' ? container.defaults : {};
  const boards = Array.isArray(activeBoards) ? activeBoards : [];
  /** @type {Array<{ name: string, missingBoardIds: string[] }>} */
  const missing = [];
  for (const name of referenced) {
    if (BUILTIN_CONTAINER_TEMPLATE_VARS.has(name)) continue;
    const defaultVal = defaults[name];
    if (typeof defaultVal === 'string' && defaultVal.trim()) continue;
    if (name === 'clientType') {
      if (!boards.length) continue;
      const missingBoardIds = boards
        .filter(item => !resolveContainerClientType(container, item?.context, item?.device))
        .map(item => item?.id)
        .filter(Boolean);
      if (missingBoardIds.length) missing.push({ name, missingBoardIds });
      continue;
    }
    if (!boards.length) {
      missing.push({ name, missingBoardIds: [] });
      continue;
    }
    const missingBoardIds = boards
      .filter(item => !(typeof item?.context?.[name] === 'string' && item.context[name].trim()))
      .map(item => item?.id)
      .filter(Boolean);
    if (missingBoardIds.length) {
      missing.push({ name, missingBoardIds });
    }
  }
  return missing;
}

/**
 * @param {any} canvas
 * @param {any} profile
 * @param {any} overrides
 * @param {{ deviceGeometry?: any, resolveBoardDefaults: any, applyOverrides: any }} helpers
 */
export function diagnoseMissingContainerTemplateVars(canvas, profile, overrides, { deviceGeometry: resolveGeom, resolveBoardDefaults, applyOverrides }) {
  const warnings = [];
  const effectiveCanvas = canvas && overrides ? applyOverrides(canvas, overrides) : canvas;
  const containerEntries = new Map();
  for (const [index, service] of (canvas?.services ?? []).entries()) {
    if (service?.id && service.container && typeof service.container === 'object' && !Array.isArray(service.container)) {
      containerEntries.set(service.id, { container: service.container, path: '/canvas.json/services/' + index + '/container' });
    }
  }
  for (const [index, service] of (profile?.services ?? []).entries()) {
    if (service?.id && Object.hasOwn(service, 'container') && service.container !== undefined) {
      if (service.container && typeof service.container === 'object' && !Array.isArray(service.container)) {
        containerEntries.set(service.id, { container: service.container, path: '/profile.json/services/' + index + '/container' });
      } else {
        containerEntries.delete(service.id);
      }
    }
  }
  const geomFn = resolveGeom ?? deviceGeometry;
  for (const [serviceId, { container, path: containerPath }] of containerEntries.entries()) {
    if (container.kind !== 'app') continue;
    const activeBoards = [];
    for (const scene of effectiveCanvas?.scenes ?? []) {
      if (scene?.source?.kind !== 'url' || scene.source.service !== serviceId) continue;
      if (!isAppContainerActive(container, scene.context)) continue;
      const geom = geomFn(scene, null, resolveBoardDefaults(scene, effectiveCanvas), profile?.devices);
      if (geom.isPc) continue;
      activeBoards.push({ id: scene.id, context: scene.context, device: geom });
    }
    const missingVars = findMissingContainerTemplateVars(container, activeBoards);
    if (!missingVars.length) continue;
    const varsText = missingVars.map(item => '${' + item.name + '}').join('、');
    const affectedIds = [...new Set(missingVars.flatMap(item => item.missingBoardIds))];
    const sample = affectedIds.length
      ? (affectedIds.length <= 3 ? affectedIds.join('、') : affectedIds.slice(0, 3).join('、') + ` 等 ${affectedIds.length} 个画板`)
      : '';
    const message = sample
      ? `服务「${serviceId}」的 App 容器模板引用了 ${varsText}，但未配置 container.defaults 且画板（${sample}）未在 context 中提供值，请在 container.defaults 或画板 context 中补齐`
      : `服务「${serviceId}」的 App 容器模板引用了 ${varsText}，但未配置 container.defaults，请在 container.defaults 或画板 context 中补齐`;
    warnings.push({ path: containerPath + '/defaults', code: 'CONTAINER_TEMPLATE_VAR_MISSING', message });
  }
  return warnings;
}
