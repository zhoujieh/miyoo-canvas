// @ts-check
import { MIYOO_NODE_ID_RE } from './anchor-fingerprint.js';
import { STYLE_PROPERTIES, TOKEN_NAME_RE } from './styles-rule-winner.js';

const NON_TEXT_LEAF_TAGS = new Set([
  'img', 'svg', 'video', 'audio', 'canvas', 'iframe', 'input', 'textarea', 'select', 'br', 'hr', 'script', 'style', 'link',
]);
const MAX_LEAF_TEXT_LENGTH = 10000;

/**
 * 判断元素是否为不含子元素节点的可安全编辑纯文本叶子节点。
 * @param {any} element
 * @param {{ hasDirectText?: boolean, allowEmpty?: boolean }} [options]
 */
export function isEditableLeafTextElement(element, { hasDirectText = false, allowEmpty = false } = {}) {
  if (!element) return false;
  if (element.namespaceURI === 'http://www.w3.org/2000/svg') return false;
  const tag = String(element.localName ?? element.tagName ?? '').toLowerCase();
  if (!tag || NON_TEXT_LEAF_TAGS.has(tag)) return false;
  const hasElementChildren = element.children
    ? element.children.length > 0
    : (element.childNodes ? [...element.childNodes].some(node => node.nodeType === 1) : false);
  if (hasElementChildren) return false;
  if (allowEmpty) return true;
  const rawText = typeof element.textContent === 'string' ? element.textContent : '';
  return Boolean(hasDirectText || rawText.trim().length > 0);
}

/**
 * @param {any} element
 * @param {CSSStyleDeclaration} computed
 */
export function collectTokens(element, computed) {
  const tokens = new Map();
  const names = new Set();
  const visited = new Set();
  let budget = 8192;
  const canScan = () => tokens.size < 256 && budget > 0;
  /** @param {CSSStyleDeclaration | undefined} style */
  function scanStyle(style) {
    for (let i = 0; style && i < style.length && canScan(); i += 1) {
      budget -= 1;
      const name = style.item(i);
      if (!TOKEN_NAME_RE.test(name) || names.has(name)) continue;
      names.add(name);
      const value = computed.getPropertyValue(name).trim();
      if (value && !/\bvar\s*\(/i.test(value)) tokens.set(name, value);
    }
  }
  /** @param {any} rules */
  function scanRules(rules) {
    for (let i = 0; rules && i < rules.length && canScan(); i += 1) {
      budget -= 1;
      const rule = rules[i];
      scanStyle(rule.style);
      if (rule.cssRules) scanRules(rule.cssRules);
      if (rule.styleSheet) scanSheet(rule.styleSheet);
    }
  }
  /** @param {any} sheet */
  function scanSheet(sheet) {
    if (visited.has(sheet)) return;
    visited.add(sheet);
    try { scanRules(sheet.cssRules); } catch { /* 跨域样式表不可读 */ }
  }
  scanStyle(element.style);
  scanStyle(document.documentElement.style);
  for (const sheet of document.styleSheets) {
    if (!canScan()) break;
    budget -= 1;
    scanSheet(sheet);
  }
  return [...tokens].map(([name, value]) => ({ name, value }));
}

/**
 * @param {any} element
 * @param {string} miyooOverlaySelector
 */
export function pickedElementFromNode(element, miyooOverlaySelector) {
  if (!(element instanceof Element) || element.closest?.(miyooOverlaySelector)) return null;
  return element.closest?.('button,a,input,textarea,select,[role="button"]')
    || element.closest?.('svg')
    || element;
}

/**
 * @param {Event} event
 * @param {string} miyooOverlaySelector
 */
export function pickedElement(event, miyooOverlaySelector) {
  const element = event.composedPath().find(node => node instanceof Element);
  return pickedElementFromNode(element, miyooOverlaySelector);
}

/**
 * @param {any} element
 * @param {{
 *   selector?: string,
 *   includeTokens?: boolean,
 *   selectorOf: (el: Element) => string,
 *   resolveExpandableTarget?: (rawTarget: any, opts?: any) => any,
 *   buildExpandableElementInfo?: (node: any, sel: string, computed?: CSSStyleDeclaration) => any,
 *   buildElementAnchorV2?: (el: any, x: number, y: number, opts?: any) => any,
 * }} opts
 */
export function describeElement(element, opts) {
  const {
    selector = opts.selectorOf(element),
    includeTokens = true,
    resolveExpandableTarget,
    buildExpandableElementInfo,
    buildElementAnchorV2,
  } = opts;
  if (!selector || !element?.isConnected) return null;
  const { x, y, width: w, height: h } = element.getBoundingClientRect();
  const computed = getComputedStyle(element);
  const text = element.getClientRects().length && computed.visibility === 'visible'
    ? (element.innerText ?? element.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 80)
    : '';
  const hasDirectText = element.childNodes
    ? [...element.childNodes].some(node => node.nodeType === 3 && /\S/.test(node.nodeValue ?? ''))
      || (element.localName === 'textarea' && Boolean(element.value?.trim()))
      || (element.localName === 'input'
        && !/^(hidden|checkbox|radio|range|color|file|image)$/i.test(element.type)
        && Boolean((element.value || element.placeholder)?.trim()))
    : Boolean(text);
  const isSvg = element.namespaceURI === 'http://www.w3.org/2000/svg';
  const isSvgGraphic = isSvg && (typeof SVGGraphicsElement === 'undefined'
    ? element.localName !== 'defs'
    : element instanceof SVGGraphicsElement);
  const expandableTarget = resolveExpandableTarget?.(element, { selector, computed }) ?? null;
  const expandable = Boolean(expandableTarget);
  const expandTarget = expandableTarget && expandableTarget.node !== element
    ? buildExpandableElementInfo?.(expandableTarget.node, expandableTarget.selector)
    : null;
  const anchor = includeTokens && typeof buildElementAnchorV2 === 'function'
    ? buildElementAnchorV2(element, x + w / 2, y + h / 2, { includeSourceHint: true })
    : null;
  const rawMiyooNodeId = element.getAttribute?.('data-miyoo-node');
  const miyooNodeId = typeof rawMiyooNodeId === 'string' && MIYOO_NODE_ID_RE.test(rawMiyooNodeId)
    ? rawMiyooNodeId
    : null;
  const rawTextContent = typeof element.textContent === 'string' ? element.textContent : '';
  const isLeafText = isEditableLeafTextElement(element, { hasDirectText });
  return {
    selector,
    canSelectParent: Boolean(element.parentElement),
    tag: element.localName,
    id: element.id,
    miyooNodeId,
    isLeafText,
    textContent: rawTextContent.slice(0, MAX_LEAF_TEXT_LENGTH),
    classes: [...element.classList],
    text,
    hasDirectText,
    isSvg,
    isSvgGraphic,
    expandable,
    ...(expandTarget ? { expandTarget } : {}),
    ...(anchor ? { anchor, anchorId: anchor.anchorId } : {}),
    rect: { x, y, w, h },
    ...(includeTokens && { tokens: collectTokens(element, computed) }),
    styles: Object.fromEntries(Object.entries(STYLE_PROPERTIES).map(([prop, css]) => [prop, {
      computed: computed.getPropertyValue(css),
      inline: element.style?.getPropertyValue(css) ?? '',
    }])),
  };
}
