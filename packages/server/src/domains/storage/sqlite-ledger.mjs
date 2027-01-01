// @ts-check
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { disposeQuietly, formatErrorMessage, ignoreExpectedError } from '@miyoo/schema/errors';
import {
  clearLedgerReadonlyFallback, ensureLedgerUserVersion, getLedgerStatusDiagnostics,
  LEDGER_DEGRADED_DIAG_CODE, LEDGER_USER_VERSION, parseOpLogRow, parsePositiveInt, persistStateRevSql,
  queryLedgerThreadTurnsSql, queryOpLogSinceSql, readPersistedStateRevSql,
  recordLedgerReadonlyFallback, STATE_REV_META_KEY,
} from './sqlite-ledger-queries.mjs';
import { profileDirFor, within } from '../kernel/project-location.mjs';
import { redactHeadersAndSecrets } from '../security-public/public-proxy-policy.mjs';
import { isPlainObject as isObject } from '../kernel/runtime-utils.mjs';

export { getLedgerStatusDiagnostics, LEDGER_DEGRADED_DIAG_CODE, LEDGER_USER_VERSION };

export const LEDGER_FILENAME = 'runtime-ledger.sqlite';
export const DEFAULT_MAX_OP_LOG = 1000;
export const DEFAULT_MAX_DELIVERY_RECEIPTS = 500;
export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 150;
export const MAX_DYNAMIC_STMT_CACHE = 16;
export const TERMINAL_TURN_STATUSES = Object.freeze(new Set(['done', 'replied', 'error', 'failed', 'cancelled', 'timeout']));
export const INFLIGHT_TURN_STATUSES = Object.freeze(new Set(['streaming', 'running']));

const SAFE_TURN_ID_RE = /^[a-zA-Z0-9._:-]{1,96}$/;
const VALID_ACTOR_KINDS = new Set(['human', 'agent']);
const READONLY_ERR_CODES = new Set(['EACCES', 'EROFS', 'EPERM']);
const EXPECTED_FS_ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);
const PROTECTED_RECEIPT_STATES = new Set(['acked', 'done', 'superseded']);
const EARLY_RECEIPT_STATES = new Set(['sending', 'notified']);

/** @type {Map<string, any>} */
const ledgerCache = new Map();

