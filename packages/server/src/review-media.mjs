// @ts-check
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { disposeQuietly, ignoreExpectedError } from '@miyoo/schema/errors';
import { createReviewMediaDirResolver } from './domains/storage/review-media-dirs.mjs';

const MiB = 1024 ** 2;
export const DEFAULT_MAX_VIDEO_BYTES = 25 * MiB;
export const DEFAULT_PUBLIC_MAX_VIDEO_BYTES = 50 * MiB;
export const DEFAULT_MAX_AUDIO_BYTES = 10 * MiB;
export const DEFAULT_MAX_CROP_BYTES = 16 * 1024;
const MAX_AUDIO_DURATION_MS = 10 * 60 * 1000;
const DEFAULT_MAX_TOTAL_MEDIA_BYTES = 500 * MiB;
const day = 24 * 60 * 60 * 1000;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
/** @param {unknown} id @returns {id is string} */
const validId = id => typeof id === 'string' && uuid.test(id);
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const sofMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
/** @param {unknown} value @returns {any[]} */
const list = value => Array.isArray(value) ? value : [];

/** @type {Readonly<Record<string, Readonly<{ kind: string, mime: string, ext: string, defaultName: string }>>>} */
export const MEDIA_MIME_SPECS = Object.freeze({
  'video/mp4': Object.freeze({ kind: 'video', mime: 'video/mp4', ext: 'mp4', defaultName: '视频.mp4' }),
  'audio/webm': Object.freeze({ kind: 'audio', mime: 'audio/webm', ext: 'webm', defaultName: '语音.webm' }),
  'audio/mp4': Object.freeze({ kind: 'audio', mime: 'audio/mp4', ext: 'm4a', defaultName: '语音.m4a' }),
  'image/webp': Object.freeze({ kind: 'crop', mime: 'image/webp', ext: 'webp', defaultName: '落点裁剪.webp' }),
});
const ALLOWED_MEDIA_EXTS = new Set(Object.values(MEDIA_MIME_SPECS).map(spec => spec.ext));

/** @param {unknown} raw @returns {string} */
export function normalizeMediaMime(raw) {
  if (typeof raw !== 'string') return '';
  return raw.split(';', 1)[0].trim().toLowerCase();
}

/** @param {string} id @param {string} [ext] */
const mediaPath = (id, ext = 'mp4') => id.toLowerCase() + '.' + ext;

export class MediaError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** @param {Buffer} bytes @param {string} mime @returns {number[]} */
function imageDimensions(bytes, mime) {
  if (mime === 'image/png') {
    if (bytes.length < 33 || !bytes.subarray(0, 8).equals(pngSignature) ||
        bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR' ||
        crc32(bytes.subarray(12, 29)) !== bytes.readUInt32BE(29)) return [];
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return [];
  for (let at = 2; at + 4 <= bytes.length;) {
    if (bytes[at++] !== 0xff) break;
    while (bytes[at] === 0xff) at++;
    const marker = bytes[at++];
    if (marker < 0xc0 || marker === 0xd8 || marker === 0xd9 || marker === 0xda || at + 2 > bytes.length) break;
    const size = bytes.readUInt16BE(at);
    if (size < 2 || at + size > bytes.length) break;
    if (sofMarkers.has(marker)) {
      if (size < 11 || size !== 8 + 3 * bytes[at + 7]) break;
      return [bytes.readUInt16BE(at + 5), bytes.readUInt16BE(at + 3)];
    }
    at += size;
  }
  return [];
}

/** @param {any} input */
function cleanImage({ id, name, mime, dataUrl, width, height }) {
  name = typeof name === 'string' ? name.replace(/\p{Cc}/gu, '').trim() : '';
  const match = typeof dataUrl === 'string' && dataUrl.length <= Math.ceil(MiB / 3) * 4 + 32 &&
    /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!name || name.length > 120 || !match || match[1] !== mime) throw new MediaError(422, '图片信息无效');
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > MiB || bytes.toString('base64') !== match[2] ||
      dataUrl !== 'data:' + mime + ';base64,' + match[2]) throw new MediaError(422, '图片大小或编码无效');
  const [w, h] = imageDimensions(bytes, mime);
  if (!w || !h || w > 1920 || h > 1920 || w !== width || h !== height) throw new MediaError(422, '图片格式或尺寸无效');
  return { id, kind: 'image', name, mime, width, height, dataUrl };
}

