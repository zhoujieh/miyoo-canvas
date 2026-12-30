// @ts-check

/**
 * @param {any} element
 * @param {(rawUrl: string, options?: any) => any} validateSafeSameOriginTarget
 */
function checkStaticAnchorProbe(element, validateSafeSameOriginTarget) {
  const staticAnchor = element.closest?.('a[href], area[href]') ?? null;
  if (!staticAnchor) return null;
  if (staticAnchor.hasAttribute('download')) {
    return { status: 'blocked', reason: 'download', source: 'anchor' };
  }
  const checked = validateSafeSameOriginTarget(staticAnchor.getAttribute('href') ?? '');
  if (checked.ok) {
    return { status: 'captured', url: checked.url, path: checked.path, source: 'anchor' };
  }
  if (checked.reason === 'unsafe-protocol' || checked.reason === 'cross-origin' || checked.reason === 'credentials') {
    return { status: 'blocked', reason: checked.reason, source: 'anchor' };
  }
  return null;
}

/**
 * @param {any} ctx
 * @param {{ selector?: string, timeoutMs?: number }} [payload]
 */
export function runProbeElementNavigation(ctx, { selector, timeoutMs } = {}) {
  const { state, find, validateSafeSameOriginTarget, origReplaceState, later, unlater } = ctx;
  if (state.navProbe) return Promise.resolve({ status: 'busy' });
  const element = find(selector || '');
  if (!element || !element.isConnected) return Promise.resolve({ status: 'not-found' });

  const staticResult = checkStaticAnchorProbe(element, validateSafeSameOriginTarget);
  if (staticResult) return Promise.resolve(staticResult);

  const waitMs = Math.min(1500, Math.max(50, Number.isFinite(Number(timeoutMs)) ? Math.round(Number(timeoutMs)) : 450));
  const initialHref = location.href;
  const initialState = history?.state;

  return new Promise(resolve => {
    let settled = false;
    let dispatching = false;
    let teardownScheduled = false;
    let cleanedUp = false;
    /** @type {any} */ let settledResult = null;
    /** @type {any} */ let timer = 0;

    /** @param {any} event */
    const onDocClick = event => {
      if (!state.navProbe || event.defaultPrevented) return;
      const anchor = event.target?.closest?.('a[href], area[href]');
      if (!anchor) return;
      if (event.cancelable) event.preventDefault();
      state.navProbe.capture(anchor.getAttribute('href') ?? '', 'anchor', { hasDownload: anchor.hasAttribute('download') });
    };
    /** @param {Event} event */
    const onDocSubmit = event => { if (state.navProbe && event.cancelable) event.preventDefault(); };
    const onHashChange = () => {
      if (!state.navProbe) return;
      const nextHref = location.href;
      if (origReplaceState && nextHref !== initialHref) {
        try { origReplaceState.call(history, initialState, '', initialHref); } catch { /* 忽略 */ }
      }
      state.navProbe.capture(nextHref, 'hashchange');
    };
    function teardown() {
      if (cleanedUp) return;
      cleanedUp = true;
      unlater(timer);
      timer = 0;
      document.removeEventListener?.('click', onDocClick);
      document.removeEventListener?.('submit', onDocSubmit);
      window.removeEventListener?.('hashchange', onHashChange, true);
      window.removeEventListener?.('pagehide', onPageHide);
      state.navProbe = null;
      state.probingNavigation = false;
    }
    const complete = () => { if (!cleanedUp) { teardown(); resolve(settledResult ?? { status: 'none' }); } };
    const scheduleComplete = () => {
      if (!teardownScheduled && !cleanedUp) {
        teardownScheduled = true;
        Promise.resolve().then(complete);
      }
    };
    /**
     * @param {any} result
     * @param {{ immediate?: boolean }} [options]
     */
    function finish(result, { immediate = false } = {}) {
      if (!settled) {
        settled = true;
        settledResult = result;
        unlater(timer);
        timer = 0;
      }
      if (immediate) complete();
      else if (!dispatching) scheduleComplete();
    }
    const onPageHide = () => finish({ status: 'none' }, { immediate: true });

    state.navProbe = {
      capture(/** @type {string} */ rawUrl, /** @type {string} */ source, /** @type {Record<string, any>} */ opts = {}) {
        if (settled) return;
        const checked = validateSafeSameOriginTarget(rawUrl, { ...opts, currentHref: initialHref });
        if (checked.ok) finish({ status: 'captured', url: checked.url, path: checked.path, source });
        else if (checked.reason !== 'same-page') finish({ status: 'blocked', reason: checked.reason, source });
      },
    };
    document.addEventListener?.('click', onDocClick);
    document.addEventListener?.('submit', onDocSubmit);
    window.addEventListener?.('hashchange', onHashChange, true);
    window.addEventListener?.('pagehide', onPageHide);
    timer = later(() => finish({ status: 'none' }, { immediate: true }), waitMs);

    state.probingNavigation = true;
    dispatching = true;
    try {
      if (typeof element.click === 'function') element.click();
      else element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    } catch { /* 忽略页面点击异常 */ } finally {
      dispatching = false;
      state.probingNavigation = false;
      if (settled && !cleanedUp) scheduleComplete();
    }
  });
}
