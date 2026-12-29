// @ts-check
function parseSafeHttpUrl(/** @type {any} */ raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 解析画板右键「在新标签页打开页面」的目标地址。
 * 走代理的画板优先使用桥上报的当前同源路由，未就绪或无合法路由时退回代理入口地址，绝不回退到上游裸端口。
 */
export function resolveBoardOpenUrl(/** @type {any} */ source, /** @type {any} */ frame) {
  if (!source || source.offline) return null;
  const fallback = parseSafeHttpUrl(source.url);
  const proxyOrigin = parseSafeHttpUrl(source.bridgeOrigin);
  if (proxyOrigin) {
    const state = frame?.state;
    const route = state && !state.sandboxed && !state.loadFailed ? state.route : null;
    if (typeof route === 'string' && /^\/(?!\/)/.test(route)) {
      try {
        const target = new URL(route, proxyOrigin.origin);
        const stateOriginOk = state.url === undefined || parseSafeHttpUrl(state.url)?.origin === proxyOrigin.origin;
        if (stateOriginOk && target.origin === proxyOrigin.origin &&
            (target.protocol === 'http:' || target.protocol === 'https:') &&
            !target.username && !target.password) {
          return target.href;
        }
      } catch {
        // 非法路由继续退回代理入口地址
      }
    }
    return fallback && fallback.origin === proxyOrigin.origin ? fallback.href : null;
  }
  return fallback ? fallback.href : null;
}

/**
 * 使用 noopener 在新标签页安全打开已校验的 http/https 地址。
 */
export function openBoardInNewTab(/** @type {any} */ url, /** @type {any} */ opener = typeof window !== 'undefined' ? window.open : null) {
  const safe = parseSafeHttpUrl(url);
  if (!safe || typeof opener !== 'function') return null;
  const opened = opener(safe.href, '_blank', 'noopener,noreferrer');
  if (opened && typeof opened === 'object') {
    try { opened.opener = null; } catch { /* 跨域窗口可能禁止写 opener */ }
  }
  return opened;
}
