import http from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ensureSafeProcessCwd, isMainEntry, safeEqualText } from './runtime-utils.mjs';
import { accessSync, constants, realpathSync } from 'node:fs';
import { lstat, realpath, readFile, mkdir, writeFile, unlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  CANVAS_HOSTNAME,
  allocateSlugInList,
  cleanRecentProjects,
  directoryExists,
  hasValidCanvasProject,
  isBuiltinExampleProject,
  readRecentProjects,
  samePath,
  verifyLockHolder,
} from './control.mjs';
import { loadProject } from './project.mjs';
import {
  DEFAULT_SERVER_PORT,
  isValidSlug,
  lockFilePath,
  miyooHome,
  profileDirFor,
  projectIdFor,
  resolveProjectLocation,
} from './project-location.mjs';
import { editDocument, writable } from './edits.mjs';
import { createLayoutGuard, handleLayoutGuardRoute } from './layout-guard.mjs';
import { handleAssetsRoute, serveAsset } from './assets.mjs';
import { handleChangesRequest, reconcileInterruptedBatches, resumePendingDirectWaits } from './changes.mjs';
import { handleConnectProxyRequest, matchConnectProxyRoute } from './connect-proxy.mjs';
import { createOrcaHostAdapter } from './host-wakeup.mjs';
import { createOrcaDirectManager } from './orca-direct.mjs';
import { createFrameContexts } from './frame-context.mjs';
import { createSafeAreaCssCache, frameSources, proxyRequest, proxyUpgrade, resolveProxyBoardContext, resolveProxyTarget } from './proxy.mjs';
import { buildAuthStateConnectSrc, createReloadEpochStore } from './proxy-auth-state.mjs';
import { boardSnapshot, createBoardSnapshots } from './board-snapshots.mjs';
import { createPageTokenStore, shouldIssuePageToken } from './snapshot-image.mjs';
import { createSnapshotExternalProxies } from './snapshot-asset.mjs';
import { createReviewMedia, DEFAULT_MAX_VIDEO_BYTES, DEFAULT_PUBLIC_MAX_VIDEO_BYTES } from './review-media.mjs';
import { handleOpenExternal } from './open-external.mjs';
import { createAskUserHub } from './ask-user.mjs';
import { buildProjectsListPayload, handleV14ProjectRoute, readJsonBodyLimited as readJsonBody, readOptionalJsonFile as readOptionalJson } from './v14-routes.mjs';
import { createAgentRegistry } from './agents.mjs';
import { createOrcaTitleResolvers, createProjectAgentSessionsBridge, readAgentSessionsEtag } from './agent-sessions-api.mjs';
import { announceWrite, createPresenceHub, handlePresence, validAgentId } from './presence.mjs';
import { createPreviewHub, handlePreviews } from './previews.mjs';
import { createIdentityStore } from './identities.mjs';
import { computeMocksEtag, createMockHitTracker, createTrafficRecorder } from './mock-engine.mjs';
import { buildScenarioProxyContext, createMainCookieMirror } from './proxy-scenarios.mjs';
import { handleScenariosRequest, matchScenariosRoute } from './scenarios-api.mjs';
import { createFlatBoardRouteIndex, handleLegacyProxyRedirect, parsePublicPort, resolveServerNetworkConfig } from './public-host.mjs';
import { assertValidPublicSessionSecret, buildCloudProfile, loadCloudConfig, resolveEffectiveMaxMediaBytes } from './cloud-config.mjs';
import { buildCanvasApiResponse, createDisabledLayoutGuard, sanitizePublicEditResponseBody } from './public-review-guard.mjs';
import { enforcePublicProjectAccess, enforcePublicRootAccess } from './public-auth.mjs';
import { createPublicWsRegistry, handleWsUpgradeRequest } from './public-ws-upgrade.mjs';
import { authorizePublicProxyHttp, redactHeadersAndSecrets } from './public-proxy-policy.mjs';
import { handlePublicSyncAnnotations } from './public-sync.mjs';
import { createRateLimiter } from './rate-limit.mjs';
import { createVoiceSummarizer, getServerVoiceRuntimeInfo } from './voice-summarize.mjs';
import { createBrowserSttManager } from './voice-browser-stt.mjs';
import { RUNTIME_VERSION } from './version.mjs';

const defaultPort = DEFAULT_SERVER_PORT;
function firstReadable(candidates, relFile, fallbackIndex = 0) {
  for (const dir of candidates) {
    try { accessSync(path.join(dir, relFile), constants.R_OK); return dir; } catch { /* 尝试下一候选目录。 */ }
  }
  return candidates.at(fallbackIndex);
}
const defaultProject = firstReadable([
  fileURLToPath(new URL('../test/fixtures/schema-v0/', import.meta.url)),
], path.join('canvas', 'canvas.json'), 0);
const resolveCanvasDist = () => firstReadable([
  process.env.MIYOO_CANVAS_DIST,
  fileURLToPath(new URL('../canvas-dist/', import.meta.url)),
  fileURLToPath(new URL('../canvas/dist/', import.meta.url)),
  fileURLToPath(new URL('../../canvas/dist/', import.meta.url)),
].filter(Boolean), 'index.html', -1);
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
};

const send = (response, status, body, headers = {}) => {
  const hasContentType = Object.keys(headers).some(key => key.toLowerCase() === 'content-type');
  const nextHeaders = typeof body === 'string' && !hasContentType
    ? { 'Content-Type': 'text/plain; charset=utf-8', ...headers }
    : headers;
  response.writeHead(status, nextHeaders);
  response.end(body);
};
const json = (response, status, body, headers) => send(response, status, JSON.stringify(body),
  { 'Content-Type': 'application/json; charset=utf-8', ...headers });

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
      if (error.code !== 'ENOENT') console.error('无法释放实例锁', error.message);
    }
  };
}

