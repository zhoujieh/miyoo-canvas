// @ts-check
/**
 * Figma 异步导入任务编排器与 HTTP API 处理器：
 * - 导出 `createFigmaImportManager()` 管理异步导入任务、切图下载、HTML 编译与 `canvas.json`/`layout.json` 原子合并；
 * - 导出 `handleFigmaApiRequest(ctx)` 承接 `/api/figma/token`、`/api/figma/inspect`、`/api/figma/import`、`/api/figma/import/:jobId`；
 * - 公网评审模式物理返回 403；本地请求统一经 `verifySameOriginAndPageToken` 校验。
 */

import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { readJsonBody as defaultReadJsonBody } from '../../kernel/runtime-utils.mjs';
import { authorizeLocalProtectedRequest } from '../../security-public/local-trust-auth.mjs';
import { collectFrameExportPlan, deduplicateSvgNodeIds } from './figma-compiler-gates.mjs';
import {
  buildFigmaAssetFilename,
  buildSafeFrameId,
  compileFigmaFrameToHtml,
} from './figma-html-compiler.mjs';
import {
  atomicWriteFile,
  buildCanvasAndLayoutPatch,
  defaultCommitProjectDocs,
  extFromContentType,
  extractImportUnits,
  runWithConcurrency,
} from './figma-import-commit.mjs';
import { assertValidFileKey, createFigmaRestClient, FigmaApiError } from './figma-rest-client.mjs';
import {
  clearFigmaToken,
  FigmaTokenError,
  getFigmaTokenStatus,
  resolveFigmaToken,
  saveFigmaToken,
  verifyFigmaToken,
} from './figma-token-store.mjs';
import { normalizeFigmaNodeId, parseFigmaInput } from './figma-url-clipboard.mjs';

const DEFAULT_JOB_TTL_MS = 10 * 60 * 1000;
const ASSET_DOWNLOAD_CONCURRENCY = 10;

/** @param {AbortSignal | null | undefined} signal */
function createImportAbortError(signal) {
  const msg = signal?.reason instanceof Error
    ? signal.reason.message
    : (typeof signal?.reason === 'string' && signal.reason ? signal.reason : 'Figma 导入任务已取消');
  return Object.assign(new Error(msg), { name: 'AbortError', code: 'FIGMA_IMPORT_ABORTED', status: 499 });
}

/** @param {AbortSignal | null | undefined} signal */
function throwIfAborted(signal) {
  if (signal?.aborted) throw createImportAbortError(signal);
}

/** @param {unknown} rawDir */
function normalizeDirPath(rawDir) {
  if (typeof rawDir !== 'string' || !rawDir.trim()) return null;
  const resolved = path.resolve(rawDir.trim());
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** @param {unknown} descDir @param {unknown} projectDir */
function resolveJobProjectDir(descDir, projectDir) {
  const explicit = normalizeDirPath(projectDir);
  if (explicit) return explicit;
  const normDesc = normalizeDirPath(descDir);
  if (!normDesc) return null;
  return path.basename(normDesc) === 'canvas' ? path.dirname(normDesc) : normDesc;
}

/** @param {unknown} err @param {AbortSignal | null | undefined} signal */
function isImportAbortedError(err, signal) {
  if (signal?.aborted) return true;
  if (!err || typeof err !== 'object') return false;
  const e = /** @type {{ code?: unknown, name?: unknown }} */ (err);
  return e.code === 'FIGMA_IMPORT_ABORTED' || e.name === 'AbortError';
}

/** @param {string[]} createdFiles @param {string[]} createdDirs */
async function cleanupCreatedArtifacts(createdFiles, createdDirs) {
  for (let i = createdFiles.length - 1; i >= 0; i -= 1) {
    try { await unlink(createdFiles[i]); } catch { /* 已不存在时忽略 */ }
  }
  for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
    try { await rmdir(createdDirs[i]); } catch { /* 非空或已删时忽略 */ }
  }
}

