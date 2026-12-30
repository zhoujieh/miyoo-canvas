/**
 * 画板（Host）与页面内桥 / 帧加载器（Page）之间的 `postMessage` 协议消息目录。
 * 此模块保持纯 ESM、无 Node 内置依赖，供画板前端、服务端与页面内桥共同引用。
 */

export const BRIDGE_CHANNEL = 'miyoo-bridge/1';

export const BRIDGE_HOST_TYPES = Object.freeze({
  INIT: 'init',
  SAFE_AREA_UPDATE: 'safeAreaUpdate',
  REQUEST: 'request',
  REQUEST_AUTH_STATE: 'request-auth-state',
});

export const BRIDGE_PAGE_TYPES = Object.freeze({
  BOARD_REQUEST: 'board-request',
  NESTED_RELEASE: 'nested-release',
  CONTENT_READY: 'content-ready',
  HELLO: 'hello',
  PAGEHIDE: 'pagehide',
  STATE: 'state',
  RESPONSE: 'response',
  NATIVE_CALLS: 'nativeCalls',
  STATUS_BAR_APPEARANCE: 'statusBarAppearance',
  ANCHOR_POINTS: 'anchor-points',
  ANCHOR_CROP: 'anchor-crop',
  COMMENT_POINTER: 'comment-pointer',
  CANVAS_POINTER: 'canvas-pointer',
  CANVAS_ZOOM: 'canvas-zoom',
  INSPECT_SELECT: 'inspect-select',
  INSPECT_HOVER: 'inspect-hover',
  SHORTCUT: 'shortcut',
  ANNOTATION_ADD: 'annotation-add',
  FOLLOW_LINK: 'follow-link',
  LINK_ANCHOR_HOVER: 'link-anchor-hover',
  SPACE: 'space',
  CONTEXTMENU: 'contextmenu',
  NAVIGATION_STATE: 'navigationState',
  PUSH_PAGE: 'push-page',
  POP_PAGE: 'pop-page',
  OPEN_NATIVE: 'open-native',
  BACK_BOUNDARY: 'back-boundary',
  LINK_ANCHORS: 'link-anchors',
  SNAPSHOT_DIRTY: 'snapshot-dirty',
  AUTH_STATE: 'auth-state',
  AUTH_REQUIRED: 'auth-required',
  LOGIN_ROUTE: 'login-route',
});

export const BRIDGE_COMMANDS = Object.freeze({
  SET_INSPECT_MODE: 'setInspectMode',
  SET_CANVAS_TOOL: 'setCanvasTool',
  CANVAS_ZOOM_SHORTCUTS: 'canvas-zoom-shortcuts',
  CANVAS_SPACE: 'canvas-space',
  CANVAS_PICK: 'canvas-pick',
  CLEAR_HOVER: 'clearHover',
  CANVAS_METRICS: 'canvas-metrics',
  CANVAS_SELECT_PARENT: 'canvas-select-parent',
  PICK_AT: 'pickAt',
  SELECT_ELEMENT: 'selectElement',
  MEASURE_ELEMENT: 'measureElement',
  CLEAR_SELECTION: 'clearSelection',
  APPLY_STYLES: 'applyStyles',
  RESOLVE_SHARED_STYLE: 'resolveSharedStyle',
  CLEAR_SHARED_OUTLINES: 'clearSharedOutlines',
  RESET_ALL_STYLES: 'resetAllStyles',
  SYNC_ANCHORS: 'syncAnchors',
  SYNC_LINK_ANCHORS: 'syncLinkAnchors',
  CAPTURE_ANCHOR: 'captureAnchor',
  FOCUS_ANCHOR: 'focusAnchor',
  RESTORE_ANCHOR_V2: 'restoreAnchorV2',
  PING: 'ping',
  GET_STATE: 'getState',
  CAPTURE_SNAPSHOT: 'captureSnapshot',
  NAVIGATE: 'navigate',
  PROBE_ELEMENT_NAVIGATION: 'probeElementNavigation',
  SCROLL_TO: 'scrollTo',
  SET_THEME: 'setTheme',
  CHECK_AUTH_STATE: 'checkAuthState',
});

