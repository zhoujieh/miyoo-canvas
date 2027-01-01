import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { ALLOWED_CANVAS_IDENTITY_KEYS, findRepoCredentials, hasRepoCredentialValue, patch, read, SCHEMA_VERSION, StoreError, write } from '@miyoo/schema';
import { findUnpulledAnnotations } from '../packages/server/src/domains/security-public/public-sync.mjs';
import {
  buildSyncWatermark,
  computeLocalProjectScope,
  isRemoteSshTarget,
  parseAndValidateSshTarget,
  resolveHomeDir,
  resolveLocalProfileDir,
  saveSyncWatermark,
} from './pull-feedback.mjs';

const execFileAsync = promisify(execFile);

export const WHITELIST_FILES = Object.freeze([
  'canvas.json',
  'layout.json',
  'annotations.json',
  'component-library.json',
  'requirement-board.json',
  'metrics-snapshots.json',
]);

export const WHITELIST_DIRS = Object.freeze([
  'assets',
  'frames',
  'mocks',
  'thumbnails',
  'snapshots',
]);

export const PUBLISHABLE_CANVAS_MANIFEST = Object.freeze({
  files: WHITELIST_FILES,
  dirs: WHITELIST_DIRS,
});

const CREDENTIAL_SCANNED_JSON_FILES = new Set([
  'component-library.json',
  'requirement-board.json',
  'metrics-snapshots.json',
]);

