// @ts-check
import { createHash, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import {
  createWriteStream, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import https from 'node:https';
import { isIP } from 'node:net';
import path from 'node:path';
import { disposeQuietly } from '@miyoo/schema/errors';
import { miyooHome } from '../kernel/project-location.mjs';
import { isBlockedIp } from '../proxy-snapshot/snapshot-image.mjs';
import { isTunFakeIp } from './voice-browser-stt.mjs';

export const DEFAULT_VOICE_RUNTIME_IDLE_MS = 8 * 60 * 1000;
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const READY_MARKER_FILE = '.ready.json';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const FORBIDDEN_AGENT_HEADERS = ['x-miyoo-agent', 'x-miyoo-agent-token', 'x-miyoo-control-token'];
const UNSAFE_URL_CHARS = /[\s\x00-\x1f\x7f\\]/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const VOICE_RUNTIME_ALLOWED_EXACT_HOSTS = Object.freeze([
  'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com', 'codeload.github.com',
  'hf-mirror.com', 'huggingface.co', 'cdn.jsdelivr.net', 'unpkg.com', 'registry.npmmirror.com',
]);

export const VOICE_RUNTIME_ALLOWED_HOST_SUFFIXES = Object.freeze([
  '.hf.co', '.huggingface.co', '.hf-mirror.com', '.jsdelivr.net', '.githubusercontent.com',
]);

const ALLOWED_EXACT_SET = new Set(VOICE_RUNTIME_ALLOWED_EXACT_HOSTS);

export class VoiceRuntimeError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message);
    this.name = 'VoiceRuntimeError';
    this.status = status;
    this.code = code;
  }
}

/** @param {unknown} rawHostname */
export function isAllowedVoiceRuntimeHost(rawHostname) {
  if (typeof rawHostname !== 'string') return false;
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host || host.includes('..') || !/^[a-z0-9.-]+$/.test(host)) return false;
  if (ALLOWED_EXACT_SET.has(host)) return true;
  return VOICE_RUNTIME_ALLOWED_HOST_SUFFIXES.some(suffix => host.length > suffix.length && host.endsWith(suffix));
}

/** @param {unknown} miyooHomeDir @param {string} [namespace] */
export function resolveVoiceRuntimeRoot(miyooHomeDir, namespace = '') {
  const base = typeof miyooHomeDir === 'string' && miyooHomeDir.trim()
    ? path.resolve(miyooHomeDir.trim()) : miyooHome();
  const root = path.join(base, 'voice-runtime');
  if (!namespace) return root;
  if (typeof namespace !== 'string' || !SAFE_SEGMENT_RE.test(namespace)) {
    throw new VoiceRuntimeError(400, 'RUNTIME_INVALID_NAMESPACE', '非法语音运行时命名空间');
  }
  return path.join(root, namespace);
}

/** @param {string} rootDir @param {string[]} [relSegments] */
export function assertNoSymlinkSegments(rootDir, relSegments = []) {
  const rootStat = lstatSync(rootDir, { throwIfNoEntry: false });
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    throw new VoiceRuntimeError(500, 'RUNTIME_UNSAFE_PATH', '语音运行时根目录路径不安全');
  }
  let current = rootDir;
  for (const seg of relSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      throw new VoiceRuntimeError(400, 'RUNTIME_INVALID_ASSET_KEY', '非法语音运行时资产路径');
    }
    current = path.join(current, seg);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat && stat.isSymbolicLink()) {
      throw new VoiceRuntimeError(500, 'RUNTIME_SYMLINK_FORBIDDEN', '语音运行时目录禁止符号链接');
    }
  }
  return current;
}

/** @param {string} rootDir @param {string[]} [relDirSegments] */
export function ensureSafeRuntimeDir(rootDir, relDirSegments = []) {
  const parentDir = path.dirname(rootDir);
  mkdirSync(path.dirname(parentDir), { recursive: true });
  const parentStat = lstatSync(parentDir, { throwIfNoEntry: false });
  if (parentStat) {
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) throw new VoiceRuntimeError(500, 'RUNTIME_SYMLINK_FORBIDDEN', '语音运行时父目录路径不安全');
  } else mkdirSync(parentDir, { recursive: true });
  const rootStat = lstatSync(rootDir, { throwIfNoEntry: false });
  if (rootStat) {
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new VoiceRuntimeError(500, 'RUNTIME_UNSAFE_PATH', '语音运行时根目录路径不安全');
  } else mkdirSync(rootDir, { recursive: true });
  let current = rootDir;
  for (const seg of relDirSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      throw new VoiceRuntimeError(500, 'RUNTIME_UNSAFE_PATH', '语音运行时目录段非法');
    }
    current = path.join(current, seg);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new VoiceRuntimeError(500, 'RUNTIME_SYMLINK_FORBIDDEN', '语音运行时目录禁止符号链接');
    } else mkdirSync(current);
  }
  return current;
}

