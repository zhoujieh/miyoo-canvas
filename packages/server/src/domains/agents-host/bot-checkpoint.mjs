// @ts-check
import { execFile } from 'node:child_process';
import { disposeQuietly, ignoreExpectedError, isExpectedErrorCode } from '@miyoo/schema/errors';
import { lstat, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { scrubBotTextPaths } from './host-bots.mjs';
import { within } from '../kernel/project-location.mjs';
import { isPlainObject as isObject } from '../kernel/runtime-utils.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_AUTO_FIX_RETRIES = 2;
const CHECKPOINT_REF_PREFIX = 'refs/miyoo-checkpoints/';
const SAFE_REF_SEGMENT_RE = /[^A-Za-z0-9._-]+/g;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const STACK_LINE_RE = /^\s*at\s+.+$/gm;
const CONFLICT_MARKER_RE = /(?:<{7}|={7}|>{7})(?:\s+\S+)?/g;
const GIT_CONFLICT_PREFIX_RE = /\bCONFLICT\s*\([^)]*\)\s*:?\s*/gi;
const COMMAND_FAILED_RE = /^Command failed(?::|\s+with\s+exit\s+code\b).*$/gim;
const GIT_LINE_RE = /\bgit\s+(?:merge|rebase|cherry-pick|checkout|reset|restore|clean|stash|worktree|branch|update-ref)\b[^\n]*/gi;

const CATEGORY_LABELS = /** @type {Readonly<Record<string, string>>} */ (Object.freeze({
  syntax: '语法编译异常',
  module: '依赖引用异常',
  type: '类型检查异常',
  runtime: '页面运行异常',
  merge_conflict: '改动合并冲突',
  build: '预览构建异常',
  unknown: '预览暂时不可用',
}));

