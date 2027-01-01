// @ts-check
import { createHash, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import {
  createReadStream,
  createWriteStream,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import https from 'node:https';
import { isIP } from 'node:net';
import path from 'node:path';
import { disposeQuietly } from '@miyoo/schema/errors';
import { miyooHome } from '../kernel/project-location.mjs';
import { isBlockedIp, parseIpv6Groups } from '../proxy-snapshot/snapshot-image.mjs';
import {
  BROWSER_STT_MANIFEST,
  BROWSER_STT_MANIFEST_VERSION,
  BROWSER_STT_MODEL_ID,
  isAllowedBrowserSttHost,
} from './voice-browser-stt-manifest.mjs';

const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 30_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const FORBIDDEN_AGENT_HEADERS = ['x-miyoo-agent', 'x-miyoo-agent-token', 'x-miyoo-control-token'];
const UNSAFE_URL_CHARS = /[\s\x00-\x1f\x7f\\]/;

export class BrowserSttError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
/** @param {unknown} miyooHomeDir */
function resolveCacheRoot(miyooHomeDir) {
  const base = typeof miyooHomeDir === 'string' && miyooHomeDir.trim()
    ? path.resolve(miyooHomeDir.trim())
    : miyooHome();
  return path.join(base, 'stt-browser');
}
/** @param {string} rootDir @param {string[]} relSegments */
function assertNoSymlinkSegments(rootDir, relSegments) {
  const rootStat = lstatSync(rootDir, { throwIfNoEntry: false });
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    throw new BrowserSttError(500, 'STT_CACHE_UNSAFE_PATH', '缓存根目录路径不安全');
  }
  let current = rootDir;
  for (const seg of relSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      throw new BrowserSttError(400, 'STT_INVALID_ASSET_KEY', '非法模型资产键');
    }
    current = path.join(current, seg);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat && stat.isSymbolicLink()) {
      throw new BrowserSttError(500, 'STT_CACHE_SYMLINK_FORBIDDEN', '缓存目录禁止符号链接');
    }
  }
  return current;
}
/** @param {string} rootDir @param {string[]} relDirSegments */
function ensureSafeDir(rootDir, relDirSegments) {
  const rootParent = path.dirname(rootDir);
  mkdirSync(rootParent, { recursive: true });
  const rootStat = lstatSync(rootDir, { throwIfNoEntry: false });
  if (rootStat) {
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new BrowserSttError(500, 'STT_CACHE_UNSAFE_PATH', '缓存根目录路径不安全');
    }
  } else {
    mkdirSync(rootDir, { recursive: true });
  }
  let current = rootDir;
  for (const seg of relDirSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
      throw new BrowserSttError(500, 'STT_CACHE_UNSAFE_PATH', '缓存路径段非法');
    }
    current = path.join(current, seg);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new BrowserSttError(500, 'STT_CACHE_SYMLINK_FORBIDDEN', '缓存目录禁止符号链接');
      }
    } else {
      mkdirSync(current);
    }
  }
  return current;
}

/** 校验下载或重定向 URL：仅允许 https、白名单域名、无认证信息与危险字符、禁止私网/回环 IP。 @param {unknown} rawUrl @param {{ isAllowedHost?: (host: string) => boolean }} [opts] */
export function validateBrowserSttUrl(rawUrl, { isAllowedHost = isAllowedBrowserSttHost } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 4096 || UNSAFE_URL_CHARS.test(rawUrl)) {
    throw new BrowserSttError(400, 'STT_URL_INVALID', '下载地址格式无效');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BrowserSttError(400, 'STT_URL_INVALID', '下载地址无法解析');
  }
  if (parsed.protocol !== 'https:') {
    throw new BrowserSttError(403, 'STT_HTTPS_REQUIRED', '仅允许通过 HTTPS 下载离线模型');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new BrowserSttError(403, 'STT_PORT_FORBIDDEN', '仅允许通过默认 443 端口下载离线模型');
  }
  if (parsed.username || parsed.password) {
    throw new BrowserSttError(403, 'STT_URL_AUTH_FORBIDDEN', '下载地址禁止包含凭据');
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const ipKind = isIP(hostname);
  if (ipKind) {
    if (isBlockedIp(hostname)) {
      throw new BrowserSttError(403, 'STT_SSRF_BLOCKED', '禁止访问私网或回环地址');
    }
    throw new BrowserSttError(403, 'STT_HOST_FORBIDDEN', '下载地址不允许直接使用 IP');
  }
  if (!isAllowedHost(hostname)) {
    throw new BrowserSttError(403, 'STT_HOST_FORBIDDEN', `下载地址域名不在白名单内：${hostname}`);
  }
  return { parsed, hostname, ipKind: 0 };
}

