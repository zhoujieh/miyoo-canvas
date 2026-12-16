import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';

export function installNavigationModule(ctx) {
  const { script } = ctx;
  const navigation = {
    back: () => history.back(),
    forward: () => history.forward(),
    reload: () => location.reload(),
  };

  let inHistoryCall = 0;
  let publishedCanGoBack = null;
  const layerSeqKey = '__miyooLayerSeq';
  const origHistoryBack = typeof history?.back === 'function' ? history.back : null;
  const origHistoryGo = typeof history?.go === 'function' ? history.go : null;
  const origReplaceState = typeof history?.replaceState === 'function' ? history.replaceState : null;
  const canStampState = state => state === null || state === undefined || (typeof state === 'object' && !Array.isArray(state));
  const readLayerSeq = state => (state && typeof state === 'object' && typeof state[layerSeqKey] === 'number' ? state[layerSeqKey] : null);
  const stampLayerSeq = (state, seq) => (canStampState(state) ? { ...(state && typeof state === 'object' ? state : {}), [layerSeqKey]: seq } : state);
  let layerBaseSeq = 0;
  let layerCurrentSeq = 0;
  let layerNextSeq = 1;
  let layerAdopted = false;
  // 仅 App 页面栈需要内部层序号。服务端按与画布相同的规则在注入时同步声明是否启用页面栈
  // （data-miyoo-stack），保证首帧历史不丢；宿主随后下发的 stackEnabled 为最终准绳。
  // 普通网页、host:browser 与 navigation:single 的 history.state 全程原样透传。
  const stackHint = script?.dataset?.miyooStack === 'true' && !ctx.isPc;
  const layerTracking = () => !window.navigation && (ctx.stackDeclared ? ctx.stackEnabled : stackHint);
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
  function classifyStackNavigation(rawHref, targetAttr, options = {}) {
    const currentHref = options.currentHref ?? location.href;
    const activeOrigin = options.origin ?? window.origin;
    const activeThemeParam = options.themeParam ?? ctx.themeParam;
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
  function canGoBackInLayer() {
    if (window.navigation && typeof window.navigation.canGoBack === 'boolean') {
      return window.navigation.canGoBack;
    }
    return layerCurrentSeq > layerBaseSeq;
  }
  function performLayerBack(args = []) {
    if (canGoBackInLayer()) {
      return origHistoryBack ? Reflect.apply(origHistoryBack, history, args) : navigation.back();
    }
    if (ctx.hasStackParent) ctx.signal(BRIDGE_PAGE_TYPES.POP_PAGE);
    return undefined;
  }
  function publishNavigationState() {
    if (!ctx.binding) return;
    const next = canGoBackInLayer();
    if (next !== publishedCanGoBack) {
      publishedCanGoBack = next;
      ctx.signal(BRIDGE_PAGE_TYPES.NAVIGATION_STATE, { canGoBack: next });
    }
  }

  for (const name of ['scroll', 'resize', 'hashchange', 'popstate', 'toggle', 'close']) {
    window.addEventListener(name, () => ctx.updatePage(), { capture: true, passive: true });
  }
  window.addEventListener('popstate', event => {
    const seq = readLayerSeq(event?.state ?? history?.state);
    if (seq !== null) layerCurrentSeq = seq;
  }, { capture: true, passive: true });
  window.addEventListener('hashchange', () => {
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
  for (const name of ['pushState', 'replaceState']) {
    const original = history[name];
    if (typeof original !== 'function') continue;
    history[name] = function (state, unused, url) {
      inHistoryCall += 1;
      try {
        let nextArgs = arguments;
        if (layerTracking() && canStampState(state)) {
          if (name === 'pushState') {
            const nextSeq = layerNextSeq++;
            layerCurrentSeq = nextSeq;
            nextArgs = [stampLayerSeq(state, nextSeq), unused, ...(arguments.length > 2 ? [url] : [])];
          } else {
            nextArgs = [stampLayerSeq(state, layerCurrentSeq), unused, ...(arguments.length > 2 ? [url] : [])];
          }
        }
        const result = Reflect.apply(original, this, nextArgs);
        ctx.updatePage();
        return result;
      } finally {
        inHistoryCall -= 1;
      }
    };
  }

  document.addEventListener?.('click', event => {
    if (!ctx.binding || !ctx.stackEnabled || ctx.canvasTool !== 'preview' || event.defaultPrevented) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target?.closest?.('a[href]');
    if (!anchor) return;
    const classified = classifyStackNavigation(anchor.getAttribute('href'), anchor.getAttribute('target'), {
      hasDownload: anchor.hasAttribute('download'),
    });
    if (!classified.intercept) return;
    event.preventDefault();
    ctx.signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: ctx.presentationOf(classified.url) });
  });

  if (typeof window.open === 'function') {
    const origOpen = window.open;
    window.open = function (url, target, ...rest) {
      if (ctx.binding && ctx.stackEnabled) {
        const classified = classifyStackNavigation(typeof url === 'string' ? url : String(url ?? ''), target);
        if (classified.intercept) {
          ctx.signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: ctx.presentationOf(classified.url) });
          return null;
        }
      }
      return Reflect.apply(origOpen, this, [url, target, ...rest]);
    };
  }

  if (origHistoryBack) {
    history.back = function () {
      if (ctx.stackEnabled) return performLayerBack(arguments);
      return Reflect.apply(origHistoryBack, this, arguments);
    };
  }

  if (origHistoryGo) {
    history.go = function (delta) {
      if (ctx.stackEnabled && typeof delta === 'number' && delta < 0) {
        if (!canGoBackInLayer()) {
          if (ctx.hasStackParent && delta === -1) ctx.signal(BRIDGE_PAGE_TYPES.POP_PAGE);
          return;
        }
      }
      return Reflect.apply(origHistoryGo, this, arguments);
    };
  }

  window.navigation?.addEventListener?.('navigate', event => {
    if (!ctx.binding || !ctx.stackEnabled || inHistoryCall > 0) return;
    if (!event.canIntercept || event.hashChange || event.formData || event.downloadRequest) return;
    if (event.navigationType === 'traverse' || event.navigationType === 'reload') return;
    const classified = classifyStackNavigation(event.destination?.url, '');
    if (!classified.intercept) return;
    event.preventDefault();
    ctx.signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: ctx.presentationOf(classified.url) });
  });

  window.navigation?.addEventListener?.('currententrychange', () => ctx.updatePage());

  ctx.navigation = navigation;
  ctx.classifyStackNavigation = classifyStackNavigation;
  ctx.performLayerBack = performLayerBack;
  ctx.publishNavigationState = publishNavigationState;
  ctx.applyNavigationSafeAreaUpdate = data => {
    if (typeof data.stackEnabled === 'boolean') {
      ctx.stackEnabled = data.stackEnabled && !ctx.isPc;
      ctx.stackDeclared = true;
      if (layerTracking()) adoptLayerHistory();
    }
    if (typeof data.hasStackParent === 'boolean') ctx.hasStackParent = data.hasStackParent;
    if (typeof data.themeParam === 'string') ctx.themeParam = data.themeParam;
  };
}
