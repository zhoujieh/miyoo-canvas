import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns';
import { pipeline } from 'node:stream/promises';
import { readFileSync } from 'node:fs';
import { validPreviewId } from './previews.mjs';

function loadBridgeScript() {
  for (const rel of ['./bridge.js', '../bridge.js']) {
    try {
      return readFileSync(new URL(rel, import.meta.url), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('找不到 bridge.js');
}

const bridgePath = '/__miyoo/bridge.js';
const bridgeScript = loadBridgeScript();
const safeMethods = ['GET', 'HEAD', 'OPTIONS'];
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function loopbackOrigin(value) {
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) && url.origin === value && loopbackHosts.has(url.hostname)
    ? url : null;
}

export function serviceDiagnostics(services) {
  const seen = new Map();
  const diagnostics = [];
  for (const [index, service] of services.entries()) {
    const base = '/profile.json/services/' + index;
    const sources = [[service.origin, base + '/origin'],
      ...(service.aliases ?? []).map((alias, i) => [alias, base + '/aliases/' + i])];
    for (const [source, path] of sources) {
      if (seen.has(source) && seen.get(source) !== index) {
        diagnostics.push({ level: 'error', path, code: 'SERVICE_ORIGIN_OVERLAP', message: '多个服务登记了相同的来源' });
      }
      seen.set(source, index);
    }
  }
  return diagnostics;
}

export function proxyRuntime(profile, host, previews = []) {
  const services = new Map();
  const canvasOrigin = 'http://' + host;
  for (const service of profile?.services ?? []) {
    const proxyHost = service.id + '--' + profile.id + '.' + host;
    services.set(proxyHost, { ...service, proxyOrigin: service.proxy === false ? null : 'http://' + proxyHost });
  }
  const policy = profile?.policy;
  const activePreviews = Array.isArray(previews) ? previews.map(preview => ({ ...preview })) : [];
  return {
    services, policy, canvasOrigin,
    previews: activePreviews,
    summary: {
      id: profile?.id ?? null,
      services: [...services.values()].map(service => ({
        id: service.id, proxy: service.proxy !== false, proxyOrigin: service.proxyOrigin,
        ...(service.proxy === false && { origin: service.origin }),
        originAgentCluster: service.originAgentCluster !== false,
        themeVia: ['query', 'bridge', 'color-scheme'].includes(service.themeVia) ? service.themeVia : null,
        themeParam: service.themeParam,
      })),
      previews: activePreviews,
      policy: { liveBudget: policy?.liveBudget ?? {} },
    },
  };
}

export function resolveProxyTarget(routing, reqHost, previews = routing?.previews ?? []) {
  if (!routing || typeof reqHost !== 'string') return { kind: 'invalid' };
  const main = routing.services.get(reqHost);
  if (main) return { kind: 'main', service: main };
  const dot = reqHost.indexOf('.');
  if (dot > 0) {
    const previewId = reqHost.slice(0, dot);
    const baseHost = reqHost.slice(dot + 1);
    const baseService = routing.services.get(baseHost);
    if (validPreviewId(previewId) && baseService && baseService.proxy !== false) {
      const expectedProxyOrigin = 'http://' + reqHost;
      const now = Date.now();
      const preview = (previews ?? []).find(item =>
        item.previewId === previewId &&
        item.serviceId === baseService.id &&
        item.proxyOrigin === expectedProxyOrigin &&
        item.expiresAt > now);
      if (!preview) return { kind: 'preview-offline', previewId, baseService };
      return {
        kind: 'preview',
        preview,
        service: {
          ...baseService,
          origin: preview.origin,
          aliases: [],
          proxyOrigin: preview.proxyOrigin,
        },
      };
    }
  }
  return { kind: 'invalid' };
}

export function frameSources(data, runtime, previews = runtime.previews ?? runtime.summary?.previews ?? []) {
  const origins = new Set();
  const direct = new Map(runtime.summary.services.filter(service => !service.proxy).map(service => [service.id, service.origin]));
  for (const service of runtime.services.values()) if (service.proxyOrigin) origins.add(service.proxyOrigin);
  for (const preview of previews ?? []) if (preview?.proxyOrigin) origins.add(preview.proxyOrigin);
  for (const board of data.view?.scenes ?? []) {
    if (board.source.kind !== 'url') continue;
    const origin = board.source.url ? new URL(board.source.url).origin : direct.get(board.source.service);
    if (origin) origins.add(origin);
  }
  // CSP 精确端口 80/443 即使被 URL 规范化也要显式列出。
  return [...origins].map(origin => {
    const url = new URL(origin);
    return url.protocol + '//' + url.hostname + ':' + (url.port || (url.protocol === 'https:' ? '443' : '80'));
  }).join(' ') || "'none'";
}

function cleanHeaders(headers) {
  const result = { ...headers };
  const connection = String(headers.connection ?? '').split(',').map(value => value.trim().toLowerCase());
  for (const name of [...hopHeaders, ...connection]) delete result[name];
  return result;
}

function upstreamHeaders(request, source, target, upgrade) {
  const headers = cleanHeaders(request.headers);
  for (const name of Object.keys(headers)) {
    if (name === 'forwarded' || name.startsWith('x-forwarded-')) delete headers[name];
  }
  headers.host = target.host;
  headers['accept-encoding'] = 'identity';
  if (!upgrade && !headers['content-length'] && request.headers['transfer-encoding']?.toLowerCase() === 'chunked') {
    headers['transfer-encoding'] = 'chunked';
  }
  if (headers.origin === source) headers.origin = target.origin;
  if (typeof headers.referer === 'string') {
    const referer = URL.parse(headers.referer);
    if (referer?.origin === source) headers.referer = target.origin + referer.pathname + referer.search + referer.hash;
  }
  if (upgrade) {
    headers.connection = 'Upgrade';
    headers.upgrade = 'websocket';
  }
  return headers;
}

function normalizedPath(pathname) {
  try {
    if (/%(?:2f|5c|25)|[\\;\x00-\x1f\x7f]/i.test(pathname)) return null;
    const decoded = decodeURIComponent(pathname);
    if (/[\\;\x00-\x1f\x7f?#]/.test(decoded) || decoded.includes('//')) return null;
    return new URL('http://localhost' + decoded).pathname;
  } catch {
    return null;
  }
}

function allows(request, service, path) {
  if (safeMethods.includes(request.method)) return true;
  if (service.writes?.mode !== 'allow' || request.headers.origin !== service.proxyOrigin) return false;
  if (!path) return false;
  if (!service.writes.allow) return true;
  return service.writes.allow.some(rule => {
    if (rule.method !== request.method || !rule.path) return false;
    const allowed = normalizedPath(rule.path);
    if (!allowed) return false;
    return path === allowed || (rule.match === 'prefix' && path.startsWith(allowed.endsWith('/') ? allowed : allowed + '/'));
  });
}

function policies(header) {
  return (Array.isArray(header) ? header : [header ?? '']).flatMap(value => value.split(','))
    .map(value => value.split(';').map(item => item.trim()).filter(Boolean)).filter(value => value.length);
}

const directive = value => value.split(/\s+/, 1)[0].toLowerCase();

function responseHeaders(response, target, path, service, policy) {
  const headers = cleanHeaders(response.headers);
  const removeFrame = policy?.stripFrameHeaders !== false;
  if (removeFrame) delete headers['x-frame-options'];
  for (const name of ['content-security-policy', 'content-security-policy-report-only']) {
    if (!headers[name]) continue;
    const next = policies(headers[name]).map(items => items.filter(item =>
      !(removeFrame && directive(item) === 'frame-ancestors') &&
      !(policy?.stripCspSandbox === true && directive(item) === 'sandbox')))
      .filter(items => items.length).map(items => items.join('; '));
    if (next.length) headers[name] = next.join(', ');
    else delete headers[name];
  }
  if (service.originAgentCluster !== false) headers['origin-agent-cluster'] = '?1';
  else delete headers['origin-agent-cluster'];
  if (headers.location) {
    const location = URL.parse(headers.location, target.origin + path);
    if (location && !location.username && !location.password &&
        [target.origin, ...(service.aliases ?? [])].includes(location.origin)) {
      headers.location = service.proxyOrigin + location.pathname + location.search + location.hash;
    }
  }
  if (headers['set-cookie']) headers['set-cookie'] = headers['set-cookie'].map(cookie =>
    cookie.replace(/;\s*domain\s*=[^;]*/gi, ''));
  return headers;
}

const escapeAttribute = value => value.replace(/[&"'<>]/g, char =>
  ({ '&': '&amp;', '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;' })[char]);

function injectBridge(html, csp, canvasOrigin, loadFailed) {
  const scriptPolicies = policies(csp).map(items =>
    ['script-src-elem', 'script-src', 'default-src'].map(name => items.find(item => directive(item) === name)).find(Boolean))
    .filter(Boolean);
  const fromCsp = scriptPolicies.flatMap(item => [...item.matchAll(/(?:^|\s)'nonce-([a-zA-Z0-9+/_-]+=*)'(?=\s|$)/g)]
    .map(match => match[1]));
  const fromHtml = /<script\b(?:[^>"']|"[^"]*"|'[^']*')*?\snonce\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(html);
  const nonce = fromCsp.find(value => scriptPolicies.every(item => {
    const sources = item.split(/\s+/);
    return !sources.some(source => source.startsWith("'nonce-")) || sources.includes("'nonce-" + value + "'");
  })) ?? fromCsp[0] ?? (fromHtml?.[1] || fromHtml?.[2] || fromHtml?.[3]);
  const script = '<script src="' + bridgePath + '" data-miyoo-canvas-origin="' + escapeAttribute(canvasOrigin) + '"' +
    (loadFailed ? ' data-miyoo-load-failed="true"' : '') + (nonce ? ' nonce="' + escapeAttribute(nonce) + '"' : '') + '></script>';
  const tags = /<!--[\s\S]*?-->|<\/?[a-z][\w:-]*(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  for (const tag of html.matchAll(tags)) {
    if (/^<head(?=[\s/>])/i.test(tag[0])) {
      const index = tag.index + tag[0].length;
      return html.slice(0, index) + script + html.slice(index);
    }
    if (!/^<(?:!--|html(?=[\s/>]))/i.test(tag[0])) break;
  }
  return script + html;
}

// 即使本机解析配置变化，也只把 localhost 连接到允许的回环地址。
function lookupLoopback(hostname, options, callback) {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    const local = addresses.filter(({ address }) => address === '127.0.0.1' || address === '::1');
    if (!local.length) return callback(new Error('上游主机未解析到回环地址'));
    if (options.all) callback(null, local);
    else callback(null, local[0].address, local[0].family);
  });
}

function upstreamRequest(request, target, service, path = request.url, upgrade = false) {
  const transport = target.protocol === 'https:' ? https : http;
  return transport.request(target, {
    path, method: request.method, lookup: lookupLoopback,
    headers: upstreamHeaders(request, service.proxyOrigin, target, upgrade),
  });
}

function targetFor(service) {
  return service?.proxyOrigin && loopbackOrigin(service.origin);
}

function requestPath(url) {
  return url?.startsWith('/') && !url.startsWith('//') && !/[\\#]/.test(url) ? url.split('?')[0] : null;
}

export function proxyRequest(request, response, service, runtime) {
  if (response.destroyed) return;
  const target = targetFor(service);
  if (!target) return response.writeHead(421).end('Host 不匹配');
  const pathname = requestPath(request.url);
  if (!pathname) return response.writeHead(400).end('代理路径无效');
  if (pathname === bridgePath) {
    if (!['GET', 'HEAD'].includes(request.method)) return response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return response.writeHead(200, {
      'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    }).end(request.method === 'HEAD' ? undefined : bridgeScript);
  }
  const readOnly = safeMethods.includes(request.method);
  const path = readOnly ? pathname : normalizedPath(pathname);
  if (!allows(request, service, path)) return response.writeHead(405, { Allow: safeMethods.join(', ') }).end();
  const upstreamPath = path + request.url.slice(pathname.length);

  const fail = () => {
    if (response.destroyed) return;
    if (response.headersSent) response.destroy();
    else if (request.headers['sec-fetch-dest'] === 'iframe') {
      response.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(injectBridge('<!doctype html><html><head></head><body>上游连接失败</body></html>', null, runtime.canvasOrigin, true));
    } else response.writeHead(502).end('上游连接失败');
  };
  const upstream = upstreamRequest(request, target, service, upstreamPath);
  upstream.on('error', fail);
  upstream.on('upgrade', (_response, socket) => { socket.destroy(); fail(); });
  response.on('close', () => upstream.destroy());
  request.on('error', () => upstream.destroy());
  upstream.on('response', async result => {
    try {
      const status = result.statusCode;
      const headers = responseHeaders(result, target, upstreamPath, service, runtime.policy);
      if (request.method !== 'HEAD' && status !== 206 && ![204, 205, 304].includes(status) &&
          /^text\/html(?:\s*;|$)/i.test(headers['content-type'] ?? '') &&
          (!headers['content-encoding'] || headers['content-encoding'].toLowerCase() === 'identity')) {
        const chunks = [];
        for await (const chunk of result) chunks.push(chunk);
        const html = Buffer.concat(chunks).toString('utf8');
        const body = injectBridge(html, headers['content-security-policy'], runtime.canvasOrigin, status >= 400);
        headers['content-type'] = 'text/html; charset=utf-8';
        headers['content-length'] = Buffer.byteLength(body);
        for (const header of ['etag', 'last-modified', 'content-md5', 'digest', 'accept-ranges']) delete headers[header];
        response.writeHead(status, headers).end(body);
      } else {
        response.writeHead(status, headers);
        response.flushHeaders();
        await pipeline(result, response);
      }
    } catch {
      fail();
    }
  });
  request.pipe(upstream);
}

export function proxyUpgrade(request, client, head, service, policy) {
  const target = targetFor(service);
  const pathname = requestPath(request.url);
  if (!target || !pathname || pathname === bridgePath || request.method !== 'GET' ||
      request.headers.upgrade?.toLowerCase() !== 'websocket' || client.destroyed) return client.destroy();

  const upstream = upstreamRequest(request, target, service, request.url, true);
  let peer;
  const close = () => { upstream.destroy(); peer?.destroy(); client.destroy(); };
  client.on('error', close);
  client.on('end', close);
  client.on('close', close);
  upstream.on('error', close);
  upstream.on('response', response => {
    response.destroy();
    client.end('HTTP/1.1 ' + response.statusCode + ' Upgrade Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  upstream.on('upgrade', (response, socket, buffered) => {
    peer = socket;
    socket.on('error', close);
    socket.on('end', close);
    socket.on('close', close);
    const headers = responseHeaders(response, target, request.url, service, policy);
    const lines = Object.entries({ ...headers, connection: 'Upgrade', upgrade: 'websocket' })
      .flatMap(([name, value]) => [value].flat().map(item => name + ': ' + item));
    client.write(['HTTP/1.1 101 Switching Protocols', ...lines, '', ''].join('\r\n'));
    if (buffered.length) client.write(buffered);
    if (head.length) socket.write(head);
    client.pipe(socket).pipe(client);
  });
  upstream.end();
}
