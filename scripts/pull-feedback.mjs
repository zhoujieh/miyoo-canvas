import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { patch, read, SCHEMA_VERSION, StoreError, write } from '@miyoo/schema';

const execFileAsync = promisify(execFile);

export const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export const SYNC_STATE_SCHEMA = 'miyoo/sync-state/v0';
const MAX_PATCH_RETRIES = 5;

function sha256(input) {
  return createHash('sha256').update(input).digest('hex');
}

function normalizeOptionalDir(dir) {
  if (typeof dir !== 'string') return undefined;
  const trimmed = dir.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * 按与服务端 `projectScope` 完全一致的算法计算跨机远端作用域哈希（接受远端绝对路径字符串）。
 */
export function computeProjectScopeFromPaths(descDir, profileDir) {
  const normalizedProfile = normalizeOptionalDir(profileDir);
  return sha256(JSON.stringify([descDir, normalizedProfile]));
}

/**
 * 与 `packages/server/src/project.mjs` 的 `projectScope` 完全一致的本机作用域哈希。
 */
export async function computeLocalProjectScope(descDir, profileDir) {
  const normalizedProfile = normalizeOptionalDir(profileDir);
  const descReal = await realpath(descDir);
  const profileReal = normalizedProfile ? await realpath(normalizedProfile) : undefined;
  return sha256(JSON.stringify([descReal, profileReal]));
}

export function isRemoteSshTarget(target) {
  if (typeof target !== 'string') return false;
  const trimmed = target.trim();
  if (!trimmed || path.isAbsolute(trimmed)) return false;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return false;
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0) return false;
  const hostPart = trimmed.slice(0, colonIdx);
  return !hostPart.includes('/') && !hostPart.includes('\\');
}

function splitSshTarget(target) {
  const colonIdx = target.indexOf(':');
  return {
    host: target.slice(0, colonIdx),
    remotePath: target.slice(colonIdx + 1).replace(/\/+$/, ''),
  };
}

function normalizeAnnotationsDoc(doc) {
  if (!doc || typeof doc !== 'object') return { schema: SCHEMA_VERSION, items: [] };
  const items = Array.isArray(doc.items) ? doc.items : [];
  return { ...doc, schema: doc.schema || SCHEMA_VERSION, items };
}

/**
 * 提取标注及追评中所有合法的视频附件 UUID（统一小写去重）。
 */
export function collectVideoIds(annotationsDoc) {
  const ids = new Set();
  const items = Array.isArray(annotationsDoc?.items) ? annotationsDoc.items : [];
  for (const item of items) {
    const replies = Array.isArray(item?.['x-replies']) ? item['x-replies'] : [];
    for (const entry of [item, ...replies]) {
      const attachments = Array.isArray(entry?.['x-attachments']) ? entry['x-attachments'] : [];
      for (const att of attachments) {
        if (att?.kind === 'video' && typeof att.id === 'string' && UUID_PATTERN.test(att.id)) {
          ids.add(att.id.toLowerCase());
        }
      }
    }
  }
  return [...ids];
}

/**
 * 按 `annotation.id` 与 `reply.id` 做结构化幂等并集合并：
 * - 保留本机未推标注；
 * - 保留本机已有标注的 `status`、`x-verified`、`verificationStatus` 及原字段不被云端覆盖；
 * - 并入云端新增标注与追评，保留全部字段（含 `x-reviewer-id` / `x-author-avatar` / `x-attachments`）以触发 `sourceHash` 更新。
 */
export function mergeAnnotations(localDocInput, remoteDocInput) {
  const localDoc = normalizeAnnotationsDoc(localDocInput);
  const remoteDoc = normalizeAnnotationsDoc(remoteDocInput);
  const merged = structuredClone(localDoc);
  if (!Array.isArray(merged.items)) merged.items = [];

  const localById = new Map();
  for (const item of merged.items) {
    if (item && typeof item.id === 'string') localById.set(item.id, item);
  }

  let addedItems = 0;
  let addedReplies = 0;
  let keptLocalStatusCount = 0;
  const newAnnotationIds = [];
  const newReplyIds = [];

  for (const remoteItem of remoteDoc.items) {
    if (!remoteItem || typeof remoteItem.id !== 'string') continue;
    const existing = localById.get(remoteItem.id);
    if (!existing) {
      merged.items.push(structuredClone(remoteItem));
      localById.set(remoteItem.id, merged.items.at(-1));
      addedItems += 1;
      newAnnotationIds.push(remoteItem.id);
      continue;
    }

    if (
      existing.status !== remoteItem.status
      || existing['x-verified'] !== remoteItem['x-verified']
      || existing.verificationStatus !== remoteItem.verificationStatus
    ) {
      keptLocalStatusCount += 1;
    }

    const remoteReplies = Array.isArray(remoteItem['x-replies']) ? remoteItem['x-replies'] : [];
    if (!remoteReplies.length) continue;

    const existingReplies = Array.isArray(existing['x-replies']) ? existing['x-replies'] : [];
    const replyIds = new Set(
      existingReplies.filter(r => r && typeof r.id === 'string').map(r => r.id),
    );
    const toAppend = [];
    for (const remoteReply of remoteReplies) {
      if (!remoteReply || typeof remoteReply.id !== 'string') continue;
      if (replyIds.has(remoteReply.id)) continue;
      replyIds.add(remoteReply.id);
      toAppend.push(structuredClone(remoteReply));
      addedReplies += 1;
      newReplyIds.push({ annotationId: remoteItem.id, replyId: remoteReply.id });
    }
    if (toAppend.length) {
      existing['x-replies'] = [...existingReplies, ...toAppend];
    }
  }

  return {
    merged,
    changed: addedItems > 0 || addedReplies > 0,
    stats: {
      localItems: localDoc.items.length,
      remoteItems: remoteDoc.items.length,
      addedItems,
      addedReplies,
      keptLocalStatusCount,
    },
    newAnnotationIds,
    newReplyIds,
  };
}

