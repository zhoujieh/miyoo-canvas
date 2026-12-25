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

export const BRIDGE_ENVELOPE_FIELDS = Object.freeze([
  'channel',
  'type',
  'frameId',
  'token',
]);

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
      nested: false,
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
      fields: ['sandboxed', 'containerBound'],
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
      fields: ['canGoBack'],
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
      nestedMode: 'none',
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

const hostTypeSet = new Set(Object.values(BRIDGE_HOST_TYPES));
const pageTypeSet = new Set(Object.values(BRIDGE_PAGE_TYPES));
const commandSet = new Set(Object.values(BRIDGE_COMMANDS));
const inspectionEventSet = new Set(Object.values(BRIDGE_INSPECTION_EVENTS));

export const isKnownBridgeHostType = type => hostTypeSet.has(type);
export const isKnownBridgePageType = type => pageTypeSet.has(type);
export const isKnownBridgeCommand = cmd => commandSet.has(cmd);
export const isKnownBridgeInspectionEvent = type => inspectionEventSet.has(type);
