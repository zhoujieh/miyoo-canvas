// @ts-check
import { validateSafeAreaAdapt } from './safe-area-adapt.mjs';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTEXT_WHITELIST = new Set([
  'host',
  'safeArea',
  'safeAreaMode',
  'safeAreaAdapt',
  'clientType',
  'version',
  'orientation',
  'statusBarColor',
  'navigation',
  'tabBar',
]);
const SAFE_AREA_EDGES = new Set(['top', 'right', 'bottom', 'left']);
const STATUS_BAR_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const UNSAFE_URL_CHARS_RE = /[\s\p{Cc}\\]/u;

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {URL | null}
 */
function parseSafeHttpUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || UNSAFE_URL_CHARS_RE.test(value)) {
    return null;
  }
  const parsed = URL.parse(value);
  return parsed && !parsed.username && !parsed.password ? parsed : null;
}

/**
 * @param {Record<string, any>} tabBar
 * @param {Record<string, any> | undefined} prevTabBar
 * @returns {Record<string, any> | undefined}
 */
function mergeAndValidateTabBar(tabBar, prevTabBar) {
  for (const key of Object.keys(tabBar)) {
    if (FORBIDDEN_KEYS.has(key) || (!['items', 'active'].includes(key) && !key.startsWith('x-'))) {
      throw new Error('context.tabBar 包含不支持的字段：' + key);
    }
  }
  const base = isPlainObject(prevTabBar) ? { ...prevTabBar } : {};
  for (const bad of FORBIDDEN_KEYS) delete base[bad];
  for (const [key, val] of Object.entries(tabBar)) {
    if (val === undefined) continue;
    if (val === null) delete base[key];
    else base[key] = val;
  }
  if (!Array.isArray(base.items) || base.items.length < 2 || base.items.length > 5) {
    throw new Error('context.tabBar.items 必须包含 2 到 5 项');
  }
  if (Object.hasOwn(base, 'active') && typeof base.active !== 'string') {
    throw new Error('context.tabBar.active 必须是字符串');
  }
  base.items = base.items.map((/** @type {any} */ entry, /** @type {number} */ index) => {
    if (!isPlainObject(entry)) throw new Error(`context.tabBar.items[${index}] 必须是对象`);
    /** @type {Record<string, any>} */
    const cleanEntry = {};
    for (const [key, val] of Object.entries(entry)) {
      if (FORBIDDEN_KEYS.has(key) || (!['id', 'label', 'icon', 'path'].includes(key) && !key.startsWith('x-'))) {
        throw new Error(`context.tabBar.items[${index}] 包含不支持的字段：` + key);
      }
      if (val !== undefined) cleanEntry[key] = val;
    }
    for (const field of ['id', 'label', 'icon']) {
      if (typeof cleanEntry[field] !== 'string' || !cleanEntry[field].length) {
        throw new Error(`context.tabBar.items[${index}].${field} 必须是非空字符串`);
      }
    }
    if (Object.hasOwn(cleanEntry, 'path') && typeof cleanEntry.path !== 'string') {
      throw new Error(`context.tabBar.items[${index}].path 必须是字符串`);
    }
    return cleanEntry;
  });
  return base;
}

/**
 * @param {Record<string, any>} patchContext
 */
