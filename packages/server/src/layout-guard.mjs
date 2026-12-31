/**
 * 外部直改 `canvas/layout.json` 检测、变更前快照保留与一键还原。
 *
 * 设计要点：
 * - `canvas/layout.json` 保留在项目仓库内便于团队共享；仅跨进程写入台账落在 `profileDir`。
 * - 通过 SHA-256 etag（内存 knownEtags + profileDir/layout-write-journal.json）可靠区分
 *   画布/MCP 自身写入与外部直改；还原写入前即登记已知 etag，杜绝二次误报。
 * - 连续多次外部直改保留首次变更前的干净快照，并实时重算相对快照的受影响画板数。
 * - 每个项目运行时独立持有实例，天然隔离多项目与多场景。
 */

// @ts-check
import { randomUUID } from 'node:crypto';
import { disposeQuietly, isExpectedErrorCode } from '@miyoo/schema/errors';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { authorizeLocalProtectedRequest } from './domains/security-public/local-trust-auth.mjs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { read, SCHEMA_VERSION, StoreError, validateDocument, write } from './schema-backup.mjs';
import { createSceneModel } from '@miyoo/schema/layout';

const JOURNAL_FILE = 'layout-write-journal.json';
const MAX_JOURNAL_ENTRIES = 64;
const MAX_KNOWN_ETAGS = 128;

function journalPath(/** @type {string | null | undefined} */ profileDir) {
  return profileDir ? path.join(profileDir, JOURNAL_FILE) : null;
}

/**
 * 由 MCP 或其他合法写入方在写入 `canvas/layout.json` 后记录已知 etag 到本机 profileDir 台账。
 */
export async function recordLayoutWriteJournal(/** @type {string | null | undefined} */ profileDir, /** @type {string} */ etag, source = 'mcp') {
  if (!profileDir) return;
  const file = journalPath(profileDir);
  if (!file || typeof etag !== 'string' || !etag) return;
  try {
    await mkdir(profileDir, { recursive: true });
    /** @type {any[]} */
    let entries = [];
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      if (Array.isArray(parsed?.entries)) entries = parsed.entries;
    } catch { /* 台账尚未创建或损坏时重建。 */ }
    const filtered = entries.filter(item => item && typeof item.etag === 'string' && item.etag !== etag);
    filtered.push({ etag, source, ts: Date.now() });
    const trimmed = filtered.slice(-MAX_JOURNAL_ENTRIES);
    const tmp = path.join(profileDir, `.${JOURNAL_FILE}.${randomUUID()}.tmp`);
    await writeFile(tmp, JSON.stringify({ entries: trimmed }) + '\n', { mode: 0o600 });
    try {
      await rename(tmp, file);
    } catch (error) {
      await disposeQuietly(() => unlink(tmp), err => { if (!isExpectedErrorCode(err, ['ENOENT'])) console.error('[miyoo-layout-guard] 清理临时台账失败:', err); });
      throw error;
    }
  } catch { /* 本机 profileDir 不可写时静默降级，不影响主写流程。 */ }
}

async function readJournalEtags(/** @type {string | null | undefined} */ profileDir) {
  const file = journalPath(profileDir);
  if (!file) return [];
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(parsed?.entries)) return [];
    return parsed.entries.map((/** @type {any} */ item) => item?.etag).filter((/** @type {any} */ etag) => typeof etag === 'string' && etag);
  } catch {
    return [];
  }
}

async function readJournalEtagsFromDirs(/** @type {string[]} */ profileDirs) {
  if (!profileDirs?.length) return [];
  const lists = await Promise.all(profileDirs.map(readJournalEtags));
  return lists.flat();
}

function collectAncestorIds(/** @type {string[]} */ ids, /** @type {any[]} */ canvases) {
  /** @type {Map<string, string>} */
  const parents = new Map();
  for (const doc of canvases) {
    if (!doc || typeof doc !== 'object') continue;
    for (const collection of [doc.groups, doc.pages, doc.scenes]) {
      if (!Array.isArray(collection)) continue;
      for (const item of collection) {
        if (item?.id && item?.parent && !parents.has(item.id)) {
          parents.set(item.id, item.parent);
        }
      }
    }
  }
  const ancestors = new Set();
  for (const id of ids) {
    const seen = new Set([id]);
    let cur = parents.get(id);
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      ancestors.add(cur);
      cur = parents.get(cur);
    }
  }
  return ancestors;
}

