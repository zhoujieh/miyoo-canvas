// @ts-check
import { BRIDGE_CHANNEL, BRIDGE_HOST_TYPES, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { settleBrowserPromise } from './browser-errors.js';

const AUTH_STATE_URL = '/__miyoo/auth-state';
const AUTH_CHECK_DEBOUNCE_MS = 220;
const AUTH_401_COOLDOWN_MS = 5000;

/** @param {unknown} rawUrl */
function isSameOriginUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl, location.href);
    return parsed.origin === location.origin && !parsed.pathname.startsWith('/__miyoo/');
  } catch {
    return false;
  }
}

/**
 * @param {{
 *   state: Pick<import('./bridge-env.d.ts').BridgeState, 'binding'>,
 *   emitLoginRoute: (force?: boolean) => void,
 *   scheduleLoginCheck: () => void,
 *   checkAuthState: (opts?: { emitUnbound?: boolean }) => Promise<any>,
 * }} ctx
 */
function installUnboundLoginRouteWatchers({ state, emitLoginRoute, scheduleLoginCheck, checkAuthState }) {
  const onRouteEvent = () => {
    if (state.binding) return;
    emitLoginRoute();
    scheduleLoginCheck();
  };
  window.addEventListener('popstate', onRouteEvent);
  window.addEventListener('hashchange', onRouteEvent);
  const reportCurrentAuth = () => {
    if (state.binding) return;
    emitLoginRoute(true);
    void checkAuthState({ emitUnbound: true });
  };
  window.addEventListener('load', reportCurrentAuth);
  if (document.readyState === 'complete') reportCurrentAuth();
  if (typeof history?.pushState === 'function') {
    const origPushState = history.pushState;
    history.pushState = function (...args) {
      const result = Reflect.apply(origPushState, this, args);
      onRouteEvent();
      return result;
    };
  }
  if (typeof history?.replaceState === 'function') {
    const origReplaceState = history.replaceState;
    history.replaceState = function (...args) {
      const result = Reflect.apply(origReplaceState, this, args);
      onRouteEvent();
      return result;
    };
  }
}

/**
 * @param {{
 *   isDirectTopChild: boolean,
 *   state: Pick<import('./bridge-env.d.ts').BridgeState, 'binding'>,
 *   emit401: () => void,
 *   scheduleLoginCheck: () => void,
 * }} ctx
 */
function installSameOriginAuthInterceptors({ isDirectTopChild, state, emit401, scheduleLoginCheck }) {
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (...args) {
      const first = /** @type {any} */ (args[0]);
      const reqUrl = typeof first === 'string' ? first : (first && typeof first.url === 'string' ? first.url : '');
      const promise = Reflect.apply(origFetch, this, args);
      if (isSameOriginUrl(reqUrl)) {
        promise.then(res => {
          if (res?.status === 401) emit401();
          else if (res && res.status >= 200 && res.status < 400 && isDirectTopChild && !state.binding) {
            scheduleLoginCheck();
          }
        }, () => {});
      }
      return promise;
    };
  }

  if (typeof XMLHttpRequest === 'function' && XMLHttpRequest.prototype?.open && XMLHttpRequest.prototype?.send) {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    /** @type {WeakMap<XMLHttpRequest, string>} */
    const xhrUrls = new WeakMap();
    /** @type {any} */ (XMLHttpRequest.prototype).open = function (/** @type {string} */ method, /** @type {string | URL} */ url, /** @type {any[]} */ ...rest) {
      xhrUrls.set(this, typeof url === 'string' ? url : String(url ?? ''));
      return Reflect.apply(origOpen, this, [method, url, ...rest]);
    };
    XMLHttpRequest.prototype.send = function (/** @type {any[]} */ ...args) {
      const url = xhrUrls.get(this) ?? '';
      if (isSameOriginUrl(url)) {
        this.addEventListener?.('load', () => {
          if (this.status === 401) emit401();
          else if (this.status >= 200 && this.status < 400 && isDirectTopChild && !state.binding) {
            scheduleLoginCheck();
          }
        }, { once: true });
      }
      return Reflect.apply(origSend, this, args);
    };
  }
}

