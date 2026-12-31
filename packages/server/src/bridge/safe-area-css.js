// @ts-check
import { isElementNode } from './status-sampler.js';

/**
 * @param {{ top?: number, right?: number, bottom?: number, left?: number } | null | undefined} area
 * @returns {{ top: number, right: number, bottom: number, left: number }}
 */
export function normalizeSafeArea(area) {
  /** @param {unknown} v */
  const clean = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : 0);
  return {
    top: clean(area?.top),
    right: clean(area?.right),
    bottom: clean(area?.bottom),
    left: clean(area?.left),
  };
}

/**
 * @param {string} source
 * @param {number} start
 * @returns {number}
 */
export function scanQuoted(source, start) {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === '\\') index += 2;
    else if (source[index] === quote) return index + 1;
    else index += 1;
  }
  return source.length;
}

/** @type {Record<string, string>} */
const SAFE_AREA_VAR_MAP = {
  'safe-area-inset-top': '--miyoo-safe-top',
  'safe-area-inset-right': '--miyoo-safe-right',
  'safe-area-inset-bottom': '--miyoo-safe-bottom',
  'safe-area-inset-left': '--miyoo-safe-left',
};

const ENV_FN_RE = /(?:env|constant)\s*\(/i;

/**
 * @param {unknown} content
 * @returns {'cover' | 'contain' | 'auto'}
 */
function parseViewportFitFromContent(content) {
  if (typeof content !== 'string' || !content) return 'auto';
  const match = /\bviewport-fit\s*=\s*([^\s,;]+)/i.exec(content);
  if (!match) return 'auto';
  const value = match[1].trim().toLowerCase();
  return (value === 'cover' || value === 'contain' || value === 'auto') ? value : 'auto';
}

/**
 * @param {string} css
 * @returns {string}
 */
function transformSafeAreaCss(css) {
  if (typeof css !== 'string' || !ENV_FN_RE.test(css)) return css;
  let out = '';
  let index = 0;
  while (index < css.length) {
    const ch = css[index];
    if (ch === '/' && css[index + 1] === '*') {
      const end = css.indexOf('*/', index + 2);
      const next = end < 0 ? css.length : end + 2;
      out += css.slice(index, next);
      index = next;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const next = scanQuoted(css, index);
      out += css.slice(index, next);
      index = next;
      continue;
    }
    if ((ch === 'e' || ch === 'E' || ch === 'c' || ch === 'C') && (index === 0 || !/[\w-]/.test(css[index - 1]))) {
      const match = /^(?:env|constant)\s*\(/i.exec(css.slice(index));
      if (match) {
        const openParen = index + match[0].length - 1;
        let scan = openParen + 1;
        let depth = 1;
        let commaAt = -1;
        while (scan < css.length && depth > 0) {
          const cur = css[scan];
          if (cur === '/' && css[scan + 1] === '*') {
            const end = css.indexOf('*/', scan + 2);
            scan = end < 0 ? css.length : end + 2;
            continue;
          }
          if (cur === '"' || cur === "'") { scan = scanQuoted(css, scan); continue; }
          if (cur === '(') depth += 1;
          else if (cur === ')') { depth -= 1; if (depth === 0) break; }
          else if (cur === ',' && depth === 1 && commaAt < 0) commaAt = scan;
          scan += 1;
        }
        if (depth === 0) {
          const arg = css.slice(openParen + 1, commaAt >= 0 ? commaAt : scan)
            .replace(/\/\*[\s\S]*?\*\//g, '').trim().toLowerCase();
          const token = SAFE_AREA_VAR_MAP[arg];
          if (token) {
            const rawFallback = commaAt >= 0 ? css.slice(commaAt + 1, scan).trim() : '';
            const fallback = rawFallback ? transformSafeAreaCss(rawFallback) : '0px';
            out += `var(${token}, ${fallback})`;
          } else {
            out += match[0] + transformSafeAreaCss(css.slice(openParen + 1, scan)) + ')';
          }
          index = scan + 1;
          continue;
        }
      }
    }
    out += ch;
    index += 1;
  }
  return out;
}

/**
 * 安全区 CSS 改写与只读 viewport-fit 检测控制器
 * 不覆写 CSSStyleDeclaration.prototype，内联 style 改由 DOM 属性观察微任务批处理
 * @param {{ script?: any, miyooOverlaySelector: string, rewriteEnabled: boolean }} env
 * @param {{ isPc: boolean }} state
 */
export function createSafeAreaCssController(env, state) {
  const { script, miyooOverlaySelector, rewriteEnabled } = env;
  const rawProxyViewportFit = script?.dataset?.miyooViewportFit;
  const proxyDetectedViewportFit = (rawProxyViewportFit === 'cover' || rawProxyViewportFit === 'contain' || rawProxyViewportFit === 'auto')
    ? rawProxyViewportFit
    : null;

  /** @returns {'cover' | 'contain' | 'auto'} */
  function detectViewportFit() {
    if (typeof document?.querySelector === 'function') {
      /** @type {any} */
      const meta = document.querySelector('meta[name="viewport" i]');
      if (meta) {
        const content = meta.getAttribute?.('content') || meta.content || '';
        return parseViewportFitFromContent(content);
      }
    }
    return proxyDetectedViewportFit ?? 'auto';
  }

  /** @param {string} css */
  function rewriteSafeAreaCss(css) {
    if (state.isPc || !rewriteEnabled) return css;
    return transformSafeAreaCss(css);
  }

  let rewritingDynamicCss = false;
  /** @param {any} node */
  function rewriteDomCssNode(node) {
    if (state.isPc || !rewriteEnabled || rewritingDynamicCss || !isElementNode(node)) return;
    if (node.id === 'miyoo-safe-style' || node.id === 'miyoo-safe-area-adapt' || node.closest?.(miyooOverlaySelector)) return;
    rewritingDynamicCss = true;
    try {
      if (node.localName === 'style' && node.textContent && ENV_FN_RE.test(node.textContent)) {
        const next = rewriteSafeAreaCss(node.textContent);
        if (next !== node.textContent) node.textContent = next;
      }
      const inline = node.getAttribute?.('style');
      if (inline && ENV_FN_RE.test(inline)) {
        const next = rewriteSafeAreaCss(inline);
        if (next !== inline) node.setAttribute('style', next);
      }
    } finally {
      rewritingDynamicCss = false;
    }
  }

  /** @type {Set<any>} */
  const pendingRewriteNodes = new Set();
  let rewriteBatchScheduled = false;

  function flushQueuedRewrites() {
    rewriteBatchScheduled = false;
    if (state.isPc || !rewriteEnabled) {
      pendingRewriteNodes.clear();
      return;
    }
    const batch = [...pendingRewriteNodes];
    pendingRewriteNodes.clear();
    for (const node of batch) rewriteDomCssNode(node);
  }

  /** @param {any} node */
  function queueRewriteDomCssNode(node) {
    if (state.isPc || !rewriteEnabled || rewritingDynamicCss || !isElementNode(node)) return;
    if (node.id === 'miyoo-safe-style' || node.id === 'miyoo-safe-area-adapt' || node.closest?.(miyooOverlaySelector)) return;
    pendingRewriteNodes.add(node);
    if (!rewriteBatchScheduled) {
      rewriteBatchScheduled = true;
      if (typeof queueMicrotask === 'function') queueMicrotask(flushQueuedRewrites);
      else Promise.resolve().then(flushQueuedRewrites);
    }
  }

  let cssomHooksInstalled = false;
  function installCssomHooks() {
    if (state.isPc || !rewriteEnabled || cssomHooksInstalled) return;
    cssomHooksInstalled = true;
    try {
      if (typeof CSSStyleSheet !== 'function' || !CSSStyleSheet.prototype) return;
      const origInsertRule = CSSStyleSheet.prototype.insertRule;
      if (typeof origInsertRule === 'function') {
        CSSStyleSheet.prototype.insertRule = function (/** @type {string} */ rule, /** @type {unknown[]} */ ...rest) {
          return Reflect.apply(origInsertRule, this, [typeof rule === 'string' ? rewriteSafeAreaCss(rule) : rule, ...rest]);
        };
      }
      for (const method of /** @type {const} */ (['replace', 'replaceSync'])) {
        /** @type {any} */
        const proto = CSSStyleSheet.prototype;
        const orig = proto[method];
        if (typeof orig === 'function') {
          proto[method] = function (/** @type {unknown} */ text, /** @type {unknown[]} */ ...rest) {
            return Reflect.apply(orig, this, [typeof text === 'string' ? rewriteSafeAreaCss(text) : text, ...rest]);
          };
        }
      }
    } catch { /* 运行环境限制 CSSOM 原型修改时跳过 */ }
  }

  function rewriteAdoptedSheets() {
    if (state.isPc || !rewriteEnabled || typeof document === 'undefined' || !Array.isArray(document.adoptedStyleSheets)) return;
    for (const sheet of document.adoptedStyleSheets) {
      try {
        if (!sheet?.cssRules || typeof sheet.replaceSync !== 'function') continue;
        const raw = Array.from(sheet.cssRules).map(r => r.cssText).join('\n');
        if (raw && ENV_FN_RE.test(raw)) sheet.replaceSync(rewriteSafeAreaCss(raw));
      } catch { /* 忽略不可读或只读的构造样式表 */ }
    }
  }

  function rewriteAllDomCssNodes() {
    if (state.isPc || !rewriteEnabled || typeof document === 'undefined') return;
    installCssomHooks();
    document.querySelectorAll?.('style, [style]')?.forEach?.(rewriteDomCssNode);
    rewriteAdoptedSheets();
  }

  return {
    detectViewportFit,
    rewriteDomCssNode,
    queueRewriteDomCssNode,
    rewriteAllDomCssNodes,
    installCssomHooks,
  };
}
