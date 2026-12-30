// @ts-check
import path from 'node:path';
import { read, validateDocumentEnvelope } from '@miyoo/schema';
import { buildScopedCanvasStateView } from '@miyoo/schema/canvas-mutations';
import { summarizeIdentities } from '@miyoo/schema/identity-credentials';
import { loadProjectMocks } from '@miyoo/server/mock-engine';
import { callMcpFastpath } from '../fastpath-client.mjs';
import {
  boardId,
  checkDiagnostics,
  enumeration,
  projectFiles,
  readLayout,
  readOptionalProfile,
  tool,
} from './common.mjs';

export const getStateTool = tool(
  'miyoo_get_state',
  '渐进式读取画板项目状态。推荐先传 scope="summary" 获取超轻量场景树、各端画板计数与服务/模拟摘要（< 4KB），再按需传 scope="scene" + sceneId 拉取目标场景内画板与连线；省略 scope 默认返回全量兼容视图并附轻量 summary 摘要。',
  {
    scope: { ...enumeration('summary', 'scene', 'full'), description: '可选读取范围：summary（轻量摘要）、scene（仅目标场景内画板与关联连线）、full（全量视图，默认）。' },
    sceneId: { ...boardId, description: '可选目标场景 ID（scope="scene" 或按场景过滤时使用）。' },
    boardId: { ...boardId, description: '可选目标画板 ID（用于按单板聚焦过滤，或推导其所属场景）。' },
  },
);

/**
 * @param {any} file
 * @param {Record<string, any>} args
 * @param {string | undefined} profileOpt
 * @param {string | undefined} miyooHomeDir
 */
async function readStateFromFiles(file, args, profileOpt, miyooHomeDir) {
  const { scope, sceneId, boardId: targetBoardId } = args ?? {};
  const canvasFile = await file('canvas');
  const [canvas, layout, { profile }, loadedMocks] = await Promise.all([
    read(canvasFile),
    readLayout(await file('layout')),
    readOptionalProfile(file.projectRoot, profileOpt, miyooHomeDir),
    loadProjectMocks(path.dirname(canvasFile)),
  ]);
  checkDiagnostics(validateDocumentEnvelope('canvas', canvas.data));
  checkDiagnostics(validateDocumentEnvelope('layout', layout.data));
  const identitySummaries = summarizeIdentities(canvas.data.identities ?? [], profile?.identities ?? {});

  return buildScopedCanvasStateView({
    canvas: canvas.data,
    layout: layout.data,
    profile,
    mockSummaries: loadedMocks.summaries,
    identitySummaries,
    scope,
    sceneId,
    boardId: targetBoardId,
    fastpath: false,
  });
}

/**
 * 执行 `miyoo_get_state`：在线优先走内存直通 `/api/mcp-fastpath`，离线自动回退文件读取
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx
 */
export async function handleGetState(args, ctx) {
  await ctx.waitForPendingWrite();
  const fp = await callMcpFastpath({
    action: 'get_state',
    ...(args?.scope !== undefined ? { scope: args.scope } : {}),
    ...(args?.sceneId !== undefined ? { sceneId: args.sceneId } : {}),
    ...(args?.boardId !== undefined ? { boardId: args.boardId } : {}),
  }, ctx);
  if (fp.hit) return fp.data;
  const file = await projectFiles(ctx.project);
  return readStateFromFiles(file, args, ctx.profile, ctx.miyooHomeDir);
}
