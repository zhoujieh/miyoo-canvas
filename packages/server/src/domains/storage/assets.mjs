// @ts-check
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { cleanupOrphanFramesAndFigmaAssets } from './orphan-frames-cleanup.mjs';
import { readBoardFrameEtags } from '../surfaces/frames/frame-html-transaction.mjs';
import { authorizeLocalProtectedRequest } from '../security-public/local-trust-auth.mjs';
import { within } from '../kernel/project-location.mjs';

export { readBoardFrameEtags };

const MiB = 1024 ** 2;
const maxAssetBytes = 10 * MiB;

const imageTypes = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp'],
]);

/**
 * @param {Buffer} bytes
 * @param {string} mime
 */
export function matchesImageSignature(bytes, mime) {
  if (mime === 'image/png') {
    return bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  }
  if (mime === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === 'image/gif') {
    if (bytes.length < 6) return false;
    const header = bytes.subarray(0, 6).toString('ascii');
    return header === 'GIF87a' || header === 'GIF89a';
  }
  if (mime === 'image/webp') {
    return bytes.length >= 12 &&
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

class AssetUploadError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {import('node:http').IncomingMessage} request
 */
async function readAssetBytes(request) {
  const tooLarge = () => new AssetUploadError(413, '图片不能超过 10 MiB');
  if (Number(request.headers['content-length']) > maxAssetBytes) throw tooLarge();
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxAssetBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

/**
 * 接收画布粘贴的图片二进制并安全写入项目 canvas/assets/ 目录。
 */
/**
 * @param {import('node:http').IncomingMessage} request
 * @param {{ projectDir: string, descDir: string, origin: string, verifyPageToken?: ((token: string) => boolean) | null, verifyControlToken?: ((token: string) => boolean) | null, verifyAgentToken?: ((token: string) => unknown) | null, requirePageToken?: boolean }} context
 */
export async function uploadCanvasAsset(request, {
  projectDir, descDir, origin, verifyPageToken = null, verifyControlToken = null, verifyAgentToken = null, requirePageToken = true,
}) {
  if (request.method !== 'POST') {
    return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
  }
  const auth = authorizeLocalProtectedRequest(request, origin, {
    verifyControlToken, verifyAgentToken, verifyPageToken, requirePageToken, requireOrigin: true, crossSiteMessage: '跨站请求被拒绝',
  });
  if (!auth.ok) return { status: auth.status, body: auth.body };
  const contentType = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  const ext = imageTypes.get(contentType);
  if (!ext) {
    return { status: 415, body: { message: '仅支持 PNG、JPEG、GIF、WebP 图片' } };
  }

  let bytes;
  try {
    bytes = await readAssetBytes(request);
  } catch (error) {
    if (error instanceof AssetUploadError) {
      return {
        status: error.status,
        headers: error.status === 413 ? { Connection: 'close' } : undefined,
        body: { message: error.message },
      };
    }
    throw error;
  }
  if (!bytes.length || !matchesImageSignature(bytes, contentType)) {
    return { status: 422, body: { message: '图片文件内容无效或与类型不匹配' } };
  }

  const project = await realpath(projectDir);
  const expectedDesc = path.join(project, 'canvas');
  if (await realpath(descDir) !== expectedDesc) {
    return { status: 403, body: { message: '项目描述目录无效' } };
  }
  const assetsDir = path.join(expectedDesc, 'assets');
  await mkdir(assetsDir, { recursive: true });
  if ((await lstat(assetsDir)).isSymbolicLink() || await realpath(assetsDir) !== assetsDir) {
    return { status: 403, body: { message: '素材目录路径无效' } };
  }

  const fileName = 'pasted-' + randomUUID() + ext;
  const target = path.join(assetsDir, fileName);
  await writeFile(target, bytes, { flag: 'wx', mode: 0o644 });
  return {
    status: 201,
    body: { src: 'assets/' + fileName, mime: contentType, size: bytes.length },
  };
}

/** @param {unknown} src */
function normalizeAssetFileName(src) {
  if (typeof src !== 'string' || !src.startsWith('assets/')) return null;
  const name = src.slice('assets/'.length);
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) return null;
  return name;
}

/**
 * 清理 canvas/assets/ 下不再被画布元素引用且不在待恢复撤销栈中的孤儿图片文件。
 */
/**
 * @param {{ projectDir: string, descDir: string, scenes?: Array<Record<string, unknown>>, elements?: any[], protectedSrcs?: string[], targetSrcs?: string[] | null, minAgeMs?: number, skipFramesAndFigma?: boolean }} options
 */
export async function cleanupOrphanAssets({
  projectDir,
  descDir,
  scenes = [],
  elements = [],
  protectedSrcs = [],
  targetSrcs = null,
  minAgeMs = 5000,
  skipFramesAndFigma = false,
}) {
  const project = await realpath(projectDir);
  const expectedDesc = path.join(project, 'canvas');
  if (await realpath(descDir) !== expectedDesc) {
    return { status: 403, body: { message: '项目描述目录无效' } };
  }
  const assetsDir = path.join(expectedDesc, 'assets');
  let dirStat = null;
  try {
    dirStat = await lstat(assetsDir);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') throw error;
  }
  if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory() || await realpath(assetsDir) !== assetsDir)) {
    return { status: 403, body: { message: '素材目录路径无效' } };
  }

  /** @type {string[]} */
  const removed = [];
  if (dirStat) {
    const referenced = new Set();
    for (const el of elements ?? []) {
      if (el?.kind === 'image') {
        const name = normalizeAssetFileName(el.src);
        if (name) referenced.add(name);
      }
    }
    const protectedNames = new Set();
    for (const src of protectedSrcs ?? []) {
      const name = normalizeAssetFileName(src);
      if (name) protectedNames.add(name);
    }

    const targeted = Array.isArray(targetSrcs);
    /** @type {string[]} */
    const candidates = targeted
      ? [...new Set(targetSrcs.map(normalizeAssetFileName).filter(/** @type {(v: string | null) => v is string} */ (v => v !== null)))]
      : (await readdir(assetsDir, { withFileTypes: true }))
        .filter(entry => entry.isFile() && entry.name.startsWith('pasted-'))
        .map(entry => entry.name);

    const now = Date.now();
    for (const fileName of candidates) {
      if (referenced.has(fileName) || protectedNames.has(fileName)) continue;
      const target = path.join(assetsDir, fileName);
      let stat;
      try {
        stat = await lstat(target);
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') continue;
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      if (!targeted && minAgeMs > 0 && now - stat.mtimeMs < minAgeMs) continue;
      await unlink(target);
      removed.push('assets/' + fileName);
    }
  }

  if (!skipFramesAndFigma) {
    const extraRemoved = await cleanupOrphanFramesAndFigmaAssets({
      expectedDesc,
      scenes,
      elements,
      protectedSrcs,
      targetSrcs,
      minAgeMs,
    });
    removed.push(...extraRemoved);
  }
  return { status: 200, body: { removed } };
}

/**
 * 处理 POST /api/assets/cleanup 请求：校验同源并清理无引用且不在撤销栈中的孤儿图片。
 */
/**
 * @param {import('node:http').IncomingMessage} request
 * @param {{ projectDir: string, descDir: string, origin: string, load: () => Promise<any>, readJson: (req: import('node:http').IncomingMessage) => Promise<any>, verifyPageToken?: ((token: string) => boolean) | null, verifyControlToken?: ((token: string) => boolean) | null, verifyAgentToken?: ((token: string) => unknown) | null, requirePageToken?: boolean, hasActiveFigmaImport?: (() => boolean) | boolean }} context
 */
export async function handleAssetCleanup(request, {
  projectDir, descDir, origin, load, readJson,
  verifyPageToken = null, verifyControlToken = null, verifyAgentToken = null, requirePageToken = true,
  hasActiveFigmaImport = false,
}) {
  if (request.method !== 'POST') {
    return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
  }
  const auth = authorizeLocalProtectedRequest(request, origin, {
    verifyControlToken, verifyAgentToken, verifyPageToken, requirePageToken, requireOrigin: true, crossSiteMessage: '跨站请求被拒绝',
  });
  if (!auth.ok) return { status: auth.status, body: auth.body };
  /** @type {any} */
  let payload = {};
  try {
    payload = await readJson(request);
  } catch (error) {
    const status = /** @type {{ status?: unknown }} */ (error)?.status;
    if (!(error instanceof SyntaxError) && status !== 400 && status !== 422) {
      throw error;
    }
    payload = {};
  }
  const loaded = await load();
  const mergedScenes = [
    ...(Array.isArray(loaded?.canvas?.scenes) ? loaded.canvas.scenes : []),
    ...(Array.isArray(loaded?.view?.scenes) ? loaded.view.scenes : []),
  ];
  const mergedElements = [
    ...(Array.isArray(loaded?.canvas?.elements) ? loaded.canvas.elements : []),
    ...(Array.isArray(loaded?.view?.elements) ? loaded.view.elements : []),
  ];
  const activeFigmaImport = typeof hasActiveFigmaImport === 'function'
    ? Boolean(hasActiveFigmaImport())
    : Boolean(hasActiveFigmaImport);
  return cleanupOrphanAssets({
    projectDir,
    descDir,
    scenes: mergedScenes,
    elements: mergedElements,
    protectedSrcs: Array.isArray(payload?.protectedSrcs) ? payload.protectedSrcs : [],
    targetSrcs: Array.isArray(payload?.targetSrcs) ? payload.targetSrcs : null,
    skipFramesAndFigma: activeFigmaImport,
  });
}

/**
 * 统一分发 /api/assets 与 /api/assets/cleanup 请求。
 */
/**
 * @param {import('node:http').IncomingMessage} request
 * @param {string} subpath
 * @param {{ projectDir: string, descDir: string, origin: string, load: () => Promise<any>, readJson: (req: import('node:http').IncomingMessage) => Promise<any>, verifyPageToken?: ((token: string) => boolean) | null, verifyControlToken?: ((token: string) => boolean) | null, verifyAgentToken?: ((token: string) => unknown) | null, requirePageToken?: boolean, hasActiveFigmaImport?: (() => boolean) | boolean }} context
 */
export function handleAssetsRoute(request, subpath, context) {
  if (subpath === '/api/assets/cleanup') return handleAssetCleanup(request, context);
  return uploadCanvasAsset(request, context);
}

/**
 * @param {string} descDir
 * @param {string[]} parts
 */
async function checkedAsset(descDir, parts) {
  const project = await realpath(path.dirname(descDir));
  const expectedBase = path.join(project, 'canvas', 'assets');
  const base = await realpath(path.join(descDir, 'assets'));
  if (base !== expectedBase) return;
  let file = base;
  for (const part of parts) {
    file = path.join(file, part);
    if ((await lstat(file)).isSymbolicLink()) return;
  }
  if (!within(base, file) || await realpath(file) !== file) return;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    const named = await lstat(file);
    if (opened.isFile() && named.dev === opened.dev && named.ino === opened.ino && await realpath(file) === file) {
      return handle;
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
}

/**
 * @param {import('node:http').ServerResponse} response
 * @param {string} descDir
 * @param {string[]} parts
 * @param {{ send: (res: import('node:http').ServerResponse, status: number, message: string) => any, types: Record<string, string> }} helpers
 */
export async function serveAsset(response, descDir, parts, { send, types }) {
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..' || /[\\\p{Cc}]/u.test(part))) {
    return send(response, 403, '素材路径无效');
  }
  let handle;
  try {
    handle = await checkedAsset(descDir, parts);
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error)?.code ?? '';
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(code)) return send(response, 404, '素材不存在');
    throw error;
  }
  if (!handle) return send(response, 403, '素材路径无效');
  const type = types[path.extname(parts.at(-1) ?? '').toLowerCase()];
  const isImage = type?.startsWith('image/');
  response.writeHead(200, {
    'Content-Type': isImage ? type : 'application/octet-stream',
    'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    'Cross-Origin-Resource-Policy': 'same-origin',
    ...(!isImage && { 'Content-Disposition': 'attachment' }),
  });
  await pipeline(handle.createReadStream(), response);
}
