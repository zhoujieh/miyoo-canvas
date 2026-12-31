// @ts-check
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import {
  applyInlineStylePatch,
  readOriginalInlineFromMap,
  restoreInline,
} from './styles-inline-patch.js';
import { createRuleWinnerResolver } from './styles-rule-winner.js';

function createSharedOutlinesController() {
  /** @type {HTMLDivElement | null} */
  let sharedOutlineLayer = null;
  /** @type {Element[] | null} */
  let sharedOutlineTargets = null;
  /** @type {Element | null} */
  let sharedOutlinePrimary = null;

  function clearSharedOutlines() {
    sharedOutlineTargets = null;
    sharedOutlinePrimary = null;
    if (sharedOutlineLayer) {
      sharedOutlineLayer.remove();
      sharedOutlineLayer = null;
    }
  }

  /**
   * @param {Element[]} targets
   * @param {Element | null} primaryEl
   */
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
    if (connected.length <= 1) {
      clearSharedOutlines();
      return;
    }
    const boxes = /** @type {HTMLElement[]} */ ([...shadow.querySelectorAll('.shared-outline')]);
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

  return { clearSharedOutlines, renderSharedOutlines, repositionSharedOutlines };
}

/**
 * @param {Pick<import('./bridge-env.d.ts').BridgeEnv, 'cleanURL'>} env
 * @param {Record<string, any>} deps
 */
export function createStylesModule(env, deps) {
  const { cleanURL } = env;
  const { find, describe, renderOverlay, getNestedFrames, nestedPost } = deps;
  const originals = new WeakMap();
  const modified = new Set();
  const styleEntries = new Map();

  const outlines = createSharedOutlinesController();
  const ruleWinner = createRuleWinnerResolver({
    readOriginalInline: (el, prop, cssProp) => readOriginalInlineFromMap(originals, el, prop, cssProp),
    find,
  });

  const patchCtx = { originals, modified, styleEntries, cleanURL, find, describe, renderOverlay };

  /**
   * @param {{ selector: string, patch?: Record<string, any>, reset?: boolean }} payload
   * @param {any} [element]
   * @param {boolean} [replay]
   * @param {string[]} [overwritten]
   */
  function applyStyles(payload, element, replay = false, overwritten = []) {
    return applyInlineStylePatch(patchCtx, { payload, element, replay, overwritten });
  }

  function resetAllStyles() {
    for (const element of modified) {
      const orig = originals.get(element);
      for (const original of orig.inline.values()) restoreInline(element.style, original);
      if (orig.textState) element.textContent = orig.textState.before;
      originals.delete(element);
    }
    modified.clear();
    styleEntries.clear();
    outlines.clearSharedOutlines();
    for (const record of getNestedFrames().values()) nestedPost(record, BRIDGE_COMMANDS.RESET_ALL_STYLES);
    renderOverlay();
  }

  function reconcileStyles() {
    const route = cleanURL();
    for (const [selector, entry] of styleEntries) {
      const el = entry.route === route ? find(selector) : null;
      const previous = originals.get(entry.element);
      if (entry.element !== el && previous) {
        for (const original of previous.inline.values()) restoreInline(entry.element.style, original);
        if (previous.textState) entry.element.textContent = previous.textState.before;
        originals.delete(entry.element);
        modified.delete(entry.element);
      }
      if (entry.route !== route) {
        styleEntries.delete(selector);
        continue;
      }
      if (!el?.style || el.closest('script,style,link')) continue;
      const current = originals.get(el);
      const overwritten = [...(current?.expected ?? [])].filter(([, declarations]) => declarations.some(
        (/** @type {[string, string, string]} */ [name, value, priority]) =>
          el.style.getPropertyValue(name) !== value || el.style.getPropertyPriority(name) !== priority,
      ));
      const textDrifted = Boolean(current?.textState && el.textContent !== current.textState.value);
      if (current && !overwritten.length && !textDrifted) continue;
      try {
        applyStyles({ selector, patch: entry.properties }, el, true, overwritten.map(([family]) => family));
        entry.element = el;
      } catch { /* 页面令牌变化时继续校验其余元素的草稿 */ }
    }
  }

  let pendingStyleUpdate = 0;
  function scheduleStyles() {
    if (pendingStyleUpdate) return;
    pendingStyleUpdate = requestAnimationFrame(() => {
      pendingStyleUpdate = 0;
      reconcileStyles();
    });
  }

  return {
    applyStyles,
    resetAllStyles,
    reconcileStyles,
    scheduleStyles,
    hasStyleEntries: () => styleEntries.size > 0,
    resolveEffectiveRule: ruleWinner.resolveEffectiveRule,
    findSharedTargets: ruleWinner.findSharedTargets,
    clearSharedOutlines: outlines.clearSharedOutlines,
    renderSharedOutlines: outlines.renderSharedOutlines,
    repositionSharedOutlines: outlines.repositionSharedOutlines,
  };
}
