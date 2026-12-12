import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { patch, read, SCHEMA_VERSION, StoreError, write } from '@miyoo/schema';
import { within } from './project-location.mjs';

const execFileAsync = promisify(execFile);

export const ORCA_SESSION_ID_RE = /^orca_session_id:[0-9a-f-]{8,64}$/i;
const VALID_AGENT_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const VALID_ENV_RE = /^[A-Za-z0-9._:-]{1,64}$/;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function hashDeliveryPayload(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function formatWakeupBatchMessage({ projectId, projectName, batchId, agentId, itemCount }) {
  const title = projectName ? `${projectName} (${projectId})` : projectId;
  return `[MiYoo 修改单] 项目 ${title} 已冻结修改批次 ${batchId}（共 ${itemCount} 项）。请调用 MCP 工具 miyoo_get_changes 获取详情，并用 miyoo_ack_changes / miyoo_report_changes 回传接单与逐项完成状态（agentId="${agentId}", batchId="${batchId}"）。`;
}

function getRawBindings(profile) {
  if (!isObject(profile)) return { ok: false, reason: 'unbound', message: '当前项目未配置本机 profile.json，无法解析 Agent 绑定' };
  const hasBindings = Object.hasOwn(profile, 'agentBindings');
  const hasXBindings = Object.hasOwn(profile, 'x-agent-bindings');
  if (hasBindings && hasXBindings) {
    return {
      ok: false,
      reason: 'ambiguous',
      message: '本机 profile.json 同时存在 agentBindings 与 x-agent-bindings，已拒绝自动猜测',
    };
  }
  const bindings = profile.agentBindings ?? profile['x-agent-bindings'];
  if (!isObject(bindings)) {
    return { ok: false, reason: 'unbound', message: '本机 profile.json 未配置 Agent 绑定' };
  }
  return { ok: true, bindings };
}

function validateBindingCandidate(candidate, fallbackAgentId = null) {
  if (Array.isArray(candidate)) {
    return { ok: false, reason: 'ambiguous', message: '同一逻辑目标配置了多个候选 Agent，已拒绝自动猜测' };
  }
  if (!isObject(candidate)) {
    return { ok: false, reason: 'unbound', message: 'Agent 绑定配置格式无效' };
  }
  if (candidate.ambiguous === true) {
    return { ok: false, reason: 'ambiguous', message: '目标 Agent 绑定存在歧义，请明确单一绑定' };
  }
  const agentId = candidate.agentId ?? fallbackAgentId;
  if (typeof agentId !== 'string' || !VALID_AGENT_ID_RE.test(agentId)) {
    return { ok: false, reason: 'unbound', message: 'Agent 绑定缺少有效的 agentId' };
  }
  if (candidate.kind === 'terminal' || candidate.sessionType === 'terminal' || candidate.isTerminal === true) {
    return {
      ok: false,
      agentId,
      reason: 'terminal_unsupported',
      message: `已绑定的 ${candidate.label || agentId} 为终端会话，不支持直接聊天唤醒`,
    };
  }
  if (candidate.online === false) {
    return {
      ok: false,
      agentId,
      reason: 'offline',
      message: `${candidate.label || agentId} 当前离线，已保留原修改单`,
    };
  }
  const host = candidate.host ?? candidate.channel ?? (candidate.sessionId ? 'orca' : 'none');
  if (host === 'none' || candidate.canWake === false) {
    return {
      ok: false,
      agentId,
      reason: 'channel_unavailable',
      message: `${candidate.label || agentId} 未配置可用的本地唤醒通道`,
    };
  }
  if (!['orca', 'custom-adapter'].includes(host)) {
    return {
      ok: false,
      agentId,
      reason: 'channel_unavailable',
      message: `不支持的本地唤醒通道：${host}`,
    };
  }
  const sessionId = candidate.sessionId ?? null;
  if (host === 'orca' && (typeof sessionId !== 'string' || !ORCA_SESSION_ID_RE.test(sessionId))) {
    return {
      ok: false,
      agentId,
      reason: 'unbound',
      message: `${candidate.label || agentId} 缺少有效的 Orca chat sessionId`,
    };
  }
  const environment = candidate.environment;
  if (environment !== undefined && environment !== null && (typeof environment !== 'string' || !VALID_ENV_RE.test(environment))) {
    return {
      ok: false,
      agentId,
      reason: 'channel_unavailable',
      message: 'Orca environment 选择器格式无效',
    };
  }
  return {
    ok: true,
    agentId,
    agentLabel: candidate.label || agentId,
    host,
    sessionId,
    environment: environment ?? null,
    now: Boolean(candidate.now),
  };
}

/**
 * 从可信本机 profile.json 中按逻辑目标（sceneId > serviceId > defaultAgent）解析唯一权威 Agent 绑定。
 * 绝不从仓库 canvas/ 目录或画布请求载荷读取执行命令、外部地址、凭证或任意 sessionId。
 */
export function resolveAuthoritativeBinding({ profile, projectId, serviceId = null, sceneId = null } = {}) {
  const raw = getRawBindings(profile);
  if (!raw.ok) return raw;
  const bindings = raw.bindings;

  if (profile.id && projectId && profile.id !== projectId) {
    return { ok: false, reason: 'project_mismatch', message: '本机 profile 项目 ID 与当前工作区不一致，已拒绝串单' };
  }
  if (bindings.projectId && projectId && bindings.projectId !== projectId) {
    return { ok: false, reason: 'project_mismatch', message: 'Agent 绑定所属项目与当前工作区不一致，已拒绝串单' };
  }

  let candidate = null;
  if (sceneId && isObject(bindings.scenes) && Object.hasOwn(bindings.scenes, sceneId)) {
    candidate = bindings.scenes[sceneId];
  } else if (serviceId && isObject(bindings.services) && Object.hasOwn(bindings.services, serviceId)) {
    candidate = bindings.services[serviceId];
  } else if (Object.hasOwn(bindings, 'defaultAgent')) {
    candidate = bindings.defaultAgent;
  }

  if (!candidate) {
    return { ok: false, reason: 'unbound', message: '当前项目或服务尚未绑定可唤醒的 Agent' };
  }
  return validateBindingCandidate(candidate);
}

/**
 * 解析多个条目对应的唯一共同绑定目标；若同一批待通知条目跨越多个不同 Agent 或含冲突绑定，拒绝自动猜测。
 */
export function resolveBatchBinding({ profile, projectId, items = [], serviceId = null } = {}) {
  if (!items.length) {
    return { ok: false, reason: 'empty', message: '当前没有可通知的待修改或返修条目' };
  }
  const resolvedList = [];
  for (const item of items) {
    const resolved = resolveAuthoritativeBinding({
      profile,
      projectId,
      serviceId: serviceId ?? item.serviceId ?? null,
      sceneId: item.sceneId ?? null,
    });
    if (!resolved.ok) return resolved;
    resolvedList.push(resolved);
  }
  const first = resolvedList[0];
  for (const entry of resolvedList.slice(1)) {
    if (entry.agentId !== first.agentId || entry.host !== first.host || entry.sessionId !== first.sessionId) {
      return {
        ok: false,
        reason: 'ambiguous',
        message: '待修改条目关联了多个不同的 Agent，请按服务或画板分别通知',
      };
    }
  }
  return first;
}

/**
 * 收集本机 profile.json 中允许代表当前项目调用 MCP 工具的已绑定聊天 Agent 集合。
 */
export function collectBoundAgents({ profile, projectId } = {}) {
  const raw = getRawBindings(profile);
  if (!raw.ok) return { ok: false, reason: raw.reason, message: raw.message, agents: new Map() };
  const bindings = raw.bindings;
  if (profile.id && projectId && profile.id !== projectId) {
    return { ok: false, reason: 'project_mismatch', message: '本机 profile 与当前项目不一致', agents: new Map() };
  }
  if (bindings.projectId && projectId && bindings.projectId !== projectId) {
    return { ok: false, reason: 'project_mismatch', message: 'Agent 绑定所属项目与当前项目不一致', agents: new Map() };
  }

  const candidates = [];
  if (bindings.defaultAgent) candidates.push(bindings.defaultAgent);
  for (const mapName of ['services', 'scenes']) {
    if (isObject(bindings[mapName])) {
      for (const entry of Object.values(bindings[mapName])) {
        candidates.push(entry);
      }
    }
  }

  const agents = new Map();
  for (const entry of candidates) {
    if (Array.isArray(entry) || !isObject(entry)) continue;
    const id = entry.agentId;
    if (typeof id !== 'string' || !VALID_AGENT_ID_RE.test(id)) continue;
    if (entry.kind === 'terminal' || entry.sessionType === 'terminal' || entry.isTerminal === true) {
      agents.set(id, { ok: false, agentId: id, reason: 'terminal_unsupported', message: '终端会话不支持聊天修改单通道' });
      continue;
    }
    if (entry.ambiguous === true) {
      agents.set(id, { ok: false, agentId: id, reason: 'ambiguous', message: '该 Agent 存在歧义绑定' });
      continue;
    }
    if (!agents.has(id)) {
      agents.set(id, {
        ok: true,
        agentId: id,
        agentLabel: entry.label || id,
        host: entry.host ?? entry.channel ?? (entry.sessionId ? 'orca' : 'none'),
        sessionId: entry.sessionId ?? null,
      });
    }
  }
  return { ok: true, agents };
}

function tryParseJson(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    const lines = text.trim().split(/\r?\n/).reverse();
    for (const line of lines) {
      try {
        return JSON.parse(line);
      } catch { /* 尝试下一行 */ }
    }
    return null;
  }
}

