// @ts-check

export const SAFE_AREA_ADAPT_EDGES = Object.freeze(['top', 'right', 'bottom', 'left']);
export const SAFE_AREA_ADAPT_MODES = Object.freeze(['padding', 'margin', 'offset', 'translate', 'height-add']);
export const MAX_SAFE_AREA_ADAPT_RULES = 16;
export const MAX_SAFE_AREA_ADAPT_SELECTOR_LENGTH = 256;
export const MAX_SAFE_AREA_ADAPT_BASE = 2000;
export const MAX_SAFE_AREA_ADAPT_CSS_LENGTH = 4096;

const ALLOWED_TOP_KEYS = new Set(['rules', 'css']);
const ALLOWED_RULE_KEYS = new Set(['selector', 'edge', 'mode', 'base']);
const EDGE_SET = new Set(SAFE_AREA_ADAPT_EDGES);
const MODE_SET = new Set(SAFE_AREA_ADAPT_MODES);

// selector 禁含可逃出规则块、提前闭合 style 标签或触发转义/换行注入的字符。
const FORBIDDEN_SELECTOR_CHECK_RE = /[{};\0\r\n\\]|<\//;

// 大小写不敏感的安全白名单拦截：阻断转义、标签闭合、危险 @ 规则、外链加载与脚本协议。
const FORBIDDEN_CSS_TOKENS = Object.freeze([
  { re: /\0/, message: 'css 禁止包含空字符' },
  { re: /\\/, message: 'css 禁止包含反斜杠转义' },
  { re: /<\//, message: 'css 禁止包含 "</" 标签闭合序列' },
  { re: /<!--/, message: 'css 禁止包含 HTML 注释起始符 "<!--"' },
  { re: /-->/, message: 'css 禁止包含 HTML 注释结束符 "-->"' },
  { re: /@import\b/i, message: 'css 禁止使用 @import' },
  { re: /@charset\b/i, message: 'css 禁止使用 @charset' },
  { re: /@namespace\b/i, message: 'css 禁止使用 @namespace' },
  { re: /@font-face\b/i, message: 'css 禁止使用 @font-face' },
  { re: /\burl\s*\(/i, message: 'css 禁止使用 url()' },
  { re: /\bimage-set\s*\(/i, message: 'css 禁止使用 image-set()' },
  { re: /\bexpression\s*\(/i, message: 'css 禁止使用 expression()' },
  { re: /\bbehavior\s*:/i, message: 'css 禁止使用 behavior:' },
  { re: /-moz-binding\b/i, message: 'css 禁止使用 -moz-binding' },
  { re: /\bjavascript\s*:/i, message: 'css 禁止使用 javascript:' },
  { re: /\bvbscript\s*:/i, message: 'css 禁止使用 vbscript:' },
  { re: /\bdata\s*:/i, message: 'css 禁止使用 data:' },
]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 检查 CSS 花括号是否配对平衡（忽略引号字符串与注释）。
 * @param {string} css
 * @returns {boolean}
 */
function areCssBracesBalanced(css) {
  let depth = 0;
  /** @type {string | null} */
  let quote = null;
  let inComment = false;
  for (let i = 0; i < css.length; i += 1) {
    const ch = css[i];
    const next = css[i + 1];
    if (inComment) {
      if (ch === '*' && next === '/') {
        inComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '*') {
      inComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return !inComment && quote === null && depth === 0;
}

/**
 * 校验并规范化画板级 `context.safeAreaAdapt` 配置（单一真相源）。
 * @param {unknown} value
 * @param {string} [at]
 * @returns {{ ok: true, normalized: { rules?: Array<{ selector: string, edge: 'top'|'right'|'bottom'|'left', mode: 'padding'|'margin'|'offset'|'translate'|'height-add', base?: number }>, css?: string } } | { ok: false, issues: Array<{ path: string, code: string, message: string }> }}
 */
export function validateSafeAreaAdapt(value, at = '') {
  /** @type {Array<{ path: string, code: string, message: string }>} */
  const issues = [];
  const push = (/** @type {string} */ sub, /** @type {string} */ code, /** @type {string} */ message) => {
    issues.push({ path: at + sub, code, message });
  };

  if (!isPlainObject(value)) {
    push('', 'SAFE_AREA_ADAPT_INVALID', 'safeAreaAdapt 必须是纯对象（或传 null 清除）');
    return { ok: false, issues };
  }

  for (const key of Object.keys(value)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      push('/' + key, 'SAFE_AREA_ADAPT_KEY_INVALID', `safeAreaAdapt 仅允许 rules 和 css，不支持字段：${key}`);
    }
  }

  /** @type {Array<{ selector: string, edge: 'top'|'right'|'bottom'|'left', mode: 'padding'|'margin'|'offset'|'translate'|'height-add', base?: number }> | undefined} */
  let normalizedRules;
  if (Object.hasOwn(value, 'rules') && value.rules !== undefined) {
    if (!Array.isArray(value.rules) || value.rules.length < 1 || value.rules.length > MAX_SAFE_AREA_ADAPT_RULES) {
      push('/rules', 'SAFE_AREA_ADAPT_RULES_INVALID', `safeAreaAdapt.rules 必须是 1 到 ${MAX_SAFE_AREA_ADAPT_RULES} 项的数组`);
    } else {
      normalizedRules = [];
      for (const [index, entry] of value.rules.entries()) {
        const entryAt = `/rules/${index}`;
        if (!isPlainObject(entry)) {
          push(entryAt, 'SAFE_AREA_ADAPT_RULE_INVALID', 'safeAreaAdapt 规则项必须是对象');
          continue;
        }
        for (const key of Object.keys(entry)) {
          if (!ALLOWED_RULE_KEYS.has(key)) {
            push(`${entryAt}/${key}`, 'SAFE_AREA_ADAPT_RULE_KEY_INVALID', `safeAreaAdapt 规则不支持字段：${key}`);
          }
        }
        const rawSelector = entry.selector;
        const selector = typeof rawSelector === 'string' ? rawSelector.trim() : '';
        if (
          typeof rawSelector !== 'string'
          || rawSelector.length < 1
          || rawSelector.length > MAX_SAFE_AREA_ADAPT_SELECTOR_LENGTH
          || !selector
          || FORBIDDEN_SELECTOR_CHECK_RE.test(rawSelector)
        ) {
          push(`${entryAt}/selector`, 'SAFE_AREA_ADAPT_SELECTOR_INVALID', `selector 必须是 1–${MAX_SAFE_AREA_ADAPT_SELECTOR_LENGTH} 字符且不含 { } ; </ \\0 \\r \\n \\ 的非空选择器`);
        }
        const edge = entry.edge;
        if (typeof edge !== 'string' || !EDGE_SET.has(edge)) {
          push(`${entryAt}/edge`, 'SAFE_AREA_ADAPT_EDGE_INVALID', 'edge 必须是 top、right、bottom 或 left');
        }
        const mode = entry.mode;
        if (typeof mode !== 'string' || !MODE_SET.has(mode)) {
          push(`${entryAt}/mode`, 'SAFE_AREA_ADAPT_MODE_INVALID', 'mode 必须是 padding、margin、offset、translate 或 height-add');
        }
        /** @type {number | undefined} */
        let base;
        if (Object.hasOwn(entry, 'base') && entry.base !== undefined) {
          if (typeof entry.base !== 'number' || !Number.isFinite(entry.base) || entry.base < 0 || entry.base > MAX_SAFE_AREA_ADAPT_BASE) {
            push(`${entryAt}/base`, 'SAFE_AREA_ADAPT_BASE_INVALID', `base 必须是 0 到 ${MAX_SAFE_AREA_ADAPT_BASE} 之间的有限数字`);
          } else {
            base = entry.base;
          }
        }
        if (selector && typeof edge === 'string' && EDGE_SET.has(edge) && typeof mode === 'string' && MODE_SET.has(mode)) {
          normalizedRules.push({
            selector,
            edge: /** @type {'top'|'right'|'bottom'|'left'} */ (edge),
            mode: /** @type {'padding'|'margin'|'offset'|'translate'|'height-add'} */ (mode),
            ...(base !== undefined ? { base } : {}),
          });
        }
      }
    }
  }

  /** @type {string | undefined} */
  let normalizedCss;
  if (Object.hasOwn(value, 'css') && value.css !== undefined) {
    if (typeof value.css !== 'string') {
      push('/css', 'SAFE_AREA_ADAPT_CSS_INVALID', 'safeAreaAdapt.css 必须是字符串');
    } else {
      const trimmed = value.css.trim();
      if (trimmed.length < 1 || trimmed.length > MAX_SAFE_AREA_ADAPT_CSS_LENGTH) {
        push('/css', 'SAFE_AREA_ADAPT_CSS_LENGTH', `safeAreaAdapt.css 去首尾空白后长度必须在 1 到 ${MAX_SAFE_AREA_ADAPT_CSS_LENGTH} 字符之间`);
      } else {
        for (const rule of FORBIDDEN_CSS_TOKENS) {
          if (rule.re.test(value.css)) {
            push('/css', 'SAFE_AREA_ADAPT_CSS_FORBIDDEN', rule.message);
          }
        }
        if (!areCssBracesBalanced(trimmed)) {
          push('/css', 'SAFE_AREA_ADAPT_CSS_UNBALANCED', 'safeAreaAdapt.css 花括号未配对平衡（或存在未闭合引号/注释）');
        }
        normalizedCss = trimmed;
      }
    }
  }

  const hasRules = Boolean(normalizedRules && normalizedRules.length > 0);
  const hasCss = Boolean(normalizedCss && normalizedCss.length > 0);
  if (!hasRules && !hasCss && issues.length === 0) {
    push('', 'SAFE_AREA_ADAPT_EMPTY', 'safeAreaAdapt 至少需要提供一个有效的 rules 或 css');
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  /** @type {{ rules?: Array<{ selector: string, edge: 'top'|'right'|'bottom'|'left', mode: 'padding'|'margin'|'offset'|'translate'|'height-add', base?: number }>, css?: string }} */
  const normalized = {};
  if (hasRules) normalized.rules = normalizedRules;
  if (hasCss) normalized.css = normalizedCss;
  return { ok: true, normalized };
}

/**
 * 将合法的 `context.safeAreaAdapt` 配置编译为单段安全 CSS；非法或空时返回空串。
 * @param {unknown} value
 * @returns {string}
 */
export function compileSafeAreaAdaptCss(value) {
  if (value === null || value === undefined) return '';
  const checked = validateSafeAreaAdapt(value);
  if (!checked.ok) return '';
  const parts = [];
  for (const rule of checked.normalized.rules ?? []) {
    const varExpr = `var(--miyoo-safe-${rule.edge}, 0px)`;
    const lenExpr = (rule.base !== undefined && rule.base > 0)
      ? `calc(${rule.base}px + ${varExpr})`
      : varExpr;
    let decl = '';
    switch (rule.mode) {
      case 'padding':
        decl = `padding-${rule.edge}: ${lenExpr} !important;`;
        break;
      case 'margin':
        decl = `margin-${rule.edge}: ${lenExpr} !important;`;
        break;
      case 'offset':
        decl = `${rule.edge}: ${lenExpr} !important;`;
        break;
      case 'translate':
        if (rule.edge === 'top') decl = `transform: translateY(${varExpr}) !important;`;
        else if (rule.edge === 'bottom') decl = `transform: translateY(calc(-1 * ${varExpr})) !important;`;
        else if (rule.edge === 'left') decl = `transform: translateX(${varExpr}) !important;`;
        else decl = `transform: translateX(calc(-1 * ${varExpr})) !important;`;
        break;
      case 'height-add':
        if (rule.edge === 'top' || rule.edge === 'bottom') {
          decl = `height: calc(${rule.base ?? 0}px + ${varExpr}) !important;`;
        } else {
          decl = `width: calc(${rule.base ?? 0}px + ${varExpr}) !important;`;
        }
        break;
    }
    if (decl) parts.push(`${rule.selector}{${decl}}`);
  }
  if (checked.normalized.css) parts.push(checked.normalized.css);
  return parts.join('\n');
}