/**
 * 编译并原子写入全部选中 Frame 的静态 HTML，返回 `figmaId -> compiled` 映射。
 * @param {{ allFrames: Array<Record<string, unknown>>, plansByFrameId: Map<string, unknown>, assetsByNodeId: Record<string, string>, imageRefPaths: Record<string, string>, descDir: string, fileKey: string, job: { phase: string, completed: number, total: number, message: string, warnings: string[] }, emit: () => void, createdFiles: string[], createdDirs: string[], signal?: AbortSignal | null }} params
 */
async function compileFramesToDisk({ allFrames, plansByFrameId, assetsByNodeId, imageRefPaths, descDir, fileKey, job, emit, createdFiles, createdDirs, signal = null }) {
  throwIfAborted(signal);
  const framesDir = path.join(descDir, 'frames');
  if (!existsSync(framesDir)) {
    await mkdir(framesDir, { recursive: true });
    createdDirs.push(framesDir);
  }
  job.phase = 'compiling_html';
  job.completed = 0;
  job.total = allFrames.length;
  job.message = `正在编译 ${allFrames.length} 个设计稿 Frame…`;
  emit();

  const usedFrameIds = new Set();
  const compiledByFigmaId = new Map();
  /** @type {Set<string>} */
  const nonSystemFonts = new Set();
  for (const frame of allFrames) {
    throwIfAborted(signal);
    const frameId = buildSafeFrameId(fileKey, String(frame.id), usedFrameIds);
    const compiled = compileFigmaFrameToHtml(frame, {
      plan: /** @type {ReturnType<typeof collectFrameExportPlan>} */ (plansByFrameId.get(String(frame.id))),
      assetsByNodeId,
      imageRefPaths,
      title: String(frame.name || 'Figma Frame'),
    });
    for (const font of compiled.nonSystemFonts) nonSystemFonts.add(font);
    throwIfAborted(signal);
    const framePath = path.join(framesDir, `${frameId}.html`);
    const existed = existsSync(framePath);
    await atomicWriteFile(framePath, compiled.html);
    if (!existed) createdFiles.push(framePath);
    compiledByFigmaId.set(String(frame.id), { ...compiled, frameId });
    job.completed += 1;
    emit();
  }
  if (nonSystemFonts.size > 0) {
    job.warnings.push(`设计稿使用了非系统字体（已自动回退系统字体）：${Array.from(nonSystemFonts).join('、')}`);
  }
  return compiledByFigmaId;
}

/**
 * 批量下载并落盘所有 Gate A（SVG）、Gate B（2x PNG）与纯 IMAGE fill 资源。
 * @param {{ client: ReturnType<typeof createFigmaRestClient>, descDir: string, fileKey: string, svgIds: string[], pngIds: string[], imageRefs: string[], job: any, emit: () => void, createdFiles: string[], createdDirs: string[], signal?: AbortSignal | null }} params
 */
