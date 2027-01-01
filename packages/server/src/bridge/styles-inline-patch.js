// @ts-check
import { isEditableLeafTextElement } from './selection-describe.js';
import { STYLE_PROPERTIES } from './styles-rule-winner.js';

const TOKEN_REFERENCE_RE = /^var\((--[a-z\d_-]+)\)$/i;
const UNSAFE_VALUE_RE = /[;\\\x00-\x1f\x7f]|\/\*|(?:url|attr|image|expression)\s*\(|javascript\s*:/i;
const MAX_PATCH_TEXT_LENGTH = 10000;

/** @type {Record<string, string[]>} */
export const SHORTHAND_PARTS = {
  padding: ['top', 'right', 'bottom', 'left'].map(side => 'padding-' + side),
  margin: ['top', 'right', 'bottom', 'left'].map(side => 'margin-' + side),
  borderRadius: ['top-left', 'top-right', 'bottom-right', 'bottom-left'].map(corner => 'border-' + corner + '-radius'),
  borderColor: ['top', 'right', 'bottom', 'left'].map(side => 'border-' + side + '-color'),
  borderWidth: ['top', 'right', 'bottom', 'left'].map(side => 'border-' + side + '-width'),
  border: ['top', 'right', 'bottom', 'left'].flatMap(side =>
    ['width', 'style', 'color'].map(part => 'border-' + side + '-' + part))
    .concat(['source', 'slice', 'width', 'outset', 'repeat'].map(part => 'border-image-' + part)),
  gap: ['row-gap', 'column-gap'],
};

/** @type {Record<string, string[]>} */
export const RELATED_SHORTHANDS = {
  border: [
    'border-color', 'border-width', 'border-style', 'border-top', 'border-right',
    'border-bottom', 'border-left', 'border-image',
  ],
};

/** @param {string} prop */
export const styleFamily = prop => (['border', 'borderWidth', 'borderColor'].includes(prop) ? 'border' : prop);

/**
 * @param {WeakMap<any, any>} originals
 * @param {any} el
 * @param {string} prop
 * @param {string} cssProp
 */
export function readOriginalInlineFromMap(originals, el, prop, cssProp) {
  const orig = originals.get(el);
  const family = styleFamily(prop);
  if (orig && (orig.tracked.has(prop) || orig.inline.has(family))) {
    /** @type {Array<[string, string, string]>} */
    const decls = orig.inline.get(family)?.declarations ?? [];
    const direct = decls.find(([name]) => name === cssProp);
    if (direct) return { value: direct[1]?.trim() ?? '', important: direct[2] === 'important' };
    const parts = SHORTHAND_PARTS[prop] || [];
    const matched = decls.filter(([name, value]) => value?.trim() && (parts.includes(name) || RELATED_SHORTHANDS[family]?.includes(name)));
    if (matched.length) {
      return { value: matched[0][1].trim(), important: matched.some(([, , priority]) => priority === 'important') };
    }
    return { value: '', important: false };
  }
  return {
    value: el.style?.getPropertyValue(cssProp)?.trim() ?? '',
    important: el.style?.getPropertyPriority(cssProp) === 'important',
  };
}

/**
 * @param {string | null} source
 * @param {string[]} names
 * @returns {Array<[string, string, string]>}
 */
export function variableShorthands(source, names) {
  if (!source || !/\bvar\s*\(/i.test(source)) return [];
  /** @type {Array<[string, string, string]>} */
  const declarations = [];
  let start = 0;
  let depth = 0;
  const boundaries = source.matchAll(/\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|[()[\]{};]/g);
  /** @param {number} end */
  function collect(end) {
    if (!source) return;
    const declaration = source.slice(start, end).replace(/^(?:\s|\/\*[\s\S]*?\*\/)+/, '');
    const colon = declaration.indexOf(':');
    if (colon < 0) return;
    const name = declaration.slice(0, colon).trim().toLowerCase();
    if (!names.includes(name)) return;
    const value = declaration.slice(colon + 1).trim();
    if (!/\bvar\s*\(/i.test(value)) return;
    const important = /!\s*important\s*$/i.exec(value);
    declarations.push([name, important ? value.slice(0, important.index).trim() : value, important ? 'important' : '']);
  }
  for (const { 0: token, index } of boundaries) {
    if ('([{'.includes(token)) depth += 1;
    else if (')]}'.includes(token)) depth = Math.max(0, depth - 1);
    else if (token === ';' && depth === 0) {
      collect(index);
      start = index + 1;
    }
  }
  collect(source.length);
  return declarations.sort((a, b) => a[2].length - b[2].length);
}

/**
 * @param {CSSStyleDeclaration} style
 * @param {string} family
 * @param {string | null} source
 */
export function snapshotInline(style, family, source) {
  const css = STYLE_PROPERTIES[family];
  const shorthands = [css, ...(RELATED_SHORTHANDS[family] ?? [])];
  const parts = SHORTHAND_PARTS[family];
  const names = parts ? [...shorthands, ...parts] : [css];
  /**
   * @param {string} name
   * @returns {[string, string, string]}
   */
  const read = name => [name, style.getPropertyValue(name), style.getPropertyPriority(name)];
  const longhands = (parts ?? names).map(read);
  const variables = parts ? shorthands.map(read).filter(([, value]) => /\bvar\s*\(/i.test(value)) : [];
  const pending = parts && Array.from(style, (_, index) => style.item(index))
    .some(name => parts.includes(name) && !style.getPropertyValue(name));
  const raw = pending ? variableShorthands(source, shorthands) : [];
  return { names, declarations: [...(raw.length ? raw : variables), ...longhands.filter(([, value]) => value)] };
}

/**
 * @param {CSSStyleDeclaration} style
 * @param {{ names: string[], declarations: Array<[string, string, string]> }} saved
 */
export function restoreInline(style, { names, declarations }) {
  for (const name of names) style.removeProperty(name);
  for (const [name, value, priority] of declarations) style.setProperty(name, value, priority);
}

/**
 * @param {CSSStyleDeclaration} computed
 * @param {string} css
 * @param {unknown} value
 */
function isValidPatchValue(computed, css, value) {
  if (typeof value !== 'string' || UNSAFE_VALUE_RE.test(value) || !CSS.supports(css, value)) return false;
  if (!/\bvar\s*\(/i.test(value)) return true;
  const name = TOKEN_REFERENCE_RE.exec(value.trim())?.[1];
  if (!name) return false;
  const resolved = computed.getPropertyValue(name).trim();
  return resolved !== '' && !UNSAFE_VALUE_RE.test(resolved) && !/\bvar\s*\(/i.test(resolved) && CSS.supports(css, resolved);
}

/**
 * @param {{
 *   originals: WeakMap<any, any>,
 *   modified: Set<any>,
 *   styleEntries: Map<string, any>,
 *   cleanURL: () => string,
 *   find: (selector: string) => any,
 *   describe: (el: any, selector: string) => any,
 *   renderOverlay: () => void,
 * }} ctx
 * @param {{
 *   payload: { selector: string, patch?: Record<string, any>, reset?: boolean },
 *   element?: any,
 *   replay?: boolean,
 *   overwritten?: string[],
 * }} opts
 */
export function applyInlineStylePatch(ctx, opts) {
  const { originals, modified, styleEntries, cleanURL, find, describe, renderOverlay } = ctx;
  const { selector, patch = {}, reset = false, textContent: topLevelText } = /** @type {any} */ (opts.payload);
  const element = opts.element === undefined ? find(selector) : opts.element;
  const replay = Boolean(opts.replay);
  const overwritten = opts.overwritten ?? [];

  if (!element?.style) return null;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('样式草稿格式无效');
  const hasPatchText = Object.hasOwn(patch, 'textContent');
  const hasTextUpdate = hasPatchText || topLevelText !== undefined;
  const nextTextValue = hasPatchText ? patch.textContent : topLevelText;
  if (hasTextUpdate) {
    if (nextTextValue !== null && (typeof nextTextValue !== 'string' || nextTextValue.length > MAX_PATCH_TEXT_LENGTH)) {
      throw new Error('文案内容格式或长度无效');
    }
    if (!isEditableLeafTextElement(element, { allowEmpty: true })) {
      throw new Error('仅支持编辑纯文本叶子节点');
    }
  }
  const entries = Object.entries(patch).filter(([prop]) => prop !== 'textContent');
  const style = element.style;
  const computed = getComputedStyle(element);
  for (const [prop, value] of entries) {
    if (!Object.hasOwn(STYLE_PROPERTIES, prop) || (value !== null && value !== '' && !isValidPatchValue(computed, STYLE_PROPERTIES[prop], value))) {
      throw new Error('样式值或属性无效：' + prop);
    }
  }
  const existingOrig = originals.get(element);
  const { tracked, inline, source } = existingOrig ?? {
    tracked: new Map(),
    inline: new Map(),
    source: element.getAttribute('style'),
  };
  /** @type {{ before: string, value: string } | null} */
  let textState = existingOrig?.textState ?? null;
  for (const family of overwritten) {
    const baseline = inline.get(family);
    const prior = new Map(baseline.declarations.map((/** @type {[string, string, string]} */ [name, value, priority]) => [name, [value, priority]]));
    const expected = new Map(originals.get(element).expected.get(family).map((/** @type {[string, string, string]} */ [name, value, priority]) => [name, [value, priority]]));
    const declarations = baseline.names.flatMap((/** @type {string} */ name) => {
      const value = [style.getPropertyValue(name), style.getPropertyPriority(name)];
      const previous = expected.get(name);
      const effective = value[0] === previous[0] && value[1] === previous[1] ? prior.get(name) : value;
      return effective?.[0] ? [[name, ...effective]] : [];
    });
    inline.set(family, { ...baseline, declarations });
  }
  const updates = reset ? [...tracked.keys()].map(prop => [prop, null]) : entries;
  const affected = new Set(updates.map(([prop]) => styleFamily(prop)));
  for (const family of affected) {
    if (inline.has(family)) restoreInline(style, inline.get(family));
  }
  for (const [prop, value] of updates) {
    const family = styleFamily(prop);
    if (!value) {
      tracked.delete(prop);
      continue;
    }
    if (!inline.has(family)) inline.set(family, snapshotInline(style, family, source));
    const before = tracked.get(prop)?.before ?? computed.getPropertyValue(STYLE_PROPERTIES[prop]);
    tracked.set(prop, { before, value });
  }
  for (const family of affected) {
    const group = [...tracked].filter(([prop]) => styleFamily(prop) === family);
    group.sort(([a], [b]) => Number(b === 'border') - Number(a === 'border'));
    for (const [prop, { before, value }] of group) {
      const css = STYLE_PROPERTIES[prop];
      style.setProperty(css, value, 'important');
      const hasToken = TOKEN_REFERENCE_RE.test(value.trim());
      if (!hasToken && group.length === 1 && computed.getPropertyValue(css) === before) {
        restoreInline(style, inline.get(family));
        tracked.delete(prop);
      }
    }
    if (!group.some(([prop]) => tracked.has(prop))) inline.delete(family);
  }
  if (reset) {
    if (textState) {
      element.textContent = textState.before;
      textState = null;
    }
  } else if (hasTextUpdate) {
    if (nextTextValue === null) {
      if (textState) {
        element.textContent = textState.before;
        textState = null;
      }
    } else {
      const beforeText = textState ? textState.before : (element.textContent ?? '');
      element.textContent = nextTextValue;
      textState = nextTextValue === beforeText ? null : { before: beforeText, value: nextTextValue };
    }
  }
  if (tracked.size || textState) {
    const expected = new Map([...inline].map(([family, { names }]) =>
      [family, names.map((/** @type {string} */ name) => [name, style.getPropertyValue(name), style.getPropertyPriority(name)])]));
    originals.set(element, { tracked, inline, source, expected, textState });
    if (!replay) {
      styleEntries.set(selector, {
        element,
        route: cleanURL(),
        properties: {
          ...Object.fromEntries([...tracked].map(([prop, info]) => [prop, info.value])),
          ...(textState ? { textContent: textState.value } : {}),
        },
      });
    }
    modified.add(element);
  } else {
    modified.delete(element);
    originals.delete(element);
    if (!replay || styleEntries.get(selector)?.element === element) styleEntries.delete(selector);
  }
  renderOverlay();
  if (replay) return undefined;
  const snapshot = describe(element, selector);
  const styleChanges = [...tracked].map(([prop, { before, value }]) => {
    const token = TOKEN_REFERENCE_RE.exec(value.trim());
    return {
      prop,
      before,
      after: snapshot.styles[prop].computed,
      value,
      ...(token && { token: { reference: token[0], value: computed.getPropertyValue(token[1]).trim() } }),
    };
  });
  if (textState) {
    styleChanges.push({
      prop: 'textContent',
      before: textState.before,
      after: element.textContent ?? '',
      value: textState.value,
    });
  }
  return {
    element: snapshot,
    changes: styleChanges,
  };
}
