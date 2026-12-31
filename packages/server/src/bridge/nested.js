// @ts-check
import {
  BRIDGE_CHANNEL,
  BRIDGE_COMMANDS,
  BRIDGE_HOST_TYPES,
  BRIDGE_PAGE_TYPES,
} from '@miyoo/schema/bridge-messages';
import { safeRandomUUID } from '@miyoo/schema/uuid';

/** @param {any} node */
function isIframeNode(node) {
  return Boolean(node && node.nodeType === 1 && (node.tagName === 'IFRAME' || node.localName === 'iframe'));
}

/** @param {any} node */
function hasIframeInSubtree(node) {
  return isIframeNode(node) || Boolean(node && node.nodeType === 1 && typeof node.querySelector === 'function' && node.querySelector('iframe'));
}

/**
 * @param {MutationRecord[]} mutations
 * @param {Map<Element, any>} nestedFrames
 */
function hasNestedFrameMutation(mutations, nestedFrames) {
  for (const m of mutations) {
    if (m.type !== 'childList') continue;
    for (const added of m.addedNodes ?? []) {
      if (hasIframeInSubtree(added)) return true;
    }
    if (m.removedNodes?.length) {
      for (const removed of m.removedNodes) {
        if (isIframeNode(removed)) return true;
        if (nestedFrames.size > 0 && hasIframeInSubtree(removed)) return true;
      }
      if (nestedFrames.size > 0) {
        for (const frame of nestedFrames.keys()) {
          if (!frame.isConnected) return true;
        }
      }
    }
  }
  return false;
}

/**
 * @param {any} record
 * @param {import('./bridge-env.d.ts').BridgeCanvasMetrics} canvasMetrics
 */
function computeNestedMetrics(record, canvasMetrics) {
  const rect = record.frame.getBoundingClientRect();
  const sx = rect.width / record.frame.offsetWidth;
  const sy = rect.height / record.frame.offsetHeight;
  return {
    x: canvasMetrics.x + (rect.left + record.frame.clientLeft * sx) * canvasMetrics.sx,
    y: canvasMetrics.y + (rect.top + record.frame.clientTop * sy) * canvasMetrics.sy,
    sx: canvasMetrics.sx * sx,
    sy: canvasMetrics.sy * sy,
    dpr: canvasMetrics.dpr,
    clip: canvasMetrics.clip,
  };
}

/**
 * @param {any} record
 * @param {{ x: number, y: number } | null | undefined} point
 */
function computeNestedPoint(record, point) {
  if (!point) return null;
  const rect = record.frame.getBoundingClientRect();
  const scaleX = rect.width / record.frame.offsetWidth;
  const scaleY = rect.height / record.frame.offsetHeight;
  return {
    x: rect.left + (record.frame.clientLeft + point.x) * scaleX,
    y: rect.top + (record.frame.clientTop + point.y) * scaleY,
    width: innerWidth,
    height: innerHeight,
  };
}

/**
 * @param {any} record
 * @param {any[]} notes
 * @param {{ selectorOf: (el: Element) => string, find?: (sel: string) => Element | null }} helpers
 */
function filterNestedNotes(record, notes, { selectorOf, find }) {
  const css = selectorOf(record.frame);
  return notes.flatMap(note => {
    const frames = note?.anchor?.topology?.frames?.length ? note.anchor.topology.frames : (note?.anchor?.frames ?? []);
    const first = frames[0];
    if (!first || (first.selector !== css && find?.(first.selector) !== record.frame)) return [];
    const restFrames = frames.slice(1);
    return [{
      ...note,
      anchor: {
        ...note.anchor,
        route: first.route,
        frames: restFrames,
        ...(note.anchor?.topology ? { topology: { ...note.anchor.topology, route: first.route, frames: restFrames } } : {}),
      },
    }];
  });
}

