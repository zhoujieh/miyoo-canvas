// @ts-check

export const RECONNECT_BACKOFF_MS = Object.freeze([400, 1200, 2500]);
export const NON_RECOVERABLE_ERROR_CODES = new Set(['CHROME_NOT_FOUND']);

const FRAME_HEADER_JPEG = 0x01;
const FRAME_HEADER_PNG = 0x02;

/**
 * 解析二进制图像帧（首字节 0x01=jpeg、0x02=png，其余为原始图片字节）。
 * @param {ArrayBuffer | Uint8Array | Blob} raw
 * @returns {{ mime: string, bytes: Uint8Array } | Promise<{ mime: string, bytes: Uint8Array } | null> | null}
 */
export function parseBinaryImageFrame(raw) {
  if (typeof Blob !== 'undefined' && raw instanceof Blob) {
    return raw.arrayBuffer().then(buf => parseBinaryImageFrame(buf));
  }
  let view;
  if (raw instanceof ArrayBuffer) {
    view = new Uint8Array(raw);
  } else if (raw instanceof Uint8Array) {
    view = raw;
  } else {
    return null;
  }
  if (view.byteLength < 2) return null;
  const header = view[0];
  const mime = header === FRAME_HEADER_PNG
    ? 'image/png'
    : (header === FRAME_HEADER_JPEG ? 'image/jpeg' : '');
  if (!mime) return null;
  return {
    mime,
    bytes: view.subarray(1),
  };
}

/**
 * 将 base64 字符串解码为 Uint8Array（纯浏览器 Web API，兼容 Node 22+ 与浏览器）。
 * @param {string} base64
 * @returns {Uint8Array}
 */
export function decodeBase64ToBytes(base64) {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * 将 Uint8Array 编码为 base64 字符串（供无 createImageBitmap 环境的 Image 回退使用）。
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function encodeBytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
