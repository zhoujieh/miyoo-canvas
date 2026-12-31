// @ts-check

const LAYER_SEQ_KEY = '__miyooLayerSeq';

/** @param {string} key */
function readSessionJson(key) {
  try {
    const raw = typeof sessionStorage !== 'undefined' ? sessionStorage?.getItem?.(key) : null;
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} key
 * @param {unknown} value
 */
function writeSessionJson(key, value) {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage?.setItem?.(key, JSON.stringify(value));
  } catch { /* 沙箱禁用 sessionStorage 时回退内存状态 */ }
}

/** @param {string} canvasOrigin */
function resolveExternalMpaReferrer(canvasOrigin) {
  try {
    const raw = typeof document !== 'undefined' && typeof document?.referrer === 'string' ? document.referrer.trim() : '';
    if (!raw) return '';
    const refOrigin = new URL(raw).origin;
    return refOrigin && refOrigin !== 'null' && refOrigin !== canvasOrigin ? raw : '';
  } catch {
    return '';
  }
}

/** @param {any} hs */
const canStampState = hs => hs === null || hs === undefined || (typeof hs === 'object' && !Array.isArray(hs));
/** @param {any} hs */
const readLayerSeq = hs => (
  hs && typeof hs === 'object' && !Array.isArray(hs) && typeof hs[LAYER_SEQ_KEY] === 'number'
    ? hs[LAYER_SEQ_KEY]
    : null
);
/**
 * @param {any} hs
 * @param {number} seq
 */
const stampLayerSeq = (hs, seq) => (
  canStampState(hs) ? { ...(hs && typeof hs === 'object' ? hs : {}), [LAYER_SEQ_KEY]: seq } : hs
);

/**
 * @param {string} h5TrailStorageKey
 * @param {string} canvasOrigin
 * @param {() => string} layerHref
 */
function createShadowTrailTracker(h5TrailStorageKey, canvasOrigin, layerHref) {
  const current = layerHref();
  const storedTrail = readSessionJson(h5TrailStorageKey);
  /** @type {{ items: string[], cursor: number }} */
  let shadowTrail;
  if (storedTrail && Array.isArray(storedTrail.items) && storedTrail.items.length > 0 && typeof storedTrail.cursor === 'number') {
    shadowTrail = {
      items: storedTrail.items.map(String),
      cursor: Math.max(0, Math.min(storedTrail.items.length - 1, storedTrail.cursor)),
    };
    if (shadowTrail.items[shadowTrail.cursor] !== current) {
      if (shadowTrail.cursor > 0 && shadowTrail.items[shadowTrail.cursor - 1] === current) shadowTrail.cursor -= 1;
      else if (shadowTrail.cursor + 1 < shadowTrail.items.length && shadowTrail.items[shadowTrail.cursor + 1] === current) shadowTrail.cursor += 1;
      else {
        shadowTrail.items.length = shadowTrail.cursor + 1;
        shadowTrail.items.push(current);
        shadowTrail.cursor += 1;
      }
    }
  } else {
    const extRef = resolveExternalMpaReferrer(canvasOrigin);
    shadowTrail = extRef && extRef !== current ? { items: [extRef, current], cursor: 1 } : { items: [current], cursor: 0 };
  }
  const persistShadowTrail = () => writeSessionJson(h5TrailStorageKey, shadowTrail);
  persistShadowTrail();

  /** @param {string} href */
  const shadowPush = href => {
    shadowTrail.items.length = shadowTrail.cursor + 1;
    shadowTrail.items.push(href);
    shadowTrail.cursor += 1;
    persistShadowTrail();
  };

  function shadowSync() {
    const href = layerHref();
    const { items, cursor } = shadowTrail;
    if (items[cursor] === href) return;
    if (cursor > 0 && items[cursor - 1] === href) {
      shadowTrail.cursor -= 1;
      persistShadowTrail();
    } else if (cursor + 1 < items.length && items[cursor + 1] === href) {
      shadowTrail.cursor += 1;
      persistShadowTrail();
    } else {
      shadowPush(href);
    }
  }

  return { shadowTrail, persistShadowTrail, shadowPush, shadowSync };
}

/**
 * @param {{
 *   layerStorageKey: string,
 *   layerHref: () => string,
 *   layerTracking: () => boolean,
 *   origReplaceState: any,
 * }} opts
 */
