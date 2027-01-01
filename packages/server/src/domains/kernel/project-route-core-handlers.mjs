// @ts-check
/**
 * 项目内核心路由处理器：文档读写、画布快照、媒体/语音、SSE、静态资源与首页 HTML。
 */

import { isUserRunnableService } from '@miyoo/schema/board-subdomain';
import { handleAssetsRoute, readBoardFrameEtags, serveAsset } from '../storage/assets.mjs';
import { boardSnapshot } from '../proxy-snapshot/board-snapshots.mjs';
import { editDocument } from '../changes/edits.mjs';
import { handleOpenExternal } from './open-external.mjs';
import { announceWrite, validAgentId } from '../collab/presence.mjs';
import { serveProjectIcon } from './project-icon.mjs';
import { frameSources } from '../proxy-snapshot/proxy.mjs';
import { buildAuthStateConnectSrc } from '../proxy-snapshot/proxy-auth-state.mjs';
import { buildCanvasApiResponse, sanitizePublicEditResponseBody } from '../security-public/public-review-guard.mjs';
import { handlePublicSyncAnnotations } from '../security-public/public-sync.mjs';
import { ROUTE_PASS_THROUGH } from './project-routes-registry.mjs';
import { redactOutboundPayload, verifySameOriginAndPageToken } from '../security-public/security-gateway.mjs';
import { shouldIssuePageToken } from '../proxy-snapshot/snapshot-image.mjs';
import { appendOpLog, getLedgerStatusDiagnostics, readOpLogSince } from '../storage/sqlite-ledger.mjs';
import { readJsonBodyLimited as readJsonBody } from './v14-routes.mjs';
import { EFFECTIVE_RUNTIME_VERSION } from './version.mjs';
import { handleVoiceStreamRequest } from '../voice/voice-local-asr.mjs';
import { handleVoicePolishRequest } from '../voice/voice-local-polish.mjs';
import { getServerVoiceRuntimeInfo } from '../voice/voice-summarize.mjs';

/**
 * @typedef {import('./project-routes-registry.mjs').ProjectRouteContext} ProjectRouteContext
 * @typedef {import('./project-routes-registry.mjs').ProjectRouteHandler} ProjectRouteHandler
 */

/**
 * 处理 `PATCH /api/(canvas|layout|annotations)` 及兜底 PATCH 文档写链路。
 * @param {Omit<ProjectRouteContext, 'match'>} ctx
 * @param {string | undefined} name
 */