/** @param {string} hostname @param {any} [options] @returns {Promise<any>} */
const defaultLookupAll = (hostname, options = { all: true, verbatim: true }) =>
  new Promise((resolve, reject) => dnsLookup(hostname, options, (err, addrs) => (err ? reject(err) : resolve(addrs ?? []))));
/** 仅匹配代理 TUN Fake-IP（198.18.0.0/15）及其 IPv4-mapped IPv6（::ffff:c612/c613）。 @param {unknown} address */
export function isTunFakeIp(address) {
  if (typeof address !== 'string' || !address || address.includes('%')) return false;
  const trimmed = address.trim();
  const host = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  const kind = isIP(host);
  if (kind === 4) { const [a, b] = host.split('.').map(Number); return a === 198 && (b === 18 || b === 19); }
  if (kind !== 6) return false;
  const g = parseIpv6Groups(host);
  return Boolean(g && g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff && (g[6] === 0xc612 || g[6] === 0xc613));
}
/** @param {string} address */
const isBlockedBrowserSttIp = address => isBlockedIp(address) && !isTunFakeIp(address);
/** 为白名单 HTTPS 域名解析并固定地址：仅放行 TUN Fake-IP，其余受限地址全部拦截。 @param {{ hostname: string, ipKind?: number }} target @param {any} [lookupAll] */
export async function resolveBrowserSttPinnedAddresses(target, lookupAll = defaultLookupAll) {
  if (target.ipKind) {
    if (isBlockedIp(target.hostname)) throw new BrowserSttError(403, 'STT_SSRF_BLOCKED', '禁止访问私网或回环地址');
    return [{ address: target.hostname, family: target.ipKind }];
  }
  let records;
  try { records = await lookupAll(target.hostname, { all: true, verbatim: true }); }
  catch { throw new BrowserSttError(502, 'STT_DNS_FAILED', `域名解析失败：${target.hostname}`); }
  if (!Array.isArray(records) || records.length === 0) throw new BrowserSttError(502, 'STT_DNS_FAILED', `域名解析失败：${target.hostname}`);
  const validated = [];
  const seen = new Set();
  for (const record of records) {
    if (!record || typeof record.address !== 'string' || isBlockedBrowserSttIp(record.address)) throw new BrowserSttError(403, 'STT_SSRF_BLOCKED', '目标域名解析到受限地址');
    if (seen.has(record.address)) continue;
    seen.add(record.address);
    validated.push({ address: record.address, family: record.family === 6 || record.family === 4 ? record.family : (isIP(record.address) === 6 ? 6 : 4) });
  }
  return validated;
}

