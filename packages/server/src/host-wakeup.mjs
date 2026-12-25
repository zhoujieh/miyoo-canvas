import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  authorizeOrcaBoundCaller,
  collectBoundAgents,
  extractOrcaSessionTitle,
  FORBIDDEN_HOST_REQUEST_KEYS,
  ORCA_SESSION_ID_RE,
  resolveAuthoritativeBinding,
  resolveBatchBinding,
  resolveOrcaConnectedTarget,
  sanitizeSessionTitle,
} from './host-wakeup-bindings.mjs';
import {
  canReplayHostDelivery,
  hashDeliveryPayload,
  hashDeliveryText,
  markDeliveryBatchesRead,
  readAllDeliveryReceipts,
  readDeliveryReceipt,
  saveDeliveryReceipt,
} from './host-wakeup-receipts.mjs';
import { createOrcaBotOps } from './host-bots.mjs';
import { createOrcaLaunchOps } from './orca-launch.mjs';
import { createOrcaCliOps, ORCA_AGENT_LIST_CACHE_TTL_MS, ORCA_MAX_CONCURRENT_PROCESSES, tryParseOrcaJson as tryParseJson } from './orca-workspace.mjs';
import { expectedOrcaAgentId, isPlainObject as isObject } from './runtime-utils.mjs';

export {
  collectBoundAgents,
  canReplayHostDelivery,
  expectedOrcaAgentId,
  extractOrcaSessionTitle,
  FORBIDDEN_HOST_REQUEST_KEYS,
  hashDeliveryPayload,
  hashDeliveryText,
  markDeliveryBatchesRead,
  ORCA_SESSION_ID_RE,
  readAllDeliveryReceipts,
  readDeliveryReceipt,
  resolveAuthoritativeBinding,
  resolveBatchBinding,
  sanitizeSessionTitle,
  saveDeliveryReceipt,
};
export { formatWakeupBatchMessage } from './wakeup-message.mjs';

const execFileAsync = promisify(execFile);
const SUPPORTED_HOSTS = new Set(['orca', 'custom-adapter']);

function failResult(reason, message, { definiteNotSent = true, unconfirmed = false, ...extra } = {}) {
  return { ok: false, definiteNotSent, unconfirmed, reason, message, ...extra };
}

export function sanitizeOrcaErrorMessage(text, fallback = '') {
  if (typeof text !== 'string') return fallback;
  const cleaned = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !/^Command failed(?::|\s+with\s+exit\s+code\b)/i.test(line))
    .join(' ')
    .trim();
  return cleaned || fallback;
}

function extractOrcaErrorInfo(error, payload = null) {
  const candidates = [payload, tryParseJson(error?.stdout), tryParseJson(error?.stderr), tryParseJson(error?.message)];
  const parsed = candidates.find(item => isObject(item) && (
    item.ok === false || isObject(item.error) || typeof item.message === 'string' || typeof item.code === 'string'
  )) ?? null;
  const rawCode = parsed?.error?.code ?? parsed?.code ?? null;
  const errorCode = typeof rawCode === 'string' && rawCode.trim() ? rawCode.trim() : null;
  const rawJsonMessage = parsed?.error?.message ?? parsed?.message ?? null;
  const jsonMessage = sanitizeOrcaErrorMessage(typeof rawJsonMessage === 'string' ? rawJsonMessage : '');
  return { parsed, errorCode, jsonMessage };
}

