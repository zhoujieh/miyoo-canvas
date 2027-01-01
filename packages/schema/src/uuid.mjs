/**
 * 安全生成 RFC 4122 v4 UUID。
 * 在局域网明文 HTTP 等非安全上下文下，浏览器会隐藏 crypto.randomUUID；
 * 优先调用 crypto.randomUUID()，不可用时基于 crypto.getRandomValues() 生成标准 v4 UUID。
 */
export const PROJECT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** @param {unknown} value @returns {value is string} */
export function isValidProjectUuid(value) {
  return typeof value === 'string' && PROJECT_UUID_PATTERN.test(value.trim());
}

export function safeRandomUUID() {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') {
    return c.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof c?.getRandomValues === 'function') {
    c.getRandomValues(bytes);
  } else {
    throw new Error('当前环境缺少安全随机数接口（crypto.randomUUID / crypto.getRandomValues）');
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  let hex = '';
  for (let i = 0; i < 16; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
