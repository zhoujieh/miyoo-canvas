// @ts-check
/**
 * 可插拔多端画面驱动注册表（`web | miniapp | native-app | image | placeholder`）
 * 与原生模拟器实时画面流热附着插槽（`registerLiveAttachDriver` / `getLiveAttachDriver`）。
 * 纯 ESM、零 DOM/React 强制依赖，便于单测直接调用与扩展。
 */

import { resolveBoardRuntimeContext } from '@miyoo/schema/container';
import {
  SURFACE_KINDS,
  normalizeBoardSurface,
  normalizeNativePlatform,
  normalizeSurfaceKind,
  surfaceUnitForBoard,
} from '@miyoo/schema/surface-model';
import { detectCapsuleCollisions, resolveCapsuleRect } from '@miyoo/schema/ui-node-tree';

export const SURFACE_DRIVER_KINDS = Object.freeze([...SURFACE_KINDS]);

const DEFAULT_DRIVER_SPECS = Object.freeze([
  Object.freeze({
    kind: 'web',
    label: 'Web 活页',
    usesIframe: true,
    usesCurtain: true,
    supportsUiTree: false,
    supportsCapsule: false,
    supportsLiveAttach: false,
    renderMode: 'live',
  }),
  Object.freeze({
    kind: 'miniapp',
    label: '小程序容器',
    usesIframe: true,
    usesCurtain: true,
    supportsUiTree: true,
    supportsCapsule: true,
    supportsLiveAttach: true,
    renderMode: 'miniapp',
  }),
  Object.freeze({
    kind: 'native-app',
    label: '原生容器',
    usesIframe: false,
    usesCurtain: false,
    supportsUiTree: true,
    supportsCapsule: false,
    supportsLiveAttach: true,
    renderMode: 'native-container',
  }),
  Object.freeze({
    kind: 'image',
    label: '静态图片',
    usesIframe: false,
    usesCurtain: false,
    supportsUiTree: false,
    supportsCapsule: false,
    supportsLiveAttach: false,
    renderMode: 'image',
  }),
  Object.freeze({
    kind: 'placeholder',
    label: '占位画板',
    usesIframe: false,
    usesCurtain: false,
    supportsUiTree: false,
    supportsCapsule: false,
    supportsLiveAttach: false,
    renderMode: 'placeholder',
  }),
]);

const surfaceDrivers = new Map();
const liveAttachDrivers = new Map();

function seedDefaultSurfaceDrivers() {
  surfaceDrivers.clear();
  for (const spec of DEFAULT_DRIVER_SPECS) {
    surfaceDrivers.set(spec.kind, spec);
  }
}

seedDefaultSurfaceDrivers();

/**
 * 注册或覆写指定端类型的画板渲染驱动。
 */
export function registerSurfaceDriver(/** @type {any} */ kind, /** @type {any} */ driver) {
  const key = normalizeSurfaceKind(kind, '');
  if (!key) throw new TypeError(`无效的画板驱动类型: ${String(kind)}`);
  if (!driver || typeof driver !== 'object') throw new TypeError('画板驱动必须是对象');
  const existing = surfaceDrivers.get(key) ?? {};
  const merged = Object.freeze({ ...existing, ...driver, kind: key });
  surfaceDrivers.set(key, merged);
  return merged;
}

/**
 * 读取指定端类型的画板驱动；未知类型安全回退到 `placeholder`。
 */
export function getSurfaceDriver(/** @type {any} */ kind) {
  const key = normalizeSurfaceKind(kind, 'placeholder');
  return surfaceDrivers.get(key) ?? surfaceDrivers.get('placeholder');
}

/**
 * 列出当前已注册的所有画板渲染驱动。
 */
export function listSurfaceDrivers() {
  return [...surfaceDrivers.values()];
}

/**
 * 重置画板驱动表与实时附着插槽为默认基线（主要供单测隔离使用）。
 */
export function resetSurfaceDrivers() {
  seedDefaultSurfaceDrivers();
  liveAttachDrivers.clear();
}

function normalizeAttachKey(/** @type {any} */ platformOrId) {
  if (typeof platformOrId !== 'string') return '';
  const trimmed = platformOrId.trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed === 'harmonyos' || trimmed === 'ohos' || trimmed === 'arkui') return 'harmony';
  return trimmed;
}

/**
 * 注册原生模拟器/预览器实时画面流热附着驱动插槽。
 * 典型键：`ios`、`android`、`harmony`、`miniapp` 或具体 `service` 标识。
 */
export function registerLiveAttachDriver(/** @type {any} */ platformOrId, /** @type {any} */ driver) {
  const key = normalizeAttachKey(platformOrId);
  if (!key) throw new TypeError(`无效的实时附着驱动标识: ${String(platformOrId)}`);
  if (!driver || typeof driver !== 'object') throw new TypeError('实时附着驱动必须是对象');
  const entry = Object.freeze({
    id: key,
    label: typeof driver.label === 'string' && driver.label.trim() ? driver.label.trim() : key,
    interactive: driver.interactive === true,
    render: typeof driver.render === 'function' ? driver.render : null,
    attach: typeof driver.attach === 'function' ? driver.attach : null,
    detach: typeof driver.detach === 'function' ? driver.detach : null,
    canAttach: typeof driver.canAttach === 'function' ? driver.canAttach : null,
  });
  liveAttachDrivers.set(key, entry);
  return entry;
}

