/**
 * 多端画板与统一领域视图模型（Web / 小程序 MiniApp / 原生 Native App / Image / Placeholder）。
 * 纯 ESM、零 Node/DOM 依赖，浏览器与服务端共享。
 */

import { UNGROUPED_ID } from './layout/constants.mjs';
import { createSceneModel } from './layout/scene-model.mjs';
import { isSectionGroup } from './layout/section.mjs';
export {
  RUNNER_VIRTUAL_BOARD_ID,
  isRunnerVirtualBoardId,
  listProjectNativeApps,
  resolveProjectNativeApp,
  runnerVirtualBoardId,
} from './native-apps.mjs';
export {
  CHAT_ENABLED_PANE_IDS,
  PANE_THREAD_KEY_PREFIX,
  PANE_THREAD_KEY_RE,
  WORKSPACE_PANE_IDS,
  buildPaneThreadKey,
  isAllowedPaneThreadKey,
  parsePaneThreadKey,
} from './workspace-panes.mjs';

export const SURFACE_KINDS = Object.freeze(['web', 'miniapp', 'native-app', 'image', 'placeholder']);
export const SOURCE_KINDS = Object.freeze(['url', 'frame', 'miniapp', 'native-app', 'image', 'placeholder']);
export const SURFACE_UNITS = Object.freeze(['px', 'rpx', 'pt', 'dp', 'vp']);
export const NATIVE_PLATFORMS = Object.freeze(['ios', 'android', 'harmony']);
export const NATIVE_PRESENTATIONS = Object.freeze(['page', 'sheet', 'modal']);

export const DEFAULT_MINIAPP_DESIGN_WIDTH = 750;
export const DEFAULT_LOGICAL_VIEWPORT_WIDTH = 375;
export const DEFAULT_MINIAPP_CAPSULE = Object.freeze({
  enabled: true,
  width: 87,
  height: 32,
  top: 48,
  right: 7,
});

/** @type {Set<string>} */
const SURFACE_KIND_SET = new Set(SURFACE_KINDS);

/**
 * 判断画板来源是否为可挂载实时 DOM / iframe 的 Web 或小程序活页来源。
 * @param {any} source
 */
export function isLiveWebLikeSource(source) {
  if (!source || typeof source !== 'object') return false;
  if (source.kind === 'url') return true;
  if (source.kind === 'frame') {
    return typeof source.frameId === 'string' && source.frameId.length > 0
      && typeof source.path === 'string' && source.path.length > 0;
  }
  if (source.kind === 'miniapp') {
    const hasUrl = typeof source.url === 'string' && source.url.length > 0;
    const hasServicePath = typeof source.service === 'string' && source.service.length > 0
      && typeof source.path === 'string' && source.path.length > 0;
    return hasUrl || hasServicePath;
  }
  return false;
}

/** @param {unknown} source @returns {source is { kind: 'frame', [key: string]: unknown }} */
export function isFrameSource(source) {
  return Boolean(source && typeof source === 'object' && !Array.isArray(source) && /** @type {Record<string, unknown>} */ (source).kind === 'frame');
}

/**
 * 判断画板来源是否为经画布代理登记服务（`service + path` 且无绝对 `url`）的活页来源。
 * @param {any} source
 */
export function isProxiedServiceSource(source) {
  return isLiveWebLikeSource(source)
    && typeof source.service === 'string' && source.service.length > 0
    && typeof source.path === 'string' && source.path.length > 0
    && source.url === undefined;
}
/** @type {Set<string>} */
const SURFACE_UNIT_SET = new Set(SURFACE_UNITS);
/** @type {Set<string>} */
const NATIVE_PLATFORM_SET = new Set(NATIVE_PLATFORMS);

/** @type {Readonly<Record<string, string>>} */
const PLATFORM_DEFAULT_UNIT = Object.freeze({
  ios: 'pt',
  android: 'dp',
  harmony: 'vp',
});

/**
 * 将 `source.kind` 或外部 `surfaceKind` 归一化为标准多端画板类型。
 * @param {unknown} kind
 * @param {string} [fallback]
 */