/** @param {unknown} rawUrl @param {{ isAllowedHost?: (host: string) => boolean }} [opts] */
export function validateVoiceRuntimeUrl(rawUrl, { isAllowedHost = isAllowedVoiceRuntimeHost } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 4096 || UNSAFE_URL_CHARS.test(rawUrl)) {
    throw new VoiceRuntimeError(400, 'RUNTIME_URL_INVALID', '下载地址格式无效');
  }
  let parsed;
  try { parsed = new URL(rawUrl); } catch {
    throw new VoiceRuntimeError(400, 'RUNTIME_URL_INVALID', '下载地址无法解析');
  }
  if (parsed.protocol !== 'https:') throw new VoiceRuntimeError(403, 'RUNTIME_HTTPS_REQUIRED', '仅允许通过 HTTPS 下载本地语音组件');
  if (parsed.port && parsed.port !== '443') throw new VoiceRuntimeError(403, 'RUNTIME_PORT_FORBIDDEN', '仅允许通过默认 443 端口下载本地语音组件');
  if (parsed.username || parsed.password) throw new VoiceRuntimeError(403, 'RUNTIME_URL_AUTH_FORBIDDEN', '下载地址禁止包含凭据');
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (isIP(hostname)) {
    if (isBlockedIp(hostname)) throw new VoiceRuntimeError(403, 'RUNTIME_SSRF_BLOCKED', '禁止访问私网或回环地址');
    throw new VoiceRuntimeError(403, 'RUNTIME_HOST_FORBIDDEN', '下载地址不允许直接使用 IP');
  }
  if (!isAllowedHost(hostname)) throw new VoiceRuntimeError(403, 'RUNTIME_HOST_FORBIDDEN', `下载地址域名不在白名单内：${hostname}`);
  return { parsed, hostname };
}

/** @param {string} hostname @param {any} [options] @returns {Promise<any>} */
const defaultLookupAll = (hostname, options = { all: true, verbatim: true }) =>
  new Promise((resolve, reject) => dnsLookup(hostname, options, (err, addrs) => (err ? reject(err) : resolve(addrs ?? []))));

/** @param {string} address */
const isBlockedRuntimeIp = address => isBlockedIp(address) && !isTunFakeIp(address);

/** @param {{ hostname: string }} target @param {any} [lookupAll] */
export async function resolveVoiceRuntimePinnedAddresses(target, lookupAll = defaultLookupAll) {
  let records;
  try { records = await lookupAll(target.hostname, { all: true, verbatim: true }); }
  catch { throw new VoiceRuntimeError(502, 'RUNTIME_DNS_FAILED', `域名解析失败：${target.hostname}`); }
  if (!Array.isArray(records) || records.length === 0) throw new VoiceRuntimeError(502, 'RUNTIME_DNS_FAILED', `域名解析失败：${target.hostname}`);
  const validated = [];
  const seen = new Set();
  for (const record of records) {
    if (!record || typeof record.address !== 'string' || isBlockedRuntimeIp(record.address)) {
      throw new VoiceRuntimeError(403, 'RUNTIME_SSRF_BLOCKED', '目标域名解析到受限地址');
    }
    if (seen.has(record.address)) continue;
    seen.add(record.address);
    const family = record.family === 6 || record.family === 4 ? record.family : (isIP(record.address) === 6 ? 6 : 4);
    validated.push({ address: record.address, family });
  }
  return validated;
}

