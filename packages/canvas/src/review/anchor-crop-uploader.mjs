// @ts-check
import { safeRandomUUID } from '@miyoo/schema/uuid';
import { projectUrl, withPageTokenHeaders } from '../lib/project-path.mjs';
import { buildAnnotationMediaPath } from './voice-api.mjs';

const WEBP_DATA_URL_PREFIX = 'data:image/webp;base64,';
const MAX_CROP_BYTES = 16 * 1024;

/**
 * 将桥端采集的 `data:image/webp;base64,...` 裁剪小图解码为二进制字节，供上传至 `/api/annotations/media`。
 */
export function decodeCropDataUrlToBytes(/** @type {any} */ dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(WEBP_DATA_URL_PREFIX)) return null;
  const b64 = dataUrl.slice(WEBP_DATA_URL_PREFIX.length);
  if (!b64) return null;
  try {
    if (typeof (/** @type {any} */ (globalThis).Buffer) !== 'undefined') {
      const buf = (/** @type {any} */ (globalThis).Buffer).from(b64, 'base64');
      if (!buf.length || buf.length > MAX_CROP_BYTES) return null;
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    if (typeof atob === 'function') {
      const bin = atob(b64);
      if (!bin.length || bin.length > MAX_CROP_BYTES) return null;
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 异步上传落点裁剪小图至 `/<slug>/api/annotations/media?id=<uuid>` 并返回规范化 `cropRef`。
 */
export async function uploadAnchorCrop(/** @type {any} */ {
  crop,
  fetchImpl = null,
  urlBuilder = projectUrl,
  headerBuilder = withPageTokenHeaders,
  idGenerator = safeRandomUUID,
} = {}) {
  if (!crop || typeof crop !== 'object') return null;
  const bytes = decodeCropDataUrlToBytes(crop.dataUrl);
  if (!bytes) return null;
  const doFetch = fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  if (!doFetch) return null;

  const id = idGenerator();
  const uploadUrl = urlBuilder(buildAnnotationMediaPath(id));
  const response = await doFetch(uploadUrl, {
    method: 'POST',
    headers: headerBuilder({ 'Content-Type': 'image/webp' }),
    body: bytes,
  });
  if (!response?.ok) return null;

  return {
    id,
    mime: 'image/webp',
    width: Number.isFinite(crop.width) && crop.width > 0 ? Math.round(crop.width) : 0,
    height: Number.isFinite(crop.height) && crop.height > 0 ? Math.round(crop.height) : 0,
    bytes: bytes.byteLength,
    url: uploadUrl,
  };
}

/**
 * 统一解析 `cropRef` 的可展示图片 URL：
 * 优先使用服务端落盘媒体地址 `cropRef.url`，其次按 `cropRef.id` 拼装 `/api/annotations/media?id=`，最后兼容回退旧 `dataUrl`。
 */
export function resolveCropRefUrl(/** @type {any} */ cropRef, urlBuilder = projectUrl) {
  if (!cropRef || typeof cropRef !== 'object') return null;
  if (typeof cropRef.url === 'string' && cropRef.url.trim()) {
    return cropRef.url.trim();
  }
  if (typeof cropRef.id === 'string' && cropRef.id.trim()) {
    return urlBuilder(buildAnnotationMediaPath(cropRef.id.trim()));
  }
  if (typeof cropRef.dataUrl === 'string' && cropRef.dataUrl.startsWith('data:image/')) {
    return cropRef.dataUrl;
  }
  return null;
}