function classifyOrcaError(error, { phase = 'send', isReplay = false, payload = null } = {}) {
  const combined = `${error?.message ?? ''}\n${error?.stderr ?? ''}\n${error?.stdout ?? ''}`;
  const { errorCode, jsonMessage } = extractOrcaErrorInfo(error, payload);
  const searchText = [errorCode, jsonMessage, sanitizeOrcaErrorMessage(combined)].filter(Boolean).join('\n');
  const isTimeout = Boolean(
    error?.killed || error?.signal === 'SIGTERM' || error?.code === 'ETIMEDOUT'
    || errorCode === 'timeout' || errorCode === 'ETIMEDOUT'
  );
  const isTerminal = errorCode === 'terminal_unsupported' || /terminal/i.test(errorCode ?? '') || /terminal/i.test(searchText);
  const isAgentUnknown = errorCode === 'agent_unknown' || /\bno\s+agent\b/i.test(searchText);
  const isOffline = isAgentUnknown
    || ['agent_not_found', 'session_not_found', 'unknown_agent', 'offline'].includes(errorCode)
    || /not found|closed|offline|no session|unavailable/i.test(searchText);
  const offlineMessage = isAgentUnknown
    ? '会话不在或已关闭，请重新选择 Agent'
    : (phase === 'preflight' ? '绑定的 Orca 会话未打开或不可达，消息尚未发出' : '绑定的 Orca 会话未打开或不可达，已保留原修改单');

  if (error?.code === 'ENOENT') return failResult('channel_unavailable', '未检测到 Orca CLI，本机唤醒通道不可用');
  if (phase === 'preflight') {
    if (isTimeout) return failResult('preflight_timeout', '宿主会话预检超时，消息尚未发出，可安全重试');
    if (isTerminal) return failResult('terminal_unsupported', '目标 Orca 会话为终端会话，不支持聊天唤醒');
    if (isOffline) return failResult('offline', offlineMessage);
    return failResult(errorCode || 'preflight_failed', jsonMessage || '宿主会话预检失败，消息尚未发出');
  }
  if (isTimeout) {
    return failResult('timeout', '发送超时，暂无法确认对方是否收到，请先重新确认或放弃重发', { definiteNotSent: false, unconfirmed: true });
  }
  if (isReplay && (errorCode === 'receipt_expired' || /receipt|expired|unknown request|not found/i.test(searchText))) {
    return failResult('receipt_expired', '原消息的确认回执已失效或过期，为避免重复发送已拦截本次重发', {
      definiteNotSent: false, unconfirmed: true, receiptExpired: true,
    });
  }
  if (isTerminal) return failResult('terminal_unsupported', 'Orca 拒绝向终端会话发送聊天唤醒，请绑定 chat 会话');
  if (isOffline) return failResult('offline', offlineMessage);
  if (
    ['invalid_argument', 'invalid_option', 'usage_error', 'bad_request'].includes(errorCode)
    || /usage:|unknown option|missing required|invalid.*(argument|option|id)|refused before any turn/i.test(searchText)
  ) {
    return failResult('delivery_rejected', jsonMessage || 'Orca 宿主参数校验拒绝了唤醒请求');
  }
  return failResult(errorCode || 'delivery_unconfirmed', jsonMessage || '发送过程出现异常，暂无法确认是否已送达', {
    definiteNotSent: false, unconfirmed: true,
  });
}

