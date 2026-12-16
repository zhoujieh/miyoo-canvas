import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';

export const STYLE_PROPERTIES = Object.fromEntries([
  'left', 'top', 'width', 'height', 'margin', 'gap', 'padding', 'opacity', 'borderRadius',
  'fontWeight', 'fontSize', 'lineHeight', 'letterSpacing', 'textAlign',
  'color', 'backgroundColor', 'fill', 'borderColor', 'stroke', 'borderWidth', 'border', 'display',
].map(prop => [prop, prop.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())]));

export const TOKEN_NAME_RE = /^--[a-z\d_-]+$/i;
const tokenReference = /^var\((--[a-z\d_-]+)\)$/i;
const unsafeValue = /[;\\\x00-\x1f\x7f]|\/\*|(?:url|attr|image|expression)\s*\(|javascript\s*:/i;

export function splitSelectors(text) {
  const out = [];
  let start = 0, paren = 0, bracket = 0, quote = '';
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
    else if (ch === ',' && !paren && !bracket) { out.push(text.slice(start, i).trim()); start = i + 1; }
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

export function selectorSpecificity(sel) {
  const cleaned = sel
    .replace(/(["'])(?:\\.|(?!\1).)*\1/g, '')
    .replace(/:where\([^()]*\)/g, '');
  const ids = (cleaned.match(/#[\w-]+/g) || []).length;
  const classes = (cleaned.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)(?!where\b|is\b|not\b|has\b)[\w-]+/g) || []).length;
  const types = (cleaned.replace(/#[\w-]+|\.[\w-]+|\[[^\]]+\]|::?[\w-]+(?:\([^)]*\))?/g, '').match(/(?:^|[\s>+~])([a-zA-Z][\w-]*)/g) || []).length;
  return [ids, classes, types];
}

export function compareSpecificity(a, b) {
  return (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
}

export function installStylesModule(ctx) {
  const properties = STYLE_PROPERTIES;
  const originals = new WeakMap();
  const modified = new Set();

  const DYNAMIC_PSEUDO_RE = /:(?:hover|active|focus|focus-visible|focus-within|visited|target)\b|::/;
  const SINGLE_CLASS_RE = /^\.(?:\\.|[^\s>+~,:.[\]#])+$/;
  const SEMANTIC_COMPONENT_RE = /(?:^|[-_])(?:card|btn|button|title|header|footer|panel|modal|dialog|item|nav|menu|tab|badge|tag|chip|alert|toast|input|field|list|table|row|cell|avatar|icon|logo|hero|section|container|wrapper|box|layout)(?:$|[-_])/i;
  const UTILITY_CLASS_RE = /^\.(?:p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|w|h|min-w|max-w|min-h|max-h|text|bg|border|rounded|flex|grid|gap|items|justify|font|leading|tracking|opacity|shadow|z|top|right|bottom|left|inset|overflow|block|inline|hidden|relative|absolute|fixed|sticky|cursor|select|pointer-events|transition|duration|ease|truncate|size|space-x|space-y)(?:-|$)/i;

  function computeFallbackSignature(el) {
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

  function matchFallbackSignature(rawSig) {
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

  function isGuardedSelector(selector, rule) {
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

  function readOriginalInline(el, prop, cssProp) {
    const orig = originals.get(el);
    const family = styleFamily(prop);
    if (orig && (orig.tracked.has(prop) || orig.inline.has(family))) {
      const decls = orig.inline.get(family)?.declarations ?? [];
      const direct = decls.find(([name]) => name === cssProp);
      if (direct) return { value: direct[1]?.trim() ?? '', important: direct[2] === 'important' };
      const parts = shorthandParts[prop] || [];
      const matched = decls.filter(([name, value]) => value?.trim() && (parts.includes(name) || relatedShorthands[family]?.includes(name)));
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

  function resolveEffectiveRule(el, prop) {
    if (!el || el.nodeType !== 1) return { mode: 'single', reason: 'no-element', count: 1 };
    const cssProp = properties[prop] || prop;
    const { value: inlineVal, important: inlineImportant } = readOriginalInline(el, prop, cssProp);
    if (inlineVal && inlineImportant) return { mode: 'single', reason: 'inline', count: 1 };

    let bestImp = null, bestNorm = null, order = 0, hasUnreadableSheet = false;
    const visited = new Set();
    function record(selector, priority, specificity, rule) {
      const candidate = { selector, specificity, order, rule };
      if (priority === 'important') {
        if (!bestImp || compareSpecificity(specificity, bestImp.specificity) >= 0) bestImp = candidate;
      } else if (!bestNorm || compareSpecificity(specificity, bestNorm.specificity) >= 0) {
        bestNorm = candidate;
      }
    }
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
              try { matched = el.matches(s); } catch {}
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
    function scanSheet(sheet) {
      if (!sheet || sheet.disabled || visited.has(sheet)) return;
      visited.add(sheet);
      let rules;
      try { rules = sheet.cssRules; } catch { hasUnreadableSheet = true; return; }
      scanRules(rules);
    }
    for (const sheet of document.styleSheets) {
      scanSheet(sheet);
    }
    if (inlineVal && !bestImp) return { mode: 'single', reason: 'inline', count: 1 };
    const winner = bestImp || bestNorm;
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
    try { count = document.querySelectorAll(winner.selector).length || 1; } catch {}
    return { mode: 'rule', ruleSelector: winner.selector, count };
  }

  let sharedOutlineLayer = null;
  let sharedOutlineTargets = null;
  let sharedOutlinePrimary = null;
  function clearSharedOutlines() {
    sharedOutlineTargets = null;
    sharedOutlinePrimary = null;
    if (sharedOutlineLayer) { sharedOutlineLayer.remove(); sharedOutlineLayer = null; }
  }
  function renderSharedOutlines(targets, primaryEl) {
    clearSharedOutlines();
    const connected = (targets || []).filter(el => el?.isConnected);
    if (connected.length <= 1 || typeof document === 'undefined') return;
    const host = document.documentElement;
    if (!host) return;
    sharedOutlineTargets = connected;
    sharedOutlinePrimary = primaryEl;
    sharedOutlineLayer = document.createElement('div');
    sharedOutlineLayer.setAttribute('data-miyoo-overlay', 'shared-outlines');
    sharedOutlineLayer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483645;';
    const shadow = sharedOutlineLayer.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = '.shared-outline{position:fixed;border:1px dashed rgba(99,102,241,0.5);border-radius:2px;box-sizing:border-box;pointer-events:none;}';
    shadow.append(style);
    for (const el of connected) {
      if (el === primaryEl) continue;
      const r = el.getBoundingClientRect?.();
      if (!r || r.width <= 0 || r.height <= 0) continue;
      const box = document.createElement('div');
      box.className = 'shared-outline';
      box.style.left = `${r.left}px`;
      box.style.top = `${r.top}px`;
      box.style.width = `${r.width}px`;
      box.style.height = `${r.height}px`;
      shadow.append(box);
    }
    host.append(sharedOutlineLayer);
  }
  function repositionSharedOutlines() {
    if (!sharedOutlineLayer || !sharedOutlineTargets) return;
    const shadow = sharedOutlineLayer.shadowRoot;
    if (!shadow) return;
    const connected = sharedOutlineTargets.filter(el => el?.isConnected);
    if (connected.length <= 1) { clearSharedOutlines(); return; }
    const boxes = [...shadow.querySelectorAll('.shared-outline')];
    let idx = 0;
    for (const el of connected) {
      if (el === sharedOutlinePrimary) continue;
      const r = el.getBoundingClientRect?.();
      if (!r || r.width <= 0 || r.height <= 0) continue;
      const box = boxes[idx++] || document.createElement('div');
      if (!box.parentNode) {
        box.className = 'shared-outline';
        shadow.append(box);
      }
      box.style.left = `${r.left}px`;
      box.style.top = `${r.top}px`;
      box.style.width = `${r.width}px`;
      box.style.height = `${r.height}px`;
    }
    while (idx < boxes.length) boxes[idx++].remove();
  }

  function findSharedTargets({ selector, ruleSelector, fallbackSignature }) {
    if (ruleSelector) {
      try {
        return [...document.querySelectorAll(ruleSelector)].filter(el => !el.closest?.('[data-miyoo-overlay]'));
      } catch { return []; }
    }
    if (fallbackSignature) return matchFallbackSignature(fallbackSignature);
    const single = ctx.find(selector);
    return single ? [single] : [];
  }

  // 展开简写属性，保留混用长写与 !important 的内联声明。
  const shorthandParts = {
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

  const styleFamily = prop => ['border', 'borderWidth', 'borderColor'].includes(prop) ? 'border' : prop;
  const relatedShorthands = {
    border: ['border-color', 'border-width', 'border-style', 'border-top', 'border-right',
      'border-bottom', 'border-left', 'border-image'],
  };

  function variableShorthands(source, names) {
    if (!source || !/\bvar\s*\(/i.test(source)) return [];
    const declarations = [];
    let start = 0;
    let depth = 0;
    // 只按顶层分号切分，跳过字符串、注释、转义及函数参数。
    const boundaries = source.matchAll(/\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|[()[\]{};]/g);
    function collect(end) {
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

  function snapshotInline(style, family, source) {
    const css = properties[family];
    const shorthands = [css, ...(relatedShorthands[family] ?? [])];
    const parts = shorthandParts[family];
    const names = parts ? [...shorthands, ...parts] : [css];
    // 含变量的简写会将长写留在 CSSOM 的待替换状态，需要保留原始简写。
    const read = name => [name, style.getPropertyValue(name), style.getPropertyPriority(name)];
    const longhands = (parts ?? names).map(read);
    const variables = parts ? shorthands.map(read).filter(([, value]) => /\bvar\s*\(/i.test(value)) : [];
    const pending = parts && Array.from(style, (_, index) => style.item(index))
      .some(name => parts.includes(name) && !style.getPropertyValue(name));
    // Chrome 的 CSSOM 在变量简写被部分长写覆盖时返回空值，原声明仍可从初始内联文本取回。
    const raw = pending ? variableShorthands(source, shorthands) : [];
    return { names, declarations: [...(raw.length ? raw : variables), ...longhands.filter(([, value]) => value)] };
  }

  function restore(style, { names, declarations }) {
    for (const name of names) style.removeProperty(name);
    for (const [name, value, priority] of declarations) style.setProperty(name, value, priority);
  }

  const styleEntries = new Map();

  function applyStyles({ selector, patch = {}, reset = false }, element = ctx.find(selector), replay = false, overwritten = []) {
    if (!element?.style) return null;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('样式草稿格式无效');
    const entries = Object.entries(patch);
    const style = element.style;
    const computed = getComputedStyle(element);
    function validValue(css, value) {
      if (typeof value !== 'string' || unsafeValue.test(value) || !CSS.supports(css, value)) return false;
      if (!/\bvar\s*\(/i.test(value)) return true;
      const name = tokenReference.exec(value.trim())?.[1];
      if (!name) return false;
      const resolved = computed.getPropertyValue(name).trim();
      return resolved !== '' && !unsafeValue.test(resolved) && !/\bvar\s*\(/i.test(resolved) && CSS.supports(css, resolved);
    }
    for (const [prop, value] of entries) {
      if (!Object.hasOwn(properties, prop) || (value !== null && value !== '' &&
          !validValue(properties[prop], value))) throw new Error('样式值或属性无效：' + prop);
    }
    const { tracked, inline, source } = originals.get(element) ??
      { tracked: new Map(), inline: new Map(), source: element.getAttribute('style') };
    for (const family of overwritten) {
      const baseline = inline.get(family);
      const prior = new Map(baseline.declarations.map(([name, value, priority]) => [name, [value, priority]]));
      const expected = new Map(originals.get(element).expected.get(family).map(([name, value, priority]) => [name, [value, priority]]));
      const declarations = baseline.names.flatMap(name => {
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
      if (inline.has(family)) restore(style, inline.get(family));
    }
    // 相互覆盖的简写与长写共享内联基线，撤销一项后重放同组仍生效的草稿。
    for (const [prop, value] of updates) {
      const family = styleFamily(prop);
      if (!value) {
        tracked.delete(prop);
        continue;
      }
      if (!inline.has(family)) inline.set(family, snapshotInline(style, family, source));
      const before = tracked.get(prop)?.before ?? computed.getPropertyValue(properties[prop]);
      tracked.set(prop, { before, value });
    }
    for (const family of affected) {
      const group = [...tracked].filter(([prop]) => styleFamily(prop) === family);
      // 兼容旧版 border 草稿，颜色与宽度的显式修改优先。
      group.sort(([a], [b]) => Number(b === 'border') - Number(a === 'border'));
      for (const [prop, { before, value }] of group) {
        const css = properties[prop];
        style.setProperty(css, value, 'important');
        const hasToken = tokenReference.test(value.trim());
        if (!hasToken && group.length === 1 && computed.getPropertyValue(css) === before) {
          restore(style, inline.get(family));
          tracked.delete(prop);
        }
      }
      if (!group.some(([prop]) => tracked.has(prop))) inline.delete(family);
    }
    if (tracked.size) {
      const expected = new Map([...inline].map(([family, { names }]) =>
        [family, names.map(name => [name, style.getPropertyValue(name), style.getPropertyPriority(name)])]));
      originals.set(element, { tracked, inline, source, expected });
      if (!replay) styleEntries.set(selector, { element, route: ctx.cleanURL(),
        properties: Object.fromEntries([...tracked].map(([prop, info]) => [prop, info.value])) });
      modified.add(element);
    } else {
      modified.delete(element);
      originals.delete(element);
      if (!replay || styleEntries.get(selector)?.element === element) styleEntries.delete(selector);
    }
    ctx.renderOverlay();
    if (replay) return;
    const snapshot = ctx.describe(element, selector);
    return { element: snapshot, changes: [...tracked].map(([prop, { before, value }]) => {
      const token = tokenReference.exec(value.trim());
      return {
        prop, before, after: snapshot.styles[prop].computed, value,
        ...(token && { token: { reference: token[0], value: computed.getPropertyValue(token[1]).trim() } }),
      };
    }) };
  }

  function resetAllStyles() {
    for (const element of modified) {
      for (const original of originals.get(element).inline.values()) restore(element.style, original);
      originals.delete(element);
    }
    modified.clear();
    styleEntries.clear();
    clearSharedOutlines();
    for (const record of ctx.nestedFrames.values()) ctx.nestedPost(record, BRIDGE_COMMANDS.RESET_ALL_STYLES);
    ctx.renderOverlay();
  }

  function reconcileStyles() {
    const route = ctx.cleanURL();
    for (const [selector, entry] of styleEntries) {
      const el = entry.route === route ? ctx.find(selector) : null;
      const previous = originals.get(entry.element);
      if (entry.element !== el && previous) {
        for (const original of previous.inline.values()) restore(entry.element.style, original);
        originals.delete(entry.element);
        modified.delete(entry.element);
      }
      // 跨路由修改由宿主按完整页面身份回放；桥只跟踪当前路由的 DOM 重建。
      if (entry.route !== route) {
        styleEntries.delete(selector);
        continue;
      }
      if (!el?.style || el.closest('script,style,link')) continue;
      const current = originals.get(el);
      const overwritten = [...current?.expected ?? []].filter(([, declarations]) => declarations.some(
        ([name, value, priority]) => el.style.getPropertyValue(name) !== value || el.style.getPropertyPriority(name) !== priority));
      if (current && !overwritten.length) continue;
      try {
        applyStyles({ selector, patch: entry.properties }, el, true, overwritten.map(([family]) => family));
        entry.element = el;
      } catch { /* 页面令牌变化时，继续校验其它元素的草稿。 */ }
    }
  }
  let pendingStyleUpdate = 0;
  function scheduleStyles() {
    if (pendingStyleUpdate) return;
    pendingStyleUpdate = requestAnimationFrame(() => { pendingStyleUpdate = 0; reconcileStyles(); });
  }

  ctx.applyStyles = applyStyles;
  ctx.resetAllStyles = resetAllStyles;
  ctx.reconcileStyles = reconcileStyles;
  ctx.scheduleStyles = scheduleStyles;
  ctx.hasStyleEntries = () => styleEntries.size > 0;
  ctx.resolveEffectiveRule = resolveEffectiveRule;
  ctx.findSharedTargets = findSharedTargets;
  ctx.clearSharedOutlines = clearSharedOutlines;
  ctx.renderSharedOutlines = renderSharedOutlines;
  ctx.repositionSharedOutlines = repositionSharedOutlines;
}
