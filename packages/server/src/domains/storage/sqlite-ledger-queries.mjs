// @ts-check
import path from 'node:path';

export const LEDGER_USER_VERSION = 1;
export const LEDGER_DEGRADED_DIAG_CODE = 'LEDGER_READONLY_MEMORY_FALLBACK';

/** @type {Map<string, { reason: string, detectedAt: string }>} */
const degradedLedgers = new Map();

/** @param {string | null | undefined} profileDir @param {string | null | undefined} projectDir */
function degradedKey(profileDir, projectDir) {
  if (typeof profileDir === 'string' && profileDir.trim()) return `profile:${path.resolve(profileDir)}`;
  if (typeof projectDir === 'string' && projectDir.trim()) return `project:${path.resolve(projectDir)}`;
  return null;
}

/** @param {{ projectDir?: string | null, profileDir?: string | null, reason?: string }} opts */
export function recordLedgerReadonlyFallback({ projectDir = null, profileDir = null, reason = '' }) {
  const key = degradedKey(profileDir, projectDir);
  if (!key) return;
  degradedLedgers.set(key, { reason, detectedAt: new Date().toISOString() });
}

/** @param {{ projectDir?: string | null, profileDir?: string | null }} opts */
export function clearLedgerReadonlyFallback({ projectDir = null, profileDir = null }) {
  const key = degradedKey(profileDir, projectDir);
  if (key) degradedLedgers.delete(key);
}

/**
 * 返回当前项目账本是否因目录权限问题降级为 `:memory:` 的诊断列表（供 `/api/status` 透出）。
 * @param {{ projectDir?: string | null, profileDir?: string | null }} [opts]
 * @returns {Array<{ level: 'warning', path: string, code: string, message: string }>}
 */
export function getLedgerStatusDiagnostics({ projectDir = null, profileDir = null } = {}) {
  const key = degradedKey(profileDir, projectDir);
  if (!key || !degradedLedgers.has(key)) return [];
  return [{
    level: 'warning',
    path: '/runtime-ledger.sqlite',
    code: LEDGER_DEGRADED_DIAG_CODE,
    message: '运行账本目录无写入权限，已降级为内存模式（重启后不保留账本记录）',
  }];
}

/**
 * 为新建或旧版 SQLite 账本设置 `PRAGMA user_version`（仅向上升级，不回退高版本）。
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureLedgerUserVersion(db) {
  const row = /** @type {{ user_version?: number } | undefined} */ (db.prepare('PRAGMA user_version').get());
  const current = Number(row?.user_version ?? 0);
  if (!Number.isInteger(current) || current < LEDGER_USER_VERSION) {
    db.exec(`PRAGMA user_version = ${LEDGER_USER_VERSION};`);
  }
}

/**
 * 在 SQL 层按 `created_at DESC, rowid DESC LIMIT ?` 限量拉取对话轮次并倒回正序，避免全表扫描解析全部大 JSON。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   normSessionId?: string | null,
 *   cleanAgentId?: string | null,
 *   allowedSessionIds?: Set<string> | null,
 *   anchorId?: string | null,
 *   itemId?: string | null,
 *   limit?: number,
 *   parseJson: (raw: string, fallback: unknown, scope: string | null) => unknown,
 * }} opts
 */