const ORCA_ADAPTER_CAPABILITIES = Object.freeze({
  defaultHost: 'orca',
  supportsHost(host) {
    return host === 'orca';
  },
  isWakeableAgent(agent) {
    return Boolean(agent?.sessionId);
  },
  resolveConnectedTarget: resolveOrcaConnectedTarget,
  resolveBatchBinding(params) {
    return resolveBatchBinding(params);
  },
  hasTargetAddress(routing) {
    return Boolean(routing?.targetAddress ?? routing?.sessionId);
  },
  getTargetCacheKey(routing) {
    const addr = routing?.targetAddress ?? routing?.sessionId ?? null;
    return addr ? `${addr}:${routing?.environment ?? ''}` : null;
  },
  matchesDeliveryReceipt(receipt, routing) {
    const addr = routing?.targetAddress ?? routing?.sessionId ?? null;
    if (!addr) return true;
    if (!receipt) return false;
    return receipt.targetAddress === addr || receipt.sessionId === addr;
  },
  buildReceiptTarget(routing) {
    const isBot = routing.kind === 'bot';
    const addr = routing.targetAddress ?? routing.sessionId ?? null;
    return {
      host: routing.host,
      kind: isBot ? 'bot' : 'session',
      botId: isBot ? (routing.botId ?? null) : null,
      targetAddress: addr,
      sessionId: isBot ? null : (routing.targetAddress ?? routing.sessionId ?? null),
      agentId: routing.agentId,
      environment: routing.environment ?? null,
      now: Boolean(routing.now || routing.mode === 'steer'),
      mode: routing.mode === 'steer' ? 'steer' : 'enqueue',
    };
  },
  canReplayDelivery(receipt, { caller, routing, payloadHash, textHash } = {}) {
    const normalizedReceipt = receipt
      ? { ...receipt, sessionId: receipt.sessionId ?? receipt.targetAddress ?? null }
      : receipt;
    return canReplayHostDelivery(normalizedReceipt, {
      caller,
      host: routing?.host,
      sessionId: routing?.targetAddress ?? routing?.sessionId ?? null,
      environment: routing?.environment ?? null,
      now: Boolean(routing?.now || routing?.mode === 'steer'),
      payloadHash,
      textHash,
    });
  },
  deriveOwnerIdentity({ batch, receipt } = {}) {
    const sessionAgentId = typeof receipt?.sessionId === 'string' && receipt.sessionId.trim()
      ? expectedOrcaAgentId(receipt.sessionId.trim())
      : null;
    const agentId = typeof batch?.agentId === 'string' && batch.agentId.trim()
      ? batch.agentId.trim()
      : sessionAgentId;
    return {
      agentId: agentId || null,
      extraFields: sessionAgentId && sessionAgentId !== agentId ? { sessionAgentId } : null,
    };
  },
  extractOwnerAgentIds(owner) {
    const ids = [];
    if (owner?.agentId) ids.push(owner.agentId);
    if (owner?.sessionAgentId) ids.push(owner.sessionAgentId);
    return ids;
  },
  canMatchBatchCandidate({ batch, trustedCaller } = {}) {
    if (!batch?.agentId) return false;
    const trustedAgentId = typeof trustedCaller?.agentId === 'string' && trustedCaller.agentId.trim()
      ? trustedCaller.agentId.trim()
      : null;
    if (trustedAgentId && batch.agentId !== trustedAgentId) return false;
    return true;
  },
  matchBatchIdentity({ batch, receipt, trustedCaller } = {}) {
    if (!batch?.agentId) return null;
    const trustedAgentId = typeof trustedCaller?.agentId === 'string' && trustedCaller.agentId.trim()
      ? trustedCaller.agentId.trim()
      : null;
    const trustedSessionId = typeof trustedCaller?.sessionId === 'string' && trustedCaller.sessionId.trim()
      ? trustedCaller.sessionId.trim()
      : null;
    if (trustedAgentId) {
      if (batch.agentId !== trustedAgentId) return null;
      if (receipt?.sessionId && receipt.sessionId !== trustedSessionId) return null;
      if (!trustedSessionId && batch.agentId.startsWith('orca-')) return null;
      return {
        ok: true,
        agentId: batch.agentId,
        agentLabel: batch.agentLabel || batch.agentId,
        host: 'orca',
        targetAddress: trustedSessionId ?? receipt?.sessionId ?? null,
        sessionId: trustedSessionId ?? receipt?.sessionId ?? null,
        environment: 'local',
        now: false,
      };
    }
    if (trustedSessionId && (receipt?.sessionId === trustedSessionId || batch.agentId === trustedSessionId)) {
      return {
        ok: true,
        agentId: batch.agentId,
        agentLabel: batch.agentLabel || batch.agentId,
        host: 'orca',
        targetAddress: trustedSessionId,
        sessionId: trustedSessionId,
        environment: 'local',
        now: false,
      };
    }
    return null;
  },
  authorizeCaller: authorizeOrcaBoundCaller,
});

