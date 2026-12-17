import { randomUUID } from 'node:crypto';
import {
  normalizeGroupKey,
  upsertAgentSession,
} from './agent-sessions.mjs';
import {
  buildSharedStyleGuidance,
  loadChangeSheet,
  notifyChanges,
} from './changes.mjs';
import { expectedOrcaAgentId } from './host-wakeup.mjs';
import {
  formatSceneChatTitle,
  VALID_ORCA_AGENT_RE,
  VALID_ORCA_EFFORT_RE,
  VALID_ORCA_MODEL_RE,
  VALID_ORCA_OPERATION_RE,
} from './orca-launch.mjs';
import { normalizeOrcaSessionId } from './orca-workspace.mjs';
import { sanitizeDisplayName } from './presence.mjs';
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

function isDeliverableItem(item) {
  if (!item || item.removedFromSource || item.legacyResolved) return false;
  if (item.status === 'verified') return false;
  if (item.status === 'pending') return true;
  if (item.hasUnverifiedFollowUp) return true;
  return (item.revision ?? 1) > (item.deliveredRevision ?? 0);
}

/**
 * 为新建会话首轮 `--prompt` 生成自然中文修改单摘要：
 * - 展开全部条目详情（含用户标注边界说明），既支持自动挂载 MCP 的会话接单回报，
 *   也支持免 MCP 会话直接完成修改并回复；
 * - 绝不包含 batchId、agentId、payloadHash 或 changes.json 文件路径。
 */
export function buildLaunchChangePrompt({ projectName = null, items = [] } = {}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!list.length) return null;
  const sharedGuidances = list
    .filter(item => item.kind === 'style' && (item.scopeMode === 'rule' || item.scopeMode === 'fallback'))
    .map(item => buildSharedStyleGuidance(item))
    .filter(Boolean);
  const directText = formatWakeupBatchMessage({
    projectName,
    frozenItems: list,
    sharedGuidances,
    isReminder: false,
    protocolSent: false,
    connectionMode: 'orca-direct',
  });
  const mcpHint = '若当前会话已挂载 MiYoo MCP 工具（查找 <mcp_servers> 中 miyoo-canvas 开头的服务器名），请调用 miyoo_get_changes / miyoo_ack_changes / miyoo_report_changes 领取并逐项回报进度；若未挂载 MCP，请直接完成上述修改并回复一句做了什么。';
  return directText.replace(/改完回复一句做了什么。$/, mcpHint);
}

function createLaunchedReceiptAdapter({ baseAdapter, launchRes }) {
  const hasRealRequestId = typeof launchRes?.requestId === 'string' && Boolean(launchRes.requestId.trim());
  const receiptId = hasRealRequestId ? launchRes.requestId.trim() : `launch-${randomUUID()}`;
  return {
    name: 'orca',
    async inspectSession() {
      return { ok: true, verified: true };
    },
    async send() {
      return { ok: true, accepted: true, status: 'accepted', requestId: receiptId };
    },
    ...(hasRealRequestId && typeof baseAdapter?.waitForRequest === 'function'
      ? { waitForRequest: (...args) => baseAdapter.waitForRequest(...args) }
      : {}),
    ...(typeof baseAdapter?.readSession === 'function'
      ? { readSession: (...args) => baseAdapter.readSession(...args) }
      : {}),
  };
}

/**
 * 构建画布反向新建 Agent 会话与动态目录查询 HTTP 路由处理器。
 */
