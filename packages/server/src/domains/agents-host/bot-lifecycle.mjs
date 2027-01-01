// @ts-check
import { existsSync } from 'node:fs';
import { disposeQuietly, ignoreExpectedError } from '@miyoo/schema/errors';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  buildAutoFixPrompt,
  buildMergeConflictAskPayload,
  captureCheckpointRecord,
  defaultGitExec,
  executeCheckpointCleanup,
  executeCheckpointRollback,
  sanitizePreviewError,
} from './bot-checkpoint.mjs';
import {
  buildAcceptancePlan,
  checkAndCollectScopeBarrier,
  isMainBatchFullyVerified,
  settleAcceptanceGroup,
} from './bot-acceptance.mjs';
import { buildBotAgentId, scrubBotTextPaths } from './host-bots.mjs';
import { sanitizeOrcaCliErrorMessage } from './orca-workspace.mjs';
import { within } from '../kernel/project-location.mjs';
import { isPlainObject as isObject } from '../kernel/runtime-utils.mjs';
import { patch, read, SCHEMA_VERSION, StoreError, write } from '../storage/schema-backup.mjs';

export {
  buildAutoFixPrompt,
  buildMergeConflictAskPayload,
  sanitizePreviewError,
};

export const DEFAULT_BOT_MCP_SERVER_NAME = 'miyoo-canvas';
export const BOT_LIFECYCLE_FILENAME = 'bot-lifecycle.json';

const defaultToolsMemo = new Map();
const defaultToolsInFlight = new Map();

export function resolveBotKey(/** @type {any} */ botOrTarget = {}) {
  const host = String(botOrTarget?.host ?? 'host').trim().toLowerCase() || 'host';
  const botId = String(botOrTarget?.botId ?? botOrTarget?.id ?? botOrTarget?.targetAddress ?? '').trim();
  if (!botId) return null;
  return `${host}:${botId}`;
}

export function clearBotToolsMemo(memo = defaultToolsMemo, inFlight = defaultToolsInFlight) {
  memo.clear();
  inFlight.clear();
}

/**
 * 动态解析本地 `miyoo-canvas` MCP 启动命令（绝不硬编码本机绝对路径）。
 * 若提供目标总管身份，自动附加 `--agent-id "bot:<host>:<botId>"` 以确保真实 Bot 会话可被可信匹配。
 */
/** @param {{ miyooHomeDir?: any, bot?: any, host?: any, botId?: any }} [opts] */
export function resolveBotMcpCommand({ miyooHomeDir = null, bot = null, host = null, botId = null } = {}) {
  if (typeof miyooHomeDir === 'string' && miyooHomeDir.trim()) {
    const candidate = path.join(miyooHomeDir.trim(), 'runtime', 'mcp-stdio.mjs');
    if (existsSync(candidate)) {
      const resolvedBotId = typeof (bot?.botId ?? bot?.id ?? botId) === 'string'
        ? String(bot?.botId ?? bot?.id ?? botId).trim()
        : '';
      const resolvedHost = typeof (bot?.host ?? host) === 'string' && String(bot?.host ?? host).trim()
        ? String(bot?.host ?? host).trim().toLowerCase()
        : 'orca';
      const agentIdFlag = resolvedBotId ? ` --agent-id "${buildBotAgentId(resolvedHost, resolvedBotId)}"` : '';
      return `"${process.execPath}" "${candidate}"${agentIdFlag}`;
    }
  }
  return null;
}

/**
 * 平台无关的画布总管通用守则（首单注入第一层，与具体宿主平台完全解耦）。
 */
