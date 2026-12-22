/**
 * 判断两个值序列化为 JSON 字符串后是否一致（保持原 `JSON.stringify(a) === JSON.stringify(b)` 语义）。
 */
export function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * 安全读取浏览器存储对象（无 `window` 或受限上下文时返回 `undefined`）。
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
 */
export function clamp(value, min, max) {
  return Math.max(min, Math.min(value, max));
}
