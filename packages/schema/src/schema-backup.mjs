// @ts-check
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { link, lstat, open, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { ignoreExpectedError } from './errors.mjs';
import { compareSchemaVersions, parseSchemaVersion, SCHEMA_VERSION } from './schema-version.mjs';

export { compareSchemaVersions, parseSchemaVersion };
export const DEFAULT_MAX_SCHEMA_BACKUPS = 2;

/** @param {string} tag */
function backupTagToVersion(tag) {
  const miyooMatch = /^miyoo-(\d+)$/.exec(tag);
  if (miyooMatch) return `miyoo/${miyooMatch[1]}`;
  if (/^\d+$/.test(tag)) return Number(tag);
  return tag;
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
 * @returns {Promise<{ reason: 'missing' | 'not-regular-file', rawBytes?: undefined, mode?: undefined } | { reason?: undefined, rawBytes: Buffer, mode: number }>}
 */
async function readRegularFileNoFollow(file) {
  let info;
  try {
    info = await lstat(file);
  } catch (/** @type {any} */ error) {
    if (error.code === 'ENOENT') return { reason: 'missing' };
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return { reason: 'not-regular-file' };
  }

  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await open(file, flags);
  } catch (/** @type {any} */ error) {
    if (error.code === 'ENOENT') return { reason: 'missing' };
    if (error.code === 'ELOOP') return { reason: 'not-regular-file' };
    throw error;
  }
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) return { reason: 'not-regular-file' };
    const rawBytes = await handle.readFile();
    return { rawBytes, mode: fdStat.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

/**
 * @param {string} file
 * @param {number} maxBackups
 * @returns {Promise<string[]>}
 */
async function pruneOldBackups(file, maxBackups) {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.bak.v`;
  const entries = await ignoreExpectedError(readdir(dir), ['ENOENT', 'ENOTDIR'], /** @type {string[]} */ ([]));
  const backups = [];
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const tag = name.slice(prefix.length);
    if (!tag) continue;
    const fullPath = path.join(dir, name);
    const info = await ignoreExpectedError(lstat(fullPath), ['ENOENT', 'ENOTDIR'], null);
    if (!info || info.isSymbolicLink() || !info.isFile()) continue;
    backups.push({ name, fullPath, version: backupTagToVersion(tag), mtimeMs: info.mtimeMs });
  }
  if (backups.length <= maxBackups) return [];

  backups.sort((a, b) => {
    const cmp = compareSchemaVersions(a.version, b.version);
    if (cmp !== null && cmp !== 0) return cmp;
    if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
    return a.name.localeCompare(b.name);
  });

  const toRemove = backups.slice(0, backups.length - maxBackups);
  for (const item of toRemove) {
    await unlinkIfPresent(item.fullPath);
  }
  return toRemove.map(item => item.fullPath);
}

/**
 * Atomically create `<file>.bak.v<oldVersion>` in the same directory before
 * overwriting an existing regular JSON file whose schemaVersion/schema is lower
 * than `targetVersion`.
 * - Rejects symlinks / non-regular files via `lstat` + `O_NOFOLLOW`.
 * - Publishes via `link(tempPath, backupPath)` to eliminate TOCTOU overwrite races.
 * - Retains at most `maxBackups` (default 2) most recent regular backup files.
 * @param {string} file
 * @param {{ targetVersion?: string | number, maxBackups?: number }} [options]
 */
export async function backupBeforeSchemaUpgrade(
  file,
  { targetVersion = SCHEMA_VERSION, maxBackups = DEFAULT_MAX_SCHEMA_BACKUPS } = {},
) {
  const loaded = await readRegularFileNoFollow(file);
  if (loaded.reason) {
    return { backedUp: false, reason: loaded.reason };
  }
  const { rawBytes, mode } = loaded;

  let doc;
  try {
    doc = JSON.parse(rawBytes.toString('utf8'));
  } catch {
    return { backedUp: false, reason: 'unparseable' };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { backedUp: false, reason: 'not-object' };
  }

  const oldVersion = Object.hasOwn(doc, 'schemaVersion') ? doc.schemaVersion : doc.schema;
  if (compareSchemaVersions(oldVersion, targetVersion) !== -1) {
    return { backedUp: false, reason: 'not-upgrade', oldVersion, targetVersion };
  }

  const parsedOld = /** @type {{ family: 'numeric' | 'miyoo' | 'semver', parts: number[], tag: string }} */ (parseSchemaVersion(oldVersion));
  const backupPath = `${file}.bak.v${parsedOld.tag}`;
  const tempPath = path.join(path.dirname(file), `.miyoo-bak-${randomUUID()}.tmp`);

  try {
    const handle = await open(tempPath, 'wx', mode);
    try {
      await handle.writeFile(rawBytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(tempPath, backupPath);
    } catch (/** @type {any} */ error) {
      if (error.code === 'EEXIST') {
        return { backedUp: false, reason: 'exists', backupPath, oldVersion, targetVersion, pruned: [] };
      }
      throw error;
    }
  } finally {
    await unlinkIfPresent(tempPath);
  }

  const pruned = await pruneOldBackups(file, maxBackups);
  return { backedUp: true, backupPath, oldVersion, targetVersion, pruned };
}