function projectEvents(descDir, { projectDir = null, profileDir = null, resolveProfileDir = null, layoutJournalDir = null, extraLayoutJournalDirs = [], projectId = null, hostAdapter = null, directManager = null, resolveSessionTitle = null, resolveSessionTitles = null, isPublicReview = false } = {}) {
  const clients = new Set();
  const broadcast = message => {
    for (const client of clients) {
      if (!client.write(message)) client.destroy();
    }
  };
  const presenceEvent = state => 'event: presence\ndata: ' + JSON.stringify(state) + '\n\n';
  const agentsEvent = state => 'event: agents\ndata: ' + JSON.stringify(state) + '\n\n';
  const previewsEvent = state => 'event: previews\ndata: ' + JSON.stringify(state) + '\n\n';
  const safeAreaEvent = state => 'event: safe-area-status\ndata: ' + JSON.stringify(state) + '\n\n';
  const changesEvent = state => 'event: changes\ndata: ' + JSON.stringify(state) + '\n\n';
  const layoutExternalEvent = state => 'event: layout-external-change\ndata: ' + JSON.stringify(state) + '\n\n';
  const askUserEvent = state => 'event: ask-user\ndata: ' + JSON.stringify(state) + '\n\n';
  const threadStreamEvent = state => 'event: thread-stream\ndata: ' + JSON.stringify(state) + '\n\n';
  const presence = createPresenceHub(state => broadcast(presenceEvent(state)));
  const askUser = createAskUserHub({ broadcast: state => broadcast(askUserEvent(state)) });
  let sessionsBridge = null;
  const agents = createAgentRegistry(() => broadcast(agentsEvent(sessionsBridge ? sessionsBridge.snapshot() : agents.snapshot())), {
    expectedProjectId: projectId, onRemove: id => (sessionsBridge ? sessionsBridge.handleAgentRemoved(id) : presence.removeIfPresent(id)), onHeartbeat: ({ agentId, sessionId }) => sessionsBridge?.handleAgentHeartbeat?.(agentId, sessionId), resolveSessionTitle, resolveSessionTitles, hasActiveClients: () => clients.size > 0,
  });
  const hasActiveAgent = () => (presence.snapshot()?.agents?.length ?? 0) > 0 || (agents.snapshot()?.agents?.length ?? 0) > 0;
  const layoutGuard = isPublicReview
    ? createDisabledLayoutGuard()
    : createLayoutGuard({ descDir, profileDir: layoutJournalDir ?? profileDir, extraProfileDirs: extraLayoutJournalDirs, hasActiveAgent, onChange: state => broadcast(layoutExternalEvent(state)) });
  if (!isPublicReview) void layoutGuard.prime();
  sessionsBridge = createProjectAgentSessionsBridge({
    projectDir, descDir, profileDir, projectId, agentRegistry: agents, hostAdapter, directManager, presenceHub: presence, layoutGuard,
    hasActiveClients: () => clients.size > 0,
    notifyChangesUpdated: () => { void poll(); }, broadcastAgents: state => broadcast(agentsEvent(state)),
  });
  const previews = createPreviewHub(state => broadcast(previewsEvent(state)));
  const oversized = new Set();
  const oversizedSnapshot = () => ({ oversizedServices: [...oversized] });
  let snapshot;
  let changesEtag;
  let sessionsEtag;
  let reading = false;
  async function readChangesEtag() {
    const file = path.join(descDir, 'changes.json');
    try {
      if ((await lstat(file)).isFile()) {
        return createHash('sha256').update(await readFile(file)).digest('hex');
      }
    } catch { /* 文件尚未创建或短暂不可读。 */ }
    return null;
  }
  async function poll() {
    if (!clients.size || reading) return;
    reading = true;
    try {
      const effectiveProfileDir = resolveProfileDir?.() ?? profileDir;
      const etagEntries = await Promise.all(writable.map(async name => {
        const file = path.join(descDir, name + '.json');
        try {
          if ((await lstat(file)).isFile()) {
            return [name, createHash('sha256').update(await readFile(file)).digest('hex')];
          }
        } catch { /* 文件在外部保存时可能短暂不存在。 */ }
        return [name, null];
      }));
      let profileEtag = null;
      if (effectiveProfileDir) {
        try {
          const pFile = path.join(effectiveProfileDir, 'profile.json');
          if ((await lstat(pFile)).isFile()) profileEtag = createHash('sha256').update(await readFile(pFile)).digest('hex');
        } catch { /* profile.json 可能尚未创建。 */ }
      }
      const mocksEtag = await computeMocksEtag(descDir).catch(() => null);
      const etags = Object.fromEntries([...etagEntries, ['profile', profileEtag], ['mocks', mocksEtag]]);
      const next = JSON.stringify(etags);
      if (next !== snapshot) {
        snapshot = next;
        broadcast('data: ' + snapshot + '\n\n');
      }
      if (!isPublicReview) {
        await layoutGuard.observe(etags.layout, etags.canvas);
        const nextChangesEtag = await readChangesEtag();
        if (nextChangesEtag !== changesEtag) { changesEtag = nextChangesEtag; broadcast(changesEvent({ etag: changesEtag })); }
        const nextSessionsEtag = await readAgentSessionsEtag(effectiveProfileDir);
        if (nextSessionsEtag !== sessionsEtag) {
          sessionsEtag = nextSessionsEtag;
          await sessionsBridge.reloadDoc();
          broadcast(agentsEvent(sessionsBridge.snapshot()));
        }
      }
    } finally {
      reading = false;
    }
  }
  const timer = setInterval(poll, 400).unref();
  return {
    presence,
    askUser,
    agents,
    sessionsBridge,
    previews,
    layoutGuard,
    oversizedServices: () => [...oversized],
    notifyChangesUpdated: () => { void poll(); },
    emitThreadStream(payload) {
      if (!payload || typeof payload !== 'object' || isPublicReview) return;
      const { sessionId: _omit, ...pub } = payload;
      broadcast(threadStreamEvent(pub));
    },
    markOversized(serviceId) {
      if (!serviceId || oversized.has(serviceId)) return;
      oversized.add(serviceId);
      broadcast(safeAreaEvent(oversizedSnapshot()));
    },
    clientCount: () => clients.size,
    connect(response) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      response.write('data: ' + (snapshot ?? 'null') + '\n\n');
      if (!isPublicReview) {
        response.write(presenceEvent(presence.snapshot()));
        response.write(agentsEvent(sessionsBridge.snapshot()));
        response.write(previewsEvent(previews.snapshot()));
        response.write(layoutExternalEvent(layoutGuard.snapshot()));
        const pendingAsks = askUser.listPending();
        response.write(askUserEvent({ type: 'snapshot', pending: pendingAsks }));
      }
      response.write(safeAreaEvent(oversizedSnapshot()));
      clients.add(response);
      response.on('close', () => {
        clients.delete(response);
        if (!isPublicReview && clients.size === 0) sessionsBridge.noteClientActivity?.();
      });
      if (!isPublicReview) sessionsBridge.noteClientActivity?.();
      void poll();
    },
    close() {
      clearInterval(timer);
      sessionsBridge.close();
      askUser.close();
      presence.close();
      agents.close();
      previews.close();
      for (const client of clients) client.end();
    },
  };
}

