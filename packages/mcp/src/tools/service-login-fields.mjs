// @ts-check
import { CORE_JWT_RE, CORE_KNOWN_TOKEN_RE, CORE_URL_USERINFO_RE } from '@miyoo/schema/redaction';
import { isValidLoggedInCookieName, isValidServiceLoginPath } from '@miyoo/schema/service-login';
import { isSensitiveKey, object } from './common.mjs';

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const SENSITIVE_VALUE_PATTERNS = [
  { label: 'Authorization/Bearer 凭证', re: /(?:^|[\s;])(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/i },
  { label: 'JWT 令牌', re: CORE_JWT_RE },
  { label: 'Cookie/Authorization/API-Key 头', re: /(?:^|[\s;])(?:cookie|set-cookie|authorization|x-api-key|api-key)\s*[:=]/i },
  { label: '敏感访问令牌', re: CORE_KNOWN_TOKEN_RE },
  { label: 'URL 内嵌账密', re: CORE_URL_USERINFO_RE },
];

/** @param {string} value */
export function hasSensitiveUrlQueryParam(value) {
  const re = /[?&]([A-Za-z0-9_.-]{1,64})=/g;
  let match;
  while ((match = re.exec(value)) !== null) {
    if (isSensitiveKey(match[1])) return true;
  }
  return false;
}

/** @param {unknown} value
 * @param {string} pointer */
export function scanForSensitiveData(value, pointer) {
  if (typeof value === 'string') {
    for (const rule of SENSITIVE_VALUE_PATTERNS) {
      if (rule.re.test(value)) {
        throw new Error(`禁止写入敏感凭证（${rule.label}）：${pointer}`);
      }
    }
    if (hasSensitiveUrlQueryParam(value)) {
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
 * 逐字段校验，避免 loggedInCookie 键名被通用 isSensitiveKey 误杀；同时严拦敏感查询参数与裸 JWT/Token 值。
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
    for (const rule of SENSITIVE_VALUE_PATTERNS) {
      if (rule.re.test(fields.loggedInCookie)) {
        throw new Error(`${fieldName} 仅填 Cookie 名称，禁止填写凭证值（检测到${rule.label}）`);
      }
    }
  }
}
