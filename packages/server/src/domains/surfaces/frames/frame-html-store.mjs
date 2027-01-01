// @ts-check
/**
 * 本地托管 HTML Frame 文件存储引擎：
 * 强校验 frameId、禁路径穿越与符号链接、原子写盘（.tmp + rename）、安全 HTML5 模板生成。
 */

import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isFrameSource } from '@miyoo/schema/surface-model';
import { acquireProjectDocsLock } from '../../storage/mutation-coordinator.mjs';
import { within } from '../../kernel/project-location.mjs';

export const FRAME_ID_RE = /^frame-[a-z0-9][a-z0-9_-]{1,56}$/;
export const FRAMES_DIR_NAME = 'frames';
export const MAX_FRAME_HTML_BYTES = 512 * 1024;
const FRAME_REL_PATH_RE = /^frames\/(frame-[a-z0-9][a-z0-9_-]{1,56})\.html$/;

const MIN_FRAME_WIDTH = 100;
const MAX_FRAME_WIDTH = 4096;
const MIN_FRAME_HEIGHT = 100;
const MAX_FRAME_HEIGHT = 8192;
const DEFAULT_FRAME_WIDTH = 390;
const DEFAULT_FRAME_HEIGHT = 844;
const DEFAULT_FRAME_BG = '#ffffff';
const SAFE_BG_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\([0-9.,%\s/+-]{1,64}\)|transparent|[a-zA-Z]{3,24})$/;

/**
 * 构造带 HTTP 状态码和错误码的业务异常。
 * @param {number} status
 * @param {string} code
 * @param {string} message
 */
export function createFrameStoreError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

/** @param {unknown} frameId @returns {frameId is string} */
export function isValidFrameId(frameId) {
  return typeof frameId === 'string' && FRAME_ID_RE.test(frameId);
}

/** @param {string} [prefix] */
export function generateFrameId(prefix = 'frame') {
  const cleanPrefix = typeof prefix === 'string'
    ? prefix.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
    : 'frame';
  const base = cleanPrefix && cleanPrefix.startsWith('frame-')
    ? cleanPrefix
    : `frame-${cleanPrefix && cleanPrefix !== 'frame' ? `${cleanPrefix}-` : ''}`;
  const suffix = randomBytes(6).toString('hex');
  const candidate = `${base.replace(/-+$/, '')}-${suffix}`.slice(0, 62);
  return FRAME_ID_RE.test(candidate) ? candidate : `frame-${suffix}`;
}

