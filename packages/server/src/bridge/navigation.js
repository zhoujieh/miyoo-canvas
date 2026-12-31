// @ts-check
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { createLayerAndShadowHistory } from './navigation-layer-history.js';
import { createExpandableController } from './navigation-policy.js';
import { runProbeElementNavigation } from './navigation-probe.js';

/** @param {any} ctx */
function installHistoryAndScrollHooks(ctx) {
  const { state, tracker, updatePage, onScroll, origHistoryBack, origHistoryGo, performLayerBack, backWithoutLayerHistory, signal } = ctx;
  let inHistoryCall = 0;

  for (const name of ['scroll', 'resize', 'hashchange', 'popstate', 'toggle', 'close']) {
    window.addEventListener(name, () => {
      if (name === 'hashchange' && state.navProbe) return;
      if (name === 'scroll') onScroll?.();
      updatePage();
    }, { capture: true, passive: true });
  }
  window.addEventListener('pageshow', event => { if (event?.persisted) tracker.shadowSync(); }, { capture: true, passive: true });
  window.addEventListener('popstate', event => tracker.onPopState(event?.state ?? history?.state), { capture: true, passive: true });
  window.addEventListener('hashchange', () => { if (!state.navProbe) tracker.onHashChange(); }, { capture: true, passive: true });

  for (const name of /** @type {const} */ (['pushState', 'replaceState'])) {
    const original = history[name];
    if (typeof original !== 'function') continue;
    history[name] = function (/** @type {any} */ historyState, /** @type {any} */ unused, /** @type {any} */ url) {
      if (state.navProbe) {
        if (arguments.length > 2 && url !== undefined && url !== null) state.navProbe.capture(String(url), `history.${name}`);
        return undefined;
      }
      inHistoryCall += 1;
      try {
        /** @type {ArrayLike<any>} */ let nextArgs = arguments;
        const tracking = tracker.layerTracking();
        const assignedSeq = tracking ? tracker.allocateSeqForWrite(name) : 0;
        if (tracking && tracker.canStampState(historyState)) {
          nextArgs = [tracker.stampLayerSeq(historyState, assignedSeq), unused, ...(arguments.length > 2 ? [url] : [])];
        }
        const result = Reflect.apply(original, this, nextArgs);
        if (name === 'pushState') tracker.shadowPush(tracker.layerHref());
        else {
          tracker.shadowTrail.items[tracker.shadowTrail.cursor] = tracker.layerHref();
          tracker.persistShadowTrail();
        }
        if (tracking) tracker.recordLayerWrite(name, assignedSeq);
        updatePage();
        return result;
      } finally {
        inHistoryCall -= 1;
      }
    };
  }

  if (origHistoryBack) history.back = function () { return performLayerBack(arguments); };
  if (origHistoryGo) {
    history.go = function (delta) {
      if (typeof delta === 'number' && delta < 0) {
        const steps = tracker.layerBackSteps();
        if (-delta > steps) {
          if (delta === -1) backWithoutLayerHistory();
          else if (steps === 0 && !(state.stackEnabled === true && state.hasStackParent)) signal(BRIDGE_PAGE_TYPES.BACK_BOUNDARY);
          return;
        }
      }
      return Reflect.apply(origHistoryGo, this, arguments);
    };
  }

  return () => inHistoryCall > 0;
}