function validateContextPatchFields(patchContext) {
  for (const key of Object.keys(patchContext)) {
    if (FORBIDDEN_KEYS.has(key) || (!CONTEXT_WHITELIST.has(key) && !key.startsWith('x-'))) {
      throw new Error('context 包含不支持的字段：' + key);
    }
  }
  for (const key of ['host', 'clientType', 'version']) {
    if (Object.hasOwn(patchContext, key) && patchContext[key] !== null && patchContext[key] !== undefined && typeof patchContext[key] !== 'string') {
      throw new Error('context.' + key + ' 必须是字符串或 null');
    }
  }
  if (Object.hasOwn(patchContext, 'orientation') && patchContext.orientation !== null && patchContext.orientation !== undefined
      && !['portrait', 'landscape'].includes(patchContext.orientation)) {
    throw new Error('context.orientation 必须是 portrait、landscape 或 null');
  }
  if (Object.hasOwn(patchContext, 'navigation') && patchContext.navigation !== null && patchContext.navigation !== undefined
      && !['stack', 'single'].includes(patchContext.navigation)) {
    throw new Error('context.navigation 必须是 stack、single 或 null');
  }
  if (Object.hasOwn(patchContext, 'safeAreaMode') && patchContext.safeAreaMode !== null && patchContext.safeAreaMode !== undefined
      && !['auto', 'inset', 'cover'].includes(patchContext.safeAreaMode)) {
    throw new Error('context.safeAreaMode 必须是 auto、inset、cover 或 null');
  }
  if (Object.hasOwn(patchContext, 'safeAreaAdapt') && patchContext.safeAreaAdapt !== null && patchContext.safeAreaAdapt !== undefined) {
    const checked = validateSafeAreaAdapt(patchContext.safeAreaAdapt, 'context.safeAreaAdapt');
    if (!checked.ok) throw new Error(checked.issues[0].message);
  }
  if (Object.hasOwn(patchContext, 'statusBarColor') && patchContext.statusBarColor !== null && patchContext.statusBarColor !== undefined
      && (typeof patchContext.statusBarColor !== 'string' || !STATUS_BAR_COLOR_RE.test(patchContext.statusBarColor))) {
    throw new Error('context.statusBarColor 必须是 #RGB、#RRGGBB 或 null');
  }
  if (Object.hasOwn(patchContext, 'safeArea') && patchContext.safeArea !== null && patchContext.safeArea !== undefined) {
    if (!isPlainObject(patchContext.safeArea)) throw new Error('context.safeArea 必须是对象或 null');
    for (const [edge, value] of Object.entries(patchContext.safeArea)) {
      if (FORBIDDEN_KEYS.has(edge) || !SAFE_AREA_EDGES.has(edge)) {
        throw new Error('context.safeArea 包含不支持的字段：' + edge);
      }
      if (value !== null && value !== undefined && !(typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
        throw new Error('context.safeArea.' + edge + ' 必须是非负数或 null');
      }
    }
  }
}

/**
 * 增量合并画板 context 补丁：
 * - 传入 null（或子字段删空）时返回 undefined，供上层直接移除 context 键，绝不留下 context: null
 * - 传入局部对象时与 prevContext 增量合并，支持子字段置 null 删除并完整保留未触碰的 tabBar / host 等字段
 * @param {Record<string, any> | null | undefined} prevContext
 * @param {Record<string, any> | null | undefined} contextPatch
 * @returns {Record<string, any> | undefined}
 */
export function mergeBoardContextPatch(prevContext, contextPatch) {
  if (contextPatch === null) return undefined;
  /** @type {Record<string, any>} */
  const next = {};
  if (isPlainObject(prevContext)) {
    for (const [key, val] of Object.entries(prevContext)) {
      if (!FORBIDDEN_KEYS.has(key) && val !== null && val !== undefined) {
        next[key] = val;
      }
    }
  }
  if (contextPatch === undefined) {
    return Object.keys(next).length > 0 ? next : undefined;
  }
  if (!isPlainObject(contextPatch)) {
    throw new Error('工具参数无效：context');
  }
  validateContextPatchFields(contextPatch);

  for (const [key, value] of Object.entries(contextPatch)) {
    if (value === undefined) continue;
    if (key === 'safeArea') {
      if (value === null) {
        delete next.safeArea;
      } else {
        /** @type {Record<string, any>} */
        const mergedSafeArea = {};
        if (isPlainObject(next.safeArea)) {
          for (const [edge, prevVal] of Object.entries(next.safeArea)) {
            if (!FORBIDDEN_KEYS.has(edge) && prevVal !== null && prevVal !== undefined) {
              mergedSafeArea[edge] = prevVal;
            }
          }
        }
        for (const [edge, edgeVal] of Object.entries(value)) {
          if (edgeVal === undefined) continue;
          if (edgeVal === null) delete mergedSafeArea[edge];
          else mergedSafeArea[edge] = edgeVal;
        }
        if (Object.keys(mergedSafeArea).length > 0) next.safeArea = mergedSafeArea;
        else delete next.safeArea;
      }
    } else if (key === 'tabBar') {
      if (value === null) {
        delete next.tabBar;
      } else if (!isPlainObject(value)) {
        throw new Error('context.tabBar 必须是对象或 null');
      } else {
        const mergedTabBar = mergeAndValidateTabBar(value, isPlainObject(next.tabBar) ? next.tabBar : undefined);
        if (mergedTabBar) next.tabBar = mergedTabBar;
        else delete next.tabBar;
      }
    } else if (value === null) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }

  return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * @param {any} servicesInput
 * @returns {any[]}
 */
function extractServiceList(servicesInput) {
  if (Array.isArray(servicesInput)) return servicesInput;
  if (servicesInput instanceof Map) return [...servicesInput.values()];
  if (isPlainObject(servicesInput) && Array.isArray(servicesInput.services)) return servicesInput.services;
  return [];
}

/**
 * 当画板 source.url 命中已登记代理服务（origin 或 aliases）时，自动规整为 { service, path }（保留查询串与 hash）
 * @template T
 * @param {T} source
 * @param {any[] | Map<string, any> | { services?: any[] } | null | undefined} services
 * @returns {T | Record<string, any>}
 */
export function normalizeBoardSourceWithServices(source, services) {
  if (!isPlainObject(source)) return source;
  const kind = source.kind;
  if (kind !== undefined && kind !== 'url' && kind !== 'miniapp') return source;
  if (source.url === undefined || source.service !== undefined || source.path !== undefined) {
    return source;
  }
  const parsedUrl = parseSafeHttpUrl(source.url);
  if (!parsedUrl) return source;

  const list = extractServiceList(services);
  let matchedService = null;
  for (const service of list) {
    if (!isPlainObject(service) || typeof service.id !== 'string' || !service.id || service.proxy === false) {
      continue;
    }
    const candidates = [service.origin, ...(Array.isArray(service.aliases) ? service.aliases : [])];
    for (const candidate of candidates) {
      const parsedCandidate = parseSafeHttpUrl(candidate);
      if (parsedCandidate && parsedCandidate.origin === parsedUrl.origin) {
        matchedService = service;
        break;
      }
    }
    if (matchedService) break;
  }
  if (!matchedService) return source;

  const normalizedPath = `${parsedUrl.pathname || '/'}${parsedUrl.search}${parsedUrl.hash}`;
  if (kind === 'miniapp') {
    /** @type {Record<string, any>} */
    const nextMiniapp = {};
    for (const [key, val] of Object.entries(source)) {
      if (!FORBIDDEN_KEYS.has(key) && key !== 'url') nextMiniapp[key] = val;
    }
    nextMiniapp.service = matchedService.id;
    nextMiniapp.path = normalizedPath;
    return nextMiniapp;
  }

  /** @type {Record<string, any>} */
  const extensionFields = {};
  for (const [key, val] of Object.entries(source)) {
    if (key.startsWith('x-') && !FORBIDDEN_KEYS.has(key)) extensionFields[key] = val;
  }
  return {
    ...extensionFields,
    kind: 'url',
    service: matchedService.id,
    path: normalizedPath,
  };
}
