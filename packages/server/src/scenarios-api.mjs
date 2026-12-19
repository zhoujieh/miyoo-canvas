import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { boardNeedsIsolatedSubdomain, patch, read, SCHEMA_VERSION, validate, write } from '@miyoo/schema';
import { profileDirFor, resolveSafeLocalProfileDir, within } from './project-location.mjs';
import {
  isValidIdentityId,
  normalizeCredentialCookies,
  normalizeCredentialHeaders,
  summarizeIdentities,
} from './identities.mjs';
import {
  deleteMockProfile,
  isValidMockId,
  loadProjectMocks,
  saveMockProfile,
} from './mock-engine.mjs';
import { sanitizeRecordedResponse } from './mock-sanitizer.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const UNSAFE_HEADER_CHARS = /[\r\n\0]/;
const RECORD_HOP_BY_HOP_HEADERS = new Set([
  'host', 'content-length', 'accept-encoding',
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function checkSameOrigin(request, origin, verifyPageToken, mutating = false) {
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return { status: 403, body: { ok: false, message: '禁止跨站访问场景接口' } };
  }
  const reqOrigin = request.headers.origin;
  if (reqOrigin !== undefined && reqOrigin !== origin) {
    return { status: 403, body: { ok: false, message: '请求来源不匹配' } };
  }
  if (mutating && (reqOrigin !== undefined || fetchSite !== undefined) && typeof verifyPageToken === 'function') {
    const token = request.headers['x-miyoo-page-token'];
    if (!verifyPageToken(token)) {
      return { status: 403, body: { ok: false, message: '页面令牌缺失或无效' } };
    }
  }
  return null;
}

function lookupLoopback(hostname, options, callback) {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    const local = addresses.filter(({ address }) => address === '127.0.0.1' || address === '::1');
    if (!local.length) return callback(new Error('上游主机未解析到回环地址'));
    if (options.all) callback(null, local);
    else callback(null, local[0].address, local[0].family);
  });
}

function decompressResponse(buffer, encoding) {
  const enc = String(encoding ?? '').trim().toLowerCase();
  if (!enc || enc === 'identity') return buffer;
  const options = { maxOutputLength: MAX_RECORD_BYTES };
  if (enc === 'gzip' || enc === 'x-gzip') return gunzipSync(buffer, options);
  if (enc === 'br') return brotliDecompressSync(buffer, options);
  if (enc === 'deflate') return inflateSync(buffer, options);
  return buffer;
}