/** @param {any} ctx */
function installStackInterceptors(ctx) {
  const { state, expandable, presentationOf, signal, updatePage, isInHistoryCall } = ctx;

  document.addEventListener?.('click', event => {
    if (state.navProbe || !state.binding || !state.stackEnabled || (state.canvasTool !== 'preview' && !state.restoring) || event.defaultPrevented) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = /** @type {any} */ (event.target)?.closest?.('a[href]');
    if (!anchor) return;
    const classified = expandable.classifyStackNavigation(anchor.getAttribute('href'), anchor.getAttribute('target'), {
      hasDownload: anchor.hasAttribute('download'),
    });
    if (!classified.intercept) return;
    event.preventDefault();
    if (state.restoring) state.lastRestoredStackPushUrl = classified.url ?? null;
    signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: presentationOf(classified.url) });
  });

  if (typeof window.open === 'function') {
    const origOpen = window.open;
    window.open = function (url, target, ...rest) {
      if (state.navProbe) {
        state.navProbe.capture(typeof url === 'string' ? url : String(url ?? ''), 'window.open');
        return null;
      }
      if (state.binding && state.stackEnabled) {
        const classified = expandable.classifyStackNavigation(typeof url === 'string' ? url : String(url ?? ''), target);
        if (classified.intercept) {
          signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: presentationOf(classified.url) });
          return null;
        }
      }
      return Reflect.apply(origOpen, this, [url, target, ...rest]);
    };
  }

  window.navigation?.addEventListener?.('navigate', event => {
    if (state.navProbe) {
      if (event.navigationType === 'traverse' || event.navigationType === 'reload') return;
      if (event.cancelable) event.preventDefault();
      state.navProbe.capture(event.destination?.url ?? '', 'navigation', { hasDownload: Boolean(event.downloadRequest) });
      return;
    }
    if (!state.binding || !state.stackEnabled || isInHistoryCall()) return;
    if (!event.canIntercept || event.hashChange || event.formData || event.downloadRequest) return;
    if (event.navigationType === 'traverse' || event.navigationType === 'reload') return;
    const classified = expandable.classifyStackNavigation(event.destination?.url, '');
    if (!classified.intercept) return;
    event.preventDefault();
    signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: presentationOf(classified.url) });
  });
  window.navigation?.addEventListener?.('currententrychange', () => updatePage());
}

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {Record<string, any>} [deps]
 */
export function createNavigationModule(env, state, deps = {}) {
  const { script, boardId, miyooOverlaySelector, later, unlater } = env;
  const { signal, find, selectorOf, presentationOf, updatePage, onScroll } = deps;
  const navigation = { back: () => history.back(), forward: () => history.forward(), reload: () => location.reload() };
  const expandable = createExpandableController({ miyooOverlaySelector, state, selectorOf });
  const origHistoryBack = typeof history?.back === 'function' ? history.back : null;
  const origHistoryGo = typeof history?.go === 'function' ? history.go : null;
  const origReplaceState = typeof history?.replaceState === 'function' ? history.replaceState : null;
  const tracker = createLayerAndShadowHistory({ script, boardId, state, origReplaceState });

  /** @type {boolean | null} */ let publishedCanGoBack = null;
  /** @type {boolean | null} */ let publishedCanGoForward = null;

  const canGoBackInLayer = () => tracker.layerBackSteps() > 0;
  const backWithoutLayerHistory = () => {
    if (state.stackEnabled === true && state.hasStackParent) signal(BRIDGE_PAGE_TYPES.POP_PAGE);
    else signal(BRIDGE_PAGE_TYPES.BACK_BOUNDARY);
  };

  /** @param {ArrayLike<any>} [args] */
  function performLayerBack(args = []) {
    if (canGoBackInLayer()) return origHistoryBack ? Reflect.apply(origHistoryBack, history, args) : navigation.back();
    backWithoutLayerHistory();
    return undefined;
  }

  function publishNavigationState() {
    if (!state.binding) return;
    const nextBack = canGoBackInLayer();
    const nextForward = tracker.canGoForward();
    if (nextBack !== publishedCanGoBack || nextForward !== publishedCanGoForward) {
      publishedCanGoBack = nextBack;
      publishedCanGoForward = nextForward;
      signal(BRIDGE_PAGE_TYPES.NAVIGATION_STATE, { canGoBack: nextBack, canGoForward: nextForward });
    }
  }

  const isInHistoryCall = installHistoryAndScrollHooks({
    state,
    tracker,
    updatePage,
    onScroll,
    origHistoryBack,
    origHistoryGo,
    performLayerBack,
    backWithoutLayerHistory,
    signal,
  });

  installStackInterceptors({
    state,
    expandable,
    presentationOf,
    signal,
    updatePage,
    isInHistoryCall,
  });

  /** @param {any} data */
  const applyNavigationSafeAreaUpdate = data => {
    if (typeof data.stackEnabled === 'boolean') {
      state.stackEnabled = data.stackEnabled && !state.isPc;
      state.stackDeclared = true;
      if (tracker.layerTracking()) tracker.adoptLayerHistory();
    }
    if (typeof data.hasStackParent === 'boolean') state.hasStackParent = data.hasStackParent;
    if (typeof data.themeParam === 'string') state.themeParam = data.themeParam;
  };

  return {
    navigation,
    ...expandable,
    probeElementNavigation: (/** @type {any} */ payload) => runProbeElementNavigation(
      { state, find, validateSafeSameOriginTarget: expandable.validateSafeSameOriginTarget, origReplaceState, later, unlater },
      payload,
    ),
    performLayerBack,
    publishNavigationState,
    applyNavigationSafeAreaUpdate,
  };
}
