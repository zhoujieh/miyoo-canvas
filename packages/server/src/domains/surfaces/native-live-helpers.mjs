// @ts-check
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import {
  MAX_NATIVE_PARAM_KEYS,
  MAX_NATIVE_PARAM_VALUE_LENGTH,
  isForbiddenPrototypeKey,
  isValidNativePresentation,
  isValidNativeRoute,
  isValidNativeScheme,
} from '@miyoo/schema/container';
import { buildToolExecEnv } from './surface-capture.mjs';

const execFileAsync = promisify(execFile);

export const FRAME_TIMEOUT_MS = 12_000;
export const INPUT_TIMEOUT_MS = 20_000;
export const TREE_TIMEOUT_MS = 25_000;
export const LAUNCH_TIMEOUT_MS = 35_000;
export const IOS_LAUNCH_RETRIES = 3;
export const IOS_LAUNCH_BACKOFF_MS = 1200;
export const IOS_FRESH_BOOT_LAUNCH_RETRIES = 4;
export const IOS_FRESH_BOOT_LAUNCH_BACKOFF_MS = 2000;
export const IOS_POST_LAUNCH_SETTLE_MS = 350;
export const IOS_LAUNCH_READY_MAX_WAIT_MS = 6000;
export const IOS_LAUNCH_READY_POLL_MS = 200;
export const IOS_MIN_READY_JPEG_BYTES = 28 * 1024;
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const DEFAULT_IDLE_HIBERNATE_MS = 300_000;
export const FRAME_COALESCE_TTL_MS = 70;
export const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const BUNDLE_OR_APP_ID_RE = /^[A-Za-z0-9._-]{2,128}$/;
export const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s]+$/;
export const ANDROID_ACTIVITY_RE = /^[A-Za-z0-9._$/]+$/;
export const HARMONY_ABILITY_RE = /^[A-Za-z0-9._]+$/;
export const ASCII_PRINTABLE_RE = /^[\x20-\x7E]+$/;

const buildToolExecEnvDynamic = /** @type {(env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv} */ (buildToolExecEnv);

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {Record<string, any>} [options]
 */
function defaultExecFile(cmd, args, options = {}) {
  return execFileAsync(cmd, args, {
    timeout: FRAME_TIMEOUT_MS,
    maxBuffer: MAX_FRAME_BYTES + 1024 * 1024,
    windowsHide: true,
    ...options,
    env: buildToolExecEnvDynamic(options.env ?? process.env),
  });
}

/**
 * @param {any} execFileImpl
 * @param {string} cmd
 * @param {string[]} args
 * @param {Record<string, any>} [options]
 * @returns {Promise<{ stdout: any, stderr?: any }>}
 */
export function runCmd(execFileImpl, cmd, args, options = {}) {
  const fn = execFileImpl ?? defaultExecFile;
  return fn(cmd, args, { timeout: FRAME_TIMEOUT_MS, maxBuffer: MAX_FRAME_BYTES + 1024 * 1024, ...options });
}

/**
 * @param {any} spawnImpl
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} text
 * @returns {Promise<void>}
 */
