// @ts-check
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { link, lstat, mkdir, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { parseJson, updateJson } from './json.mjs';
import {
  backupBeforeSchemaUpgrade,
  compareSchemaVersions,
  DEFAULT_MAX_SCHEMA_BACKUPS,
} from './schema-backup.mjs';
import { DOCUMENT_NAMES, migrateDocumentToVersion, SCHEMA_VERSION } from './validate-schema.mjs';

/**
 * @typedef {import('./schema-types.d.mts').DocumentName} DocumentName
 * @typedef {import('./schema-types.d.mts').DocumentSchemaMap} DocumentSchemaMap
 * @typedef {import('./schema-types.d.mts').ProfileDocument} ProfileDocument
 * @typedef {import('./schema-types.d.mts').CanvasDocument} CanvasDocument
 * @typedef {import('./schema-types.d.mts').LayoutDocument} LayoutDocument
 * @typedef {import('./schema-types.d.mts').AnnotationsDocument} AnnotationsDocument
 * @typedef {import('./schema-types.d.mts').OverridesDocument} OverridesDocument
 * @typedef {import('./schema-types.d.mts').ChangesDocument} ChangesDocument
 * @typedef {DocumentSchemaMap[DocumentName]} KnownSchemaDocument
 * @typedef {KnownSchemaDocument | (Record<string, any> & { schema: string })} StoreDocument
 * @typedef {NonNullable<LayoutDocument['nodes']>[string]} LayoutNodeEntry
 * @typedef {Record<string, Partial<LayoutNodeEntry> | Record<string, any> | null>} LayoutNodeChanges
 * @typedef {{
 *   expectedEtag?: string | null,
 *   targetVersion?: string | number,
 *   maxBackups?: number,
 *   ensureProjectUuid?: boolean,
 * }} StoreWriteOptions
 */

/**
 * @template [T=StoreDocument]
 * @typedef {{ data: T, etag: string, raw: string }} StoreReadResult
 */

/**
 * @template [T=StoreDocument]
 * @typedef {{ data: T, etag: string, raw: string, stat: import('node:fs').Stats | null }} StoreWriteResult
 */

/**
 * @template {DocumentName | string | null | undefined} [D=undefined]
 * @typedef {{
 *   expectedEtag?: string | null,
 *   targetVersion?: string | number,
 *   maxBackups?: number,
 *   autoMigrate?: boolean,
 *   docName?: D,
 *   ensureProjectUuid?: boolean,
 * }} StorePatchOptions
 */

/**
 * @template [T=any]
 * @template {DocumentName | string | null | undefined} [D=undefined]
 * @typedef {D extends DocumentName ? DocumentSchemaMap[D] : T} ResolvedStoreDocument
 */

const staleAfterMs = 5_000;
const lockTimeoutMs = 6_000;
const tokenPattern = /^[0-9a-f-]{36}$/;
export const PROJECT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** @param {unknown} value @returns {value is string} */
export function isValidProjectUuid(value) {
  return typeof value === 'string' && PROJECT_UUID_PATTERN.test(value.trim());
}

export class StoreError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, any>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    Object.assign(this, details);
  }
}

/**
 * @param {any} data
 * @param {boolean} writing
 * @param {{ allowLowerMajor?: boolean, targetVersion?: string | number }} [options]
 */
function checkEnvelope(data, writing, { allowLowerMajor = false, targetVersion = SCHEMA_VERSION } = {}) {
  const cmp = compareSchemaVersions(data?.schema, targetVersion);
  if (cmp === null) {
    throw new StoreError('STRUCTURE_INVALID', '缺少有效的 schema 版本');
  }
  if (!writing) return;
  if (cmp > 0) {
    throw new StoreError('SCHEMA_MAJOR_UNSUPPORTED', '此 schema 主版本只能读取');
  }
  if (cmp < 0 && !allowLowerMajor) {
    throw new StoreError('SCHEMA_MAJOR_UNSUPPORTED', '写入目标必须使用当前 schema 主版本');
  }
}