/**
 * 按平台、服务或驱动 ID 查找已注册的实时附着驱动。
 */
export function getLiveAttachDriver(/** @type {any} */ platformOrId) {
  const key = normalizeAttachKey(platformOrId);
  if (!key) return null;
  return liveAttachDrivers.get(key) ?? null;
}

export function unregisterLiveAttachDriver(/** @type {any} */ platformOrId) {
  const key = normalizeAttachKey(platformOrId);
  if (!key) return false;
  return liveAttachDrivers.delete(key);
}

export function clearLiveAttachDrivers() {
  liveAttachDrivers.clear();
}

/**
 * 列出当前已注册的实时附着驱动键名。
 */
export function listLiveAttachDrivers() {
  return [...liveAttachDrivers.values()];
}

/**
 * 统一解析画板多端表面元数据与运行态上下文。
 */
export function resolveBoardSurfaceContext(/** @type {any} */ board, /** @type {any} */ { device = undefined, service = null } = {}) {
  const runtime = resolveBoardRuntimeContext({ service, board, device });
  const surface = normalizeBoardSurface(board ?? {}, { viewport: runtime.viewport });
  return {
    ...runtime,
    surface,
    unit: surfaceUnitForBoard(board ?? {}),
    nativePlatform: surface.kind === 'native-app' ? normalizeNativePlatform(surface.platform, 'ios') : null,
  };
}

/**
 * 解析画板当前命中的画面驱动及可选的实时附着插槽。
 */
export function resolveBoardSurfaceDriver(/** @type {any} */ board, /** @type {any} */ source = null) {
  const rawKind = board?.source?.kind ?? (source ? 'url' : 'placeholder');
  const kind = normalizeSurfaceKind(rawKind, 'placeholder');
  const driver = getSurfaceDriver(kind);
  const surface = normalizeBoardSurface(board ?? {});
  let liveAttachDriver = null;
  if (driver.supportsLiveAttach && surface.liveAttach) {
    const candidates = [
      surface.liveAttach.service,
      surface.platform,
      kind,
    ].filter(Boolean);
    for (const key of candidates) {
      const candidate = getLiveAttachDriver(key);
      if (candidate && (!candidate.canAttach || candidate.canAttach(board, surface.liveAttach))) {
        liveAttachDriver = candidate;
        break;
      }
    }
  }
  return {
    kind,
    driver,
    surface,
    liveAttachDriver,
    useLiveAttach: Boolean(liveAttachDriver),
  };
}

/**
 * 推导小程序画板右上角胶囊安全禁区矩形及与 `uiTree` 的碰撞告警详情。
 */
export function resolveMiniappCapsuleState(/** @type {any} */ board, /** @type {any} */ { viewport = null, device = undefined, service = null } = {}) {
  const surface = normalizeBoardSurface(board ?? {});
  if (surface.kind !== 'miniapp') {
    return { enabled: false, rect: null, collisions: [], hasCollision: false, collisionCount: 0, viewport: null };
  }
  const runtime = resolveBoardRuntimeContext({ service, board, device });
  const effectiveViewport = {
    w: Number.isFinite(viewport?.w ?? viewport?.width) ? Number(viewport.w ?? viewport.width) : runtime.viewport.w,
    h: Number.isFinite(viewport?.h ?? viewport?.height) ? Number(viewport.h ?? viewport.height) : runtime.viewport.h,
    designWidth: Number.isFinite(viewport?.designWidth) ? Number(viewport.designWidth) : (surface.designWidth ?? 750),
    ...(Number.isFinite(viewport?.safeAreaTop ?? runtime.safeArea?.top)
      ? { safeAreaTop: Number(viewport?.safeAreaTop ?? runtime.safeArea?.top) }
      : {}),
  };
  const capConfig = board?.source?.capsuleSafeArea ?? surface.capsuleSafeArea;
  if (capConfig?.enabled === false) {
    return { enabled: false, rect: null, collisions: [], hasCollision: false, collisionCount: 0, viewport: effectiveViewport };
  }
  const rect = resolveCapsuleRect(capConfig, effectiveViewport);
  if (!rect) {
    return { enabled: false, rect: null, collisions: [], hasCollision: false, collisionCount: 0, viewport: effectiveViewport };
  }
  const collisions = surface.uiTree
    ? detectCapsuleCollisions(surface.uiTree, capConfig, { viewport: effectiveViewport })
    : [];
  return {
    enabled: true,
    rect,
    collisions,
    hasCollision: collisions.length > 0,
    collisionCount: collisions.length,
    viewport: effectiveViewport,
  };
}
