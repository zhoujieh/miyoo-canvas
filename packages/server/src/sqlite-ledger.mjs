import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { within } from './project-location.mjs';
import { isPlainObject as isObject } from './runtime-utils.mjs';

export const LEDGER_FILENAME = 'runtime-ledger.sqlite';
export const DEFAULT_MAX_OP_LOG = 1000;
const SAFE_TURN_ID_RE = /^[a-zA-Z0-9._:-]{1,96}$/;
const VALID_ACTOR_KINDS = new Set(['human', 'agent']);
const READONLY_ERR_CODES = new Set(['EACCES', 'EROFS', 'EPERM']);
const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

const ledgerCache = new Map();

function sleepSyncMs(ms) {
  try {
    Atomics.wait(WAIT_BUFFER, 0, 0, Math.max(1, Math.min(200, ms)));
  } catch {
    // 主线程若不支持 Atomics.wait 则退回自旋让步
    const end = performance.now() + Math.min(25, ms);
    while (performance.now() < end) { /* busy yield */ }
  }
}

function isBusyError(error) {
  const msg = String(error?.message ?? error?.errstr ?? '').toLowerCase();
  return msg.includes('database is locked') || msg.includes('database table is locked') || error?.errcode === 5 || error?.errcode === 6;
}

function isReadonlyOpenError(error) {
  if (!error) return false;
  if (READONLY_ERR_CODES.has(error.code)) return true;
  const msg = String(error.message ?? error.errstr ?? '').toLowerCase();
  return msg.includes('readonly') || msg.includes('read-only') || msg.includes('unable to open database file') || msg.includes('attempt to write a readonly database');
}

function withSqliteRetry(fn, maxAttempts = 10) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      if (isBusyError(error) && attempt < maxAttempts - 1) {
        sleepSyncMs(12 * (attempt + 1));
        continue;
      }
      throw error;
    }
  }
  return fn();
}

/**
 * 校验并解析运行库落盘目录：
 * - 无 profileDir 时返回 `{ mode: 'memory', key }`，绝不在项目仓库写任何文件；
 * - profileDir 指向符号链接或位于 projectDir 内时抛出显式错误（防污染 Git 仓库与软链越界）；
 * - profileDir 为只读文件系统时安全降级为 `:memory:`。
 */
