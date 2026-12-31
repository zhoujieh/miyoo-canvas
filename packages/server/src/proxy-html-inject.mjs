// @ts-check
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  compileSafeAreaAdaptCss,
  containerMatchesContext,
  isAppFullscreenActive,
  normalizeSafeAreaMode,
  resolveContainerClientType,
  resolveDeclaredSafeAreaMode,
  resolveEffectiveSafeAreaMode,
} from '@miyoo/schema/container';
import { startFrameLoader } from './frame-loader.mjs';

const ZERO_SAFE_AREA = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });

export const bridgePath = '/__miyoo/bridge.js';
export const bindPath = '/__miyoo/frame.js';
export const bindScript = '(' + startFrameLoader.toString() + ')();';

const STATIC_SCRIPT_CACHE_CONTROL = 'public, max-age=0, must-revalidate';
const deferredTools = `(() => {
  const entry = document.currentScript;
  document.addEventListener('DOMContentLoaded', () => {
    import('${bridgePath}?tools').then(module => module.default(entry)).catch(err => {
      if (err) console.debug('[miyoo] tools bridge skipped', err);
    });
  }, { once: true });
})();`;

function loadBridgeScript() {
  for (const rel of ['./bridge.js', '../dist/bridge.js', '../bridge.js']) {
    try {
      return readFileSync(new URL(rel, import.meta.url), 'utf8');
    } catch (error) {
      if (/** @type {any} */ (error).code !== 'ENOENT') throw error;
    }
  }
  throw new Error('找不到 bridge.js');
}

/** @param {string} body */
const scriptEtag = body => '"' + createHash('sha256').update(body).digest('hex').slice(0, 16) + '"';
const bridgeScript = loadBridgeScript();
const toolsBridgeScript = 'export default function connect(miyooDeferredEntry) {\n' + bridgeScript + '\n}';
const bridgeScriptEtag = scriptEtag(bridgeScript);
const toolsBridgeScriptEtag = scriptEtag(toolsBridgeScript);
const bindScriptEtag = scriptEtag(bindScript);

/** @param {unknown} header @param {string} etag */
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

/**
 * @param {any} request
 * @param {any} response
 * @param {string} body
 * @param {string} etag
 * @param {Record<string, any> | null} [extraHeaders]
 */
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

/**
 * @param {any} request
 * @param {any} response
 * @param {string} pathname
 * @param {any} service
 * @param {any} boardContext
 */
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
    /** @type {Record<string, string>} */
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
      const pageViewportFit = boardContext.frames.peekViewportFit?.(nonce, service.proxyOrigin) ?? 'auto';
      const taken = typeof boardContext.frames.takeWithMeta === 'function'
        ? await boardContext.frames.takeWithMeta(nonce, service.proxyOrigin, response)
        : { boardId: await boardContext.frames.take(nonce, service.proxyOrigin, response), override: null };
      if (response.destroyed) return;
      const bound = confirmedFrame(service, boardContext, taken?.boardId ?? null, taken?.override ?? null);
      if (!bound) return response.writeHead(200, headers).end(deferredTools);
      const isFullscreen = isAppFullscreenActive(bound.container, bound.context);
      const externalMode = bound.isPc
        ? null
        : resolveEffectiveSafeAreaMode({
          boardMode: bound.context?.safeAreaMode,
          serviceMode: bound.serviceSafeAreaMode,
          pageViewportFit,
          isAppFullscreen: isFullscreen,
          isPc: bound.isPc,
          surfaceKind: bound.surfaceKind ?? 'web',
        });
      const externalSafeArea = externalMode === 'inset' ? { ...ZERO_SAFE_AREA } : bound.safeArea;
      const externalSafeAreaAdaptCss = (!bound.isPc && (bound.surfaceKind ?? 'web') === 'web' && externalMode === 'cover')
        ? compileSafeAreaAdaptCss(bound.context?.safeAreaAdapt)
        : '';
      const payload = {
        miyooBoard: bound.boardId,
        miyooSafeArea: JSON.stringify(externalSafeArea),
        miyooPc: String(bound.isPc),
        miyooSafeAreaRewrite: String(bound.rewriteEnabled),
        miyooContainer: JSON.stringify(bound.container),
        miyooStack: String(bound.stack === true),
        ...(externalMode ? { miyooSafeAreaMode: externalMode } : {}),
        ...(externalSafeAreaAdaptCss ? { miyooSafeAreaAdapt: externalSafeAreaAdaptCss } : {}),
        ...(!bound.isPc ? { miyooViewportFit: pageViewportFit } : {}),
        ...(bound.surfaceKind === 'miniapp' ? { miyooSurface: 'miniapp' } : {}),
        ...(bound.capsuleSafeArea?.enabled ? { miyooCapsule: JSON.stringify(bound.capsuleSafeArea) } : {}),
      };
      setup = 'Object.assign(document.currentScript.dataset,' + JSON.stringify(payload) + ');\n';
    }
    return response.writeHead(200, headers).end(setup + bridgeScript);
  }
  return sendStaticScript(request, response, bridgeScript, bridgeScriptEtag);
}