/** @param {Buffer} bytes */
function inspectIsoBmffBoxes(bytes) {
  let ftyp = false, moov = false, mdat = false, moof = false;
  for (let at = 0; at < bytes.length;) {
    if (at + 8 > bytes.length) return null;
    const type = bytes.toString('latin1', at + 4, at + 8);
    let length = bytes.readUInt32BE(at), header = 8;
    if (length === 1) {
      if (at + 16 > bytes.length) return null;
      length = Number(bytes.readBigUInt64BE(at + 8));
      header = 16;
    } else if (length === 0) length = bytes.length - at;
    if (length < header || length > bytes.length - at) return null;
    if (type === 'ftyp') {
      if (at !== 0 || length < header + 8 || (length - header) % 4) return null;
      ftyp = true;
    }
    if (type === 'moov' && length > header) moov = true;
    if (type === 'mdat' && length > header) mdat = true;
    if (type === 'moof' && length > header) moof = true;
    at += length;
  }
  return { ftyp, moov, mdat, moof };
}

/** @param {Buffer} bytes */
export function validMp4(bytes) {
  const boxes = inspectIsoBmffBoxes(bytes);
  return Boolean(boxes && boxes.ftyp && boxes.moov && boxes.mdat);
}

/** @param {Buffer} bytes */
export function validAudioMp4(bytes) {
  const boxes = inspectIsoBmffBoxes(bytes);
  return Boolean(boxes && boxes.ftyp && boxes.moov && (boxes.mdat || boxes.moof));
}

/** @param {Buffer} bytes @param {number} offset */
function readEbmlVintSize(bytes, offset) {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  if (first === 0) return null;
  let width = 1;
  let mask = 0x80;
  while (width <= 8 && (first & mask) === 0) {
    width += 1;
    mask >>= 1;
  }
  if (width > 8 || offset + width > bytes.length) return null;
  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < width; i += 1) {
    const b = bytes[offset + i];
    if (b !== 0xff) allOnes = false;
    value = value * 256 + b;
  }
  return { size: allOnes ? -1 : value, width };
}

/**
 * 纯 Buffer 校验 WebM EBML 魔数（0x1A45DFA3）+ EBML 头含 DocType="webm" + 紧随 Segment（0x18538067）。
 * @param {Buffer} bytes
 */
export function validWebm(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 20) return false;
  if (bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) return false;
  const headerVint = readEbmlVintSize(bytes, 4);
  if (!headerVint || headerVint.size <= 0) return false;
  const headerStart = 4 + headerVint.width;
  const headerEnd = headerStart + headerVint.size;
  if (headerEnd + 4 > bytes.length) return false;

  // 在 EBML Header 区间内查找 DocType 元素（ID 0x42 0x82）并核对其值为 "webm"
  let foundWebmDocType = false;
  for (let at = headerStart; at + 3 <= headerEnd;) {
    const idByte = bytes[at];
    let idLen = 1;
    if ((idByte & 0x80) !== 0) idLen = 1;
    else if ((idByte & 0x40) !== 0) idLen = 2;
    else if ((idByte & 0x20) !== 0) idLen = 3;
    else if ((idByte & 0x10) !== 0) idLen = 4;
    else return false;
    if (at + idLen >= headerEnd) return false;
    const sizeVint = readEbmlVintSize(bytes, at + idLen);
    if (!sizeVint || sizeVint.size < 0) return false;
    const dataStart = at + idLen + sizeVint.width;
    const dataEnd = dataStart + sizeVint.size;
    if (dataEnd > headerEnd) return false;
    if (idLen === 2 && bytes[at] === 0x42 && bytes[at + 1] === 0x82) {
      const docType = bytes.subarray(dataStart, dataEnd).toString('ascii').replace(/\0+$/, '');
      if (docType === 'webm') foundWebmDocType = true;
    }
    at = dataEnd;
  }
  if (!foundWebmDocType) return false;

  // 校验 EBML Header 之后存在 Segment 顶级元素（0x18 0x53 0x80 0x67）
  return bytes[headerEnd] === 0x18
    && bytes[headerEnd + 1] === 0x53
    && bytes[headerEnd + 2] === 0x80
    && bytes[headerEnd + 3] === 0x67;
}

/** @param {Buffer} bytes */
export function validWebp(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.length > DEFAULT_MAX_CROP_BYTES) return false;
  return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
}

