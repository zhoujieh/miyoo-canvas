// @ts-check
import { read } from '@miyoo/schema';
import { createWebProjectImageBoardWarning, hasProxiedWebService } from '@miyoo/schema/canvas-mutations';
import { logMcpStderr } from '../stderr-log.mjs';
import { projectFiles, readOptionalProfile } from './common.mjs';

export { createWebProjectImageBoardWarning, hasProxiedWebService };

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