function classifyOrcaError(error, { isReplay = false } = {}) {
  const combined = `${error?.message ?? ''}\n${error?.stderr ?? ''}\n${error?.stdout ?? ''}`;
  if (error?.code === 'ENOENT') {
    return {
      ok: false,
      definiteNotSent: true,
      unconfirmed: false,
      reason: 'channel_unavailable',
      message: '未检测到 Orca CLI，本机唤醒通道不可用',
    };
  }
  if (error?.killed || error?.signal === 'SIGTERM' || error?.code === 'ETIMEDOUT') {
    return {
      ok: false,
      definiteNotSent: false,
      unconfirmed: true,
      reason: 'timeout',
      message: '宿主唤醒超时，无法确认消息是否已受理，请先核对状态再重放',
    };
  }
  if (isReplay && /receipt|expired|unknown request|not found/i.test(combined)) {
    return {
      ok: false,
      definiteNotSent: false,
      unconfirmed: true,
      receiptExpired: true,
      reason: 'receipt_expired',
      message: '宿主未保留该 requestId 的重放回执（可能已过期），已拒绝盲发第二条消息',
    };
  }
  if (/terminal/i.test(combined)) {
    return {
      ok: false,
      definiteNotSent: true,
      unconfirmed: false,
      reason: 'terminal_unsupported',
      message: 'Orca 拒绝向终端会话发送聊天唤醒，请绑定 chat 会话',
    };
  }
  if (/not found|closed|offline|no session|unavailable/i.test(combined)) {
    return {
      ok: false,
      definiteNotSent: true,
      unconfirmed: false,
      reason: 'offline',
      message: '绑定的 Orca 会话未打开或不可达，已保留原修改单',
    };
  }
  return {
    ok: false,
    definiteNotSent: true,
    unconfirmed: false,
    reason: 'delivery_rejected',
    message: combined.trim().split('\n')[0] || 'Orca 宿主拒绝了唤醒请求',
  };
}