export const BRIDGE_INSPECTION_EVENTS = Object.freeze({
  COMMENT_POINTER: BRIDGE_PAGE_TYPES.COMMENT_POINTER,
  COMMENT_POINTER_RELEASE: 'comment-pointer-release',
  CANVAS_POINTER: BRIDGE_PAGE_TYPES.CANVAS_POINTER,
  CANVAS_ZOOM: BRIDGE_PAGE_TYPES.CANVAS_ZOOM,
  INSPECT_SELECT: BRIDGE_PAGE_TYPES.INSPECT_SELECT,
  SHORTCUT: BRIDGE_PAGE_TYPES.SHORTCUT,
  ANNOTATION_ADD: BRIDGE_PAGE_TYPES.ANNOTATION_ADD,
  FOLLOW_LINK: BRIDGE_PAGE_TYPES.FOLLOW_LINK,
  LINK_ANCHOR_HOVER: BRIDGE_PAGE_TYPES.LINK_ANCHOR_HOVER,
  SPACE: BRIDGE_PAGE_TYPES.SPACE,
});

export const BRIDGE_VIEWPORT_FIT_VALUES = Object.freeze(['cover', 'contain', 'auto']);

/** @param {unknown} value */
export function normalizeViewportFit(value) {
  if (typeof value !== 'string') return 'auto';
  const normalized = value.trim().toLowerCase();
  if (normalized === 'cover' || normalized === 'contain' || normalized === 'auto') return normalized;
  return 'auto';
}

export const BRIDGE_ENVELOPE_FIELDS = Object.freeze([
  'channel',
  'type',
  'frameId',
  'token',
]);

