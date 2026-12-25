import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { containerMatchesContext, resolveContainerClientType } from '@miyoo/schema/container';
import { startFrameLoader } from './frame-loader.mjs';

export const bridgePath = '/__miyoo/bridge.js';
export const bindPath = '/__miyoo/frame.js';
export const bindScript = '(' + startFrameLoader.toString() + ')();';

const STATIC_SCRIPT_CACHE_CONTROL = 'public, max-age=0, must-revalidate';
const deferredTools = `(() => {
  const entry = document.currentScript;
  document.addEventListener('DOMContentLoaded', () => {
    import('${bridgePath}?tools').then(module => module.default(entry)).catch(() => {});
  }, { once: true });
})();`;

function loadBridgeScript() {
  for (const rel of ['./bridge.js', '../dist/bridge.js', '../bridge.js']) {
    try {
      return readFileSync(new URL(rel, import.meta.url), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('找不到 bridge.js');
}

const scriptEtag = body => '"' + createHash('sha256').update(body).digest('hex').slice(0, 16) + '"';
const bridgeScript = loadBridgeScript();
const toolsBridgeScript = 'export default function connect(miyooDeferredEntry) {\n' + bridgeScript + '\n}';
const bridgeScriptEtag = scriptEtag(bridgeScript);
const toolsBridgeScriptEtag = scriptEtag(toolsBridgeScript);
const bindScriptEtag = scriptEtag(bindScript);

function ifNoneMatchSatisfied(header, etag) {
  if (typeof header !== 'string' || !header.trim()) return false;
  const target = etag.replace(/^W\//i, '').trim();
  for (const raw of header.split(',')) {
    const token = raw.trim();
    if (token === '*') return true;
    if (token.replace(/^W\//i, '').trim() === target) return true;
  }
  return false;
}

function sendStaticScript(request, response, body, etag, extraHeaders = null) {
  const headers = {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Cache-Control': STATIC_SCRIPT_CACHE_CONTROL,
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders ?? {}),
  };
  if (ifNoneMatchSatisfied(request.headers['if-none-match'], etag)) {
    return response.writeHead(304, headers).end();
  }
  if (request.method === 'HEAD') return response.writeHead(200, headers).end();
  return response.writeHead(200, headers).end(body);
}

export async function serveScript(request, response, pathname, service, boardContext) {
  if (!['GET', 'HEAD'].includes(request.method)) return response.writeHead(405, { Allow: 'GET, HEAD' }).end();
  const query = new URL(request.url, service.proxyOrigin).searchParams;
  if (pathname === bindPath) {
    return sendStaticScript(request, response, bindScript, bindScriptEtag);
  }
  if (query.has('tools')) {
    return sendStaticScript(request, response, toolsBridgeScript, toolsBridgeScriptEtag, {
      'cross-origin-resource-policy': 'same-origin',
    });
  }
  const nonce = query.get('frame');
  if (nonce) {
    const headers = {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (request.method === 'HEAD') return response.writeHead(200, headers).end();
    const localScript = request.headers['sec-fetch-site'] === 'same-origin' && request.headers['sec-fetch-dest'] === 'script';
    let setup = '';
    if (localScript) {
      headers['cross-origin-resource-policy'] = 'same-origin';
      const id = await boardContext.frames.take(nonce, service.proxyOrigin, response);
      if (response.destroyed) return;
      const bound = confirmedFrame(service, boardContext, id);
      if (!bound) return response.writeHead(200, headers).end(deferredTools);
      const payload = {
        miyooBoard: bound.boardId,
        miyooSafeArea: JSON.stringify(bound.safeArea),
        miyooPc: String(bound.isPc),
        miyooSafeAreaRewrite: String(bound.rewriteEnabled),
        miyooContainer: JSON.stringify(bound.container),
        miyooStack: String(bound.stack === true),
        ...(bound.surfaceKind === 'miniapp' ? { miyooSurface: 'miniapp' } : {}),
        ...(bound.capsuleSafeArea?.enabled ? { miyooCapsule: JSON.stringify(bound.capsuleSafeArea) } : {}),
      };
      setup = 'Object.assign(document.currentScript.dataset,' + JSON.stringify(payload) + ');\n';
    }
    return response.writeHead(200, headers).end(setup + bridgeScript);
  }
  return sendStaticScript(request, response, bridgeScript, bridgeScriptEtag);
}

export function policies(header) {
  return (Array.isArray(header) ? header : [header ?? '']).flatMap(value => value.split(','))
    .map(value => value.split(';').map(item => item.trim()).filter(Boolean)).filter(value => value.length);
}

export const directive = value => value.split(/\s+/, 1)[0].toLowerCase();

export const escapeAttribute = value => value.replace(/[&"'<>]/g, char =>
  ({ '&': '&amp;', '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;' })[char]);

export function cspNonce(csp, directiveNames) {
  const matched = policies(csp).map(items =>
    directiveNames.map(name => items.find(item => directive(item) === name)).find(Boolean))
    .filter(Boolean);
  const nonces = matched.flatMap(item => [...item.matchAll(/(?:^|\s)'nonce-([a-zA-Z0-9+/_-]+=*)'(?=\s|$)/g)]
    .map(match => match[1]));
  const nonce = nonces.find(value => matched.every(item => {
    const sources = item.split(/\s+/);
    return !sources.some(source => source.startsWith("'nonce-")) || sources.includes("'nonce-" + value + "'");
  })) ?? nonces[0];
  const inlineAllowed = matched.every(item => {
    const sources = item.split(/\s+/);
    if (nonce && sources.includes("'nonce-" + nonce + "'")) return true;
    return sources.includes("'unsafe-inline'") && !sources.some(source =>
      source.startsWith("'nonce-") || source.startsWith("'sha") || source === "'strict-dynamic'");
  });
  return { nonce, inlineAllowed };
}

export function viewportWithCover(html) {
  let updated = false;
  const result = html.replace(/<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, tag => {
    if (!/\bname\s*=\s*(?:"viewport"|'viewport'|viewport\b)/i.test(tag)) return tag;
    updated = true;
    if (/\bcontent\s*=\s*("([^"]*)"|'([^']*)')/i.test(tag)) {
      return tag.replace(/\bcontent\s*=\s*("([^"]*)"|'([^']*)')/i, (_, _q, dq, sq) => {
        const quote = dq !== undefined ? '"' : "'";
        const content = dq !== undefined ? dq : sq;
        const next = /\bviewport-fit\s*=/i.test(content)
          ? content.replace(/\bviewport-fit\s*=\s*[^\s,;]+/gi, 'viewport-fit=cover')
          : (content.trim() ? content.trim() + ', viewport-fit=cover' : 'viewport-fit=cover');
        return 'content=' + quote + next + quote;
      });
    }
    return tag.replace(/\/?>$/, ' content="width=device-width, initial-scale=1, viewport-fit=cover"$&');
  });
  return { html: result, updated };
}

// 容器适配器：把画板模拟成真实 App 容器。服务配置声明做法，画板 context 里的 clientType / version 提供取值。
export function containerPayload(service, context, isPc, device = null) {
  const config = service?.container;
  if (isPc || !containerMatchesContext(config, context)) return null;
  const vars = { ...(config.defaults && typeof config.defaults === 'object' ? config.defaults : {}) };
  for (const key of ['clientType', 'version']) {
    if (typeof context?.[key] === 'string' && context[key]) vars[key] = context[key];
  }
  const resolvedClientType = resolveContainerClientType(config, context, device);
  if (resolvedClientType) vars.clientType = resolvedClientType;
  return {
    kind: config.kind === 'app' ? 'app' : 'browser',
    ...(typeof config.userAgentAppend === 'string' && config.userAgentAppend && { userAgentAppend: config.userAgentAppend }),
    ...(config.fullscreen && typeof config.fullscreen === 'object' && { fullscreen: config.fullscreen }),
    ...(config.presentation && typeof config.presentation === 'object' && { presentation: config.presentation }),
    ...(config.query && { query: config.query }),
    ...(config.storage && { storage: config.storage }),
    ...(config.bridge && { bridge: config.bridge }),
    vars,
  };
}

function capsuleCssVars(capsule) {
  if (!capsule?.enabled) return '';
  const w = Number.isFinite(capsule.width) ? capsule.width : 87;
  const h = Number.isFinite(capsule.height) ? capsule.height : 32;
  const top = Number.isFinite(capsule.top) ? capsule.top : 48;
  const right = Number.isFinite(capsule.right) ? capsule.right : 7;
  return `--miyoo-capsule-width:${w}px;--miyoo-capsule-height:${h}px;--miyoo-capsule-top:${top}px;--miyoo-capsule-right:${right}px;`;
}

export function injectBridge(html, csp, canvasOrigin, loadFailed, options = {}) {
  const { safeArea, isPc = false, rewriteEnabled = true, themeParam = '', frame = null, phishingMode = null, loadError = null, surfaceKind = null, capsuleSafeArea = null } = options;
  const scriptPolicies = [csp, options.reportOnly].filter(Boolean).flat();
  const { nonce, inlineAllowed } = cspNonce(scriptPolicies, ['script-src-elem', 'script-src', 'default-src']);
  const fromHtml = /<script\b(?:[^>"']|"[^"]*"|'[^']*')*?\snonce\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(html);
  const scriptNonce = nonce ?? (fromHtml?.[1] || fromHtml?.[2] || fromHtml?.[3]);
  const { nonce: styleNonce, inlineAllowed: styleInlineAllowed } = cspNonce(csp, ['style-src-elem', 'style-src', 'default-src']);
  const themeParamAttr = themeParam ? ' data-miyoo-theme-param="' + escapeAttribute(themeParam) + '"' : '';
  const loadErrorAttr = loadError ? ' data-miyoo-load-error="' + escapeAttribute(JSON.stringify(loadError)) + '"' : '';
  const styleNonceAttr = styleNonce ? ' data-miyoo-style-nonce="' + escapeAttribute(styleNonce) + '"' : '';
  const trusted = policies(scriptPolicies).some(items => items.some(item => directive(item) === 'require-trusted-types-for'));
  const common = ' data-miyoo-canvas-origin="' + escapeAttribute(canvasOrigin) + '"' +
    (trusted ? ' data-miyoo-trusted-types="true"' : '');
  const nonceAttr = scriptNonce ? ' nonce="' + escapeAttribute(scriptNonce) + '"' : '';
  const prelude = frame ? '<script' + (inlineAllowed ? '' : ' src="' + bindPath + '"') +
    common + ' data-miyoo-frame="' + frame.nonce + '" data-miyoo-release="' + frame.release + '"' +
    (loadFailed ? ' data-miyoo-load-failed="true"' : '') + nonceAttr + '>' + (inlineAllowed ? bindScript : '') + '</script>' : '';
  function bridgeTag(bound) {
    const pc = bound?.isPc ?? isPc;
    const area = bound?.safeArea ?? (frame ? null : safeArea);
    const rewrite = bound?.rewriteEnabled ?? rewriteEnabled;
    const src = frame && !inlineAllowed ? bridgePath + '?frame=' + frame.nonce : bridgePath;
    const toolsOnly = frame && inlineAllowed && !bound;
    const effectiveSurface = bound?.surfaceKind ?? surfaceKind;
    const effectiveCapsule = bound?.capsuleSafeArea ?? capsuleSafeArea;
    return '<script src="' + src + '"' + common +
      (toolsOnly ? ' async fetchpriority="low"' : '') +
      (!pc && area ? ' data-miyoo-safe-area="' + escapeAttribute(JSON.stringify(area)) + '"' : '') +
      (pc ? ' data-miyoo-pc="true"' : '') +
      (rewrite ? '' : ' data-miyoo-safe-area-rewrite="false"') +
      (bound ? ' data-miyoo-board="' + escapeAttribute(bound.boardId) + '"' : '') +
      (bound?.container ? ' data-miyoo-container="' + escapeAttribute(JSON.stringify(bound.container)) + '"' : '') +
      (bound?.stack ? ' data-miyoo-stack="true"' : '') +
      (effectiveSurface === 'miniapp' ? ' data-miyoo-surface="miniapp"' : '') +
      (!pc && effectiveCapsule?.enabled ? ' data-miyoo-capsule="' + escapeAttribute(JSON.stringify(effectiveCapsule)) + '"' : '') +
      themeParamAttr + styleNonceAttr + (['scenario-only', 'visitor-login', 'none'].includes(phishingMode) ? ' data-miyoo-phishing-mode="' + phishingMode + '"' : '') +
      (loadFailed ? ' data-miyoo-load-failed="true"' + loadErrorAttr : '') + nonceAttr + '></script>';
  }

  // 省略 head 时也要让浏览器先解析原来的 doctype 和 html，避免进入怪异模式。
  let index = 0;
  const tags = /<!--[\s\S]*?-->|<!doctype\b[^>]*>|<\/?[a-z][\w:-]*(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  for (const tag of html.matchAll(tags)) {
    if (html.slice(index, tag.index).trim() || !/^<(?:!--|!doctype\b|(?:html|head)(?=[\s/>]))/i.test(tag[0])) break;
    index = tag.index + tag[0].length;
    if (/^<head(?=[\s/>])/i.test(tag[0])) break;
  }
  const prefix = html.slice(0, index) + prelude;
  let rest = html.slice(index);
  if (!isPc) {
    const vp = viewportWithCover(rest);
    rest = vp.html;
    const headExtras = [];
    if (!vp.updated) headExtras.push('<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">');
    if (!frame && (safeArea || capsuleSafeArea?.enabled) && styleInlineAllowed) {
      const safeVars = safeArea
        ? `--miyoo-safe-top:${safeArea.top}px;--miyoo-safe-right:${safeArea.right}px;--miyoo-safe-bottom:${safeArea.bottom}px;--miyoo-safe-left:${safeArea.left}px;`
        : '';
      const capVars = capsuleCssVars(capsuleSafeArea);
      const vars = `:root{${safeVars}${capVars}}`;
      headExtras.push('<style id="miyoo-safe-style"' + (styleNonce ? ' nonce="' + escapeAttribute(styleNonce) + '"' : '') + '>' + vars + '</style>');
    }
    if (headExtras.length) {
      const closeHead = /<\/head\s*>/i.exec(rest);
      if (closeHead) {
        rest = rest.slice(0, closeHead.index) + headExtras.join('') + rest.slice(closeHead.index);
      }
    }
  }
  // 只允许外部脚本时先交付整个文档，由桥脚本请求等待确认，避免 HTML 占满同源连接。
  if (!frame || !inlineAllowed) return prefix + bridgeTag() + rest;
  return {
    prefix,
    finish: bound => {
      const capVars = !isPc && styleInlineAllowed ? capsuleCssVars(bound?.capsuleSafeArea ?? capsuleSafeArea) : '';
      const capStyle = capVars
        ? '<style id="miyoo-capsule-style"' + (styleNonce ? ' nonce="' + escapeAttribute(styleNonce) + '"' : '') + '>:root{' + capVars + '}</style>'
        : '';
      return bridgeTag(bound) + capStyle + rest;
    },
  };
}

export function confirmedFrame(service, boardContext, id) {
  const frame = id && boardContext.resolveFrame(id);
  return id && frame?.boardId === id ? {
    ...frame,
    rewriteEnabled: service.safeAreaRewrite !== false && !frame.isPc,
    container: containerPayload(service, frame.context, frame.isPc, frame.device),
    stack: !frame.isPc && frame.stack === true,
  } : null;
}

// 同一个 HTTP 响应分两段。先发引导，确认后再发静态桥和业务原文。
// 浏览器按正常顺序解析标签，不调用 Trusted Types 保护的 HTML 或脚本 URL 写入接口。
export async function finishFrame(response, service, boardContext, nonce, body) {
  const pending = boardContext.frames.take(nonce, service.proxyOrigin, response);
  response.write(body.prefix);
  const id = await pending;
  if (response.destroyed) return;
  response.end(body.finish(confirmedFrame(service, boardContext, id)));
}
