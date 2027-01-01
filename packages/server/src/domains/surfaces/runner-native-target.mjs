// @ts-check
import { normalizeNativePlatform, resolveProjectNativeApp } from '@miyoo/schema/surface-model';
import { sanitizeNativeParams, sanitizeOverrideRoute, sanitizeOverrideScheme } from './native-live-helpers.mjs';
import { isPlainObject } from '../kernel/runtime-utils.mjs';
import { DEVICE_ID_RE } from './surface-doctor-plans.mjs';

const ALLOWED_NATIVE_TARGET_KEYS = new Set(['platform', 'route', 'scheme', 'params', 'bundleId', 'appId', 'viewport', 'deviceId']);
const SAFE_BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const VIRTUAL_PLATFORM_SUFFIX_RE = /^__runner_(ios|android|harmony)__$/;

/** @param {number} status @param {string} code @param {string} message */
const bad = (status, code, message) => ({ status, body: { ok: false, code, message } });

/**
 * 校验并解析虚拟运行态容器（`__runner__`）传入的 `nativeTarget`，结合项目三层原生配置合成内存态虚拟 board。
 * @param {string} boardId
 * @param {any} rawTarget
 * @param {any} loaded
 */
export function resolveVirtualRunnerNativeBoard(boardId, rawTarget, loaded) {
  if (!isPlainObject(rawTarget)) {
    return { error: bad(400, 'INVALID_NATIVE_TARGET', '虚拟运行态容器必须提供 nativeTarget 对象') };
  }
  for (const key of Object.keys(rawTarget)) {
    if (!ALLOWED_NATIVE_TARGET_KEYS.has(key)) {
      return { error: bad(400, 'INVALID_NATIVE_TARGET', `nativeTarget 包含未允许字段: ${key}`) };
    }
  }
  const platform = normalizeNativePlatform(rawTarget.platform, '');
  if (!platform) {
    return { error: bad(400, 'INVALID_PLATFORM', 'nativeTarget.platform 必须为 ios、android 或 harmony') };
  }
  const suffixMatch = VIRTUAL_PLATFORM_SUFFIX_RE.exec(boardId);
  if (suffixMatch && suffixMatch[1] !== platform) {
    return { error: bad(400, 'PLATFORM_MISMATCH', `虚拟运行态标识 ${boardId} 与目标平台 ${platform} 不一致`) };
  }
  let route;
  if (rawTarget.route !== undefined && rawTarget.route !== null && rawTarget.route !== '') {
    const clean = sanitizeOverrideRoute(rawTarget.route);
    if (!clean) return { error: bad(400, 'INVALID_OVERRIDE_ROUTE', 'nativeTarget.route 格式非法或包含危险字符') };
    route = clean;
  }
  let scheme;
  if (rawTarget.scheme !== undefined && rawTarget.scheme !== null && rawTarget.scheme !== '') {
    const clean = sanitizeOverrideScheme(rawTarget.scheme);
    if (!clean) return { error: bad(400, 'INVALID_OVERRIDE_SCHEME', 'nativeTarget.scheme 格式非法或包含危险协议') };
    scheme = clean;
  }
  let params;
  if (rawTarget.params !== undefined && rawTarget.params !== null) {
    if (!isPlainObject(rawTarget.params)) return { error: bad(400, 'INVALID_PARAMS', 'nativeTarget.params 必须为 JSON 对象') };
    params = sanitizeNativeParams(rawTarget.params) ?? undefined;
  }
  let requestedBundleId = '';
  if (rawTarget.bundleId !== undefined && rawTarget.bundleId !== null && rawTarget.bundleId !== '') {
    if (typeof rawTarget.bundleId !== 'string' || !SAFE_BUNDLE_ID_RE.test(rawTarget.bundleId.trim())) {
      return { error: bad(400, 'INVALID_BUNDLE_ID', 'nativeTarget.bundleId 格式非法') };
    }
    requestedBundleId = rawTarget.bundleId.trim();
  }
  let requestedAppId = '';
  if (rawTarget.appId !== undefined && rawTarget.appId !== null && rawTarget.appId !== '') {
    if (typeof rawTarget.appId !== 'string' || !SAFE_BUNDLE_ID_RE.test(rawTarget.appId.trim())) {
      return { error: bad(400, 'INVALID_APP_ID', 'nativeTarget.appId 格式非法') };
    }
    requestedAppId = rawTarget.appId.trim();
  }
  let requestedDeviceId = '';
  if (rawTarget.deviceId !== undefined && rawTarget.deviceId !== null && rawTarget.deviceId !== '') {
    if (typeof rawTarget.deviceId !== 'string' || !DEVICE_ID_RE.test(rawTarget.deviceId.trim())) {
      return { error: bad(400, 'INVALID_DEVICE_ID', 'nativeTarget.deviceId 格式非法') };
    }
    requestedDeviceId = rawTarget.deviceId.trim();
  }
  let viewport;
  if (rawTarget.viewport !== undefined && rawTarget.viewport !== null) {
    const vp = rawTarget.viewport;
    if (!isPlainObject(vp) || !Number.isFinite(vp.w) || vp.w <= 0 || !Number.isFinite(vp.h) || vp.h <= 0) {
      return { error: bad(400, 'INVALID_VIEWPORT', 'nativeTarget.viewport 必须包含正数 w 与 h') };
    }
    viewport = { w: Math.round(vp.w), h: Math.round(vp.h) };
  }

  const projectApp = resolveProjectNativeApp({
    profile: loaded?.profileNativeApps ? { nativeApps: loaded.profileNativeApps } : null,
    canvas: loaded?.view ?? loaded?.canvas ?? null,
    platform,
  });
  if (!projectApp || (!projectApp.bundleId && !projectApp.appId && !projectApp.entryRoute && !projectApp.entryScheme)) {
    return { error: bad(403, 'NATIVE_APP_NOT_CONFIGURED', `当前项目未登记 ${platform} 原生应用配置`) };
  }
  const registeredIds = new Set([projectApp.bundleId, projectApp.appId].filter(Boolean));
  if (requestedBundleId && !registeredIds.has(requestedBundleId)) {
    return { error: bad(403, 'UNREGISTERED_BUNDLE_ID', '禁止拉起未在项目配置中登记的 bundleId') };
  }
  if (requestedAppId && !registeredIds.has(requestedAppId)) {
    return { error: bad(403, 'UNREGISTERED_APP_ID', '禁止拉起未在项目配置中登记的 appId') };
  }

  const effectiveBundleId = projectApp.bundleId || '';
  const effectiveAppId = projectApp.appId || '';
  const effectiveRoute = route || projectApp.entryRoute || '';
  const effectiveScheme = scheme || projectApp.entryScheme || '';
  const liveMode = platform === 'android' ? 'emulator' : (platform === 'harmony' ? 'previewer' : 'simulator');

  const effectiveDeviceId = requestedDeviceId || projectApp?.deviceId || '';
  const board = {
    id: boardId,
    title: `多端体验 (${platform})`,
    device: platform === 'android' ? 'pixel-8' : (platform === 'harmony' ? 'phone' : 'iphone-15-pro'),
    source: {
      kind: 'native-app',
      platform,
      ...(effectiveBundleId ? { bundleId: effectiveBundleId } : {}),
      ...(effectiveAppId ? { appId: effectiveAppId } : {}),
      ...(effectiveRoute ? { route: effectiveRoute } : {}),
      ...(effectiveScheme ? { scheme: effectiveScheme } : {}),
      liveAttach: {
        mode: liveMode,
        interactive: true,
        ...(effectiveDeviceId ? { deviceId: effectiveDeviceId } : {}),
        ...(projectApp?.launchArgs?.length ? { launchArgs: projectApp.launchArgs } : {}),
      },
    },
  };
  return { board, viewport, route, scheme, params };
}