/** @param {any} request @param {string} origin @param {{ verifyPageToken?: any, requirePageToken?: boolean, requireOrigin?: boolean }} [opts] */
export function assertVoiceInboundSecurity(request, origin, {
  verifyPageToken, requirePageToken = true, requireOrigin = false,
} = {}) {
  const expectedHost = new URL(origin).host;
  if (request.headers.host !== expectedHost) throw new VoiceRuntimeError(421, 'HOST_MISMATCH', 'Host 不匹配');
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin') {
    throw new VoiceRuntimeError(403, 'CROSS_SITE_FORBIDDEN', '禁止跨站访问本地语音接口');
  }
  for (const headerName of FORBIDDEN_AGENT_HEADERS) {
    if (request.headers[headerName] !== undefined) {
      throw new VoiceRuntimeError(403, 'AGENT_PROXY_FORBIDDEN', '禁止 Agent 或控制令牌访问本地语音接口');
    }
  }
  const referer = request.headers.referer;
  if (referer !== undefined) {
    let refOrigin = '';
    try { refOrigin = new URL(referer).origin; } catch { refOrigin = ''; }
    if (refOrigin !== origin) throw new VoiceRuntimeError(403, 'REFERER_MISMATCH', 'Referer 不匹配');
  }
  if (requireOrigin && request.headers.origin !== origin) {
    throw new VoiceRuntimeError(403, 'ORIGIN_MISMATCH', 'Origin 不匹配');
  }
  if (requirePageToken) {
    const pageToken = request.headers['x-miyoo-page-token'];
    if (typeof pageToken !== 'string' || !pageToken || typeof verifyPageToken !== 'function' || !verifyPageToken(pageToken)) {
      throw new VoiceRuntimeError(403, 'PAGE_TOKEN_INVALID', '可信画布页面令牌缺失或无效');
    }
  }
}

/** @param {any} request @param {number} [maxBytes] */
export async function readVoiceJsonBody(request, maxBytes = 256 * 1024) {
  if (request.body && typeof request.body === 'object' && !Buffer.isBuffer(request.body)) return request.body;
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new VoiceRuntimeError(413, 'PAYLOAD_TOO_LARGE', '请求体超出允许上限');
    chunks.push(buf);
  }
  if (total === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new VoiceRuntimeError(400, 'INVALID_JSON_OBJECT', '请求体必须为 JSON 对象');
    }
    return parsed;
  } catch (err) {
    if (err instanceof VoiceRuntimeError) throw err;
    throw new VoiceRuntimeError(400, 'INVALID_JSON', '请求体 JSON 解析失败');
  }
}

/** @param {Record<string, any>} params @returns {Promise<any>} */
function defaultPinnedHttpsRequest({ url, pinnedAddress, pinnedFamily, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'GET',
      headers: { 'User-Agent': 'MiYoo-Canvas/voice-runtime', Accept: '*/*' },
      lookup: (_host, opts, cb) => {
        if (typeof opts === 'function') return /** @type {any} */ (opts)(null, pinnedAddress, pinnedFamily);
        if (opts && opts.all) return cb(null, [{ address: pinnedAddress, family: pinnedFamily }]);
        return cb(null, pinnedAddress, pinnedFamily);
      },
      servername: url.hostname,
      signal,
    }, resolve);
    req.setTimeout(timeoutMs, () => req.destroy(new VoiceRuntimeError(504, 'RUNTIME_DOWNLOAD_TIMEOUT', '下载超时')));
    req.on('error', reject);
    req.end();
  });
}

/** @param {string} initialUrl @param {Record<string, any>} opts */
async function openValidatedStream(initialUrl, { signal, timeoutMs, lookupAll, requestImpl, isAllowedHost }) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (signal?.aborted) throw new VoiceRuntimeError(499, 'RUNTIME_DOWNLOAD_CANCELLED', '已取消下载');
    const target = validateVoiceRuntimeUrl(currentUrl, { isAllowedHost });
    const [pinned] = await resolveVoiceRuntimePinnedAddresses(target, lookupAll);
    const res = await requestImpl({ url: target.parsed, pinnedAddress: pinned.address, pinnedFamily: pinned.family, signal, timeoutMs });
    const status = Number(res?.statusCode || 0);
    if (REDIRECT_STATUSES.has(status)) {
      const location = res.headers?.location;
      res.resume?.(); res.destroy?.();
      if (typeof location !== 'string' || !location.trim()) throw new VoiceRuntimeError(502, 'RUNTIME_BAD_REDIRECT', '重定向缺少 Location 头');
      if (hop >= MAX_REDIRECTS) throw new VoiceRuntimeError(502, 'RUNTIME_TOO_MANY_REDIRECTS', '重定向次数超过上限');
      try { currentUrl = new URL(location.trim(), target.parsed).href; }
      catch { throw new VoiceRuntimeError(502, 'RUNTIME_BAD_REDIRECT', '重定向目标 URL 无效'); }
      continue;
    }
    if (status !== 200) {
      res.resume?.(); res.destroy?.();
      throw new VoiceRuntimeError(502, 'RUNTIME_UPSTREAM_STATUS', `上游返回异常状态码 ${status}`);
    }
    return res;
  }
  throw new VoiceRuntimeError(502, 'RUNTIME_TOO_MANY_REDIRECTS', '重定向次数超过上限');
}