/** @param {import('./bridge-env.d.ts').BridgeState} state */
function formatNestedSafeAreaUpdate(state) {
  const safeArea = state.currentSafeArea ?? { top: 0, right: 0, bottom: 0, left: 0 };
  return {
    safeArea: { ...safeArea },
    deviceSafeArea: { ...safeArea },
    isPc: Boolean(state.isPc),
    theme: state.boardTheme === 'dark' ? 'dark' : 'light',
    ...(state.safeAreaMode === 'inset' || state.safeAreaMode === 'cover' ? { safeAreaMode: state.safeAreaMode } : {}),
    ...(typeof state.safeAreaAdaptCss === 'string' ? { safeAreaAdaptCss: state.safeAreaAdaptCss } : {}),
    ...(typeof state.clientType === 'string' && state.clientType ? { clientType: state.clientType } : {}),
    ...(typeof state.version === 'string' && state.version ? { version: state.version } : {}),
    ...(typeof state.themeParam === 'string' ? { themeParam: state.themeParam } : {}),
  };
}

/** @param {any} ctx */
function scanNestedFrames(ctx) {
  const { nestedFrames, disconnectNested, nestedDocument, bindNested, bridgeURL, state, rewriteEnabled } = ctx;
  for (const [frame, record] of nestedFrames) {
    if (!frame.isConnected) {
      disconnectNested(record);
      frame.removeEventListener('load', record.load);
      nestedFrames.delete(frame);
    }
  }
  for (const frame of document.querySelectorAll('iframe')) {
    if (nestedFrames.has(frame)) continue;
    /** @type {any} */
    const record = { frame, frameId: safeRandomUUID(), pending: new Map(), points: {} };
    const connect = () => {
      const doc = nestedDocument(record);
      if (!doc) return;
      if (doc.URL === 'about:blank' && (frame.hasAttribute('src') || frame.hasAttribute('srcdoc'))) return;
      if (doc.documentElement.hasAttribute('data-miyoo-bridge')) bindNested(record);
      if (bridgeURL && !doc.documentElement.hasAttribute('data-miyoo-bridge') && !doc.querySelector('script[data-miyoo-canvas-origin]')) {
        const script = doc.createElement('script');
        script.dataset.miyooCanvasOrigin = window.origin;
        if (state.isPc) script.dataset.miyooPc = 'true';
        else {
          const area = state.currentSafeArea ?? { top: 0, right: 0, bottom: 0, left: 0 };
          script.dataset.miyooSafeArea = JSON.stringify(area);
          if (state.safeAreaMode === 'inset' || state.safeAreaMode === 'cover') {
            script.dataset.miyooSafeAreaMode = state.safeAreaMode;
          }
          if (state.safeAreaAdaptCss) script.dataset.miyooSafeAreaAdapt = state.safeAreaAdaptCss;
        }
        if (state.themeParam) script.dataset.miyooThemeParam = state.themeParam;
        if (!rewriteEnabled) script.dataset.miyooSafeAreaRewrite = 'false';
        script.src = bridgeURL;
        doc.head.append(script);
      }
    };
    record.load = connect;
    nestedFrames.set(frame, record);
    frame.addEventListener('load', connect);
    connect();
  }
}

/**
 * @param {any} ctx
 * @param {any} record
 * @param {any} data
 */
function forwardNestedInspectSelect(ctx, record, data) {
  const { state, renderMeasurement, nestedFrames, nestedPost, selectorOf, cleanURL, nestedSelector, signal } = ctx;
  state.activeNested = record;
  if (data.enterEdit === true) state.pendingEnterEdit = true;
  state.editTarget?.removeAttribute('data-miyoo-canvas-selected');
  state.editTarget = null;
  state.editHit = null;
  renderMeasurement?.();
  for (const other of nestedFrames.values()) if (other !== record) nestedPost(other, BRIDGE_COMMANDS.CLEAR_SELECTION);
  const frameEntry = {
    selector: selectorOf(record.frame),
    route: data.element?.anchor?.topology?.route ?? data.element?.anchor?.route ?? '/',
  };
  const parentRoute = cleanURL();
  const nestedAnchor = data.element?.anchor
    ? {
        ...data.element.anchor,
        route: parentRoute,
        frames: [frameEntry, ...(data.element.anchor.topology?.frames ?? data.element.anchor.frames ?? [])],
        ...(data.element.anchor.topology
          ? {
              topology: {
                ...data.element.anchor.topology,
                route: parentRoute,
                frames: [frameEntry, ...(data.element.anchor.topology.frames ?? [])],
              },
            }
          : {}),
      }
    : undefined;
  const element = data.element && {
    ...data.element,
    selector: nestedSelector(record, data.element.selector),
    ...(nestedAnchor ? { anchor: nestedAnchor } : {}),
    ...(data.element.expandTarget?.selector
      ? { expandTarget: { ...data.element.expandTarget, selector: nestedSelector(record, data.element.expandTarget.selector) } }
      : {}),
  };
  signal(BRIDGE_PAGE_TYPES.INSPECT_SELECT, { element, ...(data.enterEdit === true ? { enterEdit: true } : null) });
}