export async function handleDocumentPatch(ctx, name) {
  const { request, response, meta, rt, origin, publicSession, deps } = ctx;
  const { network, runtime, http, options } = deps;
  const leaseToken = request.headers['x-miyoo-agent-token'];
  const tokenAgent = leaseToken !== undefined ? rt.events.agents.getByLeaseToken(leaseToken) : null;
  if (leaseToken !== undefined && !tokenAgent) {
    return http.json(response, 403, { message: 'Agent 租约令牌缺失或无效' });
  }
  const effectiveProfile = runtime.resolveEffectiveProfileDir(meta);
  const withInternalWrite = rt.events.withInternalWrite ?? rt.events.stateEngine?.withInternalWrite ?? null;
  const { status, body, stat, targets, changesMutated, changesEtag, changesStat, appliedPatch } = await editDocument(request, /** @type {any} */ ({
    projectDir: meta.projectDir,
    profileDir: effectiveProfile,
    descDir: rt.descDir,
    name,
    origin,
    media: rt.media,
    verifyPageToken: rt.verifyPageToken,
    verifyControlToken: (/** @type {string} */ token) => deps.security.validControlToken(token, deps.security.controlToken),
    authedByAgentToken: Boolean(tokenAgent),
    requirePageToken: true,
    isPublicReview: network.isPublicReview,
    publicActor: network.isPublicReview && publicSession ? { viewerAuthorId: publicSession.viewerAuthorId } : null,
    skipChangesSync: network.isPublicReview,
    withInternalWrite,
    maxAnnotationItems: options?.maxAnnotationItems,
    maxAnnotationBytes: options?.maxAnnotationBytes,
  }));
  const headerAgentId = request.headers['x-miyoo-agent'];
  const registeredConflict = !tokenAgent && validAgentId(headerAgentId) && Boolean(rt.events.agents.getRoutingCandidate(headerAgentId));
  const effectiveAgentId = tokenAgent?.agentId ?? (!registeredConflict && validAgentId(headerAgentId) ? headerAgentId : null);
  if (status === 200 && body?.etag) {
    rt.events.layoutGuard.recordKnownPatch(name, body.etag, body.data);
    const mutation = rt.events.notifyMutation({
      doc: name,
      etag: body.etag,
      stat: stat ?? null,
      patch: appliedPatch ?? null,
    });
    if (!network.isPublicReview && effectiveProfile) {
      const actorKind = (tokenAgent || effectiveAgentId || request.headers['x-miyoo-mcp'] !== undefined) ? 'agent' : 'human';
      try {
        appendOpLog(/** @type {any} */ ({
          projectDir: meta.projectDir,
          profileDir: effectiveProfile,
          actorKind,
          actorId: effectiveAgentId ?? 'local-owner',
          rev: mutation?.rev ?? null,
          doc: name,
          opType: typeof appliedPatch?.op === 'string' ? appliedPatch.op : 'patch',
          sceneId: targets?.[0] ?? null,
          command: { doc: name, etag: body.etag, patch: appliedPatch ?? null },
        }));
      } catch { /* op_log 写入异常不阻断主写路径 */ }
    }
  }
  if (targets?.length && effectiveAgentId) {
    let boards = body?.data?.scenes;
    if (name === 'layout') {
      try {
        boards = (await rt.load())?.canvas?.scenes;
      } catch {
        boards = null;
      }
    }
    const boardId = targets.find((/** @type {string} */ id) => boards?.some((/** @type {any} */ board) => board.id === id));
    announceWrite(rt.events.presence, request.headers, boardId, tokenAgent);
    if (boardId) rt.events.agents.recordActivity(effectiveAgentId, { boardId });
  }
  if (changesMutated) {
    if (changesEtag) {
      rt.events.notifyMutation?.({
        doc: 'changes',
        etag: changesEtag,
        stat: changesStat ?? null,
        patch: { op: 'sync-annotations' },
      });
    } else {
      rt.events.notifyChangesUpdated?.({ doc: 'changes' });
    }
  }
  const responseBody = network.isPublicReview && body
    ? sanitizePublicEditResponseBody(body, { knownDirs: [meta.projectDir, effectiveProfile].filter(Boolean) })
    : body;
  return http.json(response, status, responseBody, status === 413 ? { Connection: 'close' } : undefined);
}

/** @param {ProjectRouteContext} ctx */
async function handleCanvasDocGet(ctx) {
  const { rt, meta, publicSession, deps, shared } = ctx;
  const { routing, ...data } = await rt.load();
  await rt.events.layoutGuard.observe(data.etags?.layout ?? null, data.etags?.canvas ?? null);
  let projectIcon = null;
  try {
    projectIcon = await shared.projectIconResolver.resolveMeta({
      projectDir: meta.projectDir,
      slug: meta.slug,
      isPublicReview: deps.network.isPublicReview,
    });
  } catch {
    projectIcon = null;
  }
  const payload = buildCanvasApiResponse({
    data,
    routing,
    meta,
    oversizedServices: rt.events.oversizedServices(),
    maxMediaBytes: rt.media.maxVideoBytes,
    voiceRuntime: getServerVoiceRuntimeInfo(/** @type {any} */ ({
      env: deps.options?.voiceSummarizerOptions?.env ?? process.env,
      miyooHomeDir: deps.options?.voiceSummarizerOptions?.miyooHomeDir ?? deps.runtime.capturedMiyooHome,
      serverMode: deps.network.isPublicReview ? 'public-review' : 'local',
      detectLocalCli: deps.options?.voiceSummarizerOptions?.detectLocalCli,
    })),
    browserStt: deps.services.browserSttManager.getCanvasSummary({ isPublicReview: deps.network.isPublicReview }),
    layoutExternalChange: rt.events.layoutGuard.snapshot(),
    isPublicReview: deps.network.isPublicReview,
    session: publicSession,
    sessionSecret: deps.network.isPublicReview ? deps.cloudConfig.sessionSecret : null,
    projectIcon,
  });
  if (!deps.network.isPublicReview && data?.canvas?.scenes) {
    /** @type {Record<string, unknown>} */ (payload).frameEtags = await readBoardFrameEtags(rt.descDir, data.canvas.scenes);
  }
  return deps.http.json(ctx.response, data.canvas ? 200 : 422, payload);
}

