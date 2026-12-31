// @ts-check
import { isStackActive } from '@miyoo/schema/app-stack';
import { BUILTIN_FRAMES_SERVICE_ID } from '@miyoo/schema/board-subdomain';
import { resolveBoardRuntimeContext } from '@miyoo/schema/container';
import { deviceGeometry, resolveBoardDefaults } from '@miyoo/schema/layout';
import { isProxiedServiceSource, isRunnerVirtualBoardId } from '@miyoo/schema/surface-model';

const ZERO_SAFE_AREA = { top: 0, right: 0, bottom: 0, left: 0 };

/**
 * @param {any} geom
 * @param {any} [service]
 * @param {any} [board]
 */
function toSafeAreaResult(geom, service = null, board = null) {
  const ctx = resolveBoardRuntimeContext({ service, board, device: geom });
  return {
    isPc: ctx.isPc,
    safeArea: ctx.safeArea,
  };
}

/** @param {any} service */
function collectContainerQueryParams(service) {
  /** @type {Set<string>} */
  const keys = new Set();
  const fullscreenParam = service?.container?.fullscreen?.param;
  if (typeof fullscreenParam === 'string' && fullscreenParam) keys.add(fullscreenParam);
  const query = service?.container?.query;
  if (query && typeof query === 'object' && !Array.isArray(query)) {
    for (const key of Object.keys(query)) {
      if (key) keys.add(key);
    }
  }
  return keys;
}

/**
 * @param {string} value
 * @param {any} service
 * @param {Set<string>} containerQueryKeys
 * @param {{ stripContainer?: boolean, sortParams?: boolean, trimSlash?: boolean }} [options]
 */
function normalizeMatchUrl(value, service, containerQueryKeys, { stripContainer = false, sortParams = false, trimSlash = false } = {}) {
  const parsed = URL.parse(value, 'http://localhost');
  if (!parsed) return null;
  parsed.searchParams.delete('__miyoo_board');
  if (service.themeVia === 'query' && service.themeParam) parsed.searchParams.delete(service.themeParam);
  if (stripContainer && containerQueryKeys.size > 0) {
    for (const key of containerQueryKeys) parsed.searchParams.delete(key);
  }
  let pathname = parsed.pathname;
  if (trimSlash && pathname.length > 1) {
    let end = pathname.length;
    while (end > 1 && pathname.charCodeAt(end - 1) === 47) end--;
    pathname = end === pathname.length ? pathname : pathname.slice(0, end);
  }
  if (!sortParams) return pathname + parsed.search;
  const entries = [...parsed.searchParams.entries()].sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]));
  const query = new URLSearchParams(entries).toString();
  return pathname + (query ? '?' + query : '');
}

/**
 * @param {any[]} list
 * @param {(scene: any) => any} geomOf
 * @param {any} service
 */
function resolveUnanimousGeometry(list, geomOf, service) {
  if (!list.length) return null;
  const first = toSafeAreaResult(geomOf(list[0]), service, list[0]);
  for (let i = 1; i < list.length; i += 1) {
    const next = toSafeAreaResult(geomOf(list[i]), service, list[i]);
    if (
      next.isPc !== first.isPc
      || next.safeArea.top !== first.safeArea.top
      || next.safeArea.right !== first.safeArea.right
      || next.safeArea.bottom !== first.safeArea.bottom
      || next.safeArea.left !== first.safeArea.left
    ) {
      return null;
    }
  }
  return first;
}

/**
 * 为多端体验独立运行态容器合成代理上下文（基于经白名单校验的 `X-Miyoo-Frame-Override`）。
 * @param {any} data
 * @param {any} service
 * @param {string} boardId
 * @param {Record<string, string> | null | undefined} frameOverride
 */
