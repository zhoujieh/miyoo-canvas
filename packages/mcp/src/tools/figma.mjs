// @ts-check
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createFigmaImportManager } from '@miyoo/server/figma-import';
import { resolveProjectLocation } from '@miyoo/server/project-location';
import { callServerHttpFastpath } from '../fastpath-client.mjs';
import { boardId, boolean, enumeration, projectFiles, resolveEffectiveProfileDir, tool } from './common.mjs';

const DEFAULT_POLL_INTERVAL_MS = 400;
const DEFAULT_IMPORT_TIMEOUT_MS = 180_000;
const TOKEN_MISSING_HINT = '请先在 MiYoo Canvas「全局设置 → AI 与语音 → 设计导入（Figma）」填入 Personal Access Token，或设置环境变量 MIYOO_FIGMA_TOKEN';

/** @param {any} err */
function enhanceFigmaError(err) {
  if (err && typeof err === 'object' && err.code === 'FIGMA_TOKEN_MISSING') {
    const wrapped = /** @type {Error & { code?: string }} */ (new Error(`${err.message}。${TOKEN_MISSING_HINT}`));
    wrapped.code = err.code;
    return wrapped;
  }
  return err;
}

/**
 * 解析本次导入的 scope 与目标 IDs（支持整文件、指定 Page 列表或单节点 URL）。
 * @param {any} inspectData
 * @param {Record<string, any>} args
 */
function resolveImportSelection(inspectData, args) {
  const requestedPages = Array.isArray(args.pageIds)
    ? args.pageIds.map((/** @type {any} */ id) => String(id ?? '').trim()).filter(Boolean)
    : [];
  if (requestedPages.length > 0) {
    return { scope: 'pages', pageIds: requestedPages, nodeIds: [] };
  }
  if (inspectData.mode === 'nodes' && Array.isArray(inspectData.targetNodeIds) && inspectData.targetNodeIds.length > 0) {
    return { scope: 'nodes', pageIds: [], nodeIds: inspectData.targetNodeIds };
  }
  const allPageIds = Array.isArray(inspectData.pages)
    ? inspectData.pages.map((/** @type {any} */ p) => String(p?.id ?? '').trim()).filter(Boolean)
    : [];
  if (allPageIds.length === 0) {
    throw new Error('该 Figma 文件下未找到可导入的 Page');
  }
  return { scope: 'pages', pageIds: allPageIds, nodeIds: [] };
}

/**
 * 走在线服务端 HTTP 通道完成预检与导入（自动广播 SSE 进度并热刷新浏览器画布）。
 * @param {Record<string, any>} args
 * @param {Record<string, any>} ctx
 */
async function tryServerFigmaImport(args, ctx) {
  const url = String(args.url ?? '').trim();
  const inspectRes = await callServerHttpFastpath({
    ctx,
    method: 'POST',
    subpath: '/api/figma/inspect',
    body: { url },
    timeoutMs: 30_000,
    errorLabel: 'Figma 预检接口返回',
    forbidOfflineWhenAlive: args.action !== 'inspect',
  });
  if (!inspectRes.hit) return { hit: false };

  const inspectData = inspectRes.data;
  if (args.action === 'inspect') {
    return {
      hit: true,
      data: {
        ok: true,
        action: 'inspect',
        via: 'server',
        mode: inspectData.mode,
        fileKey: inspectData.fileKey,
        fileName: inspectData.fileName,
        targetNodeIds: inspectData.targetNodeIds ?? [],
        pages: inspectData.pages ?? [],
        warning: inspectData.warning ?? null,
      },
    };
  }

  const selection = resolveImportSelection(inspectData, args);
  const startRes = await callServerHttpFastpath({
    ctx,
    method: 'POST',
    subpath: '/api/figma/import',
    body: {
      fileKey: inspectData.fileKey,
      scope: selection.scope,
      ...(selection.scope === 'nodes' ? { nodeIds: selection.nodeIds } : { pageIds: selection.pageIds }),
      targetSceneId: typeof args.targetSceneId === 'string' && args.targetSceneId.trim() ? args.targetSceneId.trim() : null,
      importPrototypeLinks: args.importPrototypeLinks !== false,
    },
    timeoutMs: 30_000,
    errorLabel: 'Figma 导入启动接口返回',
    forbidOfflineWhenAlive: true,
  });
  if (!startRes.hit) return { hit: false };

  const jobId = startRes.data?.jobId;
  if (!jobId) throw new Error('Figma 导入任务启动异常：未返回 jobId');

  const deadline = Date.now() + (ctx.figmaImportTimeoutMs ?? DEFAULT_IMPORT_TIMEOUT_MS);
  const pollMs = ctx.figmaPollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  while (Date.now() < deadline) {
    const pollRes = await callServerHttpFastpath({
      ctx,
      method: 'GET',
      subpath: `/api/figma/import/${encodeURIComponent(jobId)}`,
      timeoutMs: 15_000,
      rethrowNotFound: true,
      errorLabel: 'Figma 导入状态查询返回',
    });
    if (!pollRes.hit) throw new Error('查询 Figma 导入进度时服务端连接中断');
    const snapshot = pollRes.data?.job ?? pollRes.data;
    if (snapshot?.status === 'completed') {
      return {
        hit: true,
        data: {
          ok: true,
          action: 'import',
          via: 'server',
          fileKey: inspectData.fileKey,
          fileName: inspectData.fileName,
          scope: selection.scope,
          createdSceneIds: snapshot.createdSceneIds ?? [],
          createdBoardIds: snapshot.createdBoardIds ?? [],
          totalBoards: (snapshot.createdBoardIds ?? []).length,
          warnings: snapshot.warnings ?? [],
          message: snapshot.message ?? '导入完成',
        },
      };
    }
    if (snapshot?.status === 'failed' || snapshot?.status === 'cancelled') {
      throw new Error(snapshot.error || snapshot.message || (snapshot.status === 'cancelled' ? 'Figma 导入任务已取消' : 'Figma 导入失败'));
    }
    await delay(pollMs);
  }
  throw new Error('Figma 导入等待超时，请稍后调用 miyoo_get_state 确认画布状态');
}