export function queryLedgerThreadTurnsSql(db, {
  normSessionId = null,
  cleanAgentId = null,
  allowedSessionIds = null,
  anchorId = null,
  itemId = null,
  limit = 50,
  parseJson,
}) {
  const maxItems = Math.max(1, Math.min(200, Number(limit) || 50));
  /** @type {string[]} */
  const clauses = [];
  /** @type {(string | number)[]} */
  const params = [];

  if (normSessionId) {
    clauses.push('session_id = ?');
    params.push(normSessionId);
  }
  const allowedList = allowedSessionIds && allowedSessionIds.size > 0 ? [...allowedSessionIds] : [];
  if (cleanAgentId) {
    if (allowedList.length > 0) {
      clauses.push(`(agent_id = ? OR session_id IN (${allowedList.map(() => '?').join(', ')}))`);
      params.push(cleanAgentId, ...allowedList);
    } else {
      clauses.push('agent_id = ?');
      params.push(cleanAgentId);
    }
  } else if (allowedList.length > 0) {
    clauses.push(`session_id IN (${allowedList.map(() => '?').join(', ')})`);
    params.push(...allowedList);
  }
  if (anchorId) {
    clauses.push('json_valid(anchor_ids_json) AND EXISTS (SELECT 1 FROM json_each(thread_turns.anchor_ids_json) WHERE json_each.value = ?)');
    params.push(anchorId);
  }
  if (itemId) {
    clauses.push('json_valid(item_ids_json) AND EXISTS (SELECT 1 FROM json_each(thread_turns.item_ids_json) WHERE json_each.value = ?)');
    params.push(itemId);
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const sql = `SELECT turn_id, session_id, agent_id, item_ids_json, anchor_ids_json, payload_json, created_at FROM thread_turns ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ?`;
  const rows = /** @type {Array<Record<string, unknown>>} */ (db.prepare(sql).all(...params, maxItems));

  /** @type {Array<Record<string, unknown>>} */
  const matchedDesc = [];
  for (const row of rows) {
    if (!row?.turn_id) continue;
    matchedDesc.push(row);
    if (matchedDesc.length >= maxItems) break;
  }

  matchedDesc.reverse();
  /** @type {Array<Record<string, unknown>>} */
  const parsed = [];
  for (const row of matchedDesc) {
    const obj = parseJson(String(row.payload_json ?? ''), null, 'listLedgerThreadTurns-payload');
    if (obj && typeof obj === 'object') parsed.push(/** @type {Record<string, unknown>} */ (obj));
  }
  return parsed;
}

export const STATE_REV_META_KEY = 'state_rev';

/** @param {unknown} raw */
export function parsePositiveInt(raw) {
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

/**
 * 读取持久化单调 `state_rev`（取 `max(ledger_meta.state_rev, max(op_log.rev), 0)`）。
 * @param {{ getMeta?: { get: (k: string) => { value?: unknown } | undefined }, maxOpRev?: { get: () => { maxRev?: unknown } | undefined } }} stmts
 */
export function readPersistedStateRevSql(stmts) {
  const metaRev = parsePositiveInt(stmts.getMeta?.get(STATE_REV_META_KEY)?.value);
  const opRev = parsePositiveInt(stmts.maxOpRev?.get()?.maxRev);
  return Math.max(metaRev, opRev, 0);
}

/**
 * 单调写入 `ledger_meta.state_rev`（只升不降）。
 * @param {{ getMeta: { get: (k: string) => { value?: unknown } | undefined }, setMeta: { run: (k: string, v: string) => unknown }, maxOpRev: { get: () => { maxRev?: unknown } | undefined } }} stmts
 * @param {number} targetRev
 */
export function persistStateRevSql(stmts, targetRev) {
  const metaRev = parsePositiveInt(stmts.getMeta.get(STATE_REV_META_KEY)?.value);
  const opRev = parsePositiveInt(stmts.maxOpRev.get()?.maxRev);
  const nextRev = Math.max(targetRev, metaRev, opRev);
  if (nextRev > metaRev) {
    stmts.setMeta.run(STATE_REV_META_KEY, String(nextRev));
  }
  return nextRev;
}

/**
 * 解析单条 `op_log` 数据库行。
 * @param {Record<string, unknown> | null | undefined} row
 * @param {(raw: string, fallback: unknown, scope: string | null) => unknown} parseJson
 */
export function parseOpLogRow(row, parseJson) {
  if (!row) return null;
  const command = parseJson(String(row.command_json ?? ''), row.command_json, null);
  const footprint = typeof row.footprint_json === 'string' && row.footprint_json
    ? parseJson(row.footprint_json, null, 'parseOpRow-footprint')
    : null;
  return {
    opId: Number(row.op_id),
    rev: Number(row.rev),
    actorKind: row.actor_kind,
    actorId: row.actor_id ?? null,
    doc: row.doc,
    opType: row.op_type ?? null,
    sceneId: row.scene_id ?? null,
    footprint,
    command,
    undone: Boolean(row.undone),
    createdAt: row.created_at,
  };
}

/**
 * 在 SQL 层按 `rev > ?` 增量拉取 `op_log`（支持只读库直查与可选动态 Statement 缓存）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   sinceRev?: number,
 *   actorKind?: string | null,
 *   includeUndone?: boolean,
 *   limit?: number,
 *   maxLimit?: number,
 *   prepareStmt?: ((cacheKey: string, sql: string) => { all: (...args: (string | number)[]) => unknown[] }) | null,
 *   parseJson: (raw: string, fallback: unknown, scope: string | null) => unknown,
 * }} opts
 */
export function queryOpLogSinceSql(db, {
  sinceRev = 0,
  actorKind = null,
  includeUndone = true,
  limit = 200,
  maxLimit = 500,
  prepareStmt = null,
  parseJson,
}) {
  const baselineRev = Number.isFinite(Number(sinceRev)) ? Math.max(0, Math.floor(Number(sinceRev))) : 0;
  /** @type {string[]} */
  const clauses = ['rev > ?'];
  /** @type {(string | number)[]} */
  const params = [baselineRev];
  if (actorKind) {
    clauses.push('actor_kind = ?');
    params.push(actorKind);
  }
  if (!includeUndone) clauses.push('undone = 0');
  const whereClause = clauses.join(' AND ');
  const maxRows = Math.max(1, Math.min(maxLimit, Number(limit) || 200));
  const sql = `SELECT * FROM op_log WHERE ${whereClause} ORDER BY rev ASC, op_id ASC LIMIT ?`;
  const stmt = prepareStmt ? prepareStmt(`opSince:${whereClause}`, sql) : db.prepare(sql);
  const rows = /** @type {Array<Record<string, unknown>>} */ (stmt.all(...params, maxRows));
  return rows.map(row => ({
    opId: Number(row.op_id),
    rev: Number(row.rev),
    actorKind: row.actor_kind,
    actorId: row.actor_id ?? null,
    doc: row.doc,
    opType: row.op_type ?? null,
    sceneId: row.scene_id ?? null,
    footprint: typeof row.footprint_json === 'string' && row.footprint_json ? parseJson(row.footprint_json, null, 'readOpLogSince-footprint') : null,
    command: typeof row.command_json === 'string' ? parseJson(row.command_json, row.command_json, 'readOpLogSince-command') : null,
    undone: Boolean(row.undone),
    createdAt: row.created_at,
  }));
}
