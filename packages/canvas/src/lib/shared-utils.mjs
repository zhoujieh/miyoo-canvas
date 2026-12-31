// @ts-check
/**
 * 判断两个值序列化为 JSON 字符串后是否一致（保持原 `JSON.stringify(a) === JSON.stringify(b)` 语义）。
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * 安全读取浏览器存储对象（无 `window` 或受限上下文时返回 `undefined`）。
 * @param {'local' | 'session'} [kind]
 * @returns {Storage | undefined}
 */
export function getSafeStorage(kind = 'local') {
  if (typeof window === 'undefined') return undefined;
  try {
    return kind === 'session' ? window.sessionStorage : window.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * 将数值夹紧到 `[min, max]` 闭区间。
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function clamp(value, min, max) {
  return Math.max(min, Math.min(value, max));
}

/**
 * 将数值夹紧到 `[0, 1]` 闭区间；非有限值返回 `fallback`。
 * 可选 `coerce`（是否先经 `Number()` 转换，默认 `false`）与 `precision`（小数位四舍五入）。
 * @param {unknown} value
 * @param {number} [fallback]
 * @param {{ coerce?: boolean, precision?: number | null }} [options]
 * @returns {number}
 */
export function clamp01(value, fallback = 0.5, { coerce = false, precision = null } = {}) {
  const num = coerce ? Number(value) : (typeof value === 'number' ? value : NaN);
  if (!Number.isFinite(num)) return fallback;
  const clamped = clamp(num, 0, 1);
  if (precision === null) return clamped;
  const scale = 10 ** precision;
  return Math.round(clamped * scale) / scale;
}