/** @param {ProjectRouteContext} ctx */
async function handleOpLogGet(ctx) {
  const { request, response, meta, rt, origin, rawSearch, deps } = ctx;
  if (deps.network.isPublicReview) {
    return deps.http.json(response, 403, { ok: false, code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止访问本地操作日志' });
  }
  if (request.method !== 'GET') {
    return deps.http.send(response, 405, '请求方法不受支持', { Allow: 'GET' });
  }
  const originErr = verifySameOriginAndPageToken(request, origin, {
    allowFetchSiteNone: true,
    crossSiteMessage: '禁止跨站访问操作日志',
  });
  if (originErr) return deps.http.json(response, originErr.status, originErr.body);
  const query = new URLSearchParams(typeof rawSearch === 'string' && rawSearch.startsWith('?') ? rawSearch.slice(1) : (rawSearch ?? ''));
  const rawSince = Number(query.get('sinceRev') ?? 0);
  const sinceRev = Number.isFinite(rawSince) && rawSince >= 0 ? Math.floor(rawSince) : 0;
  const rawActor = query.get('actorKind');
  const actorKind = rawActor === 'agent' || rawActor === 'human' ? rawActor : null;
  const includeUndone = query.get('includeUndone') !== 'false' && query.get('includeUndone') !== '0';
  const rawLimit = Number(query.get('limit') ?? 100);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 100;
  const effectiveProfile = deps.runtime.resolveEffectiveProfileDir(meta) ?? null;
  const items = readOpLogSince({
    projectDir: meta.projectDir,
    profileDir: effectiveProfile,
    projectId: meta?.projectId ?? null,
    miyooHomeDir: deps.runtime.capturedMiyooHome,
    sinceRev,
    actorKind,
    includeUndone,
    limit,
  });
  return deps.http.json(response, 200, { ok: true, rev: rt?.events?.getRev?.() ?? 0, items });
}

/** @param {ProjectRouteContext} ctx */
async function handleStatusGet(ctx) {
  const { request, response, meta, rt, origin, deps } = ctx;
  if (request.method !== 'GET') return deps.http.send(response, 405, '请求方法不受支持', { Allow: 'GET' });
  const originErr = verifySameOriginAndPageToken(request, origin, {
    allowFetchSiteNone: true,
    crossSiteMessage: '禁止跨站访问状态接口',
  });
  if (originErr) return deps.http.json(response, originErr.status, originErr.body);
  const data = await rt.load().catch((/** @type {any} */ error) => ({
    diagnostics: [{ level: 'error', path: '/', code: 'LOAD_ERROR', message: redactOutboundPayload(error.message) }],
  }));
  const effectiveProfile = deps.runtime.resolveEffectiveProfileDir(meta) ?? null;
  const ledgerDiags = deps.network.isPublicReview ? [] : getLedgerStatusDiagnostics({ projectDir: meta.projectDir, profileDir: effectiveProfile });
  return deps.http.json(response, 200, {
    ok: true, version: EFFECTIVE_RUNTIME_VERSION, pid: process.pid, port: deps.runtime.getServerPort(), origin,
    slug: meta.slug, projectDir: meta.projectDir, profileDir: effectiveProfile, projectId: meta.projectId,
    boardCount: data.canvas?.scenes?.length ?? 0,
    services: (data.routing?.summary?.services ?? []).filter(isUserRunnableService),
    diagnostics: redactOutboundPayload([...(data.diagnostics ?? []), ...ledgerDiags]),
    frameHandshake: deps.services.frames.stats(),
  });
}

/**
 * 构建核心域路由处理器映射表（按声明式注册表 id 索引）
 * @returns {Record<string, ProjectRouteHandler>}
 */
export function createCoreRouteHandlers() {
  return {
    'op-log': handleOpLogGet,
    'sync-annotations': async ctx => {
      const { request, response, meta, rt, deps } = ctx;
      if (!deps.network.isPublicReview) return ROUTE_PASS_THROUGH;
      return await handlePublicSyncAnnotations(request, response, /** @type {any} */ ({
        rt,
        projectDir: meta.projectDir,
        descDir: rt.descDir,
        profileDir: deps.runtime.resolveEffectiveProfileDir(meta),
        maxAnnotationItems: deps.options?.maxAnnotationItems,
        maxAnnotationBytes: deps.options?.maxAnnotationBytes,
        json: deps.http.json,
      }));
    },

    'frame-context': async ctx => {
      const isPublicReview = Boolean(ctx.deps.network.isPublicReview);
      /** @type {Set<string> | null} */
      let allowedServiceIds = null;
      if (isPublicReview && ctx.request.headers['x-miyoo-frame-override']) {
        try {
          const loaded = await ctx.rt.load();
          allowedServiceIds = new Set(
            (loaded?.routing?.summary?.services ?? [])
              .filter(isUserRunnableService)
              .map((/** @type {any} */ svc) => svc.id),
          );
        } catch (error) {
          // 公开服务清单加载失败时 fail-closed（空集合），拒绝任何 serviceId 覆写
          console.error(`[miyoo-frame-context] 读取公网服务白名单失败: ${redactOutboundPayload(/** @type {any} */ (error)?.message ?? String(error))}`);
          allowedServiceIds = new Set();
        }
      }
      return ctx.deps.http.send(
        ctx.response,
        ctx.deps.services.frames.bind(ctx.request, ctx.origin, { isPublicReview, allowedServiceIds }),
      );
    },

    status: handleStatusGet,

    'project-icon': async ctx => await serveProjectIcon(ctx.request, ctx.response, {
      projectDir: ctx.meta.projectDir,
      isPublicReview: ctx.deps.network.isPublicReview,
      resolver: ctx.shared.projectIconResolver,
      send: ctx.deps.http.send,
    }),

    'board-snapshot': async ctx => {
      const { status, body, headers } = await boardSnapshot(
        ctx.request,
        new URL(ctx.request.url, ctx.origin),
        ctx.origin,
        ctx.rt.load,
        ctx.rt.snapshots,
        { slug: ctx.meta.slug, mainCookieMirror: ctx.rt.mainCookieMirror },
      );
      return ctx.deps.http.send(ctx.response, status, body, headers);
    },

    'board-reload-epoch': async ctx => await ctx.rt.reloadEpochs.handleRoute(ctx.request, ctx.response, {
      boardId: ctx.match?.[1] ?? '',
      origin: ctx.origin,
      isPublicReview: ctx.deps.network.isPublicReview,
      verifyPageToken: ctx.rt.verifyPageToken,
      load: ctx.rt.load,
      send: ctx.deps.http.send,
      json: ctx.deps.http.json,
    }),

    'snapshot-image': async ctx => {
      const { status, body, headers } = await ctx.rt.snapshotImages.handle(
        ctx.request,
        ctx.origin,
        ctx.rt.load,
        { slug: ctx.meta.slug, verifyPageToken: ctx.rt.verifyPageToken, response: ctx.response },
      );
      return ctx.deps.http.send(ctx.response, status, body, headers);
    },

    'snapshot-asset': async ctx => {
      const { status, body, headers } = await ctx.rt.snapshotAssets.handle(
        ctx.request,
        ctx.origin,
        ctx.rt.load,
        { slug: ctx.meta.slug, verifyPageToken: ctx.rt.verifyPageToken, response: ctx.response },
      );
      return ctx.deps.http.send(ctx.response, status, body, headers);
    },

    'open-external': async ctx => {
      const verifyControlToken = (/** @type {string} */ t) => ctx.deps.security.validControlToken(t, ctx.deps.security.controlToken);
      const verifyAgentToken = (/** @type {string} */ t) => ctx.rt.events.agents.getByLeaseToken(t);
      const res = await handleOpenExternal(ctx.request, ctx.origin, { basePath: ctx.projectBase, verifyPageToken: ctx.rt.verifyPageToken, verifyControlToken, verifyAgentToken, requirePageToken: true });
      return ctx.deps.http.json(ctx.response, res.status, res.body, 'headers' in res ? res.headers : undefined);
    },

    'annotations-media': async ctx => await ctx.rt.media.handle(ctx.request, ctx.response, ctx.origin, {
      verifyPageToken: ctx.rt.verifyPageToken, requirePageToken: ctx.deps.network.isPublicReview,
    }),

    'voice-summarize': async ctx => await ctx.deps.services.voiceSummarizer.handle(ctx.request, ctx.response, {
      origin: ctx.origin,
      verifyPageToken: ctx.rt.verifyPageToken,
      isPublicReview: ctx.deps.network.isPublicReview,
      selfPort: ctx.deps.runtime.getServerPort(),
    }),

    'voice-stt-browser': async ctx => await ctx.deps.services.browserSttManager.handle(ctx.request, ctx.response, ctx.subpath, {
      origin: ctx.origin,
      verifyPageToken: ctx.rt.verifyPageToken,
      isPublicReview: ctx.deps.network.isPublicReview,
    }),

    'voice-stream': async ctx => {
      if (ctx.deps.network.isPublicReview) {
        return ctx.deps.http.json(ctx.response, 403, { code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止访问本地流式语音接口' });
      }
      return await handleVoiceStreamRequest(ctx.request, ctx.response, {
        origin: ctx.origin,
        subpath: ctx.subpath,
        verifyPageToken: ctx.rt.verifyPageToken,
        isPublicReview: ctx.deps.network.isPublicReview,
        miyooHomeDir: ctx.deps.runtime.capturedMiyooHome,
        service: ctx.shared.getLocalAsrService(),
      });
    },

    'voice-polish': async ctx => {
      if (ctx.deps.network.isPublicReview) {
        return ctx.deps.http.json(ctx.response, 403, { code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止访问本地顺句接口' });
      }
      return await handleVoicePolishRequest(ctx.request, ctx.response, {
        origin: ctx.origin,
        subpath: ctx.subpath,
        verifyPageToken: ctx.rt.verifyPageToken,
        isPublicReview: ctx.deps.network.isPublicReview,
        selfPort: ctx.deps.runtime.getServerPort(),
        manager: ctx.shared.getLocalPolishManager(),
      });
    },

    'assets-api': async ctx => {
      const verifyControlToken = (/** @type {string} */ t) => ctx.deps.security.validControlToken(t, ctx.deps.security.controlToken);
      const verifyAgentToken = (/** @type {string} */ t) => ctx.rt.events.agents.getByLeaseToken(t);
      const hasActiveFigmaImport = () => Boolean(ctx.shared?.getFigmaImportManager?.()?.hasActiveImportForProject?.({ projectDir: ctx.meta.projectDir, descDir: ctx.rt.descDir, slug: ctx.meta.slug }));
      const res = await handleAssetsRoute(ctx.request, ctx.subpath, {
        projectDir: ctx.meta.projectDir, descDir: ctx.rt.descDir, origin: ctx.origin, load: ctx.rt.load, readJson: readJsonBody,
        verifyPageToken: ctx.rt.verifyPageToken, verifyControlToken, verifyAgentToken, requirePageToken: true, hasActiveFigmaImport,
      });
      return ctx.deps.http.json(ctx.response, res.status, res.body, 'headers' in res ? res.headers : undefined);
    },

    'canvas-doc': async ctx => {
      if (ctx.request.method === 'PATCH') return await handleDocumentPatch(ctx, 'canvas');
      if (ctx.request.method !== 'GET') return ROUTE_PASS_THROUGH;
      return await handleCanvasDocGet(ctx);
    },

    'layout-doc': async ctx => {
      if (ctx.request.method === 'PATCH') return await handleDocumentPatch(ctx, 'layout');
      return ROUTE_PASS_THROUGH;
    },

    'annotations-doc': async ctx => {
      if (ctx.request.method === 'PATCH') return await handleDocumentPatch(ctx, 'annotations');
      return ROUTE_PASS_THROUGH;
    },

    'events-sse': ctx => {
      if (ctx.request.method !== 'GET') return ROUTE_PASS_THROUGH;
      if (ctx.releaseSse) ctx.response.once('close', ctx.releaseSse);
      return ctx.rt.events.connect(ctx.response);
    },

    'static-assets': async ctx => {
      if (ctx.request.method !== 'GET' && ctx.request.method !== 'HEAD') return ROUTE_PASS_THROUGH;
      return await serveAsset(ctx.response, ctx.rt.descDir, ctx.subpath.slice(8).split('/'), {
        send: ctx.deps.http.send,
        types: ctx.deps.http.types,
      });
    },

    'project-index': async ctx => {
      if (ctx.request.method !== 'GET') return ROUTE_PASS_THROUGH;
      const { routing, ...data } = await ctx.rt.load();
      const baseSources = await ctx.rt.events.buildFrameSources(routing ? frameSources(data, routing) : "'none'");
      const sources = ctx.boundNetwork.buildFrameSrcCsp(baseSources, ctx.meta.slug);
      const pageToken = shouldIssuePageToken(ctx.request, { isPublicReview: ctx.deps.network.isPublicReview }) ? ctx.rt.issuePageToken() : null;
      return await ctx.deps.http.serveHtml(ctx.response, {
        pageToken,
        sources,
        connectSources: routing ? buildAuthStateConnectSrc(routing, { isPublicReview: ctx.deps.network.isPublicReview }) : null,
      });
    },
  };
}
