// @ts-check
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {Record<string, any>} [deps]
 */
export function createNavigationModule(env, state, deps = {}) {
  const { script, miyooOverlaySelector, later, unlater } = env;
  const { signal, find, selectorOf, presentationOf, updatePage } = deps;
  const navigation = {
    back: () => history.back(),
    forward: () => history.forward(),
    reload: () => location.reload(),
  };

  let inHistoryCall = 0;
  /** @type {boolean | null} */
  let publishedCanGoBack = null;
  /** @type {boolean | null} */
  let publishedCanGoForward = null;
  const layerSeqKey = '__miyooLayerSeq';
  const origHistoryBack = typeof history?.back === 'function' ? history.back : null;
  const origHistoryGo = typeof history?.go === 'function' ? history.go : null;
  const origReplaceState = typeof history?.replaceState === 'function' ? history.replaceState : null;
  /** @param {any} historyState */
  const canStampState = historyState => historyState === null || historyState === undefined || (typeof historyState === 'object' && !Array.isArray(historyState));
  /** @param {any} historyState */
  const readLayerSeq = historyState => (historyState && typeof historyState === 'object' && typeof historyState[layerSeqKey] === 'number' ? historyState[layerSeqKey] : null);
  /**
   * @param {any} historyState
   * @param {number} seq
   */
  const stampLayerSeq = (historyState, seq) => (canStampState(historyState) ? { ...(historyState && typeof historyState === 'object' ? historyState : {}), [layerSeqKey]: seq } : historyState);
  let layerBaseSeq = 0;
  let layerCurrentSeq = 0;
  let layerNextSeq = 1;
  let layerAdopted = false;
  // 仅 App 页面栈需要内部层序号。服务端按与画布相同的规则在注入时同步声明是否启用页面栈
  // （data-miyoo-stack），保证首帧历史不丢；宿主随后下发的 stackEnabled 为最终准绳。
  // 普通网页、host:browser 与 navigation:single 的 history.state 全程原样透传。
  const stackHint = script?.dataset?.miyooStack === 'true' && !state.isPc;
  const layerTracking = () => !window.navigation && (state.stackDeclared ? state.stackEnabled : stackHint);
  function adoptLayerHistory() {
    if (layerAdopted) return;
    layerAdopted = true;
    const existingSeq = readLayerSeq(history?.state);
    if (existingSeq !== null) {
      layerBaseSeq = existingSeq;
      layerCurrentSeq = existingSeq;
      layerNextSeq = existingSeq + 1;
    } else if (origReplaceState && canStampState(history?.state)) {
      try { origReplaceState.call(history, stampLayerSeq(history.state, layerCurrentSeq), '', location.href); } catch { /* 忽略。 */ }
    }
  }
  if (layerTracking()) adoptLayerHistory();
  const privateParamTokens = new Set([
    'token', 'auth', 'authorization', 'session', 'sid', 'ticket',
    'password', 'passwd', 'secret', 'signature', 'sign', 'code', 'key', 'credential',
  ]);
  /**
   * @param {string} name
   * @param {string} activeThemeParam
   */
  function isPrivateParamName(name, activeThemeParam) {
    if (typeof name !== 'string' || !name) return false;
    if (/^__miyoo/i.test(name)) return true;
    if (activeThemeParam && name === activeThemeParam) return true;
    const tokenized = name
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
      .toLowerCase()
      .split(/[_-]+/)
      .filter(Boolean);
    return tokenized.some(part => privateParamTokens.has(part));
  }
  /**
   * @param {unknown} rawHref
   * @param {unknown} targetAttr
   * @param {{ currentHref?: string, origin?: string, themeParam?: string, hasDownload?: boolean }} [options]
   */
  function classifyStackNavigation(rawHref, targetAttr, options = {}) {
    const currentHref = options.currentHref ?? location.href;
    const activeOrigin = options.origin ?? window.origin;
    const activeThemeParam = options.themeParam ?? state.themeParam;
    if (!rawHref || typeof rawHref !== 'string' || options.hasDownload) return { intercept: false };
    const normalizedTarget = typeof targetAttr === 'string' ? targetAttr.trim().toLowerCase() : '';
    if (normalizedTarget && normalizedTarget !== '_self' && normalizedTarget !== '_blank') {
      return { intercept: false };
    }
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(rawHref)) return { intercept: false };
    let parsed, current;
    try {
      parsed = new URL(rawHref, currentHref);
      current = new URL(currentHref);
    } catch {
      return { intercept: false };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { intercept: false };
    if (parsed.username || parsed.password) return { intercept: false };
    if (!activeOrigin || activeOrigin === 'null' || parsed.origin !== activeOrigin) return { intercept: false };
    if (parsed.pathname === current.pathname && parsed.search === current.search) return { intercept: false };
    for (const [param] of parsed.searchParams) {
      if (isPrivateParamName(param, activeThemeParam)) return { intercept: false };
    }
    return { intercept: true, url: parsed.href };
  }

  const NON_EXPANDABLE_TAGS = new Set([
    'html', 'body', 'main', 'head', 'script', 'style', 'meta', 'link',
    'noscript', 'template', 'br', 'hr', 'iframe',
    'textarea', 'select', 'option', 'optgroup', 'label', 'fieldset', 'legend',
  ]);
  const EXPANDABLE_INPUT_TYPES = new Set(['button', 'submit', 'image']);
  const EXPANDABLE_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'option', 'treeitem']);

  /** @param {unknown} rawHref */
  function hasUnsafeOrNonHttpScheme(rawHref) {
    if (typeof rawHref !== 'string') return true;
    if (/[\u0000-\u001F\u007F]/.test(rawHref)) return true;
    const trimmed = rawHref.trim();
    if (!trimmed) return false;
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
    if (!schemeMatch) return false;
    const scheme = schemeMatch[1].toLowerCase();
    return scheme !== 'http' && scheme !== 'https';
  }

  /**
   * @param {any} element
   * @param {CSSStyleDeclaration} [computed]
   */
  function isExpandableElement(element, computed) {
    if (!element || element.nodeType !== 1 || !element.isConnected) return false;
    const tag = (element.localName || '').toLowerCase();
    if (!tag || NON_EXPANDABLE_TAGS.has(tag)) return false;
    if (element.hasAttribute?.('disabled') || element.getAttribute?.('aria-disabled') === 'true') return false;
    const style = computed ?? (typeof getComputedStyle === 'function' ? getComputedStyle(element) : null);
    if (style?.pointerEvents === 'none') return false;
    if (tag === 'input') {
      const inputType = (element.getAttribute?.('type') || element.type || 'text').toLowerCase();
      return EXPANDABLE_INPUT_TYPES.has(inputType);
    }
    if (tag === 'a' || tag === 'area') {
      if (!element.hasAttribute?.('href') || element.hasAttribute?.('download')) return false;
      const rawHref = element.getAttribute('href') ?? '';
      return !hasUnsafeOrNonHttpScheme(rawHref);
    }
    if (tag === 'button' || tag === 'summary') return true;
    const role = (element.getAttribute?.('role') || '').trim().toLowerCase();
    if (role && EXPANDABLE_ROLES.has(role)) return true;
    if (
      element.hasAttribute?.('onclick') ||
      typeof element.onclick === 'function' ||
      element.hasAttribute?.('data-href') ||
      element.hasAttribute?.('data-to') ||
      element.hasAttribute?.('data-url') ||
      element.hasAttribute?.('data-route')
    ) {
      return true;
    }
    const root = document.documentElement;
    const needsCursorBypass = Boolean(
      typeof getComputedStyle === 'function' &&
      root &&
      (root.dataset?.miyooCanvasTool === 'edit' || root.hasAttribute?.('data-miyoo-canvas-pick')),
    );
    let nativeCursor = style?.cursor ?? '';
    let parentCursor = '';
    if (needsCursorBypass) {
      root.setAttribute('data-miyoo-measuring-cursor', '');
      try {
        nativeCursor = getComputedStyle(element)?.cursor ?? '';
        parentCursor = element.parentElement ? (getComputedStyle(element.parentElement)?.cursor ?? '') : '';
      } finally {
        root.removeAttribute('data-miyoo-measuring-cursor');
      }
    } else if (element.parentElement && typeof getComputedStyle === 'function') {
      parentCursor = getComputedStyle(element.parentElement)?.cursor ?? '';
    }
    if (nativeCursor !== 'pointer') return false;
    if (parentCursor === 'pointer') return false;
    if (isOversizedExpandableContainer(element)) return false;
    return true;
  }

  const MAX_EXPANDABLE_ANCESTOR_DEPTH = 6;
  const STOP_EXPANDABLE_ANCESTOR_TAGS = new Set(['html', 'body', 'main']);
  const NON_BUBBLING_EXPANDABLE_TAGS = new Set(['textarea', 'select', 'option', 'optgroup', 'iframe']);

  /** @param {Element} node */
  function isOversizedExpandableContainer(node) {
    const rect = node.getBoundingClientRect?.();
    const viewportArea = Math.max(1, (window.innerWidth || 0) * (window.innerHeight || 0));
    return Boolean(rect && rect.width > 0 && rect.height > 0 && rect.width * rect.height >= viewportArea * 0.85);
  }

  /**
   * @param {any} rawTarget
   * @param {{ selector?: string, computed?: CSSStyleDeclaration }} [options]
   */
  function resolveExpandableTarget(rawTarget, { selector: initialSelector = '', computed: initialComputed } = {}) {
    if (!rawTarget || rawTarget.nodeType !== 1 || !rawTarget.isConnected) return null;
    if (rawTarget.closest?.(miyooOverlaySelector)) return null;
    const rawTag = (rawTarget.localName || '').toLowerCase();
    if (!rawTag || STOP_EXPANDABLE_ANCESTOR_TAGS.has(rawTag) || NON_BUBBLING_EXPANDABLE_TAGS.has(rawTag)) return null;
    if (rawTag === 'input') {
      const inputType = (rawTarget.getAttribute?.('type') || rawTarget.type || 'text').toLowerCase();
      if (!EXPANDABLE_INPUT_TYPES.has(inputType)) return null;
    }
    for (
      let node = rawTarget, depth = 0;
      node && node.nodeType === 1 && depth <= MAX_EXPANDABLE_ANCESTOR_DEPTH;
      node = node.parentElement, depth += 1
    ) {
      if (node.closest?.(miyooOverlaySelector)) return null;
      const tag = (node.localName || '').toLowerCase();
      if (!tag || STOP_EXPANDABLE_ANCESTOR_TAGS.has(tag)) break;
      if (node.hasAttribute?.('disabled') || node.getAttribute?.('aria-disabled') === 'true') return null;
      if (depth > 0 && isOversizedExpandableContainer(node)) continue;
      if (!isExpandableElement(node, depth === 0 ? initialComputed : undefined)) continue;
      const selector = depth === 0 && initialSelector ? initialSelector : selectorOf?.(node);
      if (selector) return { node, selector };
    }
    return null;
  }

  /**
   * @param {any} node
   * @param {string} selector
   * @param {CSSStyleDeclaration} [computed]
   */
  function buildExpandableElementInfo(node, selector, computed) {
    const rect = node.getBoundingClientRect?.();
    const style = computed ?? (typeof getComputedStyle === 'function' ? getComputedStyle(node) : null);
    const text = node.getClientRects?.().length && style?.visibility === 'visible'
      ? (node.innerText ?? node.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 80)
      : '';
    return {
      selector,
      tag: (node.localName || '').toLowerCase(),
      text,
      expandable: true,
      ...(rect && Number.isFinite(rect.x) && Number.isFinite(rect.y) && Number.isFinite(rect.width) && Number.isFinite(rect.height)
        ? { rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height } }
        : {}),
    };
  }

  /**
   * @param {URL} urlObj
   * @param {string} activeThemeParam
   */
  function stripInternalQueryParams(urlObj, activeThemeParam) {
    const clean = new URL(urlObj.href);
    const keys = [...clean.searchParams.keys()];
    for (const key of keys) {
      if (/^__miyoo/i.test(key) || (activeThemeParam && key === activeThemeParam)) {
        clean.searchParams.delete(key);
      }
    }
    return clean;
  }

  /**
   * @param {unknown} rawUrl
   * @param {{ currentHref?: string, origin?: string, themeParam?: string, hasDownload?: boolean }} [options]
   */
  function validateSafeSameOriginTarget(rawUrl, options = {}) {
    const currentHref = options.currentHref ?? location.href;
    const activeOrigin = options.origin ?? window.origin;
    const activeThemeParam = options.themeParam ?? state.themeParam;
    if (options.hasDownload) return { ok: false, reason: 'download' };
    if (typeof rawUrl !== 'string') return { ok: false, reason: 'invalid' };
    if (/[\u0000-\u001F\u007F]/.test(rawUrl)) return { ok: false, reason: 'unsafe-protocol' };
    const trimmed = rawUrl.trim();
    if (!trimmed) return { ok: false, reason: 'invalid' };
    if (trimmed === '#') return { ok: false, reason: 'same-page' };
    if (/^\\/.test(trimmed)) return { ok: false, reason: 'invalid' };
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
    if (schemeMatch) {
      const scheme = schemeMatch[1].toLowerCase();
      if (scheme !== 'http' && scheme !== 'https') return { ok: false, reason: 'unsafe-protocol' };
    }
    if (/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/[^/?#]*@/.test(trimmed)) return { ok: false, reason: 'credentials' };
    let parsed, current;
    try {
      parsed = new URL(trimmed, currentHref);
      current = new URL(currentHref);
    } catch {
      return { ok: false, reason: 'invalid' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: 'unsafe-protocol' };
    if (parsed.username || parsed.password) return { ok: false, reason: 'credentials' };
    if (!activeOrigin || activeOrigin === 'null' || parsed.origin !== activeOrigin || parsed.origin !== current.origin) {
      return { ok: false, reason: 'cross-origin' };
    }
    const cleanParsed = stripInternalQueryParams(parsed, activeThemeParam);
    if (cleanParsed.pathname.startsWith('//')) return { ok: false, reason: 'invalid' };
    const cleanCurrent = stripInternalQueryParams(current, activeThemeParam);
    const parsedHash = cleanParsed.hash === '#' ? '' : cleanParsed.hash;
    const currentHash = cleanCurrent.hash === '#' ? '' : cleanCurrent.hash;
    if (cleanParsed.pathname === cleanCurrent.pathname && cleanParsed.search === cleanCurrent.search && parsedHash === currentHash) {
      return { ok: false, reason: 'same-page' };
    }
    const path = cleanParsed.pathname + cleanParsed.search + parsedHash;
    return { ok: true, url: cleanParsed.origin + path, path };
  }

  /** @param {{ selector?: string, timeoutMs?: number }} [payload] */
  function probeElementNavigation({ selector, timeoutMs } = {}) {
    if (state.navProbe) return Promise.resolve({ status: 'busy' });
    const element = find(selector);
    if (!element || !element.isConnected) return Promise.resolve({ status: 'not-found' });

    const staticAnchor = element.closest?.('a[href], area[href]') ?? null;
    if (staticAnchor) {
      if (staticAnchor.hasAttribute('download')) {
        return Promise.resolve({ status: 'blocked', reason: 'download', source: 'anchor' });
      }
      const rawHref = staticAnchor.getAttribute('href') ?? '';
      const checked = validateSafeSameOriginTarget(rawHref);
      if (checked.ok) {
        return Promise.resolve({ status: 'captured', url: checked.url, path: checked.path, source: 'anchor' });
      }
      if (checked.reason === 'unsafe-protocol' || checked.reason === 'cross-origin' || checked.reason === 'credentials') {
        return Promise.resolve({ status: 'blocked', reason: checked.reason, source: 'anchor' });
      }
    }

    const waitMs = Math.min(1500, Math.max(50, Number.isFinite(Number(timeoutMs)) ? Math.round(Number(timeoutMs)) : 450));
    const initialHref = location.href;
    const initialState = history?.state;

    return new Promise(resolve => {
      let settled = false;
      /** @type {any} */
      let settledResult = null;
      let dispatching = false;
      let teardownScheduled = false;
      let cleanedUp = false;
      /** @type {any} */
      let timer = 0;

      /** @param {any} event */
      const onDocClick = event => {
        if (!state.navProbe || event.defaultPrevented) return;
        const anchor = event.target?.closest?.('a[href], area[href]');
        if (!anchor) return;
        if (event.cancelable) event.preventDefault();
        state.navProbe.capture(anchor.getAttribute('href') ?? '', 'anchor', {
          hasDownload: anchor.hasAttribute('download'),
        });
      };
      /** @param {Event} event */
      const onDocSubmit = event => {
        if (!state.navProbe) return;
        if (event.cancelable) event.preventDefault();
      };
      const onHashChange = () => {
        if (!state.navProbe) return;
        const nextHref = location.href;
        if (origReplaceState && nextHref !== initialHref) {
          try { origReplaceState.call(history, initialState, '', initialHref); } catch { /* 忽略。 */ }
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

      function complete() {
        if (cleanedUp) return;
        teardown();
        resolve(settledResult ?? { status: 'none' });
      }

      function scheduleComplete() {
        if (teardownScheduled || cleanedUp) return;
        teardownScheduled = true;
        Promise.resolve().then(complete);
      }

      // 区分「记录首个候选结果」与「撤除拦截」：同步点击与同一微任务波次结束前保持拦截守卫生效，
      // 防止二次跳转或原生 <a>/<form> 默认行为逃逸把原画板跳走。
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
        if (immediate) {
          complete();
        } else if (!dispatching) {
          scheduleComplete();
        }
      }

      const onPageHide = () => finish({ status: 'none' }, { immediate: true });

      state.navProbe = {
        /**
         * @param {string} rawUrl
         * @param {string} source
         * @param {Record<string, any>} [opts]
         */
        capture(rawUrl, source, opts = {}) {
          if (settled) return;
          const checked = validateSafeSameOriginTarget(rawUrl, { ...opts, currentHref: initialHref });
          if (checked.ok) {
            finish({ status: 'captured', url: checked.url, path: checked.path, source });
            return;
          }
          if (checked.reason !== 'same-page') {
            finish({ status: 'blocked', reason: checked.reason, source });
          }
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
        if (typeof element.click === 'function') {
          element.click();
        } else {
          element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        }
      } catch {
        // 页面点击回调异常不应污染探测清理流程。
      } finally {
        dispatching = false;
        state.probingNavigation = false;
        if (settled && !cleanedUp) {
          scheduleComplete();
        }
      }
    });
  }
  // 影子历史：无 window.navigation 且未启用层序号的画板（普通 H5、host:browser）用它判断层内是否还能回退。
  // 只在内存里记录本文档内的条目与游标，不改写 history.state；遍历（popstate / hashchange）时按相邻条目对齐游标。
  const layerHref = () => (typeof location !== 'undefined' && location?.href) || '';
  const shadowTrail = { items: [layerHref()], cursor: 0 };
  /** @param {string} href */
  function shadowPush(href) {
    shadowTrail.items.length = shadowTrail.cursor + 1;
    shadowTrail.items.push(href);
    shadowTrail.cursor += 1;
  }
  function shadowSync() {
    const href = layerHref();
    const { items, cursor } = shadowTrail;
    if (items[cursor] === href) return;
    if (cursor > 0 && items[cursor - 1] === href) shadowTrail.cursor -= 1;
    else if (cursor + 1 < items.length && items[cursor + 1] === href) shadowTrail.cursor += 1;
    else shadowPush(href);
  }
  // 层内还能回退的步数。浏览器无法给出精确计数时返回 Infinity（只知道可以回退，不限制 go 的步数）。
  function layerBackSteps() {
    const nav = window.navigation;
    if (nav && typeof nav.canGoBack === 'boolean') {
      if (!nav.canGoBack) return 0;
      const index = nav.currentEntry?.index;
      return typeof index === 'number' && index >= 0 ? index : Infinity;
    }
    if (layerTracking()) return Math.max(0, layerCurrentSeq - layerBaseSeq);
    return shadowTrail.cursor;
  }
  function canGoBackInLayer() {
    return layerBackSteps() > 0;
  }
  function canGoForwardInLayer() {
    const nav = window.navigation;
    if (nav && typeof nav.canGoForward === 'boolean') return nav.canGoForward;
    return shadowTrail.cursor < shadowTrail.items.length - 1;
  }
  // 层内无历史可退：App 页面栈子层弹栈；首层与普通 H5 不弹栈，只发出边界事件，原生返回已被拦截，顶层窗口不会被带走。
  function backWithoutLayerHistory() {
    if (state.stackEnabled && state.hasStackParent) signal(BRIDGE_PAGE_TYPES.POP_PAGE);
    else signal(BRIDGE_PAGE_TYPES.BACK_BOUNDARY);
  }
  /** @param {ArrayLike<any>} [args] */
  function performLayerBack(args = []) {
    if (canGoBackInLayer()) {
      return origHistoryBack ? Reflect.apply(origHistoryBack, history, args) : navigation.back();
    }
    backWithoutLayerHistory();
    return undefined;
  }
  function publishNavigationState() {
    if (!state.binding) return;
    const nextBack = canGoBackInLayer();
    const nextForward = canGoForwardInLayer();
    if (nextBack !== publishedCanGoBack || nextForward !== publishedCanGoForward) {
      publishedCanGoBack = nextBack;
      publishedCanGoForward = nextForward;
      signal(BRIDGE_PAGE_TYPES.NAVIGATION_STATE, { canGoBack: nextBack, canGoForward: nextForward });
    }
  }

  for (const name of ['scroll', 'resize', 'hashchange', 'popstate', 'toggle', 'close']) {
    window.addEventListener(name, () => {
      if (name === 'hashchange' && state.navProbe) return;
      updatePage();
    }, { capture: true, passive: true });
  }
  window.addEventListener('popstate', event => {
    shadowSync();
    const seq = readLayerSeq(event?.state ?? history?.state);
    if (seq !== null) layerCurrentSeq = seq;
  }, { capture: true, passive: true });
  window.addEventListener('hashchange', () => {
    if (state.navProbe) return;
    shadowSync();
    if (!layerTracking()) return;
    // 遍历历史（back / forward）进入已有条目时，history.state 已携带 __miyooLayerSeq；
    // 新增 hash 条目时没有 __miyooLayerSeq，此时才分配新的递增序号。
    const seq = readLayerSeq(history?.state);
    if (seq !== null) {
      layerCurrentSeq = seq;
      return;
    }
    const nextSeq = layerNextSeq++;
    layerCurrentSeq = nextSeq;
    if (origReplaceState && canStampState(history?.state)) {
      try { origReplaceState.call(history, stampLayerSeq(history.state, nextSeq), '', location.href); } catch { /* 忽略。 */ }
    }
  }, { capture: true, passive: true });
  for (const name of /** @type {const} */ (['pushState', 'replaceState'])) {
    const original = history[name];
    if (typeof original !== 'function') continue;
    history[name] = function (/** @type {any} */ historyState, /** @type {any} */ unused, /** @type {any} */ url) {
      if (state.navProbe) {
        if (arguments.length > 2 && url !== undefined && url !== null) {
          state.navProbe.capture(String(url), `history.${name}`);
        }
        return undefined;
      }
      inHistoryCall += 1;
      try {
        /** @type {ArrayLike<any>} */
        let nextArgs = arguments;
        if (layerTracking() && canStampState(historyState)) {
          if (name === 'pushState') {
            const nextSeq = layerNextSeq++;
            layerCurrentSeq = nextSeq;
            nextArgs = [stampLayerSeq(historyState, nextSeq), unused, ...(arguments.length > 2 ? [url] : [])];
          } else {
            nextArgs = [stampLayerSeq(historyState, layerCurrentSeq), unused, ...(arguments.length > 2 ? [url] : [])];
          }
        }
        const result = Reflect.apply(original, this, nextArgs);
        if (name === 'pushState') shadowPush(layerHref());
        else shadowTrail.items[shadowTrail.cursor] = layerHref();
        updatePage();
        return result;
      } finally {
        inHistoryCall -= 1;
      }
    };
  }

  document.addEventListener?.('click', event => {
    if (state.navProbe) return;
    if (!state.binding || !state.stackEnabled || (state.canvasTool !== 'preview' && !state.restoring) || event.defaultPrevented) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = /** @type {any} */ (event.target)?.closest?.('a[href]');
    if (!anchor) return;
    const classified = classifyStackNavigation(anchor.getAttribute('href'), anchor.getAttribute('target'), {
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
        const classified = classifyStackNavigation(typeof url === 'string' ? url : String(url ?? ''), target);
        if (classified.intercept) {
          signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: presentationOf(classified.url) });
          return null;
        }
      }
      return Reflect.apply(origOpen, this, [url, target, ...rest]);
    };
  }

  // 所有已注入桥的画板都经过层内历史判断：不再只限 App 页面栈，普通 H5 首层无历史时同样拦截原生返回。
  if (origHistoryBack) {
    history.back = function () {
      return performLayerBack(arguments);
    };
  }

  if (origHistoryGo) {
    history.go = function (delta) {
      if (typeof delta === 'number' && delta < 0) {
        const steps = layerBackSteps();
        // 多步回退超出层内历史时整体拦截，避免原生 go 把顶层窗口带走；单步无历史才走弹栈或边界语义。
        if (-delta > steps) {
          if (delta === -1) backWithoutLayerHistory();
          else if (steps === 0 && !(state.stackEnabled && state.hasStackParent)) signal(BRIDGE_PAGE_TYPES.BACK_BOUNDARY);
          return;
        }
      }
      return Reflect.apply(origHistoryGo, this, arguments);
    };
  }

  window.navigation?.addEventListener?.('navigate', event => {
    if (state.navProbe) {
      if (event.navigationType === 'traverse' || event.navigationType === 'reload') return;
      if (event.cancelable) event.preventDefault();
      state.navProbe.capture(event.destination?.url ?? '', 'navigation', {
        hasDownload: Boolean(event.downloadRequest),
      });
      return;
    }
    if (!state.binding || !state.stackEnabled || inHistoryCall > 0) return;
    if (!event.canIntercept || event.hashChange || event.formData || event.downloadRequest) return;
    if (event.navigationType === 'traverse' || event.navigationType === 'reload') return;
    const classified = classifyStackNavigation(event.destination?.url, '');
    if (!classified.intercept) return;
    event.preventDefault();
    signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: presentationOf(classified.url) });
  });

  window.navigation?.addEventListener?.('currententrychange', () => updatePage());

  /** @param {any} data */
  const applyNavigationSafeAreaUpdate = data => {
    if (typeof data.stackEnabled === 'boolean') {
      state.stackEnabled = data.stackEnabled && !state.isPc;
      state.stackDeclared = true;
      if (layerTracking()) adoptLayerHistory();
    }
    if (typeof data.hasStackParent === 'boolean') state.hasStackParent = data.hasStackParent;
    if (typeof data.themeParam === 'string') state.themeParam = data.themeParam;
  };

  return {
    navigation,
    classifyStackNavigation,
    isExpandableElement,
    resolveExpandableTarget,
    buildExpandableElementInfo,
    validateSafeSameOriginTarget,
    probeElementNavigation,
    performLayerBack,
    publishNavigationState,
    applyNavigationSafeAreaUpdate,
  };
}