async function exportAndDownloadAssets(params) {
  const { client, descDir, fileKey, svgIds, pngIds, imageRefs, job, emit, createdFiles, createdDirs, signal = null } = params;
  throwIfAborted(signal);
  const assetsDir = path.join(descDir, 'assets', 'figma');
  const totalAssets = svgIds.length + pngIds.length + imageRefs.length;

  job.phase = 'exporting_assets';
  job.completed = 0;
  job.total = Math.max(1, totalAssets);
  job.message = totalAssets > 0 ? `正在导出并下载 ${totalAssets} 个切图资源…` : '无需额外切图资源，准备编译…';
  emit();

  /** @type {Record<string, string>} */
  const assetsByNodeId = {};
  /** @type {Record<string, string>} */
  const imageRefPaths = {};
  if (totalAssets === 0) return { assetsByNodeId, imageRefPaths };

  const pendingSvgIds = [];
  for (const id of svgIds) {
    const fn = buildFigmaAssetFilename(fileKey, id, 'svg');
    if (existsSync(path.join(assetsDir, fn))) assetsByNodeId[id] = `../assets/figma/${fn}`;
    else pendingSvgIds.push(id);
  }
  const pendingPngIds = [];
  for (const id of pngIds) {
    const fn = buildFigmaAssetFilename(fileKey, id, 'png');
    if (existsSync(path.join(assetsDir, fn))) assetsByNodeId[id] = `../assets/figma/${fn}`;
    else pendingPngIds.push(id);
  }

  throwIfAborted(signal);
  const [svgUrls, pngUrls, imageFillUrls] = await Promise.all([
    pendingSvgIds.length > 0 ? client.getImageUrls(fileKey, pendingSvgIds, { format: 'svg' }) : Promise.resolve(/** @type {Record<string, string>} */ ({})),
    pendingPngIds.length > 0 ? client.getImageUrls(fileKey, pendingPngIds, { format: 'png', scale: 2 }) : Promise.resolve(/** @type {Record<string, string>} */ ({})),
    imageRefs.length > 0 ? client.getImageFills(fileKey) : Promise.resolve(/** @type {Record<string, string>} */ ({})),
  ]);
  throwIfAborted(signal);

  /** @type {Array<{ kind: 'node' | 'ref', key: string, url: string, fixedExt?: 'svg' | 'png' }>} */
  const tasks = [];
  for (const [nodeId, url] of Object.entries(svgUrls)) tasks.push({ kind: 'node', key: nodeId, url, fixedExt: 'svg' });
  for (const [nodeId, url] of Object.entries(pngUrls)) tasks.push({ kind: 'node', key: nodeId, url, fixedExt: 'png' });
  for (const ref of imageRefs) {
    if (imageFillUrls[ref]) tasks.push({ kind: 'ref', key: ref, url: imageFillUrls[ref] });
  }

  if (tasks.length === 0) return { assetsByNodeId, imageRefPaths };
  throwIfAborted(signal);
  const assetsRoot = path.join(descDir, 'assets');
  const hadAssetsRoot = existsSync(assetsRoot);
  const hadFigmaAssets = existsSync(assetsDir);
  if (!hadFigmaAssets) {
    await mkdir(assetsDir, { recursive: true });
    if (!hadAssetsRoot) createdDirs.push(assetsRoot);
    createdDirs.push(assetsDir);
  }

  await runWithConcurrency(tasks, ASSET_DOWNLOAD_CONCURRENCY, async task => {
    throwIfAborted(signal);
    try {
      const { buffer, contentType } = await client.downloadBinary(task.url, signal ? { signal } : {});
      throwIfAborted(signal);
      const ext = task.fixedExt ?? extFromContentType(contentType);
      const filename = buildFigmaAssetFilename(fileKey, task.key, ext);
      const diskPath = path.join(assetsDir, filename);
      if (!existsSync(diskPath)) {
        await atomicWriteFile(diskPath, buffer);
        createdFiles.push(diskPath);
      }
      const relFromFrame = `../assets/figma/${filename}`;
      if (task.kind === 'node') assetsByNodeId[task.key] = relFromFrame;
      else imageRefPaths[task.key] = relFromFrame;
    } catch (dlErr) {
      if (isImportAbortedError(dlErr, signal)) throw createImportAbortError(signal);
      const msg = dlErr instanceof Error ? dlErr.message : String(dlErr);
      job.warnings.push(`资源 ${task.key} 下载失败已跳过：${msg}`);
    }
    job.completed += 1;
    emit();
  });

  throwIfAborted(signal);
  return { assetsByNodeId, imageRefPaths };
}

/**
 * 后台执行完整导入管线（拉取节点 → 批量切图下载 → 编译落盘 → 原子提交画布）。
 * @param {any} job
 * @param {any} ctx
 */
