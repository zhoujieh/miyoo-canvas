import { existsSync } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  buildAutoFixPrompt,
  buildMergeConflictAskPayload,
  captureCheckpointRecord,
  DEFAULT_MAX_AUTO_FIX_RETRIES,
  defaultGitExec,
  executeCheckpointCleanup,
  executeCheckpointRollback,
  sanitizePreviewError,
  scrubRawErrorText,
} from './bot-checkpoint.mjs';
import { buildBotAgentId, scrubBotTextPaths } from './host-bots.mjs';
import { sanitizeOrcaCliErrorMessage } from './orca-workspace.mjs';
import { within } from './project-location.mjs';
import { isPlainObject as isObject } from './runtime-utils.mjs';
import { patch, read, SCHEMA_VERSION, StoreError, write } from './schema-backup.mjs';

export {
  buildAutoFixPrompt,
  buildMergeConflictAskPayload,
  DEFAULT_MAX_AUTO_FIX_RETRIES,
  sanitizePreviewError,
};

export const DEFAULT_BOT_MCP_SERVER_NAME = 'miyoo-canvas';
export const BOT_LIFECYCLE_FILENAME = 'bot-lifecycle.json';

const defaultToolsMemo = new Map();
const defaultToolsInFlight = new Map();

export function resolveBotKey(botOrTarget = {}) {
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
export function buildGenericCoordinatorRules({ previewId = null } = {}) {
  const safePreviewId = typeof previewId === 'string' && previewId.trim() ? previewId.trim().slice(0, 80) : null;
  const previewBindLine = safePreviewId ? `当前需求关联预览：${safePreviewId}；` : '';
  return [
    '【画布总管通用守则】',
    `1. 同画板连续微调优先复用同一工作区顺改；跨画板独立需求拆分为独立预览工作区并自动绑定对应画板 previewId。${previewBindLine}`,
    '2. 严守真实应用路由、真实组件与真实接口数据源红线，禁止另起静态假页面壳或硬编码假数据敷衍。',
    '3. 修改完成后仅调用回报工具标记为待验收，禁止擅自替用户勾选「已验证」。',
    '4. 若预览编译或运行报错，先在后台静默自修 1–2 轮，不要把原始报错堆栈或底层分支命令透传给画板前端。',
    '5. 遇无法自行判断的冲突或高风险改动，请通过 miyoo_ask_user 提交结构化拍板选项卡由用户决定；严禁修改用户个性化人设文件（如 SOUL.md）。',
  ].join('\n');
}

function emptyLifecycleDoc(projectId = null) {
  return {
    schema: SCHEMA_VERSION,
    projectId: projectId ?? null,
    protocolSentBots: {},
    checkpoints: {},
  };
}

function normalizeLifecycleDoc(raw, projectId = null) {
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
  return doc;
}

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

export async function readBotLifecycleState({ projectDir, profileDir, projectId = null } = {}) {
  if (!projectDir || !profileDir) return emptyLifecycleDoc(projectId);
  const file = await ensureSafeLifecycleFile(projectDir, profileDir, { createDir: false }).catch(() => null);
  if (!file) return emptyLifecycleDoc(projectId);
  try {
    const { data } = await read(file);
    if (data?.projectId && projectId && data.projectId !== projectId) return emptyLifecycleDoc(projectId);
    return normalizeLifecycleDoc(data, projectId);
  } catch (error) {
    if (error.code === 'ENOENT') return emptyLifecycleDoc(projectId);
    throw error;
  }
}

async function mutateBotLifecycleState({ projectDir, profileDir, projectId = null, mutator }) {
  const file = await ensureSafeLifecycleFile(projectDir, profileDir, { createDir: true });
  if (!file) return null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    let existing = null;
    try {
      existing = await read(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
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

async function deleteCheckpointRecord({ projectDir, profileDir, projectId, batchId }) {
  if (!projectDir || !profileDir || !batchId) return;
  await mutateBotLifecycleState({
    projectDir,
    profileDir,
    projectId,
    mutator: doc => {
      if (!doc.checkpoints[batchId]) return false;
      delete doc.checkpoints[batchId];
    },
  }).catch(() => {});
}

export function hasBotProtocolSent(state, botOrTarget) {
  const key = resolveBotKey(botOrTarget);
  if (!key || !isObject(state?.protocolSentBots)) return false;
  return Boolean(state.protocolSentBots[key]);
}

export async function markBotProtocolSent({ projectDir, profileDir, projectId = null, bot = null, host = null, botId = null } = {}) {
  const key = resolveBotKey(bot ?? { host, botId });
  if (!key || !projectDir || !profileDir) return null;
  return mutateBotLifecycleState({
    projectDir,
    profileDir,
    projectId,
    mutator: doc => {
      if (doc.protocolSentBots[key]) return false;
      doc.protocolSentBots[key] = true;
    },
  }).catch(() => null);
}

export async function clearBotProtocolSent({ projectDir, profileDir, projectId = null, bot = null, host = null, botId = null } = {}) {
  const key = resolveBotKey(bot ?? { host, botId });
  if (!key || !projectDir || !profileDir) return null;
  return mutateBotLifecycleState({
    projectDir,
    profileDir,
    projectId,
    mutator: doc => {
      if (!doc.protocolSentBots[key]) return false;
      delete doc.protocolSentBots[key];
    },
  }).catch(() => null);
}

/**
 * 首次向目标总管派单前静默预检并补齐 `miyoo-canvas` 工具（按 host+botId+serverName 幂等缓存）。
 */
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
        message: scrubBotTextPaths(sanitizeOrcaCliErrorMessage(error?.message ?? '工具挂载预检失败', 160)) || '工具挂载预检失败',
      };
    } finally {
      inFlight.delete(cacheKey);
    }
  })();

  inFlight.set(cacheKey, task);
  return task;
}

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
    await mutateBotLifecycleState({
      projectDir,
      profileDir,
      projectId,
      mutator: doc => { doc.checkpoints[batchId] = res.checkpoint; },
    }).catch(() => {});
  }
  return res;
}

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
    const state = await readBotLifecycleState({ projectDir, profileDir, projectId }).catch(() => null);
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
    const state = await readBotLifecycleState({ projectDir, profileDir, projectId }).catch(() => null);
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