export function pipeStdin(spawnImpl, cmd, args, text) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(cmd, args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      env: buildToolExecEnvDynamic(process.env),
      windowsHide: true,
    });
    let stderr = '';
    child.stderr?.on?.('data', (/** @type {Buffer | string} */ chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (/** @type {number | null} */ code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited with ${code}: ${stderr.trim()}`));
    });
    child.stdin.end(Buffer.from(text, 'utf8'));
  });
}

/**
 * @param {unknown} value
 * @param {number} [fallback]
 */
export function clamp01(value, fallback = 0.5) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(1, num));
}

/**
 * @param {unknown} raw
 * @returns {string[]}
 */
export function sanitizeLaunchArgs(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(item => typeof item === 'string' && item.trim() && !/[\r\n\0]/.test(item))
    .slice(0, 16);
}

const REMOTE_SHELL_UNSAFE_RE = /[;|<>`$(){}\\\s\p{Cc}"']/u;
const REMOTE_SHELL_NEEDS_QUOTE_RE = /[&?=*#~!]/;
const SAFE_EXTRA_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * 清洗并校验动态覆盖的原生路由（严禁控制字符、命令行选项注入与 shell 元字符）。
 * @param {unknown} raw
 * @returns {string | null}
 */
export function sanitizeOverrideRoute(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !isValidNativeRoute(trimmed)) return null;
  if (REMOTE_SHELL_UNSAFE_RE.test(trimmed) || trimmed.includes('&')) return null;
  return trimmed;
}

/**
 * 清洗并校验动态覆盖的 Deep Link Scheme（允许 query 中的 `&` / `?` / `=`，禁危险协议与命令注入字符）。
 * @param {unknown} raw
 * @returns {string | null}
 */
export function sanitizeOverrideScheme(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !isValidNativeScheme(trimmed)) return null;
  if (REMOTE_SHELL_UNSAFE_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * 清洗动态透传参数对象（防原型污染、限键数与值类型/长度、禁控制字符）。
 * @param {unknown} raw
 * @returns {Record<string, string | number | boolean> | null}
 */
export function sanitizeNativeParams(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  /** @type {Record<string, string | number | boolean>} */
  const out = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= MAX_NATIVE_PARAM_KEYS) break;
    if (!key || isForbiddenPrototypeKey(key) || !SAFE_EXTRA_KEY_RE.test(key)) continue;
    if (typeof value === 'string') {
      if (/[\r\n\0]/.test(value)) continue;
      out[key] = value.slice(0, MAX_NATIVE_PARAM_VALUE_LENGTH);
    } else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') {
      out[key] = value;
    } else {
      continue;
    }
    count += 1;
  }
  return count > 0 ? out : null;
}

/**
 * 安全拼接查询参数到 Deep Link Scheme（保留原始 scheme 大小写，键值一律 encodeURIComponent）。
 * @param {string} scheme
 * @param {Record<string, unknown> | null | undefined} params
 */
export function appendQueryParamsToScheme(scheme, params) {
  if (!scheme || !params || typeof params !== 'object') return scheme;
  const entries = Object.entries(params);
  if (!entries.length) return scheme;
  const hashIdx = scheme.indexOf('#');
  const hashPart = hashIdx >= 0 ? scheme.slice(hashIdx) : '';
  const withoutHash = hashIdx >= 0 ? scheme.slice(0, hashIdx) : scheme;
  const qIdx = withoutHash.indexOf('?');
  const base = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const query = new URLSearchParams(qIdx >= 0 ? withoutHash.slice(qIdx + 1) : '');
  for (const [key, val] of entries) query.set(key, String(val));
  const qs = query.toString();
  return `${base}${qs ? `?${qs}` : ''}${hashPart}`;
}

/**
 * 仅在包含 `&`/`?`/`=` 等远程 shell 特殊字符时做单引号安全包裹（用于 `adb shell am start` 等）。
 * @param {unknown} arg
 */
export function quoteForRemoteShell(arg) {
  const str = String(arg ?? '');
  if (!REMOTE_SHELL_NEEDS_QUOTE_RE.test(str) && !REMOTE_SHELL_UNSAFE_RE.test(str)) return str;
  return `'${str.replaceAll("'", "'\\''")}'`;
}

/**
 * 结合画板静态 source 与动态附着覆盖参数，生成安全清洗后的目标路由/Scheme/展示形态。
 * @param {{ source?: Record<string, any>, overrideRoute?: unknown, overrideScheme?: unknown, params?: unknown }} [input]
 */
export function buildDynamicLaunchTarget({ source = {}, overrideRoute, overrideScheme, params } = {}) {
  const safeRoute = overrideRoute !== undefined ? sanitizeOverrideRoute(overrideRoute) : null;
  const safeScheme = overrideScheme !== undefined ? sanitizeOverrideScheme(overrideScheme) : null;
  const safeParams = params !== undefined ? sanitizeNativeParams(params) : null;
  const baseRoute = typeof source?.route === 'string' ? source.route.trim() : '';
  const baseScheme = typeof source?.scheme === 'string' ? source.scheme.trim() : '';
  const route = safeRoute || baseRoute;
  const rawScheme = safeScheme || baseScheme;
  const scheme = rawScheme && safeParams ? appendQueryParamsToScheme(rawScheme, safeParams) : rawScheme;
  const presentation = isValidNativePresentation(source?.presentation) ? source.presentation : null;
  return {
    route, scheme, params: safeParams, presentation,
    hasDynamicOverride: Boolean(safeRoute || safeScheme || safeParams),
  };
}

/** @param {Buffer} buffer */
export const computeFrameEtag = buffer => createHash('sha1').update(buffer).digest('hex').slice(0, 16);
/** @param {number} ms */
export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 轻量判断实时帧是否仍为冷启动纯黑/极简过渡帧（零外部依赖）。
 * 实测 604x1312 纯黑+状态栏 JPEG 通常 < 18KB，真实有 UI 页面通常 > 30KB；
 * 仅对 JPEG 启用字节阈值判定，非 JPEG 默认视为非空白以避免误判。
 * @param {Buffer} buffer
 * @param {string} [mime]
 */
export function isMostlyBlankLiveFrame(buffer, mime = 'image/jpeg') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return true;
  if (typeof mime === 'string' && mime.toLowerCase().includes('jpeg')) {
    return buffer.length < IOS_MIN_READY_JPEG_BYTES;
  }
  return false;
}

/**
 * @param {string} message
 * @param {any[]} [manualGuides]
 * @param {Record<string, any>} [extra]
 */
export const makeDeviceError = (message, manualGuides = [], extra = {}) => Object.assign(new Error(message), {
  code: extra.code ?? 'DEVICE_UNAVAILABLE',
  status: extra.status ?? 503,
  manualGuides,
});

/** @param {string} platform */
export const createIdlePlatformState = platform => ({
  platform, phase: 'idle', message: '', deviceId: '', deviceName: '', bundleId: '', error: '', updatedAt: 0,
});

/** @param {string} boardId */
export function makeNotAttachedError(boardId) {
  return Object.assign(new Error(`画板 ${boardId} 尚未附着到共享模拟器`), { code: 'SESSION_NOT_ATTACHED', status: 404 });
}