async function fetchLoopbackEndpoint({ serviceOrigin, method = 'GET', reqPath = '/', identitySession = null, requestBody = null, requestHeaders = {} }) {
  const target = URL.parse(serviceOrigin);
  if (!target || !['http:', 'https:'].includes(target.protocol) || target.origin !== serviceOrigin || !LOOPBACK_HOSTS.has(target.hostname)) {
    throw Object.assign(new Error('仅允许录制已登记的回环服务接口'), { status: 400 });
  }
  if (typeof reqPath !== 'string' || !reqPath.startsWith('/') || reqPath.startsWith('//') || /[\\#\r\n]/.test(reqPath)) {
    throw Object.assign(new Error('录制接口路径无效'), { status: 400 });
  }
  const headers = { 'accept-encoding': 'identity', host: target.host };
  const rawReqHeaders = requestHeaders && typeof requestHeaders === 'object' && !Array.isArray(requestHeaders)
    ? requestHeaders
    : {};
  const connectionHopHeaders = new Set();
  for (const [k, v] of Object.entries(rawReqHeaders)) {
    if (k.toLowerCase() === 'connection') {
      for (const token of String(v ?? '').split(',')) {
        const trimmed = token.trim().toLowerCase();
        if (trimmed) connectionHopHeaders.add(trimmed);
      }
    }
  }
  for (const [k, v] of Object.entries(rawReqHeaders)) {
    const lower = k.toLowerCase();
    const text = String(v ?? '');
    if (
      !HTTP_HEADER_NAME_PATTERN.test(k) ||
      UNSAFE_HEADER_CHARS.test(text) ||
      RECORD_HOP_BY_HOP_HEADERS.has(lower) ||
      connectionHopHeaders.has(lower) ||
      lower.startsWith('proxy-')
    ) {
      continue;
    }
    headers[lower] = text;
  }
  if (identitySession) {
    delete headers.cookie;
    delete headers.authorization;
    for (const managed of identitySession.managedHeaderNames ?? []) delete headers[managed];
    if (identitySession.cookieHeader) headers.cookie = identitySession.cookieHeader;
    for (const [k, v] of identitySession.headers ?? []) headers[k] = v;
  }

  let payload = null;
  if (requestBody !== null && requestBody !== undefined && !['GET', 'HEAD'].includes(method.toUpperCase())) {
    payload = typeof requestBody === 'string' ? Buffer.from(requestBody, 'utf8') : Buffer.from(JSON.stringify(requestBody), 'utf8');
    if (!headers['content-type']) headers['content-type'] = 'application/json; charset=utf-8';
    headers['content-length'] = String(payload.length);
  }

  return new Promise((resolve, reject) => {
    const transport = target.protocol === 'https:' ? https : http;
    const req = transport.request(target, {
      path: reqPath,
      method: method.toUpperCase(),
      headers,
      lookup: lookupLoopback,
      timeout: 10_000,
    }, res => {
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > MAX_RECORD_BYTES) {
          req.destroy(Object.assign(new Error('接口响应体积超过 2MB 录制上限'), { status: 413 }));
          return;
        }
        chunks.push(chunk);
      });
      res.once('end', () => {
        try {
          const raw = Buffer.concat(chunks);
          const decoded = decompressResponse(raw, res.headers['content-encoding']);
          resolve({ status: res.statusCode ?? 200, headers: res.headers, bodyBuffer: decoded });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('录制请求上游超时'), { status: 504 })));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function resolveSafeLocalProfileFile({ projectDir, profileDir, projectId, miyooHomeDir }) {
  const rawTargetDir = profileDir || profileDirFor(projectId, miyooHomeDir);
  const { projectReal, descReal, profileDir: targetDir, existed } = await resolveSafeLocalProfileDir(projectDir, rawTargetDir);
  if (!existed) {
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
  }
  const finalDirStat = await lstat(targetDir);
  if (finalDirStat.isSymbolicLink() || !finalDirStat.isDirectory()) {
    throw Object.assign(new Error('本机配置目录必须是普通目录且禁止符号链接'), { status: 400 });
  }
  const finalDirReal = await realpath(targetDir);
  if (within(projectReal, finalDirReal) || within(descReal, finalDirReal)) {
    throw Object.assign(new Error('安全边界拒绝：场景账号凭据严禁写入项目仓库目录'), { status: 403 });
  }
  const file = path.join(finalDirReal, 'profile.json');
  const fileStat = await lstat(file).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (fileStat) {
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw Object.assign(new Error('本机 profile.json 必须是普通文件且不得为符号链接'), { status: 400 });
    }
    const fileReal = await realpath(file);
    if (within(projectReal, fileReal) || within(descReal, fileReal)) {
      throw Object.assign(new Error('安全边界拒绝：场景账号凭据严禁写入项目仓库目录'), { status: 403 });
    }
  }
  return { profileDir: finalDirReal, profileFile: file, exists: Boolean(fileStat) };
}

async function readLocalProfileOptional(projectDir, profileDir) {
  if (!projectDir || !profileDir) return null;
  try {
    const { projectReal, descReal, profileDir: safeDir, existed } = await resolveSafeLocalProfileDir(projectDir, profileDir);
    if (!existed) return null;
    const file = path.join(safeDir, 'profile.json');
    const fileStat = await lstat(file).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
    if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
    const fileReal = await realpath(file);
    if (within(projectReal, fileReal) || within(descReal, fileReal)) return null;
    return (await read(file)).data;
  } catch {
    return null;
  }
}

async function updateLocalIdentityCredentials({ projectDir, profileDir, projectId, slug, miyooHomeDir, identityId, credentials, clear = false }) {
  const { profileDir: targetDir, profileFile, exists } = await resolveSafeLocalProfileFile({
    projectDir, profileDir, projectId, miyooHomeDir,
  });
  let savedProfile;
  if (!exists) {
    const initial = { schema: SCHEMA_VERSION, id: projectId, ...(slug ? { slug } : {}), services: [] };
    if (!clear) {
      initial.identities = { [identityId]: credentials };
    }
    const issues = await validate({ profile: initial, canvas: { schema: SCHEMA_VERSION } }, { origin: 'local', profileDir: targetDir, descDir: path.join(projectDir, 'canvas') });
    const errs = issues.filter(i => i.level === 'error' && i.path.startsWith('/profile.json'));
    if (errs.length) throw Object.assign(new Error(errs[0].message), { status: 422, diagnostics: errs });
    savedProfile = (await write(profileFile, initial, { expectedEtag: null })).data;
  } else {
    const current = await read(profileFile);
    savedProfile = (await patch(profileFile, async draft => {
      draft.identities = draft.identities && typeof draft.identities === 'object' ? { ...draft.identities } : {};
      if (clear) {
        delete draft.identities[identityId];
        if (!Object.keys(draft.identities).length) delete draft.identities;
      } else {
        draft.identities[identityId] = credentials;
      }
      const issues = await validate({ profile: draft, canvas: { schema: SCHEMA_VERSION } }, { origin: 'local', profileDir: targetDir, descDir: path.join(projectDir, 'canvas') });
      const errs = issues.filter(i => i.level === 'error' && i.path.startsWith('/profile.json'));
      if (errs.length) throw Object.assign(new Error(errs[0].message), { status: 422, diagnostics: errs });
    }, { expectedEtag: current.etag })).data;
  }
  return { profileDir: targetDir, profile: savedProfile };
}

export function matchScenariosRoute(subpath) {
  return subpath === '/api/identities' ||
    subpath.startsWith('/api/identities/') ||
    subpath === '/api/mocks' ||
    subpath.startsWith('/api/mocks/');
}

/**
 * 处理 `/<slug>/api/identities*` 与 `/<slug>/api/mocks*` 请求。
 */
export async function handleScenariosRequest(request, {
  subpath,
  origin,
  meta,
  descDir,
  profileDir,
  miyooHomeDir,
  identityStore,
  traffic,
  verifyPageToken,
  readJson,
  load,
  onMutated,
}) {
  const mutating = !['GET', 'HEAD'].includes(request.method);
  const authError = checkSameOrigin(request, origin, verifyPageToken, mutating);
  if (authError) return authError;

  try {
    // --- 1. 场景身份 API ---
    if (subpath === '/api/identities') {
      if (request.method === 'GET') {
        const data = await load();
        const profile = await readLocalProfileOptional(meta.projectDir ?? path.dirname(descDir), profileDir);
        const identities = summarizeIdentities(data.canvas?.identities ?? [], profile?.identities ?? {});
        return { status: 200, body: { ok: true, identities } };
      }
      if (request.method === 'POST') {
        const body = await readJson(request);
        const id = body?.id;
        const name = typeof body?.name === 'string' ? body.name.trim() : '';
        if (!isValidIdentityId(id)) return { status: 422, body: { ok: false, message: '身份 ID 格式无效' } };
        if (!name || name.length > 64) return { status: 422, body: { ok: false, message: '身份名称须为 1..64 字' } };
        for (const forbidden of ['cookies', 'cookie', 'headers', 'token', 'password', 'authorization', 'credentials', 'secret']) {
          if (Object.hasOwn(body, forbidden)) {
            return { status: 422, body: { ok: false, message: '身份元信息禁止携带凭据字段，请通过 /credentials 存入本机配置' } };
          }
        }
        const canvasFile = path.join(descDir, 'canvas.json');
        const current = await read(canvasFile);
        const nextEntry = {
          id,
          name,
          ...(typeof body.description === 'string' && body.description.trim() ? { description: body.description.trim().slice(0, 200) } : {}),
          ...(body.isDefault === true ? { isDefault: true } : {}),
        };
        await patch(canvasFile, async canvas => {
          canvas.identities ??= [];
          if (nextEntry.isDefault) {
            for (const item of canvas.identities) {
              if (item.id !== id && item.isDefault) delete item.isDefault;
            }
          }
          const idx = canvas.identities.findIndex(item => item.id === id);
          if (idx >= 0) canvas.identities[idx] = nextEntry;
          else canvas.identities.push(nextEntry);
          const issues = await validate({ canvas }, { origin: 'repo', descDir });
          const errs = issues.filter(i => i.level === 'error');
          if (errs.length) throw Object.assign(new Error(errs[0].message), { status: 422, diagnostics: errs });
        }, { expectedEtag: current.etag });
        onMutated?.();
        const profile = await readLocalProfileOptional(meta.projectDir ?? path.dirname(descDir), profileDir);
        const updatedCanvas = (await read(canvasFile)).data;
        return {
          status: 200,
          body: { ok: true, identities: summarizeIdentities(updatedCanvas.identities ?? [], profile?.identities ?? {}) },
        };
      }
      return { status: 405, body: { ok: false, message: '请求方法不受支持' }, headers: { Allow: 'GET, POST' } };
    }

    const credMatch = /^\/api\/identities\/([^/]+)\/credentials$/.exec(subpath);
    if (credMatch) {
      const identityId = decodeURIComponent(credMatch[1]);
      if (!isValidIdentityId(identityId)) return { status: 400, body: { ok: false, message: '身份 ID 无效' } };
      if (request.method === 'PUT') {
        const body = await readJson(request);
        const cred = { updatedAt: new Date().toISOString() };
        if (body?.cookies !== undefined && body.cookies !== null) {
          if (typeof body.cookies !== 'string' && (typeof body.cookies !== 'object' || Array.isArray(body.cookies))) {
            return { status: 422, body: { ok: false, message: 'cookies 必须是字符串或键值对象' } };
          }
          cred.cookies = body.cookies;
        }
        if (body?.headers !== undefined && body.headers !== null) {
          if (typeof body.headers !== 'object' || Array.isArray(body.headers)) {
            return { status: 422, body: { ok: false, message: 'headers 必须是键值对象' } };
          }
          cred.headers = body.headers;
        }
        if (typeof body?.note === 'string' && body.note.trim()) {
          cred.note = body.note.trim().slice(0, 200);
        }
        const saved = await updateLocalIdentityCredentials({
          projectDir: meta.projectDir,
          profileDir,
          projectId: meta.projectId,
          slug: meta.slug,
          miyooHomeDir,
          identityId,
          credentials: cred,
          clear: false,
        });
        if (!meta.profileDir) meta.profileDir = saved.profileDir;
        identityStore?.clear(identityId);
        onMutated?.();
        const canvasData = (await read(path.join(descDir, 'canvas.json'))).data;
        const summary = summarizeIdentities(canvasData.identities ?? [], saved.profile.identities ?? [])
          .find(item => item.id === identityId);
        return { status: 200, body: { ok: true, identity: summary } };
      }
      if (request.method === 'DELETE') {
        const saved = await updateLocalIdentityCredentials({
          projectDir: meta.projectDir,
          profileDir,
          projectId: meta.projectId,
          slug: meta.slug,
          miyooHomeDir,
          identityId,
          clear: true,
        });
        identityStore?.clear(identityId);
        onMutated?.();
        const canvasData = (await read(path.join(descDir, 'canvas.json'))).data;
        const summary = summarizeIdentities(canvasData.identities ?? [], saved.profile.identities ?? [])
          .find(item => item.id === identityId) ?? null;
        return { status: 200, body: { ok: true, identity: summary } };
      }
      return { status: 405, body: { ok: false, message: '请求方法不受支持' }, headers: { Allow: 'PUT, DELETE' } };
    }

    const identityDeleteMatch = /^\/api\/identities\/([^/]+)$/.exec(subpath);
    if (identityDeleteMatch) {
      if (request.method !== 'DELETE') {
        return { status: 405, body: { ok: false, message: '请求方法不受支持' }, headers: { Allow: 'DELETE' } };
      }
      const identityId = decodeURIComponent(identityDeleteMatch[1]);
      if (!isValidIdentityId(identityId)) return { status: 400, body: { ok: false, message: '身份 ID 无效' } };
      const canvasFile = path.join(descDir, 'canvas.json');
      const current = await read(canvasFile);
      await patch(canvasFile, canvas => {
        if (Array.isArray(canvas.identities)) {
          canvas.identities = canvas.identities.filter(item => item.id !== identityId);
          if (!canvas.identities.length) delete canvas.identities;
        }
        for (const scene of canvas.scenes ?? []) {
          if (scene.data?.identity === identityId) {
            delete scene.data.identity;
            if (!Object.keys(scene.data).length) delete scene.data;
          }
        }
      }, { expectedEtag: current.etag });
      identityStore?.clear(identityId);
      onMutated?.();
      return { status: 200, body: { ok: true, deleted: identityId } };
    }

    // --- 2. 接口模拟与脱敏录制 API ---
    if (subpath === '/api/mocks') {
      if (request.method !== 'GET') {
        return { status: 405, body: { ok: false, message: '请求方法不受支持' }, headers: { Allow: 'GET' } };
      }
      const loaded = await loadProjectMocks(descDir);
      return {
        status: 200,
        body: {
          ok: true,
          mocks: loaded.summaries.map(summary => ({
            ...summary,
            rules: loaded.mocks.get(summary.id)?.rules ?? [],
          })),
          diagnostics: loaded.diagnostics,
        },
      };
    }

    if (subpath === '/api/mocks/traffic') {
      if (request.method !== 'GET') {
        return { status: 405, body: { ok: false, message: '请求方法不受支持' }, headers: { Allow: 'GET' } };
      }
      const parsed = new URL(request.url, origin);
      const list = traffic?.list({
        boardId: parsed.searchParams.get('boardId'),
        serviceId: parsed.searchParams.get('serviceId'),
        path: parsed.searchParams.get('path'),
        method: parsed.searchParams.get('method'),
      }) ?? [];
      return { status: 200, body: { ok: true, entries: list } };
    }

    if (subpath === '/api/mocks/record') {
      if (request.method !== 'POST') {
        return { status: 405, body: { ok: false, message: '请求方法不受支持' }, headers: { Allow: 'POST' } };
      }
      const body = await readJson(request, 256 * 1024);
      const mockId = body?.mockId;
      if (!isValidMockId(mockId)) return { status: 422, body: { ok: false, message: 'mockId 格式无效' } };
      const reqMethod = typeof body.method === 'string' && body.method.trim() ? body.method.trim().toUpperCase() : 'GET';
      const reqPath = typeof body.path === 'string' && body.path.startsWith('/') ? body.path : null;
      if (!reqPath) return { status: 422, body: { ok: false, message: '缺少以 / 开头的接口路径 path' } };

      const parsedReqPath = URL.parse(reqPath, 'http://localhost');
      if (!parsedReqPath) return { status: 422, body: { ok: false, message: '接口路径无效' } };

      let loadedData = null;
      const getLoadedData = async () => {
        if (!loadedData) loadedData = await load();
        return loadedData;
      };

      const targetBoardId = typeof body.boardId === 'string' && body.boardId ? body.boardId : null;
      const explicitServiceId = typeof body.serviceId === 'string' && body.serviceId ? body.serviceId : null;

      let recorded = null;
      if (body.fromRecent !== false && traffic) {
        recorded = traffic.findLatest({
          boardId: targetBoardId,
          serviceId: explicitServiceId,
          path: parsedReqPath.pathname,
          method: reqMethod,
        });
        // 未隔离画板走服务级默认子域，其代理流量以 boardId=null 记录；按画板所属 serviceId 精准回退，且严禁跨界读取其他隔离画板流量。
        if (!recorded && targetBoardId) {
          const data = await getLoadedData();
          const board = data.canvas?.scenes?.find(item => item.id === targetBoardId);
          if (board && !boardNeedsIsolatedSubdomain(board)) {
            const fallbackServiceId = explicitServiceId || (board.source?.kind === 'url' ? board.source.service : null);
            if (fallbackServiceId) {
              recorded = traffic.findLatest({
                unisolatedOnly: true,
                serviceId: fallbackServiceId,
                path: parsedReqPath.pathname,
                method: reqMethod,
              });
            }
          }
        }
      }

      if (!recorded && body.fromRecent !== true) {
        const data = await getLoadedData();
        let serviceId = explicitServiceId;
        let identityId = typeof body.identityId === 'string' ? body.identityId : null;
        if (!serviceId && targetBoardId) {
          const board = data.canvas?.scenes?.find(item => item.id === targetBoardId);
          if (board?.source?.kind === 'url' && board.source.service) serviceId = board.source.service;
          if (!identityId && board?.data?.identity) identityId = board.data.identity;
        }
        const profile = await readLocalProfileOptional(meta.projectDir ?? path.dirname(descDir), profileDir);
        const service = (profile?.services ?? []).find(item => item.id === serviceId);
        if (!service?.origin) {
          return { status: 404, body: { ok: false, message: '未找到近期代理流量，且缺少已登记的服务 serviceId 供主动录制' } };
        }
        let identitySession = null;
        if (identityId) {
          const cred = profile?.identities?.[identityId];
          identitySession = identityStore?.prepareUpstream(identityId, profile?.identities) ?? {
            cookieHeader: [...normalizeCredentialCookies(cred?.cookies).entries()].map(([k, v]) => `${k}=${v}`).join('; ') || null,
            headers: normalizeCredentialHeaders(cred?.headers),
          };
        }
        const fetched = await fetchLoopbackEndpoint({
          serviceOrigin: service.origin,
          method: reqMethod,
          reqPath,
          identitySession,
          requestBody: body.requestBody ?? null,
          requestHeaders: body.requestHeaders ?? {},
        });
        const sanitized = sanitizeRecordedResponse({
          status: fetched.status,
          headers: fetched.headers,
          body: fetched.bodyBuffer,
        });
        recorded = {
          recordedAt: new Date().toISOString(),
          method: reqMethod,
          path: parsedReqPath.pathname,
          query: Object.fromEntries(parsedReqPath.searchParams.entries()),
          status: sanitized.status,
          headers: sanitized.headers,
          body: sanitized.body,
          redactedFields: sanitized.redactedFields,
        };
      }

      if (!recorded) {
        return { status: 404, body: { ok: false, message: '未找到匹配的近期接口响应' } };
      }

      const existingMocks = await loadProjectMocks(descDir);
      const existing = existingMocks.mocks.get(mockId) ?? null;
      const ruleId = typeof body.ruleId === 'string' && body.ruleId.trim()
        ? body.ruleId.trim()
        : `recorded-${recorded.method.toLowerCase()}-${recorded.path.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') || 'root'}`;
      const newRule = {
        id: ruleId,
        enabled: true,
        match: {
          method: recorded.method,
          path: recorded.path,
          pathMatch: 'exact',
          ...(recorded.query && Object.keys(recorded.query).length ? { query: recorded.query } : {}),
        },
        mode: 'replace',
        status: recorded.status,
        ...(recorded.headers && Object.keys(recorded.headers).length ? { headers: recorded.headers } : {}),
        body: recorded.body,
      };
      const rules = existing ? [...existing.rules] : [];
      const existingRuleIndex = rules.findIndex(item => item.id === ruleId);
      if (existingRuleIndex >= 0) rules[existingRuleIndex] = newRule;
      else rules.push(newRule);

      const saved = await saveMockProfile(descDir, {
        schema: SCHEMA_VERSION,
        id: mockId,
        name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : (existing?.name ?? mockId),
        description: typeof body.description === 'string' ? body.description : existing?.description,
        recordedAt: recorded.recordedAt ?? new Date().toISOString(),
        rules,
      });
      onMutated?.();
      return {
        status: 200,
        body: {
          ok: true,
          mock: saved.profile,
          rule: newRule,
          redactedFields: recorded.redactedFields ?? [],
          relativePath: `canvas/mocks/${mockId}.json`,
        },
      };
    }

    const mockItemMatch = /^\/api\/mocks\/([^/]+)$/.exec(subpath);
    if (mockItemMatch) {
      const mockId = decodeURIComponent(mockItemMatch[1]);
      if (!isValidMockId(mockId)) return { status: 400, body: { ok: false, message: '模拟方案 ID 格式无效' } };
      if (request.method === 'GET') {
        const loaded = await loadProjectMocks(descDir);
        const found = loaded.mocks.get(mockId);
        if (!found) return { status: 404, body: { ok: false, message: '模拟方案不存在' } };
        return { status: 200, body: { ok: true, mock: found } };
      }
      if (request.method === 'PUT') {
        const body = await readJson(request, 1024 * 1024);
        const saved = await saveMockProfile(descDir, {
          schema: SCHEMA_VERSION,
          id: mockId,
          name: body?.name ?? mockId,
          description: body?.description,
          rules: body?.rules ?? [],
        });
        onMutated?.();
        return { status: 200, body: { ok: true, mock: saved.profile, relativePath: `canvas/mocks/${mockId}.json` } };
      }
      if (request.method === 'DELETE') {
        const removed = await deleteMockProfile(descDir, mockId);
        if (!removed) return { status: 404, body: { ok: false, message: '模拟方案不存在' } };
        onMutated?.();
        return { status: 200, body: { ok: true, deleted: mockId } };
      }
      return { status: 405, body: { ok: false, message: '请求方法不受支持' }, headers: { Allow: 'GET, PUT, DELETE' } };
    }

    return null;
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    return {
      status,
      body: {
        ok: false,
        message: error?.message ?? '场景接口处理失败',
        ...(error?.diagnostics ? { diagnostics: error.diagnostics } : {}),
      },
    };
  }
}