export function normalizeSurfaceKind(kind, fallback = 'placeholder') {
  if (kind === 'url' || kind === 'web' || kind === 'frame') return 'web';
  if (typeof kind === 'string' && SURFACE_KIND_SET.has(kind)) return kind;
  return fallback;
}

/**
 * 归一化原生平台枚举（`ios | android | harmony`）。
 * @param {unknown} platform
 * @param {string} [fallback]
 */
export function normalizeNativePlatform(platform, fallback = 'ios') {
  if (typeof platform === 'string') {
    const lower = platform.trim().toLowerCase();
    if (NATIVE_PLATFORM_SET.has(lower)) return lower;
    if (lower === 'harmonyos' || lower === 'ohos' || lower === 'arkui') return 'harmony';
  }
  return fallback;
}

/**
 * 推导单个画板的标准原生度量单位（`px | rpx | pt | dp | vp`）。
 * @param {any} board
 */
export function surfaceUnitForBoard(board) {
  const source = board?.source ?? board;
  const explicit = typeof source?.unit === 'string' ? source.unit.trim().toLowerCase() : '';
  const kind = normalizeSurfaceKind(source?.kind ?? board?.surfaceKind, 'placeholder');

  if (kind === 'miniapp') {
    return SURFACE_UNIT_SET.has(explicit) ? explicit : 'rpx';
  }
  if (kind === 'native-app') {
    if (explicit === 'pt' || explicit === 'dp' || explicit === 'vp' || explicit === 'px') {
      return explicit;
    }
    const platform = normalizeNativePlatform(source?.platform, 'ios');
    return PLATFORM_DEFAULT_UNIT[platform] ?? 'pt';
  }
  return SURFACE_UNIT_SET.has(explicit) ? explicit : 'px';
}

/** @param {any} viewport */
function resolveViewportParams(viewport) {
  if (typeof viewport === 'number' && Number.isFinite(viewport) && viewport > 0) {
    return {
      vw: viewport,
      designWidth: DEFAULT_MINIAPP_DESIGN_WIDTH,
      dpr: 1,
      physicalPx: false,
    };
  }
  const vp = viewport && typeof viewport === 'object' ? viewport : {};
  const rawW = Number(vp.w ?? vp.width);
  const vw = Number.isFinite(rawW) && rawW > 0 ? rawW : DEFAULT_LOGICAL_VIEWPORT_WIDTH;
  const rawDesignW = Number(vp.designWidth);
  const designWidth = Number.isFinite(rawDesignW) && rawDesignW > 0 ? rawDesignW : DEFAULT_MINIAPP_DESIGN_WIDTH;
  const rawDpr = Number(vp.dpr ?? vp.pixelRatio ?? vp.density);
  const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1;
  return {
    vw,
    designWidth,
    dpr,
    physicalPx: vp.physicalPx === true,
  };
}

/**
 * @param {string} unit
 * @param {{ vw: number, designWidth: number, dpr: number, physicalPx: boolean }} params
 */
function unitToLogicalScale(unit, { vw, designWidth, dpr, physicalPx }) {
  if (unit === 'rpx') return vw / designWidth;
  if (unit === 'px') return physicalPx ? 1 / dpr : 1;
  if (unit === 'pt' || unit === 'dp' || unit === 'vp') return 1;
  throw new RangeError(`未知的画板度量单位: ${String(unit)}`);
}

/**
 * 跨端度量单位双向换算：支持 `px <-> rpx <-> pt/dp/vp`。
 * - 默认逻辑视口空间下 CSS `px` 与 `pt` / `dp` / `vp` 均为 1:1 逻辑像素，`rpx` 按 `viewport.w / designWidth`（默认 750）换算；
 * - 若传入 `viewport.physicalPx = true` 与 `dpr`，则 `px` 按设备物理像素（`1 pt/dp/vp = dpr px`）换算。
 * @param {unknown} value
 * @param {string} [fromUnit]
 * @param {string} [toUnit]
 * @param {any} [viewport]
 */
