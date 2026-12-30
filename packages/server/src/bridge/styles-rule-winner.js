// @ts-check

/** @type {Record<string, string>} */
export const STYLE_PROPERTIES = Object.fromEntries([
  'left', 'top', 'width', 'height', 'margin', 'gap', 'padding', 'opacity', 'borderRadius',
  'fontWeight', 'fontSize', 'lineHeight', 'letterSpacing', 'textAlign',
  'color', 'backgroundColor', 'fill', 'borderColor', 'stroke', 'borderWidth', 'border', 'display',
].map(prop => [prop, prop.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())]));

export const TOKEN_NAME_RE = /^--[a-z\d_-]+$/i;

const DYNAMIC_PSEUDO_RE = /:(?:hover|active|focus|focus-visible|focus-within|visited|target)\b|::/;
const SINGLE_CLASS_RE = /^\.(?:\\.|[^\s>+~,:.[\]#])+$/;
const SEMANTIC_COMPONENT_RE = /(?:^|[-_])(?:card|btn|button|title|header|footer|panel|modal|dialog|item|nav|menu|tab|badge|tag|chip|alert|toast|input|field|list|table|row|cell|avatar|icon|logo|hero|section|container|wrapper|box|layout)(?:$|[-_])/i;
const UTILITY_CLASS_RE = /^\.(?:p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|w|h|min-w|max-w|min-h|max-h|text|bg|border|rounded|flex|grid|gap|items|justify|font|leading|tracking|opacity|shadow|z|top|right|bottom|left|inset|overflow|block|inline|hidden|relative|absolute|fixed|sticky|cursor|select|pointer-events|transition|duration|ease|truncate|size|space-x|space-y)(?:-|$)/i;

/** @param {string} text */
export function splitSelectors(text) {
  const out = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') paren += 1;
    else if (ch === ')' && paren > 0) paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']' && bracket > 0) bracket -= 1;
    else if (ch === ',' && !paren && !bracket) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/**
 * @param {string} sel
 * @returns {[number, number, number]}
 */
export function selectorSpecificity(sel) {
  const cleaned = sel
    .replace(/(["'])(?:\\.|(?!\1).)*\1/g, '')
    .replace(/:where\([^()]*\)/g, '');
  const ids = (cleaned.match(/#[\w-]+/g) || []).length;
  const classes = (cleaned.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)(?!where\b|is\b|not\b|has\b)[\w-]+/g) || []).length;
  const types = (cleaned.replace(/#[\w-]+|\.[\w-]+|\[[^\]]+\]|::?[\w-]+(?:\([^)]*\))?/g, '').match(/(?:^|[\s>+~])([a-zA-Z][\w-]*)/g) || []).length;
  return [ids, classes, types];
}

/**
 * @param {[number, number, number]} a
 * @param {[number, number, number]} b
 */
export function compareSpecificity(a, b) {
  return (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
}

/** @param {Element | null | undefined} el */
export function computeFallbackSignature(el) {
  if (!el || el.nodeType !== 1) return null;
  const classes = [...el.classList].sort();
  if (!classes.length) return null;
  const parent = el.parentElement;
  return JSON.stringify({
    tag: el.localName,
    classes,
    parentTag: parent?.localName || '',
    parentClasses: parent ? [...parent.classList].sort() : [],
  });
}

/** @param {any} rawSig */
export function matchFallbackSignature(rawSig) {
  let sig = rawSig;
  if (typeof rawSig === 'string') {
    try { sig = JSON.parse(rawSig); } catch { return []; }
  }
  if (!sig?.tag || !sig.classes?.length) return [];
  const clsKey = sig.classes.join(' ');
  const parentClsKey = (sig.parentClasses || []).join(' ');
  const out = [];
  for (const el of document.querySelectorAll(sig.tag)) {
    if (el.closest?.('[data-miyoo-overlay]')) continue;
    if ([...el.classList].sort().join(' ') !== clsKey) continue;
    const parent = el.parentElement;
    if ((parent?.localName || '') !== (sig.parentTag || '')) continue;
    const pCls = parent ? [...parent.classList].sort().join(' ') : '';
    if (pCls !== parentClsKey) continue;
    out.push(el);
  }
  return out;
}

/**
 * @param {string} selector
 * @param {any} rule
 */
export function isGuardedSelector(selector, rule) {
  const trimmed = (selector || '').trim();
  if (!trimmed || trimmed === '*' || /(?:^|[\s>+~])\*$/.test(trimmed)) return 'wildcard';
  if (/^[a-z][a-z0-9-]*$/i.test(trimmed) || /(?:^|[\s>+~])[a-z][a-z0-9-]*$/i.test(trimmed)) return 'bare-tag';
  if (SINGLE_CLASS_RE.test(trimmed)) {
    if (trimmed.includes('\\')) return 'utility-class';
    const name = trimmed.slice(1);
    const declCount = rule?.style?.length ?? 0;
    if (!SEMANTIC_COMPONENT_RE.test(name) && (declCount === 1 || (declCount <= 4 && UTILITY_CLASS_RE.test(trimmed)))) {
      return 'utility-class';
    }
  }
  return null;
}

/**
 * @param {Element} targetEl
 * @param {string} cssProp
 */
function scanWinningRuleForElement(targetEl, cssProp) {
  /** @type {{ imp: { selector: string, specificity: [number, number, number], order: number, rule: any } | null, norm: { selector: string, specificity: [number, number, number], order: number, rule: any } | null }} */
  const best = { imp: null, norm: null };
  let order = 0;
  let hasUnreadableSheet = false;
  const visited = new Set();

  /**
   * @param {string} selector
   * @param {string} priority
   * @param {[number, number, number]} specificity
   * @param {any} rule
   */
  function record(selector, priority, specificity, rule) {
    const candidate = { selector, specificity, order, rule };
    if (priority === 'important') {
      if (!best.imp || compareSpecificity(specificity, best.imp.specificity) >= 0) best.imp = candidate;
    } else if (!best.norm || compareSpecificity(specificity, best.norm.specificity) >= 0) {
      best.norm = candidate;
    }
  }

  /** @param {any} rules */
  function scanRules(rules) {
    for (let i = 0; rules && i < rules.length; i += 1) {
      const rule = rules[i];
      if (rule.type === 1 && rule.style) {
        order += 1;
        const raw = rule.style.getPropertyValue(cssProp)?.trim();
        if (raw) {
          for (const s of splitSelectors(rule.selectorText)) {
            if (DYNAMIC_PSEUDO_RE.test(s)) continue;
            let matched = false;
            try { matched = targetEl.matches(s); } catch { matched = false; }
            if (matched) {
              record(s.trim(), rule.style.getPropertyPriority(cssProp), selectorSpecificity(s), rule);
            }
          }
        }
      } else if (rule.type === 3 && rule.styleSheet) {
        scanSheet(rule.styleSheet);
      } else if (rule.type === 4) {
        const cond = rule.conditionText || rule.media?.mediaText;
        if (!cond || matchMedia(cond).matches) scanRules(rule.cssRules);
      } else if (rule.type === 12) {
        if (rule.conditionText && CSS.supports(rule.conditionText)) scanRules(rule.cssRules);
      } else if (rule.cssRules) {
        scanRules(rule.cssRules);
      }
    }
  }

  /** @param {any} sheet */
  function scanSheet(sheet) {
    if (!sheet || sheet.disabled || visited.has(sheet)) return;
    visited.add(sheet);
    let rules;
    try { rules = sheet.cssRules; } catch { hasUnreadableSheet = true; return; }
    scanRules(rules);
  }

  for (const sheet of document.styleSheets) scanSheet(sheet);
  return { best, hasUnreadableSheet };
}

/**
 * @param {{
 *   readOriginalInline: (el: any, prop: string, cssProp: string) => { value: string, important: boolean },
 *   find: (selector: string) => Element | null,
 * }} deps
 */
export function createRuleWinnerResolver({ readOriginalInline, find }) {
  /**
   * @param {Element | null | undefined} el
   * @param {string} prop
   */
  function resolveEffectiveRule(el, prop) {
    if (!el || el.nodeType !== 1) return { mode: 'single', reason: 'no-element', count: 1 };
    const cssProp = STYLE_PROPERTIES[prop] || prop;
    const { value: inlineVal, important: inlineImportant } = readOriginalInline(el, prop, cssProp);
    if (inlineVal && inlineImportant) return { mode: 'single', reason: 'inline', count: 1 };

    const { best, hasUnreadableSheet } = scanWinningRuleForElement(el, cssProp);
    if (inlineVal && !best.imp) return { mode: 'single', reason: 'inline', count: 1 };
    const winner = best.imp || best.norm;
    if (!winner) {
      if (hasUnreadableSheet) {
        const sig = computeFallbackSignature(el);
        if (!sig) return { mode: 'single', reason: 'no-classes', count: 1 };
        return { mode: 'fallback', fallbackSignature: sig, count: matchFallbackSignature(sig).length || 1 };
      }
      return { mode: 'single', reason: 'no-rule', count: 1 };
    }
    const guard = isGuardedSelector(winner.selector, winner.rule);
    if (guard) return { mode: 'single', reason: guard, ruleSelector: winner.selector, count: 1 };
    let count = 1;
    try { count = document.querySelectorAll(winner.selector).length || 1; } catch { count = 1; }
    return { mode: 'rule', ruleSelector: winner.selector, count };
  }

  /** @param {{ selector?: string, ruleSelector?: string, fallbackSignature?: string }} opts */
  function findSharedTargets({ selector, ruleSelector, fallbackSignature }) {
    if (ruleSelector) {
      try {
        return [...document.querySelectorAll(ruleSelector)].filter(el => !el.closest?.('[data-miyoo-overlay]'));
      } catch {
        return [];
      }
    }
    if (fallbackSignature) return matchFallbackSignature(fallbackSignature);
    const single = selector ? find(selector) : null;
    return single ? [single] : [];
  }

  return { resolveEffectiveRule, findSharedTargets };
}
