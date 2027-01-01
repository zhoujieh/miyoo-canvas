// @ts-check
import { createHmac, randomBytes } from 'node:crypto';
import { readdir, rename, stat, statfs, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { disposeQuietly, ignoreExpectedError } from '@miyoo/schema/errors';
import { lookupPublicOnly, readSecureJsonFile } from './cloud-config.mjs';
import { parseCookieCandidates } from './public-auth.mjs';
import { renderPublicAdminHtml } from './public-admin-page.mjs';
import { extractClientIp } from './rate-limit.mjs';
import { createSerialQueue, isPlainObject, safeEqualText } from '../kernel/runtime-utils.mjs';
import { RUNTIME_VERSION } from '../kernel/version.mjs';

export const ADMIN_SESSION_COOKIE_NAME = 'miyoo_public_admin_session';
const ADMIN_SESSION_VERSION = 1;
const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_ID_RE = /^[a-f0-9]{32}$/;
const MAX_REVOKED_ADMIN_SESSIONS = 1024;
const PROBE_TIMEOUT_MS = 2500;
const PROBE_CACHE_TTL_MS = 10_000;
const RESET_TARGET_SET = new Set(['view', 'review', 'both']);
const RESET_ROUTE_RE = /^\/api\/admin\/projects\/([^/]+)\/reset-token$/;

/** @param {string} globalSecret @param {string} adminToken */
function adminSigningKey(globalSecret, adminToken) {
  return createHmac('sha256', globalSecret)
    .update(`miyoo-public-admin:v1\0${adminToken}`, 'utf8')
    .digest();
}

/** @param {Buffer} key @param {any} payload */
function signAdminPayload(key, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', key).update(body, 'utf8').digest('base64url');
  return `${body}.${sig}`;
}

/** @param {Buffer} key @param {unknown} raw */
function verifyAdminPayload(key, raw) {
  if (typeof raw !== 'string' || !raw) return null;
  const dot = raw.indexOf('.');
  if (dot <= 0 || raw.indexOf('.', dot + 1) !== -1) return null;
  const body = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expectedSig = createHmac('sha256', key).update(body, 'utf8').digest('base64url');
  if (!safeEqualText(sig, expectedSig)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** @param {string} value @param {{ secure: boolean, ttlMs?: number }} opts */
function buildAdminCookie(value, { secure, ttlMs = ADMIN_SESSION_TTL_MS }) {
  // 严格使用 Host-only 且 Path=/api/admin Cookie，避免代理子域或其他路径读取/携带管理员会话。
  return [
    `${ADMIN_SESSION_COOKIE_NAME}=${value}`,
    'Path=/api/admin',
    'HttpOnly',
    'SameSite=Strict',
    ...(secure ? ['Secure'] : []),
    `Max-Age=${Math.max(60, Math.floor(ttlMs / 1000))}`,
  ].join('; ');
}

/** @param {{ secure: boolean }} opts */
function buildClearAdminCookie({ secure }) {
  return [
    `${ADMIN_SESSION_COOKIE_NAME}=`,
    'Path=/api/admin',
    'HttpOnly',
    'SameSite=Strict',
    ...(secure ? ['Secure'] : []),
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ].join('; ');
}

/** @param {unknown} token */
function maskToken(token) {
  if (typeof token !== 'string' || !token) return null;
  if (token.length <= 6) return '••••••';
  return `${token.slice(0, 3)}••••${token.slice(-3)}`;
}

function generateShareToken() {
  return randomBytes(18).toString('base64url');
}

/** @param {unknown} status */
function isOpenStatus(status) {
  if (!status || status === 'open') return true;
  return status !== 'resolved' && status !== 'closed' && status !== 'verified' && status !== 'done';
}

/** @param {string} filePath */
async function readJsonFileSafe(filePath) {
  try {
    const { readFile } = await import('node:fs/promises');
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** @param {string | null | undefined} projectDir */
async function readProjectCommentSummary(projectDir) {
  if (!projectDir) {
    return { title: null, boardCount: 0, openCommentCount: 0, totalCommentCount: 0, latestComment: null };
  }
  const descDir = path.join(projectDir, 'canvas');
  const [canvasDoc, annotationsDoc] = await Promise.all([
    readJsonFileSafe(path.join(descDir, 'canvas.json')),
    readJsonFileSafe(path.join(descDir, 'annotations.json')),
  ]);
  const title = typeof canvasDoc?.title === 'string' && canvasDoc.title.trim() ? canvasDoc.title.trim() : null;
  const boardCount = Array.isArray(canvasDoc?.scenes) ? canvasDoc.scenes.length : 0;
  const items = Array.isArray(annotationsDoc?.items) ? annotationsDoc.items : [];
  let openCommentCount = 0;
  let latest = null;
  let latestTs = -1;

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (isOpenStatus(item.status)) openCommentCount += 1;
    const itemTs = Date.parse(item.createdAt ?? item.updatedAt ?? '') || 0;
    if (itemTs >= latestTs) {
      latestTs = itemTs;
      latest = {
        author: typeof item.author === 'string' && item.author.trim() ? item.author.trim().slice(0, 48) : '匿名访客',
        text: typeof item.text === 'string' ? item.text.trim().slice(0, 120) : '',
        createdAt: item.createdAt ?? item.updatedAt ?? null,
        status: typeof item.status === 'string' ? item.status : 'open',
      };
    }
    if (Array.isArray(item.replies)) {
      for (const reply of item.replies) {
        if (!reply || typeof reply !== 'object') continue;
        const replyTs = Date.parse(reply.createdAt ?? '') || 0;
        if (replyTs >= latestTs) {
          latestTs = replyTs;
          latest = {
            author: typeof reply.author === 'string' && reply.author.trim() ? reply.author.trim().slice(0, 48) : '匿名访客',
            text: typeof reply.text === 'string' ? reply.text.trim().slice(0, 120) : '',
            createdAt: reply.createdAt ?? null,
            status: typeof item.status === 'string' ? item.status : 'open',
          };
        }
      }
    }
  }

  return {
    title,
    boardCount,
    openCommentCount,
    totalCommentCount: items.length,
    latestComment: latest,
  };
}

/** @param {string} dirPath */
async function scanDirectorySummary(dirPath) {
  let fileCount = 0;
  let totalBytes = 0;
  let latestMtimeMs = 0;
  /** @param {string} current @param {number} depth */
  async function walk(current, depth) {
    if (depth > 4) return;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          const st = await stat(full);
          fileCount += 1;
          totalBytes += st.size;
          if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
        } catch { /* 忽略并发删除的文件 */ }
      }
    }
  }
  await walk(dirPath, 0);
  return { fileCount, totalBytes, latestMtimeMs };
}

/** @param {string | null | undefined} miyooHomeDir */
async function readStorageSummary(miyooHomeDir) {
  if (!miyooHomeDir) {
    return { mediaFileCount: 0, mediaTotalBytes: 0, lastBackupAt: null, diskFreeBytes: null, diskTotalBytes: null };
  }
  const [mediaInfo, syncInfo, fsStats] = await Promise.all([
    scanDirectorySummary(path.join(miyooHomeDir, 'review-media')),
    scanDirectorySummary(path.join(miyooHomeDir, 'sync-state')),
    ignoreExpectedError(statfs(miyooHomeDir), ['ENOENT', 'ENOTDIR', 'EACCES', 'ENOSYS'], null),
  ]);
  const diskFreeBytes = fsStats ? Number(fsStats.bavail) * Number(fsStats.bsize) : null;
  const diskTotalBytes = fsStats ? Number(fsStats.blocks) * Number(fsStats.bsize) : null;
  return {
    mediaFileCount: mediaInfo.fileCount,
    mediaTotalBytes: mediaInfo.totalBytes,
    lastBackupAt: syncInfo.latestMtimeMs > 0 ? new Date(syncInfo.latestMtimeMs).toISOString() : null,
    diskFreeBytes: Number.isFinite(diskFreeBytes) ? diskFreeBytes : null,
    diskTotalBytes: Number.isFinite(diskTotalBytes) ? diskTotalBytes : null,
  };
}

/** @param {any} service @returns {Promise<{ status: string, statusCode: number | null, latencyMs: number | null }>} */
function probeRemoteUpstream(service) {
  return new Promise(resolve => {
    let parsed;
    try {
      parsed = new URL(service.origin);
    } catch {
      resolve({ status: 'unreachable', statusCode: null, latencyMs: null });
      return;
    }
    const started = Date.now();
    const client = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    /** @param {{ status: string, statusCode: number | null, latencyMs: number | null }} result */
    const finish = result => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = client.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: '/',
      method: 'HEAD',
      timeout: PROBE_TIMEOUT_MS,
      ...(service.allowPrivateTarget ? {} : { lookup: lookupPublicOnly }),
    }, res => {
      const code = res.statusCode ?? null;
      const latencyMs = Date.now() - started;
      res.destroy();
      const status = code && code < 500 ? 'ok' : 'degraded';
      finish({ status, statusCode: code, latencyMs });
    });
    req.on('timeout', () => {
      req.destroy();
      finish({ status: 'unreachable', statusCode: null, latencyMs: null });
    });
    req.on('error', () => {
      finish({ status: 'unreachable', statusCode: null, latencyMs: null });
    });
    req.end();
  });
}