function resolveRunnerVirtualBoardContext(data, service, boardId, frameOverride) {
  const ov = frameOverride && typeof frameOverride === 'object' ? frameOverride : null;
  if (ov?.serviceId && ov.serviceId !== service.id) {
    return { isPc: false, safeArea: { ...ZERO_SAFE_AREA } };
  }
  const host = typeof ov?.host === 'string' && ov.host ? ov.host : undefined;
  const orientation = ov?.orientation === 'landscape' ? 'landscape' : 'portrait';
  const safeAreaMode = ov?.safeAreaMode && ['auto', 'inset', 'cover'].includes(ov.safeAreaMode)
    ? ov.safeAreaMode
    : undefined;
  const devicePreset = typeof ov?.devicePreset === 'string' && ov.devicePreset
    ? ov.devicePreset
    : (host === 'pc' ? 'desktop' : 'iphone-15-pro');
  const isMiniapp = host === 'miniapp';
  const syntheticContext = {
    ...(host && host !== 'miniapp' && host !== 'pc' ? { host } : {}),
    ...(orientation === 'landscape' ? { orientation } : {}),
    ...(safeAreaMode ? { safeAreaMode } : {}),
  };
  const syntheticBoard = {
    id: boardId,
    device: devicePreset,
    context: syntheticContext,
    source: isMiniapp
      ? { kind: 'miniapp', service: service.id, path: '/' }
      : { kind: 'url', service: service.id, path: '/' },
  };
  const geom = deviceGeometry(syntheticBoard, null, null, data?.devices);
  const effectiveGeom = host === 'pc' ? { ...geom, isPc: true, kind: 'pc', category: 'pc' } : geom;
  const runtimeCtx = resolveBoardRuntimeContext({
    service,
    board: syntheticBoard,
    device: effectiveGeom,
  });
  const context = Object.keys(syntheticContext).length > 0 ? syntheticContext : null;
  return {
    boardId,
    canBind: true,
    isPc: runtimeCtx.isPc,
    context,
    device: {
      isPc: runtimeCtx.device.isPc,
      kind: runtimeCtx.device.kind,
      category: runtimeCtx.device.category,
      presetId: runtimeCtx.device.presetId,
    },
    stack: !runtimeCtx.isPc && isStackActive(
      { context: context ?? {}, device: { isPc: runtimeCtx.isPc, kind: runtimeCtx.device.kind } },
      { url: true, offline: false, container: service.container },
    ),
    safeArea: runtimeCtx.safeArea,
    surfaceKind: runtimeCtx.surfaceKind,
    capsuleSafeArea: runtimeCtx.capsuleSafeArea ?? null,
  };
}

/**
 * @param {any} data
 * @param {any} service
 * @param {any} preview
 * @param {string} requestUrl
 * @param {string | undefined | null} [refererHeader]
 * @param {...any} boardArgs
 */
