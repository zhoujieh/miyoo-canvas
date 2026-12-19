import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { read, SCHEMA_VERSION } from '@miyoo/schema';
import {
  buildSyncWatermark,
  computeLocalProjectScope,
  isRemoteSshTarget,
  resolveHomeDir,
  saveSyncWatermark,
} from './pull-feedback.mjs';

const execFileAsync = promisify(execFile);

export const WHITELIST_FILES = Object.freeze([
  'canvas.json',
  'layout.json',
  'annotations.json',
]);

export const WHITELIST_DIRS = Object.freeze([
  'assets',
  'mocks',
  'thumbnails',
  'snapshots',
]);

export const FORBIDDEN_BASENAMES = new Set([
  'profile.json',
  'overrides.json',
  'changes.json',
  'agent-sessions.json',
]);

const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

function isForbiddenName(fileName) {
  return FORBIDDEN_BASENAMES.has(fileName)
    || IGNORED_NAMES.has(fileName)
    || fileName.endsWith('.lock')
    || fileName.endsWith('.tmp');
}

function normalizeOptionalDir(dir) {
  if (typeof dir !== 'string') return undefined;
  const trimmed = dir.trim();
  return trimmed ? trimmed : undefined;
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
  return { ...doc, schema: doc.schema || SCHEMA_VERSION, items: Array.isArray(doc.items) ? doc.items : [] };
}

/**
 * 推前防冲刷校验：检查远端 `annotations.json` 是否存在本机尚未拉取的新增标注或追评。
 */
export function findUnpulledIncrements(localDocInput, remoteDocInput) {
  const localDoc = normalizeAnnotationsDoc(localDocInput);
  const remoteDoc = normalizeAnnotationsDoc(remoteDocInput);

  const localById = new Map();
  for (const item of localDoc.items) {
    if (item && typeof item.id === 'string') localById.set(item.id, item);
  }

  const missingAnnotationIds = [];
  const missingReplies = [];

  for (const remoteItem of remoteDoc.items) {
    if (!remoteItem || typeof remoteItem.id !== 'string') continue;
    const localItem = localById.get(remoteItem.id);
    if (!localItem) {
      missingAnnotationIds.push(remoteItem.id);
      continue;
    }
    const localReplyIds = new Set(
      (Array.isArray(localItem['x-replies']) ? localItem['x-replies'] : [])
        .filter(reply => reply && typeof reply.id === 'string')
        .map(reply => reply.id),
    );
    const remoteReplies = Array.isArray(remoteItem['x-replies']) ? remoteItem['x-replies'] : [];
    for (const remoteReply of remoteReplies) {
      if (!remoteReply || typeof remoteReply.id !== 'string') continue;
      if (!localReplyIds.has(remoteReply.id)) {
        missingReplies.push({ annotationId: remoteItem.id, replyId: remoteReply.id });
      }
    }
  }

  return {
    hasUnpulled: missingAnnotationIds.length > 0 || missingReplies.length > 0,
    missingAnnotationIds,
    missingReplies,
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
  const { host, remotePath } = splitSshTarget(target);
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-check-'));
  const stagedFile = path.join(stagingDir, 'annotations.json');
  try {
    await execFileAsync('rsync', ['-az', `${host}:${remotePath}/canvas/annotations.json`, stagedFile]);
    return await readAnnotationsOptional(stagedFile);
  } catch (error) {
    const stderr = String(error?.stderr ?? '');
    if (/No such file or directory/i.test(stderr)) return null;
    throw error;
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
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
  const { host, remotePath } = splitSshTarget(targetHostAndPath);
  const excludes = [
    ...FORBIDDEN_BASENAMES,
    '*.lock',
    '*.tmp',
    '.DS_Store',
  ].flatMap(pattern => ['--exclude', pattern]);
  await execFileAsync('ssh', [host, `mkdir -p ${quotePosix(remotePath)}`]);
  await execFileAsync('rsync', [
    '-azR',
    '--no-perms',
    ...excludes,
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
  dryRun = false,
  forceOverwriteRemote = false,
} = {}) {
  if (!projectDir) throw new Error('必须指定本地项目目录 projectDir');
  if (!target) throw new Error('必须指定发布目标 target（本地目录或 user@host:/path）');

  const localDescDir = path.join(path.resolve(projectDir), 'canvas');
  if (!await fileExists(path.join(localDescDir, 'canvas.json'))) {
    throw new Error(`未找到有效项目描述文件：${path.join(localDescDir, 'canvas.json')}`);
  }

  const localAnnotationsPath = path.join(localDescDir, 'annotations.json');
  const localAnnotations = await readAnnotationsOptional(localAnnotationsPath);
  const isSsh = isRemoteSshTarget(target);
  const remoteAnnotations = isSsh
    ? await fetchRemoteAnnotationsSsh(target)
    : await readAnnotationsOptional(path.join(path.resolve(target), 'canvas', 'annotations.json'));

  const guard = findUnpulledIncrements(localAnnotations?.data, remoteAnnotations?.data);
  if (guard.hasUnpulled && !forceOverwriteRemote) {
    const sampleNotes = guard.missingAnnotationIds.slice(0, 5).join(', ');
    const sampleReplies = guard.missingReplies.slice(0, 5).map(r => `${r.annotationId}#${r.replyId}`).join(', ');
    const parts = [];
    if (guard.missingAnnotationIds.length) parts.push(`${guard.missingAnnotationIds.length} 条新增标注${sampleNotes ? `（${sampleNotes}）` : ''}`);
    if (guard.missingReplies.length) parts.push(`${guard.missingReplies.length} 条新增追评${sampleReplies ? `（${sampleReplies}）` : ''}`);
    throw new PublishGuardError(
      `拒绝推送：远端存在尚未拉取的评审增量（${parts.join('、')}）。请先执行 scripts/pull-feedback.mjs 拉取并合并后再推送；应急覆盖可显式传入 --force-overwrite-remote`,
      guard,
    );
  }

  const files = await collectPublishFiles(localDescDir);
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

  if (isSsh) {
    const { host, remotePath } = splitSshTarget(target);
    await syncViaRsync(localDescDir, files, `${host}:${remotePath}/canvas`);
    if (distDir && distFiles.length) {
      const destDist = targetDist || `${host}:${remotePath}/dist`;
      await syncViaRsync(path.resolve(distDir), distFiles, destDist);
    }
  } else {
    const targetProjectDir = path.resolve(target);
    await copyFilesToLocalTarget(localDescDir, files, path.join(targetProjectDir, 'canvas'));
    if (distDir && distFiles.length) {
      const destDist = targetDist ? path.resolve(targetDist) : path.join(targetProjectDir, 'dist');
      await copyFilesToLocalTarget(path.resolve(distDir), distFiles, destDist);
    }
  }

  let watermarkPath = null;
  if (files.includes('annotations.json')) {
    const localScope = await computeLocalProjectScope(localDescDir, normalizeOptionalDir(profileDir));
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
    else throw new Error(`未知参数：${token}`);
  }
  return args;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法: node scripts/publish.mjs --project <localDir> --target <dir|user@host:/path> [--profile <dir>] [--home <dir>] [--dist <dir>] [--target-dist <dir>] [--dry-run] [--force-overwrite-remote]');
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
