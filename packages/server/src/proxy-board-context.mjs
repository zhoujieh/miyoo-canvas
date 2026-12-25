import { isStackActive } from '@miyoo/schema/app-stack';
import { resolveBoardRuntimeContext } from '@miyoo/schema/container';
import { deviceGeometry, resolveBoardDefaults } from '@miyoo/schema/layout';
import { isProxiedServiceSource } from '@miyoo/schema/surface-model';

const ZERO_SAFE_AREA = { top: 0, right: 0, bottom: 0, left: 0 };

function toSafeAreaResult(geom, service = null, board = null) {
  const ctx = resolveBoardRuntimeContext({ service, board, device: geom });
  return {
    isPc: ctx.isPc,
    safeArea: ctx.safeArea,
  };
}

function collectContainerQueryParams(service) {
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

export function resolveProxyBoardContext(data, service, preview, requestUrl, refererHeader, boardId) {
  if (!service) return { isPc: false, safeArea: { ...ZERO_SAFE_AREA } };
  const doc = data?.view ?? data?.canvas;
  const scenes = doc?.scenes ?? [];
  const candidates = scenes.filter(scene => {
    if (!isProxiedServiceSource(scene.source) || scene.source.service !== service.id) return false;
    const previewId = typeof scene['x-preview'] === 'string' && scene['x-preview'] ? scene['x-preview'] : null;
    return preview ? previewId === preview.previewId : !previewId;
  });
  if (!candidates.length) {
    return { isPc: false, safeArea: { ...ZERO_SAFE_AREA } };
  }

  const containerQueryKeys = collectContainerQueryParams(service);
  const geomOf = scene => deviceGeometry(
    scene,
    data?.layout?.nodes?.[scene.id],
    resolveBoardDefaults(scene, doc),
    data?.devices,
  );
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
  const refPath = sameOriginRef ? refUrl.pathname + refUrl.search : null;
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