async function executeImportPipeline(job, ctx) {
  const {
    descDir, fileKey, scope, targetIds, targetSceneId = null,
    importPrototypeLinks = true, pastePoint = null, emit,
    fetchImpl, sleepImpl, defaultMiyooHome, signal = null,
  } = ctx;
  /** @type {string[]} */ const createdFiles = [];
  /** @type {string[]} */ const createdDirs = [];

  try {
    throwIfAborted(signal);
    emit();
    const token = ctx.token ?? (await resolveFigmaToken({ serverMode: ctx.serverMode, miyooHome: ctx.miyooHome ?? defaultMiyooHome })).token;
    throwIfAborted(signal);
    if (!token) throw new FigmaTokenError(401, 'FIGMA_TOKEN_MISSING', '尚未配置 Figma Personal Access Token');

    const client = createFigmaRestClient({
      token,
      fetchImpl,
      sleepImpl,
      signal,
      onRetry: ({ attempt, delayMs }) => {
        job.message = `触发 Figma 限流，第 ${attempt} 次退避等待 ${Math.ceil(delayMs / 1000)}s…`;
        emit();
      },
    });

    const fetched = await client.getNodes(fileKey, targetIds);
    throwIfAborted(signal);
    const units = extractImportUnits(fetched.nodes, targetIds, scope);
    const allFrames = units.flatMap(u => [...u.sections.flatMap(s => s.frames), ...u.looseFrames]);
    if (allFrames.length === 0) throw new FigmaApiError(404, 'FIGMA_NO_IMPORTABLE_FRAMES', '所选范围内未找到可导入的顶层 Frame');

    const plansByFrameId = new Map();
    const allSvgIds = new Set();
    const allPngIds = new Set();
    const allImageRefs = new Set();
    for (const frame of allFrames) {
      const plan = collectFrameExportPlan(frame);
      plansByFrameId.set(String(frame.id), plan);
      for (const id of plan.svgNodeIds) allSvgIds.add(id);
      for (const id of plan.pngNodeIds) allPngIds.add(id);
      for (const ref of plan.imageRefs) allImageRefs.add(ref);
    }

    const { uniqueSvgIds, aliasToRepresentative } = deduplicateSvgNodeIds(allFrames, Array.from(allSvgIds));
    const { assetsByNodeId, imageRefPaths } = await exportAndDownloadAssets({
      client, descDir, fileKey, svgIds: uniqueSvgIds, pngIds: Array.from(allPngIds), imageRefs: Array.from(allImageRefs), job, emit, createdFiles, createdDirs, signal,
    });
    for (const [aliasId, repId] of aliasToRepresentative) {
      if (!assetsByNodeId[aliasId] && assetsByNodeId[repId]) assetsByNodeId[aliasId] = assetsByNodeId[repId];
    }

    const compiledByFigmaId = await compileFramesToDisk({
      allFrames, plansByFrameId, assetsByNodeId, imageRefPaths, descDir, fileKey, job, emit, createdFiles, createdDirs, signal,
    });

    throwIfAborted(signal);
    job.phase = 'committing_canvas';
    job.message = '正在写入画布结构与坐标…';
    emit();

    /** @type {ReturnType<typeof buildCanvasAndLayoutPatch> | null} */
    let committedPatchData = null;
    /** @param {Set<string>} existingIds */
    const buildPatchInLock = existingIds => {
      committedPatchData = buildCanvasAndLayoutPatch({
        units, compiledByFigmaId, fileKey, fileName: fetched.fileName,
        targetSceneId, importPrototypeLinks: importPrototypeLinks !== false, pastePoint, existingIds,
      });
      return committedPatchData;
    };

    const commitFn = typeof ctx.commitProjectDocs === 'function' ? ctx.commitProjectDocs : defaultCommitProjectDocs;
    const commitResult = await commitFn(descDir, buildPatchInLock, {
      projectDir: ctx.projectDir, profileDir: ctx.profileDir, actorKind: ctx.actorKind, actorId: ctx.actorId, signal,
    });
    const finalPatch = commitResult?.patchData ?? committedPatchData ?? { createdSceneIds: [], createdBoardIds: [] };

    job.createdSceneIds = finalPatch.createdSceneIds ?? [];
    job.createdBoardIds = finalPatch.createdBoardIds ?? [];
    job.status = 'completed';
    job.phase = 'done';
    job.completed = allFrames.length;
    job.total = allFrames.length;
    job.message = `已成功导入 ${job.createdBoardIds.length} 个 Frame`;
    emit();
  } catch (err) {
    await cleanupCreatedArtifacts(createdFiles, createdDirs);
    if (isImportAbortedError(err, signal)) {
      job.status = 'cancelled';
      job.error = err instanceof Error ? err.message : 'Figma 导入任务已取消';
      job.message = 'Figma 导入任务已取消';
      emit();
      return;
    }
    job.status = 'failed';
    job.error = err instanceof Error ? err.message : String(err);
    job.message = `导入失败：${job.error}`;
    emit();
  }
}

