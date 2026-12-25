import {
  BRIDGE_CHANNEL,
  BRIDGE_COMMANDS,
  BRIDGE_HOST_TYPES,
  BRIDGE_PAGE_TYPES,
} from '@miyoo/schema/bridge-messages';
import { safeRandomUUID } from '@miyoo/schema/uuid';

export function installNestedModule(ctx) {
  const { bridgeURL, sandboxed } = ctx;
  const nestedFrames = new Map();
  let nestedObserver;

  function nestedMetrics(record) {
    const rect = record.frame.getBoundingClientRect(), sx = rect.width / record.frame.offsetWidth, sy = rect.height / record.frame.offsetHeight;
    return {
      x: ctx.canvasMetrics.x + (rect.left + record.frame.clientLeft * sx) * ctx.canvasMetrics.sx,
      y: ctx.canvasMetrics.y + (rect.top + record.frame.clientTop * sy) * ctx.canvasMetrics.sy,
      sx: ctx.canvasMetrics.sx * sx,
      sy: ctx.canvasMetrics.sy * sy,
      dpr: ctx.canvasMetrics.dpr,
      clip: ctx.canvasMetrics.clip,
    };
  }

  function nestedPost(record, cmd, payload = {}, id = safeRandomUUID()) {
    if (!record.connected) return;
    try {
      record.frame?.contentWindow?.postMessage?.({
        channel: BRIDGE_CHANNEL, type: BRIDGE_HOST_TYPES.REQUEST, frameId: record.frameId, token: record.token, id, cmd, payload,
      }, window.origin);
    } catch { /* detached nested frame */ }
  }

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

  function nestedPoint(record, point) {
    if (!point) return null;
    const rect = record.frame.getBoundingClientRect(), scaleX = rect.width / record.frame.offsetWidth, scaleY = rect.height / record.frame.offsetHeight;
    return {
      x: rect.left + (record.frame.clientLeft + point.x) * scaleX,
      y: rect.top + (record.frame.clientTop + point.y) * scaleY,
      width: innerWidth,
      height: innerHeight,
    };
  }

  function setCanvasZoomShortcuts(active) {
    if (ctx.canvasZoomShortcuts === active) return;
    ctx.canvasZoomShortcuts = active;
    for (const record of nestedFrames.values()) nestedPost(record, BRIDGE_COMMANDS.CANVAS_ZOOM_SHORTCUTS, { active });
  }

  function nestedNotes(record) {
    const css = ctx.selectorOf(record.frame);
    return ctx.notes.flatMap(note => {
      const frames = note?.anchor?.topology?.frames?.length
        ? note.anchor.topology.frames
        : (note?.anchor?.frames ?? []);
      const first = frames[0];
      if (!first) return [];
      const matchesFrame = first.selector === css || ctx.find?.(first.selector) === record.frame;
      if (!matchesFrame) return [];
      const restFrames = frames.slice(1);
      return [{
        ...note,
        anchor: {
          ...note.anchor,
          route: first.route,
          frames: restFrames,
          ...(note.anchor?.topology
            ? {
                topology: {
                  ...note.anchor.topology,
                  route: first.route,
                  frames: restFrames,
                },
              }
            : {}),
        },
      }];
    });
  }

  function syncNested(record) {
    if (!record.connected) return;
    nestedPost(record, BRIDGE_COMMANDS.SET_CANVAS_TOOL, { tool: ctx.canvasTool });
    nestedPost(record, BRIDGE_COMMANDS.CANVAS_ZOOM_SHORTCUTS, { active: ctx.canvasZoomShortcuts });
    nestedPost(record, BRIDGE_COMMANDS.CANVAS_METRICS, { active: ctx.canvasInteractive, metrics: nestedMetrics(record) });
    nestedPost(record, BRIDGE_COMMANDS.CANVAS_SPACE, { active: ctx.space || ctx.hostSpace });
    nestedPost(record, BRIDGE_COMMANDS.CANVAS_PICK, { active: ctx.modifierPick });
    nestedPost(record, BRIDGE_COMMANDS.SYNC_ANCHORS, { notes: nestedNotes(record) });
  }

  function disconnectNested(record) {
    if (ctx.pointerOwner === record) ctx.clearCommentPointer();
    record.connected = false;
    record.synced = false;
    record.points = {};
    for (const pending of record.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('组件页面桥已断开'));
    }
    record.pending.clear();
    if (ctx.activeNested === record) ctx.activeNested = null;
    ctx.scheduleAnchors();
  }

  function sameOriginFrame(frame) {
    try {
      return !sandboxed && frame.contentDocument?.head && frame.contentWindow.origin === window.origin
        ? frame.contentDocument : null;
    } catch { return null; }
  }

  function nestedDocument(record) {
    const doc = sameOriginFrame(record.frame);
    if (doc !== record.document) {
      disconnectNested(record);
      record.document = doc;
    }
    return doc;
  }

  function scanNested() {
    for (const [frame, record] of nestedFrames) if (!frame.isConnected) {
      disconnectNested(record);
      frame.removeEventListener('load', record.load);
      nestedFrames.delete(frame);
    }
    for (const frame of document.querySelectorAll('iframe')) {
      if (nestedFrames.has(frame)) continue;
      const record = { frame, frameId: safeRandomUUID(), pending: new Map(), points: {} };
      const connect = () => {
        const doc = nestedDocument(record);
        if (!doc) return;
        if (doc.URL === 'about:blank' && (frame.hasAttribute('src') || frame.hasAttribute('srcdoc'))) return;
        if (doc.documentElement.hasAttribute('data-miyoo-bridge')) bindNested(record);
        if (bridgeURL && !doc.documentElement.hasAttribute('data-miyoo-bridge') && !doc.querySelector('script[data-miyoo-canvas-origin]')) {
          const script = doc.createElement('script');
          script.dataset.miyooCanvasOrigin = window.origin;
          if (ctx.isPc) script.dataset.miyooPc = 'true';
          else script.dataset.miyooSafeArea = '{"top":0,"right":0,"bottom":0,"left":0}';
          if (!ctx.rewriteEnabled) script.dataset.miyooSafeAreaRewrite = 'false';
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

  function startNested() {
    if (nestedObserver) return;
    nestedObserver = new MutationObserver(scanNested);
    nestedObserver.observe(document.documentElement, { childList: true, subtree: true });
    scanNested();
  }

  function nestedSelector(record, selector) {
    return 'miyoo-frame:' + JSON.stringify([ctx.selectorOf(record.frame), selector]);
  }

  function viaNested(cmd, payload, local) {
    if (!payload.selector?.startsWith?.('miyoo-frame:')) return local(payload);
    const [frame, selector] = JSON.parse(payload.selector.slice('miyoo-frame:'.length));
    const record = nestedFrames.get(ctx.find(frame));
    if (!record?.connected || !nestedDocument(record)) return null;
    return nestedRequest(record, cmd, { ...payload, selector });
  }

  function bindNested(record) {
    if (record.connected) return;
    record.token = safeRandomUUID();
    record.connected = true;
    record.frame.contentWindow.postMessage({
      channel: BRIDGE_CHANNEL, type: BRIDGE_HOST_TYPES.INIT, frameId: record.frameId, token: record.token,
    }, window.origin);
  }

  function receiveNested(event) {
    if (!ctx.binding || sandboxed || event.origin !== window.origin) return;
    const data = event.data;
    if (data?.channel !== BRIDGE_CHANNEL) return;
    let record = [...nestedFrames.values()].find(item => event.source === item.frame.contentWindow);
    if (!record && data.type === BRIDGE_PAGE_TYPES.HELLO) {
      scanNested();
      record = [...nestedFrames.values()].find(item => event.source === item.frame.contentWindow);
    }
    if (!record || !nestedDocument(record)) return;
    if (data.type === BRIDGE_PAGE_TYPES.HELLO && data.sandboxed === false) {
      bindNested(record);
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
      ctx.scheduleAnchors();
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
    } else if (data.type === BRIDGE_PAGE_TYPES.INSPECT_SELECT && (ctx.canvasTool === 'edit' || data.enterEdit === true)) {
      ctx.activeNested = record;
      if (data.enterEdit === true) ctx.pendingEnterEdit = true;
      ctx.editTarget?.removeAttribute('data-miyoo-canvas-selected');
      ctx.editTarget = null;
      ctx.editHit = null;
      ctx.renderMeasurement();
      for (const other of nestedFrames.values()) if (other !== record) nestedPost(other, BRIDGE_COMMANDS.CLEAR_SELECTION);
      const frameEntry = {
        selector: ctx.selectorOf(record.frame),
        route: data.element?.anchor?.topology?.route ?? data.element?.anchor?.route ?? '/',
      };
      const parentRoute = ctx.cleanURL();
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
      ctx.signal(BRIDGE_PAGE_TYPES.INSPECT_SELECT, { element, ...(data.enterEdit === true ? { enterEdit: true } : null) });
    } else if (data.type === BRIDGE_PAGE_TYPES.COMMENT_POINTER && ctx.pointerEnabled() && record.synced) {
      const point = data.point;
      if (point === null) {
        if (ctx.pointerOwner === record) ctx.clearCommentPointer();
      } else if (Number.isFinite(point?.x) && Number.isFinite(point?.y) &&
          point.x >= 0 && point.x < record.frame.clientWidth && point.y >= 0 && point.y < record.frame.clientHeight) {
        const mapped = nestedPoint(record, point);
        if (data.released === true) {
          if (document.elementFromPoint(mapped.x, mapped.y) === record.frame) {
            ctx.signal(BRIDGE_PAGE_TYPES.COMMENT_POINTER, { point: { x: mapped.x, y: mapped.y }, released: true });
          }
        } else ctx.commentPointer(mapped.x, mapped.y, record);
      }
    } else if (data.type === BRIDGE_PAGE_TYPES.ANNOTATION_ADD && ctx.canvasTool === 'comment') {
      const { anchor, point } = data;
      const frameEntry = { selector: ctx.selectorOf(record.frame), route: anchor?.topology?.route ?? anchor?.route ?? '/' };
      const nextFrames = [frameEntry, ...(anchor?.topology?.frames ?? anchor?.frames ?? [])];
      const nextRoute = ctx.cleanURL();
      ctx.signal(BRIDGE_PAGE_TYPES.ANNOTATION_ADD, {
        point: nestedPoint(record, point),
        anchor: {
          ...anchor,
          route: nextRoute,
          frames: nextFrames,
          ...(anchor?.topology ? {
            topology: {
              ...anchor.topology,
              route: nextRoute,
              frames: nextFrames,
            },
          } : {}),
        },
      });
    } else if (data.type === BRIDGE_PAGE_TYPES.ANCHOR_POINTS) {
      record.points = data.points;
      ctx.scheduleAnchors(true);
    } else if (data.type === BRIDGE_PAGE_TYPES.ANCHOR_CROP) {
      ctx.signal(BRIDGE_PAGE_TYPES.ANCHOR_CROP, { anchorId: data.anchorId, crop: data.crop });
    } else if (data.type === BRIDGE_PAGE_TYPES.SHORTCUT) {
      ctx.signal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: data.key, redo: data.redo });
    } else if (data.type === BRIDGE_PAGE_TYPES.CANVAS_POINTER) {
      ctx.signal(BRIDGE_PAGE_TYPES.CANVAS_POINTER, { x: data.x, y: data.y, phase: data.phase });
    } else if (data.type === BRIDGE_PAGE_TYPES.CANVAS_ZOOM) {
      ctx.signal(BRIDGE_PAGE_TYPES.CANVAS_ZOOM, {
        x: data.x, y: data.y, deltaY: data.deltaY, deltaMode: data.deltaMode,
        pageHeight: data.pageHeight, factor: data.factor, dx: data.dx, dy: data.dy,
      });
    } else if (data.type === BRIDGE_PAGE_TYPES.FOLLOW_LINK) {
      ctx.signal(BRIDGE_PAGE_TYPES.FOLLOW_LINK, { edgeId: data.edgeId });
    } else if (data.type === BRIDGE_PAGE_TYPES.LINK_ANCHOR_HOVER) {
      ctx.signal(BRIDGE_PAGE_TYPES.LINK_ANCHOR_HOVER, { edgeId: data.edgeId ?? null });
    } else if (data.type === BRIDGE_PAGE_TYPES.SPACE) {
      ctx.signal(BRIDGE_PAGE_TYPES.SPACE, { active: data.active === true, ...(data.reason ? { reason: data.reason } : null) });
    }
  }

  ctx.nestedFrames = nestedFrames;
  ctx.nestedMetrics = nestedMetrics;
  ctx.nestedPost = nestedPost;
  ctx.nestedRequest = nestedRequest;
  ctx.nestedPoint = nestedPoint;
  ctx.setCanvasZoomShortcuts = setCanvasZoomShortcuts;
  ctx.nestedNotes = nestedNotes;
  ctx.syncNested = syncNested;
  ctx.disconnectNested = disconnectNested;
  ctx.nestedDocument = nestedDocument;
  ctx.scanNested = scanNested;
  ctx.startNested = startNested;
  ctx.nestedSelector = nestedSelector;
  ctx.viaNested = viaNested;
  ctx.bindNested = bindNested;
  ctx.receiveNested = receiveNested;
}
