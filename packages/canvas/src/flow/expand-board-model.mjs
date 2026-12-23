import { sameJson } from '../canvas/shared-utils.mjs';

const DEFAULT_COL_GAP = 160;
const DEFAULT_ROW_GAP = 120;
const DEFAULT_HEADING_HEIGHT = 44;
const PLACEHOLDER_ORIGIN = 'http://miyoo.local';

function clamp01(value) {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, Math.round(value * 10000) / 10000));
}

function isExpandableUrlSource(source) {
  if (!source || typeof source !== 'object') return false;
  if (source.kind !== undefined && source.kind !== 'url') return false;
  return (typeof source.service === 'string' && Boolean(source.service.trim()))
    || (typeof source.url === 'string' && Boolean(source.url.trim()));
}

/**
 * 兼容数组、Map 与对象索引形式按服务 ID 查找 runtime.services 配置。
 */
export function resolveRuntimeService(services, serviceId) {
  if (typeof serviceId !== 'string' || !serviceId || !services) return null;
  if (Array.isArray(services)) {
    return services.find(item => item?.id === serviceId) ?? null;
  }
  if (services instanceof Map) {
    return services.get(serviceId) ?? null;
  }
  if (typeof services === 'object' && Object.hasOwn(services, serviceId)) {
    return services[serviceId] ?? null;
  }
  return null;
}

export function resolveServiceThemeParam(services, serviceId) {
  const service = resolveRuntimeService(services, serviceId);
  if (!service || typeof service.themeParam !== 'string' || !service.themeParam) return '';
  if (service.themeVia && service.themeVia !== 'query') return '';
  return service.themeParam;
}

/**
 * 解析展开新画板应继承的有效 URL/服务来源：
 * 优先读取经 overrides.json 合并后的画板视图来源（sourceBoard.source），
 * 仅在其缺失或非 URL 来源时回退到 canvas.json 原始场景来源（rawSourceScene.source）。
 */
export function resolveExpandableSource(sourceBoard, rawSourceScene) {
  if (isExpandableUrlSource(sourceBoard?.source)) return sourceBoard.source;
  if (isExpandableUrlSource(rawSourceScene?.source)) return rawSourceScene.source;
  return null;
}

/**
 * 规范化目标页面路径：严格拒绝前导 // 与含反斜杠的 authority 混淆路径及非 http(s) 协议，
 * 移除 __miyoo* 与 themeParam 内部参数，统一尾斜杠与查询参数排序供查重比对。
 */
export function normalizeTargetPath(rawPath, { themeParam = '' } = {}) {
  if (typeof rawPath !== 'string') return null;
  if (/[\u0000-\u001F\u007F]/.test(rawPath)) return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;

  const beforeQuery = trimmed.split(/[?#]/, 1)[0];
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  let parsed;
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') return null;
    if (!/^https?:\/\//i.test(trimmed)) return null;
    if (beforeQuery.includes('\\')) return null;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } else {
    if (/^[/\\]{2}/.test(trimmed) || trimmed.startsWith('\\') || beforeQuery.includes('\\')) return null;
    try {
      parsed = new URL(trimmed, PLACEHOLDER_ORIGIN);
    } catch {
      return null;
    }
    if (parsed.origin !== PLACEHOLDER_ORIGIN) return null;
  }
  if (parsed.pathname.startsWith('//')) return null;

  const cleanSearch = new URLSearchParams();
  for (const [key, value] of parsed.searchParams.entries()) {
    if (/^__miyoo/i.test(key) || (themeParam && key === themeParam)) continue;
    cleanSearch.append(key, value);
  }
  const cleanPathname = parsed.pathname || '/';
  if (cleanPathname.startsWith('//')) return null;
  const canonicalPathname = cleanPathname.length > 1 ? cleanPathname.replace(/\/+$/, '') || '/' : '/';
  const cleanQuery = cleanSearch.toString();
  const sortedEntries = [...cleanSearch.entries()].sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]));
  const canonicalSearch = new URLSearchParams(sortedEntries).toString();
  const hash = parsed.hash && parsed.hash !== '#' ? parsed.hash : '';
  return {
    cleanPath: cleanPathname + (cleanQuery ? `?${cleanQuery}` : '') + hash,
    canonicalPath: canonicalPathname + (canonicalSearch ? `?${canonicalSearch}` : '') + hash,
  };
}

function originOfUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveBoardTargetKey(board, { themeParam = '' } = {}) {
  const source = board?.source;
  if (!isExpandableUrlSource(source)) return null;
  if (typeof source.service === 'string' && source.service) {
    const normalized = normalizeTargetPath(source.path || '/', { themeParam });
    if (!normalized) return null;
    return { kind: 'service', service: source.service, canonicalPath: normalized.canonicalPath };
  }
  if (typeof source.url === 'string' && source.url) {
    const origin = originOfUrl(source.url);
    const normalized = normalizeTargetPath(source.url, { themeParam });
    if (!origin || !normalized) return null;
    return { kind: 'url', origin, canonicalPath: normalized.canonicalPath };
  }
  return null;
}

/**
 * 在当前场景画布中查找已存在且指向同一规范化目标路径的画板（查重优先）。
 */
export function findExistingTargetBoard({
  sceneBoards = [],
  sourceBoard,
  targetPath,
  targetUrl,
  themeParam = '',
}) {
  if (!sourceBoard) return null;
  const sourceKey = resolveBoardTargetKey(sourceBoard, { themeParam });
  const targetNorm = normalizeTargetPath(targetPath || targetUrl, { themeParam });
  if (!sourceKey || !targetNorm) return null;

  for (const candidate of sceneBoards) {
    if (!candidate || candidate.id === sourceBoard.id) continue;
    const candidateKey = resolveBoardTargetKey(candidate, { themeParam });
    if (!candidateKey || candidateKey.kind !== sourceKey.kind) continue;
    if (sourceKey.kind === 'service' && candidateKey.service !== sourceKey.service) continue;
    if (sourceKey.kind === 'url' && candidateKey.origin !== sourceKey.origin) continue;
    if (candidateKey.canonicalPath === targetNorm.canonicalPath) return candidate;
  }
  return null;
}

export function findExistingLink({ edges = [], fromId, toId }) {
  if (!fromId || !toId) return null;
  return (edges ?? []).find(edge => edge?.from === fromId && edge?.to === toId) ?? null;
}

function rectsOverlap(a, b, headingHeight = DEFAULT_HEADING_HEIGHT) {
  return a.x < b.x + b.w
    && a.x + a.w > b.x
    && a.y < b.y + b.h + headingHeight
    && a.y + a.h + headingHeight > b.y;
}

/**
 * 在源画板右侧寻找不与现有画板重叠的同尺寸空位，遇阻挡依次向下错位。
 */
export function computeExpandedBoardPlacement({
  sourceBoard,
  sceneBoards = [],
  colGap = DEFAULT_COL_GAP,
  rowGap = DEFAULT_ROW_GAP,
  headingHeight = DEFAULT_HEADING_HEIGHT,
}) {
  const w = sourceBoard.w;
  const h = sourceBoard.h;
  const x = Math.round(sourceBoard.x + sourceBoard.w + colGap);
  let y = Math.round(sourceBoard.y);
  const others = (sceneBoards ?? []).filter(item => item && item.id !== sourceBoard.id);

  for (let guard = 0; guard < 100; guard += 1) {
    const hits = others.filter(other => rectsOverlap({ x, y, w, h }, other, headingHeight));
    if (!hits.length) return { x, y };
    y = Math.round(Math.max(...hits.map(hit => hit.y + hit.h)) + headingHeight + rowGap);
  }
  return { x, y };
}

export function collectCanvasItemIds(canvas) {
  const ids = new Set();
  for (const group of ['groups', 'pages', 'scenes', 'links', 'elements']) {
    for (const item of canvas?.[group] ?? []) {
      if (typeof item?.id === 'string' && item.id) ids.add(item.id);
    }
  }
  return ids;
}

