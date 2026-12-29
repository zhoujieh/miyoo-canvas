// @ts-check
import { validateSafeAreaAdapt } from '@miyoo/schema/container';
import { object } from './common.mjs';

const contextWhitelist = ['host', 'safeArea', 'safeAreaMode', 'safeAreaAdapt', 'clientType', 'version', 'orientation', 'statusBarColor', 'navigation', 'tabBar'];
const safeAreaFields = ['top', 'right', 'bottom', 'left'];
const statusBarColorPattern = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/**
 * @param {any} existing
 * @param {any} patchContext
 * @returns {Record<string, any> | null}
 */
export function normalizeContextPatch(existing, patchContext) {
  if (patchContext === null) return null;
  if (!object(patchContext)) throw new Error('工具参数无效：context');
  for (const key of Object.keys(patchContext)) {
    if (!contextWhitelist.includes(key) && !key.startsWith('x-')) {
      throw new Error('context 包含不支持的字段：' + key);
    }
  }
  for (const key of ['host', 'clientType', 'version']) {
    if (Object.hasOwn(patchContext, key) && patchContext[key] !== null && typeof patchContext[key] !== 'string') {
      throw new Error('context.' + key + ' 必须是字符串或 null');
    }
  }
  if (Object.hasOwn(patchContext, 'orientation') && patchContext.orientation !== null &&
      !['portrait', 'landscape'].includes(patchContext.orientation)) {
    throw new Error('context.orientation 必须是 portrait、landscape 或 null');
  }
  if (Object.hasOwn(patchContext, 'navigation') && patchContext.navigation !== null &&
      !['stack', 'single'].includes(patchContext.navigation)) {
    throw new Error('context.navigation 必须是 stack、single 或 null');
  }
  if (Object.hasOwn(patchContext, 'safeAreaMode') && patchContext.safeAreaMode !== null &&
      !['auto', 'inset', 'cover'].includes(patchContext.safeAreaMode)) {
    throw new Error('context.safeAreaMode 必须是 auto、inset、cover 或 null');
  }
  if (Object.hasOwn(patchContext, 'safeAreaAdapt') && patchContext.safeAreaAdapt !== null) {
    const checked = validateSafeAreaAdapt(patchContext.safeAreaAdapt, 'context.safeAreaAdapt');
    if (!checked.ok) {
      throw new Error(checked.issues[0].message);
    }
  }
  if (Object.hasOwn(patchContext, 'statusBarColor') && patchContext.statusBarColor !== null &&
      (typeof patchContext.statusBarColor !== 'string' || !statusBarColorPattern.test(patchContext.statusBarColor))) {
    throw new Error('context.statusBarColor 必须是 #RGB、#RRGGBB 或 null');
  }
  if (Object.hasOwn(patchContext, 'safeArea') && patchContext.safeArea !== null) {
    if (!object(patchContext.safeArea)) throw new Error('context.safeArea 必须是对象或 null');
    for (const [edge, value] of Object.entries(patchContext.safeArea)) {
      if (!safeAreaFields.includes(edge)) throw new Error('context.safeArea 包含不支持的字段：' + edge);
      if (value !== null && !(Number.isFinite(value) && value >= 0)) {
        throw new Error('context.safeArea.' + edge + ' 必须是非负数或 null');
      }
    }
  }
  if (Object.hasOwn(patchContext, 'tabBar') && patchContext.tabBar !== null) {
    const tabBar = patchContext.tabBar;
    if (!object(tabBar)) throw new Error('context.tabBar 必须是对象或 null');
    for (const key of Object.keys(tabBar)) {
      if (!['items', 'active'].includes(key) && !key.startsWith('x-')) {
        throw new Error('context.tabBar 包含不支持的字段：' + key);
      }
    }
    if (!Array.isArray(tabBar.items) || tabBar.items.length < 2 || tabBar.items.length > 5) {
      throw new Error('context.tabBar.items 必须包含 2 到 5 项');
    }
    if (Object.hasOwn(tabBar, 'active') && typeof tabBar.active !== 'string') {
      throw new Error('context.tabBar.active 必须是字符串');
    }
    for (const [index, entry] of tabBar.items.entries()) {
      if (!object(entry)) throw new Error(`context.tabBar.items[${index}] 必须是对象`);
      for (const key of Object.keys(entry)) {
        if (!['id', 'label', 'icon', 'path'].includes(key) && !key.startsWith('x-')) {
          throw new Error(`context.tabBar.items[${index}] 包含不支持的字段：` + key);
        }
      }
      for (const field of ['id', 'label', 'icon']) {
        if (typeof entry[field] !== 'string' || !entry[field].length) {
          throw new Error(`context.tabBar.items[${index}].${field} 必须是非空字符串`);
        }
      }
      if (Object.hasOwn(entry, 'path') && typeof entry.path !== 'string') {
        throw new Error(`context.tabBar.items[${index}].path 必须是字符串`);
      }
    }
  }
  const next = object(existing) ? { ...existing } : {};
  for (const [key, value] of Object.entries(patchContext)) {
    if (key === 'safeArea') {
      if (value === null) {
        delete next.safeArea;
      } else {
        const merged = object(next.safeArea) ? { ...next.safeArea } : {};
        for (const [edge, edgeVal] of Object.entries(value)) {
          if (edgeVal === null) delete merged[edge];
          else merged[edge] = edgeVal;
        }
        if (Object.keys(merged).length) next.safeArea = merged;
        else delete next.safeArea;
      }
    } else if (value === null) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  return Object.keys(next).length ? next : null;
}
