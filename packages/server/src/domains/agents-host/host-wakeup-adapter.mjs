// @ts-check
import {
  authorizeOrcaBoundCaller,
  resolveBatchBinding,
  resolveOrcaConnectedTarget,
} from './host-wakeup-bindings.mjs';
import { canReplayHostDelivery } from './host-wakeup-receipts.mjs';
import { expectedOrcaAgentId } from '../kernel/runtime-utils.mjs';

const SUPPORTED_HOSTS = new Set(['orca', 'custom-adapter']);

/**
 * 构造统一的宿主唤醒失败结果对象。
 * @param {string} reason
 * @param {string} message
 * @param {{ definiteNotSent?: boolean, unconfirmed?: boolean, [key: string]: any }} [extra]
 */
export function failResult(reason, message, { definiteNotSent = true, unconfirmed = false, ...extra } = {}) {
  return { ok: false, definiteNotSent, unconfirmed, reason, message, ...extra };
}

/** @type {Readonly<Record<string, any>>} */
export const ORCA_ADAPTER_CAPABILITIES = Object.freeze({
  defaultHost: 'orca',
  /** @param {any} host */
  supportsHost(host) {
    return host === 'orca';
  },
  /** @param {any} agent */
  isWakeableAgent(agent) {
    return Boolean(agent?.sessionId);
  },
  resolveConnectedTarget: resolveOrcaConnectedTarget,
  /** @param {any} params */
  resolveBatchBinding(params) {
    return resolveBatchBinding(params);
  },
  /** @param {any} routing */
  hasTargetAddress(routing) {
    return Boolean(routing?.targetAddress ?? routing?.sessionId);
  },
  /** @param {any} routing */
  getTargetCacheKey(routing) {
    const addr = routing?.targetAddress ?? routing?.sessionId ?? null;
    if (!addr) return null;
    const projectKey = routing?.kind === 'bot' && typeof routing?.projectDir === 'string' && routing.projectDir.trim()
      ? `:${routing.projectDir.trim()}`
      : '';
    return `${addr}:${routing?.environment ?? ''}${projectKey}`;
  },
  /**
   * @param {any} receipt
   * @param {any} routing
   */
  matchesDeliveryReceipt(receipt, routing) {
    const addr = routing?.targetAddress ?? routing?.sessionId ?? null;
    if (!addr) return true;
    if (!receipt) return false;
    return receipt.targetAddress === addr || receipt.sessionId === addr;
  },
  /** @param {any} routing */
  buildReceiptTarget(routing) {
    const isBot = routing.kind === 'bot';
    const addr = routing.targetAddress ?? routing.sessionId ?? null;
    return {
      host: routing.host,
      kind: isBot ? 'bot' : 'session',
      botId: isBot ? (routing.botId ?? null) : null,
      targetAddress: addr,
      sessionId: isBot ? (routing.sessionId ?? null) : (routing.targetAddress ?? routing.sessionId ?? null),
      agentId: routing.agentId,
      environment: routing.environment ?? null,
      now: Boolean(routing.now || routing.mode === 'steer'),
      mode: routing.mode === 'steer' ? 'steer' : 'enqueue',
    };
  },
  /**
   * @param {any} receipt
   * @param {{ caller?: any, routing?: any, payloadHash?: any, textHash?: any }} [ctx]
   */
  canReplayDelivery(receipt, { caller, routing, payloadHash, textHash } = {}) {
    const isBot = routing?.kind === 'bot' || receipt?.kind === 'bot';
    const normalizedReceipt = receipt
      ? {
          ...receipt,
          sessionId: isBot
            ? (receipt.targetAddress ?? receipt.sessionId ?? null)
            : (receipt.sessionId ?? receipt.targetAddress ?? null),
        }
      : receipt;
    return canReplayHostDelivery(normalizedReceipt, /** @type {any} */ ({
      caller,
      host: routing?.host,
      sessionId: routing?.targetAddress ?? routing?.sessionId ?? null,
      environment: routing?.environment ?? null,
      now: Boolean(routing?.now || routing?.mode === 'steer'),
      payloadHash,
      textHash,
    }));
  },
  /** @param {{ batch?: any, receipt?: any }} [ctx] */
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
  /** @param {any} owner */
  extractOwnerAgentIds(owner) {
    const ids = [];
    if (owner?.agentId) ids.push(owner.agentId);
    if (owner?.sessionAgentId) ids.push(owner.sessionAgentId);
    return ids;
  },
  /** @param {{ batch?: any, trustedCaller?: any, batchId?: string | null }} [ctx] */
  canMatchBatchCandidate({ batch, trustedCaller, batchId = null } = {}) {
    if (!batch?.agentId) return false;
    const trustedAgentId = typeof trustedCaller?.agentId === 'string' && trustedCaller.agentId.trim()
      ? trustedCaller.agentId.trim()
      : null;
    const trustedSessionId = typeof trustedCaller?.sessionId === 'string' && trustedCaller.sessionId.trim()
      ? trustedCaller.sessionId.trim()
      : null;
    const isDelegatedCandidate = Boolean(
      typeof batchId === 'string' && batchId.trim()
      && trustedSessionId
      && typeof batch.agentId === 'string' && batch.agentId.startsWith('bot:'),
    );
    if (trustedAgentId && batch.agentId !== trustedAgentId && !isDelegatedCandidate) return false;
    return true;
  },
  /** @param {{ batch?: any, receipt?: any, trustedCaller?: any, delegatedAllowed?: boolean }} [ctx] */
  matchBatchIdentity({ batch, receipt, trustedCaller, delegatedAllowed = false } = {}) {
    if (!batch?.agentId) return null;
    const trustedAgentId = typeof trustedCaller?.agentId === 'string' && trustedCaller.agentId.trim()
      ? trustedCaller.agentId.trim()
      : null;
    const trustedSessionId = typeof trustedCaller?.sessionId === 'string' && trustedCaller.sessionId.trim()
      ? trustedCaller.sessionId.trim()
      : null;
    if (trustedAgentId && batch.agentId === trustedAgentId) {
      const isBotPrincipal = trustedAgentId.startsWith('bot:');
      if (!isBotPrincipal && receipt?.sessionId && receipt.sessionId !== trustedSessionId) return null;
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
    if (!trustedAgentId && trustedSessionId && (receipt?.sessionId === trustedSessionId || batch.agentId === trustedSessionId)) {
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
    if (
      delegatedAllowed === true
      && trustedSessionId
      && typeof batch.agentId === 'string' && batch.agentId.startsWith('bot:')
      && (!batch.executorSessionId || batch.executorSessionId === trustedSessionId)
      && (!receipt?.executorSessionId || receipt.executorSessionId === trustedSessionId)
    ) {
      return {
        ok: true,
        agentId: batch.agentId,
        agentLabel: batch.agentLabel || batch.agentId,
        host: 'orca',
        targetAddress: trustedSessionId,
        sessionId: trustedSessionId,
        environment: 'local',
        now: false,
        delegated: true,
        executorSessionId: trustedSessionId,
      };
    }
    return null;
  },
  authorizeCaller: authorizeOrcaBoundCaller,
});

/**
 * 规整并补全宿主唤醒适配器能力接口（缺省回退 Orca 默认实现）。
 * @param {any} hostAdapter
 */
export function resolveHostAdapter(hostAdapter) {
  const hasInspectTarget = typeof hostAdapter?.inspectTarget === 'function';
  const hasInspectSession = typeof hostAdapter?.inspectSession === 'function';
  const hasSendToTarget = typeof hostAdapter?.sendToTarget === 'function';
  const hasSendToBot = typeof hostAdapter?.sendToBot === 'function';
  const hasListBots = typeof hostAdapter?.listBots === 'function';
  const hasSend = typeof hostAdapter?.send === 'function';
  /** @param {string} name */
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
    /** @param {any} host */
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
    /** @param {any} routing */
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
    /**
     * @param {any} routing
     * @param {{ text?: string, retryRequestId?: string | null, mode?: string, subject?: string, type?: string }} [options]
     */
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
          sessionId: routing.sessionId ?? null,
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
    ...Object.fromEntries(['waitForRequest', 'readSession', 'listSessions', 'listProjectSessions', 'resolveWorktree', 'getLaunchCapability', 'listInstalledAgents', 'listAgentModels', 'launchSession', 'renameChatSession', 'listBots', 'getBotAvatar', 'resolveBotProjectChatSession', 'resolveBotHomeChatSession', 'sendToBot', 'ensureBotTools', 'notifyAcceptance', 'buildCoordinatorHint', 'createCheckpoint', 'rollbackCheckpoint', 'cleanupCheckpoint'].map(fn => [fn, typeof hostAdapter?.[fn] === 'function' ? hostAdapter[fn].bind(hostAdapter) : null])),
  };
}
