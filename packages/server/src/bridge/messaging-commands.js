// @ts-check
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';

/**
 * @param {any} ctx
 * @param {any} localPayload
 */
function applyStylesLocal(ctx, localPayload) {
  const { cleanURL, selection, getStyles } = ctx;
  const styles = getStyles();
  if (localPayload.expected) {
    const { route, tag, text } = localPayload.expected;
    if (route !== undefined && route !== cleanURL()) return null;
    const target = selection.find(localPayload.selector);
    if (!target || target.localName !== tag || selection.describe(target, localPayload.selector, false)?.text !== text) {
      return null;
    }
  }
  const { route: _route, expected: _expected, ruleSelector, fallbackSignature, highlightShared, ...patch } = localPayload;
  if (ruleSelector || fallbackSignature) {
    const targets = styles.findSharedTargets({ selector: patch.selector, ruleSelector, fallbackSignature });
    const foundPrimary = selection.find(patch.selector);
    const primaryEl = foundPrimary && targets.includes(foundPrimary) ? foundPrimary : null;
    const primaryResult = primaryEl ? styles.applyStyles(patch, primaryEl) : null;
    for (const el of targets) if (el !== primaryEl) styles.applyStyles(patch, el, true);
    if (highlightShared) styles.renderSharedOutlines(targets, primaryEl);
    else if (highlightShared === false) styles.clearSharedOutlines();
    return { ...(primaryResult || {}), applied: true, affectedCount: targets.length };
  }
  if (highlightShared === false) styles.clearSharedOutlines();
  return styles.applyStyles(patch);
}