/** @param {any} header @returns {string[][]} */
export function policies(header) {
  return (Array.isArray(header) ? header : [header ?? '']).flatMap(value => String(value).split(','))
    .map(value => value.split(';').map(item => item.trim()).filter(Boolean)).filter(value => value.length);
}

/** @param {string} value */
export const directive = value => value.split(/\s+/, 1)[0].toLowerCase();

/** @type {Record<string, string>} */
const HTML_ATTR_ESCAPES = { '&': '&amp;', '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;' };
/** @param {string} value */
export const escapeAttribute = value => value.replace(/[&"'<>]/g, char => HTML_ATTR_ESCAPES[char] ?? char);

/** @param {any} csp @param {string[]} directiveNames */
export function cspNonce(csp, directiveNames) {
  const matched = policies(csp).map(items =>
    directiveNames.map(name => items.find(item => directive(item) === name)).find(Boolean))
    .filter(item => typeof item === 'string');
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

/** @param {string} html */
export function detectViewportFitFromHtml(html) {
  if (typeof html !== 'string' || !html) return 'auto';
  const pattern = /<!--[\s\S]*?-->|<script\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/script\s*>|<style\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/style\s*>|<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  let detected = 'auto';
  for (const match of html.matchAll(pattern)) {
    const tag = match[0];
    if (!/^<meta\b/i.test(tag)) continue;
    if (!/\bname\s*=\s*(?:"viewport"|'viewport'|viewport\b)/i.test(tag)) continue;
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const content = contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3] ?? '';
    const fitMatch = /\bviewport-fit\s*=\s*([^\s,;]+)/i.exec(content);
    if (fitMatch) {
      const value = fitMatch[1].trim().toLowerCase();
      detected = (value === 'cover' || value === 'contain' || value === 'auto') ? value : 'auto';
    }
  }
  return detected;
}

/**
 * 提取 App 容器服务声明的查询参数与本地存储键，供桥脚本隔离 App 画板与同源 H5/平板/PC 浏览器视图，
 * 防止主画布 App 画板写入的 `client_type`/`version` 等 localStorage 键反向污染非 App 视图。
 * @param {any} service
 * @returns {string[]}
 */
export function appContainerStorageIsolationKeys(service) {
  const config = service?.container;
  if (!config || typeof config !== 'object' || Array.isArray(config) || config.kind !== 'app') return [];
  /** @type {Set<string>} */
  const keys = new Set();
  if (config.storage && typeof config.storage === 'object' && !Array.isArray(config.storage)) {
    for (const key of Object.keys(config.storage)) if (key) keys.add(key);
  }
  if (config.query && typeof config.query === 'object' && !Array.isArray(config.query)) {
    for (const key of Object.keys(config.query)) if (key) keys.add(key);
  }
  if (typeof config.fullscreen?.param === 'string' && config.fullscreen.param) keys.add(config.fullscreen.param);
  if (typeof config.presentation?.param === 'string' && config.presentation.param) keys.add(config.presentation.param);
  return [...keys];
}

/**
 * 容器适配器：把画板模拟成真实 App 容器。服务配置声明做法，画板 context 里的 clientType / version 提供取值。
 * @param {any} service
 * @param {any} context
 * @param {boolean} isPc
 * @param {any} [device]
 */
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

/** @param {any} capsule */
function capsuleCssVars(capsule) {
  if (!capsule?.enabled) return '';
  const w = Number.isFinite(capsule.width) ? capsule.width : 87;
  const h = Number.isFinite(capsule.height) ? capsule.height : 32;
  const top = Number.isFinite(capsule.top) ? capsule.top : 48;
  const right = Number.isFinite(capsule.right) ? capsule.right : 7;
  return `--miyoo-capsule-width:${w}px;--miyoo-capsule-height:${h}px;--miyoo-capsule-top:${top}px;--miyoo-capsule-right:${right}px;`;
}

/** @param {unknown} html */
function isWxaRunnerHostHtml(html) {
  return typeof html === 'string' && html.includes('id="wxa-root"') && html.includes('/__wxa__/runtime/host.js');
}

/** @param {any} safeArea */
function wxaFramelessCss(safeArea) {
  const safeTop = Number.isFinite(safeArea?.top) ? `${safeArea.top}px` : '0px';
  const safeBottom = Number.isFinite(safeArea?.bottom) ? `${safeArea.bottom}px` : '0px';
  return [
    'html,body,#wxa-root{margin:0!important;padding:0!important;width:100%!important;height:100%!important;overflow:hidden!important;background:#fff!important}',
    '.wxa-stage{min-height:100%!important;height:100%!important;width:100%!important;padding:0!important;gap:0!important;display:block!important;background:transparent!important}',
    '.wxa-device-slot{width:100%!important;height:100%!important;transform:none!important}',
    `.wxa-device{display:flex!important;flex-direction:column!important;position:relative!important;inset:0!important;width:100%!important;height:100%!important;border-radius:0!important;box-shadow:none!important;transform:none!important;--wxa-safe-bottom:${safeBottom}!important}`,
    `.wxa-statusbar{height:${safeTop}!important;padding:0!important}`,
    '.wxa-pages{flex:1 1 auto!important;min-height:0!important;width:100%!important;height:100%!important;position:relative!important}',
    '.wxa-pages>iframe{width:100%!important;height:100%!important;border:0!important}',
    '.wxa-statusbar-time,.wxa-statusbar-icons,.wxa-capsule,.wxa-notch,.wxa-home-indicator,.wxa-toolbar{display:none!important}',
  ].join('');
}

/** @param {any} area @param {string | undefined} styleNonce */
function safeAreaStyleTag(area, styleNonce) {
  if (!area) return '';
  const safeVars = `--miyoo-safe-top:${area.top}px;--miyoo-safe-right:${area.right}px;--miyoo-safe-bottom:${area.bottom}px;--miyoo-safe-left:${area.left}px;`;
  return '<style id="miyoo-safe-style"' + (styleNonce ? ' nonce="' + escapeAttribute(styleNonce) + '"' : '') + '>:root{' + safeVars + '}</style>';
}

/** @param {string} css @param {string | undefined} styleNonce */
function safeAreaAdaptStyleTag(css, styleNonce) {
  if (!css) return '';
  return '<style id="miyoo-safe-area-adapt"' + (styleNonce ? ' nonce="' + escapeAttribute(styleNonce) + '"' : '') + '>' + css + '</style>';
}

/** @param {any} capsule @param {string | undefined} styleNonce */
function capsuleStyleTag(capsule, styleNonce) {
  const capVars = capsuleCssVars(capsule);
  if (!capVars) return '';
  return '<style id="miyoo-capsule-style"' + (styleNonce ? ' nonce="' + escapeAttribute(styleNonce) + '"' : '') + '>:root{' + capVars + '}</style>';
}

/** @param {any} bound @param {any} frame @param {string[] | null} fallbackKeys */
function formatStorageIsolateAttr(bound, frame, fallbackKeys) {
  const keys = bound ? bound.storageIsolateKeys : (!frame ? fallbackKeys : null);
  return Array.isArray(keys) && keys.length
    ? ' data-miyoo-storage-isolate="' + escapeAttribute(JSON.stringify(keys)) + '"'
    : '';
}

/**
 * @param {string} html
 * @param {any} csp
 * @param {string} canvasOrigin
 * @param {boolean} loadFailed
 * @param {Record<string, any>} [options]
 * @returns {any}
 */
export function injectBridge(html, csp, canvasOrigin, loadFailed, options = {}) {
  const {
    safeArea, safeAreaMode = undefined, safeAreaAdapt = undefined, serviceSafeAreaMode = undefined,
    container = null, isPc = false, rewriteEnabled = true, themeParam = '', frame = null,
    phishingMode = null, loadError = null, surfaceKind = null,
    capsuleSafeArea = null, scriptNonce: explicitScriptNonce = null, storageIsolateKeys = null,
  } = options;
  const pageViewportFit = detectViewportFitFromHtml(html);
  const scriptPolicies = [csp, options.reportOnly].filter(Boolean).flat();
  const { nonce, inlineAllowed } = cspNonce(scriptPolicies, ['script-src-elem', 'script-src', 'default-src']);
  const fromHtml = /<script\b(?:[^>"']|"[^"]*"|'[^']*')*?\snonce\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(html);
  const scriptNonce = (typeof explicitScriptNonce === 'string' && explicitScriptNonce) || nonce || (fromHtml?.[1] || fromHtml?.[2] || fromHtml?.[3]);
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
  /** @param {any} bound */
  function resolveRenderPlan(bound) {
    const pc = bound?.isPc ?? isPc;
    const effectiveSurface = bound?.surfaceKind ?? surfaceKind ?? 'web';
    const effectiveContainer = bound ? (bound.container ?? null) : container;
    const boardMode = bound ? bound.context?.safeAreaMode : safeAreaMode;
    const svcMode = bound?.serviceSafeAreaMode ?? serviceSafeAreaMode;
    const declaredMode = resolveDeclaredSafeAreaMode({ boardMode, serviceMode: svcMode });
    const isFullscreen = isAppFullscreenActive(effectiveContainer, bound?.context ?? null);
    const effectiveMode = resolveEffectiveSafeAreaMode({
      boardMode,
      serviceMode: svcMode,
      pageViewportFit,
      isAppFullscreen: isFullscreen,
      isPc: pc,
      surfaceKind: effectiveSurface,
    });
    const rawArea = bound?.safeArea ?? (frame ? null : safeArea);
    const effectiveArea = !pc && rawArea
      ? (effectiveMode === 'inset' ? { ...ZERO_SAFE_AREA } : rawArea)
      : null;
    const effectiveCapsule = bound?.capsuleSafeArea ?? capsuleSafeArea;
    const rawSafeAreaAdapt = bound ? bound.context?.safeAreaAdapt : safeAreaAdapt;
    const effectiveSafeAreaAdaptCss = (!pc && effectiveSurface === 'web' && effectiveMode === 'cover')
      ? compileSafeAreaAdaptCss(rawSafeAreaAdapt)
      : '';
    return {
      pc,
      effectiveSurface,
      effectiveContainer,
      declaredMode,
      effectiveMode,
      effectiveArea,
      effectiveCapsule,
      effectiveSafeAreaAdaptCss,
    };
  }
  /** @param {any} bound @param {any} plan */
  function bridgeTag(bound, plan) {
    const { pc, effectiveSurface, effectiveMode, effectiveArea, effectiveCapsule, effectiveSafeAreaAdaptCss } = plan;
    const rewrite = bound?.rewriteEnabled ?? rewriteEnabled;
    const src = frame && !inlineAllowed ? bridgePath + '?frame=' + frame.nonce : bridgePath;
    const toolsOnly = frame && inlineAllowed && !bound;
    return '<script src="' + src + '"' + common +
      (toolsOnly ? ' async fetchpriority="low"' : '') +
      (!pc && effectiveArea ? ' data-miyoo-safe-area="' + escapeAttribute(JSON.stringify(effectiveArea)) + '"' : '') +
      (!pc && (!frame || bound) ? ' data-miyoo-safe-area-mode="' + effectiveMode + '"' : '') +
      (effectiveSafeAreaAdaptCss ? ' data-miyoo-safe-area-adapt="' + escapeAttribute(effectiveSafeAreaAdaptCss) + '"' : '') +
      (!pc ? ' data-miyoo-viewport-fit="' + pageViewportFit + '"' : '') +
      (pc ? ' data-miyoo-pc="true"' : '') +
      (rewrite ? '' : ' data-miyoo-safe-area-rewrite="false"') +
      (bound ? ' data-miyoo-board="' + escapeAttribute(bound.boardId) + '"' : '') +
      (bound?.container ? ' data-miyoo-container="' + escapeAttribute(JSON.stringify(bound.container)) + '"' : '') +
      formatStorageIsolateAttr(bound, frame, storageIsolateKeys) +
      (bound?.stack ? ' data-miyoo-stack="true"' : '') +
      (effectiveSurface === 'miniapp' ? ' data-miyoo-surface="miniapp"' : '') +
      (!pc && effectiveCapsule?.enabled ? ' data-miyoo-capsule="' + escapeAttribute(JSON.stringify(effectiveCapsule)) + '"' : '') +
      themeParamAttr + styleNonceAttr + (['scenario-only', 'visitor-login', 'none'].includes(phishingMode) ? ' data-miyoo-phishing-mode="' + phishingMode + '"' : '') +
      (loadFailed ? ' data-miyoo-load-failed="true"' + loadErrorAttr : '') + nonceAttr + '></script>';
  }

  const isWxaHost = isWxaRunnerHostHtml(html);
  // 省略 head 时也要让浏览器先解析原来的 doctype 和 html，避免进入怪异模式。
  let index = 0;
  const tags = /<!--[\s\S]*?-->|<!doctype\b[^>]*>|<\/?[a-z][\w:-]*(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  for (const tag of html.matchAll(tags)) {
    if (html.slice(index, tag.index).trim() || !/^<(?:!--|!doctype\b|(?:html|head)(?=[\s/>]))/i.test(tag[0])) break;
    index = tag.index + tag[0].length;
    if (/^<head(?=[\s/>])/i.test(tag[0])) break;
  }
  const prefix = html.slice(0, index) + prelude;
  const rest = html.slice(index);

  /** @param {any} restHtml @param {any} plan @param {{ includeSafeStyle: boolean }} opts */
  function injectHeadAssets(restHtml, plan, { includeSafeStyle }) {
    if (plan.pc) return restHtml;
    let output = restHtml;
    const headExtras = [];
    if (includeSafeStyle && styleInlineAllowed) {
      if (plan.effectiveArea) headExtras.push(safeAreaStyleTag(plan.effectiveArea, styleNonce));
      if (plan.effectiveSafeAreaAdaptCss) headExtras.push(safeAreaAdaptStyleTag(plan.effectiveSafeAreaAdaptCss, styleNonce));
      if (plan.effectiveCapsule?.enabled) headExtras.push(capsuleStyleTag(plan.effectiveCapsule, styleNonce));
      if (isWxaHost && plan.effectiveSurface === 'miniapp') {
        headExtras.push('<style id="miyoo-wxa-frameless"' + (styleNonce ? ' nonce="' + escapeAttribute(styleNonce) + '"' : '') + '>' + wxaFramelessCss(plan.effectiveArea) + '</style>');
      }
    }
    if (headExtras.length) {
      const closeHead = /<\/head\s*>/i.exec(output);
      if (closeHead) {
        output = output.slice(0, closeHead.index) + headExtras.join('') + output.slice(closeHead.index);
      }
    }
    return output;
  }

  // 只允许外部脚本时先交付整个文档，由桥脚本请求等待确认，避免 HTML 占满同源连接。
  if (!frame || !inlineAllowed) {
    const plan = resolveRenderPlan(null);
    return prefix + bridgeTag(null, plan) + injectHeadAssets(rest, plan, { includeSafeStyle: !frame });
  }
  return {
    prefix,
    /** @param {any} bound */
    finish: bound => {
      const plan = resolveRenderPlan(bound);
      return bridgeTag(bound, plan) + injectHeadAssets(rest, plan, { includeSafeStyle: Boolean(bound) });
    },
  };
}

/**
 * @param {any} service
 * @param {any} boardContext
 * @param {string | null | undefined} id
 * @param {Record<string, string> | null} [override]
 */
export function confirmedFrame(service, boardContext, id, override = null) {
  const frame = id && boardContext.resolveFrame(id, override);
  if (!id || frame?.boardId !== id) return null;
  const container = containerPayload(service, frame.context, frame.isPc, frame.device);
  const serviceSafeAreaMode = normalizeSafeAreaMode(service.safeAreaMode);
  const declaredSafeAreaMode = resolveDeclaredSafeAreaMode({
    boardMode: frame.context?.safeAreaMode,
    serviceMode: serviceSafeAreaMode,
  });
  return {
    ...frame,
    serviceSafeAreaMode,
    declaredSafeAreaMode,
    rewriteEnabled: service.safeAreaRewrite !== false && !frame.isPc,
    container,
    storageIsolateKeys: appContainerStorageIsolationKeys(service),
    stack: !frame.isPc && frame.stack === true,
  };
}

// 同一个 HTTP 响应分两段。先发引导，确认后再发静态桥和业务原文。
// 浏览器按正常顺序解析标签，不调用 Trusted Types 保护的 HTML 或脚本 URL 写入接口。
/**
 * @param {any} response
 * @param {any} service
 * @param {any} boardContext
 * @param {string} nonce
 * @param {any} body
 */
export async function finishFrame(response, service, boardContext, nonce, body) {
  const pending = typeof boardContext.frames.takeWithMeta === 'function'
    ? boardContext.frames.takeWithMeta(nonce, service.proxyOrigin, response)
    : boardContext.frames.take(nonce, service.proxyOrigin, response).then((/** @type {any} */ boardId) => ({ boardId, override: null }));
  response.write(body.prefix);
  const taken = await pending;
  if (response.destroyed) return;
  response.end(body.finish(confirmedFrame(service, boardContext, taken?.boardId ?? null, taken?.override ?? null)));
}