/**
 * 离线直落盘通道：服务端未启动时直接复用确定性编译器落盘到 `<project>/canvas/`。
 * @param {Record<string, any>} args
 * @param {Record<string, any>} ctx
 */
async function runOfflineFigmaImport(args, ctx) {
  const url = String(args.url ?? '').trim();
  const manager = createFigmaImportManager({
    miyooHome: ctx.miyooHomeDir,
    ...(ctx.figmaFetchImpl ? { fetchImpl: ctx.figmaFetchImpl } : {}),
    ...(ctx.figmaSleepImpl ? { sleepImpl: ctx.figmaSleepImpl } : {}),
  });
  const inspectData = await manager.inspect({ url, serverMode: 'local', miyooHome: ctx.miyooHomeDir });
  if (args.action === 'inspect') {
    return {
      ok: true,
      action: 'inspect',
      via: 'local',
      mode: inspectData.mode,
      fileKey: inspectData.fileKey,
      fileName: inspectData.fileName,
      targetNodeIds: inspectData.targetNodeIds ?? [],
      pages: inspectData.pages ?? [],
      warning: inspectData.warning ?? null,
    };
  }
  const selection = resolveImportSelection(inspectData, args);
  return ctx.runSerializedWrite(async () => {
    const file = await projectFiles(ctx.project);
    const descDir = path.dirname(await file('canvas'));
    const location = await resolveProjectLocation(ctx.project).catch(() => ({ root: path.resolve(ctx.project) }));
    const projectDir = location.root;
    const profileDir = resolveEffectiveProfileDir(projectDir, ctx.profile, ctx.miyooHomeDir);
    const started = manager.startImport({
      descDir,
      projectDir,
      profileDir,
      actorKind: 'agent',
      actorId: ctx.registeredAgentId ?? 'mcp-agent',
      fileKey: inspectData.fileKey,
      scope: selection.scope,
      pageIds: selection.pageIds,
      nodeIds: selection.nodeIds,
      targetSceneId: typeof args.targetSceneId === 'string' && args.targetSceneId.trim() ? args.targetSceneId.trim() : null,
      importPrototypeLinks: args.importPrototypeLinks !== false,
      serverMode: 'local',
      miyooHome: ctx.miyooHomeDir,
    });
    const finalJob = await manager.waitForJob(started.jobId);
    if (!finalJob || finalJob.status === 'failed' || finalJob.status === 'cancelled') {
      throw new Error(String(finalJob?.error || finalJob?.message || 'Figma 导入失败'));
    }
    return {
      ok: true,
      action: 'import',
      via: 'local',
      fileKey: inspectData.fileKey,
      fileName: inspectData.fileName,
      scope: selection.scope,
      createdSceneIds: finalJob.createdSceneIds ?? [],
      createdBoardIds: finalJob.createdBoardIds ?? [],
      totalBoards: (finalJob.createdBoardIds ?? []).length,
      warnings: finalJob.warnings ?? [],
      message: finalJob.message ?? '导入完成',
    };
  });
}

export const figmaTools = [
  tool(
    'miyoo_import_figma',
    '直接将 Figma 设计稿链接（整文件、单个 Page、Section 或 Frame，支持 /design/、/file/、/proto/）经 MiYoo 确定性 HTML 编译器高保真导入画布，自动复用本机已配置的 Figma Token（无需外部 Figma MCP）、自动切图并保留 Section 样式、相对坐标与跳转连线。传 action: "inspect" 可先查看文件 Page 目录再按需选择导入。',
    {
      url: { type: 'string', minLength: 10, maxLength: 2048, description: 'Figma 设计稿链接（含或不含 node-id 参数均可）。' },
      action: { ...enumeration('import', 'inspect'), description: '默认 "import" 直接编译导入；传 "inspect" 仅预检返回文件结构与 Page 列表不落盘。' },
      pageIds: {
        type: 'array',
        minItems: 1,
        maxItems: 64,
        items: { type: 'string', minLength: 1, maxLength: 64 },
        description: '可选。整文件链接时指定要导入的 Figma Page ID 列表（如 ["0:1", "9944:134062"]）；省略时带 node-id 按节点导入，无 node-id 默认导入全部 Page。',
      },
      targetSceneId: { ...boardId, description: '可选。导入单节点（Frame/Section）时归入的已有左侧导航场景 ID；省略时自动创建对应场景。' },
      importPrototypeLinks: { ...boolean, description: '默认 true。是否同时导入 Figma 中的简单 1-to-1 原型跳转连线。' },
    },
    ['url'],
  ),
];

/**
 * @param {string} toolName
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext & Record<string, any>} ctx
 */
export async function handleFigmaTool(toolName, args, ctx) {
  if (toolName !== 'miyoo_import_figma') throw new Error('未知工具：' + toolName);
  try {
    const serverAttempt = await tryServerFigmaImport(args, ctx);
    if (serverAttempt.hit) return serverAttempt.data;
    return await runOfflineFigmaImport(args, ctx);
  } catch (err) {
    throw enhanceFigmaError(err);
  }
}
