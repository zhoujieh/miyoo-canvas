// @ts-check
/**
 * 画板（Host）与页面内桥 / 帧加载器（Page）之间的 `postMessage` 协议消息目录。
 * 此模块保持纯 ESM、无 Node 内置依赖，供画板前端、服务端与页面内桥共同引用。
 */
import {
  BRIDGE_CHANNEL,
  BRIDGE_COMMANDS,
  BRIDGE_ENVELOPE_FIELDS,
  BRIDGE_HOST_TYPES,
  BRIDGE_INSPECTION_EVENTS,
  BRIDGE_PAGE_TYPES,
  BRIDGE_VIEWPORT_FIT_VALUES,
  isKnownBridgeCommand,
  isKnownBridgeHostType,
  isKnownBridgeInspectionEvent,
  isKnownBridgePageType,
  normalizeViewportFit,
} from './bridge-messages/constants.mjs';
import {
  BRIDGE_HOST_MESSAGES_CATALOG,
  BRIDGE_PAGE_MESSAGES_CATALOG,
} from './bridge-messages/message-catalog.mjs';
import {
  BRIDGE_COMMANDS_CATALOG,
  BRIDGE_INSPECTION_EVENTS_CATALOG,
} from './bridge-messages/command-catalog.mjs';

export {
  BRIDGE_CHANNEL,
  BRIDGE_COMMANDS,
  BRIDGE_ENVELOPE_FIELDS,
  BRIDGE_HOST_TYPES,
  BRIDGE_INSPECTION_EVENTS,
  BRIDGE_PAGE_TYPES,
  BRIDGE_VIEWPORT_FIT_VALUES,
  isKnownBridgeCommand,
  isKnownBridgeHostType,
  isKnownBridgeInspectionEvent,
  isKnownBridgePageType,
  normalizeViewportFit,
};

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
  hostMessages: BRIDGE_HOST_MESSAGES_CATALOG,
  pageMessages: BRIDGE_PAGE_MESSAGES_CATALOG,
  commands: BRIDGE_COMMANDS_CATALOG,
  inspectionEvents: BRIDGE_INSPECTION_EVENTS_CATALOG,
});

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