export function createOrcaHostAdapter({
  execFileImpl = execFileAsync,
  orcaBin = 'orca',
  timeoutMs = 8000,
} = {}) {
  return {
    name: 'orca',
    async inspectSession({ sessionId, environment }) {
      const args = ['agent', 'show', sessionId, '--json'];
      if (environment) args.push('--environment', environment);
      try {
        const { stdout } = await execFileImpl(orcaBin, args, { timeout: timeoutMs });
        const data = tryParseJson(stdout);
        if (!data) {
          return { ok: true, verified: false };
        }
        const kind = data.kind ?? data.type ?? data.agent?.kind ?? data.agent?.type;
        if (kind === 'terminal' || data.isTerminal === true) {
          return {
            ok: false,
            definiteNotSent: true,
            reason: 'terminal_unsupported',
            message: '目标 Orca 会话为终端会话，不支持聊天唤醒',
          };
        }
        if (data.open === false || data.online === false || (Array.isArray(data.panes) && data.panes.length === 0)) {
          return {
            ok: false,
            definiteNotSent: true,
            reason: 'offline',
            message: '目标 Orca 会话当前未打开或已离线',
          };
        }
        return { ok: true, verified: true, data };
      } catch (error) {
        return classifyOrcaError(error);
      }
    },

    async send({ sessionId, text, environment, now = false, retryRequestId = null }) {
      const args = ['agent', 'send', sessionId, text, '--json'];
      if (now) args.push('--now');
      if (environment) args.push('--environment', environment);
      if (retryRequestId) {
        args.push('--retry-request', retryRequestId);
      }
      try {
        const { stdout } = await execFileImpl(orcaBin, args, { timeout: timeoutMs });
        const parsed = tryParseJson(stdout);
        const requestId = parsed?.requestId ?? parsed?.request_id ?? parsed?.id ?? null;
        if (!parsed || typeof requestId !== 'string' || !requestId.trim()) {
          return {
            ok: false,
            definiteNotSent: false,
            unconfirmed: true,
            requestId: null,
            reason: 'receipt_missing',
            message: '宿主已响应但未返回有效 requestId，已进入未确认保护状态',
          };
        }
        return {
          ok: true,
          accepted: parsed.accepted !== false,
          requestId: requestId.trim(),
          raw: parsed,
        };
      } catch (error) {
        return classifyOrcaError(error, { isReplay: Boolean(retryRequestId) });
      }
    },
  };
}