const validControlToken = safeEqualText;

export async function start(options = {}) {
  const network = resolveServerNetworkConfig(options);
  const {
    project = defaultProject,
    profile,
    port = defaultPort,
    lock = port > 0,
    idleMs = Number(process.env.MIYOO_IDLE_MS) || 0,
    hostAdapter = network.isPublicReview ? null : createOrcaHostAdapter(),
    directManager = network.isPublicReview ? { close() {} } : createOrcaDirectManager(),
  } = options;
  const cloudConfig = await loadCloudConfig(options);
  if (network.isPublicReview) assertValidPublicSessionSecret(cloudConfig.sessionSecret);
  const rateLimiter = createRateLimiter(options.rateLimits);
  const capturedMiyooHome = miyooHome(options.miyooHome);
  const voiceSummarizer = createVoiceSummarizer({ miyooHomeDir: capturedMiyooHome, ...options.voiceSummarizerOptions });
  const browserSttManager = createBrowserSttManager({ miyooHomeDir: capturedMiyooHome, ...options.browserSttOptions });
  const explicitProjectProvided = options.project !== undefined;
  const dist = options.dist ?? resolveCanvasDist();
  const controlToken = randomBytes(32).toString('hex');
  const serverInstanceId = randomUUID();
  let release, host, boundNetwork, idleTimer;
  let lastActivity = Date.now(), closing = false;
  const proxyResponses = new Set(), frames = createFrameContexts(), flatBoardRoutes = createFlatBoardRouteIndex(), wsRegistry = createPublicWsRegistry();

  const projectsBySlug = new Map();
  const runtimes = new Map();
  const reconciledProjects = new Set();
  const reconcileProject = async (meta, { onMutated = null, descDir = null, sessionsBridge = null, presenceHub = null, hasActiveSseClients = null, onObserverUpdate = null, onSessionReplaced = null } = {}) => {
    if (network.isPublicReview || reconciledProjects.has(meta.projectDir)) return;
    reconciledProjects.add(meta.projectDir);
    await reconcileInterruptedBatches({ projectDir: meta.projectDir, serverInstanceId }).catch(() => {});
    const onDirectSettled = ({ sessionId } = {}) => sessionsBridge?.clearLaunching?.(sessionId);
    await resumePendingDirectWaits({ projectDir: meta.projectDir, profileDir: resolveEffectiveProfileDir(meta), hostAdapter, directManager, onMutated, presenceHub, onDirectSettled, hasActiveSseClients, onObserverUpdate, onSessionReplaced }).catch(() => {});
    const canvasDoc = descDir && sessionsBridge ? await readOptionalJson(path.join(descDir, 'canvas.json')) : null;
    if (canvasDoc) await sessionsBridge.pruneOrphans(canvasDoc).catch(() => {}); if (sessionsBridge) await sessionsBridge.reconcileOrphanBuilding?.().catch(() => {});
  };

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
    const events = projectEvents(descDir, {
      projectDir: meta.projectDir, profileDir, resolveProfileDir: () => resolveEffectiveProfileDir(meta), layoutJournalDir: primaryJournalDir, extraLayoutJournalDirs, projectId: meta.projectId, hostAdapter, directManager, resolveSessionTitle, resolveSessionTitles, isPublicReview: network.isPublicReview,
    });
    const maxMediaBytes = resolveEffectiveMaxMediaBytes({
      isPublicReview: network.isPublicReview, cloudProject: cloudConfig.projects.get(meta.slug) ?? null, cloudConfig,
      overrideBytes: options.maxMediaBytes, localDefaultBytes: DEFAULT_MAX_VIDEO_BYTES, publicDefaultBytes: DEFAULT_PUBLIC_MAX_VIDEO_BYTES,
    });
    const media = createReviewMedia({
      projectDir: meta.projectDir, descDir, profileDir, homeDir: capturedMiyooHome,
      maxVideoBytes: maxMediaBytes, maxTotalBytes: options.maxMediaTotalBytes,
    });
    const snapshots = createBoardSnapshots(), { snapshotImages, snapshotAssets } = createSnapshotExternalProxies(options, network.isPublicReview);
    const identityStore = createIdentityStore(network.isPublicReview ? { isPublicReview: true, ...(options.identityStoreLimits ?? {}) } : undefined);
    const traffic = network.isPublicReview ? null : createTrafficRecorder(), mainCookieMirror = network.isPublicReview ? null : createMainCookieMirror(), mockHitTracker = createMockHitTracker(), cssCache = createSafeAreaCssCache(), reloadEpochs = createReloadEpochStore(options.reloadEpochOptions);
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
      const data = await loadProject(meta.projectDir, resolveEffectiveProfileDir(meta), undefined, host, events.previews.active(), meta.slug, {
        publicProtocol: network.publicProtocol,
        flatSubdomains: network.useFlatSubdomains,
        isPublicReview: network.isPublicReview, sessionSecret: network.isPublicReview ? cloudConfig.sessionSecret : null,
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
      snapshotImages, snapshotAssets,
      identityStore, traffic, mainCookieMirror, mockHitTracker, cssCache, reloadEpochs,
      validPageTokens,
      issuePageToken,
      verifyPageToken,
      load,
      lastActivity: Date.now(),
      async close() {
        events.close(); identityStore?.close?.(); mainCookieMirror?.clear(); mockHitTracker.clear(); cssCache.clear(); reloadEpochs.clear(); wsRegistry.disconnectProject(meta.slug);
        await snapshots.close();
      },
    };
    runtimes.set(meta.slug, runtime);
    if (!network.isPublicReview) {
      await events.sessionsBridge.reloadDoc().catch(() => {});
      await reconcileProject(meta, { onMutated: events.notifyChangesUpdated, descDir, sessionsBridge: events.sessionsBridge, presenceHub: events.presence, hasActiveSseClients: () => events.clientCount() > 0, onObserverUpdate: events.emitThreadStream, onSessionReplaced: () => events.sessionsBridge?.reloadDoc?.().catch(() => {}) });
    }
    return runtime;
  };

  const resolveRuntimeForProxyHost = async hostMatch => {
    const hostSlug = await flatBoardRoutes.resolveSlug(hostMatch, {
      projectsBySlug, getOrLoadRuntime, syncRegistry, allowRegistrySync: !network.isPublicReview,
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

  if (!network.isPublicReview) {
    try { await cleanRecentProjects({ miyooHomeDir: capturedMiyooHome }); }
    catch (error) { console.warn(`[miyoo-server] 清理项目登记表失败，已跳过继续启动: ${error?.message ?? error}`); }
    await syncRegistry();
  } else {
    for (const cfg of cloudConfig.projects.values()) {
      if (cfg.projectDir) await registerMeta({ projectDir: cfg.projectDir, profileDir: null, slug: cfg.slug, isBuiltin: false });
    }
  }
  let primaryMeta;
  if (explicitProjectProvided || projectsBySlug.size === 0) {
    const location = await resolveProjectLocation(project);
    primaryMeta = await registerMeta({
      projectDir: location.root,
      profileDir: network.isPublicReview ? null : (profile === undefined ? undefined : path.resolve(profile)),
      slug: options.slug,
      isBuiltin: await isBuiltinExampleProject(location.root),
    });
  } else {
    primaryMeta = projectsBySlug.values().next().value;
  }

  const listProjectsPayload = () => buildProjectsListPayload({ syncRegistry, getVisibleMetas, runtimes });

  const serveHtml = async (response, { pageToken = null, sources = "'none'", connectSources = null } = {}) => {
    const file = path.join(dist, 'index.html');
    let body = await readFile(file);
    const metas = [
      ...(network.isPublicReview ? ['<meta name="miyoo-server-mode" content="public-review">'] : []),
      ...(pageToken ? [`<meta name="miyoo-page-token" content="${pageToken}">`] : []),
    ];
    if (metas.length) {
      body = Buffer.from(
        body.toString('utf8').replace(/<head>/i, `<head>\n  ${metas.join('\n  ')}`),
        'utf8',
      );
    }
    return send(response, 200, body, {
      'Content-Type': types['.html'],
      'Content-Security-Policy': "default-src 'self'; " + (connectSources ? `connect-src ${connectSources}; ` : '') + "img-src 'self' data: blob: http: https:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-src " +
        sources + "; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
  };

  const handleProjectRequest = async (request, response, meta, subpath, rawSearch = '') => {
    const origin = boundNetwork.origin;
    let publicSession = null, releaseSse = null;
    if (network.isPublicReview) {
      const auth = await enforcePublicProjectAccess({
        request, response, slug: meta.slug, title: meta.title, subpath, rawSearch, projectConfig: cloudConfig.projects.get(meta.slug) ?? null,
        globalSecret: cloudConfig.sessionSecret, cookieDomain: network.baseDomain, syncToken: cloudConfig.syncToken,
        origin, secure: network.publicProtocol === 'https', rateLimiter, send, json, onLogout: key => { runtimes.get(meta.slug)?.identityStore?.evictVisitor?.(key); wsRegistry.disconnectVisitor(meta.slug, key); },
      });
      if (auth.handled) return;
      if (auth.unauthenticatedShell) return await serveHtml(response, { pageToken: null, sources: "'none'" });
      publicSession = auth.session;
      releaseSse = auth.releaseSse ?? null;
    }
    const rt = await getOrLoadRuntime(meta);
    rt.lastActivity = Date.now();
    if (network.isPublicReview && subpath === '/api/sync/annotations') {
      return await handlePublicSyncAnnotations(request, response, {
        rt, projectDir: meta.projectDir, descDir: rt.descDir, profileDir: resolveEffectiveProfileDir(meta),
        maxAnnotationItems: options.maxAnnotationItems, maxAnnotationBytes: options.maxAnnotationBytes, json,
      });
    }
    const projectBase = '/' + meta.slug + '/';

    if (subpath === '/api/frame-context') {
      return send(response, frames.bind(request, origin));
    }
    if (subpath === '/api/status') {
      if (request.method !== 'GET') return send(response, 405, '请求方法不受支持', { Allow: 'GET' });
      const fetchSite = request.headers['sec-fetch-site'];
      if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        return json(response, 403, { message: '禁止跨站访问状态接口' });
      }
      const data = await rt.load().catch(error => ({ diagnostics: [{ level: 'error', path: '/', code: 'LOAD_ERROR', message: error.message }] }));
      return json(response, 200, {
        ok: true,
        version: RUNTIME_VERSION,
        pid: process.pid,
        port: server.address().port,
        origin,
        slug: meta.slug,
        projectDir: meta.projectDir,
        profileDir: resolveEffectiveProfileDir(meta) ?? null,
        projectId: meta.projectId,
        boardCount: data.canvas?.scenes?.length ?? 0,
        services: data.routing?.summary?.services ?? [],
        diagnostics: data.diagnostics ?? [],
        frameHandshake: frames.stats(),
      });
    }
    if (subpath === '/api/board-snapshot') {
      const { status, body, headers } = await boardSnapshot(request, new URL(request.url, origin), origin, rt.load, rt.snapshots, { slug: meta.slug });
      return send(response, status, body, headers);
    }
    const reloadEpochMatch = /^\/api\/boards\/([^/]+)\/reload-epoch$/.exec(subpath);
    if (reloadEpochMatch) {
      return await rt.reloadEpochs.handleRoute(request, response, { boardId: reloadEpochMatch[1], origin, isPublicReview: network.isPublicReview, verifyPageToken: rt.verifyPageToken, load: rt.load, send, json });
    }
    if (subpath === '/api/snapshot-image' || subpath === '/api/snapshot-asset') {
      const { status, body, headers } = await (subpath === '/api/snapshot-image' ? rt.snapshotImages : rt.snapshotAssets).handle(request, origin, rt.load, { slug: meta.slug, verifyPageToken: rt.verifyPageToken, response });
      return send(response, status, body, headers);
    }
    if (subpath === '/api/open-external') {
      const { status, body, headers } = await handleOpenExternal(request, origin, { basePath: projectBase });
      return json(response, status, body, headers);
    }
    if (subpath === '/api/annotations/media') {
      return await rt.media.handle(request, response, origin, { verifyPageToken: rt.verifyPageToken, requirePageToken: network.isPublicReview });
    }
    if (subpath === '/api/voice/summarize') return await voiceSummarizer.handle(request, response, { origin, verifyPageToken: rt.verifyPageToken, isPublicReview: network.isPublicReview, selfPort: server.address()?.port ?? null });
    if (subpath === '/api/voice/stt-browser' || subpath.startsWith('/api/voice/stt-browser/')) return await browserSttManager.handle(request, response, subpath, { origin, verifyPageToken: rt.verifyPageToken, isPublicReview: network.isPublicReview });
    if (subpath === '/api/assets' || subpath === '/api/assets/cleanup') {
      const { status, body, headers } = await handleAssetsRoute(request, subpath, {
        projectDir: meta.projectDir, descDir: rt.descDir, origin, load: rt.load, readJson: readJsonBody,
      });
      return json(response, status, body, headers);
    }
    if (subpath === '/api/presence' || subpath.startsWith('/api/presence/')) {
      const leaseToken = request.headers['x-miyoo-agent-token'];
      const tokenAgent = leaseToken !== undefined ? rt.events.agents.getByLeaseToken(leaseToken) : null;
      if (leaseToken !== undefined && !tokenAgent) {
        return json(response, 403, { message: 'Agent 租约令牌缺失或无效' });
      }
      const { status, body, headers } = await handlePresence(rt.events.presence, request, subpath, origin, {
        overrideAgentId: tokenAgent?.agentId ?? null,
        defaultName: tokenAgent?.name ?? null,
        defaultColor: tokenAgent?.color ?? null,
        defaultAgentType: tokenAgent?.agentType ?? null,
        isProtectedAgentId: id => Boolean(rt.events.agents.getRoutingCandidate(id)),
      });
      if (status === 200 && request.method === 'POST' && body?.agent?.agentId) {
        rt.events.agents.recordActivity(body.agent.agentId, {
          boardId: body.agent.boardId ?? null,
          sceneId: body.agent.sceneId ?? null,
        });
      }
      return json(response, status, body, headers);
    }
    if (subpath === '/api/agents' || subpath.startsWith('/api/agents/')) {
      const { status, body, headers } = await rt.events.sessionsBridge.handleAgentsRoute(request, subpath, origin, {
        verifyPageToken: rt.verifyPageToken,
        readOptionalJson,
      });
      return json(response, status, body, headers);
    }
    if (subpath === '/api/previews' || subpath.startsWith('/api/previews/')) {
      const { status, body, headers } = await handlePreviews(rt.events.previews, request, subpath, {
        origin,
        host,
        load: rt.load,
      });
      return json(response, status, body, headers);
    }
    if (subpath === '/api/changes' || subpath.startsWith('/api/changes/')) {
      const presenceById = new Map(rt.events.presence.snapshot().agents.map(agent => [agent.agentId, agent]));
      await rt.events.sessionsBridge.reloadDoc().catch(() => {});
      const connectedAgents = rt.events.sessionsBridge.listRoutingCandidates().map(entry => {
        const live = presenceById.get(entry.agentId);
        return {
          ...entry,
          working: Boolean(live && live.action !== 'idle'),
          workingBoardId: live?.boardId ?? null,
          workingSceneId: live?.sceneId ?? null,
        };
      });
      const { status, body, headers } = await handleChangesRequest(request, {
        pathname: subpath,
        origin,
        projectDir: meta.projectDir,
        profileDir: resolveEffectiveProfileDir(meta),
        hostAdapter,
        directManager,
        serverInstanceId,
        verifyPageToken: rt.verifyPageToken,
        onMutated: rt.events.notifyChangesUpdated,
        onDirectSettled: ({ sessionId } = {}) => rt.events.sessionsBridge.clearLaunching(sessionId),
        hasActiveSseClients: () => rt.events.clientCount() > 0,
        onObserverUpdate: rt.events.emitThreadStream,
        onSessionReplaced: () => rt.events.sessionsBridge?.reloadDoc?.().catch(() => {}),
        media: rt.media,
        connectedAgents,
        presenceHub: rt.events.presence,
      });
      return json(response, status, body, headers);
    }
    if (matchConnectProxyRoute(subpath)) {
      const result = await handleConnectProxyRequest(request, {
        subpath,
        origin,
        meta,
        profileDir: resolveEffectiveProfileDir(meta),
        miyooHomeDir: capturedMiyooHome,
        verifyPageToken: rt.verifyPageToken,
        loadRuntime: rt.load,
        onMutated: rt.events.notifyChangesUpdated,
      });
      if (result) return json(response, result.status, result.body, result.headers);
    }
    if (matchScenariosRoute(subpath)) {
      const result = await handleScenariosRequest(request, {
        subpath, origin, meta, descDir: rt.descDir, profileDir: resolveEffectiveProfileDir(meta), miyooHomeDir: capturedMiyooHome,
        identityStore: rt.identityStore, traffic: rt.traffic, verifyPageToken: rt.verifyPageToken, readJson: readJsonBody, load: rt.load, onMutated: rt.events.notifyChangesUpdated,
      });
      if (result) return json(response, result.status, result.body, result.headers);
    }
    const v14Result = await handleV14ProjectRoute(request, subpath, {
      origin, meta, rt, profileDir: resolveEffectiveProfileDir(meta), isPublicReview: network.isPublicReview, readJsonBody, verifyControlToken: token => validControlToken(token, controlToken),
    });
    if (v14Result) return json(response, v14Result.status, v14Result.body, v14Result.headers);
    const layoutGuardResult = await handleLayoutGuardRoute(request, { subpath, origin, layoutGuard: rt.events.layoutGuard, onRestored: rt.events.notifyChangesUpdated });
    if (layoutGuardResult) return json(response, layoutGuardResult.status, layoutGuardResult.body, layoutGuardResult.headers);
    if (!['GET', 'PATCH'].includes(request.method)) return send(response, 405, '请求方法不受支持', { Allow: 'GET, PATCH' });
    if (request.method === 'PATCH') {
      const leaseToken = request.headers['x-miyoo-agent-token'];
      const tokenAgent = leaseToken !== undefined ? rt.events.agents.getByLeaseToken(leaseToken) : null;
      if (leaseToken !== undefined && !tokenAgent) {
        return json(response, 403, { message: 'Agent 租约令牌缺失或无效' });
      }
      const name = /^\/api\/(canvas|layout|annotations)$/.exec(subpath)?.[1];
      const { status, body, targets, changesMutated } = await editDocument(request, {
        projectDir: meta.projectDir, profileDir: resolveEffectiveProfileDir(meta), descDir: rt.descDir, name, origin, media: rt.media,
        verifyPageToken: rt.verifyPageToken, requirePageToken: network.isPublicReview,
        publicActor: network.isPublicReview && publicSession ? { viewerAuthorId: publicSession.viewerAuthorId } : null,
        skipChangesSync: network.isPublicReview, maxAnnotationItems: options.maxAnnotationItems, maxAnnotationBytes: options.maxAnnotationBytes,
      });
      if (status === 200 && body?.etag) rt.events.layoutGuard.recordKnownPatch(name, body.etag, body.data);
      const headerAgentId = request.headers['x-miyoo-agent'];
      const registeredConflict = !tokenAgent && validAgentId(headerAgentId) && Boolean(rt.events.agents.getRoutingCandidate(headerAgentId));
      const effectiveAgentId = tokenAgent?.agentId ?? (!registeredConflict && validAgentId(headerAgentId) ? headerAgentId : null);
      if (targets?.length && effectiveAgentId) {
        const boards = name === 'layout' ? (await rt.load().catch(() => null))?.canvas?.scenes : body.data.scenes;
        const boardId = targets.find(id => boards?.some(board => board.id === id));
        announceWrite(rt.events.presence, request.headers, boardId, tokenAgent);
        if (boardId) rt.events.agents.recordActivity(effectiveAgentId, { boardId });
      }
      if (changesMutated) {
        rt.events.notifyChangesUpdated?.();
      }
      const responseBody = network.isPublicReview && body
        ? sanitizePublicEditResponseBody(body, { knownDirs: [meta.projectDir, resolveEffectiveProfileDir(meta)].filter(Boolean) })
        : body;
      return json(response, status, responseBody, status === 413 ? { Connection: 'close' } : undefined);
    }
    if (subpath === '/api/canvas') {
      const { routing, ...data } = await rt.load();
      await rt.events.layoutGuard.observe(data.etags?.layout ?? null, data.etags?.canvas ?? null);
      const payload = buildCanvasApiResponse({
        data, routing, meta, oversizedServices: rt.events.oversizedServices(), maxMediaBytes: rt.media.maxVideoBytes,
        voiceRuntime: getServerVoiceRuntimeInfo({ env: options.voiceSummarizerOptions?.env ?? process.env, miyooHomeDir: options.voiceSummarizerOptions?.miyooHomeDir ?? capturedMiyooHome, serverMode: network.isPublicReview ? 'public-review' : 'local', detectLocalCli: options.voiceSummarizerOptions?.detectLocalCli }), browserStt: browserSttManager.getCanvasSummary({ isPublicReview: network.isPublicReview }),
        layoutExternalChange: rt.events.layoutGuard.snapshot(), isPublicReview: network.isPublicReview, session: publicSession, sessionSecret: network.isPublicReview ? cloudConfig.sessionSecret : null,
      });
      return json(response, data.canvas ? 200 : 422, payload);
    }
    if (subpath === '/api/events') {
      if (releaseSse) response.once('close', releaseSse);
      return rt.events.connect(response);
    }
    if (subpath.startsWith('/assets/')) return await serveAsset(response, rt.descDir, subpath.slice(8).split('/'), { send, types });
    if (subpath === '/') {
      const { routing, ...data } = await rt.load();
      const baseSources = routing ? frameSources(data, routing) : "'none'";
      const sources = boundNetwork.buildFrameSrcCsp(baseSources, meta.slug);
      const pageToken = shouldIssuePageToken(request) ? rt.issuePageToken() : null;
      return await serveHtml(response, { pageToken, sources, connectSources: routing ? buildAuthStateConnectSrc(routing) : null });
    }
    return send(response, 404, '路径不存在');
  };

  let close;
  const server = http.createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    const reqHost = request.headers.host ?? '';
    const hostMatch = boundNetwork ? boundNetwork.matchHost(reqHost) : { kind: 'invalid' };
    const isMainHost = hostMatch.kind === 'main';
    if (!host || hostMatch.kind === 'invalid') {
      return send(response, 421, boundNetwork ? `Host 不匹配，请使用 ${boundNetwork.origin}` : 'Host 不匹配');
    }
    if (!release) return send(response, 503, '服务正在启动');
    const qIdx = request.url.indexOf('?');
    const rawPath = qIdx === -1 ? request.url : request.url.slice(0, qIdx);
    const rawSearch = qIdx === -1 ? '' : request.url.slice(qIdx + 1);
    let pathname;
    try {
      pathname = decodeURIComponent(rawPath);
    } catch {
      return send(response, 400, '请求路径无效');
    }
    if (pathname === '/api/frame-context') {
      if (!isMainHost) return send(response, 421);
      if (network.isPublicReview) return json(response, 403, { ok: false, code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止访问该接口' });
      return send(response, frames.bind(request, boundNetwork.origin));
    }
    if (!isMainHost) {
      lastActivity = Date.now();
      if (/^\/api\/(?:annotations\/media|open-external|board-snapshot|snapshot-(?:image|asset)|status|shutdown)$|^\/api\/(?:projects|changes|previews|boards|identities|mocks)(?:\/|$)|^\/[a-z0-9-]+\/api\/(?:boards\/|identities(?:\/|$)|mocks(?:\/|$)|snapshot-(?:image|asset)$)/.test(pathname)) {
        return send(response, 421, `Host 不匹配，请使用 ${boundNetwork.origin}`);
      }
      if (hostMatch.kind === 'legacy-proxy') {
        return handleLegacyProxyRedirect({ request, response, hostMatch, network, host, boundNetwork, resolveRuntimeForLegacyHost, send });
      }
      proxyResponses.add(response);
      response.once('close', () => proxyResponses.delete(response));
      try {
        const rt = await resolveRuntimeForProxyHost(hostMatch);
        if (!rt) return send(response, network.isPublicReview ? 401 : 421, network.isPublicReview ? '请先通过项目口令验证' : `Host 不匹配，请使用 ${boundNetwork.origin}`);
        const publicSession = network.isPublicReview ? authorizePublicProxyHttp({
          request, response, slug: rt.meta.slug, projectConfig: cloudConfig.projects.get(rt.meta.slug) ?? null, globalSecret: cloudConfig.sessionSecret, rateLimiter, send, json,
        }) : null;
        if (network.isPublicReview && !publicSession) return;
        rt.lastActivity = Date.now();
        const loaded = await rt.load();
        const { routing } = loaded;
        const resolved = resolveProxyTarget(routing, hostMatch.canonicalHost, rt.events.previews.active());
        if (resolved.kind === 'preview-offline') return send(response, 503, '预览未登记或已下线');
        if (resolved.kind === 'invalid') return send(response, 421, `Host 不匹配，请使用 ${boundNetwork.origin}`);
        const resolvedBoardContext = resolveProxyBoardContext(loaded, resolved.service, resolved.preview, request.url, request.headers.referer, resolved.board?.id);
        const boardContext = {
          ...resolvedBoardContext,
          ...buildScenarioProxyContext({ resolved, routing, identityStore: rt.identityStore, traffic: rt.traffic, mainCookieMirror: rt.mainCookieMirror, mockHitTracker: rt.mockHitTracker, publicSession, isPublicReview: network.isPublicReview }),
          trafficBoardId: resolved.board?.id || resolvedBoardContext.boardId || null,
          isIsolatedBoardSubdomain: Boolean(resolved.board?.id),
          bypassStaticCache: rt.reloadEpochs.isActive({ serviceId: resolved.service.id, boardId: resolved.board?.id ?? null, resolvedBoardId: resolvedBoardContext.boardId || null, requestUrl: request.url, referer: request.headers.referer ?? '', isIsolatedSubdomain: Boolean(resolved.board?.id) }),
          isPublicReview: network.isPublicReview,
          cssCache: rt.cssCache,
          frames,
          resolveFrame: id => resolveProxyBoardContext(loaded, resolved.service, resolved.preview, request.url, null, id),
          onOversized: serviceId => rt.events.markOversized(serviceId),
          onAuthChanged: (serviceId, includeShared, meta) => (meta?.isolatedBoardId ? rt.snapshots.invalidateBoard?.(meta.isolatedBoardId) : rt.snapshots.notifyAuthChanged?.(serviceId, includeShared)),
        };
        return proxyRequest(request, response, resolved.service, routing, boardContext);
      } catch {
        if (response.headersSent) return response.destroy();
        return send(response, 502, '无法加载代理服务');
      }
    }
    try {
      if (network.isPublicReview && enforcePublicRootAccess({ request, response, pathname, send, json })) return;
      if (pathname === '/api/status') {
        if (request.method !== 'GET') return send(response, 405, '请求方法不受支持', { Allow: 'GET' });
        const fetchSite = request.headers['sec-fetch-site'];
        if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
          return json(response, 403, { message: '禁止跨站访问状态接口' });
        }
        const primaryRt = primaryMeta ? await getOrLoadRuntime(primaryMeta).catch(() => null) : null;
        const data = primaryRt
          ? await primaryRt.load().catch(error => ({ diagnostics: [{ level: 'error', path: '/', code: 'LOAD_ERROR', message: error.message }] }))
          : { diagnostics: [] };
        const projects = await listProjectsPayload();
        return json(response, 200, {
          ok: true,
          version: RUNTIME_VERSION,
          pid: process.pid,
          port: server.address().port,
          origin: boundNetwork.origin,
          slug: primaryMeta?.slug ?? null,
          projectDir: primaryMeta?.projectDir ?? null,
          profileDir: primaryMeta ? resolveEffectiveProfileDir(primaryMeta) ?? null : null,
          projectId: primaryMeta?.projectId ?? null,
          boardCount: data.canvas?.scenes?.length ?? 0,
          services: data.routing?.summary?.services ?? [],
          diagnostics: data.diagnostics ?? [],
          projects,
        });
      }
      if (pathname === '/api/shutdown') {
        if (request.method !== 'POST') return send(response, 405, '请求方法不受支持', { Allow: 'POST' });
        if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) {
          return json(response, 403, { message: '禁止浏览器来源调用关闭接口' });
        }
        if (!validControlToken(request.headers['x-miyoo-control-token'], controlToken)) {
          return json(response, 403, { message: '控制令牌无效' });
        }
        response.once('finish', () => { void close(); });
        return json(response, 200, { ok: true, pid: process.pid });
      }
      if (pathname === '/api/projects') {
        if (request.method !== 'GET') return send(response, 405, '请求方法不受支持', { Allow: 'GET' });
        const fetchSite = request.headers['sec-fetch-site'];
        if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
          return json(response, 403, { message: '禁止跨站访问项目列表接口' });
        }
        return json(response, 200, { ok: true, projects: await listProjectsPayload() });
      }
      if (pathname === '/api/projects/register') {
        if (request.method !== 'POST') return send(response, 405, '请求方法不受支持', { Allow: 'POST' });
        if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) {
          return json(response, 403, { message: '禁止浏览器来源调用项目登记接口' });
        }
        if (lock && !validControlToken(request.headers['x-miyoo-control-token'], controlToken)) {
          return json(response, 403, { message: '控制令牌无效' });
        }
        const body = await readJsonBody(request);
        if (!body?.projectDir || typeof body.projectDir !== 'string') {
          return json(response, 400, { message: '缺少 projectDir' });
        }
        let meta;
        try {
          meta = await registerMeta({
            projectDir: body.projectDir,
            profileDir: body.profileDir ?? null,
            slug: body.slug,
            title: body.title,
          });
        } catch (error) {
          if (error?.code === 'SLUG_CONFLICT') {
            return json(response, 409, { ok: false, code: 'SLUG_CONFLICT', message: error.message });
          }
          throw error;
        }
        await reconcileProject(meta);
        return json(response, 200, {
          ok: true,
          project: {
            slug: meta.slug,
            projectId: meta.projectId,
            projectDir: meta.projectDir,
            profileDir: meta.profileDir,
            title: meta.title,
            url: `/${meta.slug}/`,
          },
        });
      }

      lastActivity = Date.now();
      if (pathname === '/') {
        if (request.method !== 'GET') return send(response, 405, '请求方法不受支持', { Allow: 'GET' });
        if (rawSearch && new URLSearchParams(rawSearch).get('scene')) {
          if (projectsBySlug.size === 0) await syncRegistry();
          const visible = await getVisibleMetas();
          if (visible.length === 1) {
            response.writeHead(302, { Location: `/${visible[0].slug}/?${rawSearch}` });
            return response.end();
          }
        }
        return await serveHtml(response);
      }
      if (pathname.startsWith('/api/')) {
        return json(response, 404, {
          ok: false,
          code: 'LEGACY_CLIENT',
          message: '画布已升级为多项目按短名分路径（/<slug>/api/...），请升级插件并刷新页面',
        });
      }
      if (/^\/ui\/[\w.-]+\.(?:js|css|svg|png|woff2?|ttf)$/.test(pathname)) {
        if (request.method !== 'GET') return send(response, 405, '请求方法不受支持', { Allow: 'GET' });
        const file = path.join(dist, pathname.slice(4));
        const body = await readFile(file);
        const workerExtra = !network.isPublicReview && pathname === '/ui/voice-stt-worker.js' ? " script-src 'self' 'wasm-unsafe-eval';" : '';
        return send(response, 200, body, { 'Content-Type': types[path.extname(file)], 'Content-Security-Policy': `default-src 'self';${workerExtra} img-src 'self' data: blob: http: https:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'` });
      }

      const slugMatch = /^\/([^/]+)(\/.*)?$/.exec(pathname);
      if (slugMatch) {
        const slug = slugMatch[1];
        const hasTrailing = slugMatch[2] !== undefined;
        const subpath = slugMatch[2] || '/';
        let meta = projectsBySlug.get(slug);
        if (!meta && !network.isPublicReview) { await syncRegistry(); meta = projectsBySlug.get(slug); }
        if (!meta) return send(response, 404, '项目不存在');
        if (!hasTrailing && request.method === 'GET') {
          response.writeHead(302, { Location: '/' + slug + '/' + (rawSearch ? '?' + rawSearch : '') });
          return response.end();
        }
        return await handleProjectRequest(request, response, meta, subpath, rawSearch);
      }
      return send(response, 404, '路径不存在');
    } catch (error) {
      if (response.headersSent) return response.destroy();
      if (error.status === 413) return json(response, 413, { message: error.message }, { Connection: 'close' });
      if (error.code === 'ENOENT') return send(response, 404, '文件不存在');
      console.error(redactHeadersAndSecrets(error.message));
      return send(response, 500, '文件操作失败');
    }
  });
  const upgrades = new Set();
  server.on('upgrade', (request, socket, head) => void handleWsUpgradeRequest({
    request, socket, head, boundNetwork, release, network, cloudConfig, rateLimiter,
    resolveRuntimeForProxyHost, resolveProxyTarget, proxyUpgrade, wsRegistry, upgrades,
  }));

  close = async () => {
    if (closing) return;
    closing = true;
    clearInterval(idleTimer);
    directManager.close();
    await browserSttManager.cancelDownload().catch(() => {});
    for (const rt of runtimes.values()) {
      await rt.close().catch(() => {});
    }
    runtimes.clear();
    frames.close();
    for (const response of proxyResponses) response.destroy();
    wsRegistry.closeAll();
    for (const socket of upgrades) socket.destroy();
    if (server.listening) {
      server.closeIdleConnections?.();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    await release?.();
  };

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, network.bindHost, resolve);
    });
    const boundPort = server.address().port;
    boundNetwork = network.bind(boundPort);
    host = boundNetwork.host;
    release = lock
      ? await acquireLock(boundPort, {
          version: RUNTIME_VERSION,
          projectDir: primaryMeta?.projectDir ?? null,
          profileDir: primaryMeta?.profileDir ?? null,
          projectId: primaryMeta?.projectId ?? null,
          slug: primaryMeta?.slug ?? null,
          token: controlToken,
        }, capturedMiyooHome)
      : async () => {};
    // 监听或实例锁失败的进程不得参与项目批次恢复。
    for (const meta of projectsBySlug.values()) await reconcileProject(meta);
    const projectIdleMs = Number.isFinite(idleMs) && idleMs > 0 ? idleMs : 300000;
    const interval = Math.min(5000, Math.max(200, Math.floor(projectIdleMs / 4)));
    idleTimer = setInterval(() => {
      const now = Date.now();
      for (const [slug, rt] of runtimes) {
        if (rt.events.clientCount() === 0 && now - rt.lastActivity > projectIdleMs) {
          runtimes.delete(slug);
          void rt.close().catch(() => {});
        }
      }
      if (Number.isFinite(idleMs) && idleMs > 0) {
        let totalClients = 0;
        for (const rt of runtimes.values()) {
          totalClients += rt.events.clientCount();
        }
        if (totalClients === 0 && now - lastActivity > idleMs) {
          void close();
        }
      }
    }, interval).unref();
  } catch (error) {
    clearInterval(idleTimer);
    directManager.close();
    for (const rt of runtimes.values()) {
      await rt.close().catch(() => {});
    }
    runtimes.clear();
    if (server.listening) server.close();
    throw error;
  }
  return {
    server,
    directManager,
    port: server.address().port,
    origin: boundNetwork.origin,
    slug: primaryMeta?.slug ?? null,
    projectDir: primaryMeta?.projectDir ?? null,
    profileDir: primaryMeta?.profileDir ?? null,
    projectId: primaryMeta?.projectId ?? null,
    controlToken,
    close,
  };
}

