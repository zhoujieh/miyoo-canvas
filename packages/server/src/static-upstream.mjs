import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { within } from './project-location.mjs';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
};

const NON_FALLBACK_EXTS = new Set([
  '.js', '.mjs', '.css', '.map', '.json', '.xml', '.txt', '.wasm',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico',
  '.woff', '.woff2', '.ttf', '.otf', '.mp4', '.webm', '.pdf',
]);

const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|cjs|css|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|avif|svg|ico|wasm|map)$/i;
const HMR_PATH_RE = /(?:^|\/)(?:__webpack_hmr|__vite_ping|@vite\/client|@react-refresh)(?:$|\/)|\.hot-update\.[^/]+$/i;

export function isStaticCacheablePath(pathname, { rewriteCss = false } = {}) {
  if (typeof pathname !== 'string' || !pathname) return false;
  if (HMR_PATH_RE.test(pathname)) return false;
  if (!STATIC_ASSET_EXT_RE.test(pathname)) return false;
  return !(rewriteCss && /\.css$/i.test(pathname));
}

export function mergeVaryHeader(existing, required = ['Accept-Encoding', 'Cookie']) {
  const raw = Array.isArray(existing) ? existing.join(',') : String(existing ?? '');
  const tokens = raw.split(',').map(item => item.trim()).filter(Boolean);
  if (tokens.includes('*')) return '*';
  const seen = new Set(tokens.map(item => item.toLowerCase()));
  for (const name of required) {
    if (!seen.has(name.toLowerCase())) {
      tokens.push(name);
      seen.add(name.toLowerCase());
    }
  }
  return tokens.join(', ');
}

function decodeStaticSegments(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (!decoded.startsWith('/') || decoded.includes('\0') || decoded.includes('\\')) return null;
  const rawSegments = decoded.slice(1).split('/').filter(Boolean);
  for (const segment of rawSegments) {
    if (segment === '.' || segment === '..') return null;
    if (segment.startsWith('.') && segment !== '.well-known') return null;
  }
  return rawSegments;
}

async function resolveSafeFile(rootReal, segments) {
  const candidate = segments.length ? path.join(rootReal, ...segments) : path.join(rootReal, 'index.html');
  if (!within(rootReal, candidate)) return { kind: 'forbidden' };
  let stat;
  try {
    stat = await lstat(candidate);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { kind: 'missing' };
    throw error;
  }
  let target = candidate;
  if (stat.isDirectory()) {
    target = path.join(candidate, 'index.html');
    try {
      stat = await lstat(target);
    } catch (error) {
      if (error.code === 'ENOENT') return { kind: 'missing' };
      throw error;
    }
  }
  let resolved;
  try {
    resolved = await realpath(target);
  } catch (error) {
    if (error.code === 'ENOENT') return { kind: 'missing' };
    throw error;
  }
  if (!within(rootReal, resolved)) return { kind: 'forbidden' };
  const realStat = await lstat(resolved);
  if (!realStat.isFile()) return { kind: 'forbidden' };
  return { kind: 'file', filePath: resolved, stat: realStat };
}

function shouldSpaFallback(pathname, acceptHeader) {
  const ext = path.extname(pathname).toLowerCase();
  if (!ext) return true;
  if (NON_FALLBACK_EXTS.has(ext)) return false;
  return /text\/html/i.test(String(acceptHeader ?? ''));
}

/**
 * 将管理员受控静态构建目录挂载为上游服务（支持 SPA fallback、路径穿越与符号链接越界拦截，以及桥脚本/安全区改写）。
 */
export async function serveStaticUpstream(request, response, service, runtime, boardContext, helpers) {
  if (response.destroyed) return;
  if (!['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('静态上游仅支持 GET/HEAD');
    return;
  }
  const qIdx = request.url.indexOf('?');
  const rawPath = qIdx === -1 ? request.url : request.url.slice(0, qIdx);
  const segments = decodeStaticSegments(rawPath);
  if (!segments) {
    response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('请求路径无效');
    return;
  }

  let rootReal;
  try {
    rootReal = await realpath(service.staticRoot);
  } catch {
    response.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('静态上游目录不可用');
    return;
  }

  let target = await resolveSafeFile(rootReal, segments);
  if (target.kind === 'missing' && service.spaFallback !== false && shouldSpaFallback(rawPath, request.headers.accept)) {
    target = await resolveSafeFile(rootReal, ['index.html']);
  }
  if (target.kind === 'forbidden') {
    response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('禁止访问越界路径');
    return;
  }
  if (target.kind !== 'file') {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('静态资源不存在');
    return;
  }

  const ext = path.extname(target.filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const headers = {
    'content-type': contentType,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(service.originAgentCluster !== false ? { 'origin-agent-cluster': '?1' } : {}),
  };

  const isPc = Boolean(boardContext.isPc);
  const rewriteEnabled = service.safeAreaRewrite !== false && !isPc;
  const safeArea = boardContext.safeArea ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const canStaticCache = helpers?.allowStaticCache !== false &&
    isStaticCacheablePath(target.filePath, { rewriteCss: rewriteEnabled }) &&
    ext !== '.html' && ext !== '.htm' &&
    !(ext === '.css' && rewriteEnabled);
  if (canStaticCache && target.stat) {
    const etag = `W/"${target.stat.size.toString(16)}-${Math.trunc(target.stat.mtimeMs).toString(16)}"`;
    headers['cache-control'] = 'no-cache';
    headers.etag = etag;
    headers['last-modified'] = target.stat.mtime.toUTCString();
    headers.vary = mergeVaryHeader(headers.vary);
    const inm = String(request.headers['if-none-match'] ?? '').trim();
    const normalizedEtag = etag.replace(/^W\//, '');
    if (inm && (inm === '*' || inm.split(',').some(tag => tag.trim().replace(/^W\//, '') === normalizedEtag))) {
      response.writeHead(304, headers).end();
      return;
    }
  }

  const rawBuffer = await readFile(target.filePath);

  if (request.method === 'HEAD') {
    headers['content-length'] = String(rawBuffer.length);
    response.writeHead(200, headers).end();
    return;
  }

  if (ext === '.html' || ext === '.htm') {
    helpers.resetMockHitsOnHtmlNavigation?.(request, 200, true, true, boardContext);
    const text = rawBuffer.toString('utf8');
    const rewritten = rewriteEnabled ? helpers.rewriteSafeAreaHtml(text) : text;
    const themeParam = service.themeVia === 'query' && service.themeParam ? service.themeParam : '';
    const frame = boardContext.canBind && request.headers['sec-fetch-dest'] === 'iframe'
      ? boardContext.frames.issue(service.proxyOrigin)
      : null;
    const body = helpers.injectBridge(rewritten, null, runtime.canvasOrigin, false, {
      safeArea, isPc, rewriteEnabled, themeParam, frame, phishingMode: boardContext.phishingMode ?? null,
    });
    boardContext.applyStorageIsolation?.(headers);
    if (typeof body !== 'string') {
      response.writeHead(200, headers);
      await helpers.finishFrame(response, service, boardContext, frame.nonce, body);
    } else {
      headers['content-length'] = String(Buffer.byteLength(body));
      response.writeHead(200, headers).end(body);
    }
    return;
  }

  if (ext === '.css' && rewriteEnabled) {
    const rewritten = helpers.rewriteSafeAreaCss(rawBuffer.toString('utf8'));
    headers['content-length'] = String(Buffer.byteLength(rewritten));
    response.writeHead(200, headers).end(rewritten);
    return;
  }

  headers['content-length'] = String(rawBuffer.length);
  response.writeHead(200, headers).end(rawBuffer);
}