export function canReplayHostDelivery(receipt, { caller, host, sessionId, payloadHash } = {}) {
  if (!receipt || typeof receipt.requestId !== 'string' || !receipt.requestId) return false;
  if (receipt.state === 'receipt_expired') return false;
  return (
    receipt.caller === caller
    && receipt.host === host
    && receipt.sessionId === sessionId
    && receipt.payloadHash === payloadHash
  );
}

async function ensureSafeProfileDeliveryFile(projectDir, profileDir) {
  if (!profileDir) return null;
  const projectReal = await realpath(projectDir);
  const parentDir = path.dirname(profileDir);
  const parentStat = await lstat(parentDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (parentStat?.isSymbolicLink()) {
    throw new Error('本机配置父目录禁止符号链接');
  }
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const profileStat = await lstat(profileDir);
  if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) {
    throw new Error('本机配置目录必须是普通目录');
  }
  const profileReal = await realpath(profileDir);
  if (within(projectReal, profileReal)) {
    throw new Error('本机配置目录不得位于项目仓库内');
  }
  const file = path.join(profileReal, 'change-deliveries.json');
  const fileStat = await lstat(file).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
    throw new Error('宿主投递回执文件必须是普通文件');
  }
  return file;
}

export async function readDeliveryReceipt({ projectDir, profileDir, batchId }) {
  const file = await ensureSafeProfileDeliveryFile(projectDir, profileDir);
  if (!file) return null;
  try {
    const { data } = await read(file);
    return isObject(data?.deliveries) ? (data.deliveries[batchId] ?? null) : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function saveDeliveryReceipt({ projectDir, profileDir, projectId, receipt }) {
  const file = await ensureSafeProfileDeliveryFile(projectDir, profileDir);
  if (!file) return null;
  const mutate = doc => {
    if (doc.projectId && doc.projectId !== projectId) {
      throw new Error('投递回执文件的 projectId 与当前项目不一致');
    }
    doc.projectId = projectId;
    doc.deliveries ??= {};
    doc.deliveries[receipt.batchId] = receipt;
  };
  for (let attempt = 0; attempt < 8; attempt++) {
    let existing = null;
    try {
      existing = await read(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      if (!existing) {
        const fresh = { schema: SCHEMA_VERSION, projectId, deliveries: { [receipt.batchId]: receipt } };
        return await write(file, fresh, { expectedEtag: null });
      }
      return await patch(file, mutate, { expectedEtag: existing.etag });
    } catch (error) {
      if (error instanceof StoreError && error.code === 'ETAG_CONFLICT' && attempt < 7) continue;
      throw error;
    }
  }
  throw new Error('保存宿主投递回执冲突重试耗尽');
}
