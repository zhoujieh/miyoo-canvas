// @ts-check
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  failResult,
  ORCA_ADAPTER_CAPABILITIES,
  resolveHostAdapter,
} from './host-wakeup-adapter.mjs';
import {
  collectBoundAgents,
  extractOrcaSessionTitle,
  FORBIDDEN_HOST_REQUEST_KEYS,
  ORCA_SESSION_ID_RE,
  sanitizeSessionTitle,
} from './host-wakeup-bindings.mjs';
import {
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
import { expectedOrcaAgentId, isPlainObject as isObject } from '../kernel/runtime-utils.mjs';

export {
  collectBoundAgents,
  expectedOrcaAgentId,
  extractOrcaSessionTitle,
  FORBIDDEN_HOST_REQUEST_KEYS,
  hashDeliveryPayload,
  hashDeliveryText,
  markDeliveryBatchesRead,
  ORCA_SESSION_ID_RE,
  readAllDeliveryReceipts,
  readDeliveryReceipt,
  resolveHostAdapter,
  sanitizeSessionTitle,
  saveDeliveryReceipt,
};

const execFileAsync = promisify(execFile);

export function sanitizeOrcaErrorMessage(/** @type {unknown} */ text, fallback = '') {
  if (typeof text !== 'string') return fallback;
  const cleaned = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !/^Command failed(?::|\s+with\s+exit\s+code\b)/i.test(line))
    .join(' ')
    .trim();
  return cleaned || fallback;
}

function extractOrcaErrorInfo(/** @type {any} */ error, /** @type {any} */ payload = null) {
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

/** @param {any} error @param {{ phase?: string, isReplay?: boolean, payload?: any }} [opts] */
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
    || ['agent_not_found', 'session_not_found', 'unknown_agent', 'offline'].includes(errorCode ?? '')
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
    ['invalid_argument', 'invalid_option', 'usage_error', 'bad_request'].includes(errorCode ?? '')
    || /usage:|unknown option|missing required|invalid.*(argument|option|id)|refused before any turn/i.test(searchText)
  ) {
    return failResult('delivery_rejected', jsonMessage || 'Orca 宿主参数校验拒绝了唤醒请求');
  }
  return failResult(errorCode || 'delivery_unconfirmed', jsonMessage || '发送过程出现异常，暂无法确认是否已送达', {
    definiteNotSent: false, unconfirmed: true,
  });
}

/** @param {any} adapter @param {any} routing */
async function inspectBotTarget(adapter, routing) {
  const directSessionId = typeof routing.sessionId === 'string' && routing.sessionId.trim() ? routing.sessionId.trim() : null;
  let sessionId = directSessionId;
  if (!sessionId) {
    const resolver = typeof adapter.resolveBotProjectChatSession === 'function'
      ? adapter.resolveBotProjectChatSession.bind(adapter)
      : adapter.resolveBotHomeChatSession.bind(adapter);
    const resolved = await resolver({
      botId: routing.botId ?? null,
      targetAddress: routing.targetAddress ?? null,
      environment: routing.environment ?? null,
      projectDir: routing.projectDir ?? null,
      projectName: routing.projectName ?? null,
      preferredSessionIds: routing.preferredSessionIds ?? null,
    });
    if (!resolved?.ok || !resolved.sessionId) {
      return { ok: false, definiteNotSent: resolved?.definiteNotSent !== false, unconfirmed: false, kind: 'bot', reason: resolved?.reason ?? 'bot_chat_not_found', message: resolved?.message ?? '未找到目标总管的可用会话' };
    }
    sessionId = resolved.sessionId;
  }
  const inspected = await adapter.inspectSession({ sessionId, environment: routing?.environment ?? null });
  return { ...inspected, kind: 'bot', sessionId };
}

/** @param {Record<string, any>} [opts] */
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
  /** @type {any} */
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
    async inspectSession(/** @type {{ sessionId: string, environment?: any }} */ { sessionId, environment }) {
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
        if (places && places.length > 0 && places.every((/** @type {any} */ place) => place?.kind === 'terminal' || place?.isTerminal === true)) {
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

    /** @param {{ environment?: any, force?: boolean }} [opts] */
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

    /** @param {{ sessionId: string, text: string, environment?: any, now?: boolean, mode?: string, retryRequestId?: string | null }} opts */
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
    inspectTarget(/** @type {any} */ routing) {
      if (routing?.kind === 'bot') return inspectBotTarget(adapter, routing);
      return adapter.inspectSession({ sessionId: routing?.targetAddress ?? routing?.sessionId, environment: routing?.environment });
    },
    /** @param {any} routing @param {{ text?: string, retryRequestId?: string | null, mode?: string, subject?: string, type?: string }} [opts] */
    sendToTarget(routing, { text, retryRequestId = null, mode = undefined, subject = undefined, type = undefined } = {}) {
      const explicitMode = mode !== undefined ? mode : routing?.mode;
      const effectiveMode = explicitMode === 'steer' ? 'steer' : 'enqueue';
      if (routing?.kind === 'bot') {
        return adapter.sendToBot({
          botId: routing.botId ?? null, sessionId: routing.sessionId ?? null,
          targetAddress: routing.targetAddress ?? null,
          projectDir: routing.projectDir ?? null,
          projectName: routing.projectName ?? null,
          preferredSessionIds: routing.preferredSessionIds ?? null,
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