export function makeUniqueCanvasId(base, existingIds, fallbackPrefix = 'board') {
  const rawSlug = String(base ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');
  const candidateBase = /^[a-z]/.test(rawSlug)
    ? rawSlug
    : (rawSlug ? `${fallbackPrefix}-${rawSlug}` : `${fallbackPrefix}-page`);
  const stem = (candidateBase.length >= 2 ? candidateBase : `${fallbackPrefix}-${candidateBase}`).slice(0, 56);
  if (!existingIds.has(stem)) return stem;
  for (let index = 2; index < 10000; index += 1) {
    const suffix = `-${index}`;
    const candidate = stem.slice(0, 64 - suffix.length) + suffix;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `${fallbackPrefix}-${Date.now().toString(36)}`;
}

function readableSegmentFromPath(targetPath) {
  if (typeof targetPath !== 'string') return '';
  const withoutQuery = targetPath.split(/[?#]/, 1)[0] || '';
  const hashPart = targetPath.includes('#') ? targetPath.split('#')[1] : '';
  const segments = (withoutQuery.split('/').filter(Boolean).length
    ? withoutQuery.split('/').filter(Boolean)
    : hashPart.replace(/^\/+/, '').split(/[/?]/).filter(Boolean));
  const last = segments.at(-1) ?? '';
  try {
    return decodeURIComponent(last).replace(/\.[a-z0-9]{1,6}$/i, '').trim();
  } catch {
    return last.trim();
  }
}

export function deriveExpandedBoardTitle({ elementText, targetPath, fallback = '展开页面' }) {
  const cleanText = typeof elementText === 'string'
    ? elementText.trim().replace(/\s+/g, ' ').slice(0, 24)
    : '';
  if (cleanText && /[a-zA-Z0-9\u4e00-\u9fff]/.test(cleanText)) return cleanText;
  const seg = readableSegmentFromPath(targetPath);
  if (seg) return seg.slice(0, 24);
  return fallback;
}

export function buildAnchorFromElement({ element, sourceRoute, viewport }) {
  const anchor = {};
  if (typeof element?.selector === 'string' && element.selector) anchor.selector = element.selector;
  const text = typeof element?.text === 'string' ? element.text.trim().replace(/\s+/g, ' ').slice(0, 80) : '';
  if (text) anchor.text = text;
  if (typeof sourceRoute === 'string' && sourceRoute) anchor.route = sourceRoute;
  if (element?.rect && viewport?.w > 0 && viewport?.h > 0) {
    anchor.point = {
      x: clamp01((element.rect.x + element.rect.w / 2) / viewport.w),
      y: clamp01((element.rect.y + element.rect.h / 2) / viewport.h),
    };
  }
  return anchor;
}

export function buildExpandedLink({
  fromId,
  toId,
  element,
  sourceRoute,
  viewport,
  existingIds,
}) {
  const ids = new Set(existingIds ?? []);
  const id = makeUniqueCanvasId(`link-${fromId}-${toId}`, ids, 'link');
  const label = typeof element?.text === 'string'
    ? element.text.trim().replace(/\s+/g, ' ').slice(0, 24)
    : '';
  const anchor = buildAnchorFromElement({ element, sourceRoute, viewport });
  return {
    id,
    from: fromId,
    to: toId,
    ...(label ? { label } : {}),
    ...(Object.keys(anchor).length ? { anchor } : {}),
  };
}

const isPlainObject = v => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isComputedDevice = d => isPlainObject(d) && ('isPc' in d || 'defaultOrientation' in d || 'isCustomSize' in d);
function pickSchemaDevice(raw) {
  if (typeof raw === 'string' && raw.trim()) return raw;
  if (!isPlainObject(raw)) return undefined;
  if (isComputedDevice(raw)) {
    if (typeof raw.presetId === 'string' && raw.presetId.trim()) return raw.presetId;
    if (!raw.isCustomSize) return undefined;
  }
  if (!(Number.isFinite(raw.w) && raw.w > 0 && Number.isFinite(raw.h) && raw.h > 0)) return undefined;
  return { w: raw.w, h: raw.h, ...(Number.isFinite(raw.radius) && raw.radius >= 0 ? { radius: raw.radius } : {}) };
}
function mergeContext(rawCtx, boardCtx) {
  if (!isPlainObject(rawCtx) && !isPlainObject(boardCtx)) return undefined;
  if (!isPlainObject(rawCtx)) return structuredClone(boardCtx);
  if (!isPlainObject(boardCtx)) return structuredClone(rawCtx);
  const merged = { ...structuredClone(rawCtx), ...structuredClone(boardCtx) };
  if (isPlainObject(rawCtx.safeArea) && isPlainObject(boardCtx.safeArea)) {
    merged.safeArea = { ...structuredClone(rawCtx.safeArea), ...structuredClone(boardCtx.safeArea) };
  }
  return merged;
}

export function buildExpandedSceneAndLink({
  rawSourceScene,
  viewSourceScene = null,
  sourceBoard,
  targetPath,
  targetUrl,
  element,
  sourceRoute,
  viewport,
  existingIds,
  themeParam = '',
}) {
  const normalized = normalizeTargetPath(targetPath || targetUrl, { themeParam });
  if (!normalized) return null;
  const ids = new Set(existingIds ?? []);
  const seg = readableSegmentFromPath(normalized.cleanPath);
  const sceneId = makeUniqueCanvasId(seg ? `page-${seg}` : `${sourceBoard.id}-sub`, ids, 'page');
  ids.add(sceneId);

  const effectiveSource = resolveExpandableSource(sourceBoard, rawSourceScene);
  let source;
  if (typeof effectiveSource?.service === 'string' && effectiveSource.service) {
    source = { kind: 'url', service: effectiveSource.service, path: normalized.cleanPath };
  } else if (typeof effectiveSource?.url === 'string' && effectiveSource.url) {
    try {
      const baseUrl = new URL(effectiveSource.url);
      if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') return null;
      const resolvedUrl = new URL(normalized.cleanPath, baseUrl);
      if (resolvedUrl.origin !== baseUrl.origin) return null;
      source = { kind: 'url', url: resolvedUrl.href };
    } catch {
      return null;
    }
  } else {
    return null;
  }

  const scene = {
    id: sceneId,
    title: deriveExpandedBoardTitle({ elementText: element?.text, targetPath: normalized.cleanPath }),
    source,
  };
  const hasViewScene = isPlainObject(viewSourceScene);
  const parent = rawSourceScene?.parent || viewSourceScene?.parent || sourceBoard.parent;
  if (parent) scene.parent = parent;

  const inheritedDevice = hasViewScene && viewSourceScene.device !== undefined
    ? structuredClone(viewSourceScene.device)
    : rawSourceScene?.device !== undefined
      ? structuredClone(rawSourceScene.device)
      : (!hasViewScene ? pickSchemaDevice(sourceBoard?.device) : undefined);
  if (inheritedDevice !== undefined) scene.device = inheritedDevice;

  const inheritedRadius = hasViewScene && viewSourceScene.radius !== undefined
    ? viewSourceScene.radius
    : rawSourceScene?.radius !== undefined
      ? rawSourceScene.radius
      : (!hasViewScene && Number.isFinite(sourceBoard?.radius) && sourceBoard.radius >= 0 ? sourceBoard.radius : undefined);
  if (inheritedRadius !== undefined) scene.radius = inheritedRadius;

  const inheritedTheme = hasViewScene && viewSourceScene.theme !== undefined
    ? viewSourceScene.theme
    : rawSourceScene?.theme !== undefined
      ? rawSourceScene.theme
      : (!hasViewScene && typeof sourceBoard?.theme === 'string' && sourceBoard.theme ? sourceBoard.theme : undefined);
  if (inheritedTheme !== undefined) scene.theme = inheritedTheme;

  if (hasViewScene) {
    const viewContext = viewSourceScene.context !== undefined ? viewSourceScene.context : rawSourceScene?.context;
    if (viewContext !== undefined) scene.context = structuredClone(viewContext);
  } else {
    const mergedContext = mergeContext(rawSourceScene?.context, sourceBoard?.context);
    if (mergedContext !== undefined) scene.context = mergedContext;
  }

  const link = buildExpandedLink({
    fromId: sourceBoard.id,
    toId: sceneId,
    element,
    sourceRoute,
    viewport,
    existingIds: ids,
  });

  return { scene, link };
}

export const EXPAND_NO_NAVIGATION_NOTICE = '当前元素未触发页面跳转';
export const EXPAND_BLOCKED_NOTICE = '不支持展开跨域或不安全协议链接';

/**
 * 执行一次完整的「点击探测 -> 读取最新画布快照 -> 查重连线或新建画板并入撤销栈」编排。
 * 异步探测完成后严格从 getLatest() 重新读取最新状态，避免沿用探测前的过期快照。
 */
export async function runExpandSelectedElement({
  getLatest,
  target = null,
  onPendingFocus,
  probeCommand,
  toLocalPosition,
  formatWriteError,
}) {
  const initial = getLatest();
  const source = target?.element && target?.frame && target?.selectedPage ? target : (initial?.styles ?? {});
  const { frame, element, selectedPage } = source;
  if (!frame?.request || !element?.selector || !selectedPage?.sceneId) return false;

  const sourceSceneId = selectedPage.sceneId;
  const sourceRoute = selectedPage.route;
  const expandElement = element.expandTarget?.selector ? element.expandTarget : element;
  const elementSnapshot = {
    selector: expandElement.selector,
    text: expandElement.text ?? element.text,
    ...(expandElement.rect
      ? { rect: { ...expandElement.rect } }
      : (element.rect ? { rect: { ...element.rect } } : {})),
  };
  const initialViewport = frame.state?.viewport ? { ...frame.state.viewport } : null;

  const probe = await frame.request(probeCommand, {
    selector: elementSnapshot.selector,
    timeoutMs: 450,
  });

  const {
    data: latestData,
    model: latestModel,
    scene: latestScene,
    history: latestHistory,
    patchDocument: patch,
    locateBoard: locate,
    changeMode: setMode,
    showTransientStatus: notify,
  } = getLatest();

  if (!probe || probe.status === 'none' || probe.status === 'not-found') {
    notify?.(EXPAND_NO_NAVIGATION_NOTICE);
    return false;
  }
  if (probe.status === 'blocked') {
    notify?.(EXPAND_BLOCKED_NOTICE);
    return false;
  }
  if (probe.status !== 'captured' || !probe.path) return false;

  const sourceBoard = latestScene?.boards?.find(item => item.id === sourceSceneId)
    ?? latestModel?.boards?.get?.(sourceSceneId)
    ?? null;
  if (!sourceBoard) return false;

  const targetScene = latestScene?.boards?.some(item => item.id === sourceBoard.id)
    ? latestScene
    : (latestModel?.groupOf && latestModel?.scene
        ? latestModel.scene(latestModel.groupOf(sourceBoard.id))
        : latestScene);
  const sceneBoards = targetScene?.boards ?? [];
  const sceneEdges = targetScene?.edges ?? [];

  const rawSourceScene = (latestData?.canvas?.scenes ?? []).find(item => item.id === sourceBoard.id) ?? null;
  const viewSourceScene = (latestData?.view?.scenes ?? []).find(item => item.id === sourceBoard.id) ?? null;
  const effectiveSource = resolveExpandableSource(sourceBoard, rawSourceScene);
  const serviceId = effectiveSource?.service ?? null;
  const themeParam = resolveServiceThemeParam(latestData?.runtime?.services, serviceId);
  const existingIds = collectCanvasItemIds(latestData?.canvas);
  const viewport = frame.state?.viewport ?? initialViewport ?? { w: sourceBoard.w, h: sourceBoard.h };

  // 1. 先查重：当前场景画布已存在同一规范化路径画板时直接连线并平滑定位过去。
  const existingBoard = findExistingTargetBoard({
    sceneBoards,
    sourceBoard,
    targetPath: probe.path,
    targetUrl: probe.url,
    themeParam,
  });
  if (existingBoard) {
    const duplicateLink = findExistingLink({
      edges: sceneEdges,
      fromId: sourceBoard.id,
      toId: existingBoard.id,
    });
    if (!duplicateLink) {
      const link = buildExpandedLink({
        fromId: sourceBoard.id,
        toId: existingBoard.id,
        element: elementSnapshot,
        sourceRoute,
        viewport,
        existingIds,
      });
      const res = latestHistory?.addLink
        ? await latestHistory.addLink(link)
        : await patch('canvas', { op: 'addLink', link }, latestData?.etags?.canvas);
      if (!res?.ok) {
        notify?.(formatWriteError?.(res ?? { status: 500 }) ?? '保存失败');
        return false;
      }
    }
    setMode?.('preview');
    locate?.(existingBoard.id, true);
    return true;
  }

  // 2. 不存在时在当前画板右侧空位新建同尺寸画板并原子建立锚点连线。
  const built = buildExpandedSceneAndLink({
    rawSourceScene,
    viewSourceScene,
    sourceBoard,
    targetPath: probe.path,
    targetUrl: probe.url,
    element: elementSnapshot,
    sourceRoute,
    viewport,
    existingIds,
    themeParam,
  });
  if (!built) {
    notify?.(EXPAND_BLOCKED_NOTICE);
    return false;
  }

  const worldPos = computeExpandedBoardPlacement({
    sourceBoard,
    sceneBoards,
  });
  const localPos = toLocalPosition(latestModel, sourceBoard, worldPos);
  // 若同容器内已有画板尚未写入 layout.nodes，顺带锁定其当前坐标，避免新画板落盘后引起既有画板自动重排位移。
  const existingLayoutNodes = latestData?.layout?.nodes ?? {};
  const layoutNodesPatch = { [built.scene.id]: localPos };
  for (const sibling of sceneBoards) {
    if (sibling.parent !== sourceBoard.parent) continue;
    if (Object.hasOwn(existingLayoutNodes, sibling.id)) continue;
    layoutNodesPatch[sibling.id] = toLocalPosition(latestModel, sibling, { x: sibling.x, y: sibling.y });
  }

  if (latestHistory?.addScene) {
    const res = await latestHistory.addScene(built.scene, {
      link: built.link,
      layoutNodes: layoutNodesPatch,
    });
    if (!res?.ok) {
      notify?.(formatWriteError?.(res ?? { status: 500 }) ?? '保存失败');
      return false;
    }
  } else {
    const canvasRes = await patch(
      'canvas',
      { op: 'addScene', scene: built.scene, link: built.link },
      latestData?.etags?.canvas,
    );
    if (!canvasRes?.ok) {
      notify?.(formatWriteError?.(canvasRes ?? { status: 500 }) ?? '保存失败');
      return false;
    }

    const latestLayoutEtag = getLatest()?.data?.etags?.layout ?? latestData?.etags?.layout ?? null;
    const layoutRes = await patch(
      'layout',
      { nodes: layoutNodesPatch },
      latestLayoutEtag,
    );
    if (layoutRes?.status === 409 && layoutRes.etag !== undefined) {
      await patch('layout', { nodes: layoutNodesPatch }, layoutRes.etag);
    }
  }

  setMode?.('preview');
  onPendingFocus?.(built.scene.id);
  return true;
}

const pointOf = node => (node && Number.isFinite(node.x) && Number.isFinite(node.y)
  ? { x: node.x, y: node.y }
  : null);

export function planAddLinkRestore(entry, data, redo = false) {
  const id = entry.link?.id;
  if (!id) return { ok: false, reason: 'missing' };
  const existingLinks = data.canvas?.links ?? [];
  const existing = existingLinks.find(item => item?.id === id);
  if (redo) {
    if (existing) return { ok: false, reason: 'stale' };
    const sceneIds = new Set((data.canvas?.scenes ?? []).map(item => item?.id).filter(Boolean));
    if (!sceneIds.has(entry.link.from) || !sceneIds.has(entry.link.to)) {
      return { ok: false, reason: 'stale' };
    }
    return {
      ok: true,
      canvasBody: { op: 'addLink', link: entry.link },
      layoutNodes: null,
    };
  }
  if (!existing || !sameJson(existing, entry.link)) return { ok: false, reason: 'stale' };
  return {
    ok: true,
    canvasBody: { op: 'deleteLinks', ids: [id] },
    layoutNodes: null,
  };
}

export function planAddSceneRestore(entry, data, redo = false, layoutNodes = null) {
  const sceneId = entry.scene?.id;
  if (!sceneId) return { ok: false, reason: 'missing' };
  const scenes = data.canvas?.scenes ?? [];
  const links = data.canvas?.links ?? [];
  const existingScene = scenes.find(item => item?.id === sceneId);
  const existingLink = entry.link ? links.find(item => item?.id === entry.link.id) : null;
  if (redo) {
    if (existingScene || existingLink) return { ok: false, reason: 'stale' };
    if (entry.scene.parent) {
      const parentExists = (data.canvas?.groups ?? []).some(group => group?.id === entry.scene.parent)
        || (data.canvas?.pages ?? []).some(page => page?.id === entry.scene.parent);
      if (!parentExists) return { ok: false, reason: 'stale' };
    }
    if (entry.link) {
      const sceneIds = new Set(scenes.map(item => item?.id).filter(Boolean));
      sceneIds.add(sceneId);
      if (!sceneIds.has(entry.link.from) || !sceneIds.has(entry.link.to)) {
        return { ok: false, reason: 'stale' };
      }
    }
    return {
      ok: true,
      canvasBody: { op: 'addScene', scene: entry.scene, ...(entry.link ? { link: entry.link } : {}) },
      layoutNodes,
    };
  }
  if (!existingScene || !sameJson(existingScene, entry.scene)) return { ok: false, reason: 'stale' };
  if (entry.link && (!existingLink || !sameJson(existingLink, entry.link))) return { ok: false, reason: 'stale' };
  const extraLinks = links.some(item => item?.id !== entry.link?.id && (item?.from === sceneId || item?.to === sceneId));
  const hasVariants = scenes.some(item => item?.id !== sceneId && item?.variantOf === sceneId);
  if (extraLinks || hasVariants) return { ok: false, reason: 'stale' };
  return {
    ok: true,
    canvasBody: { op: 'deleteScenes', ids: [sceneId] },
    layoutNodes,
  };
}

/**
 * 新增画板连线并生成可一步撤销/重做的历史记录。
 */
export async function executeAddLink({ data, patchDocument, link, order }) {
  if (!link?.id) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '连线数据无效。' }] } };
  }
  let result;
  try {
    result = await patchDocument('canvas', { op: 'addLink', link }, data.etags?.canvas);
  } catch {
    return {
      ok: false,
      result: { ok: false, diagnostics: [{ level: 'error', message: '无法创建连线，请检查画板服务连接。' }] },
    };
  }
  if (!result?.ok) return { ok: false, result };
  const savedLink = (result.data?.links ?? []).find(item => item?.id === link.id) ?? structuredClone(link);
  return {
    ok: true,
    result,
    layoutWarning: null,
    entry: {
      kind: 'addLink',
      link: structuredClone(savedLink),
      order,
    },
  };
}

