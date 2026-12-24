const SAFE_READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const WRITE_GUARD_ALLOW_PATH_RE = /^\/(?:__miyoo\/|api\/frame-context\b)/;
const READ_ONLY_POST_PATH_RE = /\/(?:search|query|list|find|lookup|suggest|autocomplete|preview|read)\/?$/i;
const GRAPHQL_POST_PATH_RE = /\/graphql\/?$/i;
const GRAPHQL_WRITE_OP_RE = /\b(?:mutation|subscription)\b/i;
const GRAPHQL_QUERY_START_RE = /^\s*(?:query\b|fragment\b|\{)/i;

function stripGraphqlStringsAndComments(source) {
  return source
    .replace(/"""[\s\S]*?"""/g, '""')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/#[^\r\n]*/g, '');
}

function isSafeGraphqlQueryString(query) {
  if (typeof query !== 'string' || !query.trim()) return false;
  const stripped = stripGraphqlStringsAndComments(query);
  if (GRAPHQL_WRITE_OP_RE.test(stripped)) return false;
  return GRAPHQL_QUERY_START_RE.test(stripped);
}

function isSafeGraphqlQueryBody(body) {
  if (typeof body !== 'string' || !body.trim()) return false;
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  if (!items.length) return false;
  return items.every(item => (
    item
    && typeof item === 'object'
    && !Array.isArray(item)
    && isSafeGraphqlQueryString(item.query)
  ));
}

function isSafeReadOnlyPost(rawUrl, body, win, { deferGraphqlBodyCheck = false } = {}) {
  try {
    const baseHref = win?.location?.href || 'http://localhost/';
    const parsed = new URL(String(rawUrl ?? ''), baseHref);
    if (win?.location?.href) {
      const baseOrigin = new URL(win.location.href).origin;
      if (parsed.origin !== baseOrigin) return false;
    }
    if (GRAPHQL_POST_PATH_RE.test(parsed.pathname)) {
      if (deferGraphqlBodyCheck) return true;
      return isSafeGraphqlQueryBody(body);
    }
    return READ_ONLY_POST_PATH_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * 回放期临时禁写护栏：拦截非白名单 `POST/PUT/PATCH/DELETE` 与 `window.open`，确保 `finally` 无条件卸载。
 */
export function installReplayWriteGuard(win = window) {
  const blockedCalls = [];
  if (!win || typeof win !== 'object') {
    return { blockedCalls, release() {} };
  }

  const isAllowedUrl = rawUrl => {
    try {
      const parsed = new URL(String(rawUrl ?? ''), win.location?.href || 'http://localhost/');
      return WRITE_GUARD_ALLOW_PATH_RE.test(parsed.pathname);
    } catch {
      return false;
    }
  };

  let state = win.__miyooWriteGuardState;
  if (!state) {
    const formProto = win.HTMLFormElement?.prototype ?? null;
    state = {
      refCount: 0,
      listeners: new Set(),
      origFetch: typeof win.fetch === 'function' ? win.fetch : null,
      origXhrOpen: typeof win.XMLHttpRequest?.prototype?.open === 'function' ? win.XMLHttpRequest.prototype.open : null,
      origXhrSend: typeof win.XMLHttpRequest?.prototype?.send === 'function' ? win.XMLHttpRequest.prototype.send : null,
      xhrMeta: new WeakMap(),
      origOpen: typeof win.open === 'function' ? win.open : null,
      origSendBeacon: typeof win.navigator?.sendBeacon === 'function' ? win.navigator.sendBeacon : null,
      formProto,
      origFormSubmit: typeof formProto?.submit === 'function' ? formProto.submit : null,
      origFormRequestSubmit: typeof formProto?.requestSubmit === 'function' ? formProto.requestSubmit : null,
      submitEventGuard: null,
    };
    const recordBlock = entry => {
      for (const sink of state.listeners) sink.push(entry);
    };
    state.submitEventGuard = event => {
      recordBlock({ api: 'form.submit-event', target: event?.target?.tagName || 'FORM' });
      if (typeof event?.preventDefault === 'function') event.preventDefault();
      if (typeof event?.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    };
    win.addEventListener?.('submit', state.submitEventGuard, true);
    win.document?.addEventListener?.('submit', state.submitEventGuard, true);

    if (state.origFormSubmit && formProto) {
      formProto.submit = function guardedFormSubmit() {
        recordBlock({ api: 'HTMLFormElement.submit', action: String(this?.action ?? '') });
        throw new Error('回放禁写护栏已拦截原生表单 submit');
      };
    }
    if (state.origFormRequestSubmit && formProto) {
      formProto.requestSubmit = function guardedFormRequestSubmit() {
        recordBlock({ api: 'HTMLFormElement.requestSubmit', action: String(this?.action ?? '') });
        throw new Error('回放禁写护栏已拦截原生表单 requestSubmit');
      };
    }
    if (state.origFetch) {
      win.fetch = function guardedFetch(input, init) {
        const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
        const url = typeof input === 'string' ? input : (input?.url ?? '');
        const hasInitBody = Boolean(init && Object.prototype.hasOwnProperty.call(init, 'body'));
        const isRequestInput = typeof Request === 'function' && input instanceof Request;
        const body = hasInitBody ? init.body : (isRequestInput ? input : undefined);
        const allowedPost = method === 'POST' && isSafeReadOnlyPost(url, body, win);
        if (!SAFE_READ_METHODS.has(method) && !allowedPost && !isAllowedUrl(url)) {
          recordBlock({ api: 'fetch', method, url });
          return Promise.reject(new Error(`回放禁写护栏已拦截 ${method} 请求`));
        }
        return state.origFetch.apply(this, arguments);
      };
    }
    if (state.origXhrOpen) {
      win.XMLHttpRequest.prototype.open = function guardedXhrOpen(method, url) {
        const upper = String(method ?? 'GET').toUpperCase();
        const urlStr = String(url ?? '');
        const allowedPost = upper === 'POST' && isSafeReadOnlyPost(urlStr, null, win, { deferGraphqlBodyCheck: true });
        if (!SAFE_READ_METHODS.has(upper) && !allowedPost && !isAllowedUrl(urlStr)) {
          recordBlock({ api: 'xhr', method: upper, url: urlStr });
          throw new Error(`回放禁写护栏已拦截 XHR ${upper} 请求`);
        }
        state.xhrMeta.set(this, { method: upper, url: urlStr });
        return state.origXhrOpen.apply(this, arguments);
      };
    }
    if (state.origXhrSend) {
      win.XMLHttpRequest.prototype.send = function guardedXhrSend(body) {
        const meta = state.xhrMeta.get(this);
        if (meta && meta.method === 'POST' && !isAllowedUrl(meta.url)) {
          if (!isSafeReadOnlyPost(meta.url, body, win)) {
            recordBlock({ api: 'xhr.send', method: meta.method, url: meta.url });
            throw new Error(`回放禁写护栏已拦截 XHR ${meta.method} 请求`);
          }
        }
        return state.origXhrSend.apply(this, arguments);
      };
    }
    if (state.origOpen) {
      win.open = function guardedWindowOpen(url) {
        recordBlock({ api: 'window.open', url: String(url ?? '') });
        return null;
      };
    }
    if (state.origSendBeacon && win.navigator) {
      try {
        win.navigator.sendBeacon = function guardedSendBeacon(url) {
          if (!isAllowedUrl(url)) {
            recordBlock({ api: 'sendBeacon', url: String(url ?? '') });
            return false;
          }
          return state.origSendBeacon.apply(this, arguments);
        };
      } catch { /* navigator.sendBeacon 可能只读 */ }
    }
    win.__miyooWriteGuardState = state;
  }

  state.refCount += 1;
  state.listeners.add(blockedCalls);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    state.listeners.delete(blockedCalls);
    state.refCount = Math.max(0, state.refCount - 1);
    if (state.refCount > 0) return;
    if (state.origFetch) win.fetch = state.origFetch;
    if (state.origXhrOpen && win.XMLHttpRequest?.prototype) win.XMLHttpRequest.prototype.open = state.origXhrOpen;
    if (state.origXhrSend && win.XMLHttpRequest?.prototype) win.XMLHttpRequest.prototype.send = state.origXhrSend;
    if (state.origOpen) win.open = state.origOpen;
    if (state.origSendBeacon && win.navigator) {
      try { win.navigator.sendBeacon = state.origSendBeacon; } catch { /* ignore */ }
    }
    win.removeEventListener?.('submit', state.submitEventGuard, true);
    win.document?.removeEventListener?.('submit', state.submitEventGuard, true);
    if (state.origFormSubmit && state.formProto) state.formProto.submit = state.origFormSubmit;
    if (state.origFormRequestSubmit && state.formProto) state.formProto.requestSubmit = state.origFormRequestSubmit;
    if (win.__miyooWriteGuardState === state) delete win.__miyooWriteGuardState;
  };

  // 安全兜底：防止异常中断导致全局原型长期滞留
  const safetyTimer = typeof setTimeout === 'function' ? setTimeout(release, 15_000) : null;
  safetyTimer?.unref?.();

  return {
    blockedCalls,
    release() {
      if (safetyTimer) clearTimeout(safetyTimer);
      release();
    },
  };
}
