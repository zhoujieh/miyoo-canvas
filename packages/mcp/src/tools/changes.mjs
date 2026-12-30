// @ts-check
import { realpath } from 'node:fs/promises';
import { agentAckChanges, agentGetChanges, agentReportChanges } from '@miyoo/server/changes';
import { deriveBatchPresence } from '@miyoo/server/presence';
import { resolveProjectLocation } from '@miyoo/server/project-location';
import { callMcpFastpath } from '../fastpath-client.mjs';
import { logMcpStderr } from '../stderr-log.mjs';
import {
  agentId,
  batchIdSchema,
  changeItemIdSchema,
  resolveEffectiveProfileDir,
  serviceId,
  tool,
} from './common.mjs';
import { autoRefreshNativeBoardsForReport } from './surface-capture-tool.mjs';

export const changeTools = [
  tool('miyoo_get_changes', '读取当前项目已冻结并开始通知给本会话对应绑定 Agent 的修改单批次（绝不读取未送出草稿、preparing 中间态或已废止批次）。请以返回的 batch.items 与 payloadHash 为准，勿依赖唤醒消息中的静态摘要；若条目带有 sharedGuidance，请优先按其改共享源头（若 note 明确要求只改这一个则以 note 为准）。', {
    agentId,
    batchId: batchIdSchema,
    projectId: serviceId,
  }, []),
  tool('miyoo_ack_changes', '由与当前受信任启动上下文一致的绑定 Agent 显式确认已接单开始处理修改单批次（可省略 batchId 与 agentId，自动按当前会话定位待接单批次）；可传入 miyoo_get_changes 返回的 payloadHash 校验批次未被合并或撤回变更（不一致时返回 409 BATCH_PAYLOAD_CHANGED 及最新 items），请以接单返回的 items 为准执行修改；若条目带有 sharedGuidance，请优先按其改共享源头（若 note 明确要求只改这一个则以 note 为准）。', {
    agentId,
    batchId: batchIdSchema,
    projectId: serviceId,
    payloadHash: { type: 'string', minLength: 1, maxLength: 128, description: '可选：取自 miyoo_get_changes 返回的批次 payloadHash，用于在接单前校验批次内容未变更。' },
    note: { type: 'string', maxLength: 500 },
  }, []),
  tool('miyoo_report_changes', '由与当前受信任启动上下文一致的绑定 Agent 按条目修订号逐项回执改完状态（可省略 batchId 与 agentId，自动按当前会话定位已接单批次；最高仅到待验证 done，不可标记 verified）。若返回 nextBatchIds 或 pendingBatchCount > 0，请继续调用 miyoo_get_changes 领取下一批处理。', {
    agentId,
    batchId: batchIdSchema,
    projectId: serviceId,
    results: {
      type: 'array',
      minItems: 1,
      maxItems: 64,
      maxDepth: 4,
      maxBytes: 32768,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'revision'],
        properties: {
          id: changeItemIdSchema,
          revision: { type: 'integer', minimum: 1 },
          summary: { type: 'string', maxLength: 1000 },
        },
      },
    },
  }, ['results']),
];

/** @param {import('../mcp-types.mjs').McpToolContext} ctx */
function createOfflineChangePresenceSync(ctx) {
  return async (/** @type {Record<string, any>} */ info) => {
    const isBotBatch = typeof info.agentId === 'string' && info.agentId.startsWith('bot:');
    const effectiveId = isBotBatch ? info.agentId : (ctx.registeredAgentId ?? info.agentId);
    const isBotIdentity = typeof effectiveId === 'string' && effectiveId.startsWith('bot:');
    const isDelegatedBotPresence = Boolean(isBotBatch && ctx.registeredAgentId && ctx.registeredAgentId !== info.agentId);
    const infoName = typeof info.name === 'string' ? info.name.trim() : '';
    const hasAuthoritativeName = Boolean(infoName && infoName !== effectiveId && (isBotIdentity || infoName !== info.agentId));
    const preferredName = hasAuthoritativeName
      ? infoName
      : (isBotIdentity ? (infoName || effectiveId.slice(0, 40)) : (ctx.getClientDisplayName?.() ?? (infoName || effectiveId.slice(0, 40))));
    const preferredType = isBotIdentity ? (info.agentType ?? ctx.getClientType?.()) : (ctx.getClientType?.() ?? info.agentType);
    const derived = info.derived ?? /** @type {any} */ (deriveBatchPresence)({
      ...info, agentId: effectiveId, name: preferredName, agentType: preferredType,
    });
    if (derived.mode === 'clear') {
      await ctx.enqueuePresence(() => ctx.report({
        agentId: effectiveId,
        ...(isDelegatedBotPresence ? { delegatedBotPresence: true, ...(info.batchId ? { batchId: info.batchId } : {}) } : {}),
      }, true)).catch((/** @type {unknown} */ err) => { logMcpStderr('清理变更光标失败', err); });
    } else if (derived.payload) {
      const payload = {
        ...derived.payload, agentId: effectiveId, name: preferredName,
        ...(preferredType ? { agentType: preferredType } : {}),
        ...(info.batchId && !derived.payload.batchId ? { batchId: info.batchId } : {}),
        ...(isDelegatedBotPresence ? { delegatedBotPresence: true } : {}),
      };
      await ctx.enqueuePresence(() => ctx.report(payload, false)).catch((/** @type {unknown} */ err) => { logMcpStderr('上报变更光标失败', err); });
    }
  };
}

