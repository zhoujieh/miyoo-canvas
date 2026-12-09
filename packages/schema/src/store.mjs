import { randomUUID } from 'node:crypto';
import { link, open, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { hasUnsupportedMajor, SCHEMA_VERSION } from './validate.mjs';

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

function validRev(rev) {
  return Number.isSafeInteger(rev) && rev >= 1;
}

function checkEnvelope(data, writing) {
  if (hasUnsupportedMajor(data)) {
    if (writing) throw new StoreError('SCHEMA_MAJOR_UNSUPPORTED', '此 schema 主版本只能读取');
  } else if (data?.schema !== SCHEMA_VERSION) {
    throw new StoreError('STRUCTURE_INVALID', '缺少有效的 schema 版本');
  }
  if (!validRev(data.rev)) throw new StoreError('STRUCTURE_INVALID', 'rev 必须为正的安全整数');
}

export async function read(file) {
  const raw = await readFile(file, 'utf8');
  const data = JSON.parse(raw);
  checkEnvelope(data, false);
  return { data, rev: data.rev, raw };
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
  try {
    await writeFile(candidate, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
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

async function currentFile(file) {
  try {
    return await read(file);
  } catch (error) {
    if (error.code === 'ENOENT') return { data: undefined, rev: 0, raw: undefined };
    throw error;
  }
}

function withoutRev({ rev, ...data }) {
  return data;
}

function changedKeys(current, incoming) {
  const keys = new Set([...Object.keys(current), ...Object.keys(incoming)]);
  return [...keys].filter(key => key !== 'rev' && (
    Object.hasOwn(current, key) !== Object.hasOwn(incoming, key) ||
    !isDeepStrictEqual(current[key], incoming[key])
  )).sort();
}

function replaceRawRev(raw, rev) {
  // 匹配完整 JSON 字符串，避免把嵌套字段、字符串内容或转义键误当成顶层修订号。
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g;
  let depth = 0;
  let lastRev;
  for (const token of raw.matchAll(tokens)) {
    if (token[0] === '{' || token[0] === '[') depth++;
    if (token[0] === '}' || token[0] === ']') depth--;
    if (depth === 1 && token[0].startsWith('"') && JSON.parse(token[0]) === 'rev') {
      const afterKey = token.index + token[0].length;
      const match = /^\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(raw.slice(afterKey));
      if (match) lastRev = [afterKey + match[0].length - match[1].length, afterKey + match[0].length];
    }
  }
  return raw.slice(0, lastRev[0]) + rev + raw.slice(lastRev[1]);
}

async function save(file, data, expectedRev, mutator) {
  if (expectedRev !== 0 && !validRev(expectedRev)) throw new TypeError('expectedRev 必须为非负的安全整数');
  return withLock(file, async (target, temporary) => {
    const current = await currentFile(target);
    if (current.data) checkEnvelope(current.data, true);
    if (current.rev !== expectedRev) {
      throw new StoreError('REV_CONFLICT', '文件修订号冲突', {
        currentRev: current.rev,
        expectedRev,
        diff: data ? { changedKeys: changedKeys(current.data ?? {}, data) } : { changedKeys: null },
      });
    }
    if (mutator) {
      if (!current.data) throw new StoreError('FILE_MISSING', '待修改的描述文件不存在');
      const draft = structuredClone(current.data);
      data = await mutator(draft) ?? draft;
    }

    const rev = current.rev + 1;
    const next = { ...data, rev };
    checkEnvelope(next, true);
    const unchanged = current.data && isDeepStrictEqual(withoutRev(current.data), withoutRev(next));
    const raw = unchanged ? replaceRawRev(current.raw, rev) : `${JSON.stringify(next, null, 2)}\n`;
    const mode = current.data ? (await stat(target)).mode & 0o777 : 0o600;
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
    return { data: JSON.parse(raw), rev, raw };
  });
}

export function write(file, data, { expectedRev } = {}) {
  return save(file, data, expectedRev);
}

export function patch(file, mutator, { expectedRev } = {}) {
  if (typeof mutator !== 'function') throw new TypeError('mutator 必须是函数');
  return save(file, undefined, expectedRev, mutator);
}