/**
 * @param {any} ctx
 * @param {MessageEvent} event
 */
function dispatchNestedMessage(ctx, event) {
  const {
    sandboxed, state, pendingEarlyHellos, nestedFrames, scanNested, nestedDocument,
    bindNested, disconnectNested, syncNested, scheduleAnchors, nestedSelector,
    pointerEnabled, clearCommentPointer, nestedPoint, signal, commentPointer,
    selectorOf, cleanURL,
  } = ctx;
  if (sandboxed || event.origin !== window.origin) return;
  const data = event.data;
  if (data?.channel !== BRIDGE_CHANNEL) return;
  if (!state.binding) {
    if (data.type === BRIDGE_PAGE_TYPES.HELLO && data.sandboxed === false && event.source && pendingEarlyHellos.size < 32) {
      pendingEarlyHellos.add(event.source);
    }
    return;
  }
  let record = [...nestedFrames.values()].find(item => event.source === item.frame.contentWindow);
  if (!record && data.type === BRIDGE_PAGE_TYPES.HELLO) {
    scanNested();
    record = [...nestedFrames.values()].find(item => event.source === item.frame.contentWindow);
  }
  if (!record || !nestedDocument(record)) return;
  if (data.type === BRIDGE_PAGE_TYPES.HELLO && data.sandboxed === false) {
    bindNested(record, { force: true });
    return;
  }
  if (!record.connected || data.frameId !== record.frameId || data.token !== record.token) return;
  if (data.type === BRIDGE_PAGE_TYPES.PAGEHIDE) {
    disconnectNested(record);
  } else if (data.type === BRIDGE_PAGE_TYPES.STATE) {
    if (!record.synced) {
      record.synced = true;
      syncNested(record);
    }
    scheduleAnchors?.();
  } else if (data.type === BRIDGE_PAGE_TYPES.RESPONSE) {
    const pending = record.pending.get(data.id);
    if (!pending) return;
    record.pending.delete(data.id);
    clearTimeout(pending.timer);
    if (!data.ok) pending.reject(new Error(data.error));
    else {
      const result = data.result;
      const element = result?.element ?? result;
      if (element?.selector) element.selector = nestedSelector(record, element.selector);
      if (element?.expandTarget?.selector) {
        element.expandTarget = { ...element.expandTarget, selector: nestedSelector(record, element.expandTarget.selector) };
      }
      pending.resolve(result);
    }
  } else if (data.type === BRIDGE_PAGE_TYPES.INSPECT_SELECT && (state.canvasTool === 'edit' || data.enterEdit === true)) {
    forwardNestedInspectSelect(ctx, record, data);
  } else if (data.type === BRIDGE_PAGE_TYPES.COMMENT_POINTER && pointerEnabled?.() && record.synced) {
    const pt = data.point;
    if (pt === null) {
      if (state.pointerOwner === record) clearCommentPointer?.();
    } else if (Number.isFinite(pt?.x) && Number.isFinite(pt?.y) && pt.x >= 0 && pt.x < record.frame.clientWidth && pt.y >= 0 && pt.y < record.frame.clientHeight) {
      const mapped = nestedPoint(record, pt);
      if (mapped) {
        if (data.released === true) {
          if (document.elementFromPoint(mapped.x, mapped.y) === record.frame) {
            signal(BRIDGE_PAGE_TYPES.COMMENT_POINTER, { point: { x: mapped.x, y: mapped.y }, released: true });
          }
        } else {
          commentPointer?.(mapped.x, mapped.y, record);
        }
      }
    }
  } else if (data.type === BRIDGE_PAGE_TYPES.ANNOTATION_ADD && state.canvasTool === 'comment') {
    const { anchor, point } = data;
    const frameEntry = { selector: selectorOf(record.frame), route: anchor?.topology?.route ?? anchor?.route ?? '/' };
    const nextFrames = [frameEntry, ...(anchor?.topology?.frames ?? anchor?.frames ?? [])];
    const nextRoute = cleanURL();
    signal(BRIDGE_PAGE_TYPES.ANNOTATION_ADD, {
      point: nestedPoint(record, point),
      anchor: {
        ...anchor,
        route: nextRoute,
        frames: nextFrames,
        ...(anchor?.topology ? { topology: { ...anchor.topology, route: nextRoute, frames: nextFrames } } : {}),
      },
    });
  } else if (data.type === BRIDGE_PAGE_TYPES.ANCHOR_POINTS) {
    record.points = data.points;
    scheduleAnchors?.(true);
  } else if (data.type === BRIDGE_PAGE_TYPES.ANCHOR_CROP) {
    signal(BRIDGE_PAGE_TYPES.ANCHOR_CROP, { anchorId: data.anchorId, crop: data.crop });
  } else if (data.type === BRIDGE_PAGE_TYPES.SHORTCUT) {
    signal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: data.key, redo: data.redo });
  } else if (data.type === BRIDGE_PAGE_TYPES.CANVAS_POINTER) {
    signal(BRIDGE_PAGE_TYPES.CANVAS_POINTER, { x: data.x, y: data.y, phase: data.phase });
  } else if (data.type === BRIDGE_PAGE_TYPES.CANVAS_ZOOM) {
    signal(BRIDGE_PAGE_TYPES.CANVAS_ZOOM, {
      x: data.x, y: data.y, deltaY: data.deltaY, deltaMode: data.deltaMode,
      pageHeight: data.pageHeight, factor: data.factor, dx: data.dx, dy: data.dy,
    });
  } else if (data.type === BRIDGE_PAGE_TYPES.FOLLOW_LINK) {
    signal(BRIDGE_PAGE_TYPES.FOLLOW_LINK, { edgeId: data.edgeId });
  } else if (data.type === BRIDGE_PAGE_TYPES.LINK_ANCHOR_HOVER) {
    signal(BRIDGE_PAGE_TYPES.LINK_ANCHOR_HOVER, { edgeId: data.edgeId ?? null });
  } else if (data.type === BRIDGE_PAGE_TYPES.SPACE) {
    signal(BRIDGE_PAGE_TYPES.SPACE, { active: data.active === true, ...(data.reason ? { reason: data.reason } : null) });
  }
}