/**
 * Dispatch change-sheet MCP tools (`miyoo_get_changes`, `miyoo_ack_changes`, `miyoo_report_changes`)
 * @param {string} toolName
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx
 */
export async function handleChangeTool(toolName, args, ctx) {
  if (toolName === 'miyoo_get_changes') {
    await ctx.waitForPendingWrite();
    const fp = await callMcpFastpath({
      action: 'get_changes',
      ...(args.agentId !== undefined ? { agentId: args.agentId } : {}),
      ...(args.batchId !== undefined ? { batchId: args.batchId } : {}),
      ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
      ...(ctx.trustedCaller ? { trustedCaller: ctx.trustedCaller } : {}),
    }, ctx);
    if (fp.hit) return fp.data;
    const location = await /** @type {any} */ (resolveProjectLocation)(ctx.project);
    const projectRoot = await realpath(location.root);
    const profileDir = resolveEffectiveProfileDir(projectRoot, ctx.profile, ctx.miyooHomeDir);
    return /** @type {any} */ (agentGetChanges)({
      projectDir: projectRoot,
      profileDir,
      agentId: args.agentId,
      trustedCaller: ctx.trustedCaller,
      projectId: args.projectId,
      batchId: args.batchId,
    });
  }

  const outcome = await ctx.runSerializedWrite(async () => {
    if (toolName === 'miyoo_ack_changes') {
      const fp = await callMcpFastpath({
        action: 'ack_changes',
        ...(args.agentId !== undefined ? { agentId: args.agentId } : {}),
        ...(args.batchId !== undefined ? { batchId: args.batchId } : {}),
        ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
        ...(args.payloadHash !== undefined ? { payloadHash: args.payloadHash } : {}),
        ...(args.note !== undefined ? { note: args.note } : {}),
        ...(ctx.trustedCaller ? { trustedCaller: ctx.trustedCaller } : {}),
      }, ctx);
      if (fp.hit) return { result: fp.data };
    }
    if (toolName === 'miyoo_report_changes') {
      const fp = await callMcpFastpath({
        action: 'report_changes',
        ...(args.agentId !== undefined ? { agentId: args.agentId } : {}),
        ...(args.batchId !== undefined ? { batchId: args.batchId } : {}),
        ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
        results: args.results,
        ...(ctx.trustedCaller ? { trustedCaller: ctx.trustedCaller } : {}),
      }, ctx);
      if (fp.hit) {
        const location = await /** @type {any} */ (resolveProjectLocation)(ctx.project);
        return { projectRoot: await realpath(location.root), result: fp.data };
      }
    }

    const location = await /** @type {any} */ (resolveProjectLocation)(ctx.project);
    const projectRoot = await realpath(location.root);
    const profileDir = resolveEffectiveProfileDir(projectRoot, ctx.profile, ctx.miyooHomeDir);
    const syncPresence = createOfflineChangePresenceSync(ctx);
    if (toolName === 'miyoo_ack_changes') {
      return {
        result: await /** @type {any} */ (agentAckChanges)({
          projectDir: projectRoot,
          profileDir,
          agentId: args.agentId,
          trustedCaller: ctx.trustedCaller,
          projectId: args.projectId,
          batchId: args.batchId,
          payloadHash: args.payloadHash,
          note: args.note,
          onPresence: syncPresence,
        }),
      };
    }
    if (toolName === 'miyoo_report_changes') {
      return {
        projectRoot,
        result: await /** @type {any} */ (agentReportChanges)({
          projectDir: projectRoot,
          profileDir,
          agentId: args.agentId,
          trustedCaller: ctx.trustedCaller,
          projectId: args.projectId,
          batchId: args.batchId,
          results: args.results,
          onPresence: syncPresence,
        }),
      };
    }
    throw new Error('未知工具：' + toolName);
  });

  if (toolName === 'miyoo_report_changes' && outcome.result?.applied?.length) {
    const autoSurfaceRefresh = await autoRefreshNativeBoardsForReport({
      projectRoot: /** @type {string} */ (outcome.projectRoot),
      appliedIds: outcome.result.applied,
      ctx,
    }).catch((/** @type {unknown} */ err) => { logMcpStderr('自动刷新已修改画板表面失败', err); return []; });
    if (autoSurfaceRefresh.length) {
      return { ...outcome.result, autoSurfaceRefresh };
    }
  }
  return outcome.result;
}
