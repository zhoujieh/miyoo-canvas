import { BRIDGE_CHANNEL, BRIDGE_HOST_TYPES, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';

const AUTH_STATE_URL = '/__miyoo/auth-state';
const AUTH_CHECK_DEBOUNCE_MS = 220;
const AUTH_401_COOLDOWN_MS = 5000;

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
 * 安装服务登录态轻量监测模块（仅被动观测，绝不改动业务请求/响应/Cookie）：
 * - 通过同源 GET /__miyoo/auth-state 探测布尔登录态（永不读取或回传 Cookie 值）；
 * - 在直属登录弹窗 iframe（unbound）内上报路由变化与登录态变化（供自动关窗判断）；
 * - 在画板 iframe（bound）内捕获同源 HTTP 401，上报 auth-required（供聚光灯引导触发）。
 */
export function installLoginMonitor(ctx) {
  const { canvasOrigin, later, unlater } = ctx;
  const send = message => window.parent.postMessage({ channel: BRIDGE_CHANNEL, ...message }, canvasOrigin);
  const signal = (type, detail) => {
    if (ctx.binding) send({ type, ...ctx.binding, ...detail });
  };
  const currentRoute = () => `${location.pathname}${location.search}${location.hash}`;
  const isDirectTopChild = window.parent === window.top && window.parent !== window;

  let pending401 = false;
  let last401At = 0;
  let checkTimer = null;
  let lastReportedRoute = '';
  let lastAuthCheckInFlight = null;

  const navEntry = (() => {
    try { return performance?.getEntriesByType?.('navigation')?.[0] ?? null; } catch { return null; }
  })();
  if (ctx.loadError?.statusCode === 401 || navEntry?.responseStatus === 401) {
    pending401 = true;
  }

  function emit401() {
    const now = Date.now();
    if (now - last401At < AUTH_401_COOLDOWN_MS) return;
    if (ctx.binding) {
      last401At = now;
      pending401 = false;
      signal(BRIDGE_PAGE_TYPES.AUTH_REQUIRED, { status: 401 });
    } else {
      pending401 = true;
    }
  }

  function notifyPendingAuthRequired() {
    if (pending401 && ctx.binding) emit401();
  }

  function emitLoginRoute(force = false) {
    if (!isDirectTopChild || ctx.binding) return;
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
      lastAuthCheckInFlight = fetch(AUTH_STATE_URL, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
      })
        .then(res => (res.ok ? res.json().catch(() => null) : null))
        .then(body => {
          const val = body?.ok === true ? body.hasLoginCookie : null;
          return val === true || val === false ? val : null;
        })
        .catch(() => null)
        .finally(() => { lastAuthCheckInFlight = null; });
    }
    const hasLoginCookie = await lastAuthCheckInFlight;
    const route = currentRoute();
    if (emitUnbound && isDirectTopChild && !ctx.binding) {
      send({ type: BRIDGE_PAGE_TYPES.AUTH_STATE, hasLoginCookie, route });
    }
    return { hasLoginCookie, route };
  }

  function scheduleLoginCheck() {
    if (!isDirectTopChild || ctx.binding) return;
    if (checkTimer) unlater(checkTimer);
    checkTimer = later(() => {
      checkTimer = null;
      void checkAuthState({ emitUnbound: true });
    }, AUTH_CHECK_DEBOUNCE_MS);
  }

  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== canvasOrigin) return;
    const data = event.data;
    if (data?.channel !== BRIDGE_CHANNEL) return;
    if (data.type === BRIDGE_HOST_TYPES.REQUEST_AUTH_STATE) {
      emitLoginRoute(true);
      void checkAuthState({ emitUnbound: true });
    }
  });

  if (isDirectTopChild) {
    const onRouteEvent = () => {
      if (ctx.binding) return;
      emitLoginRoute();
      scheduleLoginCheck();
    };
    window.addEventListener('popstate', onRouteEvent);
    window.addEventListener('hashchange', onRouteEvent);
    const reportCurrentAuth = () => {
      if (ctx.binding) return;
      emitLoginRoute(true);
      void checkAuthState({ emitUnbound: true });
    };
    window.addEventListener('load', reportCurrentAuth);
    if (document.readyState === 'complete') {
      reportCurrentAuth();
    }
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

  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (...args) {
      const reqUrl = typeof args[0] === 'string'
        ? args[0]
        : (args[0] && typeof args[0].url === 'string' ? args[0].url : '');
      const promise = Reflect.apply(origFetch, this, args);
      if (isSameOriginUrl(reqUrl)) {
        promise.then(res => {
          if (res?.status === 401) emit401();
          else if (res && res.status >= 200 && res.status < 400 && isDirectTopChild && !ctx.binding) {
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
    const xhrUrls = new WeakMap();
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      xhrUrls.set(this, typeof url === 'string' ? url : String(url ?? ''));
      return Reflect.apply(origOpen, this, [method, url, ...rest]);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      const url = xhrUrls.get(this) ?? '';
      if (isSameOriginUrl(url)) {
        this.addEventListener?.('load', () => {
          if (this.status === 401) emit401();
          else if (this.status >= 200 && this.status < 400 && isDirectTopChild && !ctx.binding) {
            scheduleLoginCheck();
          }
        }, { once: true });
      }
      return Reflect.apply(origSend, this, args);
    };
  }

  ctx.checkAuthState = () => checkAuthState({ emitUnbound: false });
  ctx.notifyPendingAuthRequired = notifyPendingAuthRequired;
}