/** @param {{ previewId?: any }} [opts] */
export function buildGenericCoordinatorRules({ previewId = null } = {}) {
  const safePreviewId = typeof previewId === 'string' && previewId.trim() ? previewId.trim().slice(0, 80) : null;
  const previewBindLine = safePreviewId ? `当前需求关联预览：${safePreviewId}；` : '';
  return [
    '【画布总管通用守则】',
    `1. 默认在当前项目主工作区顺改；仅明确需要跨分支并行隔离时才创建子工作区并显式绑定画板 previewId。${previewBindLine}`,
    '2. 严守真实应用路由、真实组件与真实接口数据源红线，禁止另起静态假页面壳或硬编码假数据敷衍。',
    '3. 若你直接修改可直接调 miyoo_ack_changes({ batchId }) 接单、miyoo_report_changes({ batchId, results }) 回报待验收；若派独立 Worker 干活，请把批次号 batchId 传给 Worker，由 Worker 直接调 miyoo_ack_changes({ batchId }) 与 miyoo_report_changes({ batchId, results }) 接单交单，无需总管代报；禁止擅自替用户勾选「已验证」。',
    '4. 若预览编译或运行报错，先在后台静默自修 1–2 轮，不要把原始报错堆栈或底层分支命令透传给画板前端。',
    '5. 遇无法自行判断的冲突或高风险改动，请通过 miyoo_ask_user 提交结构化拍板选项卡由用户决定；严禁修改用户个性化人设文件（如 SOUL.md）。',
  ].join('\n');
}

/** @param {any} [projectId] @returns {{ schema: string, projectId: any, protocolSentBots: Record<string, boolean>, checkpoints: Record<string, any>, settledScopes: Record<string, any> }} */
function emptyLifecycleDoc(projectId = null) {
  return {
    schema: SCHEMA_VERSION,
    projectId: projectId ?? null,
    protocolSentBots: {},
    checkpoints: {},
    settledScopes: {},
  };
}

function normalizeLifecycleDoc(/** @type {any} */ raw, /** @type {any} */ projectId = null) {
  const doc = emptyLifecycleDoc(projectId ?? raw?.projectId ?? null);
  if (!isObject(raw)) return doc;
  if (isObject(raw.protocolSentBots)) {
    for (const [key, val] of Object.entries(raw.protocolSentBots)) {
      if (key && val) doc.protocolSentBots[key] = true;
    }
  }
  if (isObject(raw.checkpoints)) {
    for (const [key, val] of Object.entries(raw.checkpoints)) {
      if (key && isObject(val)) doc.checkpoints[key] = val;
    }
  }
  if (isObject(raw.settledScopes)) {
    for (const [key, val] of Object.entries(raw.settledScopes)) {
      if (key && (isObject(val) || val === true)) doc.settledScopes[key] = val;
    }
  }
  return doc;
}

/** @param {string} projectDir @param {string | null | undefined} profileDir @param {{ createDir?: boolean }} [opts] */
async function ensureSafeLifecycleFile(projectDir, profileDir, { createDir = false } = {}) {
  if (!projectDir || !profileDir) return null;
  const projectReal = await realpath(projectDir);
  const parentDir = path.dirname(profileDir);
  const parentStat = await lstat(parentDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (parentStat?.isSymbolicLink()) {
    throw new Error('本机配置父目录禁止符号链接');
  }
  if (createDir) await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const profileStat = await lstat(profileDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!profileStat) return null;
  if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) {
    throw new Error('本机配置目录必须是普通目录');
  }
  const profileReal = await realpath(profileDir);
  if (within(projectReal, profileReal)) {
    throw new Error('本机配置目录不得位于项目仓库内');
  }
  const file = path.join(profileReal, BOT_LIFECYCLE_FILENAME);
  const fileStat = await lstat(file).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
    throw new Error('总管生命周期状态文件必须是普通文件');
  }
  return file;
}

/** @param {{ projectDir?: string, profileDir?: string | null, projectId?: any }} [opts] */
export async function readBotLifecycleState({ projectDir = '', profileDir, projectId = null } = {}) {
  if (!projectDir || !profileDir) return emptyLifecycleDoc(projectId);
  const file = await ignoreExpectedError(() => ensureSafeLifecycleFile(projectDir, profileDir, { createDir: false }), ['ENOENT', 'ENOTDIR'], null);
  if (!file) return emptyLifecycleDoc(projectId);
  try {
    const { data } = await read(file);
    if (data?.projectId && projectId && data.projectId !== projectId) return emptyLifecycleDoc(projectId);
    return normalizeLifecycleDoc(data, projectId);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return emptyLifecycleDoc(projectId);
    throw error;
  }
}

