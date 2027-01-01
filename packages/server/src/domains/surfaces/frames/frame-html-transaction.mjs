// @ts-check
/**
 * Frame HTML 两阶段准备、统一锁原子落盘与逆序回滚引擎：
 * - 纯内存准备阶段（`prepareBoardFrameSource` / `prepareBatchFrameSources`）：零写盘校验 frameId/path/html/expectedEtag 与记录旧快照；
 * - 原子提交阶段（`commitPreparedFrames`）：持 `acquireProjectDocsLock(..., ['frames'])` 写盘，任一失败自动逆序回滚；
 * - `readBoardFrameEtags`：批量读取画布中所有本地 Frame 画板的当前 ETag。
 */

import { mkdir, readFile, unlink } from 'node:fs/promises';
import { isFrameSource } from '@miyoo/schema/surface-model';
import { acquireProjectDocsLock } from '../../storage/mutation-coordinator.mjs';
import {
  atomicWriteFile,
  buildBlankFrameHtml,
  computeFrameEtag,
  createFrameStoreError,
  FRAME_ID_RE,
  FRAMES_DIR_NAME,
  generateFrameId,
  isValidFrameId,
  matchesFrameEtag,
  MAX_FRAME_HTML_BYTES,
  readFrameHtml,
  resolveFrameHtmlPath,
} from './frame-html-store.mjs';

const FRAME_REL_PATH_RE = /^frames\/(frame-[a-z0-9][a-z0-9_-]{1,56})\.html$/;

/**
 * @typedef {{
 *   boardId: string,
 *   frameId: string,
 *   path: string,
 *   framesDir: string,
 *   filePath: string,
 *   existed: boolean,
 *   beforeHtml: string | null,
 *   beforeEtag: string | null,
 *   expectedEtag: string | null,
 *   nextHtml: string | null,
 *   nextEtag: string | null,
 * }} PreparedFrameWrite
 */

/** @param {unknown} html */
function validateFrameHtmlInput(html) {
  if (typeof html !== 'string' || !html.trim()) {
    throw createFrameStoreError(400, 'FRAME_HTML_INVALID', 'Frame html 必须为非空字符串');
  }
  if (Buffer.byteLength(html, 'utf8') > MAX_FRAME_HTML_BYTES) {
    throw createFrameStoreError(413, 'FRAME_HTML_TOO_LARGE', `Frame HTML 大小超过上限（${MAX_FRAME_HTML_BYTES} 字节）`);
  }
}

/**
 * @param {Record<string, unknown>} src
 * @param {Record<string, unknown>} boardArgs
 * @param {{ source?: Record<string, unknown> } | null} existingBoard
 */
function resolveTargetFrameId(src, boardArgs, existingBoard) {
  if (src.frameId !== undefined) {
    if (!isValidFrameId(src.frameId)) {
      throw createFrameStoreError(400, 'FRAME_ID_INVALID', `frameId 格式无效（须匹配 ${FRAME_ID_RE}）`);
    }
    return src.frameId;
  }
  if (typeof src.path === 'string') {
    const m = FRAME_REL_PATH_RE.exec(src.path);
    if (!m) throw createFrameStoreError(400, 'FRAME_PATH_INVALID', 'frame path 格式无效（须为 frames/frame-*.html）');
    return m[1];
  }
  if (isFrameSource(existingBoard?.source) && isValidFrameId(existingBoard.source.frameId)) {
    return existingBoard.source.frameId;
  }
  return generateFrameId(typeof boardArgs.boardId === 'string' ? boardArgs.boardId : 'frame');
}

/** @param {Array<{ frameId?: string, etag?: string }>} frameResults */
export function collectFrameEtagsMap(frameResults) {
  /** @type {Record<string, string>} */
  const map = {};
  for (const fr of frameResults ?? []) {
    if (fr?.frameId && fr?.etag) map[fr.frameId] = fr.etag;
  }
  return Object.keys(map).length ? map : null;
}

/** @param {Array<{ args?: { source?: unknown } }>} ops */
export function hasPendingFrameOps(ops) {
  return Array.isArray(ops) && ops.some(op => isFrameSource(op?.args?.source));
}

/** @param {{ source?: unknown } | null | undefined} body */
export function isBoardFramePayload(body) {
  return isFrameSource(body?.source);
}

