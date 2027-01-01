// @ts-check
import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { read, SCHEMA_VERSION, StoreError, validate, validateDocument } from '@miyoo/schema';
import { patch, write } from '../storage/schema-backup.mjs';
import { acquireProjectDocsLock } from '../storage/mutation-coordinator.mjs';
import { isValidSlug, profileDirFor, projectIdFor, within } from '../kernel/project-location.mjs';
import { isPlainObject } from '../kernel/runtime-utils.mjs';

const BOARD_ID_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;
const CONNECT_PROXY_ROUTE_PATTERN = /^\/api\/boards\/([^/]+)\/connect-proxy$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const UNSAFE_URL_CHARS = /[\s\p{Cc}\\]/u;
const AUTHORITY_LOOPBACK_WITH_PORT = /^(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/i;
const MAX_JSON_BODY_BYTES = 16 * 1024;
const ALLOWED_BODY_KEYS = new Set(['origin', 'url']);

class ConnectProxyError extends Error {
  /** @param {number} status @param {string} code @param {string} message @param {Record<string, any>} [extra] */
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** @param {number} status @param {string} code @param {string} message @param {Record<string, any>} [extra] @returns {never} */
function reject(status, code, message, extra) {
  throw new ConnectProxyError(status, code, message, extra);
}

/** @param {unknown} referer @param {string} origin */
function isValidSameOriginReferer(referer, origin) {
  if (referer === undefined) return true;
  if (typeof referer !== 'string') return false;
  try { return new URL(referer).origin === origin; } catch { return false; }
}

/**
 * @param {import('node:http').IncomingMessage} request
 * @param {string} origin
 * @param {((token: string) => boolean) | null | undefined} verifyPageToken
 */
export function assertConnectProxyAuthorized(request, origin, verifyPageToken) {
  if (request.headers.origin !== origin) {
    reject(403, 'ORIGIN_FORBIDDEN', 'Origin 不匹配，拒绝跨站接入请求');
  }
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin') {
    reject(403, 'CROSS_SITE_FORBIDDEN', '禁止跨站调用代理接入接口');
  }
  if (!isValidSameOriginReferer(request.headers.referer, origin)) {
    reject(403, 'ORIGIN_FORBIDDEN', 'Referer 来源不匹配');
  }
  if (
    request.headers['x-miyoo-agent'] !== undefined ||
    request.headers['x-miyoo-mcp'] !== undefined ||
    request.headers['x-miyoo-agent-token'] !== undefined
  ) {
    reject(403, 'AGENT_HEADER_FORBIDDEN', 'Agent 请求头无权代理接入本机端口');
  }
  const pageToken = request.headers['x-miyoo-page-token'];
  if (typeof pageToken !== 'string' || !pageToken) {
    reject(403, 'PAGE_TOKEN_REQUIRED', '缺少可信画布页面令牌，请刷新主画布后重试');
  }
  if (typeof verifyPageToken !== 'function' || !verifyPageToken(pageToken)) {
    reject(403, 'PAGE_TOKEN_INVALID', '可信画布页面令牌无效或已过期，请刷新主画布后重试');
  }
}

/**
 * Strictly validate an HTTP loopback URL with an explicit port and no userinfo.
 */
/**
 * @param {unknown} raw
 * @returns {URL | null}
 */
export function parseLoopbackHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw || UNSAFE_URL_CHARS.test(raw)) return null;
  if (!/^http:\/\//i.test(raw)) return null;
  const rest = raw.slice(7);
  const slashIndex = rest.search(/[/?#]/);
  const authority = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
  if (!authority || authority.includes('@')) return null;
  const authorityMatch = AUTHORITY_LOOPBACK_WITH_PORT.exec(authority);
  if (!authorityMatch) return null;
  const [, rawHost, rawPort] = authorityMatch;
  const portNum = Number(rawPort);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535 || String(portNum) !== rawPort) {
    return null;
  }
  const parsed = URL.parse(raw);
  if (!parsed || parsed.protocol !== 'http:' || parsed.username || parsed.password) return null;
  if (!LOOPBACK_HOSTS.has(parsed.hostname) || parsed.hostname !== rawHost.toLowerCase()) return null;
  return parsed;
}

/**
 * @param {import('node:http').IncomingMessage} request
 * @returns {Promise<URL>}
 */
async function readStrictJsonBody(request) {
  const rawContentType = String(request.headers['content-type'] ?? '');
  const mediaType = rawContentType.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    reject(415, 'UNSUPPORTED_MEDIA_TYPE', '请求 Content-Type 必须为 application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_JSON_BODY_BYTES) {
      reject(413, 'PAYLOAD_TOO_LARGE', '接入请求体过大');
    }
    chunks.push(chunk);
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    reject(400, 'INVALID_JSON', '请求体不是合法 JSON');
  }
  if (!isPlainObject(parsed)) {
    reject(422, 'INVALID_BODY', '请求体必须是 JSON 对象');
  }
  const unknownKeys = Object.keys(parsed).filter(key => !ALLOWED_BODY_KEYS.has(key));
  if (unknownKeys.length) {
    reject(422, 'FORBIDDEN_FIELDS', `请求体包含不支持的字段：${unknownKeys.join('、')}`);
  }
  const hasOrigin = Object.hasOwn(parsed, 'origin');
  const hasUrl = Object.hasOwn(parsed, 'url');
  if (!hasOrigin && !hasUrl) {
    reject(422, 'MISSING_TARGET_ORIGIN', '必须提供待接入的本机回环地址 origin');
  }
  /** @type {URL | null} */
  let targetUrl = null;
  if (hasOrigin) {
    const parsedOrigin = parseLoopbackHttpUrl(parsed.origin);
    if (!parsedOrigin || parsedOrigin.origin !== parsed.origin) {
      reject(422, 'INVALID_LOOPBACK_ORIGIN', '仅允许接入带合法端口的本机回环 HTTP origin（127.0.0.1 / localhost / [::1]）');
    }
    targetUrl = parsedOrigin;
  }
  if (hasUrl) {
    const parsedUrl = parseLoopbackHttpUrl(parsed.url);
    if (!parsedUrl) {
      reject(422, 'INVALID_LOOPBACK_URL', '仅允许接入带合法端口且无账密的本机回环 HTTP 地址');
    }
    if (targetUrl && targetUrl.origin !== parsedUrl.origin) {
      reject(422, 'ORIGIN_MISMATCH', '请求参数 origin 与 url 的来源不一致');
    }
    targetUrl ??= parsedUrl;
  }
  if (!targetUrl) {
    reject(422, 'MISSING_TARGET_ORIGIN', '必须提供待接入的本机回环地址 origin');
  }
  return targetUrl;
}