export function createOrcaHostAdapter({
  execFileImpl = execFileAsync,
  orcaBin = 'orca',
  timeoutMs = 8000,
  maxConcurrent = ORCA_MAX_CONCURRENT_PROCESSES,
  listCacheTtlMs = ORCA_AGENT_LIST_CACHE_TTL_MS,
  realpathImpl,
  nowFn,
  botsRoot,
  maxAvatarBytes,
} = {}) {
  const cli = createOrcaCliOps({ execFileImpl, orcaBin, timeoutMs, maxConcurrent, listCacheTtlMs, realpathImpl, nowFn });
  const launchOps = createOrcaLaunchOps({ cli, timeoutMs, nowFn });
  const botOps = createOrcaBotOps({ cli, timeoutMs, ...(botsRoot !== undefined ? { botsRoot } : {}), ...(maxAvatarBytes !== undefined ? { maxAvatarBytes } : {}) });
  const adapter = {
    name: 'orca',
    ...ORCA_ADAPTER_CAPABILITIES,
    ...launchOps,
    ...botOps,
    limiter: cli.limiter,
    listCache: cli.listCache,
    listSessions: cli.listSessions,
    listWorktrees: cli.listWorktrees,
    resolveWorktree: cli.resolveWorktree,
    listProjectSessions: cli.listProjectSessions,
    waitForRequest: cli.waitForRequest,
    readSession: cli.readSession,
    async inspectSession({ sessionId, environment }) {
      const args = ['agent', 'show', sessionId, '--json'];
      if (environment) args.push('--environment', environment);
      try {
        const { stdout } = await cli.runExec(args, { timeout: timeoutMs });
        const data = tryParseJson(stdout);
        if (!data) return { ok: true, verified: false };
        if (data.ok === false) {
          return classifyOrcaError(new Error(data.error?.message ?? data.message ?? 'Orca show returned ok=false'), {
            phase: 'preflight',
            payload: data,
          });
        }
        const payload = isObject(data.result) ? data.result : data;
        const kind = payload.kind ?? payload.type ?? payload.agent?.kind ?? payload.agent?.type;
        if (kind === 'terminal' || payload.isTerminal === true) {
          return { ok: false, definiteNotSent: true, unconfirmed: false, reason: 'terminal_unsupported', message: '目标 Orca 会话为终端会话，不支持聊天唤醒' };
        }
        const places = Array.isArray(payload.places) ? payload.places : (Array.isArray(payload.panes) ? payload.panes : null);
        if (payload.open === false || payload.online === false) {
          return { ok: false, definiteNotSent: true, unconfirmed: false, reason: 'offline', message: '目标 Orca 会话当前未打开或已离线' };
        }
        if (places && places.length > 0 && places.every(place => place?.kind === 'terminal' || place?.isTerminal === true)) {
          return { ok: false, definiteNotSent: true, unconfirmed: false, reason: 'terminal_unsupported', message: '目标 Orca 会话当前活动窗格为终端会话，不支持聊天唤醒' };
        }
        const emptyPlaces = Boolean(places && places.length === 0);
        const mcpMissing = payload.hasMiyooMcp === false || payload.mcpAvailable === false
          || payload.capabilities?.mcp === false;
        const title = extractOrcaSessionTitle(payload, sessionId);
        return {
          ok: true,
          verified: true,
          ...(emptyPlaces ? { emptyPlaces: true } : {}),
          ...(mcpMissing ? { hasMiyooMcp: false, connectionMode: 'orca-direct' } : {}),
          ...(title ? { title } : {}),
          data: payload,
        };
      } catch (error) {
        return classifyOrcaError(error, { phase: 'preflight' });
      }
    },

    async listSessionTitles({ environment, force = false } = {}) {
      const res = await cli.listSessions({ environment, force });
      if (!res.ok) return { ok: false, titles: null };
      const titles = new Map();
      for (const item of res.agents) {
        const rawId = item.orcaSessionId ?? item.sessionId ?? item.id;
        if (typeof rawId !== 'string' || !rawId.trim()) continue;
        const bareId = rawId.startsWith('orca_session_id:') ? rawId.slice('orca_session_id:'.length) : rawId;
        const title = extractOrcaSessionTitle(item, rawId) ?? null;
        titles.set(`orca_session_id:${bareId}`, title);
        titles.set(bareId, title);
      }
      return { ok: true, titles };
    },

    async send({ sessionId, text, environment, now = false, mode = 'enqueue', retryRequestId = null }) {
      const normalizedMode = mode === 'steer' ? 'steer' : 'enqueue';
      const useNow = Boolean(now || normalizedMode === 'steer');
      const args = ['agent', 'send', sessionId, text, '--json'];
      if (useNow) args.push('--now');
      if (environment) args.push('--environment', environment);
      if (retryRequestId) args.push('--retry-request', retryRequestId);
      try {
        const { stdout } = await cli.runExec(args, { timeout: timeoutMs });
        const parsed = tryParseJson(stdout);
        const sendResult = parsed && isObject(parsed.result) ? parsed.result : parsed;
        const rawRequestId = sendResult?.requestId ?? sendResult?.request_id
          ?? sendResult?.receipt?.requestId ?? sendResult?.receipt?.request_id
          ?? sendResult?.mutation?.requestId ?? sendResult?.mutation?.request_id
          ?? (parsed && !isObject(parsed.result) ? parsed.id : sendResult?.id)
          ?? parsed?.receipt?.requestId ?? parsed?.mutation?.requestId ?? parsed?.error?.requestId ?? null;
        const requestId = typeof rawRequestId === 'string' && rawRequestId.trim() ? rawRequestId.trim() : null;
        const rawStatus = sendResult?.status ?? (parsed && !isObject(parsed.result) ? parsed.status : undefined);
        const normalizedStatus = typeof rawStatus === 'string' && rawStatus.trim() ? rawStatus.trim().toLowerCase() : null;
        const statusAccepted = !normalizedStatus || ['accepted', 'queued', 'delivered', 'ok'].includes(normalizedStatus);
        const hostAccepted = Boolean(parsed && parsed.ok !== false && sendResult?.accepted !== false
          && statusAccepted && (sendResult?.accepted === true || (normalizedStatus && statusAccepted)));
        if (parsed && parsed.ok === false) {
          const classified = classifyOrcaError(
            new Error(parsed.error?.message ?? parsed.message ?? 'Orca send returned ok=false'),
            { phase: 'send', isReplay: Boolean(retryRequestId), payload: parsed },
          );
          if (!classified.definiteNotSent && classified.unconfirmed && requestId) {
            return { ...classified, requestId };
          }
          return classified;
        }
        if (parsed && (sendResult?.accepted === false || !statusAccepted)) {
          return {
            ok: false,
            definiteNotSent: false,
            unconfirmed: true,
            requestId,
            ...(normalizedStatus ? { status: normalizedStatus } : {}),
            reason: typeof sendResult?.reason === 'string' && sendResult.reason.trim()
              ? sendResult.reason.trim()
              : (requestId ? 'delivery_unconfirmed' : 'receipt_missing'),
            message: sendResult?.message || (!statusAccepted
              ? `宿主返回未受理状态（${normalizedStatus}），暂未确认开始处理`
              : '对方已收到请求，但暂未确认开始处理'),
          };
        }
        if (!parsed || !requestId) {
          return {
            ok: false,
            definiteNotSent: false,
            unconfirmed: true,
            ...(hostAccepted ? { accepted: true, status: normalizedStatus ?? 'accepted' } : {}),
            requestId: null,
            reason: 'receipt_missing',
            message: '消息已发出，但暂未收到对方的确认回执',
          };
        }
        return {
          ok: true,
          accepted: true,
          status: normalizedStatus ?? 'accepted',
          mode: normalizedMode,
          requestId,
          raw: parsed,
        };
      } catch (error) {
        return classifyOrcaError(error, { phase: 'send', isReplay: Boolean(retryRequestId) });
      }
    },
    inspectTarget(routing) {
      if (routing?.kind === 'bot') {
        return Promise.resolve({ ok: true, verified: false, kind: 'bot' });
      }
      return adapter.inspectSession({
        sessionId: routing?.targetAddress ?? routing?.sessionId,
        environment: routing?.environment,
      });
    },
    sendToTarget(routing, { text, retryRequestId = null, mode = undefined, subject = undefined, type = undefined } = {}) {
      const explicitMode = mode !== undefined ? mode : routing?.mode;
      const effectiveMode = explicitMode === 'steer' ? 'steer' : 'enqueue';
      if (routing?.kind === 'bot') {
        return adapter.sendToBot({
          botId: routing.botId ?? null,
          targetAddress: routing.targetAddress ?? null,
          subject,
          text,
          type,
          mode: effectiveMode,
          retryRequestId,
          environment: routing.environment ?? null,
        });
      }
      return adapter.send({
        sessionId: routing?.targetAddress ?? routing?.sessionId,
        text,
        environment: routing?.environment ?? null,
        now: Boolean(routing?.now || effectiveMode === 'steer'),
        ...(explicitMode !== undefined ? { mode: effectiveMode } : {}),
        retryRequestId,
      });
    },
  };
  return adapter;
}

