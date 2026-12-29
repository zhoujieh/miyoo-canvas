// @ts-check
const EMBEDDED_UA_PATTERN = /\b(?:Electron|Orca|VSCode|Cursor|Windsurf|Trae|Antigravity|Tauri|CEF|CefSharp|JCEF|QtWebEngine|WebView)\b/i;
const ANDROID_WEBVIEW_PATTERN = /\bwv\)\s*AppleWebKit/i;
const EMBEDDED_BRAND_PATTERN = /\b(?:Electron|Orca|VSCode|Cursor|Windsurf|CEF)\b/i;
const STANDALONE_IOS_BROWSER_PATTERN = /(?:Chrome|CriOS|FxiOS|EdgiOS)\//i;

/** @param {any} win */
function isInIframe(win) {
  try {
    return Boolean(win.self !== win.top);
  } catch {
    return true;
  }
}

/** @param {any} win */
function hasHostBridge(win) {
  try {
    if (typeof win.acquireVsCodeApi === 'function') return true;
    if (win.__TAURI_INTERNALS__ || win.__TAURI__) return true;
    if (win.orca || win.__ORCA__) return true;
    if (win.webkit?.messageHandlers) return true;
  } catch {
    return false;
  }
  return false;
}

/** @param {unknown} ua */
function isEmbeddedUserAgent(ua) {
  if (typeof ua !== 'string' || !ua) return false;
  if (EMBEDDED_UA_PATTERN.test(ua)) return true;
  if (ANDROID_WEBVIEW_PATTERN.test(ua)) return true;
  if (ua.includes('AppleWebKit/') && !/\bSafari\//i.test(ua) && !STANDALONE_IOS_BROWSER_PATTERN.test(ua)) {
    return true;
  }
  return false;
}

/** @param {any} userAgentData */
function hasEmbeddedBrand(userAgentData) {
  const brands = userAgentData?.brands;
  if (!Array.isArray(brands)) return false;
  return brands.some(item => typeof item?.brand === 'string' && EMBEDDED_BRAND_PATTERN.test(item.brand));
}

/**
 * 判断当前是否运行在宿主内置浏览器、IDE / Agent WebView 或 iframe 内嵌环境中。
 * 仅在内嵌场景返回 true 以展示右上角「在系统浏览器打开」入口；独立系统浏览器顶层窗口返回 false。
 * @param {any} [win]
 */
export function isEmbeddedHostBrowser(win = typeof window !== 'undefined' ? window : null) {
  if (!win || typeof win !== 'object') return false;
  if (isInIframe(win)) return true;
  if (hasHostBridge(win)) return true;
  const nav = win.navigator;
  if (nav && isEmbeddedUserAgent(nav.userAgent)) return true;
  if (nav && hasEmbeddedBrand(nav.userAgentData)) return true;
  return false;
}
