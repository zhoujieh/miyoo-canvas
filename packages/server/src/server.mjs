// @ts-check
import { randomBytes, randomUUID } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { disposeQuietly } from '@miyoo/schema/errors';
import { agentsHostDomain } from './domains/agents-host/index.mjs';
import { changesDomain } from './domains/changes/index.mjs';
import { collabDomain } from './domains/collab/index.mjs';
import {
  acquireLock,
  cleanRecentProjects,
  createCanvasShellRenderer,
  createProjectRegistryManager,
  createProjectRequestHandler,
  createServerControlRouteHandler,
  createServerProxyDispatcher,
  DEFAULT_SERVER_PORT,
  EFFECTIVE_RUNTIME_VERSION,
  ensureSafeProcessCwd,
  isBuiltinExampleProject,
  isMainEntry,
  kernelDomain,
  miyooHome,
  resolveProjectLocation,
  safeEqualText,
  sendHttpResponse,
  sendJsonResponse,
  STATIC_MIME_TYPES,
} from './domains/kernel/index.mjs';
import { proxySnapshotDomain } from './domains/proxy-snapshot/index.mjs';
import {
  assertValidPublicSessionSecret,
  createPublicAdminHandler,
  enforceZeroTrustRoute,
  loadCloudConfig,
  parsePublicPort,
  redactHeadersAndSecrets,
  redactOutboundPayload,
  resolveServerNetworkConfig,
  securityPublicDomain,
  TRUST_DOMAINS,
} from './domains/security-public/index.mjs';
import { createDomainServiceContainer } from './domains/service-container.mjs';
import {
  appendOpLog,
  closeAllLedgers,
  createProjectStateEngine,
  getOpLogSince,
  listOpLog,
  storageDomain,
} from './domains/storage/index.mjs';
import { surfacesDomain } from './domains/surfaces/index.mjs';
import { voiceDomain } from './domains/voice/index.mjs';

export {
  acquireLock,
  appendOpLog,
  closeAllLedgers,
  createProjectStateEngine,
  enforceZeroTrustRoute,
  getOpLogSince,
  listOpLog,
  redactOutboundPayload,
  TRUST_DOMAINS,
};

const SERVER_DOMAINS = Object.freeze([
  storageDomain,
  securityPublicDomain,
  proxySnapshotDomain,
  agentsHostDomain,
  voiceDomain,
  surfacesDomain,
  collabDomain,
  changesDomain,
  kernelDomain,
]);

/**
 * @param {string[]} candidates
 * @param {string} relFile
 * @param {number} [fallbackIndex]
 */
function firstReadable(candidates, relFile, fallbackIndex = 0) {
  for (const dir of candidates) {
    try {
      accessSync(path.join(dir, relFile), constants.R_OK);
      return dir;
    } catch { /* 尝试下一候选目录 */ }
  }
  return candidates.at(fallbackIndex);
}

const defaultProject = firstReadable(
  [fileURLToPath(new URL('../test/fixtures/schema-v0/', import.meta.url))],
  path.join('canvas', 'canvas.json'),
  0,
);
const resolveCanvasDist = () => firstReadable(
  [
    process.env.MIYOO_CANVAS_DIST,
    fileURLToPath(new URL('../canvas-dist/', import.meta.url)),
    fileURLToPath(new URL('../canvas/dist/', import.meta.url)),
    fileURLToPath(new URL('../../canvas/dist/', import.meta.url)),
  ].filter(/** @param {string | undefined} v @returns {v is string} */ v => Boolean(v)),
  'index.html',
  -1,
);

