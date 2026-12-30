// @ts-check
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { partitionScopedDiagnostics, patch, read, validate, validateDocumentEnvelope } from '@miyoo/schema';
import { applyUpsertLinkToDraft } from '@miyoo/schema/canvas-mutations';
import { callMcpFastpath } from '../fastpath-client.mjs';
import { logMcpStderr } from '../stderr-log.mjs';
import {
  boardId,
  checkDiagnostics,
  enumeration,
  label,
  projectFiles,
  retryConflict,
  tool,
} from './common.mjs';

/**
 * @param {any} file
 * @param {Record<string, any>} args
 */
async function upsertLinkOffline(file, args) {
  const canvasFile = await file('canvas');
  /** @type {string | undefined} */
  let targetId;
  /** @type {any[]} */
  let warnings = [];

  const result = await retryConflict(async () => {
    const { etag } = await read(canvasFile);
    return patch(canvasFile, async (/** @type {any} */ canvas) => {
      checkDiagnostics(validateDocumentEnvelope('canvas', canvas));
      const linked = applyUpsertLinkToDraft({ draftCanvas: canvas, args });
      targetId = linked.linkId;
      const diagnostics = await validate({ canvas }, { descDir: path.dirname(canvasFile), realpath });
      const { blockingErrors, legacyWarnings } = partitionScopedDiagnostics(diagnostics, {
        targetIds: [linked.linkId],
        canvas,
      });
      checkDiagnostics(blockingErrors);
      warnings = legacyWarnings;
    }, { expectedEtag: etag });
  });

  return {
    link: result.data.links.find((/** @type {any} */ item) => item.id === targetId),
    ...(warnings.length ? { warnings } : {}),
  };
}

export const linkTools = [
  tool('miyoo_upsert_link', '新增或更新画板之间的连线（起点、终点、类型、标签、页面元素锚点）。', {
    linkId: boardId,
    from: boardId,
    to: boardId,
    kind: enumeration('navigate', 'state', 'data', 'event'),
    label,
    anchor: {
      anyOf: [
        {
          type: 'object',
          additionalProperties: false,
          maxDepth: 2,
          maxProperties: 5,
          maxBytes: 2048,
          properties: {
            selector: { type: 'string', minLength: 1, maxLength: 512 },
            text: { type: 'string', minLength: 1, maxLength: 200 },
            route: { type: 'string', minLength: 1, maxLength: 512 },
            side: enumeration('top', 'right', 'bottom', 'left'),
            point: {
              type: 'object',
              additionalProperties: false,
              required: ['x', 'y'],
              maxDepth: 2,
              maxProperties: 2,
              maxBytes: 128,
              properties: {
                x: { type: 'number', minimum: 0, maximum: 1 },
                y: { type: 'number', minimum: 0, maximum: 1 },
              },
            },
          },
        },
        { type: 'null' },
      ],
      description: '源画板内触发该连线的元素锚点（支持 selector、text、point、side、route）；更新时仅合并传入字段，传 null 移除锚点。',
    },
  }, ['from', 'to']),
];

/**
 * Dispatch link-related MCP tools (`miyoo_upsert_link`)
 * @param {string} toolName
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx
 */
export async function handleLinkTool(toolName, args, ctx) {
  if (toolName !== 'miyoo_upsert_link') throw new Error('未知工具：' + toolName);
  const result = await ctx.runSerializedWrite(async () => {
    const fp = await callMcpFastpath({
      action: 'upsert_link',
      ...args,
      ...(ctx.registeredAgentId ? { agentId: ctx.registeredAgentId } : {}),
    }, ctx);
    if (fp.hit) return fp.data;
    const file = await projectFiles(ctx.project);
    return upsertLinkOffline(file, args);
  });
  if (ctx.registeredAgentId) {
    const agentIdValue = ctx.registeredAgentId;
    const boardIds = [...new Set([args.from, args.to].filter(Boolean))];
    if (boardIds.length > 0) {
      void ctx.enqueuePresence(() => ctx.report({
        agentId: agentIdValue,
        name: ctx.getClientDisplayName?.() ?? agentIdValue.slice(0, 40),
        boardIds,
        action: 'editing',
        ttlMs: 30_000,
        mergeTargets: true,
      })).catch((/** @type {unknown} */ err) => { logMcpStderr('上报连线光标失败', err); });
    }
  }
  return result;
}