/**
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  for (const prop of Object.values(value)) deepFreeze(prop);
  return Object.freeze(value);
}

export const BRIDGE_MESSAGE_CATALOG = deepFreeze({
  channel: BRIDGE_CHANNEL,
  envelopeFields: BRIDGE_ENVELOPE_FIELDS,
  hostMessages: {
    [BRIDGE_HOST_TYPES.INIT]: {
      direction: 'host->page',
      envelopeAuth: false,
      fields: ['frameId', 'token', 'initialSafeArea'],
      nested: true,
    },
    [BRIDGE_HOST_TYPES.SAFE_AREA_UPDATE]: {
      direction: 'host->page',
      envelopeAuth: true,
      fields: [
        'safeArea',
        'safeAreaMode',
        'safeAreaAdaptCss',
        'isPc',
        'theme',
        'stackEnabled',
        'hasStackParent',
        'themeParam',
        'deviceSafeArea',
        'clientType',
        'version',
        'top',
      ],
      nested: true,
    },
    [BRIDGE_HOST_TYPES.REQUEST]: {
      direction: 'host->page',
      envelopeAuth: true,
      fields: ['id', 'cmd', 'payload'],
      nested: true,
    },
    [BRIDGE_HOST_TYPES.REQUEST_AUTH_STATE]: {
      direction: 'host->page',
      envelopeAuth: false,
      fields: [],
      nested: false,
    },
  },
  pageMessages: {
    [BRIDGE_PAGE_TYPES.BOARD_REQUEST]: {
      direction: 'page->host',
      sender: 'loader',
      envelopeAuth: false,
      fields: ['nonce'],
      nestedForwarding: false,
    },
    [BRIDGE_PAGE_TYPES.NESTED_RELEASE]: {
      direction: 'page->host',
      sender: 'loader',
      envelopeAuth: false,
      fields: ['nonce'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.CONTENT_READY]: {
      direction: 'page->host',
      sender: 'loader',
      envelopeAuth: false,
      fields: ['nonce'],
      nestedForwarding: false,
    },
    [BRIDGE_PAGE_TYPES.HELLO]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: false,
      fields: ['sandboxed', 'containerBound', 'viewportFit'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.PAGEHIDE]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: [],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.STATE]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['state'],
      stateFields: [
        'url',
        'route',
        'title',
        'scrollX',
        'scrollY',
        'viewport',
        'documentSize',
        'sandboxed',
        'viewportFit',
        'transparentBackground',
        'safeAreaReady',
        'loadFailed',
        'loadError',
      ],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.RESPONSE]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['id', 'ok', 'result', 'error'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.NATIVE_CALLS]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['calls'],
      nestedForwarding: false,
    },
    [BRIDGE_PAGE_TYPES.STATUS_BAR_APPEARANCE]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['appearance'],
      nestedForwarding: false,
    },
    [BRIDGE_PAGE_TYPES.ANCHOR_POINTS]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['points', 'route'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.ANCHOR_CROP]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['anchorId', 'crop'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.COMMENT_POINTER]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['point', 'released'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.CANVAS_POINTER]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['x', 'y', 'phase'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.CANVAS_ZOOM]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['x', 'y', 'deltaY', 'deltaMode', 'pageHeight', 'factor', 'dx', 'dy'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.INSPECT_SELECT]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['element', 'enterEdit'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.INSPECT_HOVER]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['element'],
      nestedForwarding: false,
    },
    [BRIDGE_PAGE_TYPES.SHORTCUT]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['key', 'redo'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.ANNOTATION_ADD]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['anchor', 'point'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.FOLLOW_LINK]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['edgeId'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.LINK_ANCHOR_HOVER]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['edgeId'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.SPACE]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['active', 'reason'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.CONTEXTMENU]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['x', 'y', 'element'],
      nestedForwarding: false,
    },
    [BRIDGE_PAGE_TYPES.NAVIGATION_STATE]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['canGoBack', 'canGoForward'],
      nestedForwarding: false,
    },
    [BRIDGE_PAGE_TYPES.PUSH_PAGE]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['url', 'presentation'],
      nestedForwarding: false,
    },
    [BRIDGE_PAGE_TYPES.POP_PAGE]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: [],
      nestedForwarding: false,
    },
    [BRIDGE_PAGE_TYPES.OPEN_NATIVE]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['route', 'scheme', 'params', 'platform', 'presentation', 'targetBoardId', 'targetTitle', 'label'],
      nestedForwarding: false,
    },
    [BRIDGE_PAGE_TYPES.BACK_BOUNDARY]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: [],
      nestedForwarding: false,
    },
    [BRIDGE_PAGE_TYPES.LINK_ANCHORS]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['anchors'],
      nestedForwarding: true,
    },
    [BRIDGE_PAGE_TYPES.SNAPSHOT_DIRTY]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['revision', 'reason'],
      nestedForwarding: false,
    },
    [BRIDGE_PAGE_TYPES.AUTH_STATE]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: false,
      fields: ['hasLoginCookie', 'route'],
      nestedForwarding: false,
    },
    [BRIDGE_PAGE_TYPES.AUTH_REQUIRED]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: true,
      fields: ['status'],
      nestedForwarding: false,
    },
    [BRIDGE_PAGE_TYPES.LOGIN_ROUTE]: {
      direction: 'page->host',
      sender: 'bridge',
      envelopeAuth: false,
      fields: ['route'],
      nestedForwarding: false,
    },
  },
  commands: {
    [BRIDGE_COMMANDS.SET_INSPECT_MODE]: {
      payloadFields: ['active'],
      nestedMode: 'none',
    },
    [BRIDGE_COMMANDS.SET_CANVAS_TOOL]: {
      payloadFields: ['tool', 'preserveSelection'],
      nestedMode: 'forward',
    },
    [BRIDGE_COMMANDS.CANVAS_ZOOM_SHORTCUTS]: {
      payloadFields: ['active'],
      nestedMode: 'forward',
    },
    [BRIDGE_COMMANDS.CANVAS_SPACE]: {
      payloadFields: ['active'],
      nestedMode: 'forward',
    },
    [BRIDGE_COMMANDS.CANVAS_PICK]: {
      payloadFields: ['active'],
      nestedMode: 'forward',
    },
    [BRIDGE_COMMANDS.CLEAR_HOVER]: {
      payloadFields: [],
      nestedMode: 'forward',
    },
    [BRIDGE_COMMANDS.CANVAS_METRICS]: {
      payloadFields: ['active', 'metrics'],
      nestedMode: 'forward',
    },
    [BRIDGE_COMMANDS.CANVAS_SELECT_PARENT]: {
      payloadFields: [],
      nestedMode: 'targetActiveNested',
    },
    [BRIDGE_COMMANDS.PICK_AT]: {
      payloadFields: ['x', 'y'],
      nestedMode: 'none',
    },
    [BRIDGE_COMMANDS.SELECT_ELEMENT]: {
      payloadFields: ['selector'],
      nestedMode: 'viaNested',
    },
    [BRIDGE_COMMANDS.MEASURE_ELEMENT]: {
      payloadFields: ['selector', 'route'],
      nestedMode: 'viaNested',
    },
    [BRIDGE_COMMANDS.CLEAR_SELECTION]: {
      payloadFields: [],
      nestedMode: 'forward',
    },
    [BRIDGE_COMMANDS.APPLY_STYLES]: {
      payloadFields: [
        'selector',
        'patch',
        'reset',
        'route',
        'expected',
        'ruleSelector',
        'fallbackSignature',
        'highlightShared',
      ],
      nestedMode: 'viaNested',
    },
    [BRIDGE_COMMANDS.RESOLVE_SHARED_STYLE]: {
      payloadFields: ['selector', 'prop'],
      nestedMode: 'viaNested',
    },
    [BRIDGE_COMMANDS.CLEAR_SHARED_OUTLINES]: {
      payloadFields: [],
      nestedMode: 'none',
    },
    [BRIDGE_COMMANDS.RESET_ALL_STYLES]: {
      payloadFields: [],
      nestedMode: 'forward',
    },
    [BRIDGE_COMMANDS.SYNC_ANCHORS]: {
      payloadFields: ['notes'],
      nestedMode: 'forward',
    },
    [BRIDGE_COMMANDS.SYNC_LINK_ANCHORS]: {
      payloadFields: ['anchors'],
      nestedMode: 'forward',
    },
    [BRIDGE_COMMANDS.CAPTURE_ANCHOR]: {
      payloadFields: ['x', 'y'],
      nestedMode: 'none',
    },
    [BRIDGE_COMMANDS.FOCUS_ANCHOR]: {
      payloadFields: ['note', 'request'],
      nestedMode: 'viaNested',
    },
    [BRIDGE_COMMANDS.RESTORE_ANCHOR_V2]: {
      payloadFields: ['anchor', 'note', 'request', 'trustDomain'],
      nestedMode: 'viaNested',
    },
    [BRIDGE_COMMANDS.PING]: {
      payloadFields: [],
      nestedMode: 'none',
    },
    [BRIDGE_COMMANDS.GET_STATE]: {
      payloadFields: [],
      nestedMode: 'nestedQuery',
    },
    [BRIDGE_COMMANDS.CAPTURE_SNAPSHOT]: {
      payloadFields: ['scale', 'fetchBudgetMs'],
      nestedMode: 'none',
    },
    [BRIDGE_COMMANDS.NAVIGATE]: {
      payloadFields: ['action'],
      nestedMode: 'none',
    },
    [BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION]: {
      payloadFields: ['selector', 'timeoutMs'],
      nestedMode: 'viaNested',
    },
    [BRIDGE_COMMANDS.SCROLL_TO]: {
      payloadFields: ['x', 'y', 'restoreRoute'],
      nestedMode: 'none',
    },
    [BRIDGE_COMMANDS.SET_THEME]: {
      payloadFields: ['theme'],
      nestedMode: 'none',
    },
    [BRIDGE_COMMANDS.CHECK_AUTH_STATE]: {
      payloadFields: [],
      nestedMode: 'none',
    },
  },
  inspectionEvents: {
    [BRIDGE_INSPECTION_EVENTS.COMMENT_POINTER]: {
      sourceType: BRIDGE_PAGE_TYPES.COMMENT_POINTER,
      fields: ['point'],
    },
    [BRIDGE_INSPECTION_EVENTS.COMMENT_POINTER_RELEASE]: {
      sourceType: BRIDGE_PAGE_TYPES.COMMENT_POINTER,
      fields: ['point'],
    },
    [BRIDGE_INSPECTION_EVENTS.CANVAS_POINTER]: {
      sourceType: BRIDGE_PAGE_TYPES.CANVAS_POINTER,
      fields: ['x', 'y', 'phase'],
    },
    [BRIDGE_INSPECTION_EVENTS.CANVAS_ZOOM]: {
      sourceType: BRIDGE_PAGE_TYPES.CANVAS_ZOOM,
      fields: ['x', 'y', 'deltaY', 'deltaMode', 'pageHeight', 'factor', 'dx', 'dy'],
    },
    [BRIDGE_INSPECTION_EVENTS.INSPECT_SELECT]: {
      sourceType: BRIDGE_PAGE_TYPES.INSPECT_SELECT,
      fields: ['element', 'enterEdit'],
    },
    [BRIDGE_INSPECTION_EVENTS.SHORTCUT]: {
      sourceType: BRIDGE_PAGE_TYPES.SHORTCUT,
      fields: ['key', 'redo'],
    },
    [BRIDGE_INSPECTION_EVENTS.ANNOTATION_ADD]: {
      sourceType: BRIDGE_PAGE_TYPES.ANNOTATION_ADD,
      fields: ['anchor', 'point'],
    },
    [BRIDGE_INSPECTION_EVENTS.FOLLOW_LINK]: {
      sourceType: BRIDGE_PAGE_TYPES.FOLLOW_LINK,
      fields: ['edgeId'],
    },
    [BRIDGE_INSPECTION_EVENTS.LINK_ANCHOR_HOVER]: {
      sourceType: BRIDGE_PAGE_TYPES.LINK_ANCHOR_HOVER,
      fields: ['edgeId'],
    },
    [BRIDGE_INSPECTION_EVENTS.SPACE]: {
      sourceType: BRIDGE_PAGE_TYPES.SPACE,
      fields: ['active', 'reason'],
    },
  },
});

/** @type {Set<string>} */
const hostTypeSet = new Set(Object.values(BRIDGE_HOST_TYPES));
/** @type {Set<string>} */
const pageTypeSet = new Set(Object.values(BRIDGE_PAGE_TYPES));
/** @type {Set<string>} */
const commandSet = new Set(Object.values(BRIDGE_COMMANDS));
/** @type {Set<string>} */
const inspectionEventSet = new Set(Object.values(BRIDGE_INSPECTION_EVENTS));

