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
  // 影子历史：无 window.navigation 且未启用层序号的画板（普通 H5、host:browser）用它判断层内是否还能回退。
  // 只在内存里记录本文档内的条目与游标，不改写 history.state；遍历（popstate / hashchange）时按相邻条目对齐游标。
  const layerHref = () => (typeof location !== 'undefined' && location?.href) || '';
  const shadowTrail = { items: [layerHref()], cursor: 0 };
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
  // 层内无历史可退：App 页面栈子层弹栈；首层与普通 H5 不弹栈，只发出边界事件，原生返回已被拦截，顶层窗口不会被带走。
  function backWithoutLayerHistory() {
    if (ctx.stackEnabled && ctx.hasStackParent) ctx.signal(BRIDGE_PAGE_TYPES.POP_PAGE);
    else ctx.signal(BRIDGE_PAGE_TYPES.BACK_BOUNDARY);
  }
  function performLayerBack(args = []) {
    if (canGoBackInLayer()) {
      return origHistoryBack ? Reflect.apply(origHistoryBack, history, args) : navigation.back();
    }
    backWithoutLayerHistory();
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
    shadowSync();
    const seq = readLayerSeq(event?.state ?? history?.state);
    if (seq !== null) layerCurrentSeq = seq;
  }, { capture: true, passive: true });
  window.addEventListener('hashchange', () => {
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
        if (name === 'pushState') shadowPush(layerHref());
        else shadowTrail.items[shadowTrail.cursor] = layerHref();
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
          else if (steps === 0 && !(ctx.stackEnabled && ctx.hasStackParent)) ctx.signal(BRIDGE_PAGE_TYPES.BACK_BOUNDARY);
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
