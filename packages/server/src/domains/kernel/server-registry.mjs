// @ts-check
import { accessSync, constants } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { disposeQuietly, formatErrorMessage, ignoreExpectedError, isExpectedErrorCode } from '@miyoo/schema/errors';
import { createOrcaTitleResolvers } from '../agents-host/agent-sessions-api.mjs';
import { createBoardSnapshots, createSharedBrowserRenderer } from '../proxy-snapshot/board-snapshots.mjs';
import { reconcileInterruptedBatches, resumePendingDirectWaits } from '../changes/changes.mjs';
import { buildCloudProfile, resolveEffectiveMaxMediaBytes } from '../security-public/cloud-config.mjs';
import {
  DEFAULT_PROJECT_STAGE,
  allocateSlugInList,
  directoryExists,
  hasValidCanvasProject,
  isBuiltinExampleProject,
  normalizeProjectStage,
  readRecentProjects,
  resolveRelocatedRecentProject,
  samePath,
  verifyLockHolder,
} from './control.mjs';
import { createIdentityStore } from '../security-public/identities.mjs';
import { createMockHitTracker, createTrafficRecorder } from '../surfaces/mock-engine.mjs';
import { loadProject } from './project.mjs';
import {
  isValidSlug,
  lockFilePath,
  profileDirFor,
  projectIdFor,
} from './project-location.mjs';
import { createSafeAreaCssCache } from '../proxy-snapshot/proxy.mjs';
import { createReloadEpochStore } from '../proxy-snapshot/proxy-auth-state.mjs';
import { createMainCookieMirror } from '../proxy-snapshot/proxy-scenarios.mjs';
import { redactHeadersAndSecrets } from '../security-public/public-proxy-policy.mjs';
import { createReviewMedia, DEFAULT_MAX_VIDEO_BYTES, DEFAULT_PUBLIC_MAX_VIDEO_BYTES } from '../storage/review-media.mjs';
import { createProjectEvents } from './server-events.mjs';
import { createSnapshotExternalProxies } from '../proxy-snapshot/snapshot-asset.mjs';
import { createPageTokenStore } from '../proxy-snapshot/snapshot-image.mjs';
import { closeLedger } from '../storage/sqlite-ledger.mjs';
import { readOptionalJsonFile as readOptionalJson } from './v14-routes.mjs';