/** @param {string} projectDir */
async function assertSafeCanvasPaths(projectDir) {
  const projectReal = await realpath(projectDir);
  const descDir = path.join(projectReal, 'canvas');
  const descStat = await lstat(descDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!descStat || descStat.isSymbolicLink() || !descStat.isDirectory()) {
    reject(403, 'PATH_FORBIDDEN', '描述目录必须是项目内的普通目录');
  }
  const descReal = await realpath(descDir);
  if (!within(projectReal, descReal)) {
    reject(403, 'PATH_FORBIDDEN', '描述目录越出项目根目录');
  }
  const canvasFile = path.join(descReal, 'canvas.json');
  const canvasStat = await lstat(canvasFile).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!canvasStat || canvasStat.isSymbolicLink() || !canvasStat.isFile()) {
    reject(404, 'CANVAS_MISSING', '项目 canvas.json 不存在或不可写');
  }
  return {
    projectReal,
    projectId: projectIdFor(projectReal),
    descReal,
    canvasFile,
  };
}

/**
 * @param {string} targetPath
 * @returns {Promise<string>}
 */
async function resolveNearestExistingAncestor(targetPath) {
  let probe = path.resolve(targetPath);
  /** @type {string[]} */
  const segments = [];
  while (true) {
    const stat = await lstat(probe).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
    if (stat) {
      if (stat.isSymbolicLink()) {
        reject(403, 'PROFILE_INVALID', '本机配置目录及其祖先路径禁止符号链接');
      }
      if (!stat.isDirectory()) {
        reject(403, 'PROFILE_INVALID', '本机配置目录必须是普通目录');
      }
      const ancestorReal = await realpath(probe);
      return segments.length ? path.join(ancestorReal, ...segments) : ancestorReal;
    }
    const parent = path.dirname(probe);
    if (parent === probe) {
      reject(403, 'PROFILE_INVALID', '本机配置路径无效');
    }
    segments.unshift(path.basename(probe));
    probe = parent;
  }
}