export function convertSurfaceUnit(value, fromUnit = 'px', toUnit = 'px', viewport = undefined) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const src = SURFACE_UNIT_SET.has(fromUnit)
    ? fromUnit
    : (typeof fromUnit === 'string' && fromUnit ? fromUnit.trim().toLowerCase() : 'px');
  const dst = SURFACE_UNIT_SET.has(toUnit)
    ? toUnit
    : (typeof toUnit === 'string' && toUnit ? toUnit.trim().toLowerCase() : 'px');
  if (!SURFACE_UNIT_SET.has(src)) throw new RangeError(`未知的画板度量单位: ${String(fromUnit)}`);
  if (!SURFACE_UNIT_SET.has(dst)) throw new RangeError(`未知的画板度量单位: ${String(toUnit)}`);
  if (src === dst) return num;

  if (viewport && typeof viewport === 'object' && viewport.physicalPx !== true) {
    const srcIsLogical = src !== 'rpx';
    const dstIsLogical = dst !== 'rpx';
    if (srcIsLogical && dstIsLogical) return num;
    const vw = Number(viewport.w ?? viewport.width) || DEFAULT_LOGICAL_VIEWPORT_WIDTH;
    const dw = Number(viewport.designWidth) || DEFAULT_MINIAPP_DESIGN_WIDTH;
    return src === 'rpx' ? (num * vw) / dw : (num * dw) / vw;
  }

  const params = resolveViewportParams(viewport);
  const inLogical = num * unitToLogicalScale(src, params);
  const dstScale = unitToLogicalScale(dst, params);
  return inLogical / dstScale;
}

/**
 * @param {any} raw
 * @param {any} [viewport]
 */
function normalizeCapsuleConfig(raw, viewport = null) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const enabled = src.enabled !== false;
  const width = Number.isFinite(src.width ?? src.w) && (src.width ?? src.w) >= 0
    ? Number(src.width ?? src.w)
    : DEFAULT_MINIAPP_CAPSULE.width;
  const height = Number.isFinite(src.height ?? src.h) && (src.height ?? src.h) >= 0
    ? Number(src.height ?? src.h)
    : DEFAULT_MINIAPP_CAPSULE.height;
  const top = Number.isFinite(src.top ?? src.y) && (src.top ?? src.y) >= 0
    ? Number(src.top ?? src.y)
    : DEFAULT_MINIAPP_CAPSULE.top;
  const vw = Number.isFinite(viewport?.w) && viewport.w > 0 ? viewport.w : null;
  const right = Number.isFinite(src.right) && src.right >= 0
    ? Number(src.right)
    : (vw !== null && Number.isFinite(src.x) ? Math.max(0, vw - Number(src.x) - width) : DEFAULT_MINIAPP_CAPSULE.right);
  return {
    enabled,
    width,
    height,
    top,
    right,
    ...(vw !== null
      ? {
          rect: {
            x: Math.max(0, Number.isFinite(src.x) ? Number(src.x) : vw - right - width),
            y: top,
            w: width,
            h: height,
          },
        }
      : {}),
  };
}

/**
 * @param {any} raw
 * @param {string | null} [entryPath]
 */
function normalizePageStackConfig(raw, entryPath = null) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const mode = src.mode === 'single' ? 'single' : 'stack';
  const maxDepth = Number.isInteger(src.maxDepth) && src.maxDepth >= 1 && src.maxDepth <= 32
    ? src.maxDepth
    : 10;
  const pages = Array.isArray(src.pages)
    ? src.pages.filter(/** @param {unknown} p */ p => typeof p === 'string' && p.trim()).map(/** @param {string} p */ p => p.trim())
    : (entryPath ? [entryPath] : []);
  return {
    mode,
    maxDepth,
    pages,
    navigationStyle: src.navigationStyle === 'custom' ? 'custom' : 'default',
    navigationBarTitleText: typeof src.navigationBarTitleText === 'string' && src.navigationBarTitleText.trim()
      ? src.navigationBarTitleText.trim()
      : null,
  };
}