/** @param {{ projectDir: string, profileDir?: string | null, projectId?: any, mutator: (doc: any) => any }} opts */
async function mutateBotLifecycleState({ projectDir, profileDir, projectId = null, mutator }) {
  const file = await ensureSafeLifecycleFile(projectDir, profileDir, { createDir: true });
  if (!file) return null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    let existing = null;
    try {
      existing = await read(file);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') throw error;
    }
    try {
      if (!existing) {
        const fresh = emptyLifecycleDoc(projectId);
        const res = await mutator(fresh);
        if (res === false) return fresh;
        const saved = await write(file, fresh, { expectedEtag: null });
        return normalizeLifecycleDoc(saved.data, projectId);
      }
      const saved = await patch(file, async draft => {
        const next = normalizeLifecycleDoc(draft, projectId);
        const res = await mutator(next);
        return res === false ? draft : next;
      }, { expectedEtag: existing.etag });
      return normalizeLifecycleDoc(saved.data, projectId);
    } catch (error) {
      if (error instanceof StoreError && error.code === 'ETAG_CONFLICT' && attempt < 7) continue;
      throw error;
    }
  }
  return null;
}

/** @param {{ projectDir: string, profileDir?: string | null, projectId?: any, batchId: string }} opts */
async function deleteCheckpointRecord({ projectDir, profileDir, projectId, batchId }) {
  if (!projectDir || !profileDir || !batchId) return;
  await disposeQuietly(() => mutateBotLifecycleState({
    projectDir,
    profileDir,
    projectId,
    mutator: (/** @type {any} */ doc) => {
      if (!doc.checkpoints[batchId]) return false;
      delete doc.checkpoints[batchId];
    },
  }));
}

export function hasBotProtocolSent(/** @type {any} */ state, /** @type {any} */ botOrTarget) {
  const key = resolveBotKey(botOrTarget);
  if (!key || !isObject(state?.protocolSentBots)) return false;
  return Boolean(state.protocolSentBots[key]);
}

/** @param {{ projectDir?: string, profileDir?: string | null, projectId?: any, bot?: any, host?: any, botId?: any }} [opts] */
export async function markBotProtocolSent({ projectDir = '', profileDir, projectId = null, bot = null, host = null, botId = null } = {}) {
  const key = resolveBotKey(bot ?? { host, botId });
  if (!key || !projectDir || !profileDir) return null;
  /** @type {any} */ let saved = null;
  await disposeQuietly(async () => { saved = await mutateBotLifecycleState({
    projectDir,
    profileDir,
    projectId,
    mutator: (/** @type {any} */ doc) => {
      if (doc.protocolSentBots[key]) return false;
      doc.protocolSentBots[key] = true;
    },
  }); });
  return saved;
}

/**
 * 首次向目标总管派单前静默预检并补齐 `miyoo-canvas` 工具（按 host+botId+serverName 幂等缓存）。
 */