/** @param {Buffer | string} bytes */
function etagOf(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** @param {Buffer} bytes */
function decode(bytes) {
  let parsed;
  try {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    parsed = { ...parseJson(raw), raw, etag: etagOf(bytes) };
  } catch (error) {
    throw new StoreError('STRUCTURE_INVALID', '文件不是有效的 UTF-8 JSON', { cause: error });
  }
  if (parsed.duplicates.length) {
    throw new StoreError('DUPLICATE_KEY', '描述文件存在重复键', { paths: parsed.duplicates });
  }
  checkEnvelope(parsed.data, false);
  return parsed;
}

/**
 * 读取并校验单个 Schema 文档（支持通过泛型参数指定具体文档模型，如 `CanvasDocument` / `LayoutDocument` / `ProfileDocument`）。
 * @template [T=any]
 * @param {string} file
 * @returns {Promise<{ data: T, etag: string, raw: string }>}
 */
export async function read(file) {
  const { data, etag, raw } = decode(await readFile(file));
  return { data, etag, raw };
}

/** @param {string} file */
function tryLstatSync(file) {
  try {
    return lstatSync(file);
  } catch {
    return null;
  }
}

/** @param {string} file */
async function unlinkIfPresent(file) {
  try {
    await unlink(file);
  } catch (/** @type {any} */ error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

/**
 * @param {string} file
 * @param {{ pid: number, token: string }} owner
 */
async function tryLock(file, owner) {
  const candidate = path.join(path.dirname(file), `.miyoo-lock-${owner.token}.tmp`);
  await writeFile(candidate, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
  try {
    // 独占发布完整的锁元数据。连结目标已存在时返回 EEXIST。
    await link(candidate, file);
    return true;
  } catch (/** @type {any} */ error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  } finally {
    await unlinkIfPresent(candidate);
  }
}

/** @param {string} file */
async function snapshotLock(file) {
  let handle;
  try {
    handle = await open(file, 'r');
    const { mtimeMs } = await handle.stat();
    const owner = JSON.parse(await handle.readFile('utf8'));
    if (!Number.isInteger(owner?.pid) || owner.pid <= 0 || !tokenPattern.test(owner.token)) return null;
    return { ...owner, mtimeMs };
  } catch (/** @type {any} */ error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  } finally {
    await handle?.close();
  }
}

/** @param {number} pid */
function isDead(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (/** @type {any} */ error) {
    if (error.code === 'ESRCH') return true;
    if (error.code === 'EPERM') return false;
    throw error;
  }
}

/**
 * @param {string} file
 * @param {(stale: { pid: number, token: string, mtimeMs: number }) => Promise<void>} [cleanUp]
 */
async function reclaim(file, cleanUp) {
  const stale = await snapshotLock(file);
  if (!stale || Date.now() - stale.mtimeMs < staleAfterMs || !isDead(stale.pid)) return;
  // 同一旧锁的回收者串行化。拿到回收锁后重新核对身份，避免删掉后继写者的锁。
  const guard = path.join(path.dirname(file), `.miyoo-reap-${stale.token}.lock`);
  const reaper = { pid: process.pid, token: randomUUID() };
  if (!await tryLock(guard, reaper)) {
    await reclaim(guard);
    return;
  }
  try {
    if ((await snapshotLock(file))?.token !== stale.token) return;
    await cleanUp?.(stale);
    await unlinkIfPresent(file);
  } finally {
    await unlinkIfPresent(guard);
  }
}

/**
 * @param {string} file
 * @param {string} token
 */
function tempFile(file, token) {
  return path.join(path.dirname(file), `.miyoo-write-${token}.tmp`);
}

/**
 * @template T
 * @param {string} file
 * @param {(target: string, temporary: string) => Promise<T>} update
 * @returns {Promise<T>}
 */
async function withLock(file, update) {
  const parent = await realpath(path.dirname(file));
  file = path.join(parent, path.basename(file));
  const lock = `${file}.lock`;
  const owner = { pid: process.pid, token: randomUUID() };
  const deadline = performance.now() + lockTimeoutMs;
  for (;;) {
    if (await tryLock(lock, owner)) break;
    await reclaim(lock, stale => unlinkIfPresent(tempFile(file, stale.token)));
    if (performance.now() >= deadline) throw new StoreError('LOCK_TIMEOUT', '等待描述文件锁超时');
    await delay(20);
  }
  try {
    return await update(file, tempFile(file, owner.token));
  } finally {
    await unlinkIfPresent(lock);
  }
}

/**
 * @template T
 * @param {string} file
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withFileLock(file, fn) {
  return withLock(file, () => fn());
}

/**
 * 按规范路径字典序依次获取多把跨进程文件锁，避免并发双写死锁或锁目标错位。
 * @template T
 * @param {readonly (string | null | undefined)[]} files
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withFileLocks(files, fn) {
  /** @type {string[]} */
  const normalized = [];
  for (const raw of files) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    await mkdir(path.dirname(raw), { recursive: true });
    const parent = await realpath(path.dirname(raw));
    normalized.push(path.join(parent, path.basename(raw)));
  }
  const ordered = [...new Set(normalized)].sort();
  /** @param {number} idx @returns {Promise<T>} */
  const acquire = idx => (idx >= ordered.length ? fn() : withLock(ordered[idx], () => acquire(idx + 1)));
  return acquire(0);
}

/**
 * 通用受保护 JSON 原子写入原语：持跨进程文件锁（默认）执行 `open('wx') + fsync + rename`。
 * 若外层已通过 `withFileLock` / `withFileLocks` 持有目标锁，可传 `{ holdLock: false }` 避免重入。
 * @param {string} file
 * @param {unknown} value
 * @param {{ mode?: number, holdLock?: boolean }} [options]
 * @returns {Promise<{ raw: string, etag: string }>}
 */
export async function writeLockedJson(file, value, { mode = 0o600, holdLock = true } = {}) {
  await mkdir(path.dirname(file), { recursive: true });
  const raw = `${JSON.stringify(value, null, 2)}\n`;
  /** @param {string} target @param {string} temporary */
  const persist = async (target, temporary) => {
    try {
      const handle = await open(temporary, 'wx', mode);
      try {
        await handle.writeFile(raw, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, target);
    } finally {
      await unlinkIfPresent(temporary);
    }
    return { raw, etag: etagOf(raw) };
  };
  if (holdLock) return withLock(file, persist);
  const parent = await realpath(path.dirname(file));
  const target = path.join(parent, path.basename(file));
  return persist(target, tempFile(target, randomUUID()));
}

/** @param {string} file */
async function currentBytes(file) {
  try {
    return await readFile(file);
  } catch (/** @type {any} */ error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * @param {Buffer | null} bytes
 * @param {any} incoming
 */
function difference(bytes, incoming) {
  if (!incoming) return null;
  let current;
  try {
    current = bytes ? decode(bytes).data : {};
  } catch (error) {
    if (error instanceof StoreError) return null;
    throw error;
  }
  const keys = new Set([...Object.keys(current), ...Object.keys(incoming)]);
  return [...keys].filter(key =>
    Object.hasOwn(current, key) !== Object.hasOwn(incoming, key) ||
    !isDeepStrictEqual(current[key], incoming[key])
  ).sort();
}

/**
 * @param {string | null | undefined} expectedEtag
 * @param {string | null} currentEtag
 * @param {Buffer | null} bytes
 * @param {any} incoming
 */
function conflict(expectedEtag, currentEtag, bytes, incoming) {
  return new StoreError('ETAG_CONFLICT', '文件内容已变化', {
    currentEtag,
    expectedEtag,
    diff: { changedKeys: difference(bytes, incoming) },
  });
}

/**
 * @param {string} filePath
 * @returns {import('./schema-types.d.mts').DocumentName | null}
 */
function inferDocumentName(filePath) {
  const stem = path.basename(filePath, '.json');
  return DOCUMENT_NAMES.includes(/** @type {any} */ (stem))
    ? /** @type {import('./schema-types.d.mts').DocumentName} */ (stem)
    : null;
}

/**
 * @param {string} file
 * @param {any} incoming
 * @param {string | null | undefined} expectedEtag
 * @param {((draft: any) => any) | undefined} mutator
 * @param {boolean} [compare]
 * @param {{
 *   targetVersion?: string | number,
 *   maxBackups?: number,
 *   autoMigrate?: boolean,
 *   docName?: import('./schema-types.d.mts').DocumentName | string | null,
 *   ensureProjectUuid?: boolean,
 * }} [options]
 */
async function save(
  file,
  incoming,
  expectedEtag,
  mutator,
  compare = true,
  {
    targetVersion = SCHEMA_VERSION,
    maxBackups = DEFAULT_MAX_SCHEMA_BACKUPS,
    autoMigrate = false,
    docName = undefined,
    ensureProjectUuid = false,
  } = {},
) {
  if (compare && expectedEtag !== null &&
      (typeof expectedEtag !== 'string' || !/^[a-f0-9]{64}$/.test(expectedEtag))) {
    throw new TypeError('expectedEtag 必须是 SHA-256 十六进制摘要，创建文件时传 null');
  }
  return withLock(file, async (target, temporary) => {
    const bytes = await currentBytes(target);
    const currentEtag = bytes && etagOf(bytes);
    if (compare && currentEtag !== expectedEtag) throw conflict(expectedEtag, currentEtag, bytes, incoming);
    const current = bytes && decode(bytes);
    if (current) checkEnvelope(current.data, true, { allowLowerMajor: true, targetVersion });
    const resolvedDocName = docName ?? inferDocumentName(target);
    let data = incoming;
    if (mutator) {
      if (!current) throw new StoreError('FILE_MISSING', '待修改的描述文件不存在');
      const needsAutoMigrate = Boolean(autoMigrate && compareSchemaVersions(current.data?.schema, targetVersion) === -1);
      let draft = structuredClone(current.data);
      if (needsAutoMigrate) {
        draft = migrateDocumentToVersion(resolvedDocName, draft, targetVersion);
      }
      data = await mutator(draft) ?? draft;
      if (needsAutoMigrate && compareSchemaVersions(data?.schema, targetVersion) === -1) {
        data = migrateDocumentToVersion(resolvedDocName, data, targetVersion);
      }
    }
    if (
      ensureProjectUuid
      && resolvedDocName === 'canvas'
      && data
      && typeof data === 'object'
      && !Array.isArray(data)
      && !isValidProjectUuid(data.projectUuid)
    ) {
      const preserved = isValidProjectUuid(current?.data?.projectUuid)
        ? current.data.projectUuid.trim().toLowerCase()
        : randomUUID();
      data = { ...data, projectUuid: preserved };
    }

    checkEnvelope(data, true, { allowLowerMajor: false, targetVersion });
    const formatted = JSON.stringify(data, null, 2);
    const serialized = JSON.parse(formatted);
    checkEnvelope(serialized, true, { allowLowerMajor: false, targetVersion });
    const raw = current ? updateJson(current.raw, current, serialized, data) : formatted + '\n';
    async function confirmUnchanged() {
      const latest = await currentBytes(target);
      const latestEtag = latest && etagOf(latest);
      if (latestEtag !== currentEtag) throw conflict(currentEtag, latestEtag, latest, data);
    }
    if (raw === current?.raw) {
      const beforeStat = tryLstatSync(target);
      await confirmUnchanged();
      const afterStat = tryLstatSync(target);
      const stat = beforeStat && afterStat && beforeStat.ino === afterStat.ino ? afterStat : null;
      return { data: current.data, etag: current.etag, raw, stat };
    }
    const targetInfo = current ? await lstat(target) : null;
    const mode = targetInfo?.isFile() ? targetInfo.mode & 0o777 : 0o600;
    let tempStat = null;
    try {
      const handle = await open(temporary, 'wx', mode);
      try {
        await handle.writeFile(raw, 'utf8');
        await handle.sync();
        tempStat = await handle.stat();
      } finally {
        await handle.close();
      }
      await confirmUnchanged();
      if (current && compareSchemaVersions(current.data?.schema, targetVersion) === -1) {
        await backupBeforeSchemaUpgrade(target, { targetVersion, maxBackups });
      }
      await rename(temporary, target);
    } finally {
      await unlinkIfPresent(temporary);
    }
    const afterStat = tryLstatSync(target);
    const stat = afterStat && (!tempStat || afterStat.ino === tempStat.ino) ? afterStat : tempStat;
    return { data: JSON.parse(raw), etag: etagOf(raw), raw, stat };
  });
}

/**
 * 写入单个 Schema 文档（自动沿用入参文档类型，或显式指定 `CanvasDocument` / `LayoutDocument` 等泛型）。
 * @template [T=StoreDocument]
 * @param {string} file
 * @param {T} data
 * @param {StoreWriteOptions} [options]
 * @returns {Promise<{ data: T, etag: string, raw: string, stat: import('node:fs').Stats | null }>}
 */
export function write(file, data, {
  expectedEtag,
  targetVersion = SCHEMA_VERSION,
  maxBackups = DEFAULT_MAX_SCHEMA_BACKUPS,
  ensureProjectUuid = false,
} = {}) {
  return save(file, data, expectedEtag, undefined, true, { targetVersion, maxBackups, ensureProjectUuid });
}

/**
 * 在文件锁内读取并原地/返回修改单个 Schema 文档；传入 `docName` 时自动按 `DocumentSchemaMap` 推导草稿与返回值类型。
 * @template [T=any]
 * @template {DocumentName | string | null | undefined} [D=undefined]
 * @param {string} file
 * @param {(draft: D extends DocumentName ? DocumentSchemaMap[D] : T) => NoInfer<D extends DocumentName ? DocumentSchemaMap[D] : T> | void | Promise<NoInfer<D extends DocumentName ? DocumentSchemaMap[D] : T> | void>} mutator
 * @param {StorePatchOptions<D>} [options]
 * @returns {Promise<{ data: D extends DocumentName ? DocumentSchemaMap[D] : T, etag: string, raw: string, stat: import('node:fs').Stats | null }>}
 */
export function patch(file, mutator, {
  expectedEtag,
  targetVersion = SCHEMA_VERSION,
  maxBackups = DEFAULT_MAX_SCHEMA_BACKUPS,
  autoMigrate = false,
  docName = undefined,
  ensureProjectUuid = false,
} = {}) {
  if (typeof mutator !== 'function') throw new TypeError('mutator 必须是函数');
  return save(file, undefined, expectedEtag, mutator, true, {
    targetVersion,
    maxBackups,
    autoMigrate,
    docName,
    ensureProjectUuid,
  });
}

/** @param {unknown} value */
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {any} target
 * @param {any} changes
 * @returns {any}
 */
function merge(target, changes) {
  if (!object(changes)) return changes;
  const entries = new Map(Object.entries(object(target) ? target : {}));
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) entries.delete(key);
    else entries.set(key, merge(entries.get(key), value));
  }
  return Object.fromEntries(entries);
}

/**
 * 合并局部节点坐标补丁至 `layout.json` 并返回最新 `LayoutDocument` 写入结果。
 * @param {string} file
 * @param {LayoutNodeChanges} nodeChanges
 * @returns {Promise<{ data: LayoutDocument, etag: string, raw: string, stat: import('node:fs').Stats | null }>}
 */
export function mergePatchLayout(file, nodeChanges) {
  if (!object(nodeChanges)) throw new TypeError('布局补丁必须是以节点 ID 为键的对象');
  return save(file, undefined, undefined, layout => {
    layout.nodes = merge(layout.nodes, nodeChanges);
  }, false);
}