/**
 * 纯内存/只读准备画板 Frame 写入计划（不写盘）：校验 frameId/path/html/expectedEtag、归一化 source 并记录变更前快照。
 * @param {string} descDir
 * @param {Record<string, unknown>} boardArgs
 * @param {{ existingBoard?: { source?: Record<string, unknown> } | null, stagedByFrameId?: Map<string, PreparedFrameWrite> | null }} [opts]
 * @returns {Promise<{ args: Record<string, unknown>, pendingFrame: PreparedFrameWrite | null }>}
 */
export async function prepareBoardFrameSource(descDir, boardArgs, { existingBoard = null, stagedByFrameId = null } = {}) {
  const src = boardArgs?.source;
  if (!isFrameSource(src)) {
    return { args: boardArgs, pendingFrame: null };
  }
  const targetFrameId = resolveTargetFrameId(src, boardArgs, existingBoard);
  const expectedRelPath = `${FRAMES_DIR_NAME}/${targetFrameId}.html`;
  if (src.path !== undefined && src.path !== expectedRelPath) {
    throw createFrameStoreError(400, 'FRAME_PATH_MISMATCH', `frame path 必须与 frameId 对应（期望 ${expectedRelPath}）`);
  }
  if (src.html !== undefined) validateFrameHtmlInput(src.html);

  const resolved = await resolveFrameHtmlPath(descDir, targetFrameId, { mustExist: false });
  const staged = stagedByFrameId?.get(targetFrameId) ?? null;
  const existed = staged ? true : resolved.exists;
  let beforeHtml = staged ? (staged.nextHtml ?? staged.beforeHtml) : null;
  let beforeEtag = staged ? (staged.nextEtag ?? staged.beforeEtag) : null;
  if (!staged && resolved.exists) {
    beforeHtml = await readFile(resolved.filePath, 'utf8');
    beforeEtag = computeFrameEtag(beforeHtml);
  }

  const expectedEtag = typeof src.expectedEtag === 'string' && src.expectedEtag.trim() ? src.expectedEtag.trim() : null;
  if (expectedEtag && beforeEtag && !matchesFrameEtag(expectedEtag, beforeEtag)) {
    throw Object.assign(
      createFrameStoreError(409, 'FRAME_ETAG_CONFLICT', 'Frame HTML 已被外部修改，请刷新后重试'),
      { currentEtag: beforeEtag },
    );
  }

  const deviceObj = typeof boardArgs.device === 'object' && boardArgs.device && !Array.isArray(boardArgs.device)
    ? /** @type {{ w?: number, h?: number }} */ (boardArgs.device)
    : null;
  const nextHtml = src.html !== undefined
    ? /** @type {string} */ (src.html)
    : (existed ? null : buildBlankFrameHtml({
        ...(typeof boardArgs.title === 'string' ? { title: boardArgs.title } : {}),
        ...(deviceObj ? { width: deviceObj.w, height: deviceObj.h } : {}),
      }));
  const nextEtag = nextHtml !== null ? computeFrameEtag(nextHtml) : beforeEtag;

  /** @type {PreparedFrameWrite} */
  const pendingFrame = {
    boardId: String(boardArgs.boardId ?? ''),
    frameId: resolved.frameId,
    path: resolved.relativePath,
    framesDir: resolved.framesDir,
    filePath: resolved.filePath,
    existed: resolved.exists,
    beforeHtml,
    beforeEtag,
    expectedEtag,
    nextHtml,
    nextEtag,
  };
  stagedByFrameId?.set(resolved.frameId, pendingFrame);

  const normalizedSource = {
    kind: 'frame',
    frameId: resolved.frameId,
    path: resolved.relativePath,
    origin: src.origin === 'figma' ? 'figma' : 'manual',
    ...(src.figma && typeof src.figma === 'object' ? { figma: src.figma } : {}),
  };
  return { args: { ...boardArgs, source: normalizedSource }, pendingFrame };
}

/**
 * 批量纯内存准备 `ops` 中全部 `upsert_board` 的 Frame 写入计划（零写盘）。
 * @param {string} descDir
 * @param {Array<{ tool: string, args: Record<string, unknown> }>} ops
 * @param {{ priorCanvas?: { scenes?: Array<{ id?: string, source?: Record<string, unknown> }> } | null }} [opts]
 */