/** @param {any} request @param {number} [maxBytes] */
async function readSmallJsonBody(request, maxBytes = 8 * 1024) {
  const contentType = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw Object.assign(new Error('仅支持 application/json'), { status: 415 });
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error('请求体过大'), { status: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks, total).toString('utf8');
  return text ? JSON.parse(text) : {};
}

/** @param {string} origin @param {string} slug @param {any} projectConfig */
function buildShareUrls(origin, slug, projectConfig) {
  const openUrl = `${origin}/${slug}/`;
  return {
    openUrl,
    viewUrl: projectConfig?.viewToken ? `${openUrl}?token=${encodeURIComponent(projectConfig.viewToken)}` : null,
    reviewUrl: projectConfig?.reviewToken ? `${openUrl}?token=${encodeURIComponent(projectConfig.reviewToken)}` : null,
  };
}

/** @param {any} projectConfig */
function buildTokenStatus(projectConfig) {
  return {
    hasViewToken: Boolean(projectConfig?.viewToken),
    hasReviewToken: Boolean(projectConfig?.reviewToken),
    viewTokenMasked: maskToken(projectConfig?.viewToken),
    reviewTokenMasked: maskToken(projectConfig?.reviewToken),
  };
}

/**
 * 创建公网评审台轻量后台管理路由处理器。
 * 仅在 public-review 模式且显式配置 adminToken（MIYOO_PUBLIC_ADMIN_TOKEN 或 cloud-config.json.adminToken）时启用；
 * 未配置时 canHandle 始终返回 false，完全保持原有 Default-Deny 物理拒绝行为。
 * @param {Record<string, any>} deps
 */