/**
 * 中止匹配条件的全部在途导入任务并等待其退出，确保不再落盘。
 * @param {Map<string, Record<string, unknown>>} jobs
 * @param {(job: Record<string, unknown>) => boolean} predicate
 * @param {string} reason
 */
async function abortMatchingJobs(jobs, predicate, reason) {
  /** @type {Promise<unknown>[]} */
  const waiting = [];
  for (const job of jobs.values()) {
    if (job.status !== 'running' || !predicate(job)) continue;
    const ctrl = /** @type {AbortController | null | undefined} */ (job._abortController);
    if (ctrl && !ctrl.signal.aborted) ctrl.abort(new Error(reason));
    if (job._promise) waiting.push(/** @type {Promise<unknown>} */ (job._promise));
  }
  if (waiting.length > 0) await Promise.allSettled(waiting);
  return waiting.length;
}

/** @param {Record<string, unknown>} job @param {string | Record<string, unknown> | null | undefined} metaOrDir */
function jobMatchesProjectMeta(job, metaOrDir) {
  const meta = typeof metaOrDir === 'string'
    ? { projectDir: metaOrDir }
    : (metaOrDir && typeof metaOrDir === 'object' ? metaOrDir : {});
  const targetProjectDir = resolveJobProjectDir(meta.descDir, meta.projectDir);
  const targetDescDir = normalizeDirPath(meta.descDir);
  const targetSlug = typeof meta.slug === 'string' && meta.slug.trim() ? meta.slug.trim() : null;
  return Boolean(
    (targetProjectDir && job._projectDir === targetProjectDir)
    || (targetDescDir && job._descDir === targetDescDir)
    || (targetSlug && job._slug === targetSlug),
  );
}

/**
 * 创建 Figma 导入任务管理器（维护内存态任务进度与 TTL 清理）。
 * @param {{ jobTtlMs?: number, fetchImpl?: typeof globalThis.fetch, sleepImpl?: (ms: number) => Promise<void>, miyooHome?: string }} [options]
 */
