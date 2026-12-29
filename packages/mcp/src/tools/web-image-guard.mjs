// @ts-check
import { read } from '@miyoo/schema';
import { logMcpStderr } from '../stderr-log.mjs';
import { object, projectFiles, readOptionalProfile } from './common.mjs';

/** @param {any} profile */
export function hasProxiedWebService(profile) {
  if (!profile || !Array.isArray(profile.services)) return false;
  return profile.services.some((/** @type {any} */ service) => (
    service && service.proxy !== false && service.upstreamType !== 'static'
  ));
}

/** @param {any} board @param {any} profile @param {string} scenePath */
export function createWebProjectImageBoardWarning(board, profile, scenePath) {
  if (!object(board) || board.source?.kind !== 'image') return null;
  if (!hasProxiedWebService(profile)) return null;
  if (board.status === 'draft' || board.context?.['x-image-role'] === 'design-ref') return null;
  return {
    level: 'warning',
    path: `${scenePath}/source/kind`,
    code: 'WEB_PROJECT_IMAGE_BOARD',
    message: '当前项目已绑定启用代理的 Web 服务，不建议用 kind: "image" 静态截图冒充真实页面；请优先使用真实 URL 路由（接口态走 miyoo_upsert_mock，前端弹窗态走开发态 Query 直达）。若确为设计参考稿，可设置 status: "draft" 或 context["x-image-role"]: "design-ref" 免除提醒。',
  };
}

/** @param {any} fpData @param {any[]} ops @param {import('../mcp-types.mjs').McpToolContext} ctx */
export async function appendFastpathImageBoardWarnings(fpData, ops, ctx) {
  const imageBoardOps = ops.filter(op => {
    const norm = op.tool.startsWith('miyoo_') ? op.tool : `miyoo_${op.tool}`;
    return norm === 'miyoo_upsert_board' && op.args?.source?.kind === 'image';
  });
  if (!imageBoardOps.length) return fpData;
  const file = await projectFiles(ctx.project);
  const { profile } = await readOptionalProfile(file.projectRoot, ctx.profile, ctx.miyooHomeDir);
  if (!hasProxiedWebService(profile)) return fpData;
  const canvasFile = await file('canvas');
  const canvasDoc = await read(canvasFile).then(r => r.data).catch((/** @type {unknown} */ err) => {
    logMcpStderr('读取画布文件检查图片告警失败', err);
    return null;
  });
  const existingWarnings = Array.isArray(fpData?.warnings) ? fpData.warnings : [];
  const extraWarnings = [];
  for (const op of imageBoardOps) {
    const boardId = op.args?.boardId;
    const sceneIdx = Array.isArray(canvasDoc?.scenes)
      ? canvasDoc.scenes.findIndex((/** @type {any} */ s) => s?.id === boardId)
      : -1;
    const mergedBoard = sceneIdx >= 0 ? canvasDoc.scenes[sceneIdx] : op.args;
    const scenePath = sceneIdx >= 0 ? `/canvas.json/scenes/${sceneIdx}` : `/canvas.json/scenes/${boardId ?? '?'}`;
    const warn = createWebProjectImageBoardWarning(mergedBoard, profile, scenePath);
    if (warn && !existingWarnings.some((/** @type {any} */ w) => w?.code === warn.code && w?.path === warn.path)) {
      extraWarnings.push(warn);
    }
  }
  if (!extraWarnings.length) return fpData;
  return { ...fpData, warnings: [...existingWarnings, ...extraWarnings] };
}