export const createDefaultHostAdapter = createOrcaHostAdapter;

export function resolveHostAdapter(hostAdapter) {
  const hasInspectTarget = typeof hostAdapter?.inspectTarget === 'function';
  const hasInspectSession = typeof hostAdapter?.inspectSession === 'function';
  const hasSendToTarget = typeof hostAdapter?.sendToTarget === 'function';
  const hasSendToBot = typeof hostAdapter?.sendToBot === 'function';
  const hasListBots = typeof hostAdapter?.listBots === 'function';
  const hasSend = typeof hostAdapter?.send === 'function';
  const cap = name => (
    typeof hostAdapter?.[name] === 'function'
      ? hostAdapter[name].bind(hostAdapter)
      : ORCA_ADAPTER_CAPABILITIES[name]
  );

  return {
    name: hostAdapter?.name ?? null,
    defaultHost: hostAdapter?.defaultHost ?? hostAdapter?.name ?? ORCA_ADAPTER_CAPABILITIES.defaultHost,
    canSend: Boolean(hostAdapter && (hasSendToTarget || hasSend || hasSendToBot)),
    canInspectTarget: Boolean(hostAdapter && (hasInspectTarget || hasInspectSession)),
    canListBots: hasListBots,
    canSendToBot: hasSendToBot,
    canEnsureBotTools: typeof hostAdapter?.ensureBotTools === 'function',
    canNotifyAcceptance: typeof hostAdapter?.notifyAcceptance === 'function',
    canBuildCoordinatorHint: typeof hostAdapter?.buildCoordinatorHint === 'function',
    supportsHost(host) {
      if (typeof hostAdapter?.supportsHost === 'function') {
        return Boolean(hostAdapter.supportsHost(host));
      }
      if (hostAdapter?.defaultHost && host === hostAdapter.defaultHost) return true;
      return SUPPORTED_HOSTS.has(host) && (!hostAdapter?.name || hostAdapter.name === host);
    },
    isWakeableAgent: cap('isWakeableAgent'),
    resolveConnectedTarget: cap('resolveConnectedTarget'),
    resolveBatchBinding: cap('resolveBatchBinding'),
    hasTargetAddress: cap('hasTargetAddress'),
    getTargetCacheKey: cap('getTargetCacheKey'),
    matchesDeliveryReceipt: cap('matchesDeliveryReceipt'),
    buildReceiptTarget: cap('buildReceiptTarget'),
    canReplayDelivery: cap('canReplayDelivery'),
    deriveOwnerIdentity: cap('deriveOwnerIdentity'),
    extractOwnerAgentIds: cap('extractOwnerAgentIds'),
    canMatchBatchCandidate: cap('canMatchBatchCandidate'),
    matchBatchIdentity: cap('matchBatchIdentity'),
    authorizeCaller: cap('authorizeCaller'),
    inspectTarget(routing) {
      if (routing?.kind === 'bot' && !hasInspectTarget) {
        return Promise.resolve({ ok: true, verified: false, kind: 'bot' });
      }
      if (hasInspectTarget) return hostAdapter.inspectTarget(routing);
      if (hasInspectSession) {
        return hostAdapter.inspectSession({
          sessionId: routing?.targetAddress ?? routing?.sessionId,
          environment: routing?.environment,
        });
      }
      return Promise.resolve({ ok: true, verified: false });
    },
    sendToTarget(routing, { text, retryRequestId = null, mode = undefined, subject = undefined, type = undefined } = {}) {
      const explicitMode = mode !== undefined ? mode : routing?.mode;
      const effectiveMode = explicitMode === 'steer' ? 'steer' : 'enqueue';
      if (hasSendToTarget) {
        return hostAdapter.sendToTarget(routing, {
          text,
          retryRequestId,
          ...(explicitMode !== undefined ? { mode: effectiveMode } : {}),
          ...(subject !== undefined ? { subject } : {}),
          ...(type !== undefined ? { type } : {}),
        });
      }
      if (routing?.kind === 'bot') {
        if (!hasSendToBot) {
          return Promise.resolve(failResult('channel_unavailable', '当前宿主适配器不支持向总管投递消息'));
        }
        return hostAdapter.sendToBot({
          botId: routing.botId ?? null,
          targetAddress: routing.targetAddress ?? null,
          subject,
          text,
          type,
          mode: effectiveMode,
          retryRequestId,
          environment: routing.environment ?? null,
        });
      }
      return hostAdapter.send({
        sessionId: routing?.targetAddress ?? routing?.sessionId,
        text,
        environment: routing?.environment ?? null,
        now: Boolean(routing?.now || effectiveMode === 'steer'),
        ...(explicitMode !== undefined ? { mode: effectiveMode } : {}),
        retryRequestId,
      });
    },
    canWaitForRequest: typeof hostAdapter?.waitForRequest === 'function',
    canReadSession: typeof hostAdapter?.readSession === 'function',
    canLaunchSession: typeof hostAdapter?.launchSession === 'function',
    ...Object.fromEntries(['waitForRequest', 'readSession', 'listSessions', 'listProjectSessions', 'resolveWorktree', 'getLaunchCapability', 'listInstalledAgents', 'listAgentModels', 'launchSession', 'renameChatSession', 'listBots', 'getBotAvatar', 'sendToBot', 'ensureBotTools', 'notifyAcceptance', 'buildCoordinatorHint', 'createCheckpoint', 'rollbackCheckpoint', 'cleanupCheckpoint'].map(fn => [fn, typeof hostAdapter?.[fn] === 'function' ? hostAdapter[fn].bind(hostAdapter) : null])),
  };
}