/** @param {Record<string, any>} params */
async function streamAndVerifyToFile({ responseStream, targetPath, expectedSize, expectedSha256, maxBytes = DEFAULT_MAX_FILE_BYTES, signal, onChunkBytes }) {
  const partPath = `${targetPath}.part.${randomBytes(6).toString('hex')}`;
  const hash = createHash('sha256');
  const writeStream = createWriteStream(partPath, { flags: 'wx', mode: 0o644 });
  const sizeLimit = Number.isInteger(expectedSize) && expectedSize > 0 ? expectedSize : maxBytes;
  let bytesWritten = 0;

  const cleanupPart = async () => {
    try {
      if (!writeStream.closed) {
        const closed = new Promise(resolve => writeStream.once('close', () => resolve(undefined)));
        writeStream.destroy();
        await closed;
      }
    } catch { /* 忽略清理期关闭异常 */ }
    try { rmSync(partPath, { force: true }); } catch { /* 忽略清理期删除异常 */ }
  };

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      let streamEnded = false;
      /** @param {any} err */
      const fail = err => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.('abort', onAbort);
        responseStream.destroy?.(); writeStream.destroy(); reject(err);
      };
      const onAbort = () => fail(new VoiceRuntimeError(499, 'RUNTIME_DOWNLOAD_CANCELLED', '已取消下载'));
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      responseStream.on('error', /** @param {any} err */ err => fail(err));
      responseStream.on('close', () => { if (!settled && !streamEnded) fail(new VoiceRuntimeError(502, 'RUNTIME_STREAM_CLOSED', '下载连接意外中断')); });
      writeStream.on('error', err => fail(err));
      responseStream.on('data', /** @param {any} chunk */ chunk => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytesWritten += buf.length;
        if (bytesWritten > sizeLimit) { fail(new VoiceRuntimeError(502, 'RUNTIME_SIZE_EXCEEDED', '下载文件体积超出清单上限')); return; }
        hash.update(buf);
        onChunkBytes?.(buf.length);
        if (!writeStream.write(buf)) { responseStream.pause?.(); writeStream.once('drain', () => responseStream.resume?.()); }
      });
      responseStream.on('end', () => { streamEnded = true; if (!settled) writeStream.end(); });
      writeStream.on('finish', () => { if (settled) return; settled = true; signal?.removeEventListener?.('abort', onAbort); resolve(undefined); });
    });

    if (Number.isInteger(expectedSize) && expectedSize > 0 && bytesWritten !== expectedSize) {
      throw new VoiceRuntimeError(502, 'RUNTIME_SIZE_MISMATCH', `文件体积不匹配（预期 ${expectedSize}，实际 ${bytesWritten}）`);
    }
    const digest = hash.digest('hex');
    if (expectedSha256 && digest !== expectedSha256.toLowerCase()) {
      throw new VoiceRuntimeError(502, 'RUNTIME_SHA256_MISMATCH', '文件 SHA-256 校验失败');
    }
    const targetStat = lstatSync(targetPath, { throwIfNoEntry: false });
    if (targetStat && targetStat.isSymbolicLink()) throw new VoiceRuntimeError(500, 'RUNTIME_SYMLINK_FORBIDDEN', '目标文件禁止符号链接');
    renameSync(partPath, targetPath);
    return { size: bytesWritten, sha256: digest };
  } catch (error) {
    await cleanupPart();
    throw error;
  }
}

