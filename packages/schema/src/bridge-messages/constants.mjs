// @ts-check
/**
 * 画板（Host）与页面内桥 / 帧加载器（Page）的协议常量与类型判别。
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

/**
 * @param {unknown} value
 * @returns {'cover' | 'contain' | 'auto'}
 */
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