/** @param {Record<string, any>} ctx */
async function bootstrapRegisteredProjects(ctx) {
  const {
    network, cloudConfig, capturedMiyooHome, explicitProjectProvided,
    project, profile, options, registry,
  } = ctx;
  if (!network.isPublicReview) {
    try {
      await cleanRecentProjects({ miyooHomeDir: capturedMiyooHome });
    } catch (error) {
      console.warn(`[miyoo-server] 清理项目登记表失败，已跳过继续启动: ${redactHeadersAndSecrets(/** @type {any} */ (error)?.message ?? String(error))}`);
    }
    await registry.syncRegistry();
  } else {
    for (const cfg of cloudConfig.projects.values()) {
      if (cfg.projectDir) await registry.registerMeta({ projectDir: cfg.projectDir, profileDir: null, slug: cfg.slug, isBuiltin: false });
    }
  }
  if (explicitProjectProvided || registry.projectsBySlug.size === 0) {
    const location = await resolveProjectLocation(project);
    return registry.registerMeta({
      projectDir: location.root,
      profileDir: network.isPublicReview ? null : (profile === undefined ? undefined : path.resolve(profile)),
      slug: options.slug,
      isBuiltin: await isBuiltinExampleProject(location.root),
    });
  }
  return registry.projectsBySlug.values().next().value;
}

/** @param {import('node:http').Server} server */
async function closeHttpServerGracefully(server) {
  if (!server.listening) return;
  server.closeIdleConnections?.();
  /** @type {NodeJS.Timeout | undefined} */ let forceCloseTimer;
  /** @type {NodeJS.Timeout | undefined} */ let timeoutTimer;
  try {
    await new Promise((resolve, reject) => {
      server.close(error => (error ? reject(error) : resolve(undefined)));
      forceCloseTimer = setTimeout(() => server.closeAllConnections?.(), 300);
      forceCloseTimer.unref?.();
      timeoutTimer = setTimeout(() => {
        server.closeAllConnections?.();
        resolve(undefined);
      }, 1500);
      timeoutTimer.unref?.();
    });
  } finally {
    clearTimeout(forceCloseTimer);
    clearTimeout(timeoutTimer);
  }
}

/** @param {Record<string, any>} ctx */
function startIdleEvictionLoop(ctx) {
  const { idleMs, runtimes, domainContainer, getLastActivity, close } = ctx;
  const projectIdleMs = Number.isFinite(idleMs) && idleMs > 0 ? idleMs : 300000;
  const interval = Math.min(5000, Math.max(200, Math.floor(projectIdleMs / 4)));
  return setInterval(() => {
    const now = Date.now();
    void domainContainer.idleTick(now);
    for (const [slug, rt] of runtimes) {
      if (rt.events.clientCount() === 0 && now - rt.lastActivity > projectIdleMs) {
        runtimes.delete(slug);
        void disposeQuietly(() => rt.close());
      }
    }
    if (Number.isFinite(idleMs) && idleMs > 0) {
      let totalClients = 0;
      for (const rt of runtimes.values()) totalClients += rt.events.clientCount();
      if (totalClients === 0 && now - getLastActivity() > idleMs) void close();
    }
  }, interval).unref();
}

/** @param {Record<string, any>} ctx */
async function bindAndActivateServer(ctx) {
  const {
    server, port, lock, idleMs, network, primaryMeta, controlToken,
    capturedMiyooHome, registry, domainContainer, state, close,
  } = ctx;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, network.bindHost, () => resolve(undefined));
    });
    const addr = server.address();
    state.boundPort = addr && typeof addr === 'object' ? addr.port : port;
    state.boundNetwork = network.bind(state.boundPort);
    state.host = state.boundNetwork.host;
    state.release = lock
      ? await acquireLock(state.boundPort, {
          version: EFFECTIVE_RUNTIME_VERSION, projectDir: primaryMeta?.projectDir ?? null,
          profileDir: primaryMeta?.profileDir ?? null, projectId: primaryMeta?.projectId ?? null,
          slug: primaryMeta?.slug ?? null, token: controlToken,
        }, capturedMiyooHome)
      : async () => {};
    for (const meta of registry.projectsBySlug.values()) await registry.reconcileProject(meta);
    state.idleTimer = startIdleEvictionLoop({
      idleMs, runtimes: registry.runtimes, domainContainer, getLastActivity: () => state.lastActivity, close,
    });
  } catch (error) {
    clearInterval(state.idleTimer);
    for (const rt of registry.runtimes.values()) await disposeQuietly(() => rt.close());
    registry.runtimes.clear();
    await domainContainer.dispose();
    await disposeQuietly(() => registry.closeSharedResources());
    if (server.listening) server.close();
    throw error;
  }
}