export function resolveProxyBoardContext(data, service, preview, requestUrl, refererHeader = null, ...boardArgs) {
  const [boardId, frameOverride = null] = boardArgs;
  if (!service) return { isPc: false, safeArea: { ...ZERO_SAFE_AREA } };
  if (isRunnerVirtualBoardId(boardId)) {
    return resolveRunnerVirtualBoardContext(data, service, /** @type {string} */ (boardId), frameOverride);
  }
  const doc = data?.view ?? data?.canvas;
  /** @type {any[]} */
  const scenes = doc?.scenes ?? [];
  const isBuiltinFrames = service.id === BUILTIN_FRAMES_SERVICE_ID;
  const candidates = scenes.filter(scene => {
    if (isBuiltinFrames) {
      return scene?.source?.kind === 'frame'
        && typeof scene.source.path === 'string'
        && scene.source.path.length > 0;
    }
    if (!isProxiedServiceSource(scene.source) || scene.source.service !== service.id) return false;
    const previewId = typeof scene['x-preview'] === 'string' && scene['x-preview'] ? scene['x-preview'] : null;
    return preview ? previewId === preview.previewId : !previewId;
  });
  if (!candidates.length) {
    return {
      isPc: false,
      safeArea: { ...ZERO_SAFE_AREA },
      canBind: service.proxy !== false,
    };
  }

  const containerQueryKeys = collectContainerQueryParams(service);
  /** @param {any} scene */
  const geomOf = scene => deviceGeometry(
    scene,
    data?.layout?.nodes?.[scene.id],
    resolveBoardDefaults(scene, doc),
    data?.devices,
  );
  /** @param {string | null | undefined} target */
  const pathMatch = target => {
    if (!target) return [];
    const exactTarget = normalizeMatchUrl(target, service, containerQueryKeys);
    if (exactTarget) {
      const exact = candidates.filter(scene =>
        typeof scene.source.path === 'string'
        && scene.source.path
        && normalizeMatchUrl(scene.source.path, service, containerQueryKeys) === exactTarget);
      if (exact.length) return exact;
    }
    const relaxedOpts = { stripContainer: true, sortParams: true, trimSlash: true };
    const relaxedTarget = normalizeMatchUrl(target, service, containerQueryKeys, relaxedOpts);
    if (!relaxedTarget) return [];
    return candidates.filter(scene =>
      typeof scene.source.path === 'string'
      && scene.source.path
      && normalizeMatchUrl(scene.source.path, service, containerQueryKeys, relaxedOpts) === relaxedTarget);
  };

  const refUrl = refererHeader ? URL.parse(refererHeader) : null;
  const sameOriginRef = Boolean(refUrl && (!service.proxyOrigin || refUrl.origin === service.proxyOrigin));
  const refPath = sameOriginRef && refUrl ? refUrl.pathname + refUrl.search : null;
  // 仅宿主确认的 ID 能选容器，且必须同时属于该服务、该预览并启用桥。路径只供资源样式改写。
  const enabled = candidates.filter(scene => scene.embed?.bridge !== false);
  const canBind = enabled.length > 0;
  const exactBoard = boardId ? enabled.filter(scene => scene.id === boardId) : [];
  const reqMatches = pathMatch(requestUrl);
  const refMatches = pathMatch(refPath);

  let matchedList = null;
  if (exactBoard.length) matchedList = exactBoard;
  else if (reqMatches.length === 1) matchedList = reqMatches;
  else if (!reqMatches.length && refMatches.length === 1) matchedList = refMatches;
  else if (candidates.length === 1) matchedList = candidates;

  if (!matchedList) {
    // 共享域无法确定单一画板时严禁猜测身份/容器；仅当候选集安全区与设备类型完全一致时复用首帧安全区。
    const pool = reqMatches.length ? reqMatches : (refMatches.length ? refMatches : candidates);
    const unanimous = resolveUnanimousGeometry(pool, geomOf, service);
    return {
      boardId: '',
      canBind,
      ambiguous: true,
      isPc: unanimous?.isPc ?? false,
      stack: false,
      context: null,
      safeArea: unanimous?.safeArea ?? { ...ZERO_SAFE_AREA },
    };
  }

  const nonPc = matchedList.find(scene => !geomOf(scene).isPc);
  const chosen = nonPc ?? matchedList[0];
  const geom = geomOf(chosen);
  const context = exactBoard.length && chosen.context && typeof chosen.context === 'object' ? chosen.context : null;
  const runtimeCtx = resolveBoardRuntimeContext({
    service,
    board: context ? chosen : { ...chosen, context: {} },
    device: geom,
  });
  return {
    boardId: exactBoard.length ? chosen.id : '',
    canBind,
    isPc: runtimeCtx.isPc,
    context,
    device: {
      isPc: runtimeCtx.device.isPc,
      kind: runtimeCtx.device.kind,
      category: runtimeCtx.device.category,
      presetId: runtimeCtx.device.presetId,
    },
    // 与画布 isStackActive 同源：页面桥据此在首帧决定是否接管历史状态，不必等宿主异步消息。
    stack: exactBoard.length > 0 && isStackActive(
      { context: context ?? {}, device: { isPc: runtimeCtx.isPc, kind: runtimeCtx.device.kind } },
      { url: true, offline: false, container: service.container },
    ),
    safeArea: runtimeCtx.safeArea,
    surfaceKind: runtimeCtx.surfaceKind,
    capsuleSafeArea: runtimeCtx.capsuleSafeArea ?? null,
  };
}