export async function prepareBatchFrameSources(descDir, ops, { priorCanvas = null } = {}) {
  const scenesById = new Map((priorCanvas?.scenes ?? []).map(s => [s?.id, s]));
  /** @type {Map<string, PreparedFrameWrite>} */
  const stagedByFrameId = new Map();
  /** @type {Array<{ tool: string, args: Record<string, unknown> }>} */
  const normalizedOps = [];
  /** @type {PreparedFrameWrite[]} */
  const pendingFrames = [];
  for (const op of ops) {
    const norm = op.tool.startsWith('miyoo_') ? op.tool : `miyoo_${op.tool}`;
    if (norm === 'miyoo_upsert_board' && isFrameSource(op.args?.source)) {
      const existingBoard = typeof op.args.boardId === 'string' ? (scenesById.get(op.args.boardId) ?? null) : null;
      const { args: nextArgs, pendingFrame } = await prepareBoardFrameSource(descDir, op.args, { existingBoard, stagedByFrameId });
      normalizedOps.push({ tool: op.tool, args: nextArgs });
      if (pendingFrame) pendingFrames.push(pendingFrame);
      continue;
    }
    normalizedOps.push(op);
  }
  return { ops: normalizedOps, pendingFrames };
}

/**
 * 按逆序完整回滚已落盘的 Frame HTML（新建的删除，覆写的恢复旧内容）。
 * @param {Array<{ filePath: string, existed: boolean, beforeHtml: string | null }>} writtenRecords
 */
export async function rollbackCommittedFrames(writtenRecords) {
  for (let i = writtenRecords.length - 1; i >= 0; i -= 1) {
    const rec = writtenRecords[i];
    if (rec.existed && typeof rec.beforeHtml === 'string') {
      await atomicWriteFile(rec.filePath, rec.beforeHtml);
    } else if (!rec.existed) {
      try {
        await unlink(rec.filePath);
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') throw error;
      }
    }
  }
}

/**
 * 在统一写盘锁内原子落盘已校验的 Frame 写入计划；任一步失败立即按逆序完整回滚，同时返回 `rollback` 句柄供下游事务失败回滚。
 * @param {string} descDir
 * @param {PreparedFrameWrite[]} pendingFrames
 * @param {{ projectDir?: string | null }} [opts]
 */
export async function commitPreparedFrames(descDir, pendingFrames, { projectDir = null } = {}) {
  if (!Array.isArray(pendingFrames) || pendingFrames.length === 0) {
    return {
      frameResults: /** @type {Array<{ boardId: string, frameId: string, path: string, etag: string, created: boolean, updated: boolean }>} */ ([]),
      frameDiffs: /** @type {Array<{ frameId: string, path: string, beforeHtml: string | null, afterHtml: string, beforeEtag: string | null, afterEtag: string }>} */ ([]),
      rollback: async () => {},
    };
  }
  return acquireProjectDocsLock(projectDir || descDir, ['frames'], async () => {
    /** @type {Array<{ filePath: string, existed: boolean, beforeHtml: string | null }>} */
    const writtenRecords = [];
    /** @type {Set<string>} */
    const recordedPaths = new Set();
    /** @type {Array<{ boardId: string, frameId: string, path: string, etag: string, created: boolean, updated: boolean }>} */
    const frameResults = [];
    /** @type {Map<string, { frameId: string, path: string, beforeHtml: string | null, afterHtml: string, beforeEtag: string | null, afterEtag: string }>} */
    const diffByFrameId = new Map();
    try {
      for (const pf of pendingFrames) {
        const resolved = await resolveFrameHtmlPath(descDir, pf.frameId, { mustExist: false });
        const diskExists = resolved.exists;
        const diskHtml = diskExists ? await readFile(resolved.filePath, 'utf8') : null;
        const diskEtag = diskHtml !== null ? computeFrameEtag(diskHtml) : null;
        if (pf.expectedEtag && diskEtag && !matchesFrameEtag(pf.expectedEtag, diskEtag)) {
          throw Object.assign(
            createFrameStoreError(409, 'FRAME_ETAG_CONFLICT', 'Frame HTML 已被外部修改，请刷新后重试'),
            { currentEtag: diskEtag },
          );
        }
        if (pf.nextHtml === null || (diskExists && diskHtml === pf.nextHtml)) {
          frameResults.push({
            boardId: pf.boardId,
            frameId: resolved.frameId,
            path: resolved.relativePath,
            etag: diskEtag ?? pf.beforeEtag ?? '',
            created: false,
            updated: false,
          });
          continue;
        }
        await mkdir(resolved.framesDir, { recursive: true });
        if (!recordedPaths.has(resolved.filePath)) {
          recordedPaths.add(resolved.filePath);
          writtenRecords.push({ filePath: resolved.filePath, existed: diskExists, beforeHtml: diskHtml });
        }
        await atomicWriteFile(resolved.filePath, pf.nextHtml);
        const afterEtag = computeFrameEtag(pf.nextHtml);
        frameResults.push({
          boardId: pf.boardId,
          frameId: resolved.frameId,
          path: resolved.relativePath,
          etag: afterEtag,
          created: !diskExists,
          updated: diskExists,
        });
        const prevDiff = diffByFrameId.get(resolved.frameId);
        diffByFrameId.set(resolved.frameId, {
          frameId: resolved.frameId,
          path: resolved.relativePath,
          beforeHtml: prevDiff ? prevDiff.beforeHtml : diskHtml,
          afterHtml: pf.nextHtml,
          beforeEtag: prevDiff ? prevDiff.beforeEtag : diskEtag,
          afterEtag,
        });
      }
    } catch (error) {
      try { await rollbackCommittedFrames(writtenRecords); } catch { /* 忽略回滚清理异常 */ }
      throw error;
    }
    const frameDiffs = [...diffByFrameId.values()].filter(d => d.beforeHtml !== d.afterHtml);
    return {
      frameResults,
      frameDiffs,
      rollback: () => rollbackCommittedFrames(writtenRecords),
    };
  });
}