/** @param {Record<string, any>} ctx */
function createServerCloser({ state, registry, domainContainer, proxyDispatcher, getServer }) {
  return async () => {
    if (state.closing) return;
    state.closing = true;
    clearInterval(state.idleTimer);
    for (const rt of registry.runtimes.values()) await disposeQuietly(() => rt.close());
    registry.runtimes.clear();
    await domainContainer.dispose();
    await disposeQuietly(() => registry.closeSharedResources());
    proxyDispatcher.closeAll();
    try { await closeHttpServerGracefully(getServer()); }
    finally { await state.release?.(); }
  };
}

/** @param {Record<string, any>} [options] */
export async function start(options = {}) {
  const network = resolveServerNetworkConfig(options);
  const {
    project = defaultProject,
    profile,
    port = DEFAULT_SERVER_PORT,
    lock = port > 0,
    idleMs = Number(process.env.MIYOO_IDLE_MS) || 0,
  } = options;
  const cloudConfig = await loadCloudConfig(options);
  if (network.isPublicReview) assertValidPublicSessionSecret(cloudConfig.sessionSecret);
  const capturedMiyooHome = miyooHome(options.miyooHome);
  const dist = options.dist ?? resolveCanvasDist();
  const controlToken = randomBytes(32).toString('hex');
  const serverInstanceId = randomUUID();
  const domainContainer = createDomainServiceContainer(SERVER_DOMAINS, {
    network, cloudConfig, capturedMiyooHome, options,
  });

  const hostAdapter = domainContainer.get('hostAdapter');
  const directManager = domainContainer.get('directManager');
  const rateLimiter = domainContainer.get('rateLimiter');
  const frames = domainContainer.get('frames');
  const wsRegistry = domainContainer.get('wsRegistry');

  const state = {
    /** @type {(() => Promise<void>) | undefined} */ release: undefined,
    /** @type {string | undefined} */ host: undefined,
    /** @type {any} */ boundNetwork: undefined,
    boundPort: port,
    /** @type {NodeJS.Timeout | undefined} */ idleTimer: undefined,
    lastActivity: Date.now(),
    closing: false,
  };

  const registry = createProjectRegistryManager({
    network, cloudConfig, capturedMiyooHome, serverInstanceId, hostAdapter, directManager,
    validControlToken: safeEqualText, getHost: () => state.host,
    flatBoardRoutes: domainContainer.get('flatBoardRoutes'), wsRegistry,
    getSharedSnapshotRenderer: () => domainContainer.get('sharedSnapshotRenderer'),
    onProjectClose: (/** @type {any} */ meta) => domainContainer.unloadProject(meta),
    options,
  });
  const primaryMeta = await bootstrapRegisteredProjects({
    network, cloudConfig, capturedMiyooHome, explicitProjectProvided: options.project !== undefined,
    project, profile, options, registry,
  });

  /** @type {import('node:http').Server} */ let server;
  const serveHtml = createCanvasShellRenderer({ dist, isPublicReview: network.isPublicReview });
  const handleProjectRequest = createProjectRequestHandler({
    network,
    cloudConfig,
    domainContainer,
    security: { controlToken, validControlToken: safeEqualText, rateLimiter },
    services: {
      hostAdapter, directManager, frames, wsRegistry,
      get voiceSummarizer() { return domainContainer.get('voiceSummarizer'); },
      get browserSttManager() { return domainContainer.get('browserSttManager'); },
    },
    runtime: {
      capturedMiyooHome, serverInstanceId, runtimes: registry.runtimes,
      getOrLoadRuntime: registry.getOrLoadRuntime,
      resolveEffectiveProfileDir: registry.resolveEffectiveProfileDir,
      getBoundNetwork: () => state.boundNetwork, getHost: () => state.host,
      getServerPort: () => {
        const addr = server?.address();
        return addr && typeof addr === 'object' ? addr.port : null;
      },
    },
    http: { serveHtml, send: sendHttpResponse, json: sendJsonResponse, types: STATIC_MIME_TYPES },
    options,
  });

  const publicAdminHandler = createPublicAdminHandler({
    network, cloudConfig, rateLimiter, capturedMiyooHome,
    trustProxy: cloudConfig.trustProxy !== false,
    projectsBySlug: registry.projectsBySlug, runtimes: registry.runtimes, wsRegistry,
    getBoundNetwork: () => state.boundNetwork, send: sendHttpResponse, json: sendJsonResponse,
  });
  const proxyDispatcher = createServerProxyDispatcher({
    network, cloudConfig, rateLimiter, frames, wsRegistry,
    resolveRuntimeForProxyHost: registry.resolveRuntimeForProxyHost,
    resolveRuntimeForLegacyHost: registry.resolveRuntimeForLegacyHost,
    getBoundNetwork: () => state.boundNetwork, getHost: () => state.host, getRelease: () => state.release,
    touchActivity: () => { state.lastActivity = Date.now(); },
    send: sendHttpResponse, json: sendJsonResponse, options,
  });

  const close = createServerCloser({
    state, registry, domainContainer, proxyDispatcher, getServer: () => server,
  });
  server = http.createServer(createServerControlRouteHandler({
    network, dist, lock, controlToken, validControlToken: safeEqualText, capturedMiyooHome,
    primaryMeta, registry, frames, boardCountCache: domainContainer.get('boardCountCache'),
    subprocessSupervisor: domainContainer.get('subprocessSupervisor'),
    publicAdminHandler, handleProjectRequest, proxyDispatcher, serveHtml,
    getBoundNetwork: () => state.boundNetwork, getHost: () => state.host,
    getBoundPort: () => {
      const addr = server.address();
      return addr && typeof addr === 'object' ? addr.port : state.boundPort;
    },
    getRelease: () => state.release,
    touchActivity: () => { state.lastActivity = Date.now(); },
    requestClose: () => close(),
  }));
  proxyDispatcher.attachUpgradeHandler(server);

  await bindAndActivateServer({
    server, port, lock, idleMs, network, primaryMeta, controlToken,
    capturedMiyooHome, registry, domainContainer, state, close,
  });

  return {
    server, directManager, port: state.boundPort, origin: state.boundNetwork.origin,
    slug: primaryMeta?.slug ?? null, projectDir: primaryMeta?.projectDir ?? null,
    profileDir: primaryMeta?.profileDir ?? null, projectId: primaryMeta?.projectId ?? null,
    controlToken, close,
  };
}

