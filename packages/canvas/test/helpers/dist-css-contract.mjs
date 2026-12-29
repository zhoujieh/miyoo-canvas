import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const canvasRoot = fileURLToPath(new URL('../..', import.meta.url));
const distCssPath = path.join(canvasRoot, 'dist/workspace.css');

let cachedCss = null;

function normalizeSelector(sel) {
  return sel
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/::(before|after|first-line|first-letter)\b/g, ':$1')
    .replace(/=\s*["']([A-Za-z0-9_-]+)["']/g, '=$1')
    .replace(/\s*([>+~,:()])\s*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 读取已构建的 `dist/workspace.css` 产物文本，用于对最终打包样式做产物契约断言。
 */
export function loadDistCss() {
  if (cachedCss !== null) return cachedCss;
  if (!existsSync(distCssPath)) {
    throw new Error(`缺少构建产物 ${distCssPath}，请先执行 npm run build -w @miyoo/canvas`);
  }
  cachedCss = readFileSync(distCssPath, 'utf8');
  return cachedCss;
}

/**
 * 按选择器（自动归一化空格与简单属性引号）提取 `dist/workspace.css` 中声明的属性键值映射（后者覆盖前者）。
 * @param {string} selector
 * @returns {Map<string, string>}
 */
export function distCssDeclarations(selector) {
  const target = normalizeSelector(selector);
  const text = loadDistCss();
  const result = new Map();
  for (const [, selectors, body] of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const parts = selectors.split(/,(?![^()]*\))/).map(normalizeSelector);
    if (!parts.includes(target)) continue;
    for (const [, name, value] of body.matchAll(/([\w-]+)\s*:\s*([^;{}]+)(?:;|$)/g)) {
      result.set(name.trim().toLowerCase(), value.trim());
    }
  }
  return result;
}

/**
 * 在 `dist/workspace.css` 中查找任意匹配 `selectorRe` 且其规则体匹配 `bodyRe` 的规则。
 * @param {RegExp} selectorRe
 * @param {RegExp} [bodyRe]
 * @returns {boolean}
 */
export function distCssHasRule(selectorRe, bodyRe) {
  const text = loadDistCss();
  for (const [, selectors, body] of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectorRe.test(selectors)) continue;
    if (!bodyRe || bodyRe.test(body)) return true;
  }
  return false;
}