/** @param {unknown} value */
export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** @param {unknown} value */
export function unescapeHtmlAttr(value) {
  return String(value ?? '')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

/** @param {string | Buffer} content */
export function computeFrameEtag(content) {
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const hash = createHash('sha256').update(buf).digest('hex').slice(0, 16);
  return `W/"${buf.length.toString(16)}-${hash}"`;
}

/** @param {string} raw */
function normalizeEtagToken(raw) {
  const trimmed = raw.trim();
  const withoutWeak = trimmed.startsWith('W/') || trimmed.startsWith('w/') ? trimmed.slice(2).trim() : trimmed;
  return withoutWeak.replace(/^"(.*)"$/, '$1');
}

/**
 * 校验请求携带的 If-Match / expectedEtag 是否匹配当前 Frame ETag。
 * @param {unknown} expectedEtag
 * @param {string} currentEtag
 */
export function matchesFrameEtag(expectedEtag, currentEtag) {
  if (typeof expectedEtag !== 'string' || !expectedEtag.trim()) return true;
  const raw = expectedEtag.trim();
  if (raw === '*') return true;
  const target = normalizeEtagToken(currentEtag);
  return raw.split(',').some(part => {
    const token = part.trim();
    return token === '*' || token === currentEtag || normalizeEtagToken(token) === target;
  });
}

/**
 * 校验路径不是符号链接；若不存在则返回 null。
 * @param {string} targetPath
 */
async function lstatOrNull(targetPath) {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * 安全解析 `descDir/frames/<frameId>.html` 绝对路径：
 * 1. 强校验 `frameId` 正则，拦截 `..`、斜杠、空字节与非法字符；
 * 2. 校验 `descDir`、`frames/` 目录及目标文件均非符号链接；
 * 3. 通过 `within` + `realpath` 双重防线防止符号链接逃逸。
 * @param {string} descDir
 * @param {unknown} frameId
 * @param {{ mustExist?: boolean }} [options]
 * @returns {Promise<{ frameId: string, relativePath: string, framesDir: string, filePath: string, exists: boolean }>}
 */
export async function resolveFrameHtmlPath(descDir, frameId, { mustExist = false } = {}) {
  if (typeof descDir !== 'string' || !descDir.trim()) {
    throw createFrameStoreError(400, 'DESC_DIR_INVALID', '无效的画布描述目录');
  }
  if (!isValidFrameId(frameId)) {
    throw createFrameStoreError(400, 'FRAME_ID_INVALID', 'frameId 格式无效');
  }

  const descResolved = path.resolve(descDir);
  const descStat = await lstatOrNull(descResolved);
  if (!descStat) {
    throw createFrameStoreError(404, 'DESC_DIR_NOT_FOUND', '画布描述目录不存在');
  }
  if (descStat.isSymbolicLink() || !descStat.isDirectory()) {
    throw createFrameStoreError(403, 'SYMLINK_FORBIDDEN', '禁止通过符号链接访问画布目录');
  }
  const descReal = await realpath(descResolved);

  const framesDir = path.join(descReal, FRAMES_DIR_NAME);
  if (!within(descReal, framesDir)) {
    throw createFrameStoreError(403, 'PATH_FORBIDDEN', '禁止访问越界目录');
  }
  const framesStat = await lstatOrNull(framesDir);
  if (framesStat) {
    if (framesStat.isSymbolicLink() || !framesStat.isDirectory()) {
      throw createFrameStoreError(403, 'SYMLINK_FORBIDDEN', 'frames 目录禁止为符号链接');
    }
    const framesReal = await realpath(framesDir);
    if (!within(descReal, framesReal)) {
      throw createFrameStoreError(403, 'PATH_FORBIDDEN', 'frames 目录越界');
    }
  }

  const relativePath = `${FRAMES_DIR_NAME}/${frameId}.html`;
  const filePath = path.join(framesDir, `${frameId}.html`);
  if (!within(framesDir, filePath) || !within(descReal, filePath)) {
    throw createFrameStoreError(403, 'PATH_FORBIDDEN', 'frame 文件路径越界');
  }

  const fileStat = await lstatOrNull(filePath);
  if (fileStat) {
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw createFrameStoreError(403, 'SYMLINK_FORBIDDEN', 'frame 文件禁止为符号链接');
    }
    const fileReal = await realpath(filePath);
    if (!within(framesDir, fileReal) || !within(descReal, fileReal)) {
      throw createFrameStoreError(403, 'PATH_FORBIDDEN', 'frame 文件真实路径越界');
    }
  } else if (mustExist) {
    throw createFrameStoreError(404, 'FRAME_NOT_FOUND', '目标 Frame HTML 不存在');
  }

  return {
    frameId,
    relativePath,
    framesDir,
    filePath,
    exists: Boolean(fileStat),
  };
}

/**
 * 同目录临时文件 + rename 原子写盘，异常时自动清理临时文件。
 * @param {string} filePath
 * @param {string} content
 */
export async function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o644 });
    await rename(tmpPath, filePath);
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch { /* 清理失败忽略 */ }
    throw error;
  }
}

/**
 * 夹取数值至允许范围，非法时返回默认值。
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 */
function clampDim(value, min, max, fallback) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.round(Math.min(max, Math.max(min, num)));
}

/** @param {unknown} value */
function sanitizeBackground(value) {
  if (typeof value !== 'string') return DEFAULT_FRAME_BG;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_BG_COLOR_RE.test(trimmed)) return DEFAULT_FRAME_BG;
  return trimmed;
}

/**
 * 构造干净标准 HTML5 空白 Frame 文档：
 * - 根节点带 `data-miyoo-node="root"`
 * - `</head>` 前预置 `<style id="miyoo-frame-overrides" data-miyoo-json="{}"></style>`
 * - 所有动态文本均经 HTML 转义
 * @param {{ title?: string, width?: number, height?: number, background?: string }} [options]
 */