/** @param {any} raw */
function normalizeLiveAttach(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const validModes = new Set(['simulator', 'emulator', 'previewer', 'mirror']);
  const mode = validModes.has(raw.mode) ? raw.mode : 'simulator';
  const deviceId = typeof raw.deviceId === 'string' && raw.deviceId.trim() ? raw.deviceId.trim().slice(0, 128) : null;
  const deviceName = typeof raw.deviceName === 'string' && raw.deviceName.trim() ? raw.deviceName.trim().slice(0, 128) : null;
  const service = typeof raw.service === 'string' && raw.service.trim() ? raw.service.trim().slice(0, 30) : null;
  const fps = Number.isFinite(raw.fps) && raw.fps > 0 ? Math.min(120, Number(raw.fps)) : null;
  const interactive = raw.interactive !== false;
  const launchArgs = Array.isArray(raw.launchArgs)
    ? raw.launchArgs.filter(/** @param {unknown} v */ v => typeof v === 'string' && v.trim() && !/[\r\n\0]/.test(v)).slice(0, 16)
    : null;
  return {
    mode,
    deviceId,
    deviceName,
    service,
    ...(fps !== null ? { fps } : {}),
    interactive,
    ...(launchArgs?.length ? { launchArgs } : {}),
  };
}

/**
 * 归一化多端画板表面描述符（Web / 小程序 / 原生 App / 图片 / 占位）。
 * @param {any} board
 * @param {{ viewport?: any }} [options]
 */
export function normalizeBoardSurface(board, options = {}) {
  const rawSource = board?.source && typeof board.source === 'object' ? board.source : {};
  const rawKind = typeof rawSource.kind === 'string' && rawSource.kind ? rawSource.kind : 'placeholder';
  const kind = normalizeSurfaceKind(rawKind, 'placeholder');
  const sourceKind = rawKind === 'web' ? 'url' : (SOURCE_KINDS.includes(rawKind) ? rawKind : 'placeholder');
  const unit = surfaceUnitForBoard(board);
  const viewport = options?.viewport ?? (Number.isFinite(board?.w) && Number.isFinite(board?.h) ? { w: board.w, h: board.h } : null);

  const platform = kind === 'native-app'
    ? normalizeNativePlatform(rawSource.platform, 'ios')
    : kind === 'miniapp'
      ? 'miniapp'
      : kind === 'web'
        ? (board?.context?.host === 'app-ios' ? 'ios' : board?.context?.host === 'app-android' ? 'android' : board?.context?.host === 'app-harmony' ? 'harmony' : 'web')
        : null;

  const designWidth = kind === 'miniapp'
    ? (Number.isFinite(rawSource.designWidth) && rawSource.designWidth > 0 ? Number(rawSource.designWidth) : DEFAULT_MINIAPP_DESIGN_WIDTH)
    : (Number.isFinite(rawSource.designWidth) && rawSource.designWidth > 0 ? Number(rawSource.designWidth) : null);

  const entryPath = kind === 'miniapp' && typeof rawSource.entryPath === 'string' && rawSource.entryPath.trim()
    ? rawSource.entryPath.trim()
    : null;

  const route = kind === 'web'
    ? (typeof rawSource.path === 'string' && rawSource.path ? rawSource.path : (typeof rawSource.url === 'string' ? rawSource.url : '/'))
    : kind === 'miniapp'
      ? (entryPath ?? '/')
      : kind === 'native-app'
        ? (typeof rawSource.route === 'string' && rawSource.route.trim()
            ? rawSource.route.trim()
            : (typeof rawSource.scheme === 'string' && rawSource.scheme.trim() ? rawSource.scheme.trim() : '/'))
        : null;

  const appId = typeof rawSource.appId === 'string' && rawSource.appId.trim()
    ? rawSource.appId.trim()
    : (typeof rawSource.bundleId === 'string' && rawSource.bundleId.trim() ? rawSource.bundleId.trim() : null);
  const bundleId = typeof rawSource.bundleId === 'string' && rawSource.bundleId.trim()
    ? rawSource.bundleId.trim()
    : appId;

  const snapshotSrc = typeof rawSource.snapshotSrc === 'string' && rawSource.snapshotSrc.trim()
    ? rawSource.snapshotSrc.trim()
    : (kind === 'image' && typeof rawSource.src === 'string' && rawSource.src.trim()
        ? rawSource.src.trim()
        : (typeof board?.poster === 'string' && board.poster.trim() ? board.poster.trim() : null));

  const uiTree = rawSource.uiTree && typeof rawSource.uiTree === 'object' ? rawSource.uiTree : null;
  const uiTreeRef = typeof rawSource.uiTreeRef === 'string' && rawSource.uiTreeRef.trim() ? rawSource.uiTreeRef.trim() : null;
  const capsuleSafeArea = kind === 'miniapp' ? normalizeCapsuleConfig(rawSource.capsuleSafeArea, viewport) : null;
  const pageStack = kind === 'miniapp' ? normalizePageStackConfig(rawSource.pageStack, entryPath) : null;
  const liveAttach = kind === 'native-app' ? normalizeLiveAttach(rawSource.liveAttach) : null;

  return {
    kind,
    sourceKind,
    platform,
    unit,
    designWidth,
    service: typeof rawSource.service === 'string' && rawSource.service ? rawSource.service : null,
    url: (kind === 'web' || kind === 'miniapp') && typeof rawSource.url === 'string' && rawSource.url ? rawSource.url : null,
    path: typeof rawSource.path === 'string' && rawSource.path ? rawSource.path : null,
    route,
    appId,
    bundleId,
    entryPath,
    packageDir: kind === 'miniapp' && typeof rawSource.packageDir === 'string' && rawSource.packageDir.trim()
      ? rawSource.packageDir.trim()
      : null,
    scheme: kind === 'native-app' && typeof rawSource.scheme === 'string' && rawSource.scheme.trim()
      ? rawSource.scheme.trim()
      : null,
    presentation: kind === 'native-app' && NATIVE_PRESENTATIONS.includes(rawSource.presentation)
      ? rawSource.presentation
      : null,
    snapshotSrc,
    uiTree,
    uiTreeRef,
    capsuleSafeArea,
    pageStack,
    liveAttach,
    reason: kind === 'placeholder' && typeof rawSource.reason === 'string' ? rawSource.reason : null,
    capabilities: {
      liveDom: kind === 'web' || isLiveWebLikeSource(rawSource),
      uiTree: kind === 'native-app' || kind === 'miniapp' || Boolean(uiTree || uiTreeRef),
      capsuleRestriction: Boolean(capsuleSafeArea?.enabled),
      liveAttach: Boolean(liveAttach),
    },
  };
}