/**
 * 新增展开画板（可选原子附带锚点连线）并落盘其布局坐标，生成可一步撤销/重做的历史记录。
 */
export async function executeAddScene({
  data,
  patchDocument,
  scene,
  link = null,
  layoutNodes = null,
  getLayoutEtag = null,
  order,
}) {
  if (!scene?.id) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '画板数据无效。' }] } };
  }
  const existingNodes = data.layout?.nodes ?? {};
  const afterNodes = {};
  const beforeNodes = {};
  for (const [id, point] of Object.entries(layoutNodes ?? {})) {
    const normalizedPoint = pointOf(point);
    if (!normalizedPoint) continue;
    afterNodes[id] = normalizedPoint;
    beforeNodes[id] = pointOf(existingNodes[id]);
  }

  let result;
  try {
    result = await patchDocument(
      'canvas',
      { op: 'addScene', scene, ...(link ? { link } : {}) },
      data.etags?.canvas,
    );
  } catch {
    return {
      ok: false,
      result: { ok: false, diagnostics: [{ level: 'error', message: '无法创建画板，请检查画板服务连接。' }] },
    };
  }
  if (!result?.ok) return { ok: false, result };

  const savedScene = (result.data?.scenes ?? []).find(item => item?.id === scene.id) ?? structuredClone(scene);
  const savedLink = link
    ? ((result.data?.links ?? []).find(item => item?.id === link.id) ?? structuredClone(link))
    : null;

  let layoutDiff = null;
  let layoutWarning = null;
  if (Object.keys(afterNodes).length > 0) {
    const initialLayoutEtag = getLayoutEtag?.() ?? data.etags?.layout ?? null;
    try {
      let layoutResult = await patchDocument('layout', { nodes: afterNodes }, initialLayoutEtag);
      if (layoutResult?.status === 409 && layoutResult.etag !== undefined) {
        layoutResult = await patchDocument('layout', { nodes: afterNodes }, layoutResult.etag);
      }
      if (layoutResult?.ok) layoutDiff = { before: beforeNodes, after: afterNodes };
      else layoutWarning = layoutResult;
    } catch {
      layoutWarning = { ok: false, diagnostics: [{ level: 'error', message: '画板已创建，但保存位置失败。' }] };
    }
  }

  return {
    ok: true,
    result,
    layoutWarning,
    entry: {
      kind: 'addScene',
      scene: structuredClone(savedScene),
      ...(savedLink ? { link: structuredClone(savedLink) } : {}),
      layout: layoutDiff,
      order,
    },
  };
}

