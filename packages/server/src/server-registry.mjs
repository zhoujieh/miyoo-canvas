import { accessSync, constants } from 'node:fs';
import { mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createOrcaTitleResolvers } from './agent-sessions-api.mjs';
import { createBoardSnapshots } from './board-snapshots.mjs';
import { reconcileInterruptedBatches, resumePendingDirectWaits } from './changes.mjs';
import { buildCloudProfile, resolveEffectiveMaxMediaBytes } from './cloud-config.mjs';
import {
  allocateSlugInList,
  directoryExists,
  hasValidCanvasProject,
  isBuiltinExampleProject,
  readRecentProjects,
  samePath,
  verifyLockHolder,
} from './control.mjs';
import { createIdentityStore } from './identities.mjs';
import { createMockHitTracker, createTrafficRecorder } from './mock-engine.mjs';
import { loadProject } from './project.mjs';
import {
  isValidSlug,
  lockFilePath,
  profileDirFor,
  projectIdFor,
} from './project-location.mjs';
import { createSafeAreaCssCache } from './proxy.mjs';
import { createReloadEpochStore } from './proxy-auth-state.mjs';
import { createMainCookieMirror } from './proxy-scenarios.mjs';
import { redactHeadersAndSecrets } from './public-proxy-policy.mjs';
import { createReviewMedia, DEFAULT_MAX_VIDEO_BYTES, DEFAULT_PUBLIC_MAX_VIDEO_BYTES } from './review-media.mjs';
import { createProjectEvents } from './server-events.mjs';
import { createSnapshotExternalProxies } from './snapshot-asset.mjs';
import { createPageTokenStore } from './snapshot-image.mjs';
import { closeLedger } from './sqlite-ledger.mjs';
import { readOptionalJsonFile as readOptionalJson } from './v14-routes.mjs';