export function createFigmaImportManager(options = {}) {
  const jobTtlMs = options.jobTtlMs ?? DEFAULT_JOB_TTL_MS;
  const fetchImpl = options.fetchImpl;
  const sleepImpl = options.sleepImpl;
  const defaultMiyooHome = options.miyooHome;
  /** @type {Map<string, Record<string, unknown>>} */
  const jobs = new Map();
  let disposed = false;

  const pruneExpiredJobs = () => {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.status !== 'running' && now - Number(job.updatedAt ?? 0) > jobTtlMs) jobs.delete(id);
    }
  };

  /** @param {Record<string, unknown>} job */
  const snapshotJob = job => ({
    jobId: job.jobId, status: job.status, phase: job.phase,
    completed: job.completed, total: job.total, message: job.message,
    warnings: [.../** @type {string[]} */ (job.warnings)],
    createdSceneIds: [.../** @type {string[]} */ (job.createdSceneIds)],
    createdBoardIds: [.../** @type {string[]} */ (job.createdBoardIds)],
    error: job.error,
  });

  /** @param {{ url?: string, clipboardHtml?: string, token?: string, serverMode?: string, miyooHome?: string }} params */
  async function inspect(params) {
    const parsed = parseFigmaInput({ url: params.url, clipboardHtml: params.clipboardHtml });
    if (!parsed) throw new FigmaApiError(400, 'FIGMA_INVALID_INPUT', '请提供有效的 Figma 设计稿链接或剪贴板数据');
    const token = params.token ?? (await resolveFigmaToken({ serverMode: params.serverMode, miyooHome: params.miyooHome ?? defaultMiyooHome })).token;
    if (!token) throw new FigmaTokenError(401, 'FIGMA_TOKEN_MISSING', '尚未配置 Figma Personal Access Token');
    const summary = await createFigmaRestClient({ token, fetchImpl, sleepImpl }).getFileSummary(parsed.fileKey);
    return {
      ok: true, mode: parsed.mode, fileKey: summary.fileKey, fileName: summary.fileName,
      targetNodeIds: parsed.targetNodeIds, warning: parsed.warning ?? null,
      pages: summary.pages.map((/** @type {{ id: string, name: string, frameCount: number, sectionCount: number }} */ p) => ({ id: p.id, name: p.name, frameCount: p.frameCount, sectionCount: p.sectionCount })),
    };
  }

  /** @param {Record<string, unknown>} params */
  function startImport(params) {
    if (disposed) throw new FigmaApiError(503, 'FIGMA_MANAGER_DISPOSED', 'Figma 导入服务已关闭，禁止启动新任务');
    pruneExpiredJobs();
    const fileKey = assertValidFileKey(params.fileKey);
    const scope = params.scope === 'nodes' ? 'nodes' : 'pages';
    const rawIds = scope === 'nodes'
      ? (Array.isArray(params.nodeIds) ? params.nodeIds : [])
      : (Array.isArray(params.pageIds) ? params.pageIds : []);
    const targetIds = rawIds.map(id => normalizeFigmaNodeId(id) ?? String(id ?? '').trim()).filter(Boolean);
    if (targetIds.length === 0) throw new FigmaApiError(400, 'FIGMA_EMPTY_SELECTION', '请至少选择一个要导入的页面或画板');

    const jobId = `figjob-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
    const abortController = new AbortController();
    /** @type {Record<string, unknown>} */
    const job = {
      jobId, status: 'running', phase: 'fetching_nodes', completed: 0, total: targetIds.length,
      message: '正在从 Figma 拉取设计稿节点…', warnings: [], createdSceneIds: [], createdBoardIds: [], error: null,
      updatedAt: Date.now(), _descDir: normalizeDirPath(params.descDir),
      _projectDir: resolveJobProjectDir(params.descDir, params.projectDir),
      _slug: typeof params.slug === 'string' && params.slug.trim() ? params.slug.trim() : null,
      _abortController: abortController, _promise: null,
    };
    jobs.set(jobId, job);

    const notifyProgress = typeof params.notifyProgress === 'function' ? params.notifyProgress : null;
    const emit = () => {
      job.updatedAt = Date.now();
      if (notifyProgress) {
        try { notifyProgress({ type: 'figma-import-progress', ...snapshotJob(job) }); } catch { /* 忽略广播异常 */ }
      }
    };
    job._promise = executeImportPipeline(job, {
      ...params, fileKey, scope, targetIds, emit, fetchImpl, sleepImpl, defaultMiyooHome, signal: abortController.signal,
    });
    return { ok: true, jobId };
  }

  /** @param {string} jobId */
  const getJob = jobId => { pruneExpiredJobs(); const job = jobs.get(jobId); return job ? snapshotJob(job) : null; };
  /** @param {string} jobId */
  const waitForJob = async jobId => { const job = jobs.get(jobId); if (job?._promise) await job._promise; return getJob(jobId); };
  /** @param {string} jobId @param {string} [reason] */
  const abortJob = async (jobId, reason = 'Figma 导入任务已取消') => (await abortMatchingJobs(jobs, j => j.jobId === jobId, reason)) > 0;
  /** @param {string | Record<string, unknown> | null | undefined} metaOrDir */
  const abortForProject = metaOrDir => abortMatchingJobs(jobs, j => jobMatchesProjectMeta(j, metaOrDir), '项目已卸载，Figma 导入任务已取消');
  /** @param {string | Record<string, unknown> | null | undefined} metaOrDir */
  const hasActiveImportForProject = metaOrDir => {
    for (const job of jobs.values()) {
      if (job.status === 'running' && jobMatchesProjectMeta(job, metaOrDir)) return true;
    }
    return false;
  };
  const dispose = async () => { disposed = true; await abortMatchingJobs(jobs, () => true, '服务已关闭，Figma 导入任务已取消'); };

  return { inspect, startImport, getJob, waitForJob, abortJob, abortForProject, hasActiveImportForProject, dispose };
}

/**
 * 统一发送 JSON 响应的辅助器（兼容 ProjectRouteContext 与原生 http.ServerResponse）。
 * @param {any} ctx
 * @param {number} status
 * @param {any} body
 * @param {Record<string, string>} [headers]
 */
function replyJson(ctx, status, body, headers = {}) {
  if (typeof ctx.deps?.http?.json === 'function') return ctx.deps.http.json(ctx.response, status, body, headers);
  if (typeof ctx.json === 'function') return ctx.json(ctx.response, status, body, headers);
  ctx.response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  ctx.response.end(JSON.stringify(body));
}

/**
 * Figma HTTP API 统一入口 Handler。
 * @param {Record<string, any>} ctx
 */
export async function handleFigmaApiRequest(ctx) {
  const { request, subpath = '', origin = '' } = ctx;
  const method = String(request?.method ?? 'GET').toUpperCase();
  const isPublicReview = Boolean(ctx.isPublicReview ?? ctx.deps?.network?.isPublicReview ?? (ctx.serverMode === 'public-review'));
  const serverMode = isPublicReview ? 'public-review' : 'local';

  if (isPublicReview) {
    return replyJson(ctx, 403, { ok: false, code: 'PUBLIC_REVIEW_FORBIDDEN', message: '公网评审模式禁止访问 Figma 导入接口' });
  }

  const verifyPageToken = ctx.verifyPageToken ?? ctx.rt?.verifyPageToken ?? null;
  const auth = authorizeLocalProtectedRequest(request, origin, {
    verifyControlToken: ctx.verifyControlToken ?? null,
    verifyAgentToken: ctx.verifyAgentToken ?? null,
    verifyPageToken,
    requirePageToken: true,
    allowFetchSiteNone: true,
    crossSiteMessage: '禁止跨站访问 Figma 接口',
  });
  if (!auth.ok) return replyJson(ctx, auth.status, { ok: false, ...auth.body });

  const miyooHomeOverride = ctx.miyooHome ?? ctx.deps?.runtime?.capturedMiyooHome;
  const fetchImpl = ctx.fetchImpl;
  const readBody = ctx.readJsonBody ?? ((/** @type {any} */ req) => defaultReadJsonBody(req, { maxBytes: 8 * 1024 * 1024 }));
  const manager = ctx.figmaManager ?? ctx.figmaImportManager ?? createFigmaImportManager({ fetchImpl, sleepImpl: ctx.sleepImpl, miyooHome: miyooHomeOverride });

  try {
    if (subpath === '/api/figma/token') {
      if (method === 'GET') {
        return replyJson(ctx, 200, { ok: true, ...(await getFigmaTokenStatus({ serverMode, miyooHome: miyooHomeOverride, env: ctx.env })) });
      }
      if (method === 'PUT') {
        const body = await readBody(request);
        const rawToken = typeof body?.token === 'string' ? body.token.trim() : '';
        const account = await verifyFigmaToken(rawToken, fetchImpl ? { fetchImpl } : {});
        const saved = await saveFigmaToken({ token: rawToken, account, miyooHome: miyooHomeOverride });
        return replyJson(ctx, 200, { ok: true, ...saved });
      }
      if (method === 'DELETE') {
        return replyJson(ctx, 200, { ok: true, ...(await clearFigmaToken({ miyooHome: miyooHomeOverride })) });
      }
      return replyJson(ctx, 405, { ok: false, message: '请求方法不受支持' }, { Allow: 'GET, PUT, DELETE' });
    }

    if (subpath === '/api/figma/inspect') {
      if (method !== 'POST') return replyJson(ctx, 405, { ok: false, message: '请求方法不受支持' }, { Allow: 'POST' });
      const body = await readBody(request);
      const result = await manager.inspect({ url: body?.url, clipboardHtml: body?.clipboardHtml, serverMode, miyooHome: miyooHomeOverride });
      return replyJson(ctx, 200, result);
    }

    if (subpath === '/api/figma/import') {
      if (method !== 'POST') return replyJson(ctx, 405, { ok: false, message: '请求方法不受支持' }, { Allow: 'POST' });
      const body = await readBody(request);
      const descDir = ctx.descDir ?? ctx.rt?.descDir;
      if (!descDir) return replyJson(ctx, 500, { ok: false, message: '缺少项目画布目录上下文' });
      const notifyProgress = ctx.notifyProgress ?? (
        typeof ctx.rt?.events?.emitFigmaImportProgress === 'function'
          ? (/** @type {any} */ ev) => ctx.rt.events.emitFigmaImportProgress(ev)
          : (ctx.rt?.events?.broadcast
            ? (/** @type {any} */ ev) => ctx.rt.events.broadcast(JSON.stringify(ev))
            : undefined)
      );
      const started = manager.startImport({
        descDir,
        projectDir: ctx.projectDir ?? ctx.meta?.projectDir,
        profileDir: ctx.profileDir,
        slug: ctx.slug ?? ctx.meta?.slug,
        fileKey: body?.fileKey,
        scope: body?.scope,
        pageIds: body?.pageIds,
        nodeIds: body?.nodeIds,
        targetSceneId: body?.targetSceneId ?? null,
        importPrototypeLinks: body?.importPrototypeLinks !== false,
        pastePoint: body?.pastePoint ?? null,
        serverMode,
        miyooHome: miyooHomeOverride,
        notifyProgress,
        commitProjectDocs: ctx.commitProjectDocs,
      });
      return replyJson(ctx, 202, started);
    }

    const jobMatch = /^\/api\/figma\/import\/([A-Za-z0-9_-]{4,80})$/.exec(subpath);
    if (jobMatch) {
      if (method !== 'GET') return replyJson(ctx, 405, { ok: false, message: '请求方法不受支持' }, { Allow: 'GET' });
      const job = manager.getJob(jobMatch[1]);
      if (!job) return replyJson(ctx, 404, { ok: false, code: 'FIGMA_JOB_NOT_FOUND', message: '未找到对应的 Figma 导入任务' });
      return replyJson(ctx, 200, { ok: true, job });
    }

    return replyJson(ctx, 404, { ok: false, message: '未知的 Figma API 路由' });
  } catch (err) {
    if (err instanceof FigmaTokenError || err instanceof FigmaApiError) {
      return replyJson(ctx, err.status, {
        ok: false,
        code: err.code,
        message: err.message,
        ...(err instanceof FigmaApiError && err.retryAfterSeconds !== null ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
      });
    }
    const status = err && typeof err === 'object' && 'status' in err && Number.isInteger(err.status)
      ? /** @type {number} */ (err.status)
      : 500;
    return replyJson(ctx, status, { ok: false, message: err instanceof Error ? err.message : 'Figma 接口处理异常' });
  }
}

export { collectFrameEtagsMap, commitPreparedFrames, prepareBatchFrameSources, prepareBoardFrameSource, rollbackCommittedFrames } from '../frames/frame-html-transaction.mjs';