export function isBotOwnedBatch({ batch = null, receipt = null, checkpoint = null } = {}) {
  if (checkpoint) return true;
  if (receipt?.kind === 'bot') return true;
  if (typeof batch?.agentId === 'string' && batch.agentId.startsWith('bot:')) return true;
  return false;
}

/**
 * 用户在画板点击「已验证」后，通知对应总管后台合入子工作区并清理临时预览；
 * 若遇冲突则回退触发 `miyoo_ask_user` 结构化拍板卡片（非阻塞，不阻塞验收 HTTP 响应）。
 */
export async function handleAcceptanceVerified({
  projectDir,
  profileDir = null,
  projectId = null,
  verifiedItems = [],
  batches = [],
  deliveries = {},
  hostAdapter = null,
  askUserHub = null,
  gitExec = defaultGitExec,
  fallbackConflictAction = 'ask_user',
  now = new Date().toISOString(),
} = {}) {
  if (!Array.isArray(verifiedItems) || !verifiedItems.length) {
    return { ok: true, notifications: [] };
  }
  const notifyFn = typeof hostAdapter?.notifyAcceptance === 'function'
    ? hostAdapter.notifyAcceptance.bind(hostAdapter)
    : null;
  const state = (projectDir && profileDir)
    ? await readBotLifecycleState({ projectDir, profileDir, projectId }).catch(() => null)
    : null;

  const groups = new Map();
  for (const item of verifiedItems) {
    if (!item?.id) continue;
    const matchedBatch = (batches ?? [])
      .filter(b => b && (b.batchId === item.activeBatchId || (b.frozenItems ?? []).some(fi => fi.id === item.id)))
      .at(-1) ?? null;
    if (!matchedBatch) continue;
    const receipt = isObject(deliveries) ? deliveries[matchedBatch.batchId] : null;
    const checkpoint = state?.checkpoints?.[matchedBatch.batchId] ?? null;
    if (!isBotOwnedBatch({ batch: matchedBatch, receipt, checkpoint })) continue;

    const host = receipt?.host ?? matchedBatch.dispatchOptions?.host ?? hostAdapter?.defaultHost ?? 'orca';
    const agentParts = typeof matchedBatch.agentId === 'string' && matchedBatch.agentId.startsWith('bot:')
      ? matchedBatch.agentId.split(':')
      : [];
    const botId = receipt?.botId ?? (agentParts.length >= 3 ? agentParts.slice(2).join(':') : null);
    const targetAddress = receipt?.targetAddress ?? (botId ? `bot:${botId}` : null);
    const previewId = checkpoint?.previewId ?? item.previewId ?? null;
    const boardId = item.boardId ?? item.sceneId ?? null;
    const groupKey = `${host}:${botId ?? targetAddress}:${previewId ?? ''}:${boardId ?? ''}`;

    let group = groups.get(groupKey);
    if (!group) {
      group = {
        bot: {
          id: botId,
          botId,
          host,
          name: matchedBatch.agentLabel ?? botId ?? '总管',
          agentId: matchedBatch.agentId ?? null,
          targetAddress,
        },
        projectId,
        boardId,
        previewId,
        itemIds: [],
        batchIds: new Set(),
      };
      groups.set(groupKey, group);
    }
    group.itemIds.push(item.id);
    group.batchIds.add(matchedBatch.batchId);
  }

  const notifications = [];
  for (const group of groups.values()) {
    let result = { ok: true, supported: false, notified: false };
    if (notifyFn) {
      try {
        const res = await notifyFn({
          bot: group.bot,
          botId: group.bot.botId,
          targetAddress: group.bot.targetAddress,
          projectId: group.projectId,
          boardId: group.boardId,
          previewId: group.previewId,
          itemIds: group.itemIds,
          fallbackConflictAction,
        });
        result = isObject(res) ? res : { ok: true, supported: false, notified: false };
      } catch (error) {
        result = {
          ok: false,
          supported: true,
          notified: false,
          reason: 'notify_failed',
          message: scrubRawErrorText(error?.message ?? '通知总管合入失败') || '通知总管合入失败',
        };
      }
    }

    const isConflict = Boolean(
      result.conflict === true
      || result.requiresUserDecision === true
      || result.reason === 'merge_conflict',
    );
    let conflictAsk = null;
    if (isConflict && fallbackConflictAction === 'ask_user') {
      conflictAsk = buildMergeConflictAskPayload({
        boardId: group.boardId,
        previewId: group.previewId,
        itemIds: group.itemIds,
        bot: group.bot,
        conflictSummary: result.message ?? '',
      });
      if (typeof askUserHub?.ask === 'function') {
        void askUserHub.ask(conflictAsk).catch(() => {});
      }
    } else if (result.ok !== false) {
      for (const batchId of group.batchIds) {
        await cleanupBotCheckpoint({
          projectDir,
          profileDir,
          projectId,
          batchId,
          checkpoint: state?.checkpoints?.[batchId] ?? null,
          hostAdapter,
          gitExec,
        });
      }
    }

    notifications.push({
      botId: group.bot.botId,
      host: group.bot.host,
      boardId: group.boardId,
      previewId: group.previewId,
      itemIds: group.itemIds,
      ok: result.ok !== false,
      notified: Boolean(result.notified ?? (result.ok !== false && result.supported !== false)),
      conflict: isConflict,
      fallbackAction: isConflict ? fallbackConflictAction : null,
      ...(conflictAsk ? { conflictAsk } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.message ? { message: scrubRawErrorText(String(result.message)).slice(0, 160) } : {}),
      timestamp: now,
    });
  }

  return { ok: true, notifications };
}