function sanitizeRefSegment(/** @type {unknown} */ raw) {
  const cleaned = String(raw ?? '').trim().replace(SAFE_REF_SEGMENT_RE, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return cleaned || 'checkpoint';
}

/** @param {string[]} args @param {{ cwd?: string, timeout?: number }} [opts] */
export async function defaultGitExec(args, { cwd, timeout = 10_000 } = {}) {
  return execFileAsync('git', args, {
    cwd,
    timeout,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
}

function isProtectedCanvasPath(/** @type {unknown} */ relPath) {
  const normalized = String(relPath ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  return normalized === 'canvas' || normalized.startsWith('canvas/');
}

function detectErrorCategory(/** @type {string} */ rawText, /** @type {string} */ phase) {
  if (phase === 'merge' || /merge conflict|conflict\b|CONFLICT\s*\(/i.test(rawText)) return 'merge_conflict';
  if (/SyntaxError|Unexpected token|Unterminated/i.test(rawText)) return 'syntax';
  if (/Cannot find module|Module not found|ERR_MODULE_NOT_FOUND|Failed to resolve import/i.test(rawText)) return 'module';
  if (/TypeError|TS\d{4}|is not assignable to/i.test(rawText)) return 'type';
  if (/ReferenceError|Runtime Error|Unhandled/i.test(rawText)) return 'runtime';
  if (phase === 'build') return 'build';
  return 'unknown';
}

export function scrubRawErrorText(/** @type {unknown} */ raw) {
  if (typeof raw !== 'string') return '';
  return scrubBotTextPaths(
    raw
      .replace(ANSI_ESCAPE_RE, '')
      .replace(CONFLICT_MARKER_RE, '')
      .replace(GIT_CONFLICT_PREFIX_RE, '')
      .replace(STACK_LINE_RE, '')
      .replace(COMMAND_FAILED_RE, '')
      .replace(GIT_LINE_RE, ''),
  )
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 预览报错脱敏与防红屏保护元数据（画板保持改前快照或骨架屏，不透出原始堆栈与命令）。
 */
/** @param {Record<string, any>} [opts] */
export function sanitizePreviewError({
  rawError = '',
  phase = 'build',
  retryCount = 0,
  maxRetries = DEFAULT_MAX_AUTO_FIX_RETRIES,
  hasPreviousSnapshot = true,
  previewId = null,
  boardId = null,
} = {}) {
  const safePhase = ['build', 'runtime', 'preview', 'merge'].includes(phase) ? phase : 'build';
  const rawText = rawError instanceof Error ? `${rawError.name}: ${rawError.message}` : String(rawError ?? '');
  const scrubbed = scrubRawErrorText(rawText);
  const errorCategory = detectErrorCategory(rawText, safePhase);
  const normalizedMax = Math.max(0, Math.min(3, Number.isInteger(maxRetries) ? maxRetries : DEFAULT_MAX_AUTO_FIX_RETRIES));
  const normalizedRetry = Math.max(0, Number.isInteger(retryCount) ? retryCount : 0);
  const canAutoFix = errorCategory !== 'merge_conflict' && normalizedRetry < normalizedMax;
  const label = CATEGORY_LABELS[errorCategory] ?? CATEGORY_LABELS.unknown;
  const summary = errorCategory === 'merge_conflict'
    ? '合并改动时发现冲突，已保留当前画面等待你拍板处理'
    : (canAutoFix
        ? `${label}，已保留改前画面，正在后台自动修复（第 ${normalizedRetry + 1}/${normalizedMax} 轮）`
        : `${label}，自动修复未完成，已保留改前画面等待你决定`);

  return {
    shielded: true,
    phase: safePhase,
    previewId: previewId ?? null,
    boardId: boardId ?? null,
    displayMode: hasPreviousSnapshot ? 'keep_snapshot' : 'skeleton',
    retryCount: normalizedRetry,
    maxRetries: normalizedMax,
    canAutoFix,
    recommendedAction: canAutoFix ? 'auto_fix' : 'ask_user',
    errorCategory,
    summary,
    ...(scrubbed ? { sanitizedHint: scrubbed.slice(0, 120) } : {}),
  };
}

/** @param {Record<string, any>} [opts] */
export function buildAutoFixPrompt({
  previewId = null,
  boardId = null,
  errorInfo = null,
  attempt = 1,
  maxAttempts = DEFAULT_MAX_AUTO_FIX_RETRIES,
} = {}) {
  const target = previewId ? `预览工作区 ${previewId}` : (boardId ? `画板 ${boardId}` : '当前预览工作区');
  const categoryLabel = CATEGORY_LABELS[errorInfo?.errorCategory] ?? '预览异常';
  const hint = errorInfo?.sanitizedHint ? `（线索：${errorInfo.sanitizedHint}）` : '';
  return `【后台自修第 ${attempt}/${maxAttempts} 轮】${target}出现${categoryLabel}${hint}。请直接在当前预览工作区定位并修复该问题，完成后重新确认预览正常并回报；期间画板已保持改前画面，请勿将原始堆栈透传到前端。`;
}

/**
 * 构建无法自动消解冲突时的 `miyoo_ask_user` 结构化拍板载荷（零底层 git 冲突文本）。
 */
/** @param {Record<string, any>} [opts] */
export function buildMergeConflictAskPayload({
  boardId = null,
  previewId = null,
  itemIds = [],
  bot = null,
  conflictSummary = '',
} = {}) {
  const targetLabel = previewId ? `预览「${previewId}」` : (boardId ? `画板「${boardId}」` : '当前已验证改动');
  const cleanSummary = scrubRawErrorText(String(conflictSummary ?? '')).slice(0, 120);
  const question = cleanSummary
    ? `${targetLabel}合并回主工作区时遇到冲突（${cleanSummary}），请选择处理方式：`
    : `${targetLabel}合并回主工作区时遇到内容冲突，请选择处理方式：`;
  return {
    question,
    options: [
      { id: 'keep_preview', label: '采用预览版本', description: '保留本次已验证的画板修改并覆盖冲突处' },
      { id: 'keep_main', label: '保留主版本', description: '保持主工作区现有内容，放弃冲突处修改' },
      { id: 'manual_review', label: '暂缓自动合并', description: '保留临时预览工作区，稍后人工确认' },
    ],
    multiSelect: false,
    allowCustom: true,
    agentId: bot?.agentId ?? (bot?.host && bot?.botId ? `bot:${bot.host}:${bot.botId}` : null),
    boardId: boardId ?? null,
    sceneId: boardId ?? null,
    itemId: Array.isArray(itemIds) && itemIds.length ? itemIds[0] : null,
  };
}

/**
 * 创建轻量代码还原点记录（优先走宿主适配器钩子；默认使用不改工作区的 git 轻量 ref 快照）。
 */
/** @param {Record<string, any>} [opts] */
export async function captureCheckpointRecord({
  projectDir,
  projectId = null,
  batchId,
  botKey = null,
  bot = null,
  previewId = null,
  isolatedWorktree = null,
  hostAdapter = null,
  gitExec = defaultGitExec,
  now = new Date().toISOString(),
} = {}) {
  const safeBatchId = sanitizeRefSegment(batchId);
  const checkpointId = `ckpt-${safeBatchId}`;

  if (typeof hostAdapter?.createCheckpoint === 'function') {
    try {
      const adapterRes = await hostAdapter.createCheckpoint({ projectDir, projectId, batchId, bot, previewId, isolatedWorktree, checkpointId, now });
      const resolvedWorktree = isolatedWorktree ?? adapterRes?.isolatedWorktree ?? null;
      const record = {
        checkpointId: adapterRes?.checkpointId ?? checkpointId,
        batchId,
        previewId: previewId ?? adapterRes?.previewId ?? null,
        ...(resolvedWorktree ? { isolatedWorktree: resolvedWorktree } : {}),
        kind: 'adapter',
        botKey,
        createdAt: now,
        metadata: isObject(adapterRes?.metadata) ? adapterRes.metadata : null,
      };
      return {
        ok: adapterRes?.ok !== false,
        checkpoint: record,
        publicSummary: { checkpointId: record.checkpointId, batchId, previewId: record.previewId, kind: 'adapter', createdAt: now },
      };
    } catch {
      return { ok: false, checkpoint: null, reason: 'checkpoint_failed', message: '创建代码还原点失败' };
    }
  }

  if (!projectDir) {
    return { ok: false, checkpoint: null, reason: 'no_project_dir', message: '缺少项目目录，已跳过还原点' };
  }

  try {
    const inside = await gitExec(['rev-parse', '--is-inside-work-tree'], { cwd: projectDir });
    if (String(inside?.stdout ?? '').trim() !== 'true') {
      return { ok: true, supported: false, checkpoint: null, reason: 'not_git_repo' };
    }
    const headRes = await gitExec(['rev-parse', 'HEAD'], { cwd: projectDir });
    const headCommit = String(headRes?.stdout ?? '').trim();
    if (!/^[0-9a-f]{7,64}$/i.test(headCommit)) {
      return { ok: true, supported: false, checkpoint: null, reason: 'no_head_commit' };
    }
    const statusRes = await gitExec(['status', '--porcelain'], { cwd: projectDir });
    const dirtyBefore = String(statusRes?.stdout ?? '').trim().length > 0;
    const untrackedRes = await gitExec(['ls-files', '--others', '--exclude-standard'], { cwd: projectDir });
    const untrackedBefore = String(untrackedRes?.stdout ?? '')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);

    let snapshotCommit = headCommit;
    if (dirtyBefore) {
      /** @type {any} */ let stashCreate = null;
      await disposeQuietly(async () => { stashCreate = await gitExec(['stash', 'create', `miyoo-checkpoint-${safeBatchId}`], { cwd: projectDir }); });
      const stashSha = String(stashCreate?.stdout ?? '').trim();
      if (/^[0-9a-f]{7,64}$/i.test(stashSha)) snapshotCommit = stashSha;
    }
    const snapshotRef = `${CHECKPOINT_REF_PREFIX}${safeBatchId}`;
    await gitExec(['update-ref', snapshotRef, snapshotCommit], { cwd: projectDir });

    const record = {
      checkpointId,
      batchId,
      previewId: previewId ?? null,
      kind: 'git',
      botKey,
      snapshotRef,
      snapshotCommit,
      headCommit,
      dirtyBefore,
      untrackedBefore,
      createdAt: now,
    };
    return {
      ok: true,
      supported: true,
      checkpoint: record,
      publicSummary: { checkpointId, batchId, previewId: record.previewId, kind: 'git', dirtyBefore, createdAt: now },
    };
  } catch {
    return { ok: false, checkpoint: null, reason: 'checkpoint_failed', message: '无法建立临时代码还原点' };
  }
}

/**
 * 执行还原点回滚（保留 `canvas/` 与改动前已存在的未跟踪文件，屏蔽底层 git 命令与堆栈）。
 */
/** @param {Record<string, any>} [opts] */
export async function executeCheckpointRollback({
  projectDir,
  projectId = null,
  batchId,
  target,
  hostAdapter = null,
  gitExec = defaultGitExec,
  reason = 'cancelled_by_user',
} = {}) {
  if (target.kind === 'adapter' && typeof hostAdapter?.rollbackCheckpoint === 'function') {
    try {
      const adapterRes = await hostAdapter.rollbackCheckpoint({
        projectDir,
        projectId,
        batchId: target.batchId ?? batchId,
        previewId: target.previewId ?? null,
        checkpointId: target.checkpointId,
        metadata: target.metadata ?? null,
        reason,
      });
      return {
        ok: adapterRes?.ok !== false,
        rolledBack: adapterRes?.ok !== false && adapterRes?.rolledBack !== false,
        shouldDelete: true,
        batchId: target.batchId ?? batchId,
        previewId: target.previewId ?? null,
        checkpointId: target.checkpointId,
        reason,
        message: adapterRes?.ok === false
          ? '已取消任务，但后台还原暂未完成，请稍后重试'
          : '已取消任务并还原到改动前状态',
      };
    } catch {
      return {
        ok: false,
        rolledBack: false,
        shouldDelete: false,
        batchId: target.batchId ?? batchId,
        previewId: target.previewId ?? null,
        checkpointId: target.checkpointId,
        reason: 'rollback_failed',
        message: '已取消任务，但后台还原暂未完成，请稍后重试',
      };
    }
  }

  if (target.kind !== 'git' || !projectDir || !target.snapshotCommit) {
    return {
      ok: true,
      rolledBack: false,
      shouldDelete: false,
      batchId: target.batchId ?? batchId,
      previewId: target.previewId ?? null,
      reason: 'unsupported_checkpoint',
      message: '已取消任务',
    };
  }

  try {
    await gitExec(['checkout', target.snapshotCommit, '--', '.', ':(exclude)canvas'], { cwd: projectDir });
    const untrackedNowRes = await gitExec(['ls-files', '--others', '--exclude-standard'], { cwd: projectDir });
    const beforeSet = new Set(Array.isArray(target.untrackedBefore) ? target.untrackedBefore : []);
    const projectReal = await realpath(projectDir);
    const untrackedAdded = String(untrackedNowRes?.stdout ?? '')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(rel => rel && !beforeSet.has(rel) && !isProtectedCanvasPath(rel));
    for (const rel of untrackedAdded) {
      const candidate = path.resolve(projectReal, rel);
      if (!within(projectReal, candidate)) continue;
      const st = await ignoreExpectedError(() => lstat(candidate), ['ENOENT', 'ENOTDIR'], null);
      if (st && (st.isFile() || st.isSymbolicLink())) {
        await disposeQuietly(() => unlink(candidate), err => { if (!isExpectedErrorCode(err, ['ENOENT'])) console.warn('[miyoo-checkpoint] 清理未跟踪文件失败:', err); });
      }
    }
    if (target.snapshotRef?.startsWith(CHECKPOINT_REF_PREFIX)) {
      await disposeQuietly(() => gitExec(['update-ref', '-d', target.snapshotRef], { cwd: projectDir }));
    }
    return {
      ok: true,
      rolledBack: true,
      shouldDelete: true,
      batchId: target.batchId ?? batchId,
      previewId: target.previewId ?? null,
      checkpointId: target.checkpointId,
      reason,
      message: '已撤回任务并恢复至干净起点',
    };
  } catch {
    return {
      ok: false,
      rolledBack: false,
      shouldDelete: false,
      batchId: target.batchId ?? batchId,
      previewId: target.previewId ?? null,
      checkpointId: target.checkpointId,
      reason: 'rollback_failed',
      message: '已撤回任务，但后台还原未能完成，未改动你的正式记录',
    };
  }
}

/** @param {Record<string, any>} [opts] */
export async function executeCheckpointCleanup({
  projectDir,
  projectId = null,
  batchId,
  target,
  hostAdapter = null,
  gitExec = defaultGitExec,
} = {}) {
  if (target.kind === 'adapter' && typeof hostAdapter?.cleanupCheckpoint === 'function') {
    await hostAdapter.cleanupCheckpoint({
      projectDir,
      projectId,
      batchId: target.batchId ?? batchId,
      checkpointId: target.checkpointId,
      metadata: target.metadata ?? null,
    });
  } else if (target.kind === 'git' && target.snapshotRef?.startsWith(CHECKPOINT_REF_PREFIX) && projectDir) {
    await disposeQuietly(() => gitExec(['update-ref', '-d', target.snapshotRef], { cwd: projectDir }));
  }
}