/** @param {{ projectReal: string, targetProfileDir: string }} params */
export async function assertSafeProfileTarget({ projectReal, targetProfileDir }) {
  const resolvedTarget = path.resolve(targetProfileDir);
  const parentDir = path.dirname(resolvedTarget);
  const parentStat = await lstat(parentDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (parentStat?.isSymbolicLink()) {
    reject(403, 'PROFILE_INVALID', '本机配置父目录禁止符号链接');
  }
  const predictedProfileReal = await resolveNearestExistingAncestor(resolvedTarget);
  if (predictedProfileReal === projectReal || within(projectReal, predictedProfileReal)) {
    reject(403, 'PROFILE_IN_REPO', '本机配置目录不得位于项目仓库内');
  }
  await mkdir(resolvedTarget, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(resolvedTarget);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    reject(403, 'PROFILE_INVALID', '本机配置目录必须是普通目录');
  }
  const profileReal = await realpath(resolvedTarget);
  if (profileReal === projectReal || within(projectReal, profileReal)) {
    reject(403, 'PROFILE_IN_REPO', '本机配置目录不得位于项目仓库内');
  }
  const profileFile = path.join(profileReal, 'profile.json');
  const fileStat = await lstat(profileFile).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
    reject(403, 'PROFILE_INVALID', '本机 profile.json 必须是普通文件');
  }
  return { profileReal, profileFile, existed: Boolean(fileStat) };
}

/**
 * @param {any[] | undefined} services
 * @param {string} targetOrigin
 */
function findMatchingService(services, targetOrigin) {
  for (const service of services ?? []) {
    if (!service || typeof service !== 'object') continue;
    const candidates = [service.origin, ...(service.aliases ?? [])];
    for (const candidate of candidates) {
      const parsed = URL.parse(candidate);
      if (parsed && parsed.origin === targetOrigin) return service;
    }
  }
  return null;
}

/**
 * @param {any[] | undefined} existingServices
 * @param {string} port
 */
function allocateServiceId(existingServices, port) {
  const used = new Set((existingServices ?? []).map(item => item?.id).filter(Boolean));
  const base = `local-${port}`;
  if (!used.has(base) && base.length <= 30) return base;
  for (let index = 2; index < 1000; index++) {
    const candidate = `${base}-${index}`;
    if (candidate.length <= 30 && !used.has(candidate)) return candidate;
  }
  throw new ConnectProxyError(500, 'SERVICE_ID_EXHAUSTED', '无法生成唯一的本机服务 ID');
}

/** @param {URL} parsedUrl */
function effectiveNumericPort(parsedUrl) {
  if (parsedUrl.port) return parsedUrl.port;
  return parsedUrl.protocol === 'https:' ? '443' : '80';
}

/**
 * @template T
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
export async function retryConflict(run) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof StoreError) || error.code !== 'ETAG_CONFLICT' || attempt >= 10) {
        throw error;
      }
    }
  }
}

/** @param {string} subpath */
export function matchConnectProxyRoute(subpath) {
  const match = CONNECT_PROXY_ROUTE_PATTERN.exec(subpath);
  return match ? match[1] : null;
}

/**
 * @param {import('node:http').IncomingMessage} request
 * @param {{ subpath: string, origin: string, meta: any, profileDir?: string | null, miyooHomeDir?: string, verifyPageToken?: ((token: string) => boolean) | null, loadRuntime?: (() => Promise<any>) | null, withInternalWrite?: ((docs: string[], fn: () => Promise<any>) => Promise<any>) | null, onMutated?: ((info?: any) => void) | null }} options
 */
