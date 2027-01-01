// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
import {
  normalizeGroupKey,
  upsertAgentSession,
} from './agent-sessions.mjs';
import {
  buildSharedStyleGuidance,
  loadChangeSheet,
  notifyChanges,
} from '../changes/changes.mjs';
import { expectedOrcaAgentId } from './host-wakeup.mjs';
import {
  formatSceneChatTitle,
  MAX_LAUNCH_PROMPT_CHARS,
  VALID_ORCA_AGENT_RE,
  VALID_ORCA_EFFORT_RE,
  VALID_ORCA_MODEL_RE,
  VALID_ORCA_OPERATION_RE,
} from './orca-launch.mjs';
import { normalizeOrcaSessionId } from './orca-workspace.mjs';
import { sanitizeDisplayName } from '../collab/presence.mjs';
import { formatWakeupBatchMessage } from './wakeup-message.mjs';

const ALLOWED_LAUNCH_FIELDS = new Set([
  'agent',
  'model',
  'effort',
  'groupId',
  'groupTitle',
  'boardId',
  'itemIds',
  'serviceId',
  'dispatchChanges',
  'retryLaunch',
  'clientLaunchId',
]);
const CLIENT_LAUNCH_ID_RE = /^[A-Za-z0-9._:-]{4,128}$/;
const LAUNCH_DEDUP_TTL_MS = 60_000;
const LAUNCHING_PLACEHOLDER_TTL_MS = 45_000;
const DEFAULT_LAUNCH_DISPATCH_RETRY_DELAYS_MS = [500, 1000, 1500];
const NON_RETRYABLE_DISPATCH_REASONS = new Set([
  'terminal_unsupported',
  'channel_unavailable',
  'host_unsupported',
  'binding_missing',
]);

function delay(/** @type {number} */ ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function shouldRetryLaunchDispatch(/** @type {any} */ notifyRes) {
  if (!notifyRes || notifyRes.ok) return false;
  if (notifyRes.deliveryState !== 'failed_not_sent') return false;
  const reason = typeof notifyRes.reason === 'string' ? notifyRes.reason.trim().toLowerCase() : '';
  return !NON_RETRYABLE_DISPATCH_REASONS.has(reason);
}

function isDeliverableItem(/** @type {any} */ item) {
  if (!item || item.removedFromSource || item.legacyResolved) return false;
  if (item.status === 'verified') return false;
  if (item.status === 'pending') return true;
  if (item.hasUnverifiedFollowUp) return true;
  return (item.revision ?? 1) > (item.deliveredRevision ?? 0);
}

/**
 * 按 MAX_LAUNCH_PROMPT_CHARS 预算逐条累加，为新建会话首轮 `--prompt` 生成自然中文修改单摘要：
 * - 超出预算的条目不进入本次 prompt 与冻结批次（留在待发送，绝不静默截断后标成处理中）；
 * - 绝不包含 batchId、agentId、payloadHash 或 changes.json 文件路径。
 */
/** @param {{ projectName?: any, items?: any[], maxChars?: number }} [opts] */
export function buildBudgetedLaunchChangePrompt({
  projectName = null,
  items = [],
  maxChars = MAX_LAUNCH_PROMPT_CHARS,
} = {}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!list.length) return { prompt: null, includedItems: [], omittedItems: [] };
  const budget = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : MAX_LAUNCH_PROMPT_CHARS;
  const mcpHint = '若当前会话已挂载 MiYoo MCP 工具（查找 <mcp_servers> 中 miyoo-canvas 开头的服务器名），请调用 miyoo_get_changes / miyoo_ack_changes / miyoo_report_changes 领取并逐项回报进度；若未挂载 MCP，请直接完成上述修改并回复一句做了什么。';
  const render = (/** @type {any[]} */ subset) => {
    const sharedGuidances = subset
      .filter(item => item.kind === 'style' && (item.scopeMode === 'rule' || item.scopeMode === 'fallback'))
      .map(item => buildSharedStyleGuidance(item))
      .filter(Boolean);
    const directText = formatWakeupBatchMessage({
      projectName,
      frozenItems: /** @type {any} */ (subset),
      sharedGuidances: /** @type {any} */ (sharedGuidances),
      isReminder: false,
      protocolSent: false,
      connectionMode: 'orca-direct',
    });
    return directText.replace(/改完回复一句做了什么。$/, mcpHint);
  };

  /** @type {any[]} */ /** @type {any[]} */
  const includedItems = [];
  /** @type {string | null} */ let prompt = null;
  for (const item of list) {
    const candidateItems = [...includedItems, item];
    const candidatePrompt = render(candidateItems);
    if ([...candidatePrompt].length <= budget) {
      includedItems.push(item);
      prompt = candidatePrompt;
    } else {
      break;
    }
  }
  const omittedItems = list.slice(includedItems.length);
  return { prompt, includedItems, omittedItems };
}