/** @param {Record<string, any>} params @returns {Promise<any>} */
function defaultPinnedHttpsRequest({ url, pinnedAddress, pinnedFamily, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'GET',
      headers: { 'User-Agent': 'MiYoo-Canvas/browser-stt', Accept: '*/*' },
      // DNS Pinning：强制连接到已校验公网 IP，并保持 SNI 为原始 hostname
      lookup: (_host, opts, cb) => {
        if (typeof opts === 'function') { /** @type {any} */ (opts)(null, pinnedAddress, pinnedFamily); return; }
        if (opts && opts.all) { cb(null, [{ address: pinnedAddress, family: pinnedFamily }]); return; }
        cb(null, pinnedAddress, pinnedFamily);
      },
      servername: url.hostname,
      signal,
    }, res => resolve(res));
    req.setTimeout(timeoutMs, () => req.destroy(new BrowserSttError(504, 'STT_DOWNLOAD_TIMEOUT', '下载超时')));
    req.on('error', reject);
    req.end();
  });
}
/** @param {string} initialUrl @param {Record<string, any>} opts */
async function openValidatedStream(initialUrl, { signal, timeoutMs = REQUEST_TIMEOUT_MS, lookupAll, requestImpl = defaultPinnedHttpsRequest, isAllowedHost = isAllowedBrowserSttHost }) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (signal?.aborted) {
      throw new BrowserSttError(499, 'STT_DOWNLOAD_CANCELLED', '已取消下载');
    }
    const target = validateBrowserSttUrl(currentUrl, { isAllowedHost });
    let pinned;
    try {
      const addresses = await resolveBrowserSttPinnedAddresses(target, lookupAll);
      pinned = addresses[0];
    } catch (error) {
      if (error instanceof BrowserSttError) {
        throw error;
      }
      if (/** @type {any} */ (error)?.status === 403) {
        throw new BrowserSttError(403, 'STT_SSRF_BLOCKED', '目标域名解析到受限地址');
      }
      throw new BrowserSttError(502, 'STT_DNS_FAILED', `域名解析失败：${target.hostname}`);
    }
    const res = await requestImpl({
      url: target.parsed,
      pinnedAddress: pinned.address,
      pinnedFamily: pinned.family,
      signal,
      timeoutMs,
    });
    const status = Number(res?.statusCode || 0);
    if (REDIRECT_STATUSES.has(status)) {
      const location = res.headers?.location;
      res.resume?.();
      res.destroy?.();
      if (typeof location !== 'string' || !location.trim()) {
        throw new BrowserSttError(502, 'STT_BAD_REDIRECT', '重定向缺少 Location 头');
      }
      if (hop >= MAX_REDIRECTS) {
        throw new BrowserSttError(502, 'STT_TOO_MANY_REDIRECTS', '重定向次数超过上限');
      }
      try {
        currentUrl = new URL(location.trim(), target.parsed).href;
      } catch {
        throw new BrowserSttError(502, 'STT_BAD_REDIRECT', '重定向目标 URL 无效');
      }
      continue;
    }
    if (status !== 200) {
      res.resume?.();
      res.destroy?.();
      throw new BrowserSttError(502, 'STT_UPSTREAM_STATUS', `上游返回异常状态码 ${status}`);
    }
    return res;
  }
  throw new BrowserSttError(502, 'STT_TOO_MANY_REDIRECTS', '重定向次数超过上限');
}

/** @param {Record<string, any>} params */
async function streamAndVerifyToFile({ responseStream, targetPath, expectedSize, expectedSha256, signal, onChunkBytes }) {
  const partPath = `${targetPath}.part.${randomBytes(6).toString('hex')}`;
  const hash = createHash('sha256');
  const writeStream = createWriteStream(partPath, { flags: 'wx', mode: 0o644 });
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
        responseStream.destroy?.();
        writeStream.destroy();
        reject(err);
      };
      const onAbort = () => fail(new BrowserSttError(499, 'STT_DOWNLOAD_CANCELLED', '已取消下载'));
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      responseStream.on('error', /** @param {any} err */ err => fail(err));
      responseStream.on('close', () => { if (!settled && !streamEnded) fail(new BrowserSttError(502, 'STT_STREAM_CLOSED', '下载连接意外中断')); });
      writeStream.on('error', err => fail(err));
      responseStream.on('data', /** @param {any} chunk */ chunk => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytesWritten += buf.length;
        if (bytesWritten > expectedSize) { fail(new BrowserSttError(502, 'STT_SIZE_EXCEEDED', '下载文件体积超出清单上限')); return; }
        hash.update(buf);
        onChunkBytes?.(buf.length);
        if (!writeStream.write(buf)) { responseStream.pause?.(); writeStream.once('drain', () => responseStream.resume?.()); }
      });
      responseStream.on('end', () => { streamEnded = true; if (!settled) writeStream.end(); });
      writeStream.on('finish', () => { if (settled) return; settled = true; signal?.removeEventListener?.('abort', onAbort); resolve(undefined); });
    });

    if (bytesWritten !== expectedSize) {
      throw new BrowserSttError(502, 'STT_SIZE_MISMATCH', `文件体积不匹配（预期 ${expectedSize}，实际 ${bytesWritten}）`);
    }
    const digest = hash.digest('hex');
    if (digest !== expectedSha256) {
      throw new BrowserSttError(502, 'STT_SHA256_MISMATCH', '文件 SHA-256 校验失败');
    }
    const targetStat = lstatSync(targetPath, { throwIfNoEntry: false });
    if (targetStat && targetStat.isSymbolicLink()) {
      throw new BrowserSttError(500, 'STT_CACHE_SYMLINK_FORBIDDEN', '目标缓存文件禁止符号链接');
    }
    renameSync(partPath, targetPath);
  } catch (error) {
    await cleanupPart();
    throw error;
  }
}