const FRAME_HTML_HOST_PATH_RE = /(?:file:\/\/\/[^\s"'`<>)]+|(?:\/(?:Users|home|srv|var|tmp|private|etc|opt|root|Volumes)\/[^\s"'`<>)]+)|(?:[A-Za-z]:\\[^\s"'`<>)]+))/;

export const FORBIDDEN_BASENAMES = new Set([
  'profile.json',
  'overrides.json',
  'changes.json',
  'agent-sessions.json',
  'cloud-config.json',
  'credentials.json',
]);

import { IGNORED_SYSTEM_FILES as IGNORED_NAMES, normalizeOptionalDir } from './fs-utils.mjs';

function isForbiddenName(fileName) {
  return FORBIDDEN_BASENAMES.has(fileName)
    || IGNORED_NAMES.has(fileName)
    || fileName.endsWith('.lock')
    || fileName.endsWith('.tmp');
}

function normalizeAnnotationsDoc(doc) {
  if (!doc || typeof doc !== 'object') return { schema: SCHEMA_VERSION, items: [] };
  return { ...doc, schema: doc.schema || SCHEMA_VERSION, items: Array.isArray(doc.items) ? doc.items : [] };
}

/**
 * 推前防冲刷校验：检查远端 `annotations.json` 是否存在本机尚未拉取的新增标注、追评或删评墓碑。
 */
export function findUnpulledIncrements(localDocInput, remoteDocInput) {
  return findUnpulledAnnotations(
    normalizeAnnotationsDoc(localDocInput),
    normalizeAnnotationsDoc(remoteDocInput),
  );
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

async function walkRegularFiles(baseDir, relPrefix, out) {
  const entries = await readdir(path.join(baseDir, relPrefix), { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (isForbiddenName(entry.name)) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = path.join(baseDir, rel);
    const info = await lstat(full);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await walkRegularFiles(baseDir, rel, out);
    } else if (info.isFile()) {
      out.push(rel);
    }
  }
}

/**
 * 推前扫描待发布 `canvas.json`、`mocks/*.json`、`frames/*.html` 及扩展 JSON 描述文件是否含未脱敏凭据、本机绝对路径或非法身份字段，命中即抛 PublishGuardError 硬阻断。
 */
export async function scanPublishCredentials(descDir, files) {
  const findings = [];
  for (const rel of files) {
    const isCanvas = rel === 'canvas.json';
    const isMock = rel.startsWith('mocks/') && rel.endsWith('.json');
    const isExtraJson = CREDENTIAL_SCANNED_JSON_FILES.has(rel);
    const isFrameHtml = rel.startsWith('frames/') && (rel.endsWith('.html') || rel.endsWith('.htm'));
    if (!isCanvas && !isMock && !isExtraJson && !isFrameHtml) continue;
    if (isFrameHtml) {
      const htmlText = await readFile(path.join(descDir, rel), 'utf8');
      if (hasRepoCredentialValue(htmlText)) {
        findings.push({ path: '/' + rel, code: 'CREDENTIAL_IN_FRAME_HTML' });
      }
      if (FRAME_HTML_HOST_PATH_RE.test(htmlText)) {
        findings.push({ path: '/' + rel, code: 'HOST_PATH_IN_FRAME_HTML' });
      }
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(await readFile(path.join(descDir, rel), 'utf8'));
    } catch {
      findings.push({ path: '/' + rel, code: 'JSON_INVALID' });
      continue;
    }
    if (isCanvas) {
      for (const hit of findRepoCredentials(parsed, '/canvas.json')) {
        findings.push({ path: hit.path, code: hit.code });
      }
      if (Array.isArray(parsed?.identities)) {
        for (const [index, identity] of parsed.identities.entries()) {
          if (!identity || typeof identity !== 'object' || Array.isArray(identity)) continue;
          for (const key of Object.keys(identity)) {
            if (ALLOWED_CANVAS_IDENTITY_KEYS.has(key)) continue;
            const fieldPath = `/canvas.json/identities/${index}/${key}`;
            if (!findings.some(item => item.path === fieldPath)) {
              findings.push({ path: fieldPath, code: 'IDENTITY_FIELD_NOT_ALLOWED' });
            }
          }
        }
      }
    } else if (isMock) {
      for (const hit of findRepoCredentials(parsed, '/' + rel, { allowRedactedValue: true, allowHeadersKey: true })) {
        findings.push({ path: hit.path, code: hit.code });
      }
    } else if (isExtraJson) {
      for (const hit of findRepoCredentials(parsed, '/' + rel)) {
        findings.push({ path: hit.path, code: hit.code });
      }
    }
  }
  if (findings.length) {
    const sample = findings.slice(0, 5).map(item => item.path).join(', ');
    throw new PublishGuardError(
      `拒绝推送：检测到待发布文件包含未脱敏凭据或非法身份字段（${sample}），请脱敏或移除后再发布`,
      { code: 'CREDENTIAL_IN_PUBLISH', findings },
    );
  }
}

/**
 * 按严格白名单收集待发布的 `canvas/` 相对路径文件列表，绝不包含本机状态文件。
 */
export async function collectPublishFiles(descDir) {
  const files = [];
  for (const name of WHITELIST_FILES) {
    if (isForbiddenName(name)) continue;
    const full = path.join(descDir, name);
    const info = await lstat(full).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (info?.isFile() && !info.isSymbolicLink()) {
      files.push(name);
    }
  }
  for (const dirName of WHITELIST_DIRS) {
    const fullDir = path.join(descDir, dirName);
    const info = await lstat(fullDir).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (info?.isDirectory() && !info.isSymbolicLink()) {
      await walkRegularFiles(descDir, dirName, files);
    }
  }
  return files;
}

async function readAnnotationsOptional(file) {
  try {
    return await read(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function fetchRemoteAnnotationsSsh(target) {
  const { host, remotePath } = parseAndValidateSshTarget(target);
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-check-'));
  const stagedFile = path.join(stagingDir, 'annotations.json');
  try {
    await execFileAsync('rsync', ['-az', '--', `${host}:${remotePath}/canvas/annotations.json`, stagedFile]);
    return await readAnnotationsOptional(stagedFile);
  } catch (error) {
    const stderr = String(error?.stderr ?? '');
    if (/No such file or directory/i.test(stderr)) return null;
    throw error;
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}

function normalizeSyncBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const parsed = URL.parse(rawUrl.trim());
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    throw new Error(`syncUrl 必须是合法的 http(s) 地址：${rawUrl}`);
  }
  return rawUrl.trim().replace(/\/+$/, '');
}

async function fetchRemoteAnnotationsHttp({ syncUrl, syncToken, syncHeaders = {}, fetchImpl = fetch }) {
  const res = await fetchImpl(`${syncUrl}/api/sync/annotations`, {
    method: 'GET',
    headers: {
      ...syncHeaders,
      Authorization: `Bearer ${syncToken}`,
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`读取远端同步状态失败（HTTP ${res.status}）：${body.message || res.statusText}`);
  }
  return { etag: body.etag ?? null, data: body.data ?? { schema: SCHEMA_VERSION, items: [] } };
}

async function putRemoteAnnotationsHttp({
  syncUrl,
  syncToken,
  syncHeaders = {},
  expectedEtag,
  localDoc,
  forceOverwriteRemote,
  fetchImpl = fetch,
}) {
  const res = await fetchImpl(`${syncUrl}/api/sync/annotations`, {
    method: 'PUT',
    headers: {
      ...syncHeaders,
      Authorization: `Bearer ${syncToken}`,
      'Content-Type': 'application/json',
      'If-Match': `"${expectedEtag ?? 'missing'}"`,
    },
    body: JSON.stringify({ data: localDoc, force: Boolean(forceOverwriteRemote) }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 409) {
    throw new PublishGuardError(
      body.message || '拒绝推送：远端标注在推送期间已发生变化，请先执行 scripts/pull-feedback.mjs 拉取合并后再推送',
      {
        conflict: true,
        code: body.code || 'ETAG_CONFLICT',
        currentEtag: body.currentEtag ?? null,
        ...(body.guard ?? {}),
      },
    );
  }
  if (!res.ok) {
    throw new Error(`服务端 CAS 写入 annotations.json 失败（HTTP ${res.status}）：${body.message || res.statusText}`);
  }
  return body;
}

async function writeLocalTargetAnnotationsCas({
  targetAnnotationsPath,
  localDoc,
  expectedEtag,
  forceOverwriteRemote,
}) {
  await mkdir(path.dirname(targetAnnotationsPath), { recursive: true, mode: 0o755 });
  const nextDoc = normalizeAnnotationsDoc(localDoc);
  try {
    if (forceOverwriteRemote) {
      const current = await readAnnotationsOptional(targetAnnotationsPath);
      if (current) {
        return await patch(targetAnnotationsPath, () => structuredClone(nextDoc), { expectedEtag: current.etag });
      }
      return await write(targetAnnotationsPath, structuredClone(nextDoc), { expectedEtag: null });
    }
    if (expectedEtag === null) {
      return await write(targetAnnotationsPath, structuredClone(nextDoc), { expectedEtag: null });
    }
    return await patch(targetAnnotationsPath, currentData => {
      const guard = findUnpulledIncrements(nextDoc, currentData);
      if (guard.hasUnpulled) {
        throw new PublishGuardError(
          '拒绝推送：目标 annotations.json 在推送期间出现未拉取增量，请先执行 scripts/pull-feedback.mjs 拉取合并后再推送',
          guard,
        );
      }
      return structuredClone(nextDoc);
    }, { expectedEtag });
  } catch (error) {
    if (error instanceof StoreError && error.code === 'ETAG_CONFLICT') {
      throw new PublishGuardError(
        '拒绝推送：目标 annotations.json 在推送期间已发生并发变更（CAS 冲突），请先执行 scripts/pull-feedback.mjs 拉取合并后再推送',
        { conflict: true, currentEtag: error.currentEtag ?? null },
      );
    }
    throw error;
  }
}

async function copyFilesToLocalTarget(srcBase, relFiles, destBase) {
  for (const rel of relFiles) {
    const src = path.join(srcBase, rel);
    const dest = path.join(destBase, rel);
    await mkdir(path.dirname(dest), { recursive: true, mode: 0o755 });
    await copyFile(src, dest);
  }
}

function quotePosix(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

async function syncViaRsync(srcBase, relFiles, targetHostAndPath) {
  if (!relFiles.length) return;
  const { host, remotePath } = parseAndValidateSshTarget(targetHostAndPath);
  const excludes = [
    ...FORBIDDEN_BASENAMES,
    '*.lock',
    '*.tmp',
    '.DS_Store',
  ].flatMap(pattern => ['--exclude', pattern]);
  await execFileAsync('ssh', ['--', host, `mkdir -p -- ${quotePosix(remotePath)}`]);
  await execFileAsync('rsync', [
    '-azR',
    '--no-perms',
    ...excludes,
    '--',
    ...relFiles.map(rel => `./${rel}`),
    `${host}:${remotePath}/`,
  ], { cwd: srcBase });
}

export class PublishGuardError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'PublishGuardError';
    this.code = 'UNPULLED_REMOTE_FEEDBACK';
    Object.assign(this, details);
  }
}

/**
 * 发布项目到云端评审环境（支持本地目录与 SSH/rsync 目标）：
 * 1) 推前强制检查远端未拉取标注/追评增量，存在时硬拒绝；
 * 2) 仅同步白名单文件，严禁推送 profile.json / changes.json / agent-sessions.json 等本机状态。
 */
export async function publishProject({
  projectDir,
  target,
  profileDir = undefined,
  homeDir = undefined,
  distDir = undefined,
  targetDist = undefined,
  syncUrl = undefined,
  syncToken = undefined,
  syncHeaders = undefined,
  fetchImpl = fetch,
  beforeWrite = undefined,
  dryRun = false,
  forceOverwriteRemote = false,
} = {}) {
  if (!projectDir) throw new Error('必须指定本地项目目录 projectDir');
  if (!target) throw new Error('必须指定发布目标 target（本地目录或 user@host:/path）');
  if (typeof target === 'string' && target.startsWith('-')) {
    throw new Error(`发布目标禁止以 - 开头（防选项注入）：${target}`);
  }
  if (typeof targetDist === 'string' && targetDist.startsWith('-')) {
    throw new Error(`静态发布目标禁止以 - 开头（防选项注入）：${targetDist}`);
  }

  const isSsh = isRemoteSshTarget(target);
  const parsedSshTarget = isSsh ? parseAndValidateSshTarget(target) : null;
  if (targetDist && isRemoteSshTarget(targetDist)) {
    parseAndValidateSshTarget(targetDist);
  }

  const normalizedSyncUrl = normalizeSyncBaseUrl(syncUrl);
  const effectiveSyncToken = normalizeOptionalDir(syncToken) || normalizeOptionalDir(process.env.MIYOO_SYNC_TOKEN);
  if (normalizedSyncUrl && !effectiveSyncToken) {
    throw new Error('启用 --sync-url 时必须提供 --sync-token 或环境变量 MIYOO_SYNC_TOKEN');
  }

  const localDescDir = path.join(path.resolve(projectDir), 'canvas');
  if (!await fileExists(path.join(localDescDir, 'canvas.json'))) {
    throw new Error(`未找到有效项目描述文件：${path.join(localDescDir, 'canvas.json')}`);
  }

  const localAnnotationsPath = path.join(localDescDir, 'annotations.json');
  const localAnnotations = await readAnnotationsOptional(localAnnotationsPath);
  let remoteAnnotations;
  if (normalizedSyncUrl) {
    remoteAnnotations = await fetchRemoteAnnotationsHttp({
      syncUrl: normalizedSyncUrl,
      syncToken: effectiveSyncToken,
      syncHeaders,
      fetchImpl,
    });
  } else if (isSsh) {
    remoteAnnotations = await fetchRemoteAnnotationsSsh(target);
  } else {
    remoteAnnotations = await readAnnotationsOptional(path.join(path.resolve(target), 'canvas', 'annotations.json'));
  }

  const guard = findUnpulledIncrements(localAnnotations?.data, remoteAnnotations?.data);
  if (guard.hasUnpulled && !forceOverwriteRemote) {
    const sampleNotes = guard.missingAnnotationIds.slice(0, 5).join(', ');
    const sampleReplies = guard.missingReplies.slice(0, 5).map(r => `${r.annotationId}#${r.replyId}`).join(', ');
    const parts = [];
    if (guard.missingAnnotationIds.length) parts.push(`${guard.missingAnnotationIds.length} 条新增标注${sampleNotes ? `（${sampleNotes}）` : ''}`);
    if (guard.missingReplies.length) parts.push(`${guard.missingReplies.length} 条新增追评${sampleReplies ? `（${sampleReplies}）` : ''}`);
    if (guard.missingDeletedAnnotationIds?.length) parts.push(`${guard.missingDeletedAnnotationIds.length} 条远端删评记录`);
    if (guard.missingDeletedReplies?.length) parts.push(`${guard.missingDeletedReplies.length} 条远端删回复记录`);
    throw new PublishGuardError(
      `拒绝推送：远端存在尚未拉取的评审增量（${parts.join('、')}）。请先执行 scripts/pull-feedback.mjs 拉取并合并后再推送；应急覆盖可显式传入 --force-overwrite-remote`,
      guard,
    );
  }

  const files = await collectPublishFiles(localDescDir);
  await scanPublishCredentials(localDescDir, files);
  let distFiles = [];
  if (distDir) {
    const resolvedDist = path.resolve(distDir);
    if (!await fileExists(resolvedDist)) {
      throw new Error(`指定的静态构建目录不存在：${resolvedDist}`);
    }
    await walkRegularFiles(resolvedDist, '', distFiles);
  }

  if (dryRun) {
    return {
      dryRun: true,
      forced: Boolean(guard.hasUnpulled && forceOverwriteRemote),
      guard,
      files,
      distFiles,
      target,
    };
  }

  if (typeof beforeWrite === 'function') {
    await beforeWrite();
  }

  const hasLocalAnnotations = files.includes('annotations.json');
  const useHttpCas = Boolean(normalizedSyncUrl && hasLocalAnnotations);
  const useLocalCas = Boolean(!isSsh && !normalizedSyncUrl && hasLocalAnnotations);
  const bulkFiles = (useHttpCas || useLocalCas)
    ? files.filter(file => file !== 'annotations.json')
    : files;

  if (isSsh) {
    const { host, remotePath } = parsedSshTarget;
    if (bulkFiles.length) {
      await syncViaRsync(localDescDir, bulkFiles, `${host}:${remotePath}/canvas`);
    }
    if (distDir && distFiles.length) {
      const destDist = targetDist || `${host}:${remotePath}/dist`;
      await syncViaRsync(path.resolve(distDir), distFiles, destDist);
    }
  } else {
    const targetProjectDir = path.resolve(target);
    if (bulkFiles.length) {
      await copyFilesToLocalTarget(localDescDir, bulkFiles, path.join(targetProjectDir, 'canvas'));
    }
    if (distDir && distFiles.length) {
      const destDist = targetDist ? path.resolve(targetDist) : path.join(targetProjectDir, 'dist');
      await copyFilesToLocalTarget(path.resolve(distDir), distFiles, destDist);
    }
  }

  if (useHttpCas) {
    await putRemoteAnnotationsHttp({
      syncUrl: normalizedSyncUrl,
      syncToken: effectiveSyncToken,
      syncHeaders,
      expectedEtag: remoteAnnotations?.etag ?? null,
      localDoc: normalizeAnnotationsDoc(localAnnotations?.data),
      forceOverwriteRemote,
      fetchImpl,
    });
  } else if (useLocalCas) {
    await writeLocalTargetAnnotationsCas({
      targetAnnotationsPath: path.join(path.resolve(target), 'canvas', 'annotations.json'),
      localDoc: normalizeAnnotationsDoc(localAnnotations?.data),
      expectedEtag: remoteAnnotations?.etag ?? null,
      forceOverwriteRemote,
    });
  }

  let watermarkPath = null;
  if (hasLocalAnnotations) {
    const localProfileDir = await resolveLocalProfileDir(projectDir, { profileDir, homeDir });
    const localScope = await computeLocalProjectScope(localDescDir, localProfileDir);
    const watermark = buildSyncWatermark(localAnnotations?.data, {
      remote: target,
      remoteAnnotationsRaw: localAnnotations?.raw ?? null,
    });
    watermarkPath = await saveSyncWatermark(resolveHomeDir(homeDir), localScope, watermark);
  }

  return {
    dryRun: false,
    forced: Boolean(guard.hasUnpulled && forceOverwriteRemote),
    guard,
    files,
    distFiles,
    target,
    watermarkPath,
  };
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dry-run') args.dryRun = true;
    else if (token === '--force-overwrite-remote') args.forceOverwriteRemote = true;
    else if (token === '--help' || token === '-h') args.help = true;
    else if (token === '--project') args.projectDir = argv[++i];
    else if (token === '--target') args.target = argv[++i];
    else if (token === '--profile') args.profileDir = argv[++i];
    else if (token === '--home') args.homeDir = argv[++i];
    else if (token === '--dist') args.distDir = argv[++i];
    else if (token === '--target-dist') args.targetDist = argv[++i];
    else if (token === '--sync-url') args.syncUrl = argv[++i];
    else if (token === '--sync-token') args.syncToken = argv[++i];
    else throw new Error(`未知参数：${token}`);
  }
  return args;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法: node scripts/publish.mjs --project <localDir> --target <dir|user@host:/path> [--sync-url <https://host/slug>] [--sync-token <token>] [--profile <dir>] [--home <dir>] [--dist <dir>] [--target-dist <dir>] [--dry-run] [--force-overwrite-remote]');
    process.exit(0);
  }
  publishProject(args)
    .then(result => {
      if (result.forced) {
        console.warn('警告：已使用 --force-overwrite-remote 强制覆盖远端未拉取评审增量');
      }
      console.log(
        `${result.dryRun ? '[dry-run] ' : ''}publish 完成：白名单文件 ${result.files.length} 个`
        + (result.distFiles.length ? `，静态产物 ${result.distFiles.length} 个` : ''),
      );
    })
    .catch(error => {
      console.error(`publish 失败：${error.message}`);
      process.exitCode = 1;
    });
}