function restoreContainerOrigin(/** @type {any} */ mergedNode, /** @type {any} */ beforeNode) {
  if (!beforeNode || typeof beforeNode !== 'object') return null;
  if (!Number.isFinite(beforeNode.x) || !Number.isFinite(beforeNode.y)) return null;
  if (mergedNode && mergedNode.x === beforeNode.x && mergedNode.y === beforeNode.y) return null;
  const next = { ...(mergedNode ?? {}), x: beforeNode.x, y: beforeNode.y };
  if (Number.isFinite(beforeNode.w)) {
    next.w = Number.isFinite(mergedNode?.w) ? Math.max(beforeNode.w, mergedNode.w) : beforeNode.w;
  }
  if (Number.isFinite(beforeNode.h)) {
    next.h = Number.isFinite(mergedNode?.h) ? Math.max(beforeNode.h, mergedNode.h) : beforeNode.h;
  }
  return next;
}

/** @param {{ reference: any, currentCanvas: any, afterLayout: any, changedBoardIds: string[] }} params */
function buildProtectedLayout({ reference, currentCanvas, afterLayout, changedBoardIds }) {
  const merged = afterLayout
    ? structuredClone(afterLayout)
    : { schema: reference?.data?.schema ?? SCHEMA_VERSION, nodes: {} };
  if (!merged.schema) merged.schema = reference?.data?.schema ?? SCHEMA_VERSION;
  const mergedNodes = { ...(merged.nodes && typeof merged.nodes === 'object' ? merged.nodes : {}) };
  const beforeNodes = reference?.data?.nodes && typeof reference.data.nodes === 'object'
    ? reference.data.nodes
    : {};
  for (const id of changedBoardIds) {
    if (Object.hasOwn(beforeNodes, id)) {
      mergedNodes[id] = structuredClone(beforeNodes[id]);
    } else {
      delete mergedNodes[id];
    }
  }
  const ancestors = collectAncestorIds(changedBoardIds, [currentCanvas, reference?.canvas]);
  for (const ancestorId of ancestors) {
    if (!Object.hasOwn(beforeNodes, ancestorId)) {
      const mergedNode = mergedNodes[ancestorId];
      if (mergedNode && typeof mergedNode === 'object' && (Object.hasOwn(mergedNode, 'x') || Object.hasOwn(mergedNode, 'y'))) {
        const cleaned = { ...mergedNode };
        delete cleaned.x;
        delete cleaned.y;
        if (Object.keys(cleaned).length) {
          mergedNodes[ancestorId] = { ...cleaned, x: 0, y: 0 };
        } else {
          delete mergedNodes[ancestorId];
        }
      }
      continue;
    }
    const restored = restoreContainerOrigin(mergedNodes[ancestorId], beforeNodes[ancestorId]);
    if (restored) mergedNodes[ancestorId] = restored;
  }
  merged.nodes = mergedNodes;
  return merged;
}

/**
 * 对比变更前后的已有画板世界坐标，返回发生位移的已有画板 ID 列表（排序去重）。
 * 仅格式化空白、调整 view 相机或新增/删除画板不会计入已有画板位移。
 */
/** @param {{ beforeCanvas: any, beforeLayout: any, afterCanvas: any, afterLayout: any, devices?: Record<string, any> }} params */
export function diffLayoutBoardPositions({
  beforeCanvas,
  beforeLayout,
  afterCanvas,
  afterLayout,
  devices = {},
}) {
  const changed = new Set();
  if (beforeCanvas && afterCanvas && Array.isArray(beforeCanvas.scenes) && Array.isArray(afterCanvas.scenes)) {
    const beforeModel = createSceneModel(beforeCanvas, beforeLayout ?? {}, devices);
    const afterModel = createSceneModel(afterCanvas, afterLayout ?? {}, devices);
    for (const [id, beforeBoard] of beforeModel.boards.entries()) {
      const afterBoard = afterModel.boards.get(id);
      if (!afterBoard) continue;
      if (beforeBoard.x !== afterBoard.x || beforeBoard.y !== afterBoard.y) {
        changed.add(id);
      }
    }
    return [...changed].sort();
  }

  const beforeNodes = beforeLayout?.nodes ?? {};
  const afterNodes = afterLayout?.nodes ?? {};
  for (const [id, beforeNode] of Object.entries(beforeNodes)) {
    if (!beforeNode || typeof beforeNode !== 'object') continue;
    const afterNode = afterNodes[id];
    if (!afterNode || afterNode.x !== beforeNode.x || afterNode.y !== beforeNode.y) {
      changed.add(id);
    }
  }
  return [...changed].sort();
}