/** @param {any} request @param {string} origin @param {{ verifyPageToken?: any, requirePageToken?: boolean, requireOrigin?: boolean }} opts */
function assertInboundSecurity(request, origin, { verifyPageToken, requirePageToken, requireOrigin }) {
  const expectedHost = new URL(origin).host;
  if (request.headers.host !== expectedHost) {
    throw new BrowserSttError(421, 'HOST_MISMATCH', 'Host 不匹配');
  }
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin') {
    throw new BrowserSttError(403, 'CROSS_SITE_FORBIDDEN', '禁止跨站访问离线语音模型接口');
  }
  for (const headerName of FORBIDDEN_AGENT_HEADERS) {
    if (request.headers[headerName] !== undefined) {
      throw new BrowserSttError(403, 'AGENT_PROXY_FORBIDDEN', '禁止 Agent 或控制令牌访问离线语音模型接口');
    }
  }
  const referer = request.headers.referer;
  if (referer !== undefined) {
    let refOrigin = '';
    try { refOrigin = new URL(referer).origin; } catch { refOrigin = ''; }
    if (refOrigin !== origin) {
      throw new BrowserSttError(403, 'REFERER_MISMATCH', 'Referer 不匹配');
    }
  }
  if (requireOrigin && request.headers.origin !== origin) {
    throw new BrowserSttError(403, 'ORIGIN_MISMATCH', 'Origin 不匹配');
  }
  if (requirePageToken) {
    const pageToken = request.headers['x-miyoo-page-token'];
    if (typeof pageToken !== 'string' || !pageToken || typeof verifyPageToken !== 'function' || !verifyPageToken(pageToken)) {
      throw new BrowserSttError(403, 'PAGE_TOKEN_INVALID', '可信画布页面令牌缺失或无效');
    }
  }
}

