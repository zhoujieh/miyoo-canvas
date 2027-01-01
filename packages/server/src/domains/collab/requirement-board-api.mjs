// @ts-check
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { withFileLock, writeLockedJson } from '@miyoo/schema';
import {
  METRICS_SNAPSHOTS_FILENAME,
  REQUIREMENT_BOARD_FILENAME,
  REQUIREMENT_BOARD_SCHEMA_VERSION,
  SCHEMA_VERSION_UNSUPPORTED_CODE,
  createEmptyMetricsDoc,
  isUnsupportedRequirementSchemaVersion,
  mergeRequirementBoard,
  normalizeMetricsSnapshotsDoc,
  normalizeRequirementBoard,
  upsertMetricsSnapshotInDoc,
  validateMetricsSnapshotsDoc,
  validateRequirementBoard,
} from '@miyoo/schema/requirement-board';
import { authorizeLocalProtectedRequest } from '../security-public/local-trust-auth.mjs';
import { scrubHostPaths } from '../security-public/security-gateway.mjs';

const MAX_BOARD_BODY_BYTES = 512 * 1024;
const MAX_METRICS_BODY_BYTES = 1024 * 1024;
/** @type {string[]} */
const PUBLIC_HOST_PATH_DIRS = [];

/** @param {string} descDir */
function resolveBoardFiles(descDir) {
  return {
    boardFile: path.join(descDir, REQUIREMENT_BOARD_FILENAME),
    metricsFile: path.join(descDir, METRICS_SNAPSHOTS_FILENAME),
  };
}

/** @param {string} filePath @returns {Promise<any>} */
async function readJsonIfExists(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

/** @param {string} label @param {number} version */
function unsupportedSchemaResult(label, version) {
  return {
    ok: false,
    code: SCHEMA_VERSION_UNSUPPORTED_CODE,
    data: null,
    errors: [`${label} schemaVersion (${version}) 高于当前支持版本 (${REQUIREMENT_BOARD_SCHEMA_VERSION})，仅允许只读访问`],
  };
}

/**
 * @param {any} value
 * @param {string[]} knownDirs
 * @returns {any}
 */
function scrubPublicStrings(value, knownDirs) {
  if (typeof value === 'string') return scrubHostPaths(value, knownDirs);
  if (Array.isArray(value)) return value.map(item => scrubPublicStrings(item, knownDirs));
  if (value && typeof value === 'object') {
    /** @type {Record<string, any>} */
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = scrubPublicStrings(entry, knownDirs);
    }
    return out;
  }
  return value;
}

/** @param {string} descDir */
export async function readRequirementBoardState(descDir) {
  const { boardFile, metricsFile } = resolveBoardFiles(descDir);
  const [rawBoard, rawMetrics] = await Promise.all([
    readJsonIfExists(boardFile),
    readJsonIfExists(metricsFile),
  ]);
  const board = rawBoard ? normalizeRequirementBoard(rawBoard, { strict: false }) : null;
  const metrics = rawMetrics ? normalizeMetricsSnapshotsDoc(rawMetrics, { strict: false }) : createEmptyMetricsDoc();
  return { board, metrics };
}

/**
 * @param {string} descDir
 * @param {any} rawBoard
 * @param {{ merge?: boolean, now?: () => string }} [options]
 */
export async function writeRequirementBoard(descDir, rawBoard, { merge = false, now } = {}) {
  const { boardFile } = resolveBoardFiles(descDir);
  await mkdir(path.dirname(boardFile), { recursive: true });
  return withFileLock(boardFile, async () => {
    const existing = await readJsonIfExists(boardFile);
    if (isUnsupportedRequirementSchemaVersion(existing)) {
      return unsupportedSchemaResult('需求看板', existing.schemaVersion);
    }
    if (isUnsupportedRequirementSchemaVersion(rawBoard)) {
      return unsupportedSchemaResult('需求看板', rawBoard.schemaVersion);
    }
    const candidate = merge ? mergeRequirementBoard(existing, rawBoard, { now }) : rawBoard;
    const checked = validateRequirementBoard(candidate, { now });
    if (!checked.ok) return checked;
    await writeLockedJson(boardFile, checked.data, { holdLock: false });
    return checked;
  });
}

/**
 * @param {string} descDir
 * @param {any} payload
 * @param {{ now?: () => string }} [options]
 */
export async function writeMetricsSnapshots(descDir, payload, { now } = {}) {
  const { metricsFile } = resolveBoardFiles(descDir);
  await mkdir(path.dirname(metricsFile), { recursive: true });
  return withFileLock(metricsFile, async () => {
    const existing = await readJsonIfExists(metricsFile);
    if (isUnsupportedRequirementSchemaVersion(existing)) {
      return unsupportedSchemaResult('指标快照', existing.schemaVersion);
    }
    if (payload && typeof payload === 'object' && payload.snapshot !== undefined) {
      const updated = upsertMetricsSnapshotInDoc(existing, payload.snapshot, { now });
      if (!updated.ok) return updated;
      await writeLockedJson(metricsFile, updated.data, { holdLock: false });
      return updated;
    }
    if (isUnsupportedRequirementSchemaVersion(payload)) {
      return unsupportedSchemaResult('指标快照', payload.schemaVersion);
    }
    const candidate = Array.isArray(payload?.snapshots)
      ? { schemaVersion: 1, updatedAt: now ? now() : new Date().toISOString(), snapshots: payload.snapshots }
      : payload;
    const checked = validateMetricsSnapshotsDoc(candidate, { now });
    if (!checked.ok) return checked;
    await writeLockedJson(metricsFile, checked.data, { holdLock: false });
    return checked;
  });
}