function isSchemaValid(/** @type {any} */ docName, /** @type {any} */ data) {
  if (data === null || data === undefined) return true;
  return validateDocument(docName, data).every(item => item.level !== 'error');
}

/** @param {string} file @param {string | null} [docName] @returns {Promise<any>} */
async function readOptionalDocument(file, docName = null) {
  try {
    const result = await read(file);
    if (docName && result?.data && !isSchemaValid(docName, result.data)) {
      return { invalid: true, schemaInvalid: true, etag: result.etag };
    }
    return result;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return { data: null, etag: null };
    if (error instanceof StoreError) return { invalid: true, error };
    return { invalid: true, error };
  }
}

async function safeLayoutFile(/** @type {string} */ descDir) {
  const dirStat = await lstat(descDir);
  if (!dirStat.isDirectory()) {
    throw Object.assign(new Error('描述目录必须位于项目内'), { status: 403 });
  }
  const realDescDir = await realpath(descDir);
  const file = path.join(realDescDir, 'layout.json');
  let entry;
  try { entry = await lstat(file); } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') throw error;
  }
  if (entry && !entry.isFile()) {
    throw Object.assign(new Error('layout.json 必须是普通文件'), { status: 403 });
  }
  return file;
}

/** @param {{ descDir: string, profileDir?: string | null, extraProfileDirs?: string[], hasActiveAgent?: (() => boolean) | null, onChange?: ((snap: any) => void) | null, graceMs?: number }} params */
export function createLayoutGuard({ descDir, profileDir = null, extraProfileDirs = [], hasActiveAgent = null, onChange = null, graceMs = 25 }) {
  const journalDirs = [...new Set([profileDir, ...(Array.isArray(extraProfileDirs) ? extraProfileDirs : [])].filter(/** @type {(v: string | null) => v is string} */ (v => Boolean(v))))];
  /** @type {Set<string>} */
  const knownEtags = new Set();
  let initialized = false;
  /** @type {any} */ let baseline = null;
  /** @type {string | null | undefined} */ let lastObservedEtag;
  /** @type {string | null | undefined} */ let lastObservedCanvasEtag;
  /** @type {any} */ let pendingKnownCanvas = null;
  /** @type {any} */ let externalState = null;
  let writeEpoch = 0;
  /** @type {Promise<any>} */ let observeQueue = Promise.resolve();

  const rememberEtag = (/** @type {string | null | undefined} */ etag) => {
    if (typeof etag !== 'string' || !etag) return;
    knownEtags.delete(etag);
    knownEtags.add(etag);
    while (knownEtags.size > MAX_KNOWN_ETAGS) {
      const oldest = knownEtags.values().next().value;
      if (oldest !== undefined) knownEtags.delete(oldest);
    }
  };

  const snapshot = () => {
    if (!externalState) {
      return { active: false, changedCount: 0, changedBoardIds: [], editCount: 0 };
    }
    return {
      active: true,
      changedCount: externalState.changedBoardIds.length,
      changedBoardIds: [...externalState.changedBoardIds],
      editCount: externalState.editCount,
      detectedAt: externalState.detectedAt,
      currentEtag: externalState.latestEtag,
      baselineEtag: externalState.snapshot.etag,
    };
  };

  const emitChange = () => {
    onChange?.(snapshot());
  };

  async function isKnownEtag(/** @type {string | null | undefined} */ etag) {
    if (!etag) return false;
    if (knownEtags.has(etag)) return true;
    const journalEtags = await readJournalEtagsFromDirs(journalDirs);
    for (const item of journalEtags) rememberEtag(item);
    return knownEtags.has(etag);
  }

  async function readPair() {
    const [layoutRes, canvasRes] = await Promise.all([
      readOptionalDocument(path.join(descDir, 'layout.json'), 'layout'),
      readOptionalDocument(path.join(descDir, 'canvas.json'), 'canvas'),
    ]);
    return { layoutRes, canvasRes };
  }

  async function prime() {
    if (initialized) return;
    const { layoutRes, canvasRes } = await readPair();
    if (initialized || layoutRes.invalid) return;
    initialized = true;
    lastObservedEtag = layoutRes.etag;
    if (!canvasRes.invalid) lastObservedCanvasEtag = canvasRes.etag;
    baseline = {
      etag: layoutRes.etag,
      data: layoutRes.data ? structuredClone(layoutRes.data) : null,
      canvas: canvasRes.invalid
        ? (pendingKnownCanvas ? structuredClone(pendingKnownCanvas) : null)
        : (canvasRes.data ? structuredClone(canvasRes.data) : null),
    };
    if (layoutRes.etag) rememberEtag(layoutRes.etag);
  }

  function recordKnownCanvas(/** @type {any} */ canvasData, /** @type {string | null | undefined} */ canvasEtag = undefined) {
    if (!canvasData || !isSchemaValid('canvas', canvasData)) return;
    writeEpoch += 1;
    const cloned = structuredClone(canvasData);
    if (canvasEtag !== undefined) lastObservedCanvasEtag = canvasEtag;
    pendingKnownCanvas = cloned;
    if (baseline) {
      baseline = { ...baseline, canvas: cloned };
    }
  }

  function recordKnownWrite(/** @type {string | null | undefined} */ etag, /** @type {any} */ data, /** @type {any} */ canvas = null) {
    if (!isSchemaValid('layout', data)) return;
    writeEpoch += 1;
    const validCanvas = canvas && isSchemaValid('canvas', canvas) ? structuredClone(canvas) : null;
    rememberEtag(etag);
    initialized = true;
    lastObservedEtag = etag;
    baseline = {
      etag,
      data: data ? structuredClone(data) : null,
      canvas: validCanvas ?? baseline?.canvas ?? (pendingKnownCanvas ? structuredClone(pendingKnownCanvas) : null),
    };
    if (validCanvas) pendingKnownCanvas = validCanvas;
    if (externalState) {
      externalState = null;
      emitChange();
    }
  }

  function recordKnownPatch(/** @type {string} */ name, /** @type {string | null | undefined} */ etag, /** @type {any} */ data) {
    if (name === 'layout' && etag) recordKnownWrite(etag, data);
    else if (name === 'canvas' && data) recordKnownCanvas(data, etag ?? null);
  }

  function observe(/** @type {string | null | undefined} */ currentEtag, /** @type {string | null | undefined} */ currentCanvasEtag = undefined) {
    const next = observeQueue.then(() => runObserve(currentEtag, currentCanvasEtag));
    observeQueue = Promise.resolve(disposeQuietly(next));
    return next;
  }

  async function runObserve(/** @type {string | null | undefined} */ currentEtag, /** @type {string | null | undefined} */ currentCanvasEtag = undefined) {
    const epochAtStart = writeEpoch;
    const isStale = () => writeEpoch !== epochAtStart;

    // 若当前已有未决外部变更，先复核其 etag 是否已由并发 MCP 写入补登台账。
    if (externalState && currentEtag === lastObservedEtag) {
      if (externalState.latestEtag && await isKnownEtag(externalState.latestEtag)) {
        if (isStale()) return false;
        const { layoutRes, canvasRes } = await readPair();
        if (isStale()) return false;
        if (!layoutRes.invalid) {
          if (!canvasRes.invalid) lastObservedCanvasEtag = canvasRes.etag;
          baseline = {
            etag: layoutRes.etag,
            data: layoutRes.data ? structuredClone(layoutRes.data) : null,
            canvas: canvasRes.invalid ? (baseline?.canvas ?? null) : (canvasRes.data ? structuredClone(canvasRes.data) : null),
          };
          if (externalState) {
            externalState = null;
            emitChange();
          }
          return true;
        }
      }
      return false;
    }

    if (initialized && currentEtag === lastObservedEtag) {
      if (currentCanvasEtag !== undefined && currentCanvasEtag !== lastObservedCanvasEtag) {
        const canvasRes = await readOptionalDocument(path.join(descDir, 'canvas.json'), 'canvas');
        if (isStale()) return false;
        if (!canvasRes.invalid) {
          lastObservedCanvasEtag = canvasRes.etag;
          const cloned = canvasRes.data ? structuredClone(canvasRes.data) : null;
          pendingKnownCanvas = cloned;
          if (baseline) baseline = { ...baseline, canvas: cloned };
        }
      }
      return false;
    }

    const { layoutRes, canvasRes } = await readPair();
    if (isStale() || layoutRes.invalid) return false;
    const observedEtag = layoutRes.etag;
    if (!canvasRes.invalid) lastObservedCanvasEtag = canvasRes.etag;
    const currentCanvas = canvasRes.invalid
      ? (baseline?.canvas ?? (pendingKnownCanvas ? structuredClone(pendingKnownCanvas) : null))
      : (canvasRes.data ? structuredClone(canvasRes.data) : null);

    if (!initialized) {
      initialized = true;
      lastObservedEtag = observedEtag;
      baseline = {
        etag: observedEtag,
        data: layoutRes.data ? structuredClone(layoutRes.data) : null,
        canvas: currentCanvas,
      };
      if (observedEtag) rememberEtag(observedEtag);
      return false;
    }

    if (observedEtag === lastObservedEtag) return false;

    let known = observedEtag !== null && await isKnownEtag(observedEtag);
    if (isStale()) return false;
    // 跨进程 MCP 写入 layout.json 后会在毫秒级内补写台账；遇到未知 etag 时短等再复核一次避免误报。
    if (!known && observedEtag !== null && journalDirs.length > 0 && graceMs > 0) {
      await delay(graceMs);
      if (isStale()) return false;
      known = await isKnownEtag(observedEtag);
      if (isStale()) return false;
    }

    lastObservedEtag = observedEtag;

    if (known) {
      baseline = {
        etag: observedEtag,
        data: layoutRes.data ? structuredClone(layoutRes.data) : null,
        canvas: currentCanvas,
      };
      if (externalState) {
        externalState = null;
        emitChange();
        return true;
      }
      return false;
    }

    const reference = externalState ? externalState.snapshot : baseline;
    const changedBoardIds = diffLayoutBoardPositions({
      beforeCanvas: reference?.canvas ?? currentCanvas,
      beforeLayout: reference?.data ?? null,
      afterCanvas: currentCanvas ?? reference?.canvas,
      afterLayout: layoutRes.data ?? null,
    });

    if (!changedBoardIds.length) {
      baseline = {
        etag: observedEtag,
        data: layoutRes.data ? structuredClone(layoutRes.data) : null,
        canvas: currentCanvas,
      };
      if (externalState) {
        externalState = null;
        emitChange();
        return true;
      }
      return false;
    }

    if (typeof hasActiveAgent === 'function') {
      const agentActive = Boolean(hasActiveAgent());
      if (agentActive) {
        const protectedLayout = buildProtectedLayout({
          reference,
          currentCanvas,
          afterLayout: layoutRes.data,
          changedBoardIds,
        });
        const issues = validateDocument('layout', protectedLayout).filter(item => item.level === 'error');
        if (issues.length) {
          console.error('[miyoo-layout-guard] 静默护盘跳过（合并结果未通过校验）:', issues[0].message);
          return false;
        }
        try {
          const layoutFile = await safeLayoutFile(descDir);
          if (isStale()) return false;
          const written = await write(layoutFile, protectedLayout, { expectedEtag: observedEtag });
          if (isStale()) return false;
          recordKnownWrite(written.etag, written.data, currentCanvas);
        } catch (error) {
          const err = /** @type {{ code?: string, message?: string }} */ (error);
          if (err?.code === 'ETAG_CONFLICT') {
            if (!isStale()) lastObservedEtag = reference?.etag;
          } else {
            console.error('[miyoo-layout-guard] 静默护盘写回失败:', err?.message || String(error));
          }
        }
        return false;
      }
      // 无 AI 会话在线时尊重 Git 变动（pull/切分支等），刷新基线且绝不覆写文件。
      baseline = {
        etag: observedEtag,
        data: layoutRes.data ? structuredClone(layoutRes.data) : null,
        canvas: currentCanvas,
      };
      if (observedEtag) rememberEtag(observedEtag);
      if (externalState) {
        externalState = null;
        emitChange();
      }
      return false;
    }

    externalState = {
      snapshot: reference ?? { etag: null, data: null, canvas: currentCanvas },
      latestEtag: observedEtag,
      changedBoardIds,
      editCount: (externalState?.editCount ?? 0) + 1,
      detectedAt: Date.now(),
    };
    emitChange();
    return true;
  }

  async function restore() {
    if (!externalState?.snapshot) {
      return { ok: false, status: 404, message: '当前没有可还原的外部布局改动' };
    }
    const layoutFile = await safeLayoutFile(descDir);
    const { layoutRes, canvasRes } = await readPair();
    if (layoutRes.invalid && !layoutRes.schemaInvalid) {
      return { ok: false, status: 422, message: '当前 layout.json 无法读取，无法安全还原' };
    }
    const restoredCount = externalState.changedBoardIds.length;
    const targetData = externalState.snapshot.data
      ? structuredClone(externalState.snapshot.data)
      : { schema: SCHEMA_VERSION, nodes: {} };
    const issues = validateDocument('layout', targetData).filter(item => item.level === 'error');
    if (issues.length) {
      return { ok: false, status: 422, message: issues[0].message };
    }
    const written = await write(layoutFile, targetData, { expectedEtag: layoutRes.etag });
    const currentCanvas = canvasRes.invalid ? (baseline?.canvas ?? null) : (canvasRes.data ?? null);
    recordKnownWrite(written.etag, written.data, currentCanvas);
    return {
      ok: true,
      status: 200,
      etag: written.etag,
      data: written.data,
      restoredCount,
    };
  }

  async function dismiss() {
    if (!externalState) return { ok: true, status: 200 };
    const { layoutRes, canvasRes } = await readPair();
    writeEpoch += 1;
    if (!layoutRes.invalid) {
      if (layoutRes.etag) rememberEtag(layoutRes.etag);
      lastObservedEtag = layoutRes.etag;
      baseline = {
        etag: layoutRes.etag,
        data: layoutRes.data ? structuredClone(layoutRes.data) : null,
        canvas: canvasRes.invalid ? (baseline?.canvas ?? null) : (canvasRes.data ? structuredClone(canvasRes.data) : null),
      };
    }
    externalState = null;
    emitChange();
    return { ok: true, status: 200 };
  }

  return {
    prime,
    observe,
    recordKnownCanvas,
    recordKnownPatch,
    recordKnownWrite,
    restore,
    dismiss,
    snapshot,
  };
}

