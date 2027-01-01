// @ts-check
/**
 * 本地 HTML Frame 与 Figma 导入路由处理器工厂（供 `server-project-routes.mjs` 按注册表 1-to-1 绑定）。
 */

import { defaultCommitProjectDocs } from '../figma/figma-import-commit.mjs';
import { handleFigmaApiRequest } from '../figma/figma-import-service.mjs';
import { profileDirFor } from '../../kernel/project-location.mjs';
import { handleFramesApiRequest } from './frames-api-handler.mjs';

/**
 * @typedef {import('../../kernel/project-routes-registry.mjs').ProjectRouteContext} ProjectRouteContext
 * @typedef {import('../../kernel/project-routes-registry.mjs').ProjectRouteHandler} ProjectRouteHandler
 */

/**
 * 统一接入 Figma HTTP API、SSE 进度广播与内部受控写盘通知（避免触发外部布局冲突告警）。
 * @param {ProjectRouteContext} ctx
 */
async function dispatchFigmaApiRoute(ctx) {
  const { rt, meta } = ctx;
  const withInternalWrite = rt?.events?.withInternalWrite ?? rt?.events?.stateEngine?.withInternalWrite ?? null;
  const profileDir = ctx.deps.runtime.resolveEffectiveProfileDir?.(meta) ?? null;
  const figmaImportOpts = ctx.deps.options?.figmaImportOptions;
  return await handleFigmaApiRequest({
    ...ctx,
    projectDir: meta?.projectDir,
    profileDir,
    slug: meta?.slug,
    verifyControlToken: (/** @type {string} */ token) => ctx.deps.security.validControlToken(token, ctx.deps.security.controlToken),
    verifyAgentToken: (/** @type {string} */ token) => rt?.events?.agents?.getByLeaseToken?.(token) ?? null,
    ...(figmaImportOpts?.fetchImpl ? { fetchImpl: figmaImportOpts.fetchImpl } : {}),
    ...(figmaImportOpts?.sleepImpl ? { sleepImpl: figmaImportOpts.sleepImpl } : {}),
    figmaManager: ctx.shared.getFigmaImportManager(),
    notifyProgress: (/** @type {any} */ ev) => rt?.events?.emitFigmaImportProgress?.(ev),
    /** @param {string} descDir @param {Parameters<typeof defaultCommitProjectDocs>[1]} patchOrBuilder @param {Parameters<typeof defaultCommitProjectDocs>[2]} [commitOpts] */
    commitProjectDocs: async (descDir, patchOrBuilder, commitOpts = {}) => {
      return await defaultCommitProjectDocs(descDir, patchOrBuilder, {
        ...commitOpts,
        projectDir: meta?.projectDir ?? commitOpts.projectDir,
        profileDir: profileDir ?? commitOpts.profileDir,
        actorKind: commitOpts.actorKind ?? 'human',
        actorId: commitOpts.actorId ?? 'figma-import',
        withInternalWrite,
        stateEngine: rt?.events?.stateEngine ?? rt?.events ?? null,
        onCommitted: ({ writtenCanvas, writtenLayout, canvasStat, layoutStat, patchData }) => {
          rt?.events?.layoutGuard?.recordKnownCanvas?.(writtenCanvas.data, writtenCanvas.etag);
          rt?.events?.layoutGuard?.recordKnownWrite?.(writtenLayout.etag, writtenLayout.data, writtenCanvas.data);
          rt?.events?.layoutGuard?.recordKnownPatch?.('canvas', writtenCanvas.etag, writtenCanvas.data);
          rt?.events?.layoutGuard?.recordKnownPatch?.('layout', writtenLayout.etag, writtenLayout.data);
          const canvasMut = rt?.events?.notifyMutation?.({
            doc: 'canvas',
            etag: writtenCanvas.etag,
            stat: canvasStat,
            patch: {
              op: 'figma_import',
              boardIds: patchData.createdBoardIds ?? [],
              sectionIds: patchData.createdSceneIds ?? [],
            },
          });
          const layoutMut = rt?.events?.notifyMutation?.({
            doc: 'layout',
            etag: writtenLayout.etag,
            stat: layoutStat,
            patch: { op: 'figma_import', boardIds: patchData.createdBoardIds ?? [] },
          });
          return layoutMut?.rev ?? canvasMut?.rev ?? rt?.events?.getRev?.() ?? null;
        },
      });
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
      const resolvedProfileDir = ctx.deps.runtime.resolveEffectiveProfileDir?.(ctx.meta)
        ?? (ctx.meta?.projectId ? profileDirFor(ctx.meta.projectId, ctx.deps.runtime.capturedMiyooHome) : null);
      return await handleFramesApiRequest({
        ...ctx,
        projectDir: ctx.meta?.projectDir ?? null,
        profileDir: resolvedProfileDir,
        verifyControlToken: (/** @type {string} */ token) => ctx.deps.security.validControlToken(token, ctx.deps.security.controlToken),
        verifyAgentToken: (/** @type {string} */ token) => ctx.rt?.events?.agents?.getByLeaseToken?.(token) ?? null,
      });
    },
    'figma-token': async ctx => await dispatchFigmaApiRoute(ctx),
    'figma-import': async ctx => await dispatchFigmaApiRoute(ctx),
  };
}