/**
 * 构建画布反向新建 Agent 会话与动态目录查询 HTTP 路由处理器。
 */
/** @param {Record<string, any>} deps */
export function createAgentLaunchHandlers({
  projectDir,
  profileDir,
  projectId,
  hostAdapter,
  directManager = null,
  presenceHub = null,
  notifyChangesUpdated = null,
  refreshFromOrca = null,
  dispatchRetryDelaysMs = DEFAULT_LAUNCH_DISPATCH_RETRY_DELAYS_MS,
  reloadDoc,
  snapshot,
  listRoutingCandidates,
  broadcastAgents,
  markLaunching,
  clearLaunching = null,
  assertWriteOrigin,
  readJsonBody,
  SessionApiError,
}) {
  /** @type {Map<string, any>} */ const inflightByClientKey = new Map();
  /** @type {Promise<any> | null} */
  let inflightCatalog = null;
  const inflightModelsByAgent = new Map();
  const completedByClientKey = new Map();
  const launchedByClientKey = new Map();

  function pruneDedupCache() {
    const now = Date.now();
    for (const [key, entry] of completedByClientKey.entries()) {
      if (entry.expiresAt <= now) completedByClientKey.delete(key);
    }
    for (const [key, entry] of launchedByClientKey.entries()) {
      if (entry.expiresAt <= now) launchedByClientKey.delete(key);
    }
  }

  async function handleCatalog(/** @type {any} */ request) {
    if (request.method !== 'GET') {
      return { status: 405, headers: { Allow: 'GET' }, body: { message: '请求方法不受支持' } };
    }
    if (typeof hostAdapter?.getLaunchCapability !== 'function') {
      return {
        status: 200,
        body: {
          ok: true,
          available: false,
          reason: 'host_unsupported',
          message: '当前宿主环境不支持从画布新建 Agent 会话',
          agents: [],
          defaultAgentId: null,
        },
      };
    }
    const url = new URL(request.url || '/api/agents/orca-catalog', 'http://localhost');
    const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
    const runCatalog = () => hostAdapter.getLaunchCapability({ projectDir, force, prewarm: true });
    let result;
    if (!force && inflightCatalog) {
      result = await inflightCatalog;
    } else {
      const pending = runCatalog();
      if (!force) inflightCatalog = pending;
      try {
        result = await pending;
      } finally {
        if (inflightCatalog === pending) inflightCatalog = null;
      }
    }
    return {
      status: 200,
      body: {
        ok: true,
        available: Boolean(result?.available),
        ...(result?.reason ? { reason: result.reason } : {}),
        ...(result?.message ? { message: result.message } : {}),
        agents: Array.isArray(result?.agents) ? result.agents : [],
        defaultAgentId: result?.defaultAgentId ?? null,
        modelsByAgent: (result?.modelsByAgent && typeof result.modelsByAgent === 'object' && !Array.isArray(result.modelsByAgent))
          ? result.modelsByAgent
          : {},
      },
    };
  }

  async function handleModels(/** @type {any} */ request) {
    if (request.method !== 'GET') {
      return { status: 405, headers: { Allow: 'GET' }, body: { message: '请求方法不受支持' } };
    }
    const url = new URL(request.url || '/api/agents/orca-models', 'http://localhost');
    const agent = (url.searchParams.get('agent') ?? '').trim();
    if (!agent || !VALID_ORCA_AGENT_RE.test(agent)) {
      throw new SessionApiError(422, 'INVALID_AGENT', '请提供有效的 Agent ID');
    }
    if (typeof hostAdapter?.listAgentModels !== 'function') {
      return {
        status: 200,
        body: {
          ok: false,
          available: false,
          agent,
          models: [],
          message: '当前宿主环境不支持查询模型目录',
        },
      };
    }
    const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
    const modelKey = `${projectDir ?? ''}::${agent}`;
    let result;
    if (!force && inflightModelsByAgent.has(modelKey)) {
      result = await inflightModelsByAgent.get(modelKey);
    } else {
      const pending = hostAdapter.listAgentModels({ agentId: agent, projectDir, force });
      if (!force) inflightModelsByAgent.set(modelKey, pending);
      try {
        result = await pending;
      } finally {
        if (inflightModelsByAgent.get(modelKey) === pending) inflightModelsByAgent.delete(modelKey);
      }
    }
    return {
      status: 200,
      body: {
        ok: Boolean(result?.ok),
        available: result?.available !== false,
        unsupported: Boolean(result?.unsupported),
        agent: result?.agent ?? agent,
        origin: result?.origin ?? null,
        fetchedAt: result?.fetchedAt ?? null,
        models: Array.isArray(result?.models) ? result.models : [],
        ...(result?.message ? { message: result.message } : {}),
      },
    };
  }

  /** @param {any} body @param {{ clientLaunchId?: string | null }} [opts] */
  async function executeLaunch(body, { clientLaunchId = null } = {}) {
    if (typeof hostAdapter?.launchSession !== 'function') {
      return {
        status: 422,
        body: {
          ok: false,
          available: false,
          code: 'ORCA_UNAVAILABLE',
          message: '当前宿主环境不支持从画布自动新建会话，请使用复制修改说明',
        },
      };
    }

    const agent = typeof body?.agent === 'string' ? body.agent.trim() : '';
    if (!agent || !VALID_ORCA_AGENT_RE.test(agent)) {
      throw new SessionApiError(422, 'INVALID_AGENT', '请选择有效的 Agent 类型');
    }
    const model = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : null;
    if (model && !VALID_ORCA_MODEL_RE.test(model)) {
      throw new SessionApiError(422, 'INVALID_MODEL', '所选模型 ID 无效');
    }
    const rawEffort = typeof body?.effort === 'string' && body.effort.trim() ? body.effort.trim() : null;
    if (rawEffort && !VALID_ORCA_EFFORT_RE.test(rawEffort)) {
      throw new SessionApiError(422, 'INVALID_EFFORT', '思考深度参数无效');
    }
    const effort = model ? rawEffort : null;

    const retryLaunch = typeof body?.retryLaunch === 'string' && body.retryLaunch.trim()
      ? body.retryLaunch.trim()
      : null;
    if (retryLaunch && !VALID_ORCA_OPERATION_RE.test(retryLaunch)) {
      throw new SessionApiError(422, 'INVALID_RETRY_LAUNCH', '重试操作 ID 无效');
    }

    const rawGroupId = body?.groupId ?? null;
    let groupId = null;
    if (rawGroupId !== null && rawGroupId !== '' && rawGroupId !== ':overview' && rawGroupId !== ':ungrouped') {
      const normalizedKey = normalizeGroupKey(rawGroupId);
      if (!normalizedKey) {
        throw new SessionApiError(422, 'INVALID_GROUP_ID', '场景分组 ID 无效');
      }
      groupId = normalizedKey === ':ungrouped' ? null : normalizedKey;
    }

    const groupTitle = typeof body?.groupTitle === 'string' ? sanitizeDisplayName(body.groupTitle, 60) : null;
    const boardId = typeof body?.boardId === 'string' && body.boardId.trim()
      ? sanitizeDisplayName(body.boardId, 128)
      : null;
    const serviceId = typeof body?.serviceId === 'string' && body.serviceId.trim()
      ? body.serviceId.trim()
      : null;
    const requestedItemIds = Array.isArray(body?.itemIds)
      ? body.itemIds.filter((/** @type {any} */ id) => typeof id === 'string' && id.trim()).slice(0, 100)
      : [];
    const wantsDispatch = Boolean(body?.dispatchChanges) || requestedItemIds.length > 0;

    /** @type {any[]} */ let targetItems = [];
    /** @type {string | null} */ let projectName = null;
    if (wantsDispatch) {
      /** @type {any} */ let sheet = null;
      try {
        sheet = await loadChangeSheet({
          projectDir,
          profileDir,
          connectedAgents: listRoutingCandidates(),
          hostAdapter,
          presenceHub,
        });
      } catch { sheet = null; }
      projectName = sheet?.projectName ?? null;
      const allItems = Array.isArray(sheet?.data?.items) ? sheet.data.items : [];
      if (requestedItemIds.length > 0) {
        const idSet = new Set(requestedItemIds);
        targetItems = allItems.filter((/** @type {any} */ item) => idSet.has(item.id) && !item.removedFromSource && item.status !== 'verified');
      } else {
        targetItems = allItems.filter(isDeliverableItem);
      }
    }

    const {
      includedItems: budgetedItems,
      omittedItems,
    } = targetItems.length > 0
      ? buildBudgetedLaunchChangePrompt({ projectName, items: targetItems })
      : { includedItems: [], omittedItems: [] };
    const willDispatch = wantsDispatch && budgetedItems.length > 0;

    const cachedLaunch = clientLaunchId ? launchedByClientKey.get(clientLaunchId) : null;
    // 无 prompt 创建会话，后续走真实 hostAdapter.send -> 真 requestId -> wait/read/replied 闭环
    const launchRes = cachedLaunch?.launchRes ?? await hostAdapter.launchSession({
      projectDir,
      agent,
      model,
      effort,
      prompt: null,
      retryLaunch,
    });

    if (!launchRes?.ok || !launchRes.sessionId) {
      const unavailable = launchRes?.available === false || launchRes?.code === 'ORCA_UNAVAILABLE';
      return {
        status: unavailable ? 422 : 502,
        body: {
          ok: false,
          available: !unavailable,
          code: launchRes?.code || (unavailable ? 'ORCA_UNAVAILABLE' : 'LAUNCH_FAILED'),
          retryable: Boolean(launchRes?.operationId),
          ...(launchRes?.operationId ? { operationId: launchRes.operationId } : {}),
          message: launchRes?.message || '自动新建 Agent 会话失败',
        },
      };
    }

    if (clientLaunchId && !cachedLaunch) {
      launchedByClientKey.set(clientLaunchId, {
        launchRes,
        expiresAt: Date.now() + LAUNCH_DEDUP_TTL_MS,
      });
    }

    const sessionId = normalizeOrcaSessionId(launchRes.sessionId);
    if (!sessionId) {
      return {
        status: 502,
        body: {
          ok: false,
          available: true,
          code: 'INVALID_SESSION_ID',
          message: '宿主返回的新会话 ID 格式无效',
        },
      };
    }

    const agentId = expectedOrcaAgentId(sessionId);
    const sceneChatTitle = groupId && groupTitle ? formatSceneChatTitle(groupTitle) : null;
    const initialLabel = sceneChatTitle || sanitizeDisplayName(agent, 40) || agent;
    const effectiveBoardId = boardId || budgetedItems[0]?.sceneId || targetItems[0]?.sceneId || null;

    // 写入独立会话登记表 agent-sessions.json（绝不写 profile.json）
    // 若登记失败，仍保留已建会话在内存中并返回 200 + registered: false，防止重试重复建废会话。
    let registered = true;
    let registrationError = null;
    if (profileDir) {
      try {
        await upsertAgentSession({
          projectDir,
          profileDir,
          projectId,
          session: {
            sessionId,
            agentId,
            origin: 'canvas',
            provider: agent,
            model,
            effort,
            label: initialLabel,
            protocolSent: false,
          },
          bindGroupId: groupId,
        });
        await reloadDoc();
      } catch {
        registered = false;
        registrationError = '会话已创建，但写入本机会话登记表失败';
      }
    }

    // 立即登记「启动中/思考中」内存占位并广播，消除 5-10 秒真空期
    markLaunching?.(sessionId, {
      agentId,
      provider: agent,
      model,
      effort,
      startedAt: Date.now(),
      expiresAt: Date.now() + LAUNCHING_PLACEHOLDER_TTL_MS,
      hasPrompt: willDispatch,
      boardId: effectiveBoardId,
      sceneId: groupId,
      label: initialLabel,
    });

    if (sceneChatTitle && typeof hostAdapter.renameChatSession === 'function') {
      void disposeQuietly(() => hostAdapter.renameChatSession({ sessionId, name: sceneChatTitle }));
    }

    if (presenceHub && effectiveBoardId && willDispatch) {
      try {
        presenceHub.upsert({
          agentId,
          name: initialLabel,
          agentType: agent,
          sessionTitle: initialLabel,
          boardId: effectiveBoardId,
          ...(groupId ? { sceneId: groupId } : {}),
          action: 'thinking',
          label: '启动中',
          ttlMs: 30_000,
        });
      } catch { /* 占位光标写入失败不阻断新建会话主流程 */ }
    }

    let dispatched = false;
    let dispatchError = null;
    if (willDispatch) {
      const retryDelays = Array.isArray(dispatchRetryDelaysMs)
        ? dispatchRetryDelaysMs
        : DEFAULT_LAUNCH_DISPATCH_RETRY_DELAYS_MS;
      let lastNotifyRes = null;
      try {
        for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
          if (attempt > 0) {
            await delay(retryDelays[attempt - 1]);
          }
          const freshSheet = await loadChangeSheet({
            projectDir,
            profileDir,
            connectedAgents: listRoutingCandidates(),
            hostAdapter,
            presenceHub,
            ...(directManager ? { directManager } : {}),
          });
          const notifyRes = await notifyChanges({
            projectDir,
            profileDir,
            expectedEtag: freshSheet.etag,
            body: {
              projectId: freshSheet.projectId,
              targetAgentId: agentId,
              itemIds: budgetedItems.map(item => item.id),
              ...(serviceId ? { serviceId } : {}),
            },
            connectedAgents: listRoutingCandidates(),
            hostAdapter,
            presenceHub,
            onMutated: notifyChangesUpdated,
            onDirectSettled: (/** @type {any} */ { sessionId: settledSid } = {}) => clearLaunching?.(settledSid),
            allowSilentResume: false,
            ...(directManager ? { directManager } : {}),
          });
          lastNotifyRes = notifyRes;
          if (notifyRes?.ok) {
            dispatched = true;
            break;
          }
          if (!shouldRetryLaunchDispatch(notifyRes)) {
            break;
          }
        }
        if (!dispatched && lastNotifyRes) {
          dispatchError = lastNotifyRes.message || '修改单发送失败，会话已创建但暂未送达首条修改单';
        }
        notifyChangesUpdated?.();
      } catch (err) {
        dispatchError = /** @type {Error} */ (err)?.message || '修改单发送失败，会话已创建但暂未送达首条修改单';
      }
    }

    const nextSnap = snapshot();
    broadcastAgents?.(nextSnap);
    if (typeof refreshFromOrca === 'function') {
      void disposeQuietly(() => refreshFromOrca({ force: true }));
    }
    const createdAgent = nextSnap.agents.find((/** @type {any} */ a) => a.agentId === agentId) ?? null;

    return {
      status: 200,
      body: {
        ok: true,
        launched: true,
        registered,
        ...(registrationError ? { registrationError } : {}),
        dispatched,
        ...(dispatchError ? { dispatchError } : {}),
        ...(omittedItems.length > 0 ? { omittedItemCount: omittedItems.length } : {}),
        agent: createdAgent,
        ...nextSnap,
      },
    };
  }

  /** @param {any} request @param {string} origin @param {{ verifyPageToken?: any, verifyControlToken?: ((token: string) => boolean) | null, verifyAgentToken?: ((token: string) => unknown) | null }} [opts] */
  async function handleLaunch(request, origin, { verifyPageToken, verifyControlToken = null, verifyAgentToken = null } = {}) {
    if (request.method !== 'POST') {
      return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
    }
    assertWriteOrigin(request, origin, { verifyPageToken, verifyControlToken, verifyAgentToken });
    const body = await readJsonBody(request);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new SessionApiError(422, 'INVALID_BODY', '请求体必须是 JSON 对象');
    }
    const unknownKey = Object.keys(body).find(key => !ALLOWED_LAUNCH_FIELDS.has(key));
    if (unknownKey) {
      throw new SessionApiError(422, 'FORBIDDEN_FIELD', `不支持的新建会话参数：${unknownKey}`);
    }

    const clientLaunchId = typeof body.clientLaunchId === 'string' && body.clientLaunchId.trim()
      ? body.clientLaunchId.trim()
      : null;
    if (clientLaunchId && !CLIENT_LAUNCH_ID_RE.test(clientLaunchId)) {
      throw new SessionApiError(422, 'INVALID_CLIENT_LAUNCH_ID', '幂等标识格式无效');
    }

    pruneDedupCache();
    if (clientLaunchId) {
      const done = completedByClientKey.get(clientLaunchId);
      if (done) return done.response;
      const inflight = inflightByClientKey.get(clientLaunchId);
      if (inflight) return inflight;
    }

    const promise = executeLaunch(body, { clientLaunchId })
      .then(response => {
        if (clientLaunchId && response.status === 200 && response.body?.ok) {
          completedByClientKey.set(clientLaunchId, {
            response,
            expiresAt: Date.now() + LAUNCH_DEDUP_TTL_MS,
          });
        }
        return response;
      })
      .finally(() => {
        if (clientLaunchId) inflightByClientKey.delete(clientLaunchId);
      });

    if (clientLaunchId) inflightByClientKey.set(clientLaunchId, promise);
    return promise;
  }

  return {
    handleCatalog,
    handleModels,
    handleLaunch,
  };
}