function createLayerMirrorTracker({ layerStorageKey, layerHref, layerTracking, origReplaceState }) {
  let layerBaseSeq = 0;
  let layerCurrentSeq = 0;
  let layerNextSeq = 1;
  let layerAdopted = false;
  /** @type {{ entries: Array<{ seq: number, href: string }>, cursor: number }} */
  const layerMirror = { entries: [{ seq: 0, href: layerHref() }], cursor: 0 };

  const persistLayerMirror = () => writeSessionJson(layerStorageKey, {
    baseSeq: layerBaseSeq,
    currentSeq: layerCurrentSeq,
    nextSeq: layerNextSeq,
    cursor: layerMirror.cursor,
    entries: layerMirror.entries,
  });

  /** @param {number} seq */
  function syncMirrorToSeq(seq) {
    const idx = layerMirror.entries.findIndex(item => item.seq === seq);
    if (idx >= 0) {
      layerMirror.cursor = idx;
      layerMirror.entries[idx].href = layerHref();
    } else {
      layerMirror.entries.length = layerMirror.cursor + 1;
      layerMirror.entries.push({ seq, href: layerHref() });
      layerMirror.cursor = layerMirror.entries.length - 1;
    }
    persistLayerMirror();
  }

  function resolveMirrorSeqOnTraverse() {
    const href = layerHref();
    const { entries, cursor } = layerMirror;
    if (cursor > 0 && entries[cursor - 1]?.href === href) layerMirror.cursor -= 1;
    else if (cursor + 1 < entries.length && entries[cursor + 1]?.href === href) layerMirror.cursor += 1;
    else if (entries[cursor]?.href !== href) {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i]?.href === href) { layerMirror.cursor = i; break; }
      }
    }
    const resolved = entries[layerMirror.cursor]?.seq;
    if (typeof resolved === 'number') {
      layerCurrentSeq = resolved;
      persistLayerMirror();
      return resolved;
    }
    return null;
  }

  function adoptLayerHistory() {
    if (layerAdopted) return;
    layerAdopted = true;
    const existingSeq = readLayerSeq(history?.state);
    if (existingSeq !== null) {
      layerBaseSeq = layerCurrentSeq = existingSeq;
      layerNextSeq = existingSeq + 1;
      layerMirror.entries = [{ seq: existingSeq, href: layerHref() }];
      layerMirror.cursor = 0;
      persistLayerMirror();
      return;
    }
    const stored = readSessionJson(layerStorageKey);
    if (stored && Array.isArray(stored.entries) && typeof stored.cursor === 'number' && stored.entries[stored.cursor]?.href === layerHref()) {
      layerBaseSeq = typeof stored.baseSeq === 'number' ? stored.baseSeq : 0;
      layerCurrentSeq = typeof stored.currentSeq === 'number' ? stored.currentSeq : layerBaseSeq;
      layerNextSeq = typeof stored.nextSeq === 'number' ? stored.nextSeq : layerCurrentSeq + 1;
      layerMirror.entries = stored.entries;
      layerMirror.cursor = stored.cursor;
      return;
    }
    if (origReplaceState && canStampState(history?.state)) {
      try { origReplaceState.call(history, stampLayerSeq(history.state, layerCurrentSeq), '', location.href); } catch { /* 忽略 */ }
    }
    layerMirror.entries = [{ seq: layerCurrentSeq, href: layerHref() }];
    layerMirror.cursor = 0;
    persistLayerMirror();
  }

  if (layerTracking()) adoptLayerHistory();

  return {
    layerMirror,
    adoptLayerHistory,
    syncMirrorToSeq,
    resolveMirrorSeqOnTraverse,
    persistLayerMirror,
    getLayerSteps: () => Math.max(0, layerCurrentSeq - layerBaseSeq),
    setCurrentSeq: (/** @type {number} */ seq) => { layerCurrentSeq = seq; },
    allocateNextSeq: () => {
      const next = layerNextSeq++;
      layerCurrentSeq = next;
      return next;
    },
    getCurrentSeq: () => layerCurrentSeq,
  };
}