function resolveSafeLedgerTarget({ projectDir = null, profileDir = null } = {}) {
  if (!profileDir) {
    const scope = projectDir ? path.resolve(projectDir) : 'default';
    return { mode: 'memory', cacheKey: `memory:${scope}`, dbPath: ':memory:', profileReal: null };
  }

  let projectReal = null;
  if (projectDir) {
    try {
      projectReal = realpathSync(projectDir);
    } catch {
      projectReal = path.resolve(projectDir);
    }
  }

  const resolvedProfile = path.resolve(profileDir);
  if (projectReal && (resolvedProfile === projectReal || within(projectReal, resolvedProfile))) {
    throw new Error('对话归档与运行库目录不得位于项目仓库内');
  }

  const parentDir = path.dirname(resolvedProfile);
  let parentStat = null;
  try {
    parentStat = lstatSync(parentDir);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      if (isReadonlyOpenError(error)) {
        return { mode: 'memory', cacheKey: `readonly:${resolvedProfile}`, dbPath: ':memory:', profileReal: null };
      }
      throw error;
    }
  }
  if (parentStat?.isSymbolicLink()) {
    throw new Error('本机配置父目录禁止符号链接');
  }

  try {
    mkdirSync(resolvedProfile, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (isReadonlyOpenError(error)) {
      return { mode: 'memory', cacheKey: `readonly:${resolvedProfile}`, dbPath: ':memory:', profileReal: null };
    }
    throw error;
  }

  const profileStat = lstatSync(resolvedProfile);
  if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) {
    throw new Error('本机配置目录必须是普通目录');
  }
  const profileReal = realpathSync(resolvedProfile);
  if (projectReal && (profileReal === projectReal || within(projectReal, profileReal))) {
    throw new Error('对话归档与运行库目录不得位于项目仓库内');
  }

  const dbPath = path.join(profileReal, LEDGER_FILENAME);
  let existingDbStat = null;
  try {
    existingDbStat = lstatSync(dbPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (existingDbStat && (existingDbStat.isSymbolicLink() || !existingDbStat.isFile())) {
    throw new Error('运行库文件必须是普通文件');
  }

  return { mode: 'wal', cacheKey: `file:${dbPath}`, dbPath, profileReal };
}

const SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS ledger_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS thread_turns (
    turn_id TEXT PRIMARY KEY,
    project_id TEXT,
    batch_id TEXT,
    session_id TEXT,
    agent_id TEXT,
    status TEXT NOT NULL DEFAULT 'replied',
    source TEXT NOT NULL DEFAULT 'cursor-slice',
    item_ids_json TEXT NOT NULL DEFAULT '[]',
    anchor_ids_json TEXT NOT NULL DEFAULT '[]',
    reply_excerpt TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_thread_turns_created ON thread_turns(created_at);
  CREATE INDEX IF NOT EXISTS idx_thread_turns_session ON thread_turns(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_thread_turns_agent ON thread_turns(agent_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_thread_turns_batch ON thread_turns(batch_id);

  CREATE TABLE IF NOT EXISTS op_log (
    op_id INTEGER PRIMARY KEY AUTOINCREMENT,
    rev INTEGER NOT NULL,
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human', 'agent')),
    actor_id TEXT,
    doc TEXT NOT NULL DEFAULT 'canvas',
    op_type TEXT,
    scene_id TEXT,
    footprint_json TEXT,
    command_json TEXT NOT NULL,
    undone INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_op_log_rev ON op_log(rev);
  CREATE INDEX IF NOT EXISTS idx_op_log_actor ON op_log(actor_kind, rev DESC);
  CREATE INDEX IF NOT EXISTS idx_op_log_scene ON op_log(scene_id, rev DESC);

  CREATE TABLE IF NOT EXISTS delivery_receipts (
    batch_id TEXT PRIMARY KEY,
    project_id TEXT,
    agent_id TEXT,
    session_id TEXT,
    state TEXT NOT NULL,
    request_id TEXT,
    payload_hash TEXT,
    text_hash TEXT,
    read_at TEXT,
    receipt_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_delivery_receipts_agent ON delivery_receipts(agent_id, updated_at);
  CREATE INDEX IF NOT EXISTS idx_delivery_receipts_state ON delivery_receipts(state);
`;

function initDatabase(dbPath, isMemory) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 3000;');
    withSqliteRetry(() => {
      if (!isMemory) {
        db.exec('PRAGMA journal_mode = WAL;');
      }
      db.exec('PRAGMA synchronous = NORMAL;');
      db.exec(SCHEMA_DDL);
    });
    return db;
  } catch (error) {
    try { db.close(); } catch { /* ignore close failure on init rollback */ }
    throw error;
  }
}

function buildStatements(db) {
  return {
    getMeta: db.prepare('SELECT value FROM ledger_meta WHERE key = ?'),
    setMeta: db.prepare('INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)'),
    getTurn: db.prepare('SELECT payload_json FROM thread_turns WHERE turn_id = ?'),
    upsertTurn: db.prepare(`
      INSERT INTO thread_turns (
        turn_id, project_id, batch_id, session_id, agent_id, status, source,
        item_ids_json, anchor_ids_json, reply_excerpt, payload_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(turn_id) DO UPDATE SET
        project_id = excluded.project_id,
        batch_id = excluded.batch_id,
        session_id = excluded.session_id,
        agent_id = excluded.agent_id,
        status = excluded.status,
        source = excluded.source,
        item_ids_json = excluded.item_ids_json,
        anchor_ids_json = excluded.anchor_ids_json,
        reply_excerpt = excluded.reply_excerpt,
        payload_json = excluded.payload_json,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at
    `),
    insertTurnIfMissing: db.prepare(`
      INSERT OR IGNORE INTO thread_turns (
        turn_id, project_id, batch_id, session_id, agent_id, status, source,
        item_ids_json, anchor_ids_json, reply_excerpt, payload_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    countTurns: db.prepare('SELECT COUNT(*) AS cnt FROM thread_turns'),
    listOldestTurnIds: db.prepare('SELECT turn_id FROM thread_turns ORDER BY created_at ASC, rowid ASC LIMIT ?'),
    deleteTurnById: db.prepare('DELETE FROM thread_turns WHERE turn_id = ?'),
    listAllTurns: db.prepare('SELECT turn_id, session_id, agent_id, item_ids_json, anchor_ids_json, payload_json, created_at FROM thread_turns ORDER BY created_at ASC, rowid ASC'),
    listTurnsBySession: db.prepare('SELECT turn_id, session_id, agent_id, item_ids_json, anchor_ids_json, payload_json, created_at FROM thread_turns WHERE session_id = ? ORDER BY created_at ASC, rowid ASC'),
    maxOpRev: db.prepare('SELECT COALESCE(MAX(rev), 0) AS maxRev FROM op_log'),
    insertOp: db.prepare(`
      INSERT INTO op_log (rev, actor_kind, actor_id, doc, op_type, scene_id, footprint_json, command_json, undone, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `),
    countOps: db.prepare('SELECT COUNT(*) AS cnt FROM op_log'),
    pruneOldOps: db.prepare('DELETE FROM op_log WHERE op_id IN (SELECT op_id FROM op_log ORDER BY op_id ASC LIMIT ?)'),
    markOpUndone: db.prepare('UPDATE op_log SET undone = ? WHERE op_id = ?'),
    upsertReceipt: db.prepare(`
      INSERT INTO delivery_receipts (
        batch_id, project_id, agent_id, session_id, state, request_id,
        payload_hash, text_hash, read_at, receipt_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(batch_id) DO UPDATE SET
        project_id = excluded.project_id,
        agent_id = excluded.agent_id,
        session_id = excluded.session_id,
        state = excluded.state,
        request_id = excluded.request_id,
        payload_hash = excluded.payload_hash,
        text_hash = excluded.text_hash,
        read_at = COALESCE(excluded.read_at, delivery_receipts.read_at),
        receipt_json = excluded.receipt_json,
        updated_at = excluded.updated_at
    `),
    getReceipt: db.prepare('SELECT receipt_json FROM delivery_receipts WHERE batch_id = ?'),
    listReceipts: db.prepare('SELECT batch_id, receipt_json FROM delivery_receipts ORDER BY updated_at ASC'),
  };
}

export function absorbLegacyThreadFiles(ledger, profileReal = ledger?.profileReal) {
  if (!ledger || ledger.legacyMigrated || !profileReal) return 0;
  ledger.legacyMigrated = true;
  const metaHit = ledger.stmts.getMeta.get('legacy_threads_migrated');
  const existingCount = Number(ledger.stmts.countTurns.get()?.cnt ?? 0);
  if (metaHit?.value === '1' && existingCount > 0) return 0;

  const threadsDir = path.join(profileReal, 'threads');
  let dirStat = null;
  try {
    dirStat = lstatSync(threadsDir);
  } catch {
    dirStat = null;
  }
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    withSqliteRetry(() => ledger.stmts.setMeta.run('legacy_threads_migrated', '1'));
    return 0;
  }
  let dirReal = null;
  try {
    dirReal = realpathSync(threadsDir);
  } catch {
    return 0;
  }
  if (!within(profileReal, dirReal)) return 0;

  let entries = [];
  try {
    entries = readdirSync(dirReal, { withFileTypes: true });
  } catch {
    entries = [];
  }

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
    } catch { /* 跳过损坏的遗留归档单文件。 */ }
  }

  withSqliteRetry(() => {
    ledger.db.exec('BEGIN IMMEDIATE;');
    try {
      for (const item of imported) {
        const createdAt = item.createdAt ?? new Date().toISOString();
        const updatedAt = item.updatedAt ?? createdAt;
        ledger.stmts.insertTurnIfMissing.run(
          item.turnId,
          item.projectId ?? null,
          item.batchId ?? null,
          item.sessionId ?? null,
          item.agentId ?? null,
          item.status ?? 'replied',
          item.source ?? 'cursor-slice',
          JSON.stringify(Array.isArray(item.itemIds) ? item.itemIds : []),
          JSON.stringify(Array.isArray(item.anchorIds) ? item.anchorIds : []),
          String(item.replyExcerpt ?? ''),
          JSON.stringify(item),
          createdAt,
          updatedAt,
        );
      }
      ledger.stmts.setMeta.run('legacy_threads_migrated', '1');
      ledger.db.exec('COMMIT;');
    } catch (error) {
      try { ledger.db.exec('ROLLBACK;'); } catch { /* ignore rollback error */ }
      throw error;
    }
  });
  return imported.length;
}

export function openLedger({ projectDir = null, profileDir = null, create = true } = {}) {
  if (!create && !profileDir) {
    const target = resolveSafeLedgerTarget({ projectDir, profileDir: null });
    return ledgerCache.get(target.cacheKey) ?? null;
  }
  if (!create && profileDir) {
    const resolvedProfile = path.resolve(profileDir);
    const roKey = `readonly:${resolvedProfile}`;
    if (ledgerCache.has(roKey)) return ledgerCache.get(roKey);
    let projectReal = null;
    if (projectDir) {
      try { projectReal = realpathSync(projectDir); } catch { projectReal = path.resolve(projectDir); }
    }
    if (projectReal && (resolvedProfile === projectReal || within(projectReal, resolvedProfile))) {
      throw new Error('对话归档与运行库目录不得位于项目仓库内');
    }
    try {
      const parentSt = lstatSync(path.dirname(resolvedProfile));
      if (parentSt.isSymbolicLink()) throw new Error('本机配置父目录禁止符号链接');
      const profSt = lstatSync(resolvedProfile);
      if (profSt.isSymbolicLink() || !profSt.isDirectory()) throw new Error('本机配置目录必须是普通目录');
      const profReal = realpathSync(resolvedProfile);
      if (projectReal && (profReal === projectReal || within(projectReal, profReal))) {
        throw new Error('对话归档与运行库目录不得位于项目仓库内');
      }
      const dbCandidate = path.join(profReal, LEDGER_FILENAME);
      const hasDb = (() => { try { return lstatSync(dbCandidate).isFile(); } catch { return false; } })();
      const hasLegacyDir = (() => { try { return lstatSync(path.join(profReal, 'threads')).isDirectory(); } catch { return false; } })();
      if (!hasDb && !hasLegacyDir && !ledgerCache.has(`file:${dbCandidate}`)) return null;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }
  const target = resolveSafeLedgerTarget({ projectDir, profileDir });
  const existing = ledgerCache.get(target.cacheKey);
  if (existing) {
    if (existing.mode === 'memory') return existing;
    try {
      const st = statSync(existing.dbPath);
      if (st.ino === existing.ino) return existing;
    } catch { /* 数据库文件在测试清理后重建，关闭旧句柄重开。 */ }
    try { existing.db.close(); } catch { /* ignore */ }
    ledgerCache.delete(target.cacheKey);
  }

  let db;
  let actualMode = target.mode;
  let actualPath = target.dbPath;
  let ino = null;
  if (target.mode === 'memory') {
    db = initDatabase(':memory:', true);
  } else {
    try {
      db = initDatabase(target.dbPath, false);
      ino = statSync(target.dbPath).ino;
    } catch (error) {
      if (!isReadonlyOpenError(error)) throw error;
      actualMode = 'memory';
      actualPath = ':memory:';
      db = initDatabase(':memory:', true);
    }
  }

  const ledger = {
    mode: actualMode,
    cacheKey: target.cacheKey,
    dbPath: actualPath,
    profileReal: target.profileReal,
    ino,
    db,
    stmts: buildStatements(db),
    legacyMigrated: false,
  };
  ledgerCache.set(target.cacheKey, ledger);
  if (ledger.profileReal) {
    absorbLegacyThreadFiles(ledger, ledger.profileReal);
  }
  return ledger;
}

export function closeLedger({ projectDir = null, profileDir = null } = {}) {
  try {
    const target = resolveSafeLedgerTarget({ projectDir, profileDir });
    const entry = ledgerCache.get(target.cacheKey);
    if (!entry) return false;
    ledgerCache.delete(target.cacheKey);
    entry.db.close();
    return true;
  } catch {
    return false;
  }
}

export function closeAllLedgers() {
  let closed = 0;
  for (const [key, entry] of ledgerCache.entries()) {
    ledgerCache.delete(key);
    try {
      entry.db.close();
      closed += 1;
    } catch { /* ignore close error on shutdown */ }
  }
  return closed;
}

export function getLedgerThreadTurn({ projectDir = null, profileDir = null, turnId }) {
  const ledger = openLedger({ projectDir, profileDir, create: false });
  if (!ledger) return null;
  const row = ledger.stmts.getTurn.get(turnId);
  if (!row?.payload_json) return null;
  try {
    return JSON.parse(row.payload_json);
  } catch {
    return null;
  }
}

function runInTransaction(ledger, fn) {
  return withSqliteRetry(() => {
    ledger.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      ledger.db.exec('COMMIT;');
      return result;
    } catch (error) {
      try { ledger.db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw error;
    }
  });
}

export function upsertLedgerThreadTurn({ projectDir = null, profileDir = null, payload, maxTurns = 300 }) {
  const ledger = openLedger({ projectDir, profileDir });
  const retentionLimit = Math.max(1, Number(maxTurns) || 300);
  runInTransaction(ledger, () => {
    ledger.stmts.upsertTurn.run(
      payload.turnId, payload.projectId ?? null, payload.batchId ?? null,
      payload.sessionId ?? null, payload.agentId ?? null, payload.status ?? 'replied',
      payload.source ?? 'cursor-slice',
      JSON.stringify(Array.isArray(payload.itemIds) ? payload.itemIds : []),
      JSON.stringify(Array.isArray(payload.anchorIds) ? payload.anchorIds : []),
      String(payload.replyExcerpt ?? ''), JSON.stringify(payload),
      payload.createdAt, payload.updatedAt,
    );
    const total = Number(ledger.stmts.countTurns.get()?.cnt ?? 0);
    if (total > retentionLimit) {
      for (const old of ledger.stmts.listOldestTurnIds.all(total - retentionLimit)) {
        if (old?.turn_id && old.turn_id !== payload.turnId) ledger.stmts.deleteTurnById.run(old.turn_id);
      }
    }
  });
  return payload;
}

export function compactLedgerThreadTurns({ projectDir = null, profileDir = null, maxTurns = 300 } = {}) {
  const ledger = openLedger({ projectDir, profileDir });
  const retentionLimit = Math.max(1, Number(maxTurns) || 300);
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

export function listLedgerThreadTurns({
  projectDir = null,
  profileDir = null,
  normSessionId = null,
  cleanAgentId = null,
  allowedSessionIds = null,
  anchorId = null,
  itemId = null,
  limit = 50,
} = {}) {
  const ledger = openLedger({ projectDir, profileDir, create: false });
  if (!ledger) return [];
  const rows = normSessionId
    ? ledger.stmts.listTurnsBySession.all(normSessionId)
    : ledger.stmts.listAllTurns.all();

  const matched = [];
  for (const row of rows) {
    if (!row?.turn_id) continue;
    if (cleanAgentId) {
      const matchesAgent = row.agent_id === cleanAgentId;
      const matchesMapped = Boolean(row.session_id && allowedSessionIds?.has(row.session_id));
      if (!matchesAgent && !matchesMapped) continue;
    } else if (allowedSessionIds && allowedSessionIds.size > 0 && (!row.session_id || !allowedSessionIds.has(row.session_id))) {
      continue;
    }
    if (anchorId) {
      try {
        const anchors = JSON.parse(row.anchor_ids_json || '[]');
        if (!Array.isArray(anchors) || !anchors.includes(anchorId)) continue;
      } catch { continue; }
    }
    if (itemId) {
      try {
        const items = JSON.parse(row.item_ids_json || '[]');
        if (!Array.isArray(items) || !items.includes(itemId)) continue;
      } catch { continue; }
    }
    matched.push(row);
  }

  const maxItems = Math.max(1, Math.min(200, Number(limit) || 50));
  const selected = matched.slice(-maxItems);
  const parsed = [];
  for (const row of selected) {
    try {
      const obj = JSON.parse(row.payload_json);
      if (obj) parsed.push(obj);
    } catch { /* skip corrupt row */ }
  }
  return parsed;
}

function parseOpRow(row) {
  if (!row) return null;
  let command = null;
  let footprint = null;
  try { command = JSON.parse(row.command_json); } catch { command = row.command_json; }
  if (row.footprint_json) {
    try { footprint = JSON.parse(row.footprint_json); } catch { footprint = null; }
  }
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

export function appendOpLog({
  projectDir = null, profileDir = null, actorKind = 'human', actorId = null, rev = null,
  doc = 'canvas', opType = null, sceneId = null, footprint = null, command,
  createdAt = new Date().toISOString(), maxOps = DEFAULT_MAX_OP_LOG,
} = {}) {
  if (!VALID_ACTOR_KINDS.has(actorKind)) throw new TypeError(`actorKind 必须是 'human' 或 'agent'，收到: ${actorKind}`);
  if (command === undefined) throw new TypeError('appendOpLog 缺少 command 参数');
  const commandJson = typeof command === 'string' ? command : JSON.stringify(command);
  const parsedCommand = typeof command === 'string' ? (() => { try { return JSON.parse(command); } catch { return command; } })() : command;
  const footprintJson = footprint === null || footprint === undefined ? null : JSON.stringify(footprint);
  const ledger = openLedger({ projectDir, profileDir });
  const cap = Math.max(10, Number(maxOps) || DEFAULT_MAX_OP_LOG);

  const { assignedOpId, assignedRev } = runInTransaction(ledger, () => {
    const currentMax = Number(ledger.stmts.maxOpRev.get()?.maxRev ?? 0);
    const nextRev = Number.isInteger(rev) && rev > 0 ? rev : (currentMax + 1);
    const res = ledger.stmts.insertOp.run(
      nextRev, actorKind, actorId ?? null, String(doc || 'canvas'),
      opType ?? null, sceneId ?? null, footprintJson, commandJson, createdAt,
    );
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
  const rows = ledger.db.prepare(
    `SELECT * FROM (SELECT * FROM op_log ${whereSql} ORDER BY op_id DESC LIMIT ?) ORDER BY op_id ASC`,
  ).all(...params, maxRows);
  return rows.map(parseOpRow).filter(Boolean);
}

export function getOpLogSince(firstArg = {}, secondArg = {}) {
  const opts = typeof firstArg === 'number' ? { ...secondArg, sinceRev: firstArg } : (firstArg ?? {});
  const { projectDir = null, profileDir = null, sinceRev, rev, actorKind = null, includeUndone = true, limit = 500 } = opts;
  const baselineRev = Number.isFinite(Number(sinceRev ?? rev)) ? Number(sinceRev ?? rev) : 0;
  const ledger = openLedger({ projectDir, profileDir });
  const clauses = ['rev > ?'];
  const params = [baselineRev];
  if (actorKind) { clauses.push('actor_kind = ?'); params.push(actorKind); }
  if (!includeUndone) clauses.push('undone = 0');
  const maxRows = Math.max(1, Math.min(2000, Number(limit) || 500));
  const rows = ledger.db.prepare(
    `SELECT * FROM op_log WHERE ${clauses.join(' AND ')} ORDER BY rev ASC, op_id ASC LIMIT ?`,
  ).all(...params, maxRows);
  return rows.map(parseOpRow).filter(Boolean);
}

export function markOpLogUndone({ projectDir = null, profileDir = null, opId, undone = true } = {}) {
  const ledger = openLedger({ projectDir, profileDir });
  const res = withSqliteRetry(() => ledger.stmts.markOpUndone.run(undone ? 1 : 0, Number(opId)));
  return Number(res.changes) > 0;
}

export function upsertLedgerDeliveryReceipt({ projectDir = null, profileDir = null, projectId = null, receipt }) {
  if (!isObject(receipt) || typeof receipt.batchId !== 'string' || !receipt.batchId) return null;
  const ledger = openLedger({ projectDir, profileDir });
  const now = new Date().toISOString();
  const createdAt = receipt.createdAt ?? now;
  const updatedAt = receipt.updatedAt ?? now;
  withSqliteRetry(() => {
    ledger.stmts.upsertReceipt.run(
      receipt.batchId,
      projectId ?? receipt.projectId ?? null,
      receipt.agentId ?? null,
      receipt.sessionId ?? null,
      receipt.state ?? 'notified',
      receipt.requestId ?? null,
      receipt.payloadHash ?? null,
      receipt.textHash ?? null,
      receipt.readAt ?? null,
      JSON.stringify(receipt),
      createdAt,
      updatedAt,
    );
  });
  return receipt;
}

export function getLedgerDeliveryReceipt({ projectDir = null, profileDir = null, batchId }) {
  if (typeof batchId !== 'string' || !batchId) return null;
  const ledger = openLedger({ projectDir, profileDir });
  const row = ledger.stmts.getReceipt.get(batchId);
  if (!row?.receipt_json) return null;
  try {
    return JSON.parse(row.receipt_json);
  } catch {
    return null;
  }
}

export function listLedgerDeliveryReceipts({ projectDir = null, profileDir = null } = {}) {
  const ledger = openLedger({ projectDir, profileDir });
  const rows = ledger.stmts.listReceipts.all();
  const map = {};
  for (const row of rows) {
    if (!row?.batch_id || !row.receipt_json) continue;
    try {
      map[row.batch_id] = JSON.parse(row.receipt_json);
    } catch { /* skip corrupt row */ }
  }
  return map;
}
