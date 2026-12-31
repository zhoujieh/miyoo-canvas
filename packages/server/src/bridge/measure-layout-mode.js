// @ts-check
import { compareSpecificity, selectorSpecificity, splitSelectors } from './styles-rule-winner.js';

/** @param {any} node */
export function readElementClassKey(node) {
  if (!node) return '';
  const attr = node.getAttribute?.('class');
  if (typeof attr === 'string') return attr;
  return node.classList ? [...node.classList].join(' ') : '';
}

/** @param {any} node */
export function readElementInlineStyleKey(node) {
  if (!node) return '';
  const attr = node.getAttribute?.('style');
  if (typeof attr === 'string' && attr) return attr;
  const st = node.style;
  if (!st) return '';
  if (typeof st.cssText === 'string' && st.cssText) return st.cssText;
  if (typeof st.getPropertyValue === 'function') {
    return [
      st.getPropertyValue('width'),
      st.getPropertyValue('height'),
      st.getPropertyValue('display'),
      st.getPropertyValue('position'),
      st.getPropertyValue('flex-grow'),
      st.getPropertyValue('align-self'),
      st.getPropertyValue('float'),
    ].join('|');
  }
  return '';
}

/**
 * @param {any} el
 * @param {string} prop
 * @param {number} [depth]
 * @returns {string | null}
 */
