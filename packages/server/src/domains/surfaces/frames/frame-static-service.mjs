// @ts-check
/**
 * 内置跨源 `miyoo-frames` 只读静态服务描述、路径白名单与禁脚本 CSP 构造器。
 * 供 `proxy.mjs` / `cloud-config.mjs`（Wave 2A）挂载受控只读静态托管，严禁暴露 canvas.json 等敏感文档。
 */

import { randomBytes } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { BUILTIN_FRAMES_SERVICE_ID } from '@miyoo/schema/board-subdomain';
import { within } from '../../kernel/project-location.mjs';
import { computeFrameEtag, FRAME_ID_RE } from './frame-html-store.mjs';

export { BUILTIN_FRAMES_SERVICE_ID };

export const FIGMA_ASSET_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.(?:png|jpe?g|webp|svg|gif|avif|woff2?|ttf|otf)$/i;

const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|00)/i;
const SAFE_NONCE_RE = /^[A-Za-z0-9+/=_-]{8,128}$/;

/**
 * 解析并校验 `miyoo-frames` 静态请求路径，仅白名单放行：
 * - `/frames/<validFrameId>.html`
 * - `/assets/figma/<safeFilename>`
 * 严禁访问 `canvas.json`、`changes.json`、`annotations.json`、点文件、路径穿越或编码穿越。
 * @param {unknown} rawPathname
 * @returns {{ kind: 'frame-html', frameId: string, relativePath: string } | { kind: 'figma-asset', filename: string, relativePath: string } | null}
 */
export function parseAllowedFrameStaticPath(rawPathname) {
  if (typeof rawPathname !== 'string' || !rawPathname.startsWith('/')) return null;
  const qIdx = rawPathname.indexOf('?');
  const pathOnly = qIdx === -1 ? rawPathname : rawPathname.slice(0, qIdx);
  if (
    !pathOnly.startsWith('/') ||
    pathOnly.includes('\0') ||
    pathOnly.includes('\\') ||
    pathOnly.includes('..') ||
    ENCODED_TRAVERSAL_RE.test(pathOnly)
  ) {
    return null;
  }

  let decoded;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    return null;
  }
  if (!decoded.startsWith('/') || decoded.includes('\0') || decoded.includes('\\') || decoded.includes('..')) {
    return null;
  }

  const segments = decoded.slice(1).split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) {
    return null;
  }

  if (segments.length === 2 && segments[0] === 'frames') {
    const file = segments[1];
    if (!file.endsWith('.html')) return null;
    const frameId = file.slice(0, -'.html'.length);
    if (!FRAME_ID_RE.test(frameId)) return null;
    return {
      kind: 'frame-html',
      frameId,
      relativePath: `frames/${frameId}.html`,
    };
  }

  if (segments.length === 3 && segments[0] === 'assets' && segments[1] === 'figma') {
    const filename = segments[2];
    if (!FIGMA_ASSET_FILENAME_RE.test(filename) || filename.includes('..')) return null;
    return {
      kind: 'figma-asset',
      filename,
      relativePath: `assets/figma/${filename}`,
    };
  }

  return null;
}

/** @param {unknown} rawPathname */
export function isAllowedFrameStaticPath(rawPathname) {
  return parseAllowedFrameStaticPath(rawPathname) !== null;
}

/**
 * 结合白名单 + `lstat` 禁符号链接 + `realpath` + `within` 安全解析静态文件绝对路径。
 * @param {string} descDir
 * @param {unknown} rawPathname
 * @returns {Promise<
 *   | { ok: true, kind: 'frame-html' | 'figma-asset', filePath: string, relativePath: string, stat: import('node:fs').Stats }
 *   | { ok: false, status: 403 | 404, code: string }
 * >}
 */
export async function resolveFrameStaticFile(descDir, rawPathname) {
  const parsed = parseAllowedFrameStaticPath(rawPathname);
  if (!parsed) {
    return { ok: false, status: 403, code: 'FRAME_PATH_FORBIDDEN' };
  }

  let descReal;
  try {
    const descStat = await lstat(descDir);
    if (descStat.isSymbolicLink() || !descStat.isDirectory()) {
      return { ok: false, status: 403, code: 'SYMLINK_FORBIDDEN' };
    }
    descReal = await realpath(descDir);
  } catch {
    return { ok: false, status: 404, code: 'DESC_DIR_NOT_FOUND' };
  }

  const segments = parsed.relativePath.split('/');
  let cursor = descReal;
  for (let i = 0; i < segments.length; i++) {
    cursor = path.join(cursor, segments[i]);
    if (!within(descReal, cursor)) {
      return { ok: false, status: 403, code: 'PATH_FORBIDDEN' };
    }
    let st;
    try {
      st = await lstat(cursor);
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT' || /** @type {any} */ (error)?.code === 'ENOTDIR') {
        return { ok: false, status: 404, code: 'NOT_FOUND' };
      }
      throw error;
    }
    if (st.isSymbolicLink()) {
      return { ok: false, status: 403, code: 'SYMLINK_FORBIDDEN' };
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      return { ok: false, status: 404, code: 'NOT_FOUND' };
    }
    if (i === segments.length - 1 && !st.isFile()) {
      return { ok: false, status: 403, code: 'NOT_A_FILE' };
    }
  }

  const fileReal = await realpath(cursor);
  if (!within(descReal, fileReal)) {
    return { ok: false, status: 403, code: 'PATH_FORBIDDEN' };
  }
  const fileStat = await lstat(fileReal);
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return { ok: false, status: 403, code: 'SYMLINK_FORBIDDEN' };
  }

  return {
    ok: true,
    kind: parsed.kind,
    filePath: fileReal,
    relativePath: parsed.relativePath,
    stat: fileStat,
  };
}