const contextMenuExpandableElements = new WeakMap();

export function sanitizeContextMenuElement(element) {
  if (!element || typeof element !== 'object' || element.expandable !== true) return null;
  if (typeof element.selector !== 'string') return null;
  const selector = element.selector.trim();
  if (!selector || selector.length > 512) return null;
  const tag = typeof element.tag === 'string' ? element.tag.trim().toLowerCase().slice(0, 32) : '';
  const text = typeof element.text === 'string' ? element.text.trim().replace(/\s+/g, ' ').slice(0, 120) : '';
  const r = element.rect;
  const rect = r && typeof r === 'object'
    && Number.isFinite(r.x) && Number.isFinite(r.y)
    && Number.isFinite(r.w) && Number.isFinite(r.h)
    && r.w >= 0 && r.h >= 0
    ? { x: r.x, y: r.y, w: r.w, h: r.h }
    : undefined;
  return {
    selector,
    tag,
    text,
    expandable: true,
    ...(rect ? { rect } : {}),
  };
}

export function attachContextMenuExpandableElement(event, rawElement) {
  if (!event || typeof event !== 'object') return null;
  const sanitized = sanitizeContextMenuElement(rawElement);
  if (sanitized) contextMenuExpandableElements.set(event, sanitized);
  return sanitized;
}

export function consumeContextMenuExpandableElement(event) {
  if (!event || typeof event !== 'object') return null;
  const element = contextMenuExpandableElements.get(event) ?? null;
  if (element) contextMenuExpandableElements.delete(event);
  return element;
}