async function fileExists(file) {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function hashFile(file) {
  return sha256(await readFile(file));
}

async function writeAtomicFile(target, bytes, mode = 0o600) {
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${randomUUID()}.tmp`;
  const handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(tmp, target);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existingHash = await hashFile(target);
      const nextHash = sha256(bytes);
      if (existingHash !== nextHash) {
        throw new Error(`目标媒体文件已存在且内容哈希不一致：${path.basename(target)}`);
      }
      return false;
    }
    return true;
  } finally {
    await rm(tmp, { force: true });
  }
}

async function locateRemoteMediaFile(remoteMediaRoot, preferredScope, fileName) {
  if (!remoteMediaRoot || !await fileExists(remoteMediaRoot)) return null;
  if (preferredScope) {
    const candidate = path.join(remoteMediaRoot, preferredScope, fileName);
    if (await fileExists(candidate)) return { file: candidate, scope: preferredScope };
    return null;
  }
  const entries = await readdir(remoteMediaRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(remoteMediaRoot, entry.name, fileName);
    if (await fileExists(candidate)) return { file: candidate, scope: entry.name };
  }
  return null;
}

/**
 * 将云端 `<remoteScope>` 下的 MP4 附件重映射复制到本机 `projectScope(localDescDir, localProfileDir)` 目录。
 * 幂等：同路径且 SHA-256 相同的文件跳过不覆盖；同 UUID 内容不同则报错保护。
 */
export async function remapAndCopyMedia({
  remoteMediaRoot,
  remoteScope = null,
  localMediaRoot,
  localScope,
  videoIds = [],
  dryRun = false,
}) {
  const targetDir = path.join(localMediaRoot, localScope);
  const copied = [];
  const skipped = [];
  const missing = [];
  const resolvedRemoteScopes = new Set();

  for (const rawId of videoIds) {
    if (typeof rawId !== 'string' || !UUID_PATTERN.test(rawId)) continue;
    const id = rawId.toLowerCase();
    const fileName = `${id}.mp4`;
    const found = await locateRemoteMediaFile(remoteMediaRoot, remoteScope, fileName);
    if (!found) {
      missing.push(id);
      continue;
    }
    resolvedRemoteScopes.add(found.scope);
    const targetFile = path.join(targetDir, fileName);
    const sourceBytes = await readFile(found.file);
    const sourceHash = sha256(sourceBytes);

    if (await fileExists(targetFile)) {
      const targetHash = await hashFile(targetFile);
      if (targetHash === sourceHash) {
        skipped.push(id);
        continue;
      }
      throw new Error(`本机已存在不同内容的同名视频附件：${fileName}`);
    }

    if (!dryRun) {
      await writeAtomicFile(targetFile, sourceBytes, 0o600);
    }
    copied.push(id);
  }

  return {
    targetDir,
    remoteScope: remoteScope ?? ([...resolvedRemoteScopes][0] || null),
    copied,
    skipped,
    missing,
  };
}

export function resolveHomeDir(homeDir) {
  return path.resolve(homeDir || process.env.MIYOO_HOME || path.join(os.homedir(), '.miyoo'));
}

export function syncWatermarkPath(homeDir, localScope) {
  return path.join(resolveHomeDir(homeDir), 'sync-state', `${localScope}.json`);
}

export function buildSyncWatermark(annotationsDoc, { remote = '', remoteAnnotationsRaw = null } = {}) {
  const doc = normalizeAnnotationsDoc(annotationsDoc);
  const knownAnnotationIds = [];
  const knownReplyIdsByAnnotation = {};
  for (const item of doc.items) {
    if (!item || typeof item.id !== 'string') continue;
    knownAnnotationIds.push(item.id);
    const replies = Array.isArray(item['x-replies']) ? item['x-replies'] : [];
    const replyIds = replies.filter(r => r && typeof r.id === 'string').map(r => r.id).sort();
    if (replyIds.length) knownReplyIdsByAnnotation[item.id] = replyIds;
  }
  knownAnnotationIds.sort();
  return {
    schema: SYNC_STATE_SCHEMA,
    updatedAt: new Date().toISOString(),
    remote,
    knownAnnotationIds,
    knownReplyIdsByAnnotation,
    remoteAnnotationsSha256: remoteAnnotationsRaw !== null ? sha256(remoteAnnotationsRaw) : null,
  };
}

export async function saveSyncWatermark(homeDir, localScope, watermark) {
  const file = syncWatermarkPath(homeDir, localScope);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(watermark, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
  return file;
}

async function readAnnotationsOptional(file) {
  try {
    return await read(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function applyMergedAnnotationsAtomic(localAnnotationsPath, remoteDoc) {
  for (let attempt = 0; attempt < MAX_PATCH_RETRIES; attempt += 1) {
    const existing = await readAnnotationsOptional(localAnnotationsPath);
    if (!existing) {
      const initial = mergeAnnotations(null, remoteDoc);
      try {
        const created = await write(localAnnotationsPath, initial.merged, { expectedEtag: null });
        return { ...initial, etag: created.etag, data: created.data };
      } catch (error) {
        if (error instanceof StoreError && error.code === 'ETAG_CONFLICT') continue;
        throw error;
      }
    }
    let outcome;
    try {
      const patched = await patch(localAnnotationsPath, draft => {
        outcome = mergeAnnotations(draft, remoteDoc);
        return outcome.merged;
      }, { expectedEtag: existing.etag });
      return { ...outcome, etag: patched.etag, data: patched.data };
    } catch (error) {
      if (error instanceof StoreError && error.code === 'ETAG_CONFLICT') continue;
      throw error;
    }
  }
  throw new Error('合并 annotations.json 并发冲突次数超限，请稍后重试');
}

async function stageRemoteSsh({ remote, remoteHome, remoteScope }) {
  const { host, remotePath } = splitSshTarget(remote);
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pull-'));
  const stagedAnnotations = path.join(stagingDir, 'annotations.json');
  const stagedMediaRoot = path.join(stagingDir, 'review-media');
  await mkdir(stagedMediaRoot, { recursive: true, mode: 0o700 });

  const remoteAnnotationsFile = `${remotePath}/canvas/annotations.json`;
  try {
    await execFileAsync('rsync', ['-az', `${host}:${remoteAnnotationsFile}`, stagedAnnotations]);
  } catch (error) {
    const stderr = String(error?.stderr ?? '');
    if (!/No such file or directory/i.test(stderr)) {
      await rm(stagingDir, { recursive: true, force: true });
      throw error;
    }
  }

  if (remoteHome) {
    const baseMedia = `${remoteHome.replace(/\/+$/, '')}/review-media`;
    const mediaSrc = remoteScope ? `${baseMedia}/${remoteScope}/` : `${baseMedia}/`;
    const mediaDest = remoteScope ? path.join(stagedMediaRoot, remoteScope) : stagedMediaRoot;
    await mkdir(mediaDest, { recursive: true, mode: 0o700 });
    try {
      await execFileAsync('rsync', ['-az', `${host}:${mediaSrc}`, mediaDest]);
    } catch (error) {
      const stderr = String(error?.stderr ?? '');
      if (!/No such file or directory/i.test(stderr)) {
        await rm(stagingDir, { recursive: true, force: true });
        throw error;
      }
    }
  }

  return {
    stagingDir,
    annotationsFile: await fileExists(stagedAnnotations) ? stagedAnnotations : null,
    mediaRoot: stagedMediaRoot,
    cleanup: () => rm(stagingDir, { recursive: true, force: true }),
  };
}

/**
 * 执行远端评审反馈拉取：媒体重映射 -> 持锁原子并集合并 annotations.json -> 更新同步水位。
 */
export async function pullFeedback({
  projectDir,
  remote,
  profileDir = undefined,
  homeDir = undefined,
  remoteHome = undefined,
  remoteMediaRoot = undefined,
  remoteDescDir = undefined,
  remoteProfileDir = undefined,
  remoteScope = undefined,
  dryRun = false,
} = {}) {
  if (!projectDir) throw new Error('必须指定本地项目目录 projectDir');
  if (!remote) throw new Error('必须指定远端目标 remote（本地目录或 user@host:/path）');

  const localDescDir = path.join(path.resolve(projectDir), 'canvas');
  const localProfileDir = normalizeOptionalDir(profileDir);
  const localHomeDir = resolveHomeDir(homeDir);
  const localMediaRoot = path.join(localHomeDir, 'review-media');
  const localScope = await computeLocalProjectScope(localDescDir, localProfileDir);

  const computedRemoteScope = remoteScope
    || (remoteDescDir ? computeProjectScopeFromPaths(remoteDescDir, remoteProfileDir) : null);

  let cleanup = null;
  let remoteAnnotationsFile = null;
  let resolvedRemoteMediaRoot = null;

  try {
    if (isRemoteSshTarget(remote)) {
      const staged = await stageRemoteSsh({
        remote,
        remoteHome: remoteHome || '~/.miyoo',
        remoteScope: computedRemoteScope,
      });
      cleanup = staged.cleanup;
      remoteAnnotationsFile = staged.annotationsFile;
      resolvedRemoteMediaRoot = staged.mediaRoot;
    } else {
      const remoteProjectDir = path.resolve(remote);
      const candidate = path.join(remoteProjectDir, 'canvas', 'annotations.json');
      remoteAnnotationsFile = await fileExists(candidate) ? candidate : null;
      resolvedRemoteMediaRoot = remoteMediaRoot
        ? path.resolve(remoteMediaRoot)
        : (remoteHome ? path.join(path.resolve(remoteHome), 'review-media') : null);
    }

    const remoteLoaded = remoteAnnotationsFile ? await readAnnotationsOptional(remoteAnnotationsFile) : null;
    const remoteDoc = normalizeAnnotationsDoc(remoteLoaded?.data);
    const localAnnotationsPath = path.join(localDescDir, 'annotations.json');
    const videoIds = collectVideoIds(remoteDoc);

    const media = await remapAndCopyMedia({
      remoteMediaRoot: resolvedRemoteMediaRoot,
      remoteScope: computedRemoteScope,
      localMediaRoot,
      localScope,
      videoIds,
      dryRun,
    });

    if (dryRun) {
      const localLoaded = await readAnnotationsOptional(localAnnotationsPath);
      const preview = mergeAnnotations(localLoaded?.data, remoteDoc);
      return {
        dryRun: true,
        localScope,
        remoteScope: media.remoteScope,
        media,
        ...preview,
        watermarkPath: null,
      };
    }

    const applied = await applyMergedAnnotationsAtomic(localAnnotationsPath, remoteDoc);
    const watermark = buildSyncWatermark(applied.data, {
      remote,
      remoteAnnotationsRaw: remoteLoaded?.raw ?? null,
    });
    const watermarkPath = await saveSyncWatermark(localHomeDir, localScope, watermark);

    return {
      dryRun: false,
      localScope,
      remoteScope: media.remoteScope,
      media,
      changed: applied.changed,
      stats: applied.stats,
      newAnnotationIds: applied.newAnnotationIds,
      newReplyIds: applied.newReplyIds,
      merged: applied.data,
      etag: applied.etag,
      watermarkPath,
    };
  } finally {
    await cleanup?.();
  }
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dry-run') args.dryRun = true;
    else if (token === '--help' || token === '-h') args.help = true;
    else if (token === '--project') args.projectDir = argv[++i];
    else if (token === '--remote') args.remote = argv[++i];
    else if (token === '--profile') args.profileDir = argv[++i];
    else if (token === '--home') args.homeDir = argv[++i];
    else if (token === '--remote-home') args.remoteHome = argv[++i];
    else if (token === '--remote-media-root') args.remoteMediaRoot = argv[++i];
    else if (token === '--remote-desc-dir') args.remoteDescDir = argv[++i];
    else if (token === '--remote-profile-dir') args.remoteProfileDir = argv[++i];
    else if (token === '--remote-scope') args.remoteScope = argv[++i];
    else throw new Error(`未知参数：${token}`);
  }
  return args;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法: node scripts/pull-feedback.mjs --project <localDir> --remote <dir|user@host:/path> [--profile <dir>] [--home <dir>] [--remote-home <dir>] [--remote-desc-dir <abs>] [--remote-profile-dir <abs>] [--remote-scope <hex>] [--dry-run]');
    process.exit(0);
  }
  pullFeedback(args)
    .then(result => {
      const { stats, media, dryRun } = result;
      console.log(
        `${dryRun ? '[dry-run] ' : ''}pull-feedback 完成：新增标注 ${stats.addedItems} 条，新增追评 ${stats.addedReplies} 条，`
        + `保留本机状态 ${stats.keptLocalStatusCount} 条，媒体复制 ${media.copied.length} / 跳过 ${media.skipped.length} / 缺失 ${media.missing.length}`,
      );
    })
    .catch(error => {
      console.error(`pull-feedback 失败：${error.message}`);
      process.exitCode = 1;
    });
}