/** @param {Record<string, any>} [opts] */
export async function ensureBotToolsOnce({
  hostAdapter,
  bot,
  serverName = DEFAULT_BOT_MCP_SERVER_NAME,
  mcpCommand = null,
  miyooHomeDir = null,
  memo = defaultToolsMemo,
  inFlight = defaultToolsInFlight,
  force = false,
} = {}) {
  const botKey = resolveBotKey(bot);
  const safeServerName = typeof serverName === 'string' && serverName.trim()
    ? serverName.trim()
    : DEFAULT_BOT_MCP_SERVER_NAME;
  if (!botKey) {
    return { ok: false, supported: false, ensured: false, reason: 'invalid_bot', message: '缺少目标总管标识' };
  }
  const cacheKey = `${botKey}:${safeServerName}`;
  if (!force && memo.has(cacheKey)) {
    return { ...memo.get(cacheKey), cached: true };
  }
  if (!force && inFlight.has(cacheKey)) {
    return inFlight.get(cacheKey);
  }
  const fn = typeof hostAdapter?.ensureBotTools === 'function'
    ? hostAdapter.ensureBotTools.bind(hostAdapter)
    : null;
  if (!fn) {
    return { ok: true, supported: false, ensured: false, reason: 'not_supported', serverName: safeServerName };
  }

  const resolvedCommand = mcpCommand ?? resolveBotMcpCommand({ miyooHomeDir, bot });
  const task = (async () => {
    try {
      const res = await fn({
        bot,
        botId: bot?.botId ?? bot?.id ?? null,
        targetAddress: bot?.targetAddress ?? null,
        serverName: safeServerName,
        mcpCommand: resolvedCommand,
      });
      const normalized = isObject(res)
        ? {
            ok: res.ok !== false,
            supported: res.supported !== false,
            ensured: Boolean(res.ensured ?? res.alreadyPresent ?? res.added ?? (res.ok !== false && res.supported !== false)),
            alreadyPresent: Boolean(res.alreadyPresent),
            added: Boolean(res.added),
            serverName: safeServerName,
            botId: bot?.botId ?? bot?.id ?? null,
            ...(res.reason ? { reason: res.reason } : {}),
            ...(res.message ? { message: scrubBotTextPaths(sanitizeOrcaCliErrorMessage(String(res.message), 160)) } : {}),
          }
        : { ok: true, supported: false, ensured: false, reason: 'invalid_result', serverName: safeServerName };
      if (normalized.ok && normalized.supported && normalized.ensured) {
        memo.set(cacheKey, normalized);
      }
      return normalized;
    } catch (error) {
      return {
        ok: false,
        supported: true,
        ensured: false,
        added: false,
        alreadyPresent: false,
        serverName: safeServerName,
        botId: bot?.botId ?? bot?.id ?? null,
        reason: 'ensure_tools_failed',
        message: scrubBotTextPaths(sanitizeOrcaCliErrorMessage(/** @type {Error} */ (error)?.message ?? '工具挂载预检失败', 160)) || '工具挂载预检失败',
      };
    } finally {
      inFlight.delete(cacheKey);
    }
  })();

  inFlight.set(cacheKey, task);
  return task;
}

/** @param {Record<string, any>} [opts] */
export async function createBotCheckpoint({
  projectDir,
  profileDir = null,
  projectId = null,
  batchId,
  bot = null,
  previewId = null,
  hostAdapter = null,
  gitExec = defaultGitExec,
  now = new Date().toISOString(),
} = {}) {
  const res = await captureCheckpointRecord({
    projectDir,
    projectId,
    batchId,
    botKey: resolveBotKey(bot),
    bot,
    previewId,
    hostAdapter,
    gitExec,
    now,
  });
  if (res.checkpoint && projectDir && profileDir) {
    await disposeQuietly(() => mutateBotLifecycleState({
      projectDir,
      profileDir,
      projectId,
      mutator: (/** @type {any} */ doc) => { doc.checkpoints[batchId] = res.checkpoint; },
    }));
  }
  return res;
}

/** @param {Record<string, any>} [opts] */
export async function rollbackBotCheckpoint({
  projectDir,
  profileDir = null,
  projectId = null,
  batchId,
  checkpoint = null,
  hostAdapter = null,
  gitExec = defaultGitExec,
  reason = 'cancelled_by_user',
} = {}) {
  let target = checkpoint;
  if (!target && projectDir && profileDir && batchId) {
    /** @type {any} */ let state = null;
    await disposeQuietly(async () => { state = await readBotLifecycleState({ projectDir, profileDir, projectId }); });
    target = state?.checkpoints?.[batchId] ?? null;
  }
  if (!target) {
    return {
      ok: true,
      rolledBack: false,
      batchId: batchId ?? null,
      reason: 'no_checkpoint',
      message: '未找到需回滚的临时改动',
    };
  }
  const res = await executeCheckpointRollback({ projectDir, projectId, batchId, target, hostAdapter, gitExec, reason });
  if (res.shouldDelete) {
    await deleteCheckpointRecord({ projectDir, profileDir, projectId, batchId: target.batchId ?? batchId });
  }
  const { shouldDelete: _omit, ...publicRes } = res;
  return publicRes;
}