/** @param {Buffer} bytes @param {string} mime */
export function validMediaBytes(bytes, mime) {
  const baseMime = normalizeMediaMime(mime);
  if (baseMime === 'video/mp4') return validMp4(bytes);
  if (baseMime === 'audio/webm') return validWebm(bytes);
  if (baseMime === 'audio/mp4') return validAudioMp4(bytes);
  if (baseMime === 'image/webp') return validWebp(bytes);
  return false;
}

/** @param {any} data */
function mediaReferences(data) {
  /** @type {Map<string, any>} */
  const refs = new Map();
  for (const item of list(data?.items)) {
    for (const anchorCandidate of [item?.['x-anchor'], item?.anchor]) {
      const cropId = anchorCandidate?.cropRef?.id;
      if (validId(cropId)) {
        refs.set(cropId.toLowerCase(), MEDIA_MIME_SPECS['image/webp']);
      }
    }
    for (const entry of [item, ...list(item?.['x-replies'])]) {
      for (const attachment of list(entry?.['x-attachments'])) {
        if (!validId(attachment?.id)) continue;
        const spec = MEDIA_MIME_SPECS[normalizeMediaMime(attachment.mime)];
        if (spec && attachment.kind === spec.kind) {
          refs.set(attachment.id.toLowerCase(), spec);
        }
      }
    }
  }
  return refs;
}

/** @param {string} file */
async function openRegular(file) {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if ((await handle.stat()).isFile()) return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
    await handle.close();
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(/** @type {any} */ (error).code)) throw error;
  }
}

/** @param {string} file @returns {Promise<string>} */
async function resolvedLocation(file) {
  try {
    return await realpath(file);
  } catch (error) {
    if (/** @type {any} */ (error).code !== 'ENOENT') throw error;
    // A dangling symlink must not be treated as a missing directory component.
    if (await lstat(file).catch(failure => { if (failure.code !== 'ENOENT') throw failure; })) throw error;
    return path.join(await resolvedLocation(path.dirname(file)), path.basename(file));
  }
}