/** @param {string} scope @param {unknown} error */
function logLedgerWarning(scope, error) {
  console.warn(`[miyoo-sqlite-ledger] ${scope}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
}

/** @param {string} raw @param {any} fallback @param {string | null} scope */
function parseJsonWithWarning(raw, fallback, scope) {
  try { return JSON.parse(raw); } catch (error) { if (scope) logLedgerWarning(scope, error); return fallback; }
}

/** @param {unknown} error */
function isBusyError(error) {
  const err = /** @type {any} */ (error);
  const msg = String(err?.message ?? err?.errstr ?? '').toLowerCase();
  return msg.includes('database is locked') || msg.includes('database table is locked') || err?.errcode === 5 || err?.errcode === 6;
}

/** @param {unknown} error */
function isReadonlyOpenError(error) {
  if (!error) return false;
  const err = /** @type {any} */ (error);
  if (READONLY_ERR_CODES.has(err.code)) return true;
  const msg = String(err.message ?? err.errstr ?? '').toLowerCase();
  return msg.includes('readonly') || msg.includes('read-only') || msg.includes('unable to open database file') || msg.includes('attempt to write a readonly database');
}

/** @template T @param {() => T} fn @param {number} [maxAttempts] @returns {T} */
function withSqliteRetry(fn, maxAttempts = 3) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try { return fn(); } catch (error) {
      if (isBusyError(error) && attempt < maxAttempts - 1) continue;
      throw error;
    }
  }
  return fn();
}

/** @param {any} ledger @param {string} cacheKey @param {string} sql */
function getCachedDynamicStmt(ledger, cacheKey, sql) {
  /** @type {Map<string, any>} */
  let cache = ledger.dynamicStmts;
  if (!cache) {
    cache = new Map();
    ledger.dynamicStmts = cache;
  }
  const hit = cache.get(cacheKey);
  if (hit) {
    cache.delete(cacheKey);
    cache.set(cacheKey, hit);
    return hit;
  }
  const stmt = ledger.db.prepare(sql);
  if (cache.size >= MAX_DYNAMIC_STMT_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(cacheKey, stmt);
  return stmt;
}

/** @param {{ projectDir?: string | null, profileDir?: string | null }} [params] */
function resolveSafeLedgerTarget({ projectDir = null, profileDir = null } = {}) {
  if (!profileDir) {
    const scope = projectDir ? path.resolve(projectDir) : 'default';
    return { mode: 'memory', cacheKey: `memory:${scope}`, dbPath: ':memory:', profileReal: null };
  }
  const projectReal = projectDir
    ? ignoreExpectedError(() => realpathSync(projectDir), EXPECTED_FS_ABSENT_CODES, path.resolve(projectDir))
    : null;
  const resolvedProfile = path.resolve(profileDir);
  if (projectReal && (resolvedProfile === projectReal || within(projectReal, resolvedProfile))) {
    throw new Error('对话归档与运行库目录不得位于项目仓库内');
  }

  let parentStat = null;
  try { parentStat = lstatSync(path.dirname(resolvedProfile)); }
  catch (error) {
    if (/** @type {any} */ (error)?.code !== 'ENOENT') {
      if (isReadonlyOpenError(error)) return { mode: 'memory', readonlyFallback: true, fallbackReason: formatErrorMessage(error), cacheKey: `readonly:${resolvedProfile}`, dbPath: ':memory:', profileReal: null };
      throw error;
    }
  }
  if (parentStat?.isSymbolicLink()) throw new Error('本机配置父目录禁止符号链接');
  try { mkdirSync(resolvedProfile, { recursive: true, mode: 0o700 }); }
  catch (error) {
    if (isReadonlyOpenError(error)) return { mode: 'memory', readonlyFallback: true, fallbackReason: formatErrorMessage(error), cacheKey: `readonly:${resolvedProfile}`, dbPath: ':memory:', profileReal: null };
    throw error;
  }
  const profileStat = lstatSync(resolvedProfile);
  if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) throw new Error('本机配置目录必须是普通目录');
  const profileReal = realpathSync(resolvedProfile);
  if (projectReal && (profileReal === projectReal || within(projectReal, profileReal))) {
    throw new Error('对话归档与运行库目录不得位于项目仓库内');
  }
  const dbPath = path.join(profileReal, LEDGER_FILENAME);
  let existingDbStat = null;
  try { existingDbStat = lstatSync(dbPath); }
  catch (error) { if (/** @type {any} */ (error)?.code !== 'ENOENT') throw error; }
  if (existingDbStat && (existingDbStat.isSymbolicLink() || !existingDbStat.isFile())) throw new Error('运行库文件必须是普通文件');
  return { mode: 'wal', cacheKey: `file:${dbPath}`, dbPath, profileReal };
}

const SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS thread_turns (turn_id TEXT PRIMARY KEY, project_id TEXT, batch_id TEXT, session_id TEXT, agent_id TEXT, status TEXT NOT NULL DEFAULT 'replied', source TEXT NOT NULL DEFAULT 'cursor-slice', item_ids_json TEXT NOT NULL DEFAULT '[]', anchor_ids_json TEXT NOT NULL DEFAULT '[]', reply_excerpt TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_thread_turns_created ON thread_turns(created_at);
  CREATE INDEX IF NOT EXISTS idx_thread_turns_session ON thread_turns(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_thread_turns_agent ON thread_turns(agent_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_thread_turns_batch ON thread_turns(batch_id);
  CREATE TABLE IF NOT EXISTS op_log (op_id INTEGER PRIMARY KEY AUTOINCREMENT, rev INTEGER NOT NULL, actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human', 'agent')), actor_id TEXT, doc TEXT NOT NULL DEFAULT 'canvas', op_type TEXT, scene_id TEXT, footprint_json TEXT, command_json TEXT NOT NULL, undone INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_op_log_rev ON op_log(rev);
  CREATE INDEX IF NOT EXISTS idx_op_log_actor ON op_log(actor_kind, rev DESC);
  CREATE INDEX IF NOT EXISTS idx_op_log_scene ON op_log(scene_id, rev DESC);
  CREATE TABLE IF NOT EXISTS delivery_receipts (batch_id TEXT PRIMARY KEY, project_id TEXT, agent_id TEXT, session_id TEXT, state TEXT NOT NULL, request_id TEXT, payload_hash TEXT, text_hash TEXT, read_at TEXT, receipt_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_delivery_receipts_agent ON delivery_receipts(agent_id, updated_at);
  CREATE INDEX IF NOT EXISTS idx_delivery_receipts_state ON delivery_receipts(state);
`;

/** @param {string} dbPath @param {boolean} isMemory */
function initDatabase(dbPath, isMemory) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${DEFAULT_SQLITE_BUSY_TIMEOUT_MS};`);
    withSqliteRetry(() => {
      if (!isMemory) db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA synchronous = NORMAL;');
      db.exec(SCHEMA_DDL);
      ensureLedgerUserVersion(db);
    });
    return db;
  } catch (error) {
    disposeQuietly(() => db.close(), closeErr => logLedgerWarning('initDatabase-rollback-close', closeErr));
    throw error;
  }
}

/** @param {DatabaseSync} db */
function buildStatements(db) {
  return {
    getMeta: db.prepare('SELECT value FROM ledger_meta WHERE key = ?'),
    setMeta: db.prepare('INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)'),
    getTurn: db.prepare('SELECT payload_json FROM thread_turns WHERE turn_id = ?'),
    upsertTurn: db.prepare(`INSERT INTO thread_turns (turn_id, project_id, batch_id, session_id, agent_id, status, source, item_ids_json, anchor_ids_json, reply_excerpt, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(turn_id) DO UPDATE SET project_id = excluded.project_id, batch_id = excluded.batch_id, session_id = excluded.session_id, agent_id = excluded.agent_id, status = excluded.status, source = excluded.source, item_ids_json = excluded.item_ids_json, anchor_ids_json = excluded.anchor_ids_json, reply_excerpt = excluded.reply_excerpt, payload_json = excluded.payload_json, created_at = excluded.created_at, updated_at = excluded.updated_at`),
    insertTurnIfMissing: db.prepare(`INSERT OR IGNORE INTO thread_turns (turn_id, project_id, batch_id, session_id, agent_id, status, source, item_ids_json, anchor_ids_json, reply_excerpt, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    countTurns: db.prepare('SELECT COUNT(*) AS cnt FROM thread_turns'),
    listOldestTurnIds: db.prepare('SELECT turn_id FROM thread_turns ORDER BY created_at ASC, rowid ASC LIMIT ?'),
    deleteTurnById: db.prepare('DELETE FROM thread_turns WHERE turn_id = ?'),
    maxOpRev: db.prepare('SELECT COALESCE(MAX(rev), 0) AS maxRev FROM op_log'),
    insertOp: db.prepare('INSERT INTO op_log (rev, actor_kind, actor_id, doc, op_type, scene_id, footprint_json, command_json, undone, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)'),
    countOps: db.prepare('SELECT COUNT(*) AS cnt FROM op_log'),
    pruneOldOps: db.prepare('DELETE FROM op_log WHERE op_id IN (SELECT op_id FROM op_log ORDER BY op_id ASC LIMIT ?)'),
    markOpUndone: db.prepare('UPDATE op_log SET undone = ? WHERE op_id = ?'),
    upsertReceipt: db.prepare(`INSERT INTO delivery_receipts (batch_id, project_id, agent_id, session_id, state, request_id, payload_hash, text_hash, read_at, receipt_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(batch_id) DO UPDATE SET project_id = excluded.project_id, agent_id = excluded.agent_id, session_id = excluded.session_id, state = excluded.state, request_id = excluded.request_id, payload_hash = excluded.payload_hash, text_hash = excluded.text_hash, read_at = COALESCE(excluded.read_at, delivery_receipts.read_at), receipt_json = excluded.receipt_json, updated_at = excluded.updated_at`),
    insertReceiptIfMissing: db.prepare(`INSERT OR IGNORE INTO delivery_receipts (batch_id, project_id, agent_id, session_id, state, request_id, payload_hash, text_hash, read_at, receipt_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    getReceipt: db.prepare('SELECT receipt_json FROM delivery_receipts WHERE batch_id = ?'),
    listReceipts: db.prepare('SELECT batch_id, receipt_json FROM delivery_receipts ORDER BY updated_at ASC'),
    countReceipts: db.prepare('SELECT COUNT(*) AS cnt FROM delivery_receipts'),
    pruneOldReceipts: db.prepare('DELETE FROM delivery_receipts WHERE batch_id IN (SELECT batch_id FROM delivery_receipts ORDER BY updated_at ASC, rowid ASC LIMIT ?)'),
  };
}

/** @template T @param {any} ledger @param {() => T} fn @returns {T} */
function runInTransaction(ledger, fn) {
  return withSqliteRetry(() => {
    ledger.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      ledger.db.exec('COMMIT;');
      return result;
    } catch (error) {
      disposeQuietly(() => ledger.db.exec('ROLLBACK;'));
      throw error;
    }
  });
}

/** @param {any} ledger @param {string | null} [profileReal] */
export function absorbLegacyThreadFiles(ledger, profileReal = ledger?.profileReal) {
  if (!ledger || ledger.legacyMigrated || !profileReal) return 0;
  ledger.legacyMigrated = true;
  const metaHit = ledger.stmts.getMeta.get('legacy_threads_migrated');
  const existingCount = Number(ledger.stmts.countTurns.get()?.cnt ?? 0);
  if (metaHit?.value === '1' && existingCount > 0) return 0;

  const threadsDir = path.join(profileReal, 'threads');
  const dirStat = ignoreExpectedError(() => lstatSync(threadsDir), EXPECTED_FS_ABSENT_CODES, null);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    withSqliteRetry(() => ledger.stmts.setMeta.run('legacy_threads_migrated', '1'));
    return 0;
  }
  const dirReal = ignoreExpectedError(() => realpathSync(threadsDir), EXPECTED_FS_ABSENT_CODES, null);
  if (!dirReal || !within(profileReal, dirReal)) return 0;

  const entries = ignoreExpectedError(() => readdirSync(dirReal, { withFileTypes: true }), EXPECTED_FS_ABSENT_CODES, []);
  /** @type {any[]} */
  const imported = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'index.json') continue;
    const rawTurnId = entry.name.slice(0, -5);
    if (!SAFE_TURN_ID_RE.test(rawTurnId)) continue;
    const fullPath = path.join(dirReal, entry.name);
    try {
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
      if (!isObject(parsed)) continue;
      const turnId = typeof parsed.turnId === 'string' && SAFE_TURN_ID_RE.test(parsed.turnId) ? parsed.turnId : rawTurnId;
      imported.push({ ...parsed, turnId });
    } catch (error) {
      if (!EXPECTED_FS_ABSENT_CODES.has(/** @type {any} */ (error)?.code)) logLedgerWarning(`skip-corrupt-legacy-thread(${entry.name})`, error);
    }
  }

  runInTransaction(ledger, () => {
    for (const item of imported) {
      const createdAt = item.createdAt ?? new Date().toISOString();
      ledger.stmts.insertTurnIfMissing.run(
        item.turnId, item.projectId ?? null, item.batchId ?? null, item.sessionId ?? null, item.agentId ?? null,
        item.status ?? 'replied', item.source ?? 'cursor-slice',
        JSON.stringify(Array.isArray(item.itemIds) ? item.itemIds : []),
        JSON.stringify(Array.isArray(item.anchorIds) ? item.anchorIds : []),
        String(item.replyExcerpt ?? ''), JSON.stringify(item), createdAt, item.updatedAt ?? createdAt,
      );
    }
    ledger.stmts.setMeta.run('legacy_threads_migrated', '1');
  });
  return imported.length;
}

/** @param {any} ledger @param {string | null} [profileReal] */
export function absorbLegacyDeliveryReceipts(ledger, profileReal = ledger?.profileReal) {
  if (!ledger || ledger.legacyReceiptsMigrated || !profileReal) return 0;
  ledger.legacyReceiptsMigrated = true;
  if (ledger.stmts.getMeta.get('legacy_receipts_migrated')?.value === '1') return 0;
  const legacyFile = path.join(profileReal, 'change-deliveries.json');
  const fileStat = ignoreExpectedError(() => lstatSync(legacyFile), EXPECTED_FS_ABSENT_CODES, null);
  if (!fileStat) {
    withSqliteRetry(() => ledger.stmts.setMeta.run('legacy_receipts_migrated', '1'));
    return 0;
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) throw new Error('宿主投递回执文件必须是普通文件');
  const parsed = parseJsonWithWarning(readFileSync(legacyFile, 'utf8'), null, 'skip-corrupt-legacy-receipts');
  if (!parsed) {
    withSqliteRetry(() => ledger.stmts.setMeta.run('legacy_receipts_migrated', '1'));
    return 0;
  }
  const deliveries = isObject(parsed?.deliveries) ? parsed.deliveries : {};
  const legacyProjectId = typeof parsed?.projectId === 'string' && parsed.projectId ? parsed.projectId : null;
  const entries = Object.entries(deliveries).filter(([bid, rec]) => Boolean(bid && isObject(rec)));
  const now = new Date().toISOString();
  runInTransaction(ledger, () => {
    if (legacyProjectId && !ledger.stmts.getMeta.get('receipts_project_id')?.value) {
      ledger.stmts.setMeta.run('receipts_project_id', legacyProjectId);
    }
    for (const [batchId, rec] of entries) {
      const n = { ...rec, batchId };
      const createdAt = n.createdAt ?? now;
      ledger.stmts.insertReceiptIfMissing.run(
        batchId, legacyProjectId ?? n.projectId ?? null, n.agentId ?? null, n.sessionId ?? null,
        n.state ?? 'notified', n.requestId ?? null, n.payloadHash ?? null, n.textHash ?? null,
        n.readAt ?? null, JSON.stringify(n), createdAt, n.updatedAt ?? createdAt,
      );
    }
    const total = Number(ledger.stmts.countReceipts.get()?.cnt ?? 0);
    if (total > DEFAULT_MAX_DELIVERY_RECEIPTS) ledger.stmts.pruneOldReceipts.run(total - DEFAULT_MAX_DELIVERY_RECEIPTS);
    ledger.stmts.setMeta.run('legacy_receipts_migrated', '1');
  });
  return entries.length;
}

/** @param {{ projectDir?: string | null, profileDir: string }} params */
function probeExistingProfileLedger({ projectDir = null, profileDir }) {
  const resolvedProfile = path.resolve(profileDir);
  const projectReal = projectDir ? ignoreExpectedError(() => realpathSync(projectDir), EXPECTED_FS_ABSENT_CODES, path.resolve(projectDir)) : null;
  if (projectReal && (resolvedProfile === projectReal || within(projectReal, resolvedProfile))) {
    throw new Error('对话归档与运行库目录不得位于项目仓库内');
  }
  try {
    if (lstatSync(path.dirname(resolvedProfile)).isSymbolicLink()) throw new Error('本机配置父目录禁止符号链接');
    const profSt = lstatSync(resolvedProfile);
    if (profSt.isSymbolicLink() || !profSt.isDirectory()) throw new Error('本机配置目录必须是普通目录');
    const profReal = realpathSync(resolvedProfile);
    if (projectReal && (profReal === projectReal || within(projectReal, profReal))) throw new Error('对话归档与运行库目录不得位于项目仓库内');
    const legacyRecSt = ignoreExpectedError(() => lstatSync(path.join(profReal, 'change-deliveries.json')), EXPECTED_FS_ABSENT_CODES, null);
    if (legacyRecSt && (legacyRecSt.isSymbolicLink() || !legacyRecSt.isFile())) throw new Error('宿主投递回执文件必须是普通文件');
    const dbCandidate = path.join(profReal, LEDGER_FILENAME);
    const dbSt = ignoreExpectedError(() => lstatSync(dbCandidate), EXPECTED_FS_ABSENT_CODES, null);
    if (dbSt && (dbSt.isSymbolicLink() || !dbSt.isFile())) throw new Error('运行库文件必须是普通文件');
    const hasLegacyDir = Boolean(ignoreExpectedError(() => lstatSync(path.join(profReal, 'threads')), EXPECTED_FS_ABSENT_CODES, null)?.isDirectory());
    return { resolvedProfile, profReal, dbCandidate, hasDb: Boolean(dbSt), hasLegacyDir, hasLegacyRec: Boolean(legacyRecSt) };
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') return null;
    throw error;
  }
}

/** @param {{ projectDir?: string | null, profileDir?: string | null, create?: boolean }} [params] */
export function openLedger({ projectDir = null, profileDir = null, create = true } = {}) {
  if (!create && !profileDir) {
    return ledgerCache.get(resolveSafeLedgerTarget({ projectDir, profileDir: null }).cacheKey) ?? null;
  }
  if (!create && profileDir) {
    const roKey = `readonly:${path.resolve(profileDir)}`;
    if (ledgerCache.has(roKey)) return ledgerCache.get(roKey);
    const probed = probeExistingProfileLedger({ projectDir, profileDir });
    if (!probed) return null;
    if (!probed.hasDb && !probed.hasLegacyDir && !probed.hasLegacyRec && !ledgerCache.has(`file:${probed.dbCandidate}`)) return null;
  }
  const target = resolveSafeLedgerTarget({ projectDir, profileDir });
  const existing = ledgerCache.get(target.cacheKey);
  if (existing) {
    if (existing.mode === 'memory') return existing;
    const st = ignoreExpectedError(() => statSync(existing.dbPath), EXPECTED_FS_ABSENT_CODES, null);
    if (st && st.ino === existing.ino) return existing;
    disposeQuietly(() => existing.db.close(), closeErr => logLedgerWarning('reopen-close-stale-db', closeErr));
    ledgerCache.delete(target.cacheKey);
  }

  let db;
  let actualMode = target.mode;
  let actualPath = target.dbPath;
  let ino = null;
  let degradedToMemory = Boolean(/** @type {{ readonlyFallback?: boolean }} */ (target).readonlyFallback);
  if (target.mode === 'memory') {
    db = initDatabase(':memory:', true);
    if (degradedToMemory) {
      recordLedgerReadonlyFallback({ projectDir, profileDir, reason: /** @type {{ fallbackReason?: string }} */ (target).fallbackReason ?? '' });
    }
  } else {
    try {
      db = initDatabase(target.dbPath, false);
      ino = statSync(target.dbPath).ino;
      clearLedgerReadonlyFallback({ projectDir, profileDir });
    } catch (error) {
      if (!isReadonlyOpenError(error)) throw error;
      actualMode = 'memory';
      actualPath = ':memory:';
      degradedToMemory = true;
      recordLedgerReadonlyFallback({ projectDir, profileDir, reason: formatErrorMessage(error) });
      db = initDatabase(':memory:', true);
    }
  }

  const ledger = {
    mode: actualMode, degradedToMemory, cacheKey: target.cacheKey, dbPath: actualPath, profileReal: target.profileReal,
    ino, db, stmts: buildStatements(db), dynamicStmts: new Map(), legacyMigrated: false, legacyReceiptsMigrated: false,
  };
  ledgerCache.set(target.cacheKey, ledger);
  if (ledger.profileReal) {
    absorbLegacyThreadFiles(ledger, ledger.profileReal);
    absorbLegacyDeliveryReceipts(ledger, ledger.profileReal);
  }
  return ledger;
}

/** @param {{ projectDir?: string | null, profileDir?: string | null }} [params] */
export function closeLedger({ projectDir = null, profileDir = null } = {}) {
  try {
    const target = resolveSafeLedgerTarget({ projectDir, profileDir });
    const entry = ledgerCache.get(target.cacheKey);
    if (!entry) return false;
    ledgerCache.delete(target.cacheKey);
    entry.dynamicStmts?.clear?.();
    entry.db.close();
    return true;
  } catch (error) {
    logLedgerWarning('closeLedger', error);
    return false;
  }
}

export function closeAllLedgers() {
  let closed = 0;
  for (const [key, entry] of ledgerCache.entries()) {
    ledgerCache.delete(key);
    disposeQuietly(() => {
      entry.dynamicStmts?.clear?.();
      entry.db.close();
      closed += 1;
    }, error => logLedgerWarning('closeAllLedgers', error));
  }
  return closed;
}

/** @template T @param {{ projectDir?: string | null, profileDir?: string | null }} opts @param {T} fallback @param {(stmts: any, db: DatabaseSync) => T} fn @returns {T} */
function withExistingLedgerRead({ projectDir = null, profileDir = null }, fallback, fn) {
  if (!profileDir) {
    const mem = openLedger({ projectDir, profileDir: null, create: false });
    return mem ? fn(mem.stmts, mem.db) : fallback;
  }
  const roKey = `readonly:${path.resolve(profileDir)}`;
  if (ledgerCache.has(roKey)) { const c = ledgerCache.get(roKey); return fn(c.stmts, c.db); }
  const probed = probeExistingProfileLedger({ projectDir, profileDir });
  if (!probed) return fallback;
  const cached = ledgerCache.get(`file:${probed.dbCandidate}`);
  if (cached) {
    const st = ignoreExpectedError(() => statSync(cached.dbPath), EXPECTED_FS_ABSENT_CODES, null);
    if (st && st.ino === cached.ino) return fn(cached.stmts, cached.db);
  }
  if (probed.hasDb && !probed.hasLegacyDir && !probed.hasLegacyRec) {
    /** @type {DatabaseSync | null} */
    let roDb = null;
    try {
      roDb = new DatabaseSync(probed.dbCandidate, { readOnly: true });
      return fn({
        getMeta: roDb.prepare('SELECT value FROM ledger_meta WHERE key = ?'),
        getTurn: roDb.prepare('SELECT payload_json FROM thread_turns WHERE turn_id = ?'),
        maxOpRev: roDb.prepare('SELECT COALESCE(MAX(rev), 0) AS maxRev FROM op_log'),
        getReceipt: roDb.prepare('SELECT receipt_json FROM delivery_receipts WHERE batch_id = ?'),
        listReceipts: roDb.prepare('SELECT batch_id, receipt_json FROM delivery_receipts ORDER BY updated_at ASC'),
      }, roDb);
    } catch (err) {
      if (isReadonlyOpenError(err) || EXPECTED_FS_ABSENT_CODES.has(/** @type {any} */ (err)?.code)) return fallback;
      throw err;
    } finally {
      if (roDb) { const db = roDb; disposeQuietly(() => db.close()); }
    }
  }
  const ledger = openLedger({ projectDir, profileDir, create: false });
  return ledger ? fn(ledger.stmts, ledger.db) : fallback;
}

/** @param {{ projectDir?: string | null, profileDir?: string | null, turnId: string }} params */
export function getLedgerThreadTurn({ projectDir = null, profileDir = null, turnId }) {
  return withExistingLedgerRead({ projectDir, profileDir }, null, stmts => {
    const row = stmts.getTurn.get(turnId);
    return row?.payload_json ? parseJsonWithWarning(row.payload_json, null, 'getLedgerThreadTurn-parse') : null;
  });
}

/**
 * 单事务读取旧轮次、终态单调守卫、合并字段、UPSERT 与容量修剪
 * @param {{ projectDir?: string | null, profileDir?: string | null, turnId: string, incomingStatus?: string, maxTurns?: number, buildPayload: (existing: any) => any }} params
 */
export function mutateLedgerThreadTurn({
  projectDir = null, profileDir = null, turnId, incomingStatus = undefined, maxTurns = 300, buildPayload,
}) {
  const ledger = openLedger({ projectDir, profileDir });
  const retentionLimit = Math.max(1, Number(maxTurns) || 300);
  return runInTransaction(ledger, () => {
    const row = ledger.stmts.getTurn.get(turnId);
    const existing = row?.payload_json ? parseJsonWithWarning(row.payload_json, null, 'mutateLedgerThreadTurn-parse') : null;
    if (existing && TERMINAL_TURN_STATUSES.has(existing.status) && incomingStatus !== undefined && INFLIGHT_TURN_STATUSES.has(incomingStatus)) {
      return existing;
    }
    const payload = buildPayload(existing);
    if (existing && TERMINAL_TURN_STATUSES.has(existing.status) && INFLIGHT_TURN_STATUSES.has(payload?.status)) {
      return existing;
    }
    ledger.stmts.upsertTurn.run(
      payload.turnId, payload.projectId ?? null, payload.batchId ?? null,
      payload.sessionId ?? null, payload.agentId ?? null, payload.status ?? 'replied',
      payload.source ?? 'cursor-slice',
      JSON.stringify(Array.isArray(payload.itemIds) ? payload.itemIds : []),
      JSON.stringify(Array.isArray(payload.anchorIds) ? payload.anchorIds : []),
      String(payload.replyExcerpt ?? ''), JSON.stringify(payload), payload.createdAt, payload.updatedAt,
    );
    const total = Number(ledger.stmts.countTurns.get()?.cnt ?? 0);
    if (total > retentionLimit) {
      for (const old of ledger.stmts.listOldestTurnIds.all(total - retentionLimit)) {
        if (old?.turn_id && old.turn_id !== payload.turnId) ledger.stmts.deleteTurnById.run(old.turn_id);
      }
    }
    return payload;
  });
}

/** @param {{ projectDir?: string | null, profileDir?: string | null, payload: any, maxTurns?: number }} params */
export function upsertLedgerThreadTurn({ projectDir = null, profileDir = null, payload, maxTurns = 300 }) {
  return mutateLedgerThreadTurn({ projectDir, profileDir, turnId: payload.turnId, incomingStatus: payload.status, maxTurns, buildPayload: () => payload });
}

/** @param {{ projectDir?: string | null, profileDir?: string | null, maxTurns?: number }} [params] */
export function compactLedgerThreadTurns({ projectDir = null, profileDir = null, maxTurns = 300 } = {}) {
  const ledger = openLedger({ projectDir, profileDir });
  const retentionLimit = Math.max(1, Number(maxTurns) || 300);
  /** @type {string[]} */
  const evictedTurnIds = [];
  const kept = runInTransaction(ledger, () => {
    const total = Number(ledger.stmts.countTurns.get()?.cnt ?? 0);
    if (total > retentionLimit) {
      for (const old of ledger.stmts.listOldestTurnIds.all(total - retentionLimit)) {
        if (old?.turn_id) {
          ledger.stmts.deleteTurnById.run(old.turn_id);
          evictedTurnIds.push(old.turn_id);
        }
      }
    }
    return Number(ledger.stmts.countTurns.get()?.cnt ?? 0);
  });
  return { kept, evicted: evictedTurnIds.length, evictedTurnIds };
}

/** @param {{ projectDir?: string | null, profileDir?: string | null }} [params] */
export function getMaxOpLogRev({ projectDir = null, profileDir = null } = {}) {
  try { return withExistingLedgerRead({ projectDir, profileDir }, 0, stmts => parsePositiveInt(stmts.maxOpRev?.get()?.maxRev)); }
  catch (error) { logLedgerWarning('getMaxOpLogRev', error); return 0; }
}
/** @param {{ projectDir?: string | null, profileDir?: string | null }} [params] */
export function getPersistedStateRev({ projectDir = null, profileDir = null } = {}) {
  try { return withExistingLedgerRead({ projectDir, profileDir }, 0, readPersistedStateRevSql); }
  catch (error) { logLedgerWarning('getPersistedStateRev', error); return 0; }
}
/** @param {{ projectDir?: string | null, profileDir?: string | null, rev: number }} params */
export function persistStateRev({ projectDir = null, profileDir = null, rev }) {
  const targetRev = parsePositiveInt(rev);
  if (!targetRev || !profileDir || (projectDir && !existsSync(projectDir))) return 0;
  try {
    const existing = ledgerCache.get(resolveSafeLedgerTarget({ projectDir, profileDir }).cacheKey);
    if (existing && existing.mode !== 'memory' && !ignoreExpectedError(() => statSync(existing.dbPath), EXPECTED_FS_ABSENT_CODES, null)) {
      disposeQuietly(() => existing.db.close()); ledgerCache.delete(existing.cacheKey); return 0;
    }
    const l = openLedger({ projectDir, profileDir });
    return runInTransaction(l, () => persistStateRevSql(l.stmts, targetRev));
  } catch (error) { logLedgerWarning('persistStateRev', error); return 0; }
}
/** @param {Record<string, any>} [params] */
export function listLedgerThreadTurns({ projectDir = null, profileDir = null, normSessionId = null, cleanAgentId = null, allowedSessionIds = null, anchorId = null, itemId = null, limit = 50 } = {}) {
  return withExistingLedgerRead({ projectDir, profileDir }, [], (_stmts, db) => queryLedgerThreadTurnsSql(db, { normSessionId, cleanAgentId, allowedSessionIds, anchorId, itemId, limit, parseJson: parseJsonWithWarning }));
}
/** @param {Record<string, any>} [params] */
export function appendOpLog({
  projectDir = null, profileDir = null, actorKind = 'human', actorId = null, rev = null,
  doc = 'canvas', opType = null, sceneId = null, footprint = null, command,
  createdAt = new Date().toISOString(), maxOps = DEFAULT_MAX_OP_LOG,
} = {}) {
  if (!VALID_ACTOR_KINDS.has(actorKind)) throw new TypeError(`actorKind 必须是 'human' 或 'agent'，收到: ${actorKind}`);
  if (command === undefined) throw new TypeError('appendOpLog 缺少 command 参数');
  const commandJson = typeof command === 'string' ? command : JSON.stringify(command);
  const parsedCommand = typeof command === 'string' ? parseJsonWithWarning(command, command, null) : command;
  const footprintJson = footprint === null || footprint === undefined ? null : JSON.stringify(footprint);
  const ledger = openLedger({ projectDir, profileDir });
  const cap = Math.max(10, Number(maxOps) || DEFAULT_MAX_OP_LOG);

  const { assignedOpId, assignedRev } = runInTransaction(ledger, () => {
    const opMax = parsePositiveInt(ledger.stmts.maxOpRev.get()?.maxRev);
    const metaRev = parsePositiveInt(ledger.stmts.getMeta.get(STATE_REV_META_KEY)?.value);
    const nextRev = Number.isInteger(rev) && rev > opMax && rev >= metaRev ? rev : (Math.max(opMax, metaRev) + 1);
    const res = ledger.stmts.insertOp.run(
      nextRev, actorKind, actorId ?? null, String(doc || 'canvas'),
      opType ?? null, sceneId ?? null, footprintJson, commandJson, createdAt,
    );
    persistStateRevSql(ledger.stmts, nextRev);
    const total = Number(ledger.stmts.countOps.get()?.cnt ?? 0);
    if (total > cap) ledger.stmts.pruneOldOps.run(total - cap);
    return { assignedOpId: Number(res.lastInsertRowid), assignedRev: nextRev };
  });

  return {
    opId: assignedOpId, rev: assignedRev, actorKind, actorId: actorId ?? null,
    doc: String(doc || 'canvas'), opType: opType ?? null, sceneId: sceneId ?? null,
    footprint: footprint ?? null, command: parsedCommand, undone: false, createdAt,
  };
}

/** @param {Record<string, any>} [params] */
export function listOpLog({
  projectDir = null, profileDir = null, actorKind = null, actorId = null,
  doc = null, sceneId = null, includeUndone = true, limit = 100,
} = {}) {
  const ledger = openLedger({ projectDir, profileDir });
  const clauses = [];
  const params = [];
  if (actorKind) { clauses.push('actor_kind = ?'); params.push(actorKind); }
  if (actorId) { clauses.push('actor_id = ?'); params.push(actorId); }
  if (doc) { clauses.push('doc = ?'); params.push(doc); }
  if (sceneId) { clauses.push('scene_id = ?'); params.push(sceneId); }
  if (!includeUndone) clauses.push('undone = 0');
  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const maxRows = Math.max(1, Math.min(1000, Number(limit) || 100));
  const sql = `SELECT * FROM (SELECT * FROM op_log ${whereSql} ORDER BY op_id DESC LIMIT ?) ORDER BY op_id ASC`;
  const stmt = getCachedDynamicStmt(ledger, `listOp:${whereSql}`, sql);
  return stmt.all(...params, maxRows).map((/** @type {Record<string, unknown>} */ row) => parseOpLogRow(row, parseJsonWithWarning)).filter(Boolean);
}

/** @param {any} [firstArg] @param {Record<string, any>} [secondArg] */
export function getOpLogSince(firstArg = {}, secondArg = {}) {
  const opts = typeof firstArg === 'number' ? { ...secondArg, sinceRev: firstArg } : (firstArg ?? {});
  const { projectDir = null, profileDir = null, sinceRev, rev, actorKind = null, includeUndone = true, limit = 500 } = opts;
  const ledger = openLedger({ projectDir, profileDir });
  return queryOpLogSinceSql(ledger.db, {
    sinceRev: sinceRev ?? rev ?? 0, actorKind, includeUndone, limit, maxLimit: 2000,
    prepareStmt: (key, sql) => getCachedDynamicStmt(ledger, key, sql), parseJson: parseJsonWithWarning,
  });
}
/** @param {{ projectDir?: string | null, profileDir?: string | null, projectId?: string | null, miyooHomeDir?: string, sinceRev?: number, actorKind?: string | null, includeUndone?: boolean, limit?: number }} [opts] */
export function readOpLogSince({ projectDir = null, profileDir = null, projectId = null, miyooHomeDir = undefined, sinceRev = 0, actorKind = null, includeUndone = true, limit = 200 } = {}) {
  const effectiveProfile = profileDir ?? (projectId ? profileDirFor(projectId, miyooHomeDir) : null);
  return effectiveProfile ? withExistingLedgerRead({ projectDir, profileDir: effectiveProfile }, [], (_stmts, db) => queryOpLogSinceSql(db, { sinceRev, actorKind, includeUndone, limit, parseJson: parseJsonWithWarning })) : [];
}
/** @param {{ projectDir?: string | null, profileDir?: string | null, opId?: number, undone?: boolean }} [params] */
export function markOpLogUndone({ projectDir = null, profileDir = null, opId, undone = true } = {}) {
  const ledger = openLedger({ projectDir, profileDir });
  const res = withSqliteRetry(() => ledger.stmts.markOpUndone.run(undone ? 1 : 0, Number(opId)));
  return Number(res.changes) > 0;
}

/** @param {any} ledger @param {string | null | undefined} projectId */
function checkAndBindReceiptsProjectId(ledger, projectId) {
  if (!projectId) return;
  const bound = ledger.stmts.getMeta.get('receipts_project_id')?.value ?? null;
  if (bound && bound !== projectId) throw new Error('投递回执文件的 projectId 与当前项目不一致');
  if (!bound) ledger.stmts.setMeta.run('receipts_project_id', projectId);
}

/** @param {{ projectDir?: string | null, profileDir?: string | null, projectId?: string | null }} [params] */
export function rebindLedgerReceiptsProjectId({ projectDir = null, profileDir = null, projectId = null } = {}) {
  const nextProjectId = typeof projectId === 'string' ? projectId.trim() : '';
  if (!profileDir || !nextProjectId) return { updated: false, previousProjectId: null, projectId: null };
  const probed = probeExistingProfileLedger({ projectDir, profileDir });
  if (!probed || (!probed.hasDb && !probed.hasLegacyRec)) return { updated: false, previousProjectId: null, projectId: nextProjectId };
  const ledger = openLedger({ projectDir, profileDir, create: false });
  if (!ledger) return { updated: false, previousProjectId: null, projectId: nextProjectId };
  return runInTransaction(ledger, () => {
    const bound = ledger.stmts.getMeta.get('receipts_project_id')?.value ?? null;
    if (!bound || bound === nextProjectId) return { updated: false, previousProjectId: bound, projectId: nextProjectId };
    ledger.stmts.setMeta.run('receipts_project_id', nextProjectId);
    return { updated: true, previousProjectId: bound, projectId: nextProjectId };
  });
}

/** @param {{ projectDir?: string | null, profileDir?: string | null, projectId?: string | null, receipt: any, maxReceipts?: number }} params */
export function upsertLedgerDeliveryReceipt({
  projectDir = null, profileDir = null, projectId = null, receipt, maxReceipts = DEFAULT_MAX_DELIVERY_RECEIPTS,
}) {
  if (!isObject(receipt) || typeof receipt.batchId !== 'string' || !receipt.batchId) return null;
  const ledger = openLedger({ projectDir, profileDir });
  const cap = Math.max(10, Number(maxReceipts) || DEFAULT_MAX_DELIVERY_RECEIPTS);
  const now = new Date().toISOString();
  return runInTransaction(ledger, () => {
    checkAndBindReceiptsProjectId(ledger, projectId);
    const existingRow = ledger.stmts.getReceipt.get(receipt.batchId);
    const existing = existingRow?.receipt_json ? parseJsonWithWarning(existingRow.receipt_json, null, 'upsertLedgerDeliveryReceipt-existing') : null;
    if (existing && EARLY_RECEIPT_STATES.has(receipt.state) && PROTECTED_RECEIPT_STATES.has(existing.state)) return existing;
    const m = existing?.readAt && !receipt.readAt ? { ...receipt, readAt: existing.readAt } : receipt;
    ledger.stmts.upsertReceipt.run(
      m.batchId, projectId ?? m.projectId ?? existing?.projectId ?? null, m.agentId ?? null, m.sessionId ?? null,
      m.state ?? 'notified', m.requestId ?? null, m.payloadHash ?? null, m.textHash ?? null,
      m.readAt ?? null, JSON.stringify(m), m.createdAt ?? existing?.createdAt ?? now, m.updatedAt ?? now,
    );
    const total = Number(ledger.stmts.countReceipts.get()?.cnt ?? 0);
    if (total > cap) ledger.stmts.pruneOldReceipts.run(total - cap);
    return m;
  });
}

/** @param {{ projectDir?: string | null, profileDir?: string | null, projectId?: string | null, batches?: any[], readAt?: string, maxReceipts?: number }} params */
export function markLedgerDeliveryBatchesRead({
  projectDir = null, profileDir = null, projectId = null, batches = [],
  readAt = new Date().toISOString(), maxReceipts = DEFAULT_MAX_DELIVERY_RECEIPTS,
}) {
  const targetBatches = (batches ?? []).filter(b => b && typeof b.batchId === 'string' && b.batchId);
  if (!targetBatches.length) return [];
  const ledger = openLedger({ projectDir, profileDir });
  const cap = Math.max(10, Number(maxReceipts) || DEFAULT_MAX_DELIVERY_RECEIPTS);
  return runInTransaction(ledger, () => {
    checkAndBindReceiptsProjectId(ledger, projectId);
    /** @type {any[]} */
    const updated = [];
    for (const batch of targetBatches) {
      const row = ledger.stmts.getReceipt.get(batch.batchId);
      const existing = row?.receipt_json ? parseJsonWithWarning(row.receipt_json, null, 'markLedgerDeliveryBatchesRead-parse') : null;
      if (existing?.readAt) { updated.push(existing); continue; }
      const next = existing
        ? { ...existing, readAt }
        : { batchId: batch.batchId, agentId: batch.agentId ?? null, state: 'notified', readAt, createdAt: batch.frozenAt ?? readAt, updatedAt: readAt };
      ledger.stmts.upsertReceipt.run(
        next.batchId, projectId ?? next.projectId ?? null, next.agentId ?? null, next.sessionId ?? null,
        next.state ?? 'notified', next.requestId ?? null, next.payloadHash ?? null, next.textHash ?? null,
        next.readAt ?? null, JSON.stringify(next), next.createdAt ?? readAt, next.updatedAt ?? readAt,
      );
      updated.push(next);
    }
    const total = Number(ledger.stmts.countReceipts.get()?.cnt ?? 0);
    if (total > cap) ledger.stmts.pruneOldReceipts.run(total - cap);
    return updated;
  });
}

/** @param {{ projectDir?: string | null, profileDir?: string | null, batchId: string }} params */
export function getLedgerDeliveryReceipt({ projectDir = null, profileDir = null, batchId }) {
  if (typeof batchId !== 'string' || !batchId) return null;
  return withExistingLedgerRead({ projectDir, profileDir }, null, stmts => {
    const row = stmts.getReceipt.get(batchId);
    return row?.receipt_json ? parseJsonWithWarning(row.receipt_json, null, 'getLedgerDeliveryReceipt-parse') : null;
  });
}
/** @param {{ projectDir?: string | null, profileDir?: string | null }} [params] */
export function listLedgerDeliveryReceipts({ projectDir = null, profileDir = null } = {}) {
  return withExistingLedgerRead({ projectDir, profileDir }, {}, stmts => {
    /** @type {Record<string, any>} */ const map = {};
    for (const row of stmts.listReceipts.all()) {
      if (!row?.batch_id || !row.receipt_json) continue;
      const parsed = parseJsonWithWarning(row.receipt_json, null, `listLedgerDeliveryReceipts-parse(${row.batch_id})`);
      if (parsed !== null) map[row.batch_id] = parsed;
    }
    return map;
  });
}