/** @param {any} ctx */
export function createMessagingCommands(ctx) {
  const {
    state, cleanURL, selection, nested, getNestedFrames,
    getStyles, getMeasure, anchors, anchorReplay, snapshot,
    snapshotMod, navigation, container, loginMonitor, updatePage,
  } = ctx;

  // 注意：变量名 commands 供 check-bridge-contract.mjs 静态校验全部已登记指令
  /** @type {Record<string, (payload: any) => any>} */
  const commands = {
    [BRIDGE_COMMANDS.SET_INSPECT_MODE]: (/** @type {any} */ { active }) => {
      if (active) { getStyles(); getMeasure(); }
      return selection.changeCanvasTool(active ? 'edit' : 'preview');
    },
    [BRIDGE_COMMANDS.SET_CANVAS_TOOL](/** @type {any} */ { tool, preserveSelection }) {
      if (!['preview', 'edit', 'comment'].includes(tool)) throw new Error('画布工具无效');
      if (tool === 'edit') { getStyles(); getMeasure(); }
      selection.changeCanvasTool(tool, { preserveSelection });
    },
    [BRIDGE_COMMANDS.CANVAS_ZOOM_SHORTCUTS]: (/** @type {any} */ { active }) => nested.setCanvasZoomShortcuts(active === true),
    [BRIDGE_COMMANDS.CANVAS_SPACE]: (/** @type {any} */ { active }) => selection.setSpaceOverlay(active === true),
    [BRIDGE_COMMANDS.CANVAS_PICK]: (/** @type {any} */ { active }) => selection.setCanvasPick(active === true),
    [BRIDGE_COMMANDS.CLEAR_HOVER]() {
      selection.setCanvasHover(null);
      for (const record of getNestedFrames().values()) nested.nestedPost(record, BRIDGE_COMMANDS.CLEAR_HOVER);
    },
    [BRIDGE_COMMANDS.CANVAS_METRICS](/** @type {any} */ { active, metrics }) {
      if (!metrics || !(metrics.sx > 0 && metrics.sy > 0 && metrics.dpr > 0)) return;
      state.canvasInteractive = active === true;
      state.canvasMetrics = metrics;
      if (!state.canvasInteractive) selection.setCanvasHover(null);
      if (!selection.pointerEnabled()) selection.clearCommentPointer();
      for (const record of getNestedFrames().values()) {
        nested.nestedPost(record, BRIDGE_COMMANDS.CANVAS_METRICS, { active: state.canvasInteractive, metrics: nested.nestedMetrics(record) });
      }
      selection.renderOverlay();
    },
    [BRIDGE_COMMANDS.CANVAS_SELECT_PARENT]: () => (state.activeNested
      ? nested.nestedRequest(state.activeNested, BRIDGE_COMMANDS.CANVAS_SELECT_PARENT)
      : selection.selectForEdit(state.editTarget?.parentElement)),
    [BRIDGE_COMMANDS.PICK_AT]: (/** @type {any} */ { x, y }) => selection.selectForEdit(selection.targetAt(x, y)),
    [BRIDGE_COMMANDS.SELECT_ELEMENT]: (/** @type {any} */ payload) => nested.viaNested(BRIDGE_COMMANDS.SELECT_ELEMENT, payload, (/** @type {any} */ { selector }) => {
      const element = selection.find(selector);
      element?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      return selection.selectForEdit(element, selector, true);
    }),
    [BRIDGE_COMMANDS.MEASURE_ELEMENT]: (/** @type {any} */ payload) =>
      nested.viaNested(BRIDGE_COMMANDS.MEASURE_ELEMENT, payload, (/** @type {any} */ p) => getMeasure().measureElement(p)),
    [BRIDGE_COMMANDS.CLEAR_SELECTION]: () => selection.clearSelection?.(),
    [BRIDGE_COMMANDS.APPLY_STYLES]: (/** @type {any} */ payload) => {
      getStyles();
      if (payload.route !== undefined && cleanURL() !== payload.route) return null;
      if (payload.expected && payload.expected.route !== undefined && payload.expected.route !== cleanURL()) return null;
      const isNestedTarget = Boolean(payload.selector?.startsWith?.('miyoo-frame:'));
      const forwarded = isNestedTarget
        ? { ...payload, route: undefined, ...(payload.expected ? { expected: { ...payload.expected, route: undefined } } : {}) }
        : payload;
      return nested.viaNested(BRIDGE_COMMANDS.APPLY_STYLES, forwarded, (/** @type {any} */ p) => applyStylesLocal(ctx, p));
    },
    [BRIDGE_COMMANDS.RESOLVE_SHARED_STYLE]: (/** @type {any} */ payload) => {
      getStyles();
      return nested.viaNested(
        BRIDGE_COMMANDS.RESOLVE_SHARED_STYLE,
        payload,
        (/** @type {any} */ { selector, prop }) => {
          const el = selection.find(selector);
          return el ? getStyles().resolveEffectiveRule(el, prop) : { mode: 'single', reason: 'no-element', count: 1 };
        },
      );
    },
    [BRIDGE_COMMANDS.CLEAR_SHARED_OUTLINES]: () => getStyles().clearSharedOutlines?.(),
    [BRIDGE_COMMANDS.RESET_ALL_STYLES]: () => getStyles().resetAllStyles?.(),
    [BRIDGE_COMMANDS.SYNC_ANCHORS]: (/** @type {any} */ payload) => anchors.syncAnchors?.(payload),
    [BRIDGE_COMMANDS.SYNC_LINK_ANCHORS]: (/** @type {any} */ payload) => anchors.syncLinkAnchors?.(payload),
    [BRIDGE_COMMANDS.CAPTURE_ANCHOR](/** @type {any} */ { x, y }) {
      const el = selection.targetAt(x, y);
      return el ? anchors.context(el, x, y) : null;
    },
    [BRIDGE_COMMANDS.FOCUS_ANCHOR]: (/** @type {any} */ { note, request }) => anchors.focus(note, request),
    [BRIDGE_COMMANDS.RESTORE_ANCHOR_V2]: (/** @type {any} */ payload) => nested.viaNested(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, payload, anchorReplay.restoreAnchorV2),
    [BRIDGE_COMMANDS.PING]: () => 'pong',
    [BRIDGE_COMMANDS.GET_STATE]: snapshot,
    [BRIDGE_COMMANDS.CAPTURE_SNAPSHOT]: (/** @type {any} */ payload) => snapshotMod.captureSnapshot?.(payload),
    [BRIDGE_COMMANDS.NAVIGATE](/** @type {any} */ { action }) {
      if (!Object.hasOwn(navigation.navigation, action)) throw new Error('导航操作无效');
      if (action === 'back' && state.stackEnabled) { setTimeout(() => navigation.performLayerBack(), 0); return; }
      setTimeout(navigation.navigation[action], 0);
    },
    [BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION]: (/** @type {any} */ payload) =>
      nested.viaNested(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, payload, navigation.probeElementNavigation),
    [BRIDGE_COMMANDS.SCROLL_TO](/** @type {any} */ { x, y, restoreRoute }) {
      if (restoreRoute !== undefined && (cleanURL() !== restoreRoute || window.scrollX || window.scrollY)) {
        return { scrollX: window.scrollX, scrollY: window.scrollY };
      }
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('滚动坐标无效');
      window.scrollTo({ left: x, top: y, behavior: 'instant' });
      updatePage();
      return { scrollX: window.scrollX, scrollY: window.scrollY };
    },
    [BRIDGE_COMMANDS.SET_THEME](/** @type {any} */ { theme }) {
      if (typeof theme !== 'string') throw new Error('主题无效');
      state.boardTheme = theme === 'dark' ? 'dark' : 'light';
      if (typeof CustomEvent === 'function') window.dispatchEvent?.(new CustomEvent('miyoo:theme', { detail: { theme } }));
      container.scheduleStatusSample?.();
    },
    [BRIDGE_COMMANDS.CHECK_AUTH_STATE]: () => loginMonitor.checkAuthState?.() ?? { hasLoginCookie: null, route: cleanURL() },
  };

  return commands;
}
