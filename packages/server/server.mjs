import http from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { accessSync, constants, realpathSync } from 'node:fs';
import { lstat, open, realpath, readFile, mkdir, writeFile, unlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { CANVAS_HOSTNAME, verifyLockHolder } from './control.mjs';
import { loadProject, within } from './project.mjs';
import { DEFAULT_SERVER_PORT, lockFilePath, profileDirFor, projectIdFor, resolveProjectLocation } from './project-location.mjs';
import { editDocument, writable } from './edits.mjs';
import { handleChangesRequest, reconcileInterruptedBatches } from './changes.mjs';
import { createOrcaHostAdapter } from './host-wakeup.mjs';
import { createFrameContexts } from './frame-context.mjs';
import { frameSources, proxyRequest, proxyUpgrade, resolveProxyBoardContext, resolveProxyTarget } from './proxy.mjs';
import { boardSnapshot, createBoardSnapshots } from './board-snapshots.mjs';
import { createReviewMedia } from './review-media.mjs';
import { handleOpenExternal } from './open-external.mjs';
import { announceWrite, createPresenceHub, handlePresence, validAgentId } from './presence.mjs';
import { createPreviewHub, handlePreviews } from './previews.mjs';
import { RUNTIME_VERSION } from './version.mjs';

const defaultPort = DEFAULT_SERVER_PORT;
const escapedCanvasHostname = CANVAS_HOSTNAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const defaultProject = fileURLToPath(new URL('../../examples/schema-v0/', import.meta.url));
function resolveCanvasDist() {
  const candidates = [
    process.env.MIYOO_CANVAS_DIST,
    fileURLToPath(new URL('../canvas-dist/', import.meta.url)),
    fileURLToPath(new URL('../canvas/dist/', import.meta.url)),
    fileURLToPath(new URL('../../canvas/dist/', import.meta.url)),
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      accessSync(path.join(dir, 'index.html'), constants.R_OK);
      return dir;
    } catch { /* 尝试下一候选目录。 */ }
  }
  return candidates.at(-1);
}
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

export async function acquireLock(port, meta = {}) {
  const lock = lockFilePath(port);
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

async function checkedAsset(descDir, parts) {
  const project = await realpath(path.dirname(descDir));
  const expectedBase = path.join(project, 'canvas', 'assets');
  const base = await realpath(path.join(descDir, 'assets'));
  if (base !== expectedBase) return;
  let file = base;
  for (const part of parts) {
    file = path.join(file, part);
    if ((await lstat(file)).isSymbolicLink()) return;
  }
  if (!within(base, file) || await realpath(file) !== file) return;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    const named = await lstat(file);
    if (opened.isFile() && named.dev === opened.dev && named.ino === opened.ino && await realpath(file) === file) {
      return handle;
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
}

async function serveAsset(response, descDir, parts) {
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..' || /[\\\p{Cc}]/u.test(part))) {
    return send(response, 403, '素材路径无效');
  }
  let handle;
  try {
    handle = await checkedAsset(descDir, parts);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return send(response, 404, '素材不存在');
    throw error;
  }
  if (!handle) return send(response, 403, '素材路径无效');
  const type = types[path.extname(parts.at(-1)).toLowerCase()];
  const isImage = type?.startsWith('image/');
  response.writeHead(200, {
    'Content-Type': isImage ? type : 'application/octet-stream',
    'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    ...(!isImage && { 'Content-Disposition': 'attachment' }),
  });
  await pipeline(handle.createReadStream(), response);
}

function projectEvents(descDir) {
  const clients = new Set();
  const broadcast = message => {
    for (const client of clients) {
      if (!client.write(message)) client.destroy();
    }
  };
  const presenceEvent = state => 'event: presence\ndata: ' + JSON.stringify(state) + '\n\n';
  const previewsEvent = state => 'event: previews\ndata: ' + JSON.stringify(state) + '\n\n';
  const safeAreaEvent = state => 'event: safe-area-status\ndata: ' + JSON.stringify(state) + '\n\n';
  const changesEvent = state => 'event: changes\ndata: ' + JSON.stringify(state) + '\n\n';
  const presence = createPresenceHub(state => broadcast(presenceEvent(state)));
  const previews = createPreviewHub(state => broadcast(previewsEvent(state)));
  const oversized = new Set();
  const oversizedSnapshot = () => ({ oversizedServices: [...oversized] });
  let snapshot;
  let changesEtag;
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
      const etags = Object.fromEntries(await Promise.all(writable.map(async name => {
        const file = path.join(descDir, name + '.json');
        try {
          if ((await lstat(file)).isFile()) {
            return [name, createHash('sha256').update(await readFile(file)).digest('hex')];
          }
        } catch { /* 文件在外部保存时可能短暂不存在。 */ }
        return [name, null];
      })));
      const next = JSON.stringify(etags);
      if (next !== snapshot) {
        snapshot = next;
        broadcast('data: ' + snapshot + '\n\n');
      }
      const nextChangesEtag = await readChangesEtag();
      if (nextChangesEtag !== changesEtag) {
        changesEtag = nextChangesEtag;
        broadcast(changesEvent({ etag: changesEtag }));
      }
    } finally {
      reading = false;
    }
  }
  const timer = setInterval(poll, 400).unref();
  return {
    presence,
    previews,
    oversizedServices: () => [...oversized],
    notifyChangesUpdated: () => { void poll(); },
    markOversized(serviceId) {
      if (!serviceId || oversized.has(serviceId)) return;
      oversized.add(serviceId);
      broadcast(safeAreaEvent(oversizedSnapshot()));
    },
    clientCount: () => clients.size,
    connect(response) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      response.write('data: ' + (snapshot ?? 'null') + '\n\n');
      response.write(presenceEvent(presence.snapshot()));
      response.write(previewsEvent(previews.snapshot()));
      response.write(safeAreaEvent(oversizedSnapshot()));
      clients.add(response);
      response.on('close', () => clients.delete(response));
      void poll();
    },
    close() {
      clearInterval(timer);
      presence.close();
      previews.close();
      for (const client of clients) client.end();
    },
  };
}

function validControlToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function start({
  project = defaultProject,
  profile,
  port = defaultPort,
  lock = port > 0,
  idleMs = Number(process.env.MIYOO_IDLE_MS) || 0,
  hostAdapter = createOrcaHostAdapter(),
} = {}) {
  const dist = resolveCanvasDist();
  const location = await resolveProjectLocation(project);
  const projectDir = location.root;
  const projectId = projectIdFor(projectDir);
  let profileDir = profile === undefined ? undefined : path.resolve(profile);
  if (profileDir === undefined) {
    const candidate = profileDirFor(projectId);
    try {
      accessSync(path.join(candidate, 'profile.json'), constants.R_OK);
      profileDir = candidate;
    } catch { /* 未配置本机 profile 时保持 undefined。 */ }
  }
  const descDir = path.join(projectDir, 'canvas');
  const controlToken = randomBytes(32).toString('hex');
  const serverInstanceId = randomUUID();
  const validPageTokens = new Set();
  const issuePageToken = () => {
    const token = randomBytes(32).toString('hex');
    validPageTokens.add(token);
    if (validPageTokens.size > 128) {
      validPageTokens.delete(validPageTokens.values().next().value);
    }
    return token;
  };
  const verifyPageToken = provided => {
    if (typeof provided !== 'string' || !/^[a-f0-9]{64}$/.test(provided)) return false;
    for (const candidate of validPageTokens) {
      if (validControlToken(provided, candidate)) return true;
    }
    return false;
  };
  let release;
  let host;
  let proxyHost;
  let lastActivity = Date.now();
  let closing = false;
  let idleTimer;
  const events = projectEvents(descDir);
  const media = createReviewMedia({ projectDir, descDir, profileDir });
  const proxyResponses = new Set();
  const frames = createFrameContexts();
  const snapshots = createBoardSnapshots();
  const resolveEffectiveProfileDir = () => {
    if (profileDir !== undefined) return profileDir;
    const candidate = profileDirFor(projectId);
    try {
      accessSync(path.join(candidate, 'profile.json'), constants.R_OK);
      return candidate;
    } catch {
      return undefined;
    }
  };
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
    const data = await loadProject(projectDir, resolveEffectiveProfileDir(), undefined, host, events.previews.active());
    logProfileDiagnostics(data.diagnostics);
    return data;
  };
  let close;
  const server = http.createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    if (!host || (request.headers.host !== host && !proxyHost.test(request.headers.host ?? ''))) {
      return send(response, 421, host ? `Host 不匹配，请使用 http://${host}` : 'Host 不匹配');
    }
    if (!release) return send(response, 503, '服务正在启动');
    let pathname;
    try {
      pathname = decodeURIComponent(request.url.split('?')[0]);
    } catch {
      return send(response, 400, '请求路径无效');
    }
    if (pathname === '/api/frame-context') {
      if (request.headers.host !== host) return send(response, 421);
      return send(response, frames.bind(request, 'http://' + host));
    }
    if (request.headers.host !== host) {
      lastActivity = Date.now();
      if (pathname === '/api/annotations/media' || pathname === '/api/open-external' || pathname === '/api/board-snapshot' ||
          pathname === '/api/status' || pathname === '/api/shutdown' ||
          pathname === '/api/changes' || pathname.startsWith('/api/changes/') ||
          pathname === '/api/previews' || pathname.startsWith('/api/previews/')) {
        return send(response, 421, `Host 不匹配，请使用 http://${host}`);
      }
      proxyResponses.add(response);
      response.once('close', () => proxyResponses.delete(response));
      try {
        const loaded = await load();
        const { routing } = loaded;
        const resolved = resolveProxyTarget(routing, request.headers.host, events.previews.active());
        if (resolved.kind === 'preview-offline') return send(response, 503, '预览未登记或已下线');
        const boardContext = {
          ...resolveProxyBoardContext(loaded, resolved.service, resolved.preview, request.url, request.headers.referer),
          frames,
          resolveFrame: id => resolveProxyBoardContext(loaded, resolved.service, resolved.preview, request.url, null, id),
          onOversized: serviceId => events.markOversized(serviceId),
        };
        return proxyRequest(request, response, resolved.service, routing, boardContext);
      } catch {
        if (response.headersSent) return response.destroy();
        return send(response, 502, '无法加载代理服务');
      }
    }
    try {
      if (pathname === '/api/status') {
        if (request.method !== 'GET') return send(response, 405, '请求方法不受支持', { Allow: 'GET' });
        const fetchSite = request.headers['sec-fetch-site'];
        if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
          return json(response, 403, { message: '禁止跨站访问状态接口' });
        }
        const data = await load().catch(error => ({ diagnostics: [{ level: 'error', path: '/', code: 'LOAD_ERROR', message: error.message }] }));
        return json(response, 200, {
          ok: true,
          version: RUNTIME_VERSION,
          pid: process.pid,
          port: server.address().port,
          origin: 'http://' + host,
          projectDir,
          profileDir: profileDir ?? null,
          projectId,
          boardCount: data.canvas?.scenes?.length ?? 0,
          diagnostics: data.diagnostics ?? [],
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
      lastActivity = Date.now();
      if (pathname === '/api/board-snapshot') {
        const origin = 'http://' + host;
        const { status, body, headers } = await boardSnapshot(request, new URL(request.url, origin), origin, load, snapshots);
        return send(response, status, body, headers);
      }
      if (pathname === '/api/open-external') {
        const { status, body, headers } = await handleOpenExternal(request, 'http://' + host);
        return json(response, status, body, headers);
      }
      if (pathname === '/api/annotations/media') return await media.handle(request, response, 'http://' + host);
      if (pathname === '/api/presence' || pathname.startsWith('/api/presence/')) {
        const { status, body, headers } = await handlePresence(events.presence, request, pathname, 'http://' + host);
        return json(response, status, body, headers);
      }
      if (pathname === '/api/previews' || pathname.startsWith('/api/previews/')) {
        const { status, body, headers } = await handlePreviews(events.previews, request, pathname, {
          origin: 'http://' + host,
          host,
          load,
        });
        return json(response, status, body, headers);
      }
      if (pathname === '/api/changes' || pathname.startsWith('/api/changes/')) {
        const { status, body, headers } = await handleChangesRequest(request, {
          pathname,
          origin: 'http://' + host,
          projectDir,
          profileDir: resolveEffectiveProfileDir(),
          hostAdapter,
          serverInstanceId,
          verifyPageToken,
          onMutated: events.notifyChangesUpdated,
        });
        return json(response, status, body, headers);
      }
      if (!['GET', 'PATCH'].includes(request.method)) return send(response, 405, '请求方法不受支持', { Allow: 'GET, PATCH' });
      if (request.method === 'PATCH') {
        const name = /^\/api\/(canvas|layout|annotations)$/.exec(pathname)?.[1];
        const { status, body, targets, changesMutated } = await editDocument(request, { projectDir, profileDir, descDir, name, origin: 'http://' + host, media });
        if (targets?.length && validAgentId(request.headers['x-miyoo-agent'])) {
          const boards = name === 'layout' ? (await load().catch(() => null))?.canvas?.scenes : body.data.scenes;
          announceWrite(events.presence, request.headers, targets.find(id => boards?.some(board => board.id === id)));
        }
        if (changesMutated) {
          events.notifyChangesUpdated?.();
        }
        return json(response, status, body, status === 413 ? { Connection: 'close' } : undefined);
      }
      if (pathname === '/api/canvas') {
        const { routing, ...data } = await load();
        const runtime = routing?.summary ? { ...routing.summary, oversizedServices: events.oversizedServices() } : undefined;
        return json(response, data.canvas ? 200 : 422, { ...data, runtime });
      }
      if (pathname === '/api/events') return events.connect(response);
      if (pathname.startsWith('/assets/')) return await serveAsset(response, descDir, pathname.slice(8).split('/'));
      if (pathname === '/' || /^\/ui\/[\w.-]+\.(?:js|css|svg|woff2?|ttf)$/.test(pathname)) {
        const file = path.join(dist, pathname === '/' ? 'index.html' : pathname.slice(4));
        let body = await readFile(file);
        const { routing, ...data } = pathname === '/' ? await load() : {};
        const sources = routing ? frameSources(data, routing) : "'none'";
        if (pathname === '/') {
          const pageToken = issuePageToken();
          body = Buffer.from(
            body.toString('utf8').replace(/<head>/i, `<head>\n  <meta name="miyoo-page-token" content="${pageToken}">`),
            'utf8',
          );
        }
        return send(response, 200, body, {
          'Content-Type': types[path.extname(file)],
          'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob: http: https:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-src " +
            sources + "; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        });
      }
      return send(response, 404, '路径不存在');
    } catch (error) {
      if (response.headersSent) return response.destroy();
      if (error.code === 'ENOENT') return send(response, 404, '文件不存在');
      console.error(error.message);
      return send(response, 500, '文件操作失败');
    }
  });
  const upgrades = new Set();
  server.on('upgrade', async (request, socket, head) => {
    if (!release || !proxyHost.test(request.headers.host ?? '')) return socket.destroy();
    upgrades.add(socket);
    socket.once('close', () => upgrades.delete(socket));
    socket.on('error', () => socket.destroy());
    try {
      const { routing } = await load();
      const resolved = resolveProxyTarget(routing, request.headers.host, events.previews.active());
      if (resolved.kind !== 'main' && resolved.kind !== 'preview') return socket.destroy();
      proxyUpgrade(request, socket, head, resolved.service, routing?.policy);
    } catch {
      socket.destroy();
    }
  });

  close = async () => {
    if (closing) return;
    closing = true;
    clearInterval(idleTimer);
    events.close();
    await snapshots.close();
    frames.close();
    for (const response of proxyResponses) response.destroy();
    for (const socket of upgrades) socket.destroy();
    if (server.listening) {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    await release?.();
  };

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    const boundPort = server.address().port;
    host = CANVAS_HOSTNAME + ':' + boundPort;
    proxyHost = new RegExp(
      '^(?:(?=[a-z0-9-]{2,30}\\.)(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*\\.)?[a-z0-9-]{2,30}--[a-z0-9-]{2,30}\\.' +
      escapedCanvasHostname + ':' + boundPort + '$',
    );
    release = lock
      ? await acquireLock(boundPort, {
          version: RUNTIME_VERSION,
          projectDir,
          profileDir: profileDir ?? null,
          projectId,
          token: controlToken,
        })
      : async () => {};
    // 监听或实例锁失败的进程不得参与项目批次恢复。
    await reconcileInterruptedBatches({ projectDir, serverInstanceId }).catch(() => {});
    if (Number.isFinite(idleMs) && idleMs > 0) {
      const interval = Math.min(5000, Math.max(200, Math.floor(idleMs / 4)));
      idleTimer = setInterval(() => {
        if (events.clientCount() === 0 && Date.now() - lastActivity > idleMs) {
          void close();
        }
      }, interval).unref();
    }
  } catch (error) {
    clearInterval(idleTimer);
    events.close();
    if (server.listening) server.close();
    throw error;
  }
  return {
    server,
    port: server.address().port,
    origin: 'http://' + host,
    projectDir,
    profileDir: profileDir ?? null,
    projectId,
    controlToken,
    close,
  };
}

async function main() {
  const dist = resolveCanvasDist();
  await readFile(path.join(dist, 'index.html'));
  const { values } = parseArgs({
    options: {
      project: { type: 'string' },
      profile: { type: 'string' },
      port: { type: 'string' },
      lock: { type: 'boolean' },
      'idle-ms': { type: 'string' },
    },
  });
  const rawPort = values.port ?? (process.env.MIYOO_PORT?.trim() ? process.env.MIYOO_PORT.trim() : undefined);
  const port = rawPort === undefined ? defaultPort : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口无效');
  const idleMs = values['idle-ms'] === undefined ? (Number(process.env.MIYOO_IDLE_MS) || 0) : Number(values['idle-ms']);
  const app = await start({
    project: values.project,
    profile: values.profile,
    port,
    lock: values.lock || port > 0,
    idleMs,
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close());
  console.log('画板服务 ' + app.origin);
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainEntry()) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
