// @ts-check
/**
 * 本地 HTML Frame 与 Figma 导入路由处理器工厂（供 `server-project-routes.mjs` 按注册表 1-to-1 绑定）。
 */

import { stat } from 'node:fs/promises';
import path from 'node:path';
import { read as readSchemaDoc } from '@miyoo/schema';
import { ignoreExpectedError } from '@miyoo/schema/errors';
import { defaultCommitProjectDocs } from '../figma/figma-import-commit.mjs';
import { handleFigmaApiRequest } from '../figma/figma-import-service.mjs';
import { handleFramesApiRequest } from './frames-api-handler.mjs';

/**
 * @typedef {import('../project-routes-registry.mjs').ProjectRouteContext} ProjectRouteContext
 * @typedef {import('../project-routes-registry.mjs').ProjectRouteHandler} ProjectRouteHandler
 */

/**
 * 统一接入 Figma HTTP API、SSE 进度广播与内部受控写盘通知（避免触发外部布局冲突告警）。
 * @param {ProjectRouteContext} ctx
 */
async function dispatchFigmaApiRoute(ctx) {
  const { rt } = ctx;
  const withInternalWrite = rt?.events?.withInternalWrite ?? rt?.events?.stateEngine?.withInternalWrite ?? null;
  const figmaImportOpts = ctx.deps.options?.figmaImportOptions;
  return await handleFigmaApiRequest({
    ...ctx,
    ...(figmaImportOpts?.fetchImpl ? { fetchImpl: figmaImportOpts.fetchImpl } : {}),
    ...(figmaImportOpts?.sleepImpl ? { sleepImpl: figmaImportOpts.sleepImpl } : {}),
    figmaManager: ctx.shared.getFigmaImportManager(),
    notifyProgress: (/** @type {any} */ ev) => rt?.events?.emitFigmaImportProgress?.(ev),
    /** @param {string} descDir @param {any} patchData */
    commitProjectDocs: async (descDir, patchData) => {
      const executeCommit = async () => {
        await defaultCommitProjectDocs(descDir, patchData);
        const canvasPath = path.join(descDir, 'canvas.json');
        const layoutPath = path.join(descDir, 'layout.json');
        const [canvasRes, layoutRes, canvasStat, layoutStat] = await Promise.all([
          readSchemaDoc(canvasPath),
          readSchemaDoc(layoutPath),
          ignoreExpectedError(stat(canvasPath), ['ENOENT', 'ENOTDIR'], null),
          ignoreExpectedError(stat(layoutPath), ['ENOENT', 'ENOTDIR'], null),
        ]);
        rt?.events?.layoutGuard?.recordKnownPatch?.('canvas', canvasRes.etag, canvasRes.data);
        rt?.events?.layoutGuard?.recordKnownPatch?.('layout', layoutRes.etag, layoutRes.data);
        rt?.events?.notifyMutation?.({ doc: 'canvas', etag: canvasRes.etag, stat: canvasStat });
        rt?.events?.notifyMutation?.({ doc: 'layout', etag: layoutRes.etag, stat: layoutStat });
      };
      if (typeof withInternalWrite === 'function') {
        await withInternalWrite(['canvas', 'layout'], executeCommit);
      } else {
        await executeCommit();
      }
    },
  });
}

/**
 * 构建 `frames-api` / `figma-token` / `figma-import` 路由处理器映射表。
 * @returns {Record<string, ProjectRouteHandler>}
 */
export function createFramesFigmaRouteHandlers() {
  return {
    'frames-api': async ctx => {
      if (ctx.deps.network.isPublicReview) {
        return ctx.deps.http.json(ctx.response, 403, {
          ok: false,
          code: 'PUBLIC_ROUTE_FORBIDDEN',
          message: '公网评审模式禁止修改本地 Frame',
        });
      }
      return await handleFramesApiRequest(ctx);
    },
    'figma-token': async ctx => await dispatchFigmaApiRoute(ctx),
    'figma-import': async ctx => await dispatchFigmaApiRoute(ctx),
  };
}
