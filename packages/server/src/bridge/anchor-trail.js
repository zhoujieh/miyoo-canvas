// @ts-check
import {
  MAX_ANCHOR_TRAIL_STEPS,
  normalizeAnchorRouteKey,
  sanitizeAnchorRoute,
} from '@miyoo/schema/element-anchor';

const OVERLAY_SELECTOR = '[role="dialog"],[aria-modal="true"],dialog[open],[popover]:popover-open,[class*="modal"],[class*="Modal"],[class*="drawer"],[class*="Drawer"],[class*="popup"],[class*="Popup"],[class*="sheet"],[class*="Sheet"]';
const UNSAFE_TEXT_RE = /保存|提交|确认支付|删除|清空|发送|发放|下单|购买|充值|启用|停用|退出|登录/;

/** @param {Element | null | undefined} el */
const readLabelText = el => (el?.getAttribute?.('aria-label') || el?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 160);

/** @param {(el: Element) => boolean} visible */
export function getVisibleOverlays(visible) {
  return [...document.querySelectorAll(OVERLAY_SELECTOR)].filter(visible);
}

/** @param {any} el */
export function isUnsafeReplayTarget(el) {
  return Boolean(
    el?.closest?.('form')
    || el?.hasAttribute?.('form')
    || String(el?.type ?? '').toLowerCase() === 'submit'
    || UNSAFE_TEXT_RE.test(readLabelText(el)),
  );
}

/**
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {any} step
 */
export function pushAnchorTrailStep(state, step) {
  if (!Array.isArray(state.trail)) state.trail = [];
  const last = state.trail[state.trail.length - 1];
  if (
    last
    && last.kind === step.kind
    && last.route === step.route
    && last.target?.css === step.target?.css
  ) {
    return;
  }
  state.trail.push(step);
  if (state.trail.length > MAX_ANCHOR_TRAIL_STEPS) {
    state.trail = state.trail.slice(-MAX_ANCHOR_TRAIL_STEPS);
  }
}

/**
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {() => string} cleanURL
 * @param {{ prevRoute?: string, nextRoute?: string, meta?: any }} opts
 */
export function recordAnchorRouteTransition(state, cleanURL, { prevRoute, nextRoute, meta = null }) {
  const cleanNext = sanitizeAnchorRoute(nextRoute ?? cleanURL());
  if (prevRoute === cleanNext && !meta?.target && !meta?.overlay) return;
  const pending = state.pendingClick && (Date.now() - state.pendingClick.ts < 500) ? state.pendingClick : null;
  const target = meta?.target ?? pending?.target ?? null;
  const overlay = meta?.overlay ?? null;
  const last = Array.isArray(state.trail) ? state.trail[state.trail.length - 1] : null;
  if (last && last.kind === 'navigate' && normalizeAnchorRouteKey(last.route) === normalizeAnchorRouteKey(cleanNext)) {
    if (target && !last.target) {
      last.target = target;
      last.replayable = true;
    }
    if (overlay && !last.overlay) last.overlay = overlay;
    return;
  }
  if (prevRoute === cleanNext) return;
  pushAnchorTrailStep(state, {
    kind: 'navigate',
    route: cleanNext,
    target,
    ...(overlay ? { overlay } : {}),
    replayable: Boolean(target),
    ts: Date.now(),
  });
}

/**
 * @param {{
 *   cleanURL: () => string,
 *   state: import('./bridge-env.d.ts').BridgeState,
 *   locator: (el: Element) => any,
 *   visible: (el: Element) => boolean,
 *   pushTrailStep?: (step: any) => void,
 *   recordRouteTransition?: (prev: string, next: string, meta?: any) => void,
 * }} ctx
 */
export function installDisclosureTrailTracker(ctx) {
  const { cleanURL, state, locator, visible, pushTrailStep, recordRouteTransition } = ctx;
  state.trail = [];
  state.lastRoute = cleanURL();

  /**
   * @param {() => void} callback
   * @param {number} delay
   */
  function scheduleDisclosure(callback, delay) {
    const action = ++state.disclosureAction;
    setTimeout(() => {
      if (action === state.disclosureAction) callback();
    }, delay);
  }

  document.addEventListener('click', e => {
    if (state.mode || state.restoring || state.probingNavigation || e.composedPath().includes(state.host) || !e.isTrusted) return;
    const rawTarget = /** @type {Element | null} */ (e.target);
    const el = rawTarget?.closest?.('button,a,summary,[role="button"],[role="tab"],[aria-controls],[aria-expanded],[aria-haspopup],[tabindex]') || rawTarget;
    if (!el || isUnsafeReplayTarget(el)) return;
    const before = new Set(getVisibleOverlays(visible));
    const route = cleanURL();
    const target = locator(el);
    state.pendingClick = { target, route: sanitizeAnchorRoute(route), ts: Date.now() };
    const wasExpanded = el.getAttribute?.('aria-expanded');
    const roleAttr = el.getAttribute?.('role');
    const isSummary = el.tagName === 'SUMMARY';
    const hasPopup = el.hasAttribute?.('aria-haspopup') || el.hasAttribute?.('popovertarget');
    scheduleDisclosure(() => {
      const currentRoute = cleanURL();
      const opened = getVisibleOverlays(visible).filter(x => !before.has(x));
      if (route !== currentRoute) {
        const openedOverlay = opened.length ? locator(opened[opened.length - 1]) : null;
        recordRouteTransition?.(sanitizeAnchorRoute(route), sanitizeAnchorRoute(currentRoute), {
          target,
          overlay: openedOverlay,
        });
        state.lastRoute = currentRoute;
        state.pendingClick = null;
        return;
      }
      state.pendingClick = null;
      if (opened.length) {
        const openedEl = opened[opened.length - 1];
        const kind = openedEl.matches?.('[popover]:popover-open') || hasPopup ? 'popover' : 'disclosure';
        pushTrailStep?.({
          kind,
          route: sanitizeAnchorRoute(currentRoute),
          target,
          overlay: locator(openedEl),
          replayable: true,
          ts: Date.now(),
        });
      } else if (roleAttr === 'tab' || el.hasAttribute?.('aria-selected')) {
        pushTrailStep?.({ kind: 'tab', route: sanitizeAnchorRoute(currentRoute), target, replayable: true, ts: Date.now() });
      } else if (isSummary || (wasExpanded !== null && el.getAttribute?.('aria-expanded') !== wasExpanded)) {
        pushTrailStep?.({ kind: 'accordion', route: sanitizeAnchorRoute(currentRoute), target, replayable: true, ts: Date.now() });
      } else if (hasPopup) {
        pushTrailStep?.({ kind: 'popover', route: sanitizeAnchorRoute(currentRoute), target, replayable: true, ts: Date.now() });
      }
    }, 180);
  }, true);
}