/** @param {Record<string, any>} [opts] */
export function createIdleProcessReaper({
  idleTimeoutMs = DEFAULT_VOICE_RUNTIME_IDLE_MS, startProcess, stopProcess, onStateChange,
  now = () => Date.now(), setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
} = {}) {
  const effectiveIdleMs = Number.isFinite(idleTimeoutMs) && idleTimeoutMs >= 0 ? idleTimeoutMs : DEFAULT_VOICE_RUNTIME_IDLE_MS;
  /** @type {any} */ let handle = null;
  /** @type {(() => void) | null} */ let detachHandleExit = null;
  /** @type {Promise<any> | null} */ let startPromise = null;
  /** @type {Promise<boolean> | null} */ let stopPromise = null;
  /** @type {any} */ let idleTimer = null;
  let activeCount = 0, lastUsedAt = 0, lastUnloadedAt = 0, unloadEpoch = 0, disposed = false;

  const getState = () => ({ running: Boolean(handle), starting: Boolean(startPromise), activeCount, lastUsedAt, lastUnloadedAt, idleTimeoutMs: effectiveIdleMs });
  const emit = () => onStateChange?.(getState());
  const clearTimer = () => { if (idleTimer !== null) { clearTimeoutImpl(idleTimer); idleTimer = null; } };
  const clearExitWatch = () => { detachHandleExit?.(); detachHandleExit = null; };
  /** @param {any} target @param {string} reason */
  const runStop = async (target, reason) => {
    if (typeof stopProcess === 'function') await stopProcess(target, reason);
    else if (typeof target?.stop === 'function') await target.stop(reason);
  };
  const scheduleIdleUnload = () => {
    clearTimer();
    if (disposed || !handle || activeCount > 0 || effectiveIdleMs <= 0) return;
    idleTimer = setTimeoutImpl(() => { idleTimer = null; if (!disposed && handle && activeCount === 0) void unload('idle-timeout'); }, effectiveIdleMs);
    idleTimer?.unref?.();
  };
  /** @param {any} next */
  const watchUnexpectedExit = next => {
    clearExitWatch();
    const proc = next?.child ?? (typeof next?.once === 'function' ? next : null);
    if (typeof proc?.once !== 'function') return;
    const onExit = () => {
      if (handle !== next) return;
      handle = null; detachHandleExit = null; clearTimer(); lastUnloadedAt = now(); emit();
    };
    proc.once('exit', onExit);
    detachHandleExit = () => { proc.off?.('exit', onExit) ?? proc.removeListener?.('exit', onExit); };
  };

  async function ensureRunning() {
    if (disposed) throw new VoiceRuntimeError(503, 'RUNTIME_DISPOSED', '本地语音运行时已销毁');
    if (stopPromise) await disposeQuietly(stopPromise);
    if (handle) { lastUsedAt = now(); clearTimer(); return handle; }
    if (startPromise) return await startPromise;
    if (typeof startProcess !== 'function') throw new VoiceRuntimeError(503, 'RUNTIME_RUNNER_MISSING', '未提供本地语音工作进程启动器');
    const epochAtStart = unloadEpoch;
    const isStale = () => disposed || unloadEpoch !== epochAtStart;
    startPromise = (async () => {
      try {
        const next = await startProcess({ isDisposed: isStale });
        if (isStale()) {
          if (next) await disposeQuietly(() => runStop(next, disposed ? 'dispose' : 'unload'));
          throw new VoiceRuntimeError(503, 'RUNTIME_DISPOSED', disposed ? '本地语音运行时已销毁' : '本地语音运行时已卸载');
        }
        handle = next; watchUnexpectedExit(next); lastUsedAt = now(); emit(); scheduleIdleUnload();
        return handle;
      } finally { startPromise = null; }
    })();
    return await startPromise;
  }

  async function acquire() {
    activeCount += 1; clearTimer();
    try { return await ensureRunning(); }
    catch (error) { activeCount = Math.max(0, activeCount - 1); scheduleIdleUnload(); throw error; }
  }

  function release() { activeCount = Math.max(0, activeCount - 1); lastUsedAt = now(); scheduleIdleUnload(); emit(); }
  function touch() { lastUsedAt = now(); if (activeCount === 0) scheduleIdleUnload(); }

  async function unload(reason = 'manual') {
    unloadEpoch += 1; clearTimer();
    if (startPromise) await disposeQuietly(startPromise);
    if (!handle) return false;
    if (stopPromise) return await stopPromise;
    const current = handle;
    handle = null; clearExitWatch();
    stopPromise = (async () => {
      try { await runStop(current, reason); lastUnloadedAt = now(); emit(); return true; }
      finally { stopPromise = null; }
    })();
    return await stopPromise;
  }

  async function dispose() { disposed = true; await unload('dispose'); }
  return { ensureRunning, acquire, release, touch, unload, dispose, getState };
}