/** @param {string} label */
const logServerCleanupError = label => /** @param {unknown} error */ error => {
  console.error(`[miyoo-server] ${label}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
};

/**
 * @param {number} port
 * @param {Record<string, any>} [meta]
 * @param {string} [miyooHomeDir]
 */
export async function acquireLock(port, meta = {}, miyooHomeDir) {
  const lock = lockFilePath(port, miyooHomeDir);
  await mkdir(path.dirname(lock), { recursive: true });
  const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now(), port, ...meta });
  try {
    await writeFile(lock, payload, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (/** @type {any} */ (error).code !== 'EEXIST') throw error;
    let raw = await ignoreExpectedError(() => readFile(lock, 'utf8'), ['ENOENT'], null);
    if (raw === '') {
      await delay(50);
      raw = await ignoreExpectedError(() => readFile(lock, 'utf8'), ['ENOENT'], null);
    }
    let held;
    try {
      held = raw ? JSON.parse(raw) : null;
    } catch (parseError) {
      if (!(parseError instanceof SyntaxError)) throw parseError;
      held = null;
    }
    if (held) {
      const check = await verifyLockHolder(held, port, { timeoutMs: 1000 });
      if (check.valid) {
        throw new Error('固定端口的服务实例锁已被占用');
      }
      console.error(`[miyoo-server] 清理失效实例锁并重新获取: port=${port}, lockPid=${held.pid ?? 'none'}, 依据=${check.reason}`);
    } else {
      console.error(`[miyoo-server] 清理损坏或半写入的实例锁并重新获取: port=${port}`);
    }
    await ignoreExpectedError(() => unlink(lock), ['ENOENT']);
    try {
      await writeFile(lock, payload, { flag: 'wx', mode: 0o600 });
    } catch (retryError) {
      if (/** @type {any} */ (retryError).code === 'EEXIST') {
        throw new Error('固定端口的服务实例锁已被占用');
      }
      throw retryError;
    }
  }
  return async () => {
    try {
      const held = JSON.parse(await readFile(lock, 'utf8'));
      if (held.pid === process.pid && held.port === port) await unlink(lock);
    } catch (error) {
      if (!isExpectedErrorCode(error, ['ENOENT'])) {
        console.error('[miyoo-server] 无法释放实例锁', redactHeadersAndSecrets(formatErrorMessage(error)));
      }
    }
  };
}

/**
 * @param {any} stage
 * @param {any} stageOrder
 * @param {any} existingMeta
 */
function resolveMetaStageFields(stage, stageOrder, existingMeta) {
  return {
    stage: stage !== undefined ? normalizeProjectStage(stage) : (existingMeta?.stage ?? DEFAULT_PROJECT_STAGE),
    stageOrder: stageOrder !== undefined
      ? (typeof stageOrder === 'number' && Number.isFinite(stageOrder) ? stageOrder : null)
      : (existingMeta?.stageOrder ?? null),
  };
}

/**
 * @param {{ rawProfileDir: unknown, projectId: string, resolvedDir: string, canvasJson: Record<string, unknown> | null, capturedMiyooHome: string, isPublicReview: boolean }} opts
 */
async function resolveRegisterProfileAndRelocation({ rawProfileDir, projectId, resolvedDir, canvasJson, capturedMiyooHome, isPublicReview }) {
  let effectiveProfileDir = rawProfileDir === undefined ? undefined : (rawProfileDir === null ? null : path.resolve(/** @type {string} */ (rawProfileDir)));
  if (effectiveProfileDir === undefined) {
    const candidate = profileDirFor(projectId, capturedMiyooHome);
    effectiveProfileDir = ignoreExpectedError(() => {
      accessSync(path.join(candidate, 'profile.json'), constants.R_OK);
      return candidate;
    }, ['ENOENT', 'ENOTDIR'], undefined);
  }
  const relocated = !isPublicReview
    ? await resolveRelocatedRecentProject({
        projectDir: resolvedDir,
        projectUuid: typeof canvasJson?.projectUuid === 'string' ? canvasJson.projectUuid : null,
        miyooHomeDir: capturedMiyooHome,
      })
    : null;
  if (effectiveProfileDir === undefined && relocated?.profileDir) {
    effectiveProfileDir = relocated.profileDir;
  }
  return { effectiveProfileDir, relocated };
}

/** @param {Record<string, any>} deps */
export function createProjectRegistryManager({
  network, cloudConfig, capturedMiyooHome, serverInstanceId, hostAdapter, directManager,
  validControlToken, getHost, flatBoardRoutes, wsRegistry,
  getSharedSnapshotRenderer = null,
  onProjectClose = null, options,
}) {
  /** @type {any} */
  let localFallbackRenderer = null;
  const resolveSharedSnapshotRenderer = () => {
    if (typeof getSharedSnapshotRenderer === 'function') return getSharedSnapshotRenderer();
    localFallbackRenderer ??= options?.sharedSnapshotRenderer ?? createSharedBrowserRenderer(options?.sharedSnapshotRendererOptions);
    return localFallbackRenderer;
  };
  /** @type {Map<string, any>} */
  const projectsBySlug = new Map();
  /** @type {Map<string, any>} */
  const runtimes = new Map();
  /** @type {Set<string>} */
  const reconciledProjects = new Set();

  /** @param {any} meta @returns {string | undefined} */
  const resolveEffectiveProfileDir = meta => {
    if (meta.profileDir !== undefined && meta.profileDir !== null) return meta.profileDir;
    const candidate = profileDirFor(meta.projectId, capturedMiyooHome);
    return ignoreExpectedError(() => {
      accessSync(path.join(candidate, 'profile.json'), constants.R_OK);
      return candidate;
    }, ['ENOENT', 'ENOTDIR'], undefined);
  };

  /**
   * @param {any} meta
   * @param {Record<string, any>} [hooks]
   */
  const reconcileProject = async (
    meta,
    {
      onMutated = null,
      descDir = null,
      sessionsBridge = null,
      presenceHub = null,
      hasActiveSseClients = null,
      onObserverUpdate = null,
      onSessionReplaced = null,
    } = {},
  ) => {
    if (network.isPublicReview || reconciledProjects.has(meta.projectDir)) return;
    reconciledProjects.add(meta.projectDir);
    await disposeQuietly(
      () => reconcileInterruptedBatches(/** @type {any} */ ({ projectDir: meta.projectDir, serverInstanceId })),
      logServerCleanupError('恢复中断批次失败'),
    );
    /** @param {{ sessionId?: string }} [info] */
    const onDirectSettled = ({ sessionId } = {}) => sessionsBridge?.clearLaunching?.(sessionId);
    await disposeQuietly(
      () => resumePendingDirectWaits({
        projectDir: meta.projectDir,
        profileDir: resolveEffectiveProfileDir(meta),
        hostAdapter,
        directManager,
        onMutated,
        presenceHub,
        onDirectSettled,
        hasActiveSseClients,
        onObserverUpdate,
        onSessionReplaced,
      }),
      logServerCleanupError('恢复待处理直连等待失败'),
    );
    const canvasDoc = descDir && sessionsBridge ? await readOptionalJson(path.join(descDir, 'canvas.json')) : null;
    if (canvasDoc) {
      await disposeQuietly(() => sessionsBridge.pruneOrphans(canvasDoc), logServerCleanupError('清理孤儿会话失败'));
    }
    if (sessionsBridge) {
      await disposeQuietly(() => sessionsBridge.reconcileOrphanBuilding?.(), logServerCleanupError('回收孤儿 building 状态失败'));
    }
  };

  /** @type {Promise<void>} */
  let registerQueue = Promise.resolve();
  /** @param {Record<string, any>} [params] */
  const registerMeta = ({ projectDir: rawDir, profileDir: rawProfileDir, slug: explicitSlug, title: explicitTitle, iteration: explicitIteration, isBuiltin, lastUsedAt, stage, stageOrder } = {}) => {
    const run = async () => {
      const resolvedDir = await ignoreExpectedError(() => realpath(rawDir), ['ENOENT', 'ENOTDIR'], path.resolve(rawDir));
      const projectId = projectIdFor(resolvedDir);
      const canvasJson = await readOptionalJson(path.join(resolvedDir, 'canvas', 'canvas.json'));
      const { effectiveProfileDir, relocated } = await resolveRegisterProfileAndRelocation({
        rawProfileDir, projectId, resolvedDir, canvasJson, capturedMiyooHome, isPublicReview: Boolean(network.isPublicReview),
      });
      const profileJson = effectiveProfileDir ? await readOptionalJson(path.join(effectiveProfileDir, 'profile.json')) : null;
      const profileSlug = isValidSlug(profileJson?.slug) ? profileJson.slug : null;
      const resolvedTitle = (typeof explicitTitle === 'string' && explicitTitle.trim() ? explicitTitle.trim() : null)
        ?? (typeof canvasJson?.title === 'string' && canvasJson.title.trim() ? canvasJson.title.trim() : null)
        ?? path.basename(resolvedDir);
      const resolvedIteration = (typeof canvasJson?.iteration === 'string' && canvasJson.iteration.trim() ? canvasJson.iteration.trim() : null)
        ?? (typeof explicitIteration === 'string' && explicitIteration.trim() ? explicitIteration.trim() : null);

      /** @type {any} */
      let existingMeta = null;
      for (const candidate of projectsBySlug.values()) {
        if (await samePath(candidate.projectDir, resolvedDir)) { existingMeta = candidate; break; }
      }
      if (!existingMeta && relocated?.matchedBy === 'projectUuid' && relocated.entry?.projectDir) {
        for (const candidate of projectsBySlug.values()) {
          if (await samePath(candidate.projectDir, relocated.entry.projectDir)) { existingMeta = candidate; break; }
        }
      }

      const others = [...projectsBySlug.values()].filter(item => item !== existingMeta);
      const resolvedSlug = allocateSlugInList(resolvedDir, others, {
        explicitSlug,
        profileSlug,
        matchedSlug: existingMeta?.slug ?? relocated?.slug,
      });

      if (existingMeta && existingMeta.slug !== resolvedSlug) {
        projectsBySlug.delete(existingMeta.slug);
        const rt = runtimes.get(existingMeta.slug);
        if (rt) {
          runtimes.delete(existingMeta.slug);
          runtimes.set(resolvedSlug, rt);
        }
      }

      const meta = {
        slug: resolvedSlug,
        projectId,
        projectDir: resolvedDir,
        profileDir: effectiveProfileDir ?? null,
        title: resolvedTitle,
        iteration: resolvedIteration,
        isBuiltin: isBuiltin ?? existingMeta?.isBuiltin ?? await isBuiltinExampleProject(resolvedDir),
        lastUsedAt: lastUsedAt ?? existingMeta?.lastUsedAt ?? null,
        ...resolveMetaStageFields(stage, stageOrder, existingMeta),
        profileId: typeof profileJson?.id === 'string' ? profileJson.id : projectId,
      };
      projectsBySlug.set(resolvedSlug, meta);
      return meta;
    };
    const task = registerQueue.then(run, run);
    registerQueue = task.then(() => undefined, () => undefined);
    return task;
  };

  const syncRegistry = async () => {
    const recent = await readRecentProjects({ miyooHomeDir: capturedMiyooHome });
    for (const item of recent.projects) {
      try {
        if (await isBuiltinExampleProject(item.projectDir)) continue;
        if (!(await directoryExists(item.projectDir))) continue;
        if (!(await hasValidCanvasProject(item.projectDir))) continue;
        await registerMeta({
          projectDir: item.projectDir, profileDir: item.profileDir,
          slug: item.slug ?? undefined, title: item.title ?? undefined, iteration: item.iteration ?? undefined,
          isBuiltin: false, lastUsedAt: item.lastUsedAt,
          stage: item.stage, stageOrder: item.stageOrder,
        });
      } catch (error) {
        console.warn(`[miyoo-server] 跳过无效或已损坏的登记项: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
      }
    }
  };

  const getVisibleMetas = async () => {
    const existingMetas = [];
    for (const meta of projectsBySlug.values()) {
      if (!(await directoryExists(meta.projectDir))) continue;
      if (!meta.isBuiltin && !(await hasValidCanvasProject(meta.projectDir))) continue;
      existingMetas.push(meta);
    }
    const hasRealProject = existingMetas.some(meta => !meta.isBuiltin);
    return hasRealProject ? existingMetas.filter(meta => !meta.isBuiltin) : existingMetas;
  };

  /** @param {any} meta */
  const getOrLoadRuntime = async meta => {
    const existing = runtimes.get(meta.slug);
    if (existing) {
      existing.lastActivity = Date.now();
      return existing;
    }
    const descDir = path.join(meta.projectDir, 'canvas');
    const { tokens: validPageTokens, issue: issuePageToken, verify: verifyPageToken } = createPageTokenStore({ compare: validControlToken });
    const { resolveSessionTitle, resolveSessionTitles } = createOrcaTitleResolvers(hostAdapter);
    const profileDir = resolveEffectiveProfileDir(meta);
    const defaultJournalDir = meta.projectId ? profileDirFor(meta.projectId, capturedMiyooHome) : null;
    const primaryJournalDir = profileDir ?? defaultJournalDir;
    const extraLayoutJournalDirs = defaultJournalDir && defaultJournalDir !== primaryJournalDir ? [defaultJournalDir] : [];
    const events = createProjectEvents(descDir, {
      projectDir: meta.projectDir,
      profileDir,
      resolveProfileDir: () => resolveEffectiveProfileDir(meta), miyooHomeDir: capturedMiyooHome,
      layoutJournalDir: primaryJournalDir,
      extraLayoutJournalDirs,
      projectId: meta.projectId,
      hostAdapter,
      directManager,
      resolveSessionTitle,
      resolveSessionTitles,
      isPublicReview: network.isPublicReview,
    });
    const maxMediaBytes = resolveEffectiveMaxMediaBytes({
      isPublicReview: network.isPublicReview, cloudProject: cloudConfig.projects.get(meta.slug) ?? null,
      cloudConfig, overrideBytes: options.maxMediaBytes,
      localDefaultBytes: DEFAULT_MAX_VIDEO_BYTES, publicDefaultBytes: DEFAULT_PUBLIC_MAX_VIDEO_BYTES,
    });
    const media = createReviewMedia({
      projectDir: meta.projectDir, descDir, profileDir, homeDir: capturedMiyooHome,
      maxVideoBytes: maxMediaBytes, maxTotalBytes: options.maxMediaTotalBytes,
    });
    const sharedRenderer = resolveSharedSnapshotRenderer();
    const snapshots = createBoardSnapshots(sharedRenderer ? { sharedRenderer } : undefined);
    const { snapshotImages, snapshotAssets, snapshotExternalCache } = createSnapshotExternalProxies(options, network.isPublicReview);
    const identityStore = createIdentityStore(network.isPublicReview ? { isPublicReview: true, ...(options.identityStoreLimits ?? {}) } : undefined);
    const traffic = network.isPublicReview ? null : createTrafficRecorder();
    const mainCookieMirror = network.isPublicReview ? null : createMainCookieMirror();
    const mockHitTracker = createMockHitTracker();
    const cssCache = createSafeAreaCssCache();
    const reloadEpochs = createReloadEpochStore(options.reloadEpochOptions);
    /** @type {string | null} */ let lastLoggedMismatch = null;
    /** @param {any[] | undefined} diagnostics */
    const logProfileDiagnostics = diagnostics => {
      const mismatch = diagnostics?.find(item => item.code === 'PROJECT_MISMATCH');
      if (mismatch) {
        if (lastLoggedMismatch !== mismatch.message) { lastLoggedMismatch = mismatch.message; console.warn(`[miyoo-server] ${mismatch.message}`); }
      } else lastLoggedMismatch = null;
    };
    const load = async () => {
      const cloudProject = cloudConfig.projects.get(meta.slug) ?? null;
      if (network.isPublicReview) wsRegistry.disconnectStale(meta.slug, cloudProject);
      const data = await loadProject(meta.projectDir, resolveEffectiveProfileDir(meta), undefined, getHost(), events.previews.active(), meta.slug, {
        publicProtocol: network.publicProtocol,
        flatSubdomains: network.useFlatSubdomains,
        isPublicReview: network.isPublicReview,
        sessionSecret: network.isPublicReview ? cloudConfig.sessionSecret : null,
        cloudProfile: network.isPublicReview ? buildCloudProfile(cloudProject, meta.slug, descDir) : null,
        miyooHomeDir: capturedMiyooHome,
      });
      mockHitTracker.syncEtag(data.etags?.mocks ?? null);
      if (network.useFlatSubdomains && data.routing) flatBoardRoutes.sync(meta.slug, data.routing);
      logProfileDiagnostics(data.diagnostics);
      return data;
    };
    const runtime = {
      meta, descDir, events, media, snapshots, snapshotImages, snapshotAssets, snapshotExternalCache,
      identityStore, traffic, mainCookieMirror, mockHitTracker, cssCache, reloadEpochs,
      validPageTokens, issuePageToken, verifyPageToken, load, lastActivity: Date.now(),
      async close() {
        disposeQuietly(() => events.close(), logServerCleanupError('关闭项目事件流失败'));
        disposeQuietly(() => identityStore?.close?.(), logServerCleanupError('关闭身份存储失败'));
        disposeQuietly(() => mainCookieMirror?.clear(), logServerCleanupError('清理主 Cookie 镜像失败'));
        disposeQuietly(() => mockHitTracker.clear(), logServerCleanupError('清理 Mock 命中记录失败'));
        disposeQuietly(() => cssCache.clear(), logServerCleanupError('清理 CSS 缓存失败'));
        disposeQuietly(() => reloadEpochs.clear(), logServerCleanupError('清理重载周期记录失败'));
        disposeQuietly(() => snapshotExternalCache?.clear(), logServerCleanupError('清理快照外链缓存失败'));
        disposeQuietly(() => wsRegistry.disconnectProject(meta.slug), logServerCleanupError('断开项目 WebSocket 失败'));
        disposeQuietly(() => closeLedger({ projectDir: meta.projectDir, profileDir: resolveEffectiveProfileDir(meta) ?? (!network.isPublicReview && meta?.projectId ? profileDirFor(meta.projectId, capturedMiyooHome) : null) }), logServerCleanupError('关闭 SQLite 账本失败'));
        await disposeQuietly(() => onProjectClose?.(meta), logServerCleanupError('停止项目小程序运行时失败'));
        await disposeQuietly(() => snapshots.close(), logServerCleanupError('关闭快照缓存失败'));
      },
    };
    runtimes.set(meta.slug, runtime);
    if (!network.isPublicReview) {
      await disposeQuietly(() => events.sessionsBridge.reloadDoc(), logServerCleanupError('重载会话桥接文档失败'));
      await reconcileProject(meta, {
        onMutated: events.notifyChangesUpdated,
        descDir,
        sessionsBridge: events.sessionsBridge,
        presenceHub: events.presence,
        hasActiveSseClients: () => events.clientCount() > 0,
        onObserverUpdate: events.emitThreadStream,
        onSessionReplaced: () => {
          void disposeQuietly(() => events.sessionsBridge?.reloadDoc?.(), logServerCleanupError('替换会话后重载文档失败'));
        },
      });
    }
    await events.prime();
    return runtime;
  };

  /** @param {any} hostMatch */
  const resolveRuntimeForProxyHost = async hostMatch => {
    const hostSlug = await flatBoardRoutes.resolveSlug(hostMatch, {
      projectsBySlug,
      getOrLoadRuntime,
      syncRegistry,
      allowRegistrySync: !network.isPublicReview,
    });
    if (hostSlug && isValidSlug(hostSlug)) {
      let targetMeta = projectsBySlug.get(hostSlug);
      if (!targetMeta && !network.isPublicReview) {
        await syncRegistry();
        targetMeta = projectsBySlug.get(hostSlug);
      }
      if (targetMeta) return getOrLoadRuntime(targetMeta);
    }
    return null;
  };

  /** @param {string | null | undefined} hostProjectId */
  const resolveRuntimeForLegacyHost = async hostProjectId => {
    if (!hostProjectId) return null;
    const findMeta = () => {
      const list = [...projectsBySlug.values()];
      return list.find(item => item.projectId === hostProjectId)
        ?? list.find(item => item.profileId === hostProjectId)
        ?? null;
    };
    let targetMeta = findMeta();
    if (!targetMeta) {
      await syncRegistry();
      targetMeta = findMeta();
    }
    return targetMeta ? getOrLoadRuntime(targetMeta) : null;
  };

  return {
    projectsBySlug,
    runtimes,
    resolveEffectiveProfileDir,
    reconcileProject,
    registerMeta,
    syncRegistry,
    getVisibleMetas,
    getOrLoadRuntime,
    resolveRuntimeForProxyHost,
    resolveRuntimeForLegacyHost,
    closeSharedResources: () => (localFallbackRenderer ? localFallbackRenderer.close() : Promise.resolve()),
  };
}