/** @param {Record<string, any>} [opts] */
export function createBrowserSttManager({
  miyooHomeDir,
  manifest = BROWSER_STT_MANIFEST,
  manifestVersion = BROWSER_STT_MANIFEST_VERSION,
  modelId = BROWSER_STT_MODEL_ID,
  lookupAll = undefined,
  requestImpl = defaultPinnedHttpsRequest,
  isAllowedHost = isAllowedBrowserSttHost,
  timeoutMs = REQUEST_TIMEOUT_MS,
  logger = console,
} = {}) {
  const manifestMap = new Map(manifest.map(/** @param {any} item */ item => [item.key, item]));
  const totalBytes = manifest.reduce(/** @param {number} sum @param {any} item */ (sum, item) => sum + item.size, 0);
  /** @type {Promise<any> | null} */
  let activePromise = null;
  /** @type {AbortController | null} */
  let activeAbort = null;
  /** @type {Promise<any> | null} */
  let clearPromise = null;
  let state = 'not_installed';
  let downloadedBytes = 0;
  let currentFile = '';
  let lastError = '';
  /** @param {string} dir */
  function cleanupStalePartFiles(dir) {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const itemStat = lstatSync(full, { throwIfNoEntry: false });
      if (!itemStat || itemStat.isSymbolicLink()) continue;
      if (itemStat.isDirectory()) {
        cleanupStalePartFiles(full);
      } else if (itemStat.isFile() && /\.part\.[0-9a-f]+$/i.test(entry.name)) {
        try { rmSync(full, { force: true }); } catch { /* 忽略残留临时文件清理异常 */ }
      }
    }
  }
  /** @param {string} cacheRoot */
  function cleanupObsoleteVersionDirs(cacheRoot) {
    const rootStat = lstatSync(cacheRoot, { throwIfNoEntry: false });
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
    for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
      if (entry.name === manifestVersion) continue;
      const full = path.join(cacheRoot, entry.name);
      const stat = lstatSync(full, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      try {
        rmSync(full, { recursive: true, force: true });
      } catch (err) {
        logger?.error?.(`[miyoo-browser-stt] 清理旧版本缓存失败: ${/** @type {any} */ (err)?.message || '未知错误'}`);
      }
    }
  }
  function versionDir() { return path.join(resolveCacheRoot(miyooHomeDir), manifestVersion); }
  /** @param {any} entry */
  function entryFilePath(entry) {
    const root = resolveCacheRoot(miyooHomeDir);
    const segments = [manifestVersion, ...entry.key.split('/')];
    return assertNoSymlinkSegments(root, segments);
  }

  function inspectDiskState() {
    let presentBytes = 0;
    let allReady = true;
    for (const entry of manifest) {
      try {
        const target = entryFilePath(entry);
        const stat = lstatSync(target, { throwIfNoEntry: false });
        if (stat && !stat.isSymbolicLink() && stat.isFile() && stat.size === entry.size) {
          presentBytes += entry.size;
        } else {
          allReady = false;
        }
      } catch {
        allReady = false;
      }
    }
    return { allReady, presentBytes };
  }

  function getStatus() {
    if (activePromise) {
      return {
        enabled: true,
        state: 'downloading',
        modelId,
        manifestVersion,
        totalBytes,
        downloadedBytes: Math.min(totalBytes, downloadedBytes),
        currentFile,
        error: '',
      };
    }
    const disk = inspectDiskState();
    if (disk.allReady) {
      state = 'ready';
      downloadedBytes = totalBytes;
      lastError = '';
      currentFile = '';
    } else if (state !== 'error') {
      state = 'not_installed';
      downloadedBytes = disk.presentBytes;
      currentFile = '';
    }
    return {
      enabled: true,
      state,
      modelId,
      manifestVersion,
      totalBytes,
      downloadedBytes: Math.min(totalBytes, downloadedBytes),
      currentFile,
      error: lastError,
    };
  }

  function getCanvasSummary({ isPublicReview = false } = {}) {
    if (isPublicReview) {
      return { enabled: false };
    }
    const status = getStatus();
    return {
      enabled: true,
      state: status.state,
      totalBytes: status.totalBytes,
      downloadedBytes: status.downloadedBytes,
      modelId: status.modelId,
      error: status.error,
    };
  }

  function startDownload() {
    if (clearPromise) {
      return { started: false, status: getStatus(), promise: clearPromise.then(() => getStatus()) };
    }
    if (activePromise) {
      return { started: false, status: getStatus(), promise: activePromise };
    }
    const disk = inspectDiskState();
    if (disk.allReady) {
      state = 'ready';
      downloadedBytes = totalBytes;
      lastError = '';
      return { started: false, status: getStatus(), promise: Promise.resolve(getStatus()) };
    }

    const controller = new AbortController();
    activeAbort = controller;
    state = 'downloading';
    lastError = '';
    downloadedBytes = disk.presentBytes;
    currentFile = '';

    const run = async () => {
      try {
        const root = resolveCacheRoot(miyooHomeDir);
        const targetVersionDir = ensureSafeDir(root, [manifestVersion]);
        cleanupStalePartFiles(targetVersionDir);
        let completedBytes = 0;

        for (const entry of manifest) {
          if (controller.signal.aborted) {
            throw new BrowserSttError(499, 'STT_DOWNLOAD_CANCELLED', '已取消下载');
          }
          const keyParts = entry.key.split('/');
          const dirParts = [manifestVersion, ...keyParts.slice(0, -1)];
          ensureSafeDir(root, dirParts);
          const targetPath = entryFilePath(entry);
          const existing = lstatSync(targetPath, { throwIfNoEntry: false });
          if (existing && !existing.isSymbolicLink() && existing.isFile() && existing.size === entry.size) {
            completedBytes += entry.size;
            downloadedBytes = completedBytes;
            continue;
          }

          currentFile = entry.key;
          let entryDownloaded = false;
          let lastAttemptError = null;
          for (const candidateUrl of entry.urls) {
            if (controller.signal.aborted) {
              throw new BrowserSttError(499, 'STT_DOWNLOAD_CANCELLED', '已取消下载');
            }
            let fileProgress = 0;
            try {
              const stream = await openValidatedStream(candidateUrl, {
                signal: controller.signal,
                timeoutMs,
                lookupAll,
                requestImpl,
                isAllowedHost,
              });
              await streamAndVerifyToFile({
                responseStream: stream,
                targetPath,
                expectedSize: entry.size,
                expectedSha256: entry.sha256,
                signal: controller.signal,
                onChunkBytes: /** @param {number} delta */ delta => {
                  fileProgress += delta;
                  downloadedBytes = completedBytes + fileProgress;
                },
              });
              entryDownloaded = true;
              break;
            } catch (err) {
              downloadedBytes = completedBytes;
              if (controller.signal.aborted || /** @type {any} */ (err)?.code === 'STT_DOWNLOAD_CANCELLED') {
                throw err;
              }
              lastAttemptError = err;
            }
          }
          if (!entryDownloaded) {
            throw lastAttemptError || new BrowserSttError(502, 'STT_DOWNLOAD_FAILED', `下载失败：${entry.key}`);
          }
          completedBytes += entry.size;
          downloadedBytes = completedBytes;
        }

        cleanupObsoleteVersionDirs(root);
        state = 'ready';
        downloadedBytes = totalBytes;
        currentFile = '';
        lastError = '';
      } catch (error) {
        if (controller.signal.aborted || /** @type {any} */ (error)?.code === 'STT_DOWNLOAD_CANCELLED') {
          const latest = inspectDiskState();
          state = latest.allReady ? 'ready' : 'not_installed';
          downloadedBytes = latest.presentBytes;
          lastError = '';
          currentFile = '';
        } else {
          const msg = error instanceof BrowserSttError ? error.message : '离线模型下载失败，请检查网络后重试';
          logger?.error?.(`[miyoo-browser-stt] 下载失败: ${/** @type {any} */ (error)?.message || msg}`);
          state = 'error';
          lastError = msg;
          currentFile = '';
        }
      } finally {
        if (activeAbort === controller) {
          activeAbort = null;
          activePromise = null;
        }
      }
      return getStatus();
    };

    activePromise = run();
    return { started: true, status: getStatus(), promise: activePromise };
  }

  async function cancelDownload() {
    if (activeAbort) {
      const pending = activePromise;
      activeAbort.abort();
      if (pending) await disposeQuietly(pending);
    }
    const disk = inspectDiskState();
    state = disk.allReady ? 'ready' : 'not_installed';
    downloadedBytes = disk.presentBytes;
    lastError = '';
    currentFile = '';
    return getStatus();
  }

  async function clearCache() {
    if (clearPromise) return await clearPromise;
    const runClear = (async () => {
      await cancelDownload();
      const root = resolveCacheRoot(miyooHomeDir);
      const rootStat = lstatSync(root, { throwIfNoEntry: false });
      if (rootStat) {
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
          throw new BrowserSttError(500, 'STT_CACHE_UNSAFE_PATH', '缓存根目录路径不安全');
        }
        rmSync(root, { recursive: true, force: true });
      }
      state = 'not_installed';
      downloadedBytes = 0;
      lastError = '';
      currentFile = '';
      return getStatus();
    })();
    clearPromise = runClear;
    try { return await runClear; } finally { if (clearPromise === runClear) clearPromise = null; }
  }

  /** @param {string} manifestKey */
  function resolveAssetFile(manifestKey) {
    if (typeof manifestKey !== 'string' || !manifestMap.has(manifestKey)) {
      throw new BrowserSttError(404, 'STT_ASSET_NOT_FOUND', '离线模型资产不存在');
    }
    const entry = manifestMap.get(manifestKey);
    const filePath = entryFilePath(entry);
    const stat = lstatSync(filePath, { throwIfNoEntry: false });
    if (!entry || !stat || stat.isSymbolicLink() || !stat.isFile() || stat.size !== entry.size) {
      throw new BrowserSttError(404, 'STT_ASSET_NOT_READY', '离线模型资产尚未就绪');
    }
    return { entry, filePath, stat };
  }
  /** @param {any} request @param {any} response @param {string} subpath @param {{ origin: string, verifyPageToken?: any, isPublicReview?: boolean }} opts */
  async function handle(request, response, subpath, { origin, verifyPageToken, isPublicReview = false }) {
    /** @param {number} status @param {any} body @param {Record<string, any>} [extraHeaders] */
    const sendJson = (status, body, extraHeaders = {}) => {
      if (response.writableEnded || response.destroyed) return;
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...extraHeaders,
      });
      response.end(JSON.stringify(body));
    };

    try {
      // P0 红线：公网评审模式物理返回 403
      if (isPublicReview) {
        throw new BrowserSttError(403, 'PUBLIC_ROUTE_FORBIDDEN', '公网评审模式禁止访问离线语音模型接口');
      }

      if (subpath === '/api/voice/stt-browser/status') {
        if (request.method !== 'GET') throw new BrowserSttError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET 请求');
        assertInboundSecurity(request, origin, { verifyPageToken, requirePageToken: true, requireOrigin: false });
        return sendJson(200, getStatus());
      }
      if (subpath === '/api/voice/stt-browser/download') {
        if (request.method !== 'POST') throw new BrowserSttError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST 请求');
        assertInboundSecurity(request, origin, { verifyPageToken, requirePageToken: true, requireOrigin: true });
        const { started, status } = startDownload();
        return sendJson(started || status.state === 'downloading' ? 202 : 200, status);
      }
      if (subpath === '/api/voice/stt-browser/cancel') {
        if (request.method !== 'POST') throw new BrowserSttError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST 请求');
        assertInboundSecurity(request, origin, { verifyPageToken, requirePageToken: true, requireOrigin: true });
        return sendJson(200, await cancelDownload());
      }
      if (subpath === '/api/voice/stt-browser/cache') {
        if (request.method !== 'DELETE') throw new BrowserSttError(405, 'METHOD_NOT_ALLOWED', '仅支持 DELETE 请求');
        assertInboundSecurity(request, origin, { verifyPageToken, requirePageToken: true, requireOrigin: true });
        return sendJson(200, await clearCache());
      }

      const assetPrefix = '/api/voice/stt-browser/asset/';
      if (subpath.startsWith(assetPrefix)) {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          throw new BrowserSttError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET/HEAD 请求');
        }
        assertInboundSecurity(request, origin, { verifyPageToken, requirePageToken: false, requireOrigin: false });
        const { entry, filePath, stat } = resolveAssetFile(subpath.slice(assetPrefix.length));
        const headers = {
          'Content-Type': entry.contentType,
          'Content-Length': String(stat.size),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, no-store',
        };
        response.writeHead(200, headers);
        if (request.method === 'HEAD') {
          response.end();
          return;
        }
        await new Promise((resolve, reject) => {
          const readStream = createReadStream(filePath);
          readStream.on('error', reject);
          response.on('close', () => { readStream.destroy(); resolve(undefined); });
          readStream.on('end', () => resolve(undefined));
          readStream.pipe(response);
        });
        return;
      }

      throw new BrowserSttError(404, 'STT_ROUTE_NOT_FOUND', '离线语音模型接口路径不存在');
    } catch (error) {
      if (error instanceof BrowserSttError) {
        sendJson(error.status, { code: error.code, message: error.message }, error.status === 405 ? { Allow: 'GET, POST, DELETE' } : {});
        return;
      }
      logger?.error?.(`[miyoo-browser-stt] 请求处理失败: ${/** @type {any} */ (error)?.message || '未知错误'}`);
      sendJson(500, { code: 'STT_INTERNAL_ERROR', message: '离线语音模型服务异常' });
    }
  }

  return { getStatus, getCanvasSummary, startDownload, cancelDownload, clearCache, resolveAssetFile, versionDir, handle };
}
