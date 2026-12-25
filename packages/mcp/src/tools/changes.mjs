import { realpath } from 'node:fs/promises';
import { agentAckChanges, agentGetChanges, agentReportChanges } from '@miyoo/server/changes';
import { deriveBatchPresence } from '@miyoo/server/presence';
import { resolveProjectLocation } from '@miyoo/server/project-location';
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

/** Dispatch change-sheet MCP tools (`miyoo_get_changes`, `miyoo_ack_changes`, `miyoo_report_changes`). */
export async function handleChangeTool(toolName, args, ctx) {
  if (toolName === 'miyoo_get_changes') {
    await ctx.waitForPendingWrite();
    const location = await resolveProjectLocation(ctx.project);
    const projectRoot = await realpath(location.root);
    const profileDir = resolveEffectiveProfileDir(projectRoot, ctx.profile, ctx.miyooHomeDir);
    return agentGetChanges({
      projectDir: projectRoot,
      profileDir,
      agentId: args.agentId,
      trustedCaller: ctx.trustedCaller,
      projectId: args.projectId,
      batchId: args.batchId,
    });
  }
  const outcome = await ctx.runSerializedWrite(async () => {
    const location = await resolveProjectLocation(ctx.project);
    const projectRoot = await realpath(location.root);
    const profileDir = resolveEffectiveProfileDir(projectRoot, ctx.profile, ctx.miyooHomeDir);
    const syncPresence = async info => {
      const effectiveId = ctx.registeredAgentId ?? info.agentId;
      const derived = deriveBatchPresence({
        ...info,
        agentId: effectiveId,
        name: ctx.getClientDisplayName?.() ?? info.name ?? effectiveId.slice(0, 40),
        agentType: ctx.getClientType?.() ?? info.agentType,
      });
      if (derived.mode === 'clear') {
        await ctx.enqueuePresence(() => ctx.report({ agentId: effectiveId }, true)).catch(() => {});
      } else if (derived.payload) {
        await ctx.enqueuePresence(() => ctx.report(derived.payload, false)).catch(() => {});
      }
    };
    if (toolName === 'miyoo_ack_changes') {
      return {
        result: await agentAckChanges({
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
        result: await agentReportChanges({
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
      projectRoot: outcome.projectRoot,
      appliedIds: outcome.result.applied,
      ctx,
    }).catch(() => []);
    if (autoSurfaceRefresh.length) {
      return { ...outcome.result, autoSurfaceRefresh };
    }
  }
  return outcome.result;
}