/** @param {Record<string, any>} [opts] */
export function createVoiceRuntimeManager({
  miyooHomeDir, namespace = 'asr', manifest = [], manifestVersion = 'v1', modelId = '',
  platformSupported = true, unsupportedReason = '当前设备暂不支持本地原生语音运行时',
  requireSha256 = true, lookupAll = undefined, requestImpl = defaultPinnedHttpsRequest,
  isAllowedHost = isAllowedVoiceRuntimeHost, timeoutMs = REQUEST_TIMEOUT_MS,
  postInstall = undefined, logger = console,
} = {}) {
  if (!SAFE_SEGMENT_RE.test(manifestVersion)) throw new VoiceRuntimeError(400, 'RUNTIME_INVALID_VERSION', '非法语音运行时版本号');
  const totalBytes = manifest.reduce(/** @param {number} sum @param {any} item */ (sum, item) => sum + (Number.isInteger(item.size) && item.size > 0 ? item.size : 0), 0);

  /** @type {Promise<any> | null} */
  let activePromise = null;
  /** @type {AbortController | null} */
  let activeAbort = null;
  /** @type {Promise<any> | null} */
  let clearPromise = null;
  let state = platformSupported ? 'idle' : 'unsupported';
  let downloadedBytes = 0;
  let currentFile = '';
  let lastError = platformSupported ? '' : unsupportedReason;

  const runtimeRoot = () => resolveVoiceRuntimeRoot(miyooHomeDir, namespace);
  const versionDir = () => assertNoSymlinkSegments(runtimeRoot(), [manifestVersion]);
  /** @param {any} entry */
  const entryFilePath = entry => assertNoSymlinkSegments(runtimeRoot(), [manifestVersion, ...entry.key.split('/')]);
  const markerFilePath = () => assertNoSymlinkSegments(runtimeRoot(), [manifestVersion, READY_MARKER_FILE]);

  /** @param {string} dir */
  function cleanupStalePartFiles(dir) {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const itemStat = lstatSync(full, { throwIfNoEntry: false });
      if (!itemStat || itemStat.isSymbolicLink()) continue;
      if (itemStat.isDirectory()) cleanupStalePartFiles(full);
      else if (itemStat.isFile() && /\.part\.[0-9a-f]+$/i.test(entry.name)) {
        try { rmSync(full, { force: true }); } catch { /* 忽略残留临时文件 */ }
      }
    }
  }

  /** @param {string} root */
  function cleanupObsoleteVersionDirs(root) {
    const rootStat = lstatSync(root, { throwIfNoEntry: false });
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.name === manifestVersion) continue;
      const full = path.join(root, entry.name);
      const stat = lstatSync(full, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      try { rmSync(full, { recursive: true, force: true }); }
      catch (err) { logger?.error?.(`[miyoo-voice-runtime] 清理旧版本缓存失败: ${/** @type {any} */ (err)?.message || '未知错误'}`); }
    }
  }

  function readReadyMarker() {
    try {
      const mp = markerFilePath();
      const stat = lstatSync(mp, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > 64 * 1024) return null;
      const data = JSON.parse(readFileSync(mp, 'utf8'));
      return data?.manifestVersion === manifestVersion ? data : null;
    } catch { return null; }
  }

  function inspectDiskState() {
    if (!platformSupported) return { allReady: false, presentBytes: 0, marker: null };
    let presentBytes = 0;
    let allReady = manifest.length > 0;
    for (const entry of manifest) {
      try {
        const stat = lstatSync(entryFilePath(entry), { throwIfNoEntry: false });
        if (stat && !stat.isSymbolicLink() && stat.isFile() && (!entry.size || stat.size === entry.size)) {
          presentBytes += entry.size || stat.size;
        } else allReady = false;
      } catch { allReady = false; }
    }
    const marker = readReadyMarker();
    return { allReady: allReady && Boolean(marker), presentBytes, marker };
  }

  /** @param {string} st @param {number} bytes @param {string} file @param {string} err @param {boolean} offlineReady */
  const formatStatus = (st, bytes, file, err, offlineReady) => ({
    state: st, namespace, modelId, manifestVersion, totalBytes, downloadedBytes: bytes,
    progress: offlineReady ? 1 : (totalBytes > 0 ? Math.max(0, Math.min(1, bytes / totalBytes)) : 0),
    currentFile: file, offlineReady, error: err,
  });

  function getStatus() {
    if (!platformSupported) return formatStatus('unsupported', 0, '', unsupportedReason, false);
    if (activePromise) {
      return formatStatus('downloading', totalBytes > 0 ? Math.min(totalBytes, downloadedBytes) : downloadedBytes, currentFile, '', false);
    }
    const disk = inspectDiskState();
    if (disk.allReady) { state = 'ready'; downloadedBytes = totalBytes || disk.presentBytes; currentFile = ''; lastError = ''; }
    else if (state !== 'error') { state = 'idle'; downloadedBytes = disk.presentBytes; currentFile = ''; }
    return formatStatus(state, totalBytes > 0 ? Math.min(totalBytes, downloadedBytes) : downloadedBytes, currentFile, lastError, state === 'ready');
  }

  function startPrepare() {
    if (!platformSupported) { const s = getStatus(); return { started: false, status: s, promise: Promise.resolve(s) }; }
    if (clearPromise) return { started: false, status: getStatus(), promise: clearPromise.then(() => getStatus()) };
    if (activePromise) return { started: false, status: getStatus(), promise: activePromise };
    const disk = inspectDiskState();
    if (disk.allReady) {
      state = 'ready'; downloadedBytes = totalBytes || disk.presentBytes; lastError = '';
      const s = getStatus(); return { started: false, status: s, promise: Promise.resolve(s) };
    }
    const controller = new AbortController();
    activeAbort = controller; state = 'downloading'; downloadedBytes = disk.presentBytes; currentFile = ''; lastError = '';

    const run = async () => {
      try {
        const root = runtimeRoot();
        const targetVersionDir = ensureSafeRuntimeDir(root, [manifestVersion]);
        cleanupStalePartFiles(targetVersionDir);
        const verifiedEntries = [];
        let completedBytes = 0;

        for (const entry of manifest) {
          if (controller.signal.aborted) throw new VoiceRuntimeError(499, 'RUNTIME_DOWNLOAD_CANCELLED', '已取消下载');
          if (requireSha256 && (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.sha256))) {
            throw new VoiceRuntimeError(500, 'RUNTIME_CHECKSUM_UNPINNED', `资产缺少钉死的 SHA-256 校验值：${entry.key}`);
          }
          ensureSafeRuntimeDir(root, [manifestVersion, ...entry.key.split('/').slice(0, -1)]);
          const targetPath = entryFilePath(entry);
          const existing = lstatSync(targetPath, { throwIfNoEntry: false });
          if (existing && !existing.isSymbolicLink() && existing.isFile() && (!entry.size || existing.size === entry.size)) {
            const size = entry.size || existing.size;
            completedBytes += size; downloadedBytes = completedBytes;
            verifiedEntries.push({ key: entry.key, path: targetPath, size, sha256: entry.sha256 || null });
            continue;
          }
          currentFile = entry.key;
          let entryDone = null;
          let lastAttemptError = null;
          for (const candidateUrl of entry.urls) {
            if (controller.signal.aborted) throw new VoiceRuntimeError(499, 'RUNTIME_DOWNLOAD_CANCELLED', '已取消下载');
            let fileProgress = 0;
            try {
              const stream = await openValidatedStream(candidateUrl, { signal: controller.signal, timeoutMs, lookupAll, requestImpl, isAllowedHost });
              entryDone = await streamAndVerifyToFile({
                responseStream: stream, targetPath, expectedSize: entry.size, expectedSha256: entry.sha256,
                maxBytes: entry.maxBytes || DEFAULT_MAX_FILE_BYTES, signal: controller.signal,
                onChunkBytes: /** @param {number} delta */ delta => { fileProgress += delta; downloadedBytes = completedBytes + fileProgress; },
              });
              break;
            } catch (err) {
              downloadedBytes = completedBytes;
              if (controller.signal.aborted || /** @type {any} */ (err)?.code === 'RUNTIME_DOWNLOAD_CANCELLED') throw err;
              lastAttemptError = err;
            }
          }
          if (!entryDone) throw lastAttemptError || new VoiceRuntimeError(502, 'RUNTIME_DOWNLOAD_FAILED', `下载失败：${entry.key}`);
          completedBytes += entryDone.size; downloadedBytes = completedBytes;
          verifiedEntries.push({ key: entry.key, path: targetPath, size: entryDone.size, sha256: entryDone.sha256 });
        }

        if (typeof postInstall === 'function') await postInstall({ versionDir: targetVersionDir, entries: verifiedEntries, signal: controller.signal });
        const markerPath = markerFilePath();
        const markerTmp = `${markerPath}.part.${randomBytes(6).toString('hex')}`;
        writeFileSync(markerTmp, JSON.stringify({
          manifestVersion, modelId, verifiedAt: new Date().toISOString(),
          files: verifiedEntries.map(({ key, size, sha256 }) => ({ key, size, sha256 })),
        }, null, 2), { mode: 0o644 });
        const markerStat = lstatSync(markerPath, { throwIfNoEntry: false });
        if (markerStat && markerStat.isSymbolicLink()) { rmSync(markerTmp, { force: true }); throw new VoiceRuntimeError(500, 'RUNTIME_SYMLINK_FORBIDDEN', '就绪标记禁止符号链接'); }
        renameSync(markerTmp, markerPath);
        cleanupObsoleteVersionDirs(root);
        state = 'ready'; downloadedBytes = totalBytes || completedBytes; currentFile = ''; lastError = '';
      } catch (error) {
        if (controller.signal.aborted || /** @type {any} */ (error)?.code === 'RUNTIME_DOWNLOAD_CANCELLED') {
          const latest = inspectDiskState();
          state = latest.allReady ? 'ready' : 'idle'; downloadedBytes = latest.presentBytes; currentFile = ''; lastError = '';
        } else {
          const msg = error instanceof VoiceRuntimeError ? error.message : '本地语音组件下载失败，请检查网络后重试';
          logger?.error?.(`[miyoo-voice-runtime:${namespace}] 下载失败: ${/** @type {any} */ (error)?.message || msg}`);
          state = 'error'; currentFile = ''; lastError = msg;
        }
      } finally {
        if (activeAbort === controller) { activeAbort = null; activePromise = null; }
      }
      return getStatus();
    };
    activePromise = run();
    return { started: true, status: getStatus(), promise: activePromise };
  }

  async function cancelDownload() {
    if (activeAbort) { const pending = activePromise; activeAbort.abort(); if (pending) await disposeQuietly(pending); }
    if (!platformSupported) return getStatus();
    const disk = inspectDiskState();
    state = disk.allReady ? 'ready' : 'idle'; downloadedBytes = disk.presentBytes; currentFile = ''; lastError = '';
    return getStatus();
  }

  async function clearCache() {
    if (clearPromise) return await clearPromise;
    const runClear = (async () => {
      await cancelDownload();
      const root = runtimeRoot();
      const rootStat = lstatSync(root, { throwIfNoEntry: false });
      if (rootStat) {
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new VoiceRuntimeError(500, 'RUNTIME_UNSAFE_PATH', '语音运行时根目录路径不安全');
        rmSync(root, { recursive: true, force: true });
      }
      state = platformSupported ? 'idle' : 'unsupported'; downloadedBytes = 0; currentFile = ''; lastError = platformSupported ? '' : unsupportedReason;
      return getStatus();
    })();
    clearPromise = runClear;
    try { return await runClear; } finally { if (clearPromise === runClear) clearPromise = null; }
  }

  /** @param {string} manifestKey */
  function resolveAssetPath(manifestKey) {
    const entry = manifest.find(/** @param {any} item */ item => item.key === manifestKey);
    if (!entry) throw new VoiceRuntimeError(404, 'RUNTIME_ASSET_NOT_FOUND', '本地语音资产不存在');
    const filePath = entryFilePath(entry);
    const stat = lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || (entry.size && stat.size !== entry.size)) {
      throw new VoiceRuntimeError(404, 'RUNTIME_ASSET_NOT_READY', '本地语音资产尚未就绪');
    }
    return filePath;
  }

  return { getStatus, startPrepare, cancelDownload, clearCache, resolveAssetPath, versionDir, runtimeRoot };
}