/** @param {any} ctx */
function createNestedTransport(ctx) {
  const { state, sandboxed, nestedFrames, clearCommentPointer, scheduleAnchors, buildNestedSafeAreaUpdate } = ctx;

  /**
   * @param {any} record
   * @param {string} cmd
   * @param {Record<string, unknown>} [payload]
   * @param {string} [id]
   */
  function nestedPost(record, cmd, payload = {}, id = safeRandomUUID()) {
    if (!record.connected) return;
    try {
      record.frame?.contentWindow?.postMessage?.({
        channel: BRIDGE_CHANNEL, type: BRIDGE_HOST_TYPES.REQUEST, frameId: record.frameId, token: record.token, id, cmd, payload,
      }, window.origin);
    } catch { /* detached nested frame */ }
  }

  /**
   * @param {any} record
   * @param {string} cmd
   * @param {Record<string, unknown>} [payload]
   * @returns {Promise<any>}
   */
  function nestedRequest(record, cmd, payload) {
    if (!record.connected) throw new Error('组件页面尚未就绪');
    const id = safeRandomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        record.pending.delete(id);
        reject(new Error('组件页面桥响应超时'));
      }, cmd === BRIDGE_COMMANDS.FOCUS_ANCHOR || cmd === BRIDGE_COMMANDS.RESTORE_ANCHOR_V2 ? 14000 : 1500);
      record.pending.set(id, { resolve, reject, timer });
      nestedPost(record, cmd, payload, id);
    });
  }

  /** @param {any} record */
  function disconnectNested(record) {
    if (state.pointerOwner === record) clearCommentPointer?.();
    record.connected = false;
    record.synced = false;
    record.points = {};
    for (const pending of record.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('组件页面桥已断开'));
    }
    record.pending.clear();
    if (state.activeNested === record) state.activeNested = null;
    scheduleAnchors?.();
  }

  /** @param {any} record */
  function nestedDocument(record) {
    let doc = null;
    try {
      doc = !sandboxed && record.frame.contentDocument?.head && record.frame.contentWindow.origin === window.origin
        ? record.frame.contentDocument
        : null;
    } catch { doc = null; }
    if (doc !== record.document) {
      disconnectNested(record);
      record.document = doc;
    }
    return doc;
  }

  /**
   * @param {any} record
   * @param {{ force?: boolean }} [options]
   */
  function bindNested(record, { force = false } = {}) {
    if (record.connected && !force) return;
    if (record.connected) disconnectNested(record);
    record.token = safeRandomUUID();
    record.connected = true;
    record.synced = false;
    record.frame.contentWindow.postMessage({
      channel: BRIDGE_CHANNEL,
      type: BRIDGE_HOST_TYPES.INIT,
      frameId: record.frameId,
      token: record.token,
      ...(state.currentSafeArea ? { initialSafeArea: buildNestedSafeAreaUpdate() } : {}),
    }, window.origin);
  }

  function syncNestedSafeArea() {
    const update = buildNestedSafeAreaUpdate();
    for (const record of nestedFrames.values()) {
      if (!record.connected) continue;
      try {
        record.frame?.contentWindow?.postMessage?.({
          channel: BRIDGE_CHANNEL,
          type: BRIDGE_HOST_TYPES.SAFE_AREA_UPDATE,
          frameId: record.frameId,
          token: record.token,
          ...update,
        }, window.origin);
      } catch { /* detached nested frame */ }
    }
  }

  return { nestedPost, nestedRequest, disconnectNested, nestedDocument, bindNested, syncNestedSafeArea };
}

