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

import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { read, SCHEMA_VERSION, StoreError, validateDocument, write } from '@miyoo/schema';
import { createSceneModel } from '@miyoo/schema/layout';

const JOURNAL_FILE = 'layout-write-journal.json';
const MAX_JOURNAL_ENTRIES = 64;
const MAX_KNOWN_ETAGS = 128;

function journalPath(profileDir) {
  return profileDir ? path.join(profileDir, JOURNAL_FILE) : null;
}

/**
 * 由 MCP 或其他合法写入方在写入 `canvas/layout.json` 后记录已知 etag 到本机 profileDir 台账。
 */
export async function recordLayoutWriteJournal(profileDir, etag, source = 'mcp') {
  const file = journalPath(profileDir);
  if (!file || typeof etag !== 'string' || !etag) return;
  try {
    await mkdir(profileDir, { recursive: true });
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
      await unlink(tmp).catch(() => {});
      throw error;
    }
  } catch { /* 本机 profileDir 不可写时静默降级，不影响主写流程。 */ }
}

async function readJournalEtags(profileDir) {
  const file = journalPath(profileDir);
  if (!file) return [];
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(parsed?.entries)) return [];
    return parsed.entries.map(item => item?.etag).filter(etag => typeof etag === 'string' && etag);
  } catch {
    return [];
  }
}

/**
 * 对比变更前后的已有画板世界坐标，返回发生位移的已有画板 ID 列表（排序去重）。
 * 仅格式化空白、调整 view 相机或新增/删除画板不会计入已有画板位移。
 */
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

function isSchemaValid(docName, data) {
  if (data === null || data === undefined) return true;
  return validateDocument(docName, data).every(item => item.level !== 'error');
}

async function readOptionalDocument(file, docName = null) {
  try {
    const result = await read(file);
    if (docName && result?.data && !isSchemaValid(docName, result.data)) {
      return { invalid: true, schemaInvalid: true, etag: result.etag };
    }
    return result;
  } catch (error) {
    if (error.code === 'ENOENT') return { data: null, etag: null };
    if (error instanceof StoreError) return { invalid: true, error };
    return { invalid: true, error };
  }
}

async function safeLayoutFile(descDir) {
  const dirStat = await lstat(descDir);
  if (!dirStat.isDirectory()) {
    throw Object.assign(new Error('描述目录必须位于项目内'), { status: 403 });
  }
  const realDescDir = await realpath(descDir);
  const file = path.join(realDescDir, 'layout.json');
  let entry;
  try { entry = await lstat(file); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (entry && !entry.isFile()) {
    throw Object.assign(new Error('layout.json 必须是普通文件'), { status: 403 });
  }
  return file;
}

export function createLayoutGuard({ descDir, profileDir = null, onChange = null, graceMs = 25 }) {
  const knownEtags = new Set();
  let initialized = false;
  let baseline = null;
  let lastObservedEtag;
  let lastObservedCanvasEtag;
  let pendingKnownCanvas = null;
  let externalState = null;

  const rememberEtag = etag => {
    if (typeof etag !== 'string' || !etag) return;
    knownEtags.delete(etag);
    knownEtags.add(etag);
    while (knownEtags.size > MAX_KNOWN_ETAGS) {
      const oldest = knownEtags.values().next().value;
      knownEtags.delete(oldest);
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

  async function isKnownEtag(etag) {
    if (!etag) return false;
    if (knownEtags.has(etag)) return true;
    const journalEtags = await readJournalEtags(profileDir);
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
    if (layoutRes.invalid) return;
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

  function recordKnownCanvas(canvasData, canvasEtag = undefined) {
    if (!canvasData || !isSchemaValid('canvas', canvasData)) return;
    const cloned = structuredClone(canvasData);
    if (canvasEtag !== undefined) lastObservedCanvasEtag = canvasEtag;
    pendingKnownCanvas = cloned;
    if (baseline) {
      baseline = { ...baseline, canvas: cloned };
    }
  }

  function recordKnownWrite(etag, data, canvas = null) {
    if (!isSchemaValid('layout', data)) return;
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

  function recordKnownPatch(name, etag, data) {
    if (name === 'layout' && etag) recordKnownWrite(etag, data);
    else if (name === 'canvas' && data) recordKnownCanvas(data, etag ?? null);
  }

  async function observe(currentEtag, currentCanvasEtag = undefined) {
    // 若当前已有未决外部变更，先复核其 etag 是否已由并发 MCP 写入补登台账。
    if (externalState && currentEtag === lastObservedEtag) {
      if (externalState.latestEtag && await isKnownEtag(externalState.latestEtag)) {
        const { layoutRes, canvasRes } = await readPair();
        if (!layoutRes.invalid) {
          if (!canvasRes.invalid) lastObservedCanvasEtag = canvasRes.etag;
          baseline = {
            etag: layoutRes.etag,
            data: layoutRes.data ? structuredClone(layoutRes.data) : null,
            canvas: canvasRes.invalid ? (baseline?.canvas ?? null) : (canvasRes.data ? structuredClone(canvasRes.data) : null),
          };
          externalState = null;
          emitChange();
          return true;
        }
      }
      return false;
    }

    if (initialized && currentEtag === lastObservedEtag) {
      if (currentCanvasEtag !== undefined && currentCanvasEtag !== lastObservedCanvasEtag) {
        const canvasRes = await readOptionalDocument(path.join(descDir, 'canvas.json'), 'canvas');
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
    if (layoutRes.invalid) return false;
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
    // 跨进程 MCP 写入 layout.json 后会在毫秒级内补写台账；遇到未知 etag 时短等再复核一次避免误报。
    if (!known && observedEtag !== null && profileDir && graceMs > 0) {
      await delay(graceMs);
      known = await isKnownEtag(observedEtag);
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
export async function handleLayoutGuardRoute(request, { subpath, origin, layoutGuard, onRestored = null }) {
  if (subpath !== '/api/layout/restore-external' && subpath !== '/api/layout/dismiss-external') {
    return null;
  }
  if (request.method !== 'POST') {
    return { status: 405, body: { message: '请求方法不受支持' }, headers: { Allow: 'POST' } };
  }
  if (request.headers.origin !== origin) {
    return { status: 403, body: { code: 'ORIGIN_FORBIDDEN', message: 'Origin 不匹配' } };
  }
  try {
    if (subpath === '/api/layout/restore-external') {
      const res = await layoutGuard.restore();
      if (res.ok) onRestored?.();
      return { status: res.status, body: res };
    }
    const res = await layoutGuard.dismiss();
    return { status: res.status, body: res };
  } catch (error) {
    if (error.code === 'ETAG_CONFLICT') {
      return { status: 409, body: { ok: false, code: 'ETAG_CONFLICT', message: '文件在还原期间再次发生变化，请重试' } };
    }
    const status = Number.isInteger(error.status) ? error.status : 500;
    return { status, body: { ok: false, message: error.message || '还原布局失败' } };
  }
}
