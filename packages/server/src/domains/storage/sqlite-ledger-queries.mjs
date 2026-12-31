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
    clauses.push('anchor_ids_json LIKE ?');
    params.push(`%${anchorId}%`);
  }
  if (itemId) {
    clauses.push('item_ids_json LIKE ?');
    params.push(`%${itemId}%`);
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const hasJsonFilter = Boolean(anchorId || itemId);
  const fetchLimit = hasJsonFilter ? Math.min(500, Math.max(maxItems * 4, 200)) : maxItems;
  const sql = `SELECT turn_id, session_id, agent_id, item_ids_json, anchor_ids_json, payload_json, created_at FROM thread_turns ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ?`;
  const rows = /** @type {Array<Record<string, unknown>>} */ (db.prepare(sql).all(...params, fetchLimit));

  /** @type {Array<Record<string, unknown>>} */
  const matchedDesc = [];
  for (const row of rows) {
    if (!row?.turn_id) continue;
    if (anchorId) {
      const anchors = parseJson(String(row.anchor_ids_json || '[]'), null, 'listLedgerThreadTurns-anchors');
      if (!Array.isArray(anchors) || !anchors.includes(anchorId)) continue;
    }
    if (itemId) {
      const items = parseJson(String(row.item_ids_json || '[]'), null, 'listLedgerThreadTurns-items');
      if (!Array.isArray(items) || !items.includes(itemId)) continue;
    }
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
