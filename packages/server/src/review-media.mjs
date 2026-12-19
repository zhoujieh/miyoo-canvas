import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { projectScope, within } from './project.mjs';

const MiB = 1024 ** 2;
export const DEFAULT_MAX_VIDEO_BYTES = 25 * MiB;
export const DEFAULT_PUBLIC_MAX_VIDEO_BYTES = 50 * MiB;
const DEFAULT_MAX_TOTAL_MEDIA_BYTES = 500 * MiB;
const day = 24 * 60 * 60 * 1000;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const validId = id => typeof id === 'string' && uuid.test(id);
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const sofMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const list = value => Array.isArray(value) ? value : [];
const mediaPath = id => id.toLowerCase() + '.mp4';

export class MediaError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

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

function validMp4(bytes) {
  let ftyp = false, moov = false, mdat = false;
  for (let at = 0; at < bytes.length;) {
    if (at + 8 > bytes.length) return false;
    const type = bytes.toString('latin1', at + 4, at + 8);
    let length = bytes.readUInt32BE(at), header = 8;
    if (length === 1) {
      if (at + 16 > bytes.length) return false;
      length = Number(bytes.readBigUInt64BE(at + 8));
      header = 16;
    } else if (length === 0) length = bytes.length - at;
    if (length < header || length > bytes.length - at) return false;
    if (type === 'ftyp') {
      if (at !== 0 || length < header + 8 || (length - header) % 4) return false;
      ftyp = true;
    }
    if (type === 'moov' && length > header) moov = true;
    if (type === 'mdat' && length > header) mdat = true;
    at += length;
  }
  return ftyp && moov && mdat;
}

function videoReferences(data) {
  const ids = new Set();
  for (const item of list(data?.items)) {
    for (const entry of [item, ...list(item?.['x-replies'])]) {
      for (const attachment of list(entry?.['x-attachments'])) {
        if (attachment?.kind === 'video' && validId(attachment.id)) ids.add(attachment.id.toLowerCase());
      }
    }
  }
  return ids;
}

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
    if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
  }
}