export function createAgentLaunchHandlers({
  projectDir,
  profileDir,
  projectId,
  hostAdapter,
  presenceHub = null,
  notifyChangesUpdated = null,
  reloadDoc,
  snapshot,
  listRoutingCandidates,
  broadcastAgents,
  markLaunching,
  assertWriteOrigin,
  readJsonBody,
  SessionApiError,
}) {
  const inflightByClientKey = new Map();
  const completedByClientKey = new Map();

  function pruneDedupCache() {
    const now = Date.now();
    for (const [key, entry] of completedByClientKey.entries()) {
      if (entry.expiresAt <= now) completedByClientKey.delete(key);
    }
  }

  async function handleCatalog(request) {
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
    const result = await hostAdapter.getLaunchCapability({ projectDir, force, prewarm: true });
    return {
      status: 200,
      body: {
        ok: true,
        available: Boolean(result?.available),
        ...(result?.reason ? { reason: result.reason } : {}),
        ...(result?.message ? { message: result.message } : {}),
        agents: Array.isArray(result?.agents) ? result.agents : [],
        defaultAgentId: result?.defaultAgentId ?? null,
      },
    };
  }

  async function handleModels(request) {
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
    const result = await hostAdapter.listAgentModels({ agentId: agent, projectDir, force });
    return {
      status: 200,
      body: {
        ok: Boolean(result?.ok),
        available: result?.available !== false,
        agent: result?.agent ?? agent,
        origin: result?.origin ?? null,
        fetchedAt: result?.fetchedAt ?? null,
        models: Array.isArray(result?.models) ? result.models : [],
        ...(result?.message ? { message: result.message } : {}),
      },
    };
  }

  async function executeLaunch(body) {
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
      ? body.itemIds.filter(id => typeof id === 'string' && id.trim()).slice(0, 100)
      : [];
    const wantsDispatch = Boolean(body?.dispatchChanges) || requestedItemIds.length > 0;

    let targetItems = [];
    let projectName = null;
    if (wantsDispatch) {
      const sheet = await loadChangeSheet({
        projectDir,
        profileDir,
        connectedAgents: listRoutingCandidates(),
        hostAdapter,
        presenceHub,
      }).catch(() => null);
      projectName = sheet?.projectName ?? null;
      const allItems = Array.isArray(sheet?.data?.items) ? sheet.data.items : [];
      if (requestedItemIds.length > 0) {
        const idSet = new Set(requestedItemIds);
        targetItems = allItems.filter(item => idSet.has(item.id) && !item.removedFromSource && item.status !== 'verified');
      } else {
        targetItems = allItems.filter(isDeliverableItem);
      }
    }

    const prompt = targetItems.length > 0
      ? buildLaunchChangePrompt({ projectName, items: targetItems })
      : null;

    const launchRes = await hostAdapter.launchSession({
      projectDir,
      agent,
      model,
      effort,
      prompt,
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
    const effectiveBoardId = boardId || targetItems[0]?.sceneId || null;

    // 写入独立会话登记表 agent-sessions.json（绝不写 profile.json）
    if (profileDir) {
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
          protocolSent: Boolean(prompt),
        },
        bindGroupId: groupId,
      });
      await reloadDoc();
    }

    // 立即登记「启动中/思考中」内存占位并广播，消除 5-10 秒真空期
    markLaunching?.(sessionId, {
      startedAt: Date.now(),
      expiresAt: Date.now() + LAUNCHING_PLACEHOLDER_TTL_MS,
      hasPrompt: Boolean(prompt),
      boardId: effectiveBoardId,
      sceneId: groupId,
      label: initialLabel,
    });

    if (sceneChatTitle && typeof hostAdapter.renameChatSession === 'function') {
      void hostAdapter.renameChatSession({ sessionId, name: sceneChatTitle }).catch(() => {});
    }

    if (presenceHub && effectiveBoardId && prompt) {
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
    if (prompt && targetItems.length > 0) {
      try {
        const freshSheet = await loadChangeSheet({
          projectDir,
          profileDir,
          connectedAgents: listRoutingCandidates(),
          hostAdapter,
          presenceHub,
        });
        const receiptAdapter = createLaunchedReceiptAdapter({ baseAdapter: hostAdapter, launchRes });
        const notifyRes = await notifyChanges({
          projectDir,
          profileDir,
          expectedEtag: freshSheet.etag,
          body: {
            projectId: freshSheet.projectId,
            targetAgentId: agentId,
            itemIds: targetItems.map(item => item.id),
            ...(serviceId ? { serviceId } : {}),
          },
          connectedAgents: listRoutingCandidates(),
          hostAdapter: receiptAdapter,
          presenceHub,
          onMutated: notifyChangesUpdated,
        });
        dispatched = Boolean(notifyRes?.ok);
        notifyChangesUpdated?.();
      } catch (err) {
        dispatchError = err?.message || '修改单批次记录更新失败，会话已收到首条指令';
      }
    }

    const nextSnap = snapshot();
    broadcastAgents?.(nextSnap);
    const createdAgent = nextSnap.agents.find(a => a.agentId === agentId) ?? null;

    return {
      status: 200,
      body: {
        ok: true,
        launched: true,
        dispatched,
        ...(dispatchError ? { dispatchError } : {}),
        agent: createdAgent,
        ...nextSnap,
      },
    };
  }

  async function handleLaunch(request, origin, { verifyPageToken } = {}) {
    if (request.method !== 'POST') {
      return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
    }
    assertWriteOrigin(request, origin, { verifyPageToken });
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

    const promise = executeLaunch(body)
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
