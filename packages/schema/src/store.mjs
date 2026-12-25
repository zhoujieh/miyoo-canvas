import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { parseJson, updateJson } from './json.mjs';
import {
  backupBeforeSchemaUpgrade,
  compareSchemaVersions,
  DEFAULT_MAX_SCHEMA_BACKUPS,
} from './schema-backup.mjs';
import { SCHEMA_VERSION } from './validate.mjs';

const staleAfterMs = 5_000;
const lockTimeoutMs = 6_000;
const tokenPattern = /^[0-9a-f-]{36}$/;

export class StoreError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    Object.assign(this, details);
  }
}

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

function etagOf(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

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

export async function read(file) {
  const { data, etag, raw } = decode(await readFile(file));
  return { data, etag, raw };
}

async function unlinkIfPresent(file) {
  try {
    await unlink(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function tryLock(file, owner) {
  const candidate = path.join(path.dirname(file), `.miyoo-lock-${owner.token}.tmp`);
  await writeFile(candidate, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
  try {
    // 独占发布完整的锁元数据。连结目标已存在时返回 EEXIST。
    await link(candidate, file);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  } finally {
    await unlinkIfPresent(candidate);
  }
}

async function snapshotLock(file) {
  let handle;
  try {
    handle = await open(file, 'r');
    const { mtimeMs } = await handle.stat();
    const owner = JSON.parse(await handle.readFile('utf8'));
    if (!Number.isInteger(owner?.pid) || owner.pid <= 0 || !tokenPattern.test(owner.token)) return null;
    return { ...owner, mtimeMs };
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  } finally {
    await handle?.close();
  }
}

function isDead(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code === 'ESRCH') return true;
    if (error.code === 'EPERM') return false;
    throw error;
  }
}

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

function tempFile(file, token) {
  return path.join(path.dirname(file), `.miyoo-write-${token}.tmp`);
}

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

export async function withFileLock(file, fn) {
  return withLock(file, () => fn());
}

async function currentBytes(file) {
  try {
    return await readFile(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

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

function conflict(expectedEtag, currentEtag, bytes, incoming) {
  return new StoreError('ETAG_CONFLICT', '文件内容已变化', {
    currentEtag,
    expectedEtag,
    diff: { changedKeys: difference(bytes, incoming) },
  });
}

async function save(
  file,
  incoming,
  expectedEtag,
  mutator,
  compare = true,
  { targetVersion = SCHEMA_VERSION, maxBackups = DEFAULT_MAX_SCHEMA_BACKUPS } = {},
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
    let data = incoming;
    if (mutator) {
      if (!current) throw new StoreError('FILE_MISSING', '待修改的描述文件不存在');
      const draft = structuredClone(current.data);
      data = await mutator(draft) ?? draft;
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
      await confirmUnchanged();
      return { data: current.data, etag: current.etag, raw };
    }
    const targetInfo = current ? await lstat(target) : null;
    const mode = targetInfo?.isFile() ? targetInfo.mode & 0o777 : 0o600;
    try {
      const handle = await open(temporary, 'wx', mode);
      try {
        await handle.writeFile(raw, 'utf8');
        await handle.sync();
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
    return { data: JSON.parse(raw), etag: etagOf(raw), raw };
  });
}

export function write(file, data, { expectedEtag, targetVersion = SCHEMA_VERSION, maxBackups = DEFAULT_MAX_SCHEMA_BACKUPS } = {}) {
  return save(file, data, expectedEtag, undefined, true, { targetVersion, maxBackups });
}

export function patch(file, mutator, { expectedEtag, targetVersion = SCHEMA_VERSION, maxBackups = DEFAULT_MAX_SCHEMA_BACKUPS } = {}) {
  if (typeof mutator !== 'function') throw new TypeError('mutator 必须是函数');
  return save(file, undefined, expectedEtag, mutator, true, { targetVersion, maxBackups });
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function merge(target, changes) {
  if (!object(changes)) return changes;
  const entries = new Map(Object.entries(object(target) ? target : {}));
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) entries.delete(key);
    else entries.set(key, merge(entries.get(key), value));
  }
  return Object.fromEntries(entries);
}

export function mergePatchLayout(file, nodeChanges) {
  if (!object(nodeChanges)) throw new TypeError('布局补丁必须是以节点 ID 为键的对象');
  return save(file, undefined, undefined, layout => {
    layout.nodes = merge(layout.nodes, nodeChanges);
  }, false);
}