async function resolvedLocation(file) {
  try {
    return await realpath(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // A dangling symlink must not be treated as a missing directory component.
    if (await lstat(file).catch(failure => { if (failure.code !== 'ENOENT') throw failure; })) throw error;
    return path.join(await resolvedLocation(path.dirname(file)), path.basename(file));
  }
}

function formatBytesLimit(bytes) {
  if (bytes >= MiB && bytes % MiB === 0) return `${bytes / MiB} MiB`;
  if (bytes >= MiB) return `${(bytes / MiB).toFixed(1).replace(/\.0$/, '')} MiB`;
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KiB`;
  return `${bytes} 字节`;
}

async function uploadBytes(request, maxBytes) {
  const tooLarge = () => new MediaError(413, `视频不能超过 ${formatBytesLimit(maxBytes)}`);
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

function byteRange(header, size) {
  if (header === undefined) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const first = match[1] ? BigInt(match[1]) : null;
  const last = match[2] ? BigInt(match[2]) : null;
  const total = BigInt(size);
  if (first === null) {
    if (last === 0n) return;
    return { start: last >= total ? 0 : size - Number(last), end: size - 1 };
  }
  if (first >= total || (last !== null && last < first)) return;
  return { start: Number(first), end: last === null || last >= total ? size - 1 : Number(last) };
}

export function createReviewMedia({
  projectDir,
  descDir,
  profileDir,
  homeDir,
  maxVideoBytes = DEFAULT_MAX_VIDEO_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_MEDIA_BYTES,
}) {
  const effectiveMaxVideoBytes = Number.isSafeInteger(maxVideoBytes) && maxVideoBytes > 0
    ? maxVideoBytes
    : DEFAULT_MAX_VIDEO_BYTES;
  const runtime = path.resolve(homeDir || process.env.MIYOO_HOME || path.join(os.homedir(), '.miyoo'), 'review-media');
  const repository = fileURLToPath(new URL('../../../', import.meta.url));
  let tail = Promise.resolve();
  function transaction(action) {
    const next = tail.then(action);
    tail = next.catch(() => {});
    return next;
  }

  async function directory() {
    if (await realpath(descDir) !== descDir) throw new MediaError(403, '描述目录必须位于项目内');
    const root = await resolvedLocation(runtime);
    const dir = path.join(root, await projectScope(descDir, profileDir));
    if (within(projectDir, dir) || within(repository, dir) || await resolvedLocation(dir) !== dir) {
      throw new MediaError(403, '附件目录必须位于独立的本机运行时目录');
    }
    return dir;
  }

  async function sanitize(attachments) {
    if (!Array.isArray(attachments) || attachments.length > 4) throw new MediaError(422, '每条回复最多添加 4 个附件');
    const ids = new Set();
    const clean = [];
    for (const item of attachments) {
      if (!validId(item?.id) || ids.has(item.id.toLowerCase())) throw new MediaError(422, '附件 ID 无效或重复');
      ids.add(item.id.toLowerCase());
      if (item.kind === 'image') clean.push(cleanImage(item));
      else {
        if (item.kind !== 'video' || item.mime !== 'video/mp4') throw new MediaError(422, '附件类型无效');
        const dir = await directory();
        const handle = await openRegular(path.join(dir, mediaPath(item.id)));
        if (!handle) throw new MediaError(422, '视频尚未上传或已失效');
        await handle.close();
        const name = typeof item.name === 'string' ? item.name.replace(/[\\/\p{Cc}]/gu, '').trim().slice(0, 120) : '';
        clean.push({ id: item.id, kind: 'video', name: name || '视频.mp4', mime: 'video/mp4' });
      }
    }
    return clean;
  }

  async function currentMediaBytes(dir, excludeName = null) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    let total = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.mp4') || entry.name === excludeName) continue;
      const info = await lstat(path.join(dir, entry.name)).catch(() => null);
      if (info?.isFile()) total += info.size;
    }
    return total;
  }

  async function publish(id, bytes) {
    const dir = await directory();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const fileName = mediaPath(id);
    const target = path.join(dir, fileName);
    const existing = await openRegular(target);
    if (existing) {
      try {
        if ((await existing.stat()).size === bytes.length && (await existing.readFile()).equals(bytes)) {
          const now = new Date();
          await existing.utimes(now, now);
          return;
        }
        throw new MediaError(409, '视频 ID 已被不同内容占用');
      } finally {
        await existing.close();
      }
    }
    if (Number.isInteger(maxTotalBytes) && maxTotalBytes > 0) {
      const usedBytes = await currentMediaBytes(dir, fileName);
      if (usedBytes + bytes.length > maxTotalBytes) {
        throw new MediaError(413, '项目视频总存储配额已满');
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
        if (error.code !== 'EEXIST') throw error;
        const userFile = await openRegular(target);
        if (!userFile) throw new MediaError(409, '视频 ID 已被占用');
        try {
          if ((await userFile.stat()).size !== bytes.length || !(await userFile.readFile()).equals(bytes)) {
            throw new MediaError(409, '视频 ID 已被不同内容占用');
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

  async function collect(current, previous) {
    const live = videoReferences(current);
    const removed = videoReferences(previous);
    const dir = await directory();
    const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    await Promise.all(entries.map(async entry => {
      if (!entry.isFile()) return;
      const [id, ext, token, suffix, extra] = entry.name.split('.');
      if (!validId(id) || ext !== 'mp4' || (token && (!validId(token) || suffix !== 'tmp' || extra !== undefined))) return;
      if ((!token && entry.name !== mediaPath(id)) || (!token && live.has(id))) return;
      const file = path.join(dir, entry.name);
      try {
        if ((!token && removed.has(id)) || Date.now() - (await lstat(file)).mtimeMs > day) await rm(file, { force: true });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }));
  }

  async function referencedFile(id) {
    const dir = await directory();
    const annotations = await openRegular(path.join(descDir, 'annotations.json'));
    if (!annotations) return;
    try {
      let data;
      try { data = JSON.parse(await annotations.readFile('utf8')); }
      catch (error) { if (error instanceof SyntaxError) return; throw error; }
      if (videoReferences(data).has(id.toLowerCase())) return openRegular(path.join(dir, mediaPath(id)));
    } finally {
      await annotations.close();
    }
  }

  async function handle(request, response, origin, { verifyPageToken = null, requirePageToken = false } = {}) {
    try {
      const ids = new URL(request.url, origin).searchParams.getAll('id');
      const [id] = ids;
      if (ids.length !== 1 || !validId(id)) throw new MediaError(400, '视频 ID 无效');
      if (request.method === 'POST') {
        if (request.headers.origin !== origin) throw new MediaError(403, 'Origin 不匹配');
        if (requirePageToken) {
          const fetchSite = request.headers['sec-fetch-site'];
          if (fetchSite !== undefined && fetchSite !== 'same-origin') throw new MediaError(403, '禁止跨站上传视频');
          const pageToken = request.headers['x-miyoo-page-token'];
          if (typeof pageToken !== 'string' || !pageToken || typeof verifyPageToken !== 'function' || !verifyPageToken(pageToken)) {
            throw new MediaError(403, '可信画布页面令牌缺失或无效');
          }
        }
        if (request.headers['content-type'] !== 'video/mp4') throw new MediaError(415, '仅支持 video/mp4');
        const bytes = await uploadBytes(request, effectiveMaxVideoBytes);
        if (!validMp4(bytes)) throw new MediaError(400, 'MP4 容器格式无效');
        await transaction(() => publish(id, bytes));
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return response.end('{"ok":true}');
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.setHeader('Allow', 'GET, HEAD, POST');
        throw new MediaError(405, '请求方法不受支持');
      }
      const file = await transaction(() => referencedFile(id));
      if (!file) throw new MediaError(404, '视频不存在');
      try {
        const { size } = await file.stat();
        const range = byteRange(request.headers.range, size);
        const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' };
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

  return { transaction, sanitize, collect, handle, maxVideoBytes: effectiveMaxVideoBytes };
}
