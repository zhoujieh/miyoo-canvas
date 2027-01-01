// @ts-check
const SECRET_PATTERN = /((?:cookie|set-cookie|authorization|proxy-authorization|x-miyoo-page-token|api[-_]?key|access[-_]?token|refresh[-_]?token|secret|password|token)\s*[:=]\s*)([^\s;,&"']+)/gi;
const BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const LOCAL_TARGET_PATTERN = /\b(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|::1)(?::\d+)?(?:\/[^\s"']*)?/gi;

/**
 * @param {any} error
 * @param {{ isPublicReview?: boolean }} [options]
 * @returns {string}
 */
export function sanitizeProxyErrorSummary(error, { isPublicReview = false } = {}) {
  const raw = typeof error === 'string'
    ? error
    : (typeof error?.message === 'string' ? error.message : '');
  const firstLine = raw.split(/\r?\n/, 1)[0]?.trim() ?? '';
  let clean = firstLine
    .replace(BEARER_PATTERN, '$1[REDACTED]')
    .replace(SECRET_PATTERN, '$1[REDACTED]');
  if (isPublicReview) {
    clean = clean
      .replace(LOCAL_TARGET_PATTERN, '[INTERNAL]')
      .replace(/:\d{2,5}\b/g, '')
      .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, '[PATH]');
  }
  if (clean.length > 240) clean = clean.slice(0, 240) + '…';
  return clean;
}

/**
 * @param {any} error
 * @returns {string}
 */
export function classifyProxyErrorCode(error) {
  const code = typeof error?.code === 'string' ? error.code.toUpperCase() : '';
  if (code === 'ECONNREFUSED') return 'upstream-refused';
  if (code === 'ETIMEDOUT' || code === 'ECONNABORTED' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'upstream-timeout';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'upstream-dns';
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'upstream-reset';
  return 'upstream-unreachable';
}

/**
 * 构建通过页面内桥上报给画布的结构化 502 错误元数据。
 * - 公网评审模式下仅返回抽象失败类别，绝不携带服务名、本机端口、路径或原始错误摘要；
 * - 本地模式下携带脱敏后的服务/路径/端口/摘要，仅供「复制给 AI」写入剪贴板。
 * @param {any} [params]
 */
export function buildProxyErrorMetadata({ err, service, target, upstreamPath, isPublicReview = false } = {}) {
  if (isPublicReview) {
    return {
      kind: 'upstream-down',
      code: 'upstream-unavailable',
      statusCode: 502,
    };
  }
  let targetOrigin = '';
  let port = '';
  if (target?.protocol && target?.hostname) {
    const portSuffix = target.port ? `:${target.port}` : '';
    targetOrigin = `${target.protocol}//${target.hostname}${portSuffix}`;
    port = String(target.port || (target.protocol === 'https:' ? 443 : 80));
  }
  const safeRoute = typeof upstreamPath === 'string' ? upstreamPath.split('?')[0].slice(0, 200) : '';
  const summary = sanitizeProxyErrorSummary(err, { isPublicReview: false });
  return {
    kind: 'upstream-down',
    code: classifyProxyErrorCode(err),
    serviceId: typeof service?.id === 'string' ? service.id : '',
    target: targetOrigin,
    port,
    route: safeRoute,
    summary: summary || (typeof err?.code === 'string' ? err.code : '上游连接失败'),
    statusCode: 502,
  };
}

/**
 * 独立打开代理页时的极简人话兜底 HTML：
 * 零内联脚本、零堆栈、零内部端口/状态码/敏感头，自适应浅/深主题。
 */
export function renderProxyErrorHtml({ isPublicReview = false } = {}) {
  const title = isPublicReview ? '服务暂时不可用' : '服务还没有启动';
  const description = isPublicReview
    ? '当前预览服务暂时无法访问，请稍后刷新重试。'
    : '请先启动对应本地开发服务，再刷新页面重试。';
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${title}</title>` +
    '<style>' +
    ':root{color-scheme:light dark;--bg:#ffffff;--fg:#18181b;--muted:#52525b;--icon:#f4f4f5;--border:#e4e4e7}' +
    '@media (prefers-color-scheme:dark){:root{--bg:#1c2026;--fg:#f4f4f5;--muted:#a1a1aa;--icon:#272c35;--border:#2e3440}}' +
    '*{box-sizing:border-box}html,body{height:100%;margin:0}' +
    'body{display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif;text-align:center}' +
    '.card{max-width:320px;display:flex;flex-direction:column;align-items:center;gap:10px}' +
    '.icon{width:40px;height:40px;border-radius:10px;background:var(--icon);border:1px solid var(--border);display:grid;place-items:center;color:var(--muted)}' +
    'h1{margin:0;font-size:15px;font-weight:600;line-height:1.4}' +
    'p{margin:0;font-size:13px;line-height:1.5;color:var(--muted)}' +
    '</style></head><body><main class="card" role="status">' +
    '<div class="icon" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg></div>' +
    `<h1>${title}</h1><p>${description}</p>` +
    '</main></body></html>';
}

/**
 * @param {any} params
 */
export function sendProxyFailure({ err, request, response, service, target, upstreamPath, runtime, boardContext, safeArea, isPc, rewriteEnabled, injectBridge }) {
  if (response.destroyed) return;
  if (response.headersSent) { response.destroy(); return; }
  const isPublicReview = Boolean(boardContext.isPublicReview);
  if (request.headers['sec-fetch-dest'] === 'iframe') {
    const loadError = buildProxyErrorMetadata({ err, service, target, upstreamPath, isPublicReview });
    response.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      .end(injectBridge(renderProxyErrorHtml({ isPublicReview }), null, runtime.canvasOrigin, true, { safeArea, isPc, rewriteEnabled, phishingMode: boardContext.phishingMode ?? null, loadError }));
  } else if (/text\/html/i.test(request.headers.accept ?? '')) {
    response.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      .end(renderProxyErrorHtml({ isPublicReview }));
  } else response.writeHead(502).end('上游连接失败');
}
