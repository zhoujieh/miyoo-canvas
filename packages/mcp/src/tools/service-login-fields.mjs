// @ts-check
import {
  findSensitiveLoginValueLabel,
  hasSensitiveLoginPathParam,
  isValidLoggedInCookieName,
  isValidServiceLoginPath,
} from '@miyoo/schema/service-login';
import { isSensitiveKey, object } from './common.mjs';

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** @param {unknown} value
 * @param {string} pointer */
export function scanForSensitiveData(value, pointer) {
  if (typeof value === 'string') {
    const label = findSensitiveLoginValueLabel(value);
    if (label) {
      throw new Error(`禁止写入敏感凭证（${label}）：${pointer}`);
    }
    if (hasSensitiveLoginPathParam(value)) {
      throw new Error(`禁止写入敏感凭证（URL 敏感查询参数）：${pointer}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      scanForSensitiveData(value[i], `${pointer}[${i}]`);
    }
    return;
  }
  if (object(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (PROTOTYPE_KEYS.has(key)) {
        throw new Error(`禁止使用原型链保留字段：${pointer}.${key}`);
      }
      if (isSensitiveKey(key)) {
        throw new Error(`禁止写入敏感凭证字段：${pointer}.${key}`);
      }
      scanForSensitiveData(entry, `${pointer}.${key}`);
    }
  }
}

/**
 * 校验服务登录配置字段（loginPath / loggedInCookie），供 miyoo_configure_service 与 miyoo_init_project 共用。
 * 逐字段校验，避免 loggedInCookie 键名被通用 isSensitiveKey 误杀；同时严拦敏感查询/片段参数与裸 JWT/Token 值。
 * @param {Record<string, any>} fields
 * @param {string} [pointerPrefix]
 */
export function validateServiceLoginFields(fields, pointerPrefix = '') {
  if (!object(fields)) return;
  const prefix = pointerPrefix ? `${pointerPrefix}.` : '';
  if (Object.hasOwn(fields, 'loginPath') && fields.loginPath !== undefined && fields.loginPath !== null) {
    const fieldName = `${prefix}loginPath`;
    if (typeof fields.loginPath !== 'string' || !isValidServiceLoginPath(fields.loginPath)) {
      throw new Error(`${fieldName} 必须是 / 开头的站内相对路径（禁协议头、//、反斜杠与空白，最长 512 字符）`);
    }
    scanForSensitiveData(fields.loginPath, fieldName);
  }
  if (Object.hasOwn(fields, 'loggedInCookie') && fields.loggedInCookie !== undefined && fields.loggedInCookie !== null) {
    const fieldName = `${prefix}loggedInCookie`;
    if (typeof fields.loggedInCookie !== 'string' || !isValidLoggedInCookieName(fields.loggedInCookie)) {
      throw new Error(`${fieldName} 必须是合法 Cookie 名称（最长 128 字符，禁用 miyoo_* 保留前缀）`);
    }
    const label = findSensitiveLoginValueLabel(fields.loggedInCookie);
    if (label) {
      throw new Error(`${fieldName} 仅填 Cookie 名称，禁止填写凭证值（检测到${label}）`);
    }
  }
}

const FAST_TRACK_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** @param {unknown} raw */
function isLoopbackHttpOriginWithPort(raw) {
  if (typeof raw !== 'string') return false;
  const parsed = URL.parse(raw);
  if (!parsed || parsed.protocol !== 'http:') return false;
  if (!FAST_TRACK_LOOPBACK_HOSTS.has(parsed.hostname)) return false;
  if (!parsed.port) return false;
  const port = Number(parsed.port);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * 纯新增本机回环 HTTP 服务（带显式端口、无 container、未显式传入 diffHash）允许单步 confirm: true 落盘。
 * @param {Record<string, any>} args
 * @param {string} action
 */
export function canFastTrackCreateLoopbackService(args, action) {
  if (action !== 'create') return false;
  if (args.diffHash !== undefined) return false;
  if (args.container !== undefined && args.container !== null) return false;
  if (!isLoopbackHttpOriginWithPort(args.origin)) return false;
  if (args.aliases !== undefined && args.aliases !== null) {
    if (!Array.isArray(args.aliases)) return false;
    if (!args.aliases.every(isLoopbackHttpOriginWithPort)) return false;
  }
  return true;
}