/**
 * 批量读取画布中所有 Frame 画板对应的当前 ETag（供 `/api/canvas` 初始透出，缺失文件静默忽略）。
 * @param {string} descDir
 * @param {Array<{ source?: Record<string, unknown> }>} scenes
 * @returns {Promise<Record<string, string>>}
 */
export async function readBoardFrameEtags(descDir, scenes) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!descDir || !Array.isArray(scenes) || scenes.length === 0) return out;
  /** @type {Set<string>} */
  const frameIds = new Set();
  for (const scene of scenes) {
    const src = scene?.source;
    if (isFrameSource(src) && isValidFrameId(src.frameId)) frameIds.add(src.frameId);
  }
  await Promise.all([...frameIds].map(async frameId => {
    try {
      const loaded = await readFrameHtml(descDir, frameId);
      out[frameId] = loaded.etag;
    } catch { /* 缺失或不可读 Frame 不阻断画布加载 */ }
  }));
  return out;
}

/**
 * 校验并落盘画板 `source.kind === 'frame'` 对应的 HTML 文件，返回合规的 `canvas.json` source 与 ETag。
 * @param {string} descDir
 * @param {Record<string, unknown>} boardArgs
 * @param {{ existingBoard?: { source?: Record<string, unknown> } | null, projectDir?: string | null }} [opts]
 */
export async function materializeBoardFrameSource(descDir, boardArgs, { existingBoard = null, projectDir = null } = {}) {
  const { args, pendingFrame } = await prepareBoardFrameSource(descDir, boardArgs, { existingBoard });
  if (!pendingFrame) return { args, frameResult: null };
  const { frameResults } = await commitPreparedFrames(descDir, [pendingFrame], { projectDir });
  return { args, frameResult: frameResults[0] ?? null };
}

/**
 * 批量校验并落盘 `ops` 中全部 `upsert_board` 的 `source.kind === 'frame'` HTML 文件。
 * @param {string} descDir
 * @param {Array<{ tool: string, args: Record<string, unknown> }>} ops
 * @param {{ priorCanvas?: { scenes?: Array<{ id?: string, source?: Record<string, unknown> }> } | null, projectDir?: string | null }} [opts]
 */
export async function materializeBatchFrameSources(descDir, ops, { priorCanvas = null, projectDir = null } = {}) {
  const { ops: normalizedOps, pendingFrames } = await prepareBatchFrameSources(descDir, ops, { priorCanvas });
  const { frameResults } = await commitPreparedFrames(descDir, pendingFrames, { projectDir });
  return { ops: normalizedOps, frameResults };
}
