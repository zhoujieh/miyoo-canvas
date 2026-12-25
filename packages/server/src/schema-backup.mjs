import { randomUUID } from 'node:crypto';
import { open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  patch as schemaPatch,
  read,
  SCHEMA_VERSION,
  StoreError,
  validateDocument,
  write as schemaWrite,
} from '@miyoo/schema';

export { read, SCHEMA_VERSION, StoreError, validateDocument };

export const DEFAULT_MAX_SCHEMA_BACKUPS = 2;

/**
 * Parse supported schema version representations:
 * - "miyoo/<n>" (e.g. "miyoo/0", "miyoo/1")
 * - semver string "x.y" / "x.y.z" (optional leading "v")
 * - non-negative integer
 */
export function parseSchemaVersion(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return { family: 'numeric', parts: [value], tag: String(value) };
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const miyooMatch = /^miyoo\/(\d+)$/.exec(trimmed);
  if (miyooMatch) {
    const n = Number(miyooMatch[1]);
    return { family: 'miyoo', parts: [n], tag: `miyoo-${n}` };
  }
  const semverMatch = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (semverMatch) {
    const parts = [
      Number(semverMatch[1]),
      Number(semverMatch[2]),
      semverMatch[3] !== undefined ? Number(semverMatch[3]) : 0,
    ];
    const tag = trimmed.startsWith('v') ? trimmed.slice(1) : trimmed;
    return { family: 'semver', parts, tag };
  }
  return null;
}

/**
 * Compare two schema versions.
 * Returns -1 if a < b, 0 if equal, 1 if a > b, or null if incompatible/invalid.
 */
export function compareSchemaVersions(a, b) {
  const pa = parseSchemaVersion(a);
  const pb = parseSchemaVersion(b);
  if (!pa || !pb || pa.family !== pb.family) return null;
  const len = Math.max(pa.parts.length, pb.parts.length);
  for (let i = 0; i < len; i += 1) {
    const da = pa.parts[i] ?? 0;
    const db = pb.parts[i] ?? 0;
    if (da < db) return -1;
    if (da > db) return 1;
  }
  return 0;
}

function backupTagToVersion(tag) {
  const miyooMatch = /^miyoo-(\d+)$/.exec(tag);
  if (miyooMatch) return `miyoo/${miyooMatch[1]}`;
  if (/^\d+$/.test(tag)) return Number(tag);
  return tag;
}

async function unlinkIfPresent(file) {
  try {
    await unlink(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function pruneOldBackups(file, maxBackups) {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.bak.v`;
  const entries = await readdir(dir).catch(() => []);
  const backups = [];
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const tag = name.slice(prefix.length);
    if (!tag) continue;
    const fullPath = path.join(dir, name);
    const info = await stat(fullPath).catch(() => null);
    if (!info || !info.isFile()) continue;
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
 * overwriting an existing JSON file whose schemaVersion/schema is lower than
 * `targetVersion`. Retains at most `maxBackups` (default 2) most recent backups.
 */
export async function backupBeforeSchemaUpgrade(
  file,
  { targetVersion = SCHEMA_VERSION, maxBackups = DEFAULT_MAX_SCHEMA_BACKUPS } = {},
) {
  let rawBytes;
  let mode = 0o600;
  try {
    const [bytes, info] = await Promise.all([readFile(file), stat(file)]);
    rawBytes = bytes;
    mode = info.mode & 0o777;
  } catch (error) {
    if (error.code === 'ENOENT') return { backedUp: false, reason: 'missing' };
    throw error;
  }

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

  const parsedOld = parseSchemaVersion(oldVersion);
  const backupPath = `${file}.bak.v${parsedOld.tag}`;
  const alreadyExists = await stat(backupPath).then(() => true, () => false);
  if (alreadyExists) {
    const pruned = await pruneOldBackups(file, maxBackups);
    return { backedUp: false, reason: 'exists', backupPath, oldVersion, targetVersion, pruned };
  }

  const tempPath = path.join(path.dirname(file), `.miyoo-bak-${randomUUID()}.tmp`);
  try {
    const handle = await open(tempPath, 'wx', mode);
    try {
      await handle.writeFile(rawBytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tempPath, backupPath);
  } finally {
    await unlinkIfPresent(tempPath);
  }

  const pruned = await pruneOldBackups(file, maxBackups);
  return { backedUp: true, backupPath, oldVersion, targetVersion, pruned };
}

export async function write(file, data, options = {}) {
  const targetVersion = data?.schemaVersion ?? data?.schema ?? SCHEMA_VERSION;
  await backupBeforeSchemaUpgrade(file, { targetVersion });
  return schemaWrite(file, data, options);
}

export async function patch(file, mutator, options = {}) {
  const targetVersion = options.targetVersion ?? SCHEMA_VERSION;
  await backupBeforeSchemaUpgrade(file, { targetVersion });
  return schemaPatch(file, mutator, options);
}