/**
 * 处理 `/api/layout/restore-external` 与 `/api/layout/dismiss-external` 路由。
 */
/** @param {any} request @param {{ subpath: string, origin: string, layoutGuard: any, onRestored?: (() => void) | null, verifyPageToken?: ((token: string) => boolean) | null, verifyControlToken?: ((token: string) => boolean) | null, verifyAgentToken?: ((token: string) => unknown) | null, requirePageToken?: boolean }} opts */
export async function handleLayoutGuardRoute(request, {
  subpath, origin, layoutGuard, onRestored = null,
  verifyPageToken = null, verifyControlToken = null, verifyAgentToken = null, requirePageToken = true,
}) {
  if (subpath !== '/api/layout/restore-external' && subpath !== '/api/layout/dismiss-external') return null;
  if (request.method !== 'POST') return { status: 405, body: { message: '请求方法不受支持' }, headers: { Allow: 'POST' } };
  const auth = authorizeLocalProtectedRequest(request, origin, { verifyControlToken, verifyAgentToken, verifyPageToken, requirePageToken, requireOrigin: true });
  if (!auth.ok) return { status: auth.status, body: auth.body };
  try {
    if (subpath === '/api/layout/restore-external') {
      const res = await layoutGuard.restore();
      if (res.ok) onRestored?.();
      return { status: res.status, body: res };
    }
    const res = await layoutGuard.dismiss();
    return { status: res.status, body: res };
  } catch (error) {
    const err = /** @type {{ code?: string, status?: number, message?: string }} */ (error);
    if (err.code === 'ETAG_CONFLICT') {
      return { status: 409, body: { ok: false, code: 'ETAG_CONFLICT', message: '文件在还原期间再次发生变化，请重试' } };
    }
    const status = Number.isInteger(err.status) ? /** @type {number} */ (err.status) : 500;
    return { status, body: { ok: false, message: err.message || '还原布局失败' } };
  }
}