export function resolveAuthorLength(el, prop, depth = 0) {
  if (!el || el.nodeType !== 1 || depth > 16) return null;
  const inlineVal = el.style?.getPropertyValue(prop)?.trim().toLowerCase() ?? '';
  const inlineImportant = el.style?.getPropertyPriority(prop) === 'important';
  if (inlineVal && inlineImportant) {
    if (inlineVal === 'initial' || inlineVal === 'unset') return 'auto';
    if (inlineVal === 'inherit') return resolveAuthorLength(el.parentElement, prop, depth + 1);
    if (/\bvar\s*\(|^revert/.test(inlineVal)) return null;
    return inlineVal;
  }
  /** @type {{ imp: { value: string, specificity: [number, number, number], order: number } | null, norm: { value: string, specificity: [number, number, number], order: number } | null }} */
  const best = { imp: null, norm: null };
  let order = 0;
  const visited = new Set();

  /**
   * @param {string} value
   * @param {string} priority
   * @param {[number, number, number]} specificity
   */
  function record(value, priority, specificity) {
    const candidate = { value, specificity, order };
    if (priority === 'important') {
      if (!best.imp || compareSpecificity(specificity, best.imp.specificity) >= 0) best.imp = candidate;
    } else if (!best.norm || compareSpecificity(specificity, best.norm.specificity) >= 0) {
      best.norm = candidate;
    }
  }

  /**
   * @param {any} rules
   * @returns {boolean}
   */
  function scanRules(rules) {
    for (let i = 0; rules && i < rules.length; i += 1) {
      const rule = rules[i];
      if (rule.type === 1 && rule.style) {
        order += 1;
        const raw = rule.style.getPropertyValue(prop)?.trim().toLowerCase();
        if (raw) {
          let matched = false;
          try { matched = el.matches(rule.selectorText); } catch { matched = false; }
          if (matched) {
            /** @type {[number, number, number]} */
            let maxSpec = [0, 0, 0];
            for (const s of splitSelectors(rule.selectorText)) {
              try {
                if (!el.matches(s)) continue;
                const spec = selectorSpecificity(s);
                if (compareSpecificity(spec, maxSpec) > 0) maxSpec = spec;
              } catch { /* 非法选择器分支跳过 */ }
            }
            record(raw, rule.style.getPropertyPriority(prop), maxSpec);
          }
        }
      } else if (rule.type === 3 && rule.styleSheet) {
        if (!scanSheet(rule.styleSheet)) return false;
      } else if (rule.type === 4) {
        const cond = rule.conditionText || rule.media?.mediaText;
        if (!cond || matchMedia(cond).matches) { if (!scanRules(rule.cssRules)) return false; }
      } else if (rule.type === 12) {
        if (rule.conditionText && CSS.supports(rule.conditionText)) { if (!scanRules(rule.cssRules)) return false; }
      } else if (rule.cssRules) {
        if (!scanRules(rule.cssRules)) return false;
      }
    }
    return true;
  }

  /**
   * @param {any} sheet
   * @returns {boolean}
   */
  function scanSheet(sheet) {
    if (!sheet || sheet.disabled || visited.has(sheet)) return true;
    visited.add(sheet);
    let rules;
    try { rules = sheet.cssRules; } catch { return false; }
    return scanRules(rules);
  }

  for (const sheet of document.styleSheets) {
    if (!scanSheet(sheet)) return null;
  }
  const chosen = best.imp ? best.imp.value : inlineVal || best.norm?.value || 'auto';
  if (chosen === 'initial' || chosen === 'unset') return 'auto';
  if (chosen === 'inherit') return resolveAuthorLength(el.parentElement, prop, depth + 1);
  if (/\bvar\s*\(|^revert/.test(chosen)) return null;
  return chosen;
}

/**
 * @param {Element | null} el
 * @param {number} [depth]
 * @returns {boolean}
 */
function hasDefiniteHeight(el, depth = 0) {
  if (!el || el.nodeType !== 1 || depth > 32) return false;
  if (el === document.documentElement) return true;
  const h = resolveAuthorLength(el, 'height');
  if (h === null) return false;
  if (/^(auto|fit-content|max-content|min-content)$/.test(h)) {
    const parent = el.parentElement;
    if (!parent) return false;
    const ps = getComputedStyle(parent);
    const s = getComputedStyle(el);
    if (/^(inline-)?flex$/.test(ps.display) && !['absolute', 'fixed'].includes(s.position)) {
      const isCol = ps.flexDirection.startsWith('column');
      if ((isCol && Number.parseFloat(s.flexGrow) > 0) || (!isCol && s.alignSelf === 'stretch')) {
        return hasDefiniteHeight(parent, depth + 1);
      }
    }
    return false;
  }
  if (h.endsWith('%')) return hasDefiniteHeight(el.parentElement, depth + 1);
  return true;
}

/**
 * @param {Element} el
 * @param {CSSStyleDeclaration} s
 * @returns {[string, string]}
 */
export function computeLayoutSizeMode(el, s) {
  const aw = resolveAuthorLength(el, 'width');
  const ah = resolveAuthorLength(el, 'height');
  const parent = el.parentElement;
  const ps = parent ? getComputedStyle(parent) : null;
  const inFlow = !['absolute', 'fixed'].includes(s.position);
  const isFlexItem = Boolean(ps && /^(inline-)?flex$/.test(ps.display) && inFlow);
  const isRowFlex = Boolean(isFlexItem && ps && ps.flexDirection.startsWith('row'));
  const isColFlex = Boolean(isFlexItem && ps && ps.flexDirection.startsWith('column'));
  const flexGrow = Number.parseFloat(s.flexGrow) || 0;
  const isReplaced = el.matches('img,svg,video,canvas,iframe,input,textarea,select');
  let wMode = '';
  if (aw !== null) {
    if (isRowFlex && flexGrow > 0) wMode = 'Fill';
    else if (aw === '100%') wMode = 'Fill';
    else if (/^(fit-content|max-content|min-content)$/.test(aw)) wMode = 'Hug';
    else if (aw === 'auto') {
      if (!inFlow || s.float !== 'none' || /^(inline-block|inline-flex|inline-grid|table|inline-table)$/.test(s.display)) wMode = 'Hug';
      else if (isRowFlex) wMode = 'Hug';
      else if (isColFlex && ps) {
        wMode = (s.alignSelf === 'stretch' || (s.alignSelf === 'auto' && /^(stretch|normal)$/.test(ps.alignItems))) ? 'Fill' : 'Hug';
      } else if (!isReplaced && /^(block|flex|grid|list-item|flow-root)$/.test(s.display)) wMode = 'Fill';
    }
  }
  let hMode = '';
  if (ah !== null) {
    if (isColFlex && flexGrow > 0) hMode = 'Fill';
    else if (isRowFlex && ah === 'auto' && s.alignSelf === 'stretch') hMode = 'Fill';
    else if (ah === '100%') { if (hasDefiniteHeight(parent)) hMode = 'Fill'; }
    else if (/^(auto|fit-content|max-content|min-content)$/.test(ah)) {
      if (!isReplaced || ah !== 'auto') hMode = 'Hug';
    }
  }
  return [wMode, hMode];
}