/** @param {number} bytes */
function formatBytesLimit(bytes) {
  if (bytes >= MiB && bytes % MiB === 0) return `${bytes / MiB} MiB`;
  if (bytes >= MiB) return `${(bytes / MiB).toFixed(1).replace(/\.0$/, '')} MiB`;
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KiB`;
  return `${bytes} 字节`;
}

/** @param {any} request @param {number} maxBytes @param {string} [label] */
async function uploadBytes(request, maxBytes, label = '视频') {
  const tooLarge = () => new MediaError(413, `${label}不能超过 ${formatBytesLimit(maxBytes)}`);
  if (Number(request.headers['content-length']) > maxBytes) throw tooLarge();
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

/** @param {string | undefined} header @param {number} size */
function byteRange(header, size) {
  if (header === undefined) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const first = match[1] ? BigInt(match[1]) : null;
  const last = match[2] ? BigInt(match[2]) : null;
  const total = BigInt(size);
  if (first === null) {
    if (last === 0n) return;
    return { start: last !== null && last >= total ? 0 : size - Number(last), end: size - 1 };
  }
  if (first >= total || (last !== null && last < first)) return;
  return { start: Number(first), end: last === null || last >= total ? size - 1 : Number(last) };
}

/** @param {Record<string, any>} options */
export function createReviewMedia({
  projectDir,
  descDir,
  profileDir,
  homeDir,
  maxVideoBytes = DEFAULT_MAX_VIDEO_BYTES,
  maxAudioBytes = DEFAULT_MAX_AUDIO_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_MEDIA_BYTES,
}) {
  const effectiveMaxVideoBytes = Number.isSafeInteger(maxVideoBytes) && maxVideoBytes > 0
    ? maxVideoBytes
    : DEFAULT_MAX_VIDEO_BYTES;
  const effectiveMaxAudioBytes = Number.isSafeInteger(maxAudioBytes) && maxAudioBytes > 0
    ? maxAudioBytes
    : DEFAULT_MAX_AUDIO_BYTES;
  const runtime = path.resolve(homeDir || process.env.MIYOO_HOME || path.join(os.homedir(), '.miyoo'), 'review-media');
  const repository = fileURLToPath(new URL('../../../', import.meta.url));
  /** @type {Promise<void>} */
  let tail = Promise.resolve();
  /**
   * @template T
   * @param {() => Promise<T> | T} action
   * @returns {Promise<T>}
   */
  function transaction(action) {
    const next = tail.then(action);
    tail = Promise.resolve(disposeQuietly(next));
    return next;
  }

  const { directory, candidateDirectories, openInCandidateDirectories } = createReviewMediaDirResolver({
    projectDir, descDir, profileDir, runtime, repository, resolvedLocation, openRegular, MediaError,
  });

  /** @param {any} attachments */
  async function sanitize(attachments) {
    if (!Array.isArray(attachments) || attachments.length > 4) throw new MediaError(422, '每条回复最多添加 4 个附件');
    const ids = new Set();
    const clean = [];
    for (const item of attachments) {
      if (!validId(item?.id) || ids.has(item.id.toLowerCase())) throw new MediaError(422, '附件 ID 无效或重复');
      ids.add(item.id.toLowerCase());
      if (item.kind === 'image') clean.push(cleanImage(item));
      else {
        const baseMime = normalizeMediaMime(item.mime);
        const spec = MEDIA_MIME_SPECS[baseMime];
        if (!spec || item.kind !== spec.kind) throw new MediaError(422, '附件类型无效');
        const opened = await openInCandidateDirectories(mediaPath(item.id, spec.ext));
        if (!opened) throw new MediaError(422, spec.kind === 'audio' ? '音频尚未上传或已失效' : '视频尚未上传或已失效');
        await opened.handle.close();
        const name = typeof item.name === 'string' ? item.name.replace(/[\\/\p{Cc}]/gu, '').trim().slice(0, 120) : '';
        /** @type {Record<string, any>} */
        const cleaned = { id: item.id, kind: spec.kind, name: name || spec.defaultName, mime: spec.mime };
        if (spec.kind === 'audio' && item.durationMs !== undefined) {
          if (typeof item.durationMs !== 'number' || !Number.isFinite(item.durationMs) || item.durationMs <= 0 || item.durationMs > MAX_AUDIO_DURATION_MS) {
            throw new MediaError(422, '音频时长无效');
          }
          cleaned.durationMs = Math.round(item.durationMs);
        }
        clean.push(cleaned);
      }
    }
    return clean;
  }

  /** @param {string} dir @param {string | null} [excludeName] */
  async function currentMediaBytes(dir, excludeName = null) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    let total = 0;
    for (const entry of entries) {
      if (!entry.isFile() || entry.name === excludeName) continue;
      const dot = entry.name.lastIndexOf('.');
      const ext = dot > 0 ? entry.name.slice(dot + 1) : '';
      if (!ALLOWED_MEDIA_EXTS.has(ext)) continue;
      const info = await ignoreExpectedError(lstat(path.join(dir, entry.name)), ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES'], null);
      if (info?.isFile()) total += info.size;
    }
    return total;
  }

  /** @param {string} id @param {Buffer} bytes @param {string} [ext] */
  async function publish(id, bytes, ext = 'mp4') {
    const dir = await directory();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const fileName = mediaPath(id, ext);
    const target = path.join(dir, fileName);
    // 禁止同一 UUID 被不同扩展名的媒体文件复用
    for (const otherExt of ALLOWED_MEDIA_EXTS) {
      if (otherExt === ext) continue;
      const otherHandle = await openRegular(path.join(dir, mediaPath(id, otherExt)));
      if (otherHandle) {
        await otherHandle.close();
        throw new MediaError(409, '媒体 ID 已被其他类型内容占用');
      }
    }
    const existing = await openRegular(target);
    if (existing) {
      try {
        if ((await existing.stat()).size === bytes.length && (await existing.readFile()).equals(bytes)) {
          const now = new Date();
          await existing.utimes(now, now);
          return;
        }
        throw new MediaError(409, '媒体 ID 已被不同内容占用');
      } finally {
        await existing.close();
      }
    }
    if (Number.isInteger(maxTotalBytes) && maxTotalBytes > 0) {
      const usedBytes = await currentMediaBytes(dir, fileName);
      if (usedBytes + bytes.length > maxTotalBytes) {
        throw new MediaError(413, '项目媒体总存储配额已满');
      }
    }
    const tmp = target + '.' + randomUUID() + '.tmp';
    const upload = await open(tmp, 'wx', 0o600);
    try {
      try {
        await upload.writeFile(bytes);
        await upload.sync();
      } finally {
        await upload.close();
      }
      try {
        await link(tmp, target);
      } catch (error) {
        if (/** @type {any} */ (error).code !== 'EEXIST') throw error;
        const userFile = await openRegular(target);
        if (!userFile) throw new MediaError(409, '媒体 ID 已被占用');
        try {
          if ((await userFile.stat()).size !== bytes.length || !(await userFile.readFile()).equals(bytes)) {
            throw new MediaError(409, '媒体 ID 已被不同内容占用');
          }
          const now = new Date();
          await userFile.utimes(now, now);
        } finally {
          await userFile.close();
        }
      }
    } finally {
      await rm(tmp, { force: true });
    }
  }

  /**
   * @param {any} current
   * @param {any} previous
   * @param {{ deferRemoved?: boolean }} [options]
   */
  async function collect(current, previous, { deferRemoved = false } = {}) {
    const live = mediaReferences(current);
    const removed = deferRemoved ? new Map() : mediaReferences(previous);
    const dirs = await candidateDirectories();
    for (const dir of dirs) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      await Promise.all(entries.map(async entry => {
        if (!entry.isFile()) return;
        const [id, ext, token, suffix, extra] = entry.name.split('.');
        if (!validId(id) || !ALLOWED_MEDIA_EXTS.has(ext) || (token && (!validId(token) || suffix !== 'tmp' || extra !== undefined))) return;
        const liveSpec = live.get(id.toLowerCase());
        if ((!token && entry.name !== mediaPath(id, ext)) || (!token && liveSpec?.ext === ext)) return;
        const removedSpec = removed.get(id.toLowerCase());
        const file = path.join(dir, entry.name);
        try {
          if ((!token && removedSpec?.ext === ext) || Date.now() - (await lstat(file)).mtimeMs > day) await rm(file, { force: true });
        } catch (error) {
          if (/** @type {any} */ (error).code !== 'ENOENT') throw error;
        }
      }));
    }
  }

  /** @param {{ targetIds?: unknown[], protectedIds?: unknown[] }} [options] */
  async function cleanupUnreferenced({ targetIds = [], protectedIds = [] } = {}) {
    const targets = new Set(
      (Array.isArray(targetIds) ? targetIds : [])
        .filter(id => typeof id === 'string' && validId(id))
        .map(id => /** @type {string} */ (id).toLowerCase()),
    );
    if (targets.size === 0) return [];
    const protectedSet = new Set(
      (Array.isArray(protectedIds) ? protectedIds : [])
        .filter(id => typeof id === 'string' && validId(id))
        .map(id => /** @type {string} */ (id).toLowerCase()),
    );
    let live = new Map();
    const annotations = await openRegular(path.join(descDir, 'annotations.json'));
    if (annotations) {
      try {
        const data = JSON.parse(await annotations.readFile('utf8'));
        live = mediaReferences(data);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      } finally {
        await annotations.close();
      }
    }
    const dirs = await candidateDirectories();
    /** @type {Set<string>} */
    const removedSet = new Set();
    for (const dir of dirs) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      await Promise.all(entries.map(async entry => {
        if (!entry.isFile()) return;
        const [id, ext, token] = entry.name.split('.');
        if (token || !validId(id) || !ALLOWED_MEDIA_EXTS.has(ext)) return;
        const normalized = id.toLowerCase();
        if (!targets.has(normalized) || protectedSet.has(normalized) || live.has(normalized)) return;
        try {
          await rm(path.join(dir, entry.name), { force: true });
          removedSet.add(normalized);
        } catch (error) {
          if (/** @type {any} */ (error).code !== 'ENOENT') throw error;
        }
      }));
    }
    return [...removedSet];
  }

  async function readAllLiveMediaRefs() {
    /** @type {Map<string, any>} */
    const refs = new Map();
    for (const fileName of ['annotations.json', 'changes.json']) {
      const handle = await openRegular(path.join(descDir, fileName));
      if (!handle) continue;
      try {
        const data = JSON.parse(await handle.readFile('utf8'));
        for (const [k, v] of mediaReferences(data)) refs.set(k, v);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      } finally {
        await handle.close();
      }
    }
    return refs;
  }

  /** @param {string} id */
  async function referencedFile(id) {
    const refs = await readAllLiveMediaRefs();
    const spec = refs.get(id.toLowerCase());
    if (!spec) return;
    const opened = await openInCandidateDirectories(mediaPath(id, spec.ext));
    if (!opened) return;
    return { handle: opened.handle, mime: spec.mime };
  }

  /**
   * @param {any} request
   * @param {any} response
   * @param {string} origin
   * @param {{ verifyPageToken?: ((token: string) => boolean) | null, requirePageToken?: boolean }} [options]
   */
  async function handle(request, response, origin, { verifyPageToken = null, requirePageToken = false } = {}) {
    try {
      const parsedUrl = new URL(request.url, origin);
      if (request.method === 'POST' && parsedUrl.searchParams.get('action') === 'cleanup') {
        if (requirePageToken) {
          throw new MediaError(403, '公网评审模式下禁止客户端清理媒体');
        }
        if (request.headers.origin !== origin) throw new MediaError(403, 'Origin 不匹配');
        const rawBytes = await uploadBytes(request, 64 * 1024, '清理请求');
        let payload;
        try { payload = JSON.parse(rawBytes.toString('utf8')); }
        catch { throw new MediaError(400, '清理请求体不是有效 JSON'); }
        const removed = await transaction(() => cleanupUnreferenced({
          targetIds: payload?.targetIds,
          protectedIds: payload?.protectedIds,
        }));
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return response.end(JSON.stringify({ ok: true, removed }));
      }
      const ids = parsedUrl.searchParams.getAll('id');
      const [id] = ids;
      if (ids.length !== 1 || !validId(id)) throw new MediaError(400, '媒体 ID 无效');
      if (request.method === 'POST') {
        if (request.headers.origin !== origin) throw new MediaError(403, 'Origin 不匹配');
        if (requirePageToken) {
          const fetchSite = request.headers['sec-fetch-site'];
          if (fetchSite !== undefined && fetchSite !== 'same-origin') throw new MediaError(403, '禁止跨站上传媒体');
          const pageToken = request.headers['x-miyoo-page-token'];
          if (typeof pageToken !== 'string' || !pageToken || typeof verifyPageToken !== 'function' || !verifyPageToken(pageToken)) {
            throw new MediaError(403, '可信画布页面令牌缺失或无效');
          }
        }
        const baseMime = normalizeMediaMime(request.headers['content-type']);
        const spec = MEDIA_MIME_SPECS[baseMime];
        if (!spec) throw new MediaError(415, '仅支持 video/mp4、audio/webm、audio/mp4 与 image/webp');
        const limitBytes = spec.kind === 'crop'
          ? DEFAULT_MAX_CROP_BYTES
          : (spec.kind === 'audio' ? effectiveMaxAudioBytes : effectiveMaxVideoBytes);
        const label = spec.kind === 'crop' ? '裁剪小图' : (spec.kind === 'audio' ? '音频' : '视频');
        const bytes = await uploadBytes(request, limitBytes, label);
        if (!validMediaBytes(bytes, spec.mime)) {
          throw new MediaError(400, spec.kind === 'crop' ? 'WebP 裁剪小图格式无效' : (spec.kind === 'audio' ? '音频容器格式无效' : 'MP4 容器格式无效'));
        }
        await transaction(() => publish(id, bytes, spec.ext));
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return response.end('{"ok":true}');
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.setHeader('Allow', 'GET, HEAD, POST');
        throw new MediaError(405, '请求方法不受支持');
      }
      const ref = await transaction(() => referencedFile(id));
      if (!ref) throw new MediaError(404, '媒体不存在');
      const { handle: file, mime } = ref;
      try {
        const { size } = await file.stat();
        const range = byteRange(request.headers.range, size);
        const headers = { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store', 'Cross-Origin-Resource-Policy': 'same-origin' };
        if (!range) {
          response.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + size });
          return response.end();
        }
        const { start, end } = range;
        const partial = request.headers.range !== undefined;
        response.writeHead(partial ? 206 : 200, {
          ...headers, 'Content-Length': end - start + 1,
          ...(partial && { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size }),
        });
        if (request.method === 'HEAD' || size === 0) return response.end();
        await pipeline(file.createReadStream({ start, end, autoClose: false }), response);
      } finally {
        await file.close();
      }
    } catch (error) {
      if (!(error instanceof MediaError)) throw error;
      response.writeHead(error.status, {
        'Content-Type': 'text/plain; charset=utf-8', ...(error.status === 413 && { Connection: 'close' }),
      });
      response.end(error.message);
    }
  }

  /** @param {string} id */
  async function resolveCropPath(id) {
    if (!validId(id)) return null;
    try {
      const opened = await openInCandidateDirectories(mediaPath(id, 'webp'));
      if (!opened) return null;
      await opened.handle.close();
      return opened.filePath;
    } catch {
      return null;
    }
  }

  return {
    transaction,
    sanitize,
    collect,
    handle,
    resolveCropPath,
    maxVideoBytes: effectiveMaxVideoBytes,
    maxAudioBytes: effectiveMaxAudioBytes,
    maxCropBytes: DEFAULT_MAX_CROP_BYTES,
  };
}