/**
 * 将历史 `canvas.json`（`groups` 混放场景与 Section、`scenes` 实为画板）与 `layout.json`
 * 投影为纯净统一领域视图：`{ scenes, sections, boards, elements, links }`。
 * @param {any} [canvas]
 * @param {any} [layout]
 * @param {any} [options]
 */
export function toCanonicalSceneGraph(canvas = {}, layout = {}, options = {}) {
  const model = createSceneModel(canvas, layout, options?.devices);
  const sectionIds = new Set(model.sections.keys());

  /** @param {string} boardOrSectionId */
  const resolveRealSceneId = boardOrSectionId => {
    const groupId = model.groupOf(boardOrSectionId);
    if (!groupId || groupId === UNGROUPED_ID || sectionIds.has(groupId)) return null;
    return groupId;
  };

  const boardsByScene = new Map();
  const boardsBySection = new Map();
  const sectionsByScene = new Map();

  const orderedBoards = [];
  const seenBoardIds = new Set();
  for (const rawScene of canvas?.scenes ?? []) {
    const resolved = rawScene?.id ? model.boards.get(rawScene.id) : null;
    if (resolved && !seenBoardIds.has(resolved.id)) {
      seenBoardIds.add(resolved.id);
      orderedBoards.push(resolved);
    }
  }
  for (const board of model.boards.values()) {
    if (!seenBoardIds.has(board.id)) {
      seenBoardIds.add(board.id);
      orderedBoards.push(board);
    }
  }

  const boards = [];
  for (const board of orderedBoards) {
    const sceneId = resolveRealSceneId(board.id);
    const sectionId = model.sectionOf(board.id) ?? null;
    if (sceneId) {
      const list = boardsByScene.get(sceneId) ?? [];
      list.push(board.id);
      boardsByScene.set(sceneId, list);
    }
    if (sectionId) {
      const list = boardsBySection.get(sectionId) ?? [];
      list.push(board.id);
      boardsBySection.set(sectionId, list);
    }
    boards.push({
      id: board.id,
      title: board.title ?? board.id,
      parent: board.parent ?? null,
      sceneId,
      sectionId,
      x: board.x,
      y: board.y,
      w: board.w,
      h: board.h,
      theme: board.theme ?? 'light',
      status: board.status ?? 'draft',
      device: board.device,
      context: board.context ?? null,
      data: board.data ?? null,
      variantOf: board.variantOf ?? null,
      surface: normalizeBoardSurface(board, { viewport: { w: board.w, h: board.h } }),
    });
  }

  const sections = [];
  for (const section of model.sections.values()) {
    const parentSceneId = section.parent && !sectionIds.has(section.parent) && section.parent !== UNGROUPED_ID
      ? section.parent
      : null;
    if (parentSceneId) {
      const list = sectionsByScene.get(parentSceneId) ?? [];
      list.push(section.id);
      sectionsByScene.set(parentSceneId, list);
    }
    const frame = section.frame ?? { x: section.x, y: section.y, w: section.w, h: section.h };
    sections.push({
      id: section.id,
      title: section.title ?? section.id,
      parentSceneId,
      x: frame.x,
      y: frame.y,
      w: frame.w,
      h: frame.h,
      frame: { x: frame.x, y: frame.y, w: frame.w, h: frame.h, empty: Boolean(frame.empty), explicit: Boolean(frame.explicit) },
      radius: section.radius ?? null,
      collapsed: Boolean(section.placed?.collapsed),
      boardIds: boardsBySection.get(section.id) ?? [],
    });
  }

  const scenes = [];
  for (const group of canvas?.groups ?? []) {
    if (!group?.id || isSectionGroup({ ...group, type: 'group' }) || group.id === UNGROUPED_ID) continue;
    const resolved = model.groups.get(group.id);
    scenes.push({
      id: group.id,
      title: resolved?.title ?? group.title ?? group.id,
      kind: group.kind ?? 'free',
      category: typeof group.category === 'string' && group.category.trim() ? group.category.trim() : null,
      nav: group.nav !== false,
      navIcon: group.navIcon ?? null,
      defaults: group.defaults ?? null,
      x: resolved?.x ?? 0,
      y: resolved?.y ?? 0,
      w: resolved?.w ?? 0,
      h: resolved?.h ?? 0,
      boardIds: boardsByScene.get(group.id) ?? [],
      sectionIds: sectionsByScene.get(group.id) ?? [],
    });
  }

  const elements = [];
  for (const el of model.elements.values()) {
    elements.push({
      id: el.id,
      kind: el.kind,
      sceneId: el.scene ?? null,
      x: el.x,
      y: el.y,
      w: el.w,
      h: el.h,
      fixedWidth: Boolean(el.fixedWidth),
      ...(el.kind === 'text'
        ? { text: el.text ?? '', fontSize: el.fontSize ?? null, color: el.color ?? null }
        : { src: el.src ?? null, alt: el.alt ?? null, naturalWidth: el.naturalWidth ?? null, naturalHeight: el.naturalHeight ?? null }),
    });
  }

  const links = (canvas?.links ?? []).map(/** @param {any} link */ link => ({
    id: link.id,
    kind: link.kind ?? 'navigate',
    from: link.from,
    to: link.to,
    label: link.label ?? '',
    ...(Number.isFinite(link.labelPosition) ? { labelPosition: link.labelPosition } : {}),
    anchor: link.anchor ?? null,
  }));

  return {
    title: canvas?.title ?? '',
    initialSceneId: model.initialGroup,
    scenes,
    sections,
    boards,
    elements,
    links,
  };
}
