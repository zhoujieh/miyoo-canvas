// @ts-check
import { createExternalFetchCache } from './external-fetch-cache.mjs';
import { SnapshotFetchError, createExternalFetchProxy } from './safe-fetch.mjs';
import { createSnapshotImageProxy } from './snapshot-image.mjs';

const MAX_CSS_BYTES = 2 * 1024 * 1024;
const MAX_FONT_BYTES = 1024 * 1024;
const DEFAULT_MAX_CONCURRENT = 4;
const ALLOWED_BODY_KEYS = new Set(['boardId', 'url', 'kind']);
const CSS_ACCEPT = 'text/css,*/*;q=0.1';
const FONT_ACCEPT = 'font/woff2,font/woff,font/ttf,font/otf,application/font-woff2,application/font-woff,*/*;q=0.1';
const FONT_MIME_RE = /^(?:$|font\/[a-z0-9.+-]+|application\/(?:(?:x-)?font-[a-z0-9.+-]+|octet-stream|vnd\.ms-opentype)|binary\/octet-stream)$/;

/**
 * 按魔数识别字体格式并返回规范 MIME；非字体返回 null。
 * @param {Buffer | Uint8Array | null | undefined} bytes
 * @returns {string | null}
 */
export function detectFontMime(bytes) {
  if (!bytes || bytes.length < 4) return null;
  const tag = Buffer.from(bytes.subarray(0, 4)).toString('latin1');
  if (tag === 'wOF2') return 'font/woff2';
  if (tag === 'wOFF') return 'font/woff';
  if (tag === 'OTTO') return 'font/otf';
  if (tag === 'true' || (bytes[0] === 0x00 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00)) {
    return 'font/ttf';
  }
  return null;
}

const CSS_PROFILE = {
  kind: 'css',
  accept: CSS_ACCEPT,
  maxBytes: MAX_CSS_BYTES,
  /** @param {string} rawMime */
  classify(rawMime) {
    if (rawMime !== 'text/css') throw new SnapshotFetchError(415, '外链资源不是 CSS 样式表');
    return rawMime;
  },
  finalize() {
    return 'text/css; charset=utf-8';
  },
};

const FONT_PROFILE = {
  kind: 'font',
  accept: FONT_ACCEPT,
  maxBytes: MAX_FONT_BYTES,
  /** @param {string} rawMime */
  classify(rawMime) {
    if (!FONT_MIME_RE.test(rawMime)) throw new SnapshotFetchError(415, '外链资源不是允许的字体类型');
    return rawMime;
  },
  /** @param {Buffer} body */
  finalize(body) {
    const mime = detectFontMime(body);
    if (!mime) throw new SnapshotFetchError(415, '外链字体内容与类型不匹配');
    return mime;
  },
};

/** @type {Record<string, typeof CSS_PROFILE | typeof FONT_PROFILE>} */
const PROFILES = { css: CSS_PROFILE, font: FONT_PROFILE };

/** @param {any} body */
function validateBody(body) {
  if (typeof body.kind !== 'string' || !Object.hasOwn(PROFILES, body.kind)) {
    throw new SnapshotFetchError(422, 'kind 必须为 css 或 font');
  }
}

/**
 * 画布快照用的外链 CSS / 字体代理：与 snapshot-image 共用同一套 SSRF 与鉴权内核，
 * 不带任何凭据；`cache` 仅本地模式传入。
 * @param {any} [options]
 */
export function createSnapshotAssetProxy({ maxConcurrent = DEFAULT_MAX_CONCURRENT, ...rest } = {}) {
  return createExternalFetchProxy({
    ...rest,
    noun: '外链资源',
    maxConcurrent,
    allowedKeys: ALLOWED_BODY_KEYS,
    validateBody,
    selectProfile: /** @param {any} body */ body => PROFILES[body.kind],
  });
}

/**
 * 一次创建同一项目运行时的图片 + 资源两个外链代理，并让它们共用一个服务端缓存。
 * 公网评审模式不创建缓存（`null`），避免不同访客之间共享抓取结果。
 * @param {any} [options]
 * @param {boolean} [isPublicReview]
 */
export function createSnapshotExternalProxies(options = {}, isPublicReview = false) {
  const cache = isPublicReview ? null : createExternalFetchCache(options.externalFetchCacheOptions);
  return {
    snapshotImages: createSnapshotImageProxy({ ...options.snapshotImageOptions, cache }),
    snapshotAssets: createSnapshotAssetProxy({ ...options.snapshotAssetOptions, cache }),
    snapshotExternalCache: cache,
  };
}