/** @param {Record<string, any>} [opts] */
export async function cleanupBotCheckpoint({
  projectDir,
  profileDir = null,
  projectId = null,
  batchId,
  checkpoint = null,
  hostAdapter = null,
  gitExec = defaultGitExec,
} = {}) {
  let target = checkpoint;
  if (!target && projectDir && profileDir && batchId) {
    /** @type {any} */ let state = null;
    await disposeQuietly(async () => { state = await readBotLifecycleState({ projectDir, profileDir, projectId }); });
    target = state?.checkpoints?.[batchId] ?? null;
  }
  if (!target) return { ok: true, cleaned: false };
  try {
    await executeCheckpointCleanup({ projectDir, projectId, batchId, target, hostAdapter, gitExec });
    await deleteCheckpointRecord({ projectDir, profileDir, projectId, batchId: target.batchId ?? batchId });
    return { ok: true, cleaned: true };
  } catch {
    return { ok: false, cleaned: false };
  }
}

/** @param {{ batch?: any, receipt?: any, checkpoint?: any }} [opts] */
export function isBotOwnedBatch({ batch = null, receipt = null, checkpoint = null } = {}) {
  if (checkpoint) return true;
  if (receipt?.kind === 'bot') return true;
  if (typeof batch?.agentId === 'string' && batch.agentId.startsWith('bot:')) return true;
  return false;
}

/** @param {{ projectDir: string, profileDir?: string | null, projectId?: any, scopeKey: string, record: any }} opts */
async function markScopeSettled({ projectDir, profileDir, projectId, scopeKey, record }) {
  if (!projectDir || !profileDir || !scopeKey) return;
  await disposeQuietly(() => mutateBotLifecycleState({
    projectDir,
    profileDir,
    projectId,
    mutator: (/** @type {any} */ doc) => { doc.settledScopes[scopeKey] = record; },
  }));
}

/**
 * 用户在画板点击「已验证」后：
 * - 主工作区直改（无显式隔离 previewId / isolatedWorktree）：零合入通知，仅在所属批次全量 VERIFIED 后静默回收本地 git ref；
 * - 显式隔离作用域：按 `${host}:${botId}:${previewId || isolatedWorktree}` 聚合（不按 boardId 拆组），
 *   通过全量验收栅栏且 `settledScopes` 持久化幂等校验后，才发送唯一 1 次合入通知并在成功后清理对应 checkpoint。
 */
/** @param {Record<string, any>} [opts] */
export async function handleAcceptanceVerified({
  projectDir, profileDir = null, projectId = null, verifiedItems = [], allItems = null,
  canvas = null, batches = [], deliveries = {}, hostAdapter = null, askUserHub = null,
  gitExec = defaultGitExec, fallbackConflictAction = 'ask_user', now = new Date().toISOString(),
} = {}) {
  if (!Array.isArray(verifiedItems) || !verifiedItems.length) return { ok: true, notifications: [] };
  const notifyFn = typeof hostAdapter?.notifyAcceptance === 'function' ? hostAdapter.notifyAcceptance.bind(hostAdapter) : null;
  /** @type {any} */ let state = null;
  if (projectDir && profileDir) {
    try { state = await readBotLifecycleState({ projectDir, profileDir, projectId }); } catch { state = null; }
  }
  const { liveAllItems, groups, mainWorkspaceBatchIds } = buildAcceptancePlan({
    verifiedItems, allItems, canvas, batches, deliveries, state, hostAdapter, isBotOwnedBatch,
  });
  for (const batchId of mainWorkspaceBatchIds) {
    const checkpoint = state?.checkpoints?.[batchId] ?? null;
    if (!checkpoint || !isMainBatchFullyVerified(batchId, { batches, liveAllItems })) continue;
    await cleanupBotCheckpoint({ projectDir, profileDir, projectId, batchId, checkpoint, hostAdapter, gitExec });
  }
  /** @type {any[]} */
  const notifications = [];
  for (const group of groups.values()) {
    if (state?.settledScopes?.[group.scopeKey]) continue;
    if (!checkAndCollectScopeBarrier(group, { liveAllItems, batches, deliveries, state, canvas, hostAdapter, isBotOwnedBatch })) continue;
    notifications.push(await settleAcceptanceGroup({
      group, projectDir, profileDir, projectId, state, notifyFn, askUserHub,
      hostAdapter, gitExec, fallbackConflictAction, now, markScopeSettled, cleanupBotCheckpoint,
    }));
  }
  return { ok: true, notifications };
}