export async function acquireLock(port, meta = {}, miyooHomeDir) {
  const lock = lockFilePath(port, miyooHomeDir);
  await mkdir(path.dirname(lock), { recursive: true });
  const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now(), port, ...meta });
  try {
    await writeFile(lock, payload, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let raw = await readFile(lock, 'utf8').catch(() => null);
    if (raw === '') {
      await delay(50);
      raw = await readFile(lock, 'utf8').catch(() => null);
    }
    let held;
    try {
      held = raw ? JSON.parse(raw) : null;
    } catch {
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
    await unlink(lock).catch(unlinkError => {
      if (unlinkError.code !== 'ENOENT') throw unlinkError;
    });
    try {
      await writeFile(lock, payload, { flag: 'wx', mode: 0o600 });
    } catch (retryError) {
      if (retryError.code === 'EEXIST') {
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
      if (error.code !== 'ENOENT') {
        console.error('[miyoo-server] 无法释放实例锁', redactHeadersAndSecrets(error.message));
      }
    }
  };
}

export function createProjectRegistryManager({
  network,
  cloudConfig,
  capturedMiyooHome,
  serverInstanceId,
  hostAdapter,
  directManager,
  validControlToken,
  getHost,
  flatBoardRoutes,
  wsRegistry,
  options,
}) {
  const projectsBySlug = new Map();
  const runtimes = new Map();
  const reconciledProjects = new Set();

  const resolveEffectiveProfileDir = meta => {
    if (meta.profileDir !== undefined && meta.profileDir !== null) return meta.profileDir;
    const candidate = profileDirFor(meta.projectId, capturedMiyooHome);
    try {
      accessSync(path.join(candidate, 'profile.json'), constants.R_OK);
      return candidate;
    } catch {
      return undefined;
    }
  };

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
    await reconcileInterruptedBatches({ projectDir: meta.projectDir, serverInstanceId }).catch(() => {});
    const onDirectSettled = ({ sessionId } = {}) => sessionsBridge?.clearLaunching?.(sessionId);
    await resumePendingDirectWaits({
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
    }).catch(() => {});
    const canvasDoc = descDir && sessionsBridge ? await readOptionalJson(path.join(descDir, 'canvas.json')) : null;
    if (canvasDoc) await sessionsBridge.pruneOrphans(canvasDoc).catch(() => {});
    if (sessionsBridge) await sessionsBridge.reconcileOrphanBuilding?.().catch(() => {});
  };

  let registerQueue = Promise.resolve();
  const registerMeta = ({ projectDir: rawDir, profileDir: rawProfileDir, slug: explicitSlug, title: explicitTitle, isBuiltin, lastUsedAt } = {}) => {
    const run = async () => {
      const resolvedDir = await realpath(rawDir).catch(() => path.resolve(rawDir));
      const projectId = projectIdFor(resolvedDir);
      let effectiveProfileDir = rawProfileDir === undefined ? undefined : (rawProfileDir === null ? null : path.resolve(rawProfileDir));
      if (effectiveProfileDir === undefined) {
        const candidate = profileDirFor(projectId, capturedMiyooHome);
        try {
          accessSync(path.join(candidate, 'profile.json'), constants.R_OK);
          effectiveProfileDir = candidate;
        } catch { /* 未配置本机 profile 时保持 undefined。 */ }
      }
      const profileJson = effectiveProfileDir ? await readOptionalJson(path.join(effectiveProfileDir, 'profile.json')) : null;
      const canvasJson = await readOptionalJson(path.join(resolvedDir, 'canvas', 'canvas.json'));
      const profileSlug = isValidSlug(profileJson?.slug) ? profileJson.slug : null;
      const resolvedTitle = (typeof explicitTitle === 'string' && explicitTitle.trim() ? explicitTitle.trim() : null)
        ?? (typeof canvasJson?.title === 'string' && canvasJson.title.trim() ? canvasJson.title.trim() : null)
        ?? path.basename(resolvedDir);

      let existingMeta = null;
      for (const candidate of projectsBySlug.values()) {
        if (await samePath(candidate.projectDir, resolvedDir)) {
          existingMeta = candidate;
          break;
        }
      }

      const others = [...projectsBySlug.values()].filter(item => item !== existingMeta);
      const resolvedSlug = allocateSlugInList(resolvedDir, others, {
        explicitSlug,
        profileSlug,
        matchedSlug: existingMeta?.slug,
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
        isBuiltin: isBuiltin ?? existingMeta?.isBuiltin ?? await isBuiltinExampleProject(resolvedDir),
        lastUsedAt: lastUsedAt ?? existingMeta?.lastUsedAt ?? null,
        profileId: typeof profileJson?.id === 'string' ? profileJson.id : projectId,
      };
      projectsBySlug.set(resolvedSlug, meta);
      return meta;
    };
    const task = registerQueue.then(run, run);
    registerQueue = task.catch(() => {});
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
          projectDir: item.projectDir,
          profileDir: item.profileDir,
          slug: item.slug ?? undefined,
          title: item.title ?? undefined,
          isBuiltin: false,
          lastUsedAt: item.lastUsedAt,
        });
      } catch { /* 跳过无效或已损坏的登记项。 */ }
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
      resolveProfileDir: () => resolveEffectiveProfileDir(meta),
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
      isPublicReview: network.isPublicReview,
      cloudProject: cloudConfig.projects.get(meta.slug) ?? null,
      cloudConfig,
      overrideBytes: options.maxMediaBytes,
      localDefaultBytes: DEFAULT_MAX_VIDEO_BYTES,
      publicDefaultBytes: DEFAULT_PUBLIC_MAX_VIDEO_BYTES,
    });
    const media = createReviewMedia({
      projectDir: meta.projectDir,
      descDir,
      profileDir,
      homeDir: capturedMiyooHome,
      maxVideoBytes: maxMediaBytes,
      maxTotalBytes: options.maxMediaTotalBytes,
    });
    const snapshots = createBoardSnapshots();
    const { snapshotImages, snapshotAssets } = createSnapshotExternalProxies(options, network.isPublicReview);
    const identityStore = createIdentityStore(network.isPublicReview ? { isPublicReview: true, ...(options.identityStoreLimits ?? {}) } : undefined);
    const traffic = network.isPublicReview ? null : createTrafficRecorder();
    const mainCookieMirror = network.isPublicReview ? null : createMainCookieMirror();
    const mockHitTracker = createMockHitTracker();
    const cssCache = createSafeAreaCssCache();
    const reloadEpochs = createReloadEpochStore(options.reloadEpochOptions);
    let lastLoggedMismatch = null;
    const logProfileDiagnostics = diagnostics => {
      const mismatch = diagnostics?.find(item => item.code === 'PROJECT_MISMATCH');
      if (mismatch) {
        if (lastLoggedMismatch !== mismatch.message) {
          lastLoggedMismatch = mismatch.message;
          console.warn(`[miyoo-server] ${mismatch.message}`);
        }
      } else {
        lastLoggedMismatch = null;
      }
    };
    const load = async () => {
      const cloudProject = cloudConfig.projects.get(meta.slug) ?? null;
      if (network.isPublicReview) wsRegistry.disconnectStale(meta.slug, cloudProject);
      const data = await loadProject(meta.projectDir, resolveEffectiveProfileDir(meta), undefined, getHost(), events.previews.active(), meta.slug, {
        publicProtocol: network.publicProtocol,
        flatSubdomains: network.useFlatSubdomains,
        isPublicReview: network.isPublicReview,
        sessionSecret: network.isPublicReview ? cloudConfig.sessionSecret : null,
        cloudProfile: network.isPublicReview ? buildCloudProfile(cloudProject, meta.slug) : null,
      });
      mockHitTracker.syncEtag(data.etags?.mocks ?? null);
      if (network.useFlatSubdomains && data.routing) flatBoardRoutes.sync(meta.slug, data.routing);
      logProfileDiagnostics(data.diagnostics);
      return data;
    };
    const runtime = {
      meta,
      descDir,
      events,
      media,
      snapshots,
      snapshotImages,
      snapshotAssets,
      identityStore,
      traffic,
      mainCookieMirror,
      mockHitTracker,
      cssCache,
      reloadEpochs,
      validPageTokens,
      issuePageToken,
      verifyPageToken,
      load,
      lastActivity: Date.now(),
      async close() {
        events.close();
        identityStore?.close?.();
        mainCookieMirror?.clear();
        mockHitTracker.clear();
        cssCache.clear();
        reloadEpochs.clear();
        wsRegistry.disconnectProject(meta.slug);
        closeLedger({ projectDir: meta.projectDir, profileDir: resolveEffectiveProfileDir(meta) });
        await snapshots.close();
      },
    };
    runtimes.set(meta.slug, runtime);
    if (!network.isPublicReview) {
      await events.sessionsBridge.reloadDoc().catch(() => {});
      await reconcileProject(meta, {
        onMutated: events.notifyChangesUpdated,
        descDir,
        sessionsBridge: events.sessionsBridge,
        presenceHub: events.presence,
        hasActiveSseClients: () => events.clientCount() > 0,
        onObserverUpdate: events.emitThreadStream,
        onSessionReplaced: () => events.sessionsBridge?.reloadDoc?.().catch(() => {}),
      });
    }
    await events.prime();
    return runtime;
  };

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
  };
}
