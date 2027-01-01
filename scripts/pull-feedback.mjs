import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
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
import { forcePublicAnnotationTrust, patch, read, SCHEMA_VERSION, StoreError, write } from '@miyoo/schema';
import { DELETED_ANNOTATIONS_KEY, DELETED_REPLIES_KEY } from '../packages/server/src/domains/changes/edits-annotations.mjs';
import { profileDirFor, projectIdFor, resolveProjectLocation } from '../packages/server/src/domains/kernel/project-location.mjs';
import { MEDIA_MIME_SPECS, normalizeMediaMime } from '../packages/server/src/domains/storage/review-media.mjs';

const execFileAsync = promisify(execFile);

export const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export const ALLOWED_MEDIA_EXTS = new Set(Object.values(MEDIA_MIME_SPECS).map(spec => spec.ext));
import { normalizeOptionalDir, sha256 } from './fs-utils.mjs';

export const SYNC_STATE_SCHEMA = 'miyoo/sync-state/v0';
const MAX_PATCH_RETRIES = 5;
const SAFE_SSH_USER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_SSH_HOST_RE = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)$/;
const SAFE_REMOTE_PATH_RE = /^(?:~(?:\/[A-Za-z0-9._/@+-]+)*|\/?[A-Za-z0-9._/@+-]+)$/;
const CONTROL_OR_DANGEROUS_RE = /[\x00-\x1f\x7f\s;&|`$<>\\'"()!{}[\]*?#]/;
const SCOPE_HEX_RE = /^[a-f0-9]{64}$/;

/**
 * 按与服务端 `projectScope` 完全一致的算法计算跨机远端作用域哈希（接受远端绝对路径字符串）。
 */
export function computeProjectScopeFromPaths(descDir, profileDir) {
  const normalizedProfile = normalizeOptionalDir(profileDir);
  return sha256(JSON.stringify([descDir, normalizedProfile]));
}

/**
 * 与 `packages/server/src/domains/kernel/project.mjs` 的 `projectScope` 完全一致的本机作用域哈希。
 */
export async function computeLocalProjectScope(descDir, profileDir) {
  const normalizedProfile = normalizeOptionalDir(profileDir);
  const descReal = await realpath(descDir);
  const profileReal = normalizedProfile ? await realpath(normalizedProfile) : undefined;
  return sha256(JSON.stringify([descReal, profileReal]));
}

/**
 * 与服务端（project-location.mjs / server.mjs）100% 一致的本机默认 profile 目录发现逻辑。
 * 未显式传入 profileDir 时自动定位 MIYOO_HOME/projects/<projectId>（当其下 profile.json 可读时返回）。
 */
export async function resolveLocalProfileDir(projectDir, { profileDir = undefined, homeDir = undefined } = {}) {
  const explicit = normalizeOptionalDir(profileDir);
  if (explicit) return path.resolve(explicit);
  const location = await resolveProjectLocation(projectDir).catch(() => ({ root: path.resolve(projectDir) }));
  const resolvedRoot = await realpath(location.root).catch(() => path.resolve(location.root));
  const projectId = projectIdFor(resolvedRoot);
  const candidate = profileDirFor(projectId, resolveHomeDir(homeDir));
  try {
    await access(path.join(candidate, 'profile.json'), constants.R_OK);
    return candidate;
  } catch {
    return undefined;
  }
}

export function isRemoteSshTarget(target) {
  if (typeof target !== 'string') return false;
  const trimmed = target.trim();
  if (!trimmed || path.isAbsolute(trimmed) || trimmed.startsWith('./') || trimmed.startsWith('../')) return false;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return false;
  return trimmed.indexOf(':') > 0;
}

/**
 * 校验 SSH 主机参数（user@host 或 host），严禁前导 `-`（防选项注入）、控制字符或危险 shell 元字符。
 */
export function validateSshHost(rawHost) {
  if (typeof rawHost !== 'string' || !rawHost) {
    throw new Error('远端 SSH 主机不能为空');
  }
  if (rawHost.startsWith('-') || CONTROL_OR_DANGEROUS_RE.test(rawHost.replace(/^\[([0-9a-fA-F:]+)\]$/, '$1'))) {
    throw new Error(`远端 SSH 主机参数不安全（禁止前导 -、控制字符或 shell 元字符）：${rawHost}`);
  }
  let user = null;
  let host = rawHost;
  const atIdx = rawHost.indexOf('@');
  if (atIdx >= 0) {
    if (rawHost.indexOf('@', atIdx + 1) >= 0) {
      throw new Error(`远端 SSH 主机包含多个 @：${rawHost}`);
    }
    user = rawHost.slice(0, atIdx);
    host = rawHost.slice(atIdx + 1);
    if (!SAFE_SSH_USER_RE.test(user)) {
      throw new Error(`远端 SSH 用户名格式无效：${user}`);
    }
  }
  if (!host || host.startsWith('-') || host.includes('..') || !SAFE_SSH_HOST_RE.test(host)) {
    throw new Error(`远端 SSH 主机名格式无效：${rawHost}`);
  }
  return rawHost;
}

/**
 * 校验远端路径参数，严禁前导 `-`、控制字符、危险 shell 元字符与 `..` 路径穿越。
 */
export function validateRemotePath(rawPath, label = 'remotePath') {
  if (typeof rawPath !== 'string' || !rawPath) {
    throw new Error(`${label} 不能为空`);
  }
  if (rawPath.startsWith('-')) {
    throw new Error(`${label} 禁止以 - 开头（防选项注入）：${rawPath}`);
  }
  if (CONTROL_OR_DANGEROUS_RE.test(rawPath)) {
    throw new Error(`${label} 包含控制字符或危险 shell 元字符：${rawPath}`);
  }
  if (!SAFE_REMOTE_PATH_RE.test(rawPath)) {
    throw new Error(`${label} 格式无效：${rawPath}`);
  }
  const segments = rawPath.split('/');
  if (segments.some(seg => seg === '..')) {
    throw new Error(`${label} 禁止包含 .. 路径片段：${rawPath}`);
  }
  return rawPath.replace(/\/+$/, '') || '/';
}

export function parseAndValidateSshTarget(target) {
  if (typeof target !== 'string' || !target) {
    throw new Error('远端 SSH 目标不能为空');
  }
  if (target.startsWith('-')) {
    throw new Error(`远端目标禁止以 - 开头（防选项注入）：${target}`);
  }
  const bracketMatch = /^(?:([^@]+)@)?(\[[0-9a-fA-F:]+\]):(.+)$/.exec(target);
  let rawHost;
  let rawPath;
  if (bracketMatch) {
    rawHost = bracketMatch[1] ? `${bracketMatch[1]}@${bracketMatch[2]}` : bracketMatch[2];
    rawPath = bracketMatch[3];
  } else {
    const colonIdx = target.indexOf(':');
    if (colonIdx <= 0) throw new Error(`远端 SSH 目标格式无效（应为 user@host:/path）：${target}`);
    rawHost = target.slice(0, colonIdx);
    rawPath = target.slice(colonIdx + 1);
  }
  const host = validateSshHost(rawHost);
  const remotePath = validateRemotePath(rawPath, '远端路径');
  return { host, remotePath };
}

function normalizeAnnotationsDoc(doc) {
  if (!doc || typeof doc !== 'object') return { schema: SCHEMA_VERSION, items: [] };
  const items = Array.isArray(doc.items) ? doc.items : [];
  return { ...doc, schema: doc.schema || SCHEMA_VERSION, items };
}

/**
 * 收集标注与回复中全部需跨机同步的媒体附件（视频 .mp4、音频 .webm / .m4a、落点裁剪图 .webp）。
 */
export function collectMediaItems(annotationsDoc) {
  const byId = new Map();
  const items = Array.isArray(annotationsDoc?.items) ? annotationsDoc.items : [];
  const cropSpec = MEDIA_MIME_SPECS['image/webp'];
  for (const item of items) {
    if (cropSpec) {
      for (const anchorCandidate of [item?.['x-anchor'], item?.anchor]) {
        const cropId = anchorCandidate?.cropRef?.id;
        if (typeof cropId === 'string' && UUID_PATTERN.test(cropId)) {
          const id = cropId.toLowerCase();
          if (!byId.has(id)) {
            byId.set(id, { id, ext: cropSpec.ext, kind: cropSpec.kind, mime: cropSpec.mime });
          }
        }
      }
    }
    const replies = Array.isArray(item?.['x-replies']) ? item['x-replies'] : [];
    for (const entry of [item, ...replies]) {
      const attachments = Array.isArray(entry?.['x-attachments']) ? entry['x-attachments'] : [];
      for (const att of attachments) {
        if (!att || typeof att.id !== 'string' || !UUID_PATTERN.test(att.id)) continue;
        const spec = MEDIA_MIME_SPECS[normalizeMediaMime(att.mime)]
          ?? (att.kind === 'video' ? MEDIA_MIME_SPECS['video/mp4'] : null);
        if (!spec || att.kind !== spec.kind) continue;
        const id = att.id.toLowerCase();
        if (!byId.has(id)) {
          byId.set(id, { id, ext: spec.ext, kind: spec.kind, mime: spec.mime });
        }
      }
    }
  }
  return [...byId.values()];
}

export function collectVideoIds(annotationsDoc) {
  return collectMediaItems(annotationsDoc)
    .filter(item => item.kind === 'video')
    .map(item => item.id);
}

function collectTombstoneMaps(doc) {
  const annotations = new Map();
  const replies = new Map();
  for (const entry of Array.isArray(doc?.[DELETED_ANNOTATIONS_KEY]) ? doc[DELETED_ANNOTATIONS_KEY] : []) {
    if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
    const deletedAt = typeof entry.deletedAt === 'string' ? entry.deletedAt : '';
    const prev = annotations.get(entry.id);
    if (!prev || deletedAt > prev.deletedAt) annotations.set(entry.id, { id: entry.id, deletedAt });
  }
  for (const entry of Array.isArray(doc?.[DELETED_REPLIES_KEY]) ? doc[DELETED_REPLIES_KEY] : []) {
    if (
      !entry
      || typeof entry.annotationId !== 'string' || !entry.annotationId
      || typeof entry.replyId !== 'string' || !entry.replyId
    ) continue;
    const key = `${entry.annotationId}\0${entry.replyId}`;
    const deletedAt = typeof entry.deletedAt === 'string' ? entry.deletedAt : '';
    const prev = replies.get(key);
    if (!prev || deletedAt > prev.deletedAt) {
      replies.set(key, { annotationId: entry.annotationId, replyId: entry.replyId, deletedAt });
    }
  }
  return { annotations, replies };
}

function mergeTombstoneMaps(a, b) {
  const annotations = new Map(a.annotations);
  for (const [id, entry] of b.annotations) {
    const prev = annotations.get(id);
    if (!prev || entry.deletedAt > prev.deletedAt) annotations.set(id, entry);
  }
  const replies = new Map(a.replies);
  for (const [key, entry] of b.replies) {
    const prev = replies.get(key);
    if (!prev || entry.deletedAt > prev.deletedAt) replies.set(key, entry);
  }
  return { annotations, replies };
}

/**
 * 按 `annotation.id` 与 `reply.id` 做结构化幂等并集合并，并严格遵守删评墓碑防评论「复活」：
 * - 保留本机未推标注；
 * - 保留本机已有标注的 `status`、`x-verified`、`verificationStatus` 及原字段不被云端覆盖；
 * - 识别并合入双方删评墓碑（`x-deleted-annotations` / `x-deleted-replies`），同步移除已删标注与回复；
 * - 并入云端未删除的新增标注与追评，保留全部字段（含 `x-reviewer-id` / `x-author-avatar` / `x-attachments`）。
 */
export function mergeAnnotations(localDocInput, remoteDocInput) {
  const localDoc = normalizeAnnotationsDoc(localDocInput);
  const remoteDoc = normalizeAnnotationsDoc(remoteDocInput);
  const merged = structuredClone(localDoc);
  if (!Array.isArray(merged.items)) merged.items = [];

  const localTombstones = collectTombstoneMaps(localDoc);
  const remoteTombstones = collectTombstoneMaps(remoteDoc);
  const unionTombstones = mergeTombstoneMaps(localTombstones, remoteTombstones);

  const removedAnnotationIds = [];
  const removedReplyIds = [];
  let removedItems = 0;
  let removedReplies = 0;

  // 先按墓碑移除本机已被云端（或本机）删除的标注与回复
  merged.items = merged.items.filter(item => {
    if (item && typeof item.id === 'string' && unionTombstones.annotations.has(item.id)) {
      removedItems += 1;
      removedAnnotationIds.push(item.id);
      return false;
    }
    if (item && typeof item.id === 'string' && Array.isArray(item['x-replies'])) {
      const nextReplies = item['x-replies'].filter(reply => {
        if (reply && typeof reply.id === 'string' && unionTombstones.replies.has(`${item.id}\0${reply.id}`)) {
          removedReplies += 1;
          removedReplyIds.push({ annotationId: item.id, replyId: reply.id });
          return false;
        }
        return true;
      });
      if (nextReplies.length !== item['x-replies'].length) {
        item['x-replies'] = nextReplies;
      }
    }
    return true;
  });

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
    if (unionTombstones.annotations.has(remoteItem.id)) continue;
    const existing = localById.get(remoteItem.id);
    if (!existing) {
      const cloned = forcePublicAnnotationTrust(structuredClone(remoteItem));
      if (Array.isArray(cloned['x-replies'])) {
        cloned['x-replies'] = cloned['x-replies'].filter(
          reply => !(reply && typeof reply.id === 'string' && unionTombstones.replies.has(`${remoteItem.id}\0${reply.id}`)),
        );
      }
      merged.items.push(cloned);
      localById.set(remoteItem.id, cloned);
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
      if (unionTombstones.replies.has(`${remoteItem.id}\0${remoteReply.id}`)) continue;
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

  const nextDeletedAnnotations = [...unionTombstones.annotations.values()]
    .sort((a, b) => a.id.localeCompare(b.id));
  const nextDeletedReplies = [...unionTombstones.replies.values()]
    .sort((a, b) => a.annotationId.localeCompare(b.annotationId) || a.replyId.localeCompare(b.replyId));

  const prevDeletedAnnotationsJson = JSON.stringify(localDoc[DELETED_ANNOTATIONS_KEY] ?? []);
  const prevDeletedRepliesJson = JSON.stringify(localDoc[DELETED_REPLIES_KEY] ?? []);

  if (nextDeletedAnnotations.length) merged[DELETED_ANNOTATIONS_KEY] = nextDeletedAnnotations;
  else delete merged[DELETED_ANNOTATIONS_KEY];
  if (nextDeletedReplies.length) merged[DELETED_REPLIES_KEY] = nextDeletedReplies;
  else delete merged[DELETED_REPLIES_KEY];

  const tombstonesChanged = JSON.stringify(nextDeletedAnnotations) !== prevDeletedAnnotationsJson
    || JSON.stringify(nextDeletedReplies) !== prevDeletedRepliesJson;

  return {
    merged,
    changed: addedItems > 0 || addedReplies > 0 || removedItems > 0 || removedReplies > 0 || tombstonesChanged,
    stats: {
      localItems: localDoc.items.length,
      remoteItems: remoteDoc.items.length,
      addedItems,
      addedReplies,
      removedItems,
      removedReplies,
      keptLocalStatusCount,
    },
    newAnnotationIds,
    newReplyIds,
    removedAnnotationIds,
    removedReplyIds,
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
 * 将云端 `<remoteScope>` 下的媒体附件（.mp4 / .webm / .m4a）重映射复制到本机 `projectScope(localDescDir, localProfileDir)` 目录。
 * 幂等：同路径且 SHA-256 相同的文件跳过不覆盖；同 UUID 内容不同则报错保护。
 */
export async function remapAndCopyMedia({
  remoteMediaRoot,
  remoteScope = null,
  localMediaRoot,
  localScope,
  videoIds = [],
  mediaItems = null,
  dryRun = false,
}) {
  const targetDir = path.join(localMediaRoot, localScope);
  const copied = [];
  const skipped = [];
  const missing = [];
  const resolvedRemoteScopes = new Set();

  const entries = Array.isArray(mediaItems)
    ? mediaItems
    : (Array.isArray(videoIds) ? videoIds.map(id => ({ id, ext: 'mp4' })) : []);

  for (const rawEntry of entries) {
    const rawId = typeof rawEntry === 'string' ? rawEntry : rawEntry?.id;
    const ext = typeof rawEntry === 'string' ? 'mp4' : (rawEntry?.ext || 'mp4');
    if (typeof rawId !== 'string' || !UUID_PATTERN.test(rawId)) continue;
    if (!ALLOWED_MEDIA_EXTS.has(ext)) continue;
    const id = rawId.toLowerCase();
    const fileName = `${id}.${ext}`;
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
      throw new Error(`本机已存在不同内容的同名媒体附件：${fileName}`);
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
  const { host, remotePath } = parseAndValidateSshTarget(remote);
  const safeRemoteHome = remoteHome ? validateRemotePath(remoteHome, 'remoteHome') : null;
  if (remoteScope && !SCOPE_HEX_RE.test(remoteScope)) {
    throw new Error(`remoteScope 格式无效：${remoteScope}`);
  }
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pull-'));
  const stagedAnnotations = path.join(stagingDir, 'annotations.json');
  const stagedMediaRoot = path.join(stagingDir, 'review-media');
  await mkdir(stagedMediaRoot, { recursive: true, mode: 0o700 });

  const remoteAnnotationsFile = `${remotePath}/canvas/annotations.json`;
  try {
    await execFileAsync('rsync', ['-az', '--', `${host}:${remoteAnnotationsFile}`, stagedAnnotations]);
  } catch (error) {
    const stderr = String(error?.stderr ?? '');
    if (!/No such file or directory/i.test(stderr)) {
      await rm(stagingDir, { recursive: true, force: true });
      throw error;
    }
  }

  if (safeRemoteHome) {
    const baseMedia = `${safeRemoteHome}/review-media`;
    const mediaSrc = remoteScope ? `${baseMedia}/${remoteScope}/` : `${baseMedia}/`;
    const mediaDest = remoteScope ? path.join(stagedMediaRoot, remoteScope) : stagedMediaRoot;
    await mkdir(mediaDest, { recursive: true, mode: 0o700 });
    try {
      await execFileAsync('rsync', ['-az', '--', `${host}:${mediaSrc}`, mediaDest]);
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
  if (typeof remote === 'string' && remote.startsWith('-')) {
    throw new Error(`远端目标禁止以 - 开头（防选项注入）：${remote}`);
  }
  const isSsh = isRemoteSshTarget(remote);
  if (isSsh) {
    parseAndValidateSshTarget(remote);
    if (remoteHome) validateRemotePath(remoteHome, 'remoteHome');
  }

  const localDescDir = path.join(path.resolve(projectDir), 'canvas');
  const localProfileDir = await resolveLocalProfileDir(projectDir, { profileDir, homeDir });
  const localHomeDir = resolveHomeDir(homeDir);
  const localMediaRoot = path.join(localHomeDir, 'review-media');
  const localScope = await computeLocalProjectScope(localDescDir, localProfileDir);

  const computedRemoteScope = remoteScope
    || (remoteDescDir ? computeProjectScopeFromPaths(remoteDescDir, remoteProfileDir) : null);

  let cleanup = null;
  let remoteAnnotationsFile = null;
  let resolvedRemoteMediaRoot = null;

  try {
    if (isSsh) {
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
    const mediaItems = collectMediaItems(remoteDoc);

    const media = await remapAndCopyMedia({
      remoteMediaRoot: resolvedRemoteMediaRoot,
      remoteScope: computedRemoteScope,
      localMediaRoot,
      localScope,
      mediaItems,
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