/**
 * @param {number} port
 * @param {string | undefined} miyooHomeDir
 */
async function isLockFileMissing(port, miyooHomeDir) {
  try {
    await lstat(lockFilePath(port, miyooHomeDir));
    return false;
  } catch (error) {
    return isExpectedErrorCode(error, ['ENOENT']);
  }
}

/**
 * @param {number} port
 * @param {Record<string, any>} meta
 * @param {string | undefined} miyooHomeDir
 */
async function restoreServerLockFile(port, meta, miyooHomeDir) {
  const lockPath = lockFilePath(port, miyooHomeDir);
  await mkdir(path.dirname(lockPath), { recursive: true });
  const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now(), port, ...meta });
  const tmpPath = `${lockPath}.heal-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  await writeFile(tmpPath, payload, { mode: 0o600 });
  try {
    await rename(tmpPath, lockPath);
  } catch (error) {
    await disposeQuietly(() => unlink(tmpPath));
    throw error;
  }
}

/**
 * @param {string} projectDir
 * @param {string | undefined} miyooHomeDir
 */
async function isProjectInRecentRegistry(projectDir, miyooHomeDir) {
  const recent = await readRecentProjects({ miyooHomeDir });
  for (const item of recent.projects) {
    if (await samePath(item.projectDir, projectDir)) return true;
  }
  return false;
}

/** @param {Record<string, any>} ctx */
export async function handleRegisterProject(ctx) {
  const {
    request, response, send, json, readJsonBody,
    lock, controlToken, validControlToken,
    boundPort, capturedMiyooHome, runtimeVersion,
    primaryMeta, projectsBySlug, syncRegistry, registerMeta, reconcileProject,
  } = ctx;
  if (request.method !== 'POST') return send(response, 405, '请求方法不受支持', { Allow: 'POST' });
  if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) {
    return json(response, 403, { message: '禁止浏览器来源调用项目登记接口' });
  }
  const hasValidToken = validControlToken(request.headers['x-miyoo-control-token'], controlToken);
  let lockHealed = false;
  if (lock && !hasValidToken) {
    if (!(await isLockFileMissing(boundPort, capturedMiyooHome))) {
      return json(response, 403, { message: '控制令牌无效' });
    }
    await restoreServerLockFile(boundPort, {
      version: runtimeVersion,
      projectDir: primaryMeta?.projectDir ?? null,
      profileDir: primaryMeta?.profileDir ?? null,
      projectId: primaryMeta?.projectId ?? null,
      slug: primaryMeta?.slug ?? null,
      token: controlToken,
    }, capturedMiyooHome);
    lockHealed = true;
    console.error(`[miyoo-server] 检测到锁文件丢失(ENOENT)，已使用内存控制令牌原子补写回: port=${boundPort}, pid=${process.pid}`);
  }
  const body = await readJsonBody(request);
  if (!body?.projectDir || typeof body.projectDir !== 'string') {
    return json(response, 400, { message: '缺少 projectDir', ...(lockHealed ? { lockHealed: true } : {}) });
  }
  let meta;
  if (lockHealed) {
    if (!(await isProjectInRecentRegistry(body.projectDir, capturedMiyooHome))) {
      return json(response, 403, { message: '控制令牌无效', lockHealed: true });
    }
    await syncRegistry();
    for (const candidate of projectsBySlug.values()) {
      if (await samePath(candidate.projectDir, body.projectDir)) {
        meta = candidate;
        break;
      }
    }
  }
  if (!meta) {
    try {
      meta = await registerMeta({
        projectDir: body.projectDir,
        profileDir: body.profileDir ?? null,
        slug: body.slug,
        title: body.title,
      });
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'SLUG_CONFLICT') {
        return json(response, 409, { ok: false, code: 'SLUG_CONFLICT', message: /** @type {any} */ (error).message });
      }
      throw error;
    }
  }
  await reconcileProject(meta);
  return json(response, 200, {
    ok: true,
    ...(lockHealed ? { lockHealed: true } : {}),
    project: {
      slug: meta.slug,
      projectId: meta.projectId,
      projectDir: meta.projectDir,
      profileDir: meta.profileDir,
      title: meta.title,
      iteration: meta.iteration ?? null,
      stage: normalizeProjectStage(meta.stage),
      stageOrder: typeof meta.stageOrder === 'number' && Number.isFinite(meta.stageOrder) ? meta.stageOrder : null,
      url: `/${meta.slug}/`,
    },
  });
}
