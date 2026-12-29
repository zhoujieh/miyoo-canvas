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
 * 安全区 CSS 改写与只读 viewport-fit 检测控制器。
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

  /**
   * @param {string} css
   * @returns {string}
   */
  function rewriteSafeAreaCss(css) {
    if (state.isPc || !rewriteEnabled || typeof css !== 'string' || !/(?:env|constant)\s*\(/i.test(css)) return css;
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
              const fallback = rawFallback ? rewriteSafeAreaCss(rawFallback) : '0px';
              out += `var(${token}, ${fallback})`;
            } else {
              out += match[0] + rewriteSafeAreaCss(css.slice(openParen + 1, scan)) + ')';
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

  let rewritingDynamicCss = false;
  /** @param {any} node */
  function rewriteDomCssNode(node) {
    if (state.isPc || !rewriteEnabled || rewritingDynamicCss || !isElementNode(node)) return;
    if (node.id === 'miyoo-safe-style' || node.closest(miyooOverlaySelector)) return;
    rewritingDynamicCss = true;
    try {
      if (node.localName === 'style' && node.textContent && /(?:env|constant)\s*\(/i.test(node.textContent)) {
        const next = rewriteSafeAreaCss(node.textContent);
        if (next !== node.textContent) node.textContent = next;
      }
      const inline = node.getAttribute?.('style');
      if (inline && /(?:env|constant)\s*\(/i.test(inline)) {
        const next = rewriteSafeAreaCss(inline);
        if (next !== inline) node.setAttribute('style', next);
      }
    } finally {
      rewritingDynamicCss = false;
    }
  }

  function installCssomHooks() {
    if (state.isPc || !rewriteEnabled) return;
    try {
      const origInsertRule = CSSStyleSheet.prototype.insertRule;
      CSSStyleSheet.prototype.insertRule = function (/** @type {string} */ rule, /** @type {unknown[]} */ ...rest) {
        return Reflect.apply(origInsertRule, this, [typeof rule === 'string' ? rewriteSafeAreaCss(rule) : rule, ...rest]);
      };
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
      const origSetProperty = CSSStyleDeclaration.prototype.setProperty;
      CSSStyleDeclaration.prototype.setProperty = function (/** @type {string} */ prop, /** @type {string | null} */ value, /** @type {string | undefined} */ priority) {
        return Reflect.apply(origSetProperty, this, [prop, typeof value === 'string' ? rewriteSafeAreaCss(value) : value, priority]);
      };
      const cssTextDesc = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'cssText');
      if (cssTextDesc?.set) {
        Object.defineProperty(CSSStyleDeclaration.prototype, 'cssText', {
          ...cssTextDesc,
          set(value) {
            return cssTextDesc.set?.call(this, typeof value === 'string' ? rewriteSafeAreaCss(value) : value);
          },
        });
      }
    } catch { /* 运行环境限制 CSSOM 原型修改时跳过。 */ }
  }

  return {
    detectViewportFit,
    rewriteDomCssNode,
    installCssomHooks,
  };
}
