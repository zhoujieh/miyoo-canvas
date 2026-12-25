import { deviceGeometry } from './layout/devices.mjs';
import {
  DEFAULT_MINIAPP_CAPSULE,
  normalizeBoardSurface,
  normalizeNativePlatform,
  surfaceUnitForBoard,
} from './surface-model.mjs';

export const CONTAINER_MATCH_VALUES = Object.freeze(['all', 'explicit-app']);
export const FORBIDDEN_PROTOTYPE_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));
export const BUILTIN_CONTAINER_TEMPLATE_VARS = Object.freeze(new Set(['top', 'right', 'bottom', 'left']));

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

export function isForbiddenPrototypeKey(key) {
  return typeof key === 'string' && FORBIDDEN_PROTOTYPE_KEYS.has(key);
}

/**
 * 检查容器配置对象中是否包含原型污染键（__proto__ / constructor / prototype）
 * 或将原型键作为桥全局名 / 原生对象名 / 方法名 / webkitHandler 名写入。
 */
export function findContainerPrototypePollution(container, at = '') {
  const hits = [];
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
  }
  return hits;
}

export function isAppHost(host) {
  return host === 'app-ios' || host === 'app-android' || host === 'app-harmony';
}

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

export function isAppContainerActive(container, context) {
  return Boolean(container?.kind === 'app' && containerMatchesContext(container, context));
}

/**
 * 合并项目级 canvas.json 的无凭证服务容器声明与本机 profile.json 服务配置。
 * 本机 profile.json 优先：若本机服务显式配置了 container 字段，则以本机为准覆盖项目级声明。
 */
export function mergeProfileServicesWithCanvas(profile, canvas) {
  if (!profile || typeof profile !== 'object' || !Array.isArray(profile.services) || !Array.isArray(canvas?.services) || !canvas.services.length) {
    return profile;
  }
  const projectContainers = new Map();
  for (const svc of canvas.services) {
    if (svc && typeof svc.id === 'string' && svc.container && typeof svc.container === 'object' && !Array.isArray(svc.container)) {
      projectContainers.set(svc.id, svc.container);
    }
  }
  if (!projectContainers.size) return profile;

  let changed = false;
  const services = profile.services.map(service => {
    if (!service || typeof service !== 'object') return service;
    if (Object.hasOwn(service, 'container') && service.container !== undefined) return service;
    const inherited = projectContainers.get(service.id);
    if (!inherited) return service;
    changed = true;
    return { ...service, container: inherited };
  });
  return changed ? { ...profile, services } : profile;
}

/**
 * 按画板设备预设或几何信息推断 App 容器客户端类型（ios / android / harmony）。
 * PC 桌面设备返回 undefined，不强行注入 App 参数。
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

function roundSafeInset(val) {
  return Number.isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : 0;
}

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
    top: roundSafeInset(top),
    right: roundSafeInset(right),
    bottom: roundSafeInset(bottom),
    left: roundSafeInset(left),
  };
}

/**
 * 多端统一画板容器运行时上下文唯一解析入口（Web / 小程序 / iOS / Android / HarmonyOS）。
 * 统一推导：设备几何、`isPc`、生效 `platform/clientType`、度量单位、`safeArea` 以及小程序默认 `87x32` 右上角胶囊禁区。
 */
export function resolveBoardRuntimeContext({ service = null, board = null, device = undefined, isPc = undefined } = {}) {
  const hasExplicitDeviceOnBoard = board?.device !== undefined || device !== undefined;
  const isPrecomputedGeom = Boolean(
    device && typeof device === 'object'
    && Number.isFinite(device.w) && Number.isFinite(device.h)
    && Number.isFinite(device.top) && Number.isFinite(device.bottom),
  );
  const geom = isPrecomputedGeom
    ? device
    : deviceGeometry({ ...(board ?? {}), ...(device !== undefined ? { device } : {}) }, undefined, undefined);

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
      top: roundSafeInset(geom.top),
      right: roundSafeInset(geom.right),
      bottom: roundSafeInset(geom.bottom),
      left: roundSafeInset(geom.left),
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
      enabled: true,
      width,
      height,
      top,
      right,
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
      w: geom.w,
      h: geom.h,
      kind: geom.kind,
      category: geom.category,
      isPc: effectiveIsPc,
      orientation: geom.orientation,
      presetId: geom.presetId ?? null,
    },
    safeArea,
    capsuleSafeArea,
    templateVars: {
      top: String(safeArea.top),
      right: String(safeArea.right),
      bottom: String(safeArea.bottom),
      left: String(safeArea.left),
      ...(clientType ? { clientType } : {}),
      ...(version ? { version } : {}),
    },
  };
}

export function collectContainerTemplateVars(container) {
  const vars = new Set();
  if (!container || typeof container !== 'object' || Array.isArray(container)) return vars;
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

export function findMissingContainerTemplateVars(container, activeBoards = []) {
  if (!container || typeof container !== 'object' || Array.isArray(container) || container.kind !== 'app') {
    return [];
  }
  const referenced = collectContainerTemplateVars(container);
  if (!referenced.size) return [];
  const defaults = container.defaults && typeof container.defaults === 'object' ? container.defaults : {};
  const boards = Array.isArray(activeBoards) ? activeBoards : [];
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