export async function handleConnectProxyRequest(request, {
  subpath, origin, meta, profileDir, miyooHomeDir, verifyPageToken, loadRuntime, withInternalWrite = null, onMutated,
}) {
  const rawBoardId = matchConnectProxyRoute(subpath);
  if (!rawBoardId) return null;
  if (request.method !== 'POST') {
    return { status: 405, body: { ok: false, code: 'METHOD_NOT_ALLOWED', message: '请求方法不受支持' }, headers: { Allow: 'POST' } };
  }

  try {
    assertConnectProxyAuthorized(request, origin, verifyPageToken);

    if (!BOARD_ID_PATTERN.test(rawBoardId)) {
      reject(400, 'INVALID_BOARD_ID', '画板 ID 格式非法');
    }

    const requestedTarget = await readStrictJsonBody(request);
    const { projectReal, projectId, descReal, canvasFile } = await assertSafeCanvasPaths(meta.projectDir);

    const initialCanvas = (await read(canvasFile)).data;
    const initialBoard = (initialCanvas.scenes ?? []).find((/** @type {any} */ item) => item?.id === rawBoardId);
    if (!initialBoard) {
      reject(404, 'BOARD_NOT_FOUND', '未找到目标画板');
    }
    const initialKind = initialBoard.source?.kind;
    if ((initialKind !== 'url' && initialKind !== 'miniapp') || initialBoard.source.url === undefined || initialBoard.source.service !== undefined || initialBoard.source.path !== undefined) {
      if ((initialKind === 'url' || initialKind === 'miniapp') && initialBoard.source.service !== undefined) {
        reject(409, 'BOARD_ALREADY_PROXIED', '该画板已接入画布代理服务');
      }
      reject(422, 'BOARD_NOT_DIRECT_URL', '当前画板不是绝对 URL 直连画板');
    }
    const boardUrl = parseLoopbackHttpUrl(initialBoard.source.url);
    if (!boardUrl) {
      reject(422, 'BOARD_NOT_LOOPBACK', '仅允许一键接入带合法端口且无账密的本机回环 HTTP 画板');
    }
    if (boardUrl.origin !== requestedTarget.origin) {
      reject(403, 'ORIGIN_MISMATCH', '请求接入的回环来源与画板当前直连 URL 不一致');
    }

    const targetProfileDir = profileDir ?? profileDirFor(projectId, miyooHomeDir);
    const { profileReal, profileFile } = await assertSafeProfileTarget({ projectReal, targetProfileDir });

    const normalizedPath = `${boardUrl.pathname}${boardUrl.search}${boardUrl.hash}`;

    // 写 profile.json 前预检 profile 状态与模拟改写后的 canvas 全量校验，避免遗留孤立服务登记。
    /** @type {any} */
    let preflightProfile = null;
    try {
      preflightProfile = await read(profileFile);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') throw error;
    }
    let projectedServiceId;
    let projectedProfile;
    if (preflightProfile) {
      const currentProfile = preflightProfile.data;
      if (currentProfile?.id && currentProfile.id !== projectId) {
        reject(403, 'PROJECT_MISMATCH', '本机 profile.json 的项目 ID 与当前项目不一致');
      }
      const matched = findMatchingService(currentProfile.services, boardUrl.origin);
      if (matched) {
        if (matched.proxy === false) {
          reject(409, 'SERVICE_PROXY_DISABLED', '该服务已在 profile.json 显式关闭代理（proxy: false），请手动修改配置后再试');
        }
        projectedServiceId = matched.id;
        projectedProfile = currentProfile;
      } else {
        projectedServiceId = allocateServiceId(currentProfile.services, effectiveNumericPort(boardUrl));
        projectedProfile = {
          ...currentProfile,
          services: [...(currentProfile.services ?? []), { id: projectedServiceId, origin: boardUrl.origin }],
        };
      }
    } else {
      projectedServiceId = allocateServiceId([], effectiveNumericPort(boardUrl));
      projectedProfile = {
        schema: SCHEMA_VERSION,
        id: projectId,
        ...(isValidSlug(meta.slug) ? { slug: meta.slug } : {}),
        services: [{ id: projectedServiceId, origin: boardUrl.origin }],
      };
    }

    const simulatedCanvas = structuredClone(initialCanvas);
    const simulatedBoard = (simulatedCanvas.scenes ?? []).find((/** @type {any} */ item) => item?.id === rawBoardId);
    if (!simulatedBoard) {
      reject(404, 'BOARD_NOT_FOUND', '未找到目标画板');
    }
    /**
     * @param {any} source
     * @param {string} serviceId
     */
    const buildProxiedSource = (source, serviceId) => {
      if (source?.kind === 'miniapp') {
        const next = { ...source, service: serviceId, path: normalizedPath };
        delete next.url;
        return next;
      }
      const extensionFields = Object.fromEntries(
        Object.entries(source).filter(([key]) => key.startsWith('x-')),
      );
      return {
        ...extensionFields,
        kind: 'url',
        service: serviceId,
        path: normalizedPath,
      };
    };
    simulatedBoard.source = buildProxiedSource(simulatedBoard.source, projectedServiceId);
    const preflightIssues = await validate(
      { canvas: simulatedCanvas, profile: projectedProfile },
      { origin: 'local', profileDir: profileReal, descDir: descReal, realpath },
    );
    const preflightCanvasErrors = preflightIssues.filter(item => item.level === 'error' && item.path.startsWith('/canvas.json'));
    if (preflightCanvasErrors.length) {
      reject(422, 'CANVAS_INVALID', preflightCanvasErrors.map(item => item.message).join('；'));
    }

    /** @type {string | null} */ let serviceId = null;
    let reusedService = false;
    /** @type {any} */ let savedProfile = null;
    /** @type {string | null} */ let profileEtag = null;
    /** @type {any} */ let profileStat = null;
    let profileWritten = false;

    const persistProxyMount = async () => {
      await retryConflict(async () => {
        /** @type {any} */ let existing = null;
        try { existing = await read(profileFile); }
        catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') throw error; }

        if (existing) {
          const currentProfile = existing.data;
          if (currentProfile?.id && currentProfile.id !== projectId) reject(403, 'PROJECT_MISMATCH', '本机 profile.json 的项目 ID 与当前项目不一致');
          const matched = findMatchingService(currentProfile.services, boardUrl.origin);
          if (matched) {
            if (matched.proxy === false) reject(409, 'SERVICE_PROXY_DISABLED', '该服务已在 profile.json 显式关闭代理（proxy: false），请手动修改配置后再试');
            serviceId = matched.id; reusedService = true; savedProfile = currentProfile; profileEtag = existing.etag; profileStat = null; profileWritten = false;
            return;
          }
          const written = await patch(profileFile, async draft => {
            const dup = findMatchingService(draft.services, boardUrl.origin);
            if (dup) {
              if (dup.proxy === false) reject(409, 'SERVICE_PROXY_DISABLED', '该服务已在 profile.json 显式关闭代理（proxy: false），请手动修改配置后再试');
              serviceId = dup.id; reusedService = true;
            } else {
              draft.services ??= []; serviceId = allocateServiceId(draft.services, effectiveNumericPort(boardUrl)); reusedService = false;
              draft.services.push({ id: serviceId, origin: boardUrl.origin });
            }
            const structIssues = validateDocument('profile', draft);
            if (structIssues.length) reject(422, 'PROFILE_INVALID', structIssues.map(item => item.message).join('；'));
          }, { expectedEtag: existing.etag });
          savedProfile = written.data; profileEtag = written.etag; profileStat = written.stat ?? null; profileWritten = !reusedService;
          return;
        }

        serviceId = allocateServiceId([], effectiveNumericPort(boardUrl));
        reusedService = false;
        const freshProfile = { schema: SCHEMA_VERSION, id: projectId, ...(isValidSlug(meta.slug) ? { slug: meta.slug } : {}), services: [{ id: serviceId, origin: boardUrl.origin }] };
        const structIssues = validateDocument('profile', freshProfile);
        if (structIssues.length) reject(422, 'PROFILE_INVALID', structIssues.map(item => item.message).join('；'));
        const written = await write(profileFile, freshProfile, { expectedEtag: null });
        savedProfile = written.data; profileEtag = written.etag; profileStat = written.stat ?? null; profileWritten = true;
      });

      return await retryConflict(async () => {
        const currentCanvas = await read(canvasFile);
        return await patch(canvasFile, async draft => {
          const index = (draft.scenes ?? []).findIndex((/** @type {any} */ item) => item?.id === rawBoardId);
          if (index < 0) reject(404, 'BOARD_NOT_FOUND', '未找到目标画板');
          const scene = draft.scenes[index];
          const liveUrl = parseLoopbackHttpUrl(scene.source?.url);
          if ((scene.source?.kind !== 'url' && scene.source?.kind !== 'miniapp') || !liveUrl || liveUrl.origin !== boardUrl.origin) {
            reject(409, 'BOARD_SOURCE_CHANGED', '画板来源在接入期间发生变化，请重试');
          }
          scene.source = buildProxiedSource(scene.source, /** @type {string} */ (serviceId));
          const issues = await validate({ canvas: draft, profile: savedProfile }, { origin: 'local', profileDir: profileReal, descDir: descReal, realpath });
          const canvasErrors = issues.filter(item => item.level === 'error' && item.path.startsWith('/canvas.json'));
          if (canvasErrors.length) reject(422, 'CANVAS_INVALID', canvasErrors.map(item => item.message).join('；'));
        }, { expectedEtag: currentCanvas.etag });
      });
    };

    const canvasResult = await acquireProjectDocsLock(projectReal, ['canvas', 'profile'], () => (
      typeof withInternalWrite === 'function' ? withInternalWrite(['canvas', 'profile'], persistProxyMount) : persistProxyMount()
    ));

    if (meta.profileDir !== profileReal) meta.profileDir = profileReal;
    if (profileWritten) onMutated?.({ doc: 'profile', etag: profileEtag, stat: profileStat, patch: { op: 'connect-proxy', serviceId } });
    onMutated?.({ doc: 'canvas', etag: canvasResult.etag, stat: canvasResult.stat ?? null, patch: { op: 'connect-proxy', boardId: rawBoardId, serviceId } });
    const loaded = loadRuntime ? await loadRuntime() : null;
    const serviceSummary = loaded?.routing?.summary?.services?.find((/** @type {any} */ item) => item.id === serviceId);
    const updatedBoard = canvasResult.data.scenes.find((/** @type {any} */ item) => item?.id === rawBoardId);

    return {
      status: 200,
      body: {
        ok: true,
        board: updatedBoard,
        service: { id: serviceId, origin: boardUrl.origin, proxyOrigin: serviceSummary?.proxyOrigin ?? null },
        reusedService,
        etags: { canvas: canvasResult.etag, profile: profileEtag },
      },
    };
  } catch (error) {
    if (error instanceof ConnectProxyError) {
      return {
        status: error.status,
        body: { ok: false, code: error.code, message: error.message, ...error.extra },
      };
    }
    if (error instanceof StoreError) {
      const status = error.code === 'ETAG_CONFLICT' ? 409 : error.code === 'FILE_MISSING' ? 404 : 422;
      return {
        status,
        body: { ok: false, code: error.code, message: error.message },
      };
    }
    const err = /** @type {{ status?: number, message?: string }} */ (error);
    const status = err?.status ?? 500;
    return {
      status,
      body: {
        ok: false,
        code: 'CONNECT_PROXY_FAILED',
        message: err?.message ?? '接入代理失败',
        etagHint: createHash('sha256').update(String(rawBoardId ?? '')).digest('hex').slice(0, 8),
      },
    };
  }
}