/** @param {string} subpath */
export function matchRequirementBoardRoute(subpath) {
  return subpath === '/api/requirement-board' || subpath === '/api/requirement-board/metrics';
}

/**
 * @param {any} request
 * @param {string} origin
 * @param {{ isPublicReview?: boolean, verifyPageToken?: any, verifyControlToken?: any, verifyAgentToken?: ((token: string) => unknown) | null }} options
 */
function authorizeWrite(request, origin, { isPublicReview, verifyPageToken, verifyControlToken, verifyAgentToken }) {
  if (isPublicReview) {
    return {
      status: 403,
      body: { code: 'PUBLIC_FORBIDDEN', message: '公网评审模式只读，禁止修改需求看板' },
    };
  }
  const auth = authorizeLocalProtectedRequest(request, origin, {
    verifyControlToken,
    verifyAgentToken,
    verifyPageToken,
    requirePageToken: true,
    allowFetchSiteNone: true,
    crossSiteMessage: '禁止跨站修改需求看板',
  });
  return auth.ok ? null : { status: auth.status, body: auth.body };
}

/**
 * @param {any} request
 * @param {{ subpath: string, origin: string, descDir: string, isPublicReview?: boolean, verifyPageToken?: any, verifyControlToken?: any, verifyAgentToken?: ((token: string) => unknown) | null, readJson?: any, onUpdated?: any, knownDirs?: string[] }} options
 */
export async function handleRequirementBoardRoute(request, {
  subpath,
  origin,
  descDir,
  isPublicReview = false,
  verifyPageToken = null,
  verifyControlToken = null,
  verifyAgentToken = null,
  readJson = null,
  onUpdated = null,
  knownDirs = PUBLIC_HOST_PATH_DIRS,
}) {
  if (!matchRequirementBoardRoute(subpath)) return null;

  if (subpath === '/api/requirement-board' && request.method === 'GET') {
    const state = await readRequirementBoardState(descDir);
    const body = { ok: true, board: state.board, metrics: state.metrics };
    return {
      status: 200,
      body: isPublicReview ? scrubPublicStrings(body, knownDirs) : body,
    };
  }

  if (subpath === '/api/requirement-board' && request.method === 'PUT') {
    const denied = authorizeWrite(request, origin, { isPublicReview, verifyPageToken, verifyControlToken, verifyAgentToken });
    if (denied) return denied;
    let payload;
    try {
      payload = await readJson(request, MAX_BOARD_BODY_BYTES);
    } catch (error) {
      if (/** @type {any} */ (error)?.status === 413) return { status: 413, body: { code: 'PAYLOAD_TOO_LARGE', message: '需求看板内容过大' } };
      return { status: 400, body: { code: 'INVALID_JSON', message: '请求体不是有效 JSON' } };
    }
    const rawBoard = payload?.board && typeof payload.board === 'object' ? payload.board : payload;
    const result = await writeRequirementBoard(descDir, rawBoard, { merge: payload?.merge === true });
    if (!result.ok) {
      const unsupported = /** @type {{ code?: string }} */ (result).code === SCHEMA_VERSION_UNSUPPORTED_CODE;
      return {
        status: unsupported ? 409 : 400,
        body: { code: unsupported ? SCHEMA_VERSION_UNSUPPORTED_CODE : 'VALIDATION_FAILED', message: result.errors.join('；'), errors: result.errors },
      };
    }
    onUpdated?.({ kind: 'board', updatedAt: result.data.updatedAt });
    return { status: 200, body: { ok: true, board: result.data } };
  }

  if (subpath === '/api/requirement-board/metrics' && request.method === 'PUT') {
    const denied = authorizeWrite(request, origin, { isPublicReview, verifyPageToken, verifyControlToken, verifyAgentToken });
    if (denied) return denied;
    let payload;
    try {
      payload = await readJson(request, MAX_METRICS_BODY_BYTES);
    } catch (error) {
      if (/** @type {any} */ (error)?.status === 413) return { status: 413, body: { code: 'PAYLOAD_TOO_LARGE', message: '指标快照内容过大' } };
      return { status: 400, body: { code: 'INVALID_JSON', message: '请求体不是有效 JSON' } };
    }
    const result = await writeMetricsSnapshots(descDir, payload);
    if (!result.ok) {
      const unsupported = /** @type {{ code?: string }} */ (result).code === SCHEMA_VERSION_UNSUPPORTED_CODE;
      return {
        status: unsupported ? 409 : 400,
        body: { code: unsupported ? SCHEMA_VERSION_UNSUPPORTED_CODE : 'VALIDATION_FAILED', message: result.errors.join('；'), errors: result.errors },
      };
    }
    const snapshot = 'snapshot' in result ? /** @type {any} */ (result).snapshot : undefined;
    onUpdated?.({
      kind: 'metrics',
      updatedAt: result.data.updatedAt,
      ...(snapshot?.id ? { snapshotId: snapshot.id } : {}),
    });
    return {
      status: 200,
      body: {
        ok: true,
        metrics: result.data,
        ...(snapshot ? { snapshot } : {}),
      },
    };
  }

  if (isPublicReview) {
    return {
      status: 403,
      body: { code: 'PUBLIC_FORBIDDEN', message: '公网评审模式只读，禁止访问该写接口' },
    };
  }

  return {
    status: 405,
    headers: { Allow: subpath === '/api/requirement-board' ? 'GET, PUT' : 'PUT' },
    body: { code: 'METHOD_NOT_ALLOWED', message: '请求方法不受支持' },
  };
}