export function buildBlankFrameHtml({ title, width, height, background } = {}) {
  const safeTitle = escapeHtml(typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : 'Untitled Frame');
  const w = clampDim(width, MIN_FRAME_WIDTH, MAX_FRAME_WIDTH, DEFAULT_FRAME_WIDTH);
  const h = clampDim(height, MIN_FRAME_HEIGHT, MAX_FRAME_HEIGHT, DEFAULT_FRAME_HEIGHT);
  const bg = sanitizeBackground(background);
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${safeTitle}</title>`,
    '  <style>',
    '    *, *::before, *::after { box-sizing: border-box; }',
    '    html, body { margin: 0; padding: 0; width: 100%; height: 100%; }',
    '  </style>',
    '  <style id="miyoo-frame-overrides" data-miyoo-json="{}"></style>',
    '</head>',
    '<body>',
    `  <div data-miyoo-node="root" style="width:${w}px;min-height:${h}px;background-color:${bg};position:relative;"></div>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/**
 * 创建空白 HTML Frame 并原子写盘至 `canvas/frames/<frameId>.html`。
 * @param {string} descDir
 * @param {{ frameId?: string, title?: string, width?: number, height?: number, background?: string }} [options]
 * @returns {Promise<{ frameId: string, path: string, etag: string }>}
 */
export async function createBlankFrameHtml(descDir, options = {}) {
  const frameId = options.frameId !== undefined ? options.frameId : generateFrameId();
  const resolved = await resolveFrameHtmlPath(descDir, frameId, { mustExist: false });
  await mkdir(resolved.framesDir, { recursive: true });
  const html = buildBlankFrameHtml(options);
  await atomicWriteFile(resolved.filePath, html);
  return { frameId: resolved.frameId, path: resolved.relativePath, etag: computeFrameEtag(html) };
}

/**
 * 创建或覆写指定 HTML Frame，强校验 frameId、HTML 大小上限、可选 expectedEtag CAS 并原子写盘。
 * @param {string} descDir
 * @param {{ frameId?: string, html?: string, title?: string, width?: number, height?: number, background?: string, expectedEtag?: string | null }} [options]
 * @returns {Promise<{ frameId: string, path: string, etag: string, created: boolean, updated: boolean }>}
 */
export async function upsertFrameHtml(descDir, options = {}) {
  const frameId = options.frameId !== undefined ? options.frameId : generateFrameId();
  if (options.html !== undefined) {
    if (typeof options.html !== 'string' || !options.html.trim()) {
      throw createFrameStoreError(400, 'FRAME_HTML_INVALID', 'Frame html 必须为非空字符串');
    }
    if (Buffer.byteLength(options.html, 'utf8') > MAX_FRAME_HTML_BYTES) {
      throw createFrameStoreError(413, 'FRAME_HTML_TOO_LARGE', `Frame HTML 大小超过上限（${MAX_FRAME_HTML_BYTES} 字节）`);
    }
  }
  const resolved = await resolveFrameHtmlPath(descDir, frameId, { mustExist: false });
  let existingEtag = null;
  if (resolved.exists) {
    const existingHtml = await readFile(resolved.filePath, 'utf8');
    existingEtag = computeFrameEtag(existingHtml);
    if (typeof options.expectedEtag === 'string' && options.expectedEtag.trim() && !matchesFrameEtag(options.expectedEtag, existingEtag)) {
      throw Object.assign(
        createFrameStoreError(409, 'FRAME_ETAG_CONFLICT', 'Frame HTML 已被外部修改，请刷新后重试'),
        { currentEtag: existingEtag },
      );
    }
    if (options.html === undefined) {
      return { frameId: resolved.frameId, path: resolved.relativePath, etag: existingEtag, created: false, updated: false };
    }
  }
  await mkdir(resolved.framesDir, { recursive: true });
  const finalHtml = options.html !== undefined ? options.html : buildBlankFrameHtml(options);
  await atomicWriteFile(resolved.filePath, finalHtml);
  return {
    frameId: resolved.frameId,
    path: resolved.relativePath,
    etag: computeFrameEtag(finalHtml),
    created: !resolved.exists,
    updated: resolved.exists,
  };
}

/**
 * 校验并落盘画板 `source.kind === 'frame'` 对应的 HTML 文件，返回合规的 `canvas.json` source 与 ETag。
 * @param {string} descDir
 * @param {Record<string, unknown>} boardArgs
 * @param {{ existingBoard?: { source?: Record<string, unknown> } | null, projectDir?: string | null }} [opts]
 */
export async function materializeBoardFrameSource(descDir, boardArgs, { existingBoard = null, projectDir = null } = {}) {
  const src = boardArgs?.source;
  if (!isFrameSource(src)) {
    return { args: boardArgs, frameResult: null };
  }
  let targetFrameId = null;
  if (src.frameId !== undefined) {
    if (!isValidFrameId(src.frameId)) {
      throw createFrameStoreError(400, 'FRAME_ID_INVALID', `frameId 格式无效（须匹配 ${FRAME_ID_RE}）`);
    }
    targetFrameId = src.frameId;
  } else if (typeof src.path === 'string') {
    const m = FRAME_REL_PATH_RE.exec(src.path);
    if (!m) throw createFrameStoreError(400, 'FRAME_PATH_INVALID', 'frame path 格式无效（须为 frames/frame-*.html）');
    targetFrameId = m[1];
  } else if (isFrameSource(existingBoard?.source) && isValidFrameId(existingBoard.source.frameId)) {
    targetFrameId = existingBoard.source.frameId;
  } else {
    targetFrameId = generateFrameId(typeof boardArgs.boardId === 'string' ? boardArgs.boardId : 'frame');
  }

  const expectedRelPath = `${FRAMES_DIR_NAME}/${targetFrameId}.html`;
  if (src.path !== undefined && src.path !== expectedRelPath) {
    throw createFrameStoreError(400, 'FRAME_PATH_MISMATCH', `frame path 必须与 frameId 对应（期望 ${expectedRelPath}）`);
  }

  const deviceObj = typeof boardArgs.device === 'object' && boardArgs.device && !Array.isArray(boardArgs.device)
    ? /** @type {{ w?: number, h?: number }} */ (boardArgs.device)
    : null;
  const frameResult = await acquireProjectDocsLock(projectDir || descDir, ['frames'], () => upsertFrameHtml(descDir, {
    frameId: targetFrameId,
    ...(src.html !== undefined ? { html: /** @type {string} */ (src.html) } : {}),
    ...(typeof boardArgs.title === 'string' ? { title: boardArgs.title } : {}),
    ...(deviceObj ? { width: deviceObj.w, height: deviceObj.h } : {}),
    ...(typeof src.expectedEtag === 'string' ? { expectedEtag: src.expectedEtag } : {}),
  }));

  const normalizedSource = {
    kind: 'frame',
    frameId: frameResult.frameId,
    path: frameResult.path,
    origin: src.origin === 'figma' ? 'figma' : 'manual',
    ...(src.figma && typeof src.figma === 'object' ? { figma: src.figma } : {}),
  };
  return { args: { ...boardArgs, source: normalizedSource }, frameResult };
}

/**
 * 批量校验并落盘 `ops` 中全部 `upsert_board` 的 `source.kind === 'frame'` HTML 文件。
 * @param {string} descDir
 * @param {Array<{ tool: string, args: Record<string, unknown> }>} ops
 * @param {{ priorCanvas?: { scenes?: Array<{ id?: string, source?: Record<string, unknown> }> } | null, projectDir?: string | null }} [opts]
 */
export async function materializeBatchFrameSources(descDir, ops, { priorCanvas = null, projectDir = null } = {}) {
  const scenesById = new Map((priorCanvas?.scenes ?? []).map(s => [s?.id, s]));
  /** @type {Array<{ tool: string, args: Record<string, unknown> }>} */
  const normalizedOps = [];
  /** @type {Array<{ boardId: string, frameId: string, path: string, etag: string, created: boolean, updated: boolean }>} */
  const frameResults = [];
  for (const op of ops) {
    const norm = op.tool.startsWith('miyoo_') ? op.tool : `miyoo_${op.tool}`;
    if (norm === 'miyoo_upsert_board' && isFrameSource(op.args?.source)) {
      const existingBoard = typeof op.args.boardId === 'string' ? (scenesById.get(op.args.boardId) ?? null) : null;
      const { args: nextArgs, frameResult } = await materializeBoardFrameSource(descDir, op.args, { existingBoard, projectDir });
      normalizedOps.push({ tool: op.tool, args: nextArgs });
      if (frameResult) frameResults.push({ boardId: String(op.args.boardId ?? ''), ...frameResult });
      continue;
    }
    normalizedOps.push(op);
  }
  return { ops: normalizedOps, frameResults };
}

/**
 * 读取指定 Frame HTML 原文与弱 ETag。
 * @param {string} descDir
 * @param {string} frameId
 * @returns {Promise<{ frameId: string, path: string, html: string, etag: string }>}
 */
export async function readFrameHtml(descDir, frameId) {
  const resolved = await resolveFrameHtmlPath(descDir, frameId, { mustExist: true });
  const html = await readFile(resolved.filePath, 'utf8');
  return {
    frameId: resolved.frameId,
    path: resolved.relativePath,
    html,
    etag: computeFrameEtag(html),
  };
}

/**
 * 安全删除指定 Frame HTML 文件（不存在时幂等返回 `deleted: false`）。
 * @param {string} descDir
 * @param {string} frameId
 * @returns {Promise<{ frameId: string, deleted: boolean }>}
 */
export async function deleteFrameHtml(descDir, frameId) {
  const resolved = await resolveFrameHtmlPath(descDir, frameId, { mustExist: false });
  if (!resolved.exists) {
    return { frameId: resolved.frameId, deleted: false };
  }
  try {
    await unlink(resolved.filePath);
    return { frameId: resolved.frameId, deleted: true };
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') {
      return { frameId: resolved.frameId, deleted: false };
    }
    throw error;
  }
}