/** @param {{ script: any, boardId: string, state: import('./bridge-env.d.ts').BridgeState, origReplaceState: any }} ctx */
export function createLayerAndShadowHistory({ script, boardId, state, origReplaceState }) {
  const scopeId = boardId || script?.dataset?.miyooBoard || 'default';
  const layerStorageKey = `${LAYER_SEQ_KEY}:${scopeId}`;
  const h5TrailStorageKey = `__miyooH5Trail:${scopeId}`;
  const layerHref = () => (typeof location !== 'undefined' && location?.href) || '';
  const stackHint = script?.dataset?.miyooStack === 'true' && !state.isPc;
  const layerTracking = () => !window.navigation && (state.stackDeclared ? state.stackEnabled : stackHint);

  const mirror = createLayerMirrorTracker({ layerStorageKey, layerHref, layerTracking, origReplaceState });
  const shadow = createShadowTrailTracker(h5TrailStorageKey, state.canvasOrigin, layerHref);

  return {
    layerHref,
    canStampState,
    readLayerSeq,
    stampLayerSeq,
    layerTracking,
    adoptLayerHistory: mirror.adoptLayerHistory,
    shadowTrail: shadow.shadowTrail,
    persistShadowTrail: shadow.persistShadowTrail,
    shadowPush: shadow.shadowPush,
    shadowSync: shadow.shadowSync,
    onPopState(/** @type {any} */ eventState) {
      shadow.shadowSync();
      if (!layerTracking()) return;
      const seq = readLayerSeq(eventState);
      if (seq !== null) {
        mirror.setCurrentSeq(seq);
        mirror.syncMirrorToSeq(seq);
      } else {
        mirror.resolveMirrorSeqOnTraverse();
      }
    },
    onHashChange() {
      shadow.shadowSync();
      if (!layerTracking()) return;
      const seq = readLayerSeq(history?.state);
      if (seq !== null) {
        mirror.setCurrentSeq(seq);
        mirror.syncMirrorToSeq(seq);
        return;
      }
      if (mirror.layerMirror.entries[mirror.layerMirror.cursor]?.href === layerHref()) {
        mirror.setCurrentSeq(mirror.layerMirror.entries[mirror.layerMirror.cursor].seq);
        return;
      }
      const nextSeq = mirror.allocateNextSeq();
      if (origReplaceState && canStampState(history?.state)) {
        try { origReplaceState.call(history, stampLayerSeq(history.state, nextSeq), '', location.href); } catch { /* 忽略 */ }
      }
      mirror.layerMirror.entries.length = mirror.layerMirror.cursor + 1;
      mirror.layerMirror.entries.push({ seq: nextSeq, href: layerHref() });
      mirror.layerMirror.cursor = mirror.layerMirror.entries.length - 1;
      mirror.persistLayerMirror();
    },
    allocateSeqForWrite(/** @type {'pushState' | 'replaceState'} */ name) {
      return name === 'pushState' ? mirror.allocateNextSeq() : mirror.getCurrentSeq();
    },
    recordLayerWrite(/** @type {'pushState' | 'replaceState'} */ name, /** @type {number} */ seq) {
      if (name === 'pushState') {
        mirror.layerMirror.entries.length = mirror.layerMirror.cursor + 1;
        mirror.layerMirror.entries.push({ seq, href: layerHref() });
        mirror.layerMirror.cursor = mirror.layerMirror.entries.length - 1;
      } else if (mirror.layerMirror.entries[mirror.layerMirror.cursor]) {
        mirror.layerMirror.entries[mirror.layerMirror.cursor] = { seq, href: layerHref() };
      }
      mirror.persistLayerMirror();
    },
    layerBackSteps() {
      const nav = window.navigation;
      if (nav && typeof nav.canGoBack === 'boolean') {
        if (!nav.canGoBack) return !state.stackEnabled && shadow.shadowTrail.cursor > 0 ? shadow.shadowTrail.cursor : 0;
        const index = nav.currentEntry?.index;
        return typeof index === 'number' && index > 0 ? index : Infinity;
      }
      if ((state.stackEnabled || !state.stackDeclared) && layerTracking()) return mirror.getLayerSteps();
      return shadow.shadowTrail.cursor;
    },
    canGoForward() {
      const nav = window.navigation;
      if (nav && typeof nav.canGoForward === 'boolean') return nav.canGoForward;
      return layerTracking()
        ? mirror.layerMirror.cursor < mirror.layerMirror.entries.length - 1
        : shadow.shadowTrail.cursor < shadow.shadowTrail.items.length - 1;
    },
  };
}