export function createPublicAdminHandler({
  network,
  cloudConfig,
  rateLimiter,
  capturedMiyooHome,
  projectsBySlug,
  runtimes = null,
  wsRegistry,
  getBoundNetwork,
  send,
  json,
  trustProxy = true,
  startedAt = new Date().toISOString(),
}) {
  const enabled = Boolean(network.isPublicReview && cloudConfig.adminToken);
  const secure = network.publicProtocol === 'https';
  /** @type {Map<string, number>} */
  const revokedSessions = new Map();
  /** @type {Map<string, { at: number, value: any }>} */
  const probeCache = new Map();
  const persistQueue = createSerialQueue();

  /** @param {string} sid @param {number} exp */
  function revokeSid(sid, exp, now = Date.now()) {
    if (!sid || !exp || exp <= now) return;
    if (revokedSessions.size >= MAX_REVOKED_ADMIN_SESSIONS) {
      for (const [k, v] of revokedSessions) {
        if (v <= now) revokedSessions.delete(k);
      }
      while (revokedSessions.size >= MAX_REVOKED_ADMIN_SESSIONS) {
        const oldest = revokedSessions.keys().next().value;
        if (oldest === undefined) break;
        revokedSessions.delete(oldest);
      }
    }
    revokedSessions.delete(sid);
    revokedSessions.set(sid, exp);
  }

  /** @param {string} sid */
  function isSidRevoked(sid, now = Date.now()) {
    const exp = revokedSessions.get(sid);
    if (exp === undefined) return false;
    if (exp <= now) {
      revokedSessions.delete(sid);
      return false;
    }
    return true;
  }

  /** @param {any} request */
  function verifyAdminSession(request) {
    if (!enabled) return null;
    const candidates = parseCookieCandidates(request?.headers?.cookie, ADMIN_SESSION_COOKIE_NAME);
    if (!candidates.length) return null;
    const key = adminSigningKey(cloudConfig.sessionSecret, cloudConfig.adminToken);
    const now = Date.now();
    for (const raw of candidates) {
      const payload = verifyAdminPayload(key, raw);
      if (!payload || payload.v !== ADMIN_SESSION_VERSION) continue;
      if (payload.scope !== 'public-admin') continue;
      if (typeof payload.j !== 'string' || !SESSION_ID_RE.test(payload.j)) continue;
      if (typeof payload.exp !== 'number' || payload.exp <= now) continue;
      if (isSidRevoked(payload.j, now)) continue;
      return { sid: payload.j, exp: payload.exp };
    }
    return null;
  }

  /** @param {any} request @param {string} origin @param {string} message */
  function verifySameOrigin(request, origin, message) {
    const fetchSite = request.headers['sec-fetch-site'];
    if (request.headers.origin !== origin || (fetchSite !== undefined && fetchSite !== 'same-origin')) {
      return { status: 403, body: { ok: false, code: 'ORIGIN_FORBIDDEN', message } };
    }
    return null;
  }

  /** @param {string} slug @param {any} service */
  async function probeUpstreamCached(slug, service) {
    if (service.upstreamType === 'static') {
      return {
        id: service.id,
        type: 'static',
        label: service.label ?? service.id,
        status: 'static',
        latencyMs: null,
        statusCode: null,
      };
    }
    const cacheKey = `${slug}:${service.id}:${service.origin}`;
    const now = Date.now();
    const cached = probeCache.get(cacheKey);
    if (cached && now - cached.at < PROBE_CACHE_TTL_MS) {
      return cached.value;
    }
    const probe = await probeRemoteUpstream(service);
    const value = {
      id: service.id,
      type: 'remote',
      label: service.label ?? service.id,
      status: probe.status,
      latencyMs: probe.latencyMs,
      statusCode: probe.statusCode,
    };
    probeCache.set(cacheKey, { at: now, value });
    return value;
  }

  /** @param {string} slug @param {{ viewToken?: string, reviewToken?: string }} updates */
  async function persistTokensToConfig(slug, updates) {
    const configPath = cloudConfig.configPath;
    if (!configPath) return false;
    await persistQueue(async () => {
      const parsed = await readSecureJsonFile(configPath, 'MIYOO_CLOUD_CONFIG');
      if (!isPlainObject(parsed?.projects?.[slug])) {
        throw new Error(`配置文件中未找到项目 ${slug}`);
      }
      const next = structuredClone(parsed);
      if (updates.viewToken !== undefined && next.projects[slug].viewToken) next.projects[slug].viewToken = updates.viewToken;
      if (updates.reviewToken !== undefined && next.projects[slug].reviewToken) next.projects[slug].reviewToken = updates.reviewToken;
      const tmpPath = `${configPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
      try {
        await writeFile(tmpPath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
        await rename(tmpPath, configPath);
      } catch (error) {
        await disposeQuietly(unlink(tmpPath));
        throw error;
      }
    });
    return true;
  }

  /** @param {string} pathname */
  function canHandle(pathname) {
    if (!enabled) return false;
    if (pathname === '/' || pathname === '/admin' || pathname === '/admin/') return true;
    return pathname === '/api/admin' || pathname.startsWith('/api/admin/');
  }

  /** @param {any} request @param {any} response @param {string} pathname */
  async function handle(request, response, pathname) {
    if (!enabled) return false;
    const bound = getBoundNetwork();
    const origin = bound?.origin ?? '';
    const clientIp = extractClientIp(request, { trustProxy });

    if (pathname === '/' || pathname === '/admin' || pathname === '/admin/') {
      if (request.method !== 'GET') {
        send(response, 405, '请求方法不受支持', { Allow: 'GET' });
        return true;
      }
      const { html, csp } = renderPublicAdminHtml();
      send(response, 200, html, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': csp,
        'Referrer-Policy': 'no-referrer',
      });
      return true;
    }

    if (pathname === '/api/admin/auth') {
      if (request.method !== 'POST') {
        send(response, 405, '请求方法不受支持', { Allow: 'POST' });
        return true;
      }
      const rate = rateLimiter.check('adminAuth', clientIp);
      if (!rate.allowed) {
        json(response, 429, { ok: false, code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' }, {
          'Retry-After': String(rate.retryAfterSec),
        });
        return true;
      }
      const originErr = verifySameOrigin(request, origin, '禁止跨站提交管理员口令');
      if (originErr) {
        json(response, originErr.status, originErr.body);
        return true;
      }
      let body;
      try {
        body = await readSmallJsonBody(request);
      } catch (error) {
        const err = /** @type {any} */ (error);
        if (err?.status === 413) {
          json(response, 413, { ok: false, message: '请求体过大' }, { Connection: 'close' });
          return true;
        }
        if (err?.status === 415) {
          json(response, 415, { ok: false, code: 'CONTENT_TYPE_UNSUPPORTED', message: '仅支持 application/json' });
          return true;
        }
        json(response, 400, { ok: false, code: 'BAD_REQUEST', message: '请求体格式无效' });
        return true;
      }
      const candidate = typeof body?.token === 'string' ? body.token.trim() : '';
      if (!candidate || !safeEqualText(candidate, cloudConfig.adminToken)) {
        json(response, 401, { ok: false, code: 'INVALID_ADMIN_TOKEN', message: '管理员口令无效' });
        return true;
      }
      const existing = verifyAdminSession(request);
      if (existing) revokeSid(existing.sid, existing.exp);
      const key = adminSigningKey(cloudConfig.sessionSecret, cloudConfig.adminToken);
      const sid = randomBytes(16).toString('hex');
      const exp = Date.now() + ADMIN_SESSION_TTL_MS;
      const cookieVal = signAdminPayload(key, { v: ADMIN_SESSION_VERSION, scope: 'public-admin', j: sid, exp });
      json(response, 200, { ok: true }, { 'Set-Cookie': buildAdminCookie(cookieVal, { secure }) });
      return true;
    }

    if (pathname === '/api/admin/auth/logout') {
      if (request.method !== 'POST') {
        send(response, 405, '请求方法不受支持', { Allow: 'POST' });
        return true;
      }
      const rate = rateLimiter.check('adminAuth', clientIp);
      if (!rate.allowed) {
        json(response, 429, { ok: false, code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' }, {
          'Retry-After': String(rate.retryAfterSec),
        });
        return true;
      }
      const originErr = verifySameOrigin(request, origin, '禁止跨站执行退出登录');
      if (originErr) {
        json(response, originErr.status, originErr.body);
        return true;
      }
      const existing = verifyAdminSession(request);
      if (existing) revokeSid(existing.sid, existing.exp);
      json(response, 200, { ok: true }, { 'Set-Cookie': buildClearAdminCookie({ secure }) });
      return true;
    }

    // 所有管理数据与操作接口必须持有有效的独立管理员会话。
    const session = verifyAdminSession(request);
    if (!session) {
      json(response, 401, { ok: false, code: 'ADMIN_AUTH_REQUIRED', message: '请先登录管理员控制台' });
      return true;
    }

    if (pathname === '/api/admin/overview') {
      if (request.method !== 'GET') {
        send(response, 405, '请求方法不受支持', { Allow: 'GET' });
        return true;
      }
      const mem = process.memoryUsage();
      const storage = await readStorageSummary(capturedMiyooHome);
      const slugs = [...cloudConfig.projects.keys()].sort((a, b) => a.localeCompare(b));
      const projects = await Promise.all(slugs.map(async slug => {
        const projectConfig = cloudConfig.projects.get(slug);
        const meta = projectsBySlug.get(slug) ?? null;
        const effectiveDir = projectConfig?.projectDir ?? meta?.projectDir ?? null;
        const [summary, upstreams] = await Promise.all([
          readProjectCommentSummary(effectiveDir),
          Promise.all([...(projectConfig?.upstreams?.values() ?? [])].map(svc => probeUpstreamCached(slug, svc))),
        ]);
        return {
          slug,
          title: summary.title ?? meta?.title ?? slug,
          boardCount: summary.boardCount,
          hasProjectDir: Boolean(effectiveDir),
          openCommentCount: summary.openCommentCount,
          totalCommentCount: summary.totalCommentCount,
          latestComment: summary.latestComment,
          upstreams,
          tokens: buildTokenStatus(projectConfig),
          shareUrls: buildShareUrls(origin, slug, projectConfig),
        };
      }));
      json(response, 200, {
        ok: true,
        version: RUNTIME_VERSION,
        startedAt,
        uptimeSec: Math.floor(process.uptime()),
        memory: {
          rssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
          heapTotalBytes: mem.heapTotal,
          externalBytes: mem.external,
        },
        storage,
        configPersisted: Boolean(cloudConfig.configPath),
        projects,
      });
      return true;
    }

    const resetMatch = RESET_ROUTE_RE.exec(pathname);
    if (resetMatch) {
      if (request.method !== 'POST') {
        send(response, 405, '请求方法不受支持', { Allow: 'POST' });
        return true;
      }
      const originErr = verifySameOrigin(request, origin, '禁止跨站重置项目口令');
      if (originErr) {
        json(response, originErr.status, originErr.body);
        return true;
      }
      const slug = resetMatch[1];
      const projectConfig = cloudConfig.projects.get(slug);
      if (!projectConfig) {
        json(response, 404, { ok: false, code: 'PROJECT_NOT_FOUND', message: '未找到指定项目' });
        return true;
      }
      let body;
      try {
        body = await readSmallJsonBody(request);
      } catch (error) {
        const err = /** @type {any} */ (error);
        if (err?.status === 413) {
          json(response, 413, { ok: false, message: '请求体过大' }, { Connection: 'close' });
          return true;
        }
        if (err?.status === 415) {
          json(response, 415, { ok: false, code: 'CONTENT_TYPE_UNSUPPORTED', message: '仅支持 application/json' });
          return true;
        }
        json(response, 400, { ok: false, code: 'BAD_REQUEST', message: '请求体格式无效' });
        return true;
      }
      const target = body?.target;
      if (!RESET_TARGET_SET.has(target)) {
        json(response, 400, { ok: false, code: 'INVALID_RESET_TARGET', message: 'target 仅支持 view、review 或 both' });
        return true;
      }
      const hasView = Boolean(projectConfig.viewToken);
      const hasReview = Boolean(projectConfig.reviewToken);
      if (target === 'view' && !hasView) {
        json(response, 400, { ok: false, code: 'TOKEN_NOT_CONFIGURED', message: '该项目未配置只读口令，无法重置' });
        return true;
      }
      if (target === 'review' && !hasReview) {
        json(response, 400, { ok: false, code: 'TOKEN_NOT_CONFIGURED', message: '该项目未配置评论口令，无法重置' });
        return true;
      }
      /** @type {{ viewToken?: string, reviewToken?: string }} */
      const updates = {};
      if ((target === 'view' || target === 'both') && hasView) updates.viewToken = generateShareToken();
      if ((target === 'review' || target === 'both') && hasReview) updates.reviewToken = generateShareToken();
      if (Object.keys(updates).length === 0) {
        json(response, 400, { ok: false, code: 'TOKEN_NOT_CONFIGURED', message: '该项目未配置可重置的分享口令' });
        return true;
      }
      let persisted = false;
      try {
        persisted = await persistTokensToConfig(slug, updates);
      } catch {
        json(response, 500, { ok: false, code: 'PERSIST_FAILED', message: '写入配置文件失败，原口令未变更' });
        return true;
      }
      if (updates.viewToken !== undefined) projectConfig.viewToken = updates.viewToken;
      if (updates.reviewToken !== undefined) projectConfig.reviewToken = updates.reviewToken;
      wsRegistry?.disconnectStale?.(slug, projectConfig);
      runtimes?.get?.(slug)?.events?.disconnectClients?.();
      json(response, 200, {
        ok: true,
        slug,
        target,
        persisted,
        tokens: buildTokenStatus(projectConfig),
        shareUrls: buildShareUrls(origin, slug, projectConfig),
      });
      return true;
    }

    json(response, 404, { ok: false, code: 'ADMIN_ROUTE_NOT_FOUND', message: '管理接口不存在' });
    return true;
  }

  return { enabled, canHandle, handle };
}