/**
 * 构造严格禁脚本 CSP 响应头（兼容 `proxy-html-inject.mjs` 注入官方 `bridge.js` 时带入 nonce）。
 * @param {string | null | undefined} [nonce]
 */
export function buildFrameCspHeader(nonce) {
  const validNonce = typeof nonce === 'string' && SAFE_NONCE_RE.test(nonce) ? nonce : null;
  const scriptSrc = validNonce ? `'self' 'nonce-${validNonce}'` : "'self'";
  return [
    "default-src 'none'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

/**
 * 构造内置 `miyoo-frames` 静态资源的受控安全响应头。
 * @param {{ kind?: 'frame-html' | 'figma-asset', nonce?: string | null }} [options]
 * @returns {Record<string, string>}
 */
export function buildFrameStaticResponseHeaders({ kind = 'frame-html', nonce = null } = {}) {
  if (kind === 'figma-asset') {
    return {
      'content-security-policy': "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=3600',
      'referrer-policy': 'no-referrer',
    };
  }
  return {
    'content-security-policy': buildFrameCspHeader(nonce),
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  };
}

/**
 * 构造供 `proxy.mjs` / `cloud-config.mjs` 挂载的内置 `miyoo-frames` 只读静态服务描述。
 * @param {string} descDir
 * @param {{ proxyOrigin?: string, configHash?: string }} [options]
 */
export function createBuiltinFramesStaticService(descDir, { proxyOrigin, configHash } = {}) {
  return {
    id: BUILTIN_FRAMES_SERVICE_ID,
    builtin: true,
    readOnly: true,
    upstreamType: 'static',
    staticRoot: descDir,
    spaFallback: false,
    safeAreaRewrite: false,
    proxy: true,
    ...(proxyOrigin ? { proxyOrigin } : {}),
    ...(configHash ? { configHash } : {}),
    isAllowedPath: isAllowedFrameStaticPath,
    resolveFile: /** @param {string} pathname */ pathname => resolveFrameStaticFile(descDir, pathname),
    buildResponseHeaders: buildFrameStaticResponseHeaders,
  };
}

/**
 * 过滤用户 profile 伪造的 `miyoo-frames` 项，并在提供 `descDir` 时自动追加内置只读静态服务。
 * @param {any[] | null | undefined} rawServices
 * @param {string | null | undefined} descDir
 */
export function mergeBuiltinFramesServices(rawServices, descDir) {
  const list = Array.isArray(rawServices) ? rawServices : [];
  const filtered = list.filter(
    /** @param {any} svc */ svc => svc && (svc.id !== BUILTIN_FRAMES_SERVICE_ID || svc.builtin === true),
  );
  if (typeof descDir === 'string' && descDir && !filtered.some(/** @param {any} svc */ svc => svc.id === BUILTIN_FRAMES_SERVICE_ID)) {
    filtered.push(createBuiltinFramesStaticService(descDir));
  }
  return filtered;
}

/**
 * 统一解析内置受控静态服务（如 `miyoo-frames`）的文件目标与严格安全响应头（含一次性 bridge nonce）。
 * @param {any} service
 * @param {string} rawPath
 * @returns {Promise<
 *   | { ok: true, target: { kind: 'file', filePath: string, stat: import('node:fs').Stats }, bridgeNonce: string | null, headers: Record<string, string> }
 *   | { ok: false, status: 403 | 404, body: string, headers: Record<string, string> }
 * >}
 */
export async function resolveBuiltinStaticRequest(service, rawPath) {
  const resolved = await service.resolveFile(rawPath);
  if (!resolved?.ok) {
    const status = resolved?.status === 403 ? 403 : 404;
    return {
      ok: false,
      status,
      body: status === 403 ? '禁止访问越界路径' : '静态资源不存在',
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    };
  }
  const kind = resolved.kind === 'figma-asset' ? 'figma-asset' : 'frame-html';
  const bridgeNonce = kind === 'frame-html' ? randomBytes(16).toString('base64url') : null;
  let frameEtag = null;
  if (kind === 'frame-html') {
    try {
      frameEtag = computeFrameEtag(await readFile(resolved.filePath));
    } catch { /* 读取竞态忽略 */ }
  }
  const baseHeaders = typeof service.buildResponseHeaders === 'function'
    ? service.buildResponseHeaders({ kind, ...(bridgeNonce ? { nonce: bridgeNonce } : {}) })
    : {};
  const headers = frameEtag ? { ...baseHeaders, etag: frameEtag } : baseHeaders;
  return {
    ok: true,
    target: { kind: 'file', filePath: resolved.filePath, stat: resolved.stat },
    bridgeNonce,
    headers,
  };
}