async function main() {
  ensureSafeProcessCwd();
  const dist = resolveCanvasDist();
  await readFile(path.join(dist, 'index.html'));
  const { values } = parseArgs({
    options: {
      project: { type: 'string' },
      profile: { type: 'string' },
      port: { type: 'string' },
      'public-port': { type: 'string' },
      lock: { type: 'boolean' },
      'idle-ms': { type: 'string' },
    },
  });
  const rawPort = values.port ?? (process.env.MIYOO_PORT?.trim() ? process.env.MIYOO_PORT.trim() : undefined);
  const port = rawPort === undefined ? defaultPort : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口无效');
  const publicPort = values['public-port'] !== undefined
    ? parsePublicPort(values['public-port'], '--public-port')
    : (process.env.MIYOO_PUBLIC_PORT?.trim()
      ? parsePublicPort(process.env.MIYOO_PUBLIC_PORT.trim(), 'MIYOO_PUBLIC_PORT')
      : undefined);
  const idleMs = values['idle-ms'] === undefined ? (Number(process.env.MIYOO_IDLE_MS) || 0) : Number(values['idle-ms']);
  const app = await start({
    project: values.project,
    profile: values.profile,
    port,
    ...(publicPort !== undefined ? { publicPort } : {}),
    lock: values.lock || (port > 0 && process.env.MIYOO_SERVER_MODE?.trim().toLowerCase() !== 'public-review'),
    idleMs,
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close());
  console.log('画板服务 ' + app.origin);
}

if (isMainEntry(import.meta.url)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