/**
 * 安装服务登录态轻量监测模块（仅被动观测，绝不改动业务请求/响应/Cookie）
 * @param {Pick<import('./bridge-env.d.ts').BridgeEnv, 'later' | 'unlater' | 'loadError'>} env
 * @param {Pick<import('./bridge-env.d.ts').BridgeState, 'canvasOrigin' | 'binding'>} state
 */
export function createLoginMonitor(env, state) {
  const { later, unlater, loadError } = env;
  /** @param {Record<string, unknown>} message */
  const send = message => {
    if (typeof window === 'undefined') return;
    try { window?.parent?.postMessage?.({ channel: BRIDGE_CHANNEL, ...message }, state.canvasOrigin); } catch { /* detached frame */ }
  };
  /**
   * @param {string} type
   * @param {Record<string, unknown>} [detail]
   */
  const signal = (type, detail) => {
    if (state.binding) send({ type, ...state.binding, ...detail });
  };
  const currentRoute = () => (typeof location !== 'undefined' && location ? `${location.pathname}${location.search}${location.hash}` : '');
  const isDirectTopChild = window.parent === window.top && window.parent !== window;

  let pending401 = false;
  let last401At = 0;
  /** @type {any} */
  let checkTimer = null;
  let lastReportedRoute = '';
  /** @type {Promise<boolean | null> | null} */
  let lastAuthCheckInFlight = null;

  const navEntry = (() => {
    try { return /** @type {any} */ (performance?.getEntriesByType?.('navigation')?.[0] ?? null); } catch { return null; }
  })();
  if (loadError?.statusCode === 401 || navEntry?.responseStatus === 401) {
    pending401 = true;
  }

  function emit401() {
    const now = Date.now();
    if (now - last401At < AUTH_401_COOLDOWN_MS) return;
    if (state.binding) {
      last401At = now;
      pending401 = false;
      signal(BRIDGE_PAGE_TYPES.AUTH_REQUIRED, { status: 401 });
    } else {
      pending401 = true;
    }
  }

  function emitLoginRoute(force = false) {
    if (!isDirectTopChild || state.binding) return;
    const route = currentRoute();
    if (!force && route === lastReportedRoute) return;
    lastReportedRoute = route;
    send({ type: BRIDGE_PAGE_TYPES.LOGIN_ROUTE, route });
  }

  async function checkAuthState({ emitUnbound = true } = {}) {
    if (typeof fetch !== 'function') {
      return { hasLoginCookie: null, route: currentRoute() };
    }
    if (!lastAuthCheckInFlight) {
      lastAuthCheckInFlight = settleBrowserPromise(
        fetch(AUTH_STATE_URL, { method: 'GET', credentials: 'include', cache: 'no-store' })
          .then(res => (res.ok ? settleBrowserPromise(res.json(), null) : null))
          .then(body => {
            const val = body?.ok === true ? body.hasLoginCookie : null;
            return val === true || val === false ? val : null;
          }),
        null,
      ).finally(() => { lastAuthCheckInFlight = null; });
    }
    const hasLoginCookie = await lastAuthCheckInFlight;
    const route = currentRoute();
    if (emitUnbound && isDirectTopChild && !state.binding) {
      send({ type: BRIDGE_PAGE_TYPES.AUTH_STATE, hasLoginCookie, route });
    }
    return { hasLoginCookie, route };
  }

  function scheduleLoginCheck() {
    if (!isDirectTopChild || state.binding) return;
    if (checkTimer) unlater(checkTimer);
    checkTimer = later(() => {
      checkTimer = null;
      void checkAuthState({ emitUnbound: true });
    }, AUTH_CHECK_DEBOUNCE_MS);
  }

  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== state.canvasOrigin) return;
    const data = event.data;
    if (data?.channel !== BRIDGE_CHANNEL) return;
    if (data.type === BRIDGE_HOST_TYPES.REQUEST_AUTH_STATE) {
      emitLoginRoute(true);
      void checkAuthState({ emitUnbound: true });
    }
  });

  if (isDirectTopChild) {
    installUnboundLoginRouteWatchers({ state, emitLoginRoute, scheduleLoginCheck, checkAuthState });
  }
  installSameOriginAuthInterceptors({ isDirectTopChild, state, emit401, scheduleLoginCheck });

  return {
    checkAuthState: () => checkAuthState({ emitUnbound: false }),
    notifyPendingAuthRequired: () => { if (pending401 && state.binding) emit401(); },
  };
}