/** @param {string} type */
export const isKnownBridgeHostType = type => hostTypeSet.has(type);
/** @param {string} type */
export const isKnownBridgePageType = type => pageTypeSet.has(type);
/** @param {string} cmd */
export const isKnownBridgeCommand = cmd => commandSet.has(cmd);
/** @param {string} type */
export const isKnownBridgeInspectionEvent = type => inspectionEventSet.has(type);

/**
 * @typedef {typeof BRIDGE_CHANNEL} BridgeChannel
 * @typedef {typeof BRIDGE_HOST_TYPES[keyof typeof BRIDGE_HOST_TYPES]} BridgeHostType
 * @typedef {typeof BRIDGE_PAGE_TYPES[keyof typeof BRIDGE_PAGE_TYPES]} BridgePageType
 * @typedef {typeof BRIDGE_COMMANDS[keyof typeof BRIDGE_COMMANDS]} BridgeCommand
 * @typedef {typeof BRIDGE_INSPECTION_EVENTS[keyof typeof BRIDGE_INSPECTION_EVENTS]} BridgeInspectionEvent
 * @typedef {'cover' | 'contain' | 'auto'} BridgeViewportFit
 * @typedef {'preview' | 'edit' | 'comment'} BridgeCanvasTool
 *
 * @typedef {{
 *   top: number,
 *   right: number,
 *   bottom: number,
 *   left: number,
 * }} BridgeSafeArea
 *
 * @typedef {{
 *   safeArea?: BridgeSafeArea,
 *   safeAreaMode?: 'cover' | 'inset' | 'auto',
 *   safeAreaAdaptCss?: string,
 *   isPc?: boolean,
 *   theme?: string,
 *   stackEnabled?: boolean,
 *   hasStackParent?: boolean,
 *   themeParam?: string,
 *   deviceSafeArea?: BridgeSafeArea,
 *   clientType?: string,
 *   version?: string,
 *   top?: number,
 *   right?: number,
 *   bottom?: number,
 *   left?: number,
 * }} BridgeSafeAreaUpdatePayload
 *
 * @typedef {{
 *   x: number,
 *   y: number,
 *   sx: number,
 *   sy: number,
 *   dpr: number,
 *   clip?: { left: number, top: number, right: number, bottom: number, width?: number, height?: number } | null,
 * }} BridgeCanvasMetrics
 *
 * @typedef {{
 *   url: string,
 *   route: string,
 *   title: string,
 *   scrollX: number,
 *   scrollY: number,
 *   viewport: { w: number, h: number },
 *   documentSize: { w: number, h: number },
 *   sandboxed: boolean,
 *   viewportFit?: BridgeViewportFit,
 *   transparentBackground?: boolean,
 *   safeAreaReady?: boolean,
 *   loadFailed?: boolean,
 *   loadError?: Record<string, unknown> | null,
 * }} BridgePageState
 *
 * @typedef {{
 *   setInspectMode: { active?: boolean },
 *   setCanvasTool: { tool: BridgeCanvasTool, preserveSelection?: boolean },
 *   'canvas-zoom-shortcuts': { active?: boolean },
 *   'canvas-space': { active?: boolean },
 *   'canvas-pick': { active?: boolean },
 *   clearHover: Record<string, never> | Record<string, unknown>,
 *   'canvas-metrics': { active?: boolean, metrics?: BridgeCanvasMetrics },
 *   'canvas-select-parent': Record<string, never> | Record<string, unknown>,
 *   pickAt: { x: number, y: number },
 *   selectElement: { selector: string },
 *   measureElement: { selector: string, route?: string },
 *   clearSelection: Record<string, never> | Record<string, unknown>,
 *   applyStyles: {
 *     selector: string,
 *     patch?: Record<string, string | null>,
 *     reset?: boolean,
 *     route?: string,
 *     expected?: { route: string, tag: string, text?: string },
 *     ruleSelector?: string,
 *     fallbackSignature?: string,
 *     highlightShared?: boolean,
 *   },
 *   resolveSharedStyle: { selector: string, prop: string },
 *   clearSharedOutlines: Record<string, never> | Record<string, unknown>,
 *   resetAllStyles: Record<string, never> | Record<string, unknown>,
 *   syncAnchors: { notes?: unknown[], source?: string },
 *   syncLinkAnchors: { anchors?: unknown[] },
 *   captureAnchor: { x: number, y: number },
 *   focusAnchor: { note?: unknown, request?: Record<string, unknown> | number },
 *   restoreAnchorV2: { anchor?: unknown, note?: unknown, request?: Record<string, unknown> | number, trustDomain?: string },
 *   ping: Record<string, never> | Record<string, unknown>,
 *   getState: Record<string, never> | Record<string, unknown>,
 *   captureSnapshot: { scale?: number, fetchBudgetMs?: number },
 *   navigate: { action: 'back' | 'forward' | 'reload' },
 *   probeElementNavigation: { selector: string, timeoutMs?: number },
 *   scrollTo: { x: number, y: number, restoreRoute?: string },
 *   setTheme: { theme: string },
 *   checkAuthState: Record<string, never> | Record<string, unknown>,
 * }} BridgeCommandPayloadMap
 *
 * @typedef {{
 *   setInspectMode: void,
 *   setCanvasTool: void,
 *   'canvas-zoom-shortcuts': void,
 *   'canvas-space': void,
 *   'canvas-pick': void,
 *   clearHover: void,
 *   'canvas-metrics': void,
 *   'canvas-select-parent': unknown,
 *   pickAt: unknown,
 *   selectElement: unknown,
 *   measureElement: unknown,
 *   clearSelection: void,
 *   applyStyles: Record<string, unknown> | null,
 *   resolveSharedStyle: { mode: string, reason?: string, count: number, [key: string]: unknown },
 *   clearSharedOutlines: void,
 *   resetAllStyles: void,
 *   syncAnchors: unknown,
 *   syncLinkAnchors: unknown,
 *   captureAnchor: Record<string, unknown> | null,
 *   focusAnchor: unknown,
 *   restoreAnchorV2: unknown,
 *   ping: 'pong',
 *   getState: BridgePageState,
 *   captureSnapshot: unknown,
 *   navigate: void,
 *   probeElementNavigation: unknown,
 *   scrollTo: { scrollX: number, scrollY: number },
 *   setTheme: void,
 *   checkAuthState: { hasLoginCookie: boolean | null, route: string },
 * }} BridgeCommandResultMap
 *
 * @typedef {{ [K in BridgeCommand]: { request: BridgeCommandPayloadMap[K], response: BridgeCommandResultMap[K], payload: BridgeCommandPayloadMap[K], result: BridgeCommandResultMap[K] } }} BridgeRpcMap
 * @typedef {<K extends keyof BridgeRpcMap>(cmd: K, payload?: BridgeRpcMap[K]['request'], timeoutMs?: number) => Promise<BridgeRpcMap[K]['response']>} BridgeRequestFn
 *
 * @typedef {{
 *   channel: BridgeChannel,
 *   frameId?: string,
 *   token?: string,
 * }} BridgeEnvelope
 *
 * @typedef {(
 *   | { channel: BridgeChannel, type: 'init', frameId: string, token: string, initialSafeArea?: BridgeSafeAreaUpdatePayload }
 *   | ({ channel: BridgeChannel, type: 'safeAreaUpdate', frameId: string, token: string } & BridgeSafeAreaUpdatePayload)
 *   | {
 *       channel: BridgeChannel,
 *       type: 'request',
 *       frameId: string,
 *       token: string,
 *       id: string,
 *       cmd: BridgeCommand,
 *       payload?: BridgeCommandPayloadMap[BridgeCommand],
 *     }
 *   | { channel: BridgeChannel, type: 'request-auth-state' }
 * )} BridgeHostMessage
 *
 * @typedef {(
 *   | { channel: BridgeChannel, type: 'board-request', nonce: string }
 *   | { channel: BridgeChannel, type: 'nested-release', nonce: string }
 *   | { channel: BridgeChannel, type: 'content-ready', nonce: string }
 *   | { channel: BridgeChannel, type: 'hello', sandboxed: boolean, containerBound?: boolean, viewportFit?: BridgeViewportFit }
 *   | { channel: BridgeChannel, type: 'pagehide', frameId: string, token: string }
 *   | { channel: BridgeChannel, type: 'state', frameId: string, token: string, state: BridgePageState }
 *   | { channel: BridgeChannel, type: 'response', frameId: string, token: string, id: string, ok: boolean, result?: unknown, error?: string }
 *   | { channel: BridgeChannel, type: 'nativeCalls', frameId: string, token: string, calls: unknown[] }
 *   | { channel: BridgeChannel, type: 'statusBarAppearance', frameId: string, token: string, appearance: unknown }
 *   | { channel: BridgeChannel, type: 'anchor-points', frameId: string, token: string, points: unknown, route: string }
 *   | { channel: BridgeChannel, type: 'anchor-crop', frameId: string, token: string, anchorId: string, crop: unknown }
 *   | { channel: BridgeChannel, type: 'comment-pointer', frameId: string, token: string, point?: unknown, released?: boolean }
 *   | { channel: BridgeChannel, type: 'canvas-pointer', frameId: string, token: string, x: number, y: number, phase: string }
 *   | { channel: BridgeChannel, type: 'canvas-zoom', frameId: string, token: string, x: number, y: number, deltaY?: number, deltaMode?: number, pageHeight?: number, factor?: number, dx?: number, dy?: number }
 *   | { channel: BridgeChannel, type: 'inspect-select', frameId: string, token: string, element: unknown, enterEdit?: boolean }
 *   | { channel: BridgeChannel, type: 'inspect-hover', frameId: string, token: string, element: unknown }
 *   | { channel: BridgeChannel, type: 'shortcut', frameId: string, token: string, key: string, redo?: boolean }
 *   | { channel: BridgeChannel, type: 'annotation-add', frameId: string, token: string, anchor: unknown, point?: unknown }
 *   | { channel: BridgeChannel, type: 'follow-link', frameId: string, token: string, edgeId: string }
 *   | { channel: BridgeChannel, type: 'link-anchor-hover', frameId: string, token: string, edgeId: string | null }
 *   | { channel: BridgeChannel, type: 'space', frameId: string, token: string, active: boolean, reason?: string }
 *   | { channel: BridgeChannel, type: 'contextmenu', frameId: string, token: string, x: number, y: number, element?: unknown }
 *   | { channel: BridgeChannel, type: 'navigationState', frameId: string, token: string, canGoBack: boolean, canGoForward?: boolean }
 *   | { channel: BridgeChannel, type: 'push-page', frameId: string, token: string, url: string, presentation?: string }
 *   | { channel: BridgeChannel, type: 'pop-page', frameId: string, token: string }
 *   | { channel: BridgeChannel, type: 'open-native', frameId: string, token: string, route?: string, scheme?: string, params?: Record<string, unknown>, platform?: string, presentation?: string, targetBoardId?: string, targetTitle?: string, label?: string }
 *   | { channel: BridgeChannel, type: 'back-boundary', frameId: string, token: string }
 *   | { channel: BridgeChannel, type: 'link-anchors', frameId: string, token: string, anchors: Record<string, unknown> }
 *   | { channel: BridgeChannel, type: 'snapshot-dirty', frameId: string, token: string, revision: number, reason: string }
 *   | { channel: BridgeChannel, type: 'auth-state', hasLoginCookie: boolean | null, route: string }
 *   | { channel: BridgeChannel, type: 'auth-required', frameId: string, token: string, status: number }
 *   | { channel: BridgeChannel, type: 'login-route', route: string }
 * )} BridgePageMessage
 */