async function main() {
  ensureSafeProcessCwd();
  const dist = resolveCanvasDist() ?? '';
  await readFile(path.join(dist, 'index.html'));
  const { values } = parseArgs({
    options: {
      project: { type: 'string' }, profile: { type: 'string' }, port: { type: 'string' },
      'public-port': { type: 'string' }, lock: { type: 'boolean' }, 'idle-ms': { type: 'string' },
    },
  });
  const rawPort = values.port ?? (process.env.MIYOO_PORT?.trim() ? process.env.MIYOO_PORT.trim() : undefined);
  const port = rawPort === undefined ? DEFAULT_SERVER_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口无效');
  const publicPort = values['public-port'] !== undefined
    ? parsePublicPort(values['public-port'], '--public-port')
    : (process.env.MIYOO_PUBLIC_PORT?.trim() ? parsePublicPort(process.env.MIYOO_PUBLIC_PORT.trim(), 'MIYOO_PUBLIC_PORT') : undefined);
  const idleMs = values['idle-ms'] === undefined ? (Number(process.env.MIYOO_IDLE_MS) || 0) : Number(values['idle-ms']);
  const app = await start({
    project: values.project, profile: values.profile, port,
    ...(publicPort !== undefined ? { publicPort } : {}),
    lock: values.lock || (port > 0 && process.env.MIYOO_SERVER_MODE?.trim().toLowerCase() !== 'public-review'),
    idleMs,
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close());
  console.log('画板服务 ' + app.origin);
}

if (isMainEntry(import.meta.url)) {
  main().catch(error => {
    console.error('[miyoo-server]', redactHeadersAndSecrets(error.message));
    process.exitCode = 1;
  });
}