/**
 * @param {Pick<import('./bridge-env.d.ts').BridgeEnv, 'bridgeURL' | 'sandboxed' | 'rewriteEnabled' | 'cleanURL'>} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {Record<string, any>} [deps]
 */
export function createNestedModule(env, state, deps = {}) {
  const { bridgeURL, sandboxed, rewriteEnabled, cleanURL } = env;
  const {
    signal, find, selectorOf, pointerEnabled,
    clearCommentPointer, commentPointer, renderMeasurement, scheduleAnchors,
  } = deps;
  /** @type {Map<Element, any>} */
  const nestedFrames = new Map();
  /** @type {Set<any>} */
  const pendingEarlyHellos = new Set();
  let nestedStarted = false;

  /** @param {any} record */
  const nestedMetrics = record => computeNestedMetrics(record, state.canvasMetrics);
  /** @param {any} record @param {{ x: number, y: number } | null | undefined} pt */
  const nestedPoint = (record, pt) => computeNestedPoint(record, pt);
  /** @param {any} record */
  const nestedNotes = record => filterNestedNotes(record, state.notes, { selectorOf, find });
  const buildNestedSafeAreaUpdate = () => formatNestedSafeAreaUpdate(state);
  /** @param {any} record @param {string} selector */
  const nestedSelector = (record, selector) => 'miyoo-frame:' + JSON.stringify([selectorOf(record.frame), selector]);

  const {
    nestedPost, nestedRequest, disconnectNested, nestedDocument, bindNested, syncNestedSafeArea,
  } = createNestedTransport({ state, sandboxed, nestedFrames, clearCommentPointer, scheduleAnchors, buildNestedSafeAreaUpdate });

  /** @param {boolean} active */
  function setCanvasZoomShortcuts(active) {
    if (state.canvasZoomShortcuts === active) return;
    state.canvasZoomShortcuts = active;
    for (const record of nestedFrames.values()) nestedPost(record, BRIDGE_COMMANDS.CANVAS_ZOOM_SHORTCUTS, { active });
  }

  /** @param {any} record */
  function syncNested(record) {
    if (!record.connected) return;
    nestedPost(record, BRIDGE_COMMANDS.SET_CANVAS_TOOL, { tool: state.canvasTool });
    nestedPost(record, BRIDGE_COMMANDS.CANVAS_ZOOM_SHORTCUTS, { active: state.canvasZoomShortcuts });
    nestedPost(record, BRIDGE_COMMANDS.CANVAS_METRICS, { active: state.canvasInteractive, metrics: nestedMetrics(record) });
    nestedPost(record, BRIDGE_COMMANDS.CANVAS_SPACE, { active: state.space || state.hostSpace });
    nestedPost(record, BRIDGE_COMMANDS.CANVAS_PICK, { active: state.modifierPick });
    nestedPost(record, BRIDGE_COMMANDS.SYNC_ANCHORS, { notes: nestedNotes(record) });
  }

  const scanNested = () => scanNestedFrames({
    nestedFrames, disconnectNested, nestedDocument, bindNested, bridgeURL, state, rewriteEnabled,
  });

  function startNested() {
    nestedStarted = true;
    scanNested();
    if (!state.binding || sandboxed || !pendingEarlyHellos.size) return;
    const sources = [...pendingEarlyHellos];
    pendingEarlyHellos.clear();
    for (const sourceWin of sources) {
      let record = [...nestedFrames.values()].find(item => item.frame?.contentWindow === sourceWin);
      if (!record) {
        scanNested();
        record = [...nestedFrames.values()].find(item => item.frame?.contentWindow === sourceWin);
      }
      if (record && nestedDocument(record) && !record.connected) bindNested(record);
    }
  }

  function resetAllNested() {
    nestedStarted = false;
    pendingEarlyHellos.clear();
    for (const record of nestedFrames.values()) disconnectNested(record);
  }

  /** @param {MutationRecord[]} mutations */
  function notifyNestedMutations(mutations) {
    if (!nestedStarted || sandboxed || !Array.isArray(mutations)) return;
    if (hasNestedFrameMutation(mutations, nestedFrames)) scanNested();
  }

  /**
   * @param {string} cmd
   * @param {any} payload
   * @param {(payload: any) => any} local
   */
  function viaNested(cmd, payload, local) {
    if (!payload?.selector?.startsWith?.('miyoo-frame:')) return local(payload);
    let parsed;
    try { parsed = JSON.parse(payload.selector.slice('miyoo-frame:'.length)); } catch { return null; }
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [frame, selector] = parsed;
    const record = nestedFrames.get(find(frame));
    if (!record?.connected || !nestedDocument(record)) return null;
    return nestedRequest(record, cmd, { ...payload, selector });
  }

  const msgCtx = {
    sandboxed, state, pendingEarlyHellos, nestedFrames, scanNested, nestedDocument,
    bindNested, disconnectNested, syncNested, scheduleAnchors, nestedSelector,
    pointerEnabled, clearCommentPointer, nestedPoint, signal, commentPointer,
    renderMeasurement, nestedPost, selectorOf, cleanURL,
  };

  /** @param {MessageEvent} event */
  const receiveNested = event => dispatchNestedMessage(msgCtx, event);

  return {
    nestedFrames, nestedMetrics, nestedPost, nestedRequest, nestedPoint,
    setCanvasZoomShortcuts, nestedNotes, syncNested, syncNestedSafeArea,
    buildNestedSafeAreaUpdate, disconnectNested, nestedDocument, scanNested,
    startNested, resetAllNested, notifyNestedMutations, nestedSelector,
    viaNested, bindNested, receiveNested,
  };
}
