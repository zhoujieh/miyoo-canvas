// @ts-check
import { clamp01 as sharedClamp01 } from '../canvas/shared-utils.mjs';
import {
  attachContextMenuExpandableElement,
  consumeContextMenuExpandableElement,
  createExpandSelectedElementRunner,
  executeAddLink,
  executeAddScene,
  EXPAND_BLOCKED_NOTICE,
  EXPAND_NO_NAVIGATION_NOTICE,
  planAddLinkRestore,
  planAddSceneRestore,
  sanitizeContextMenuElement,
} from './expand-board-ops.mjs';

export {
  attachContextMenuExpandableElement,
  consumeContextMenuExpandableElement,
  executeAddLink,
  executeAddScene,
  EXPAND_BLOCKED_NOTICE,
  EXPAND_NO_NAVIGATION_NOTICE,
  planAddLinkRestore,
  planAddSceneRestore,
  sanitizeContextMenuElement,
};

const DEFAULT_COL_GAP = 160;
const DEFAULT_ROW_GAP = 120;
const DEFAULT_HEADING_HEIGHT = 44;
const PLACEHOLDER_ORIGIN = 'http://miyoo.local';

const clamp01 = (/** @type {any} */ value) => sharedClamp01(value, 0.5, { precision: 4 });

function isExpandableUrlSource(/** @type {any} */ source) {
  if (!source || typeof source !== 'object') return false;
  if (source.kind !== undefined && source.kind !== 'url') return false;
  return (typeof source.service === 'string' && Boolean(source.service.trim()))
    || (typeof source.url === 'string' && Boolean(source.url.trim()));
}

/**
 * 兼容数组、Map 与对象索引形式按服务 ID 查找 runtime.services 配置。
 */
export function resolveRuntimeService(/** @type {any} */ services, /** @type {any} */ serviceId) {
  if (typeof serviceId !== 'string' || !serviceId || !services) return null;
  if (Array.isArray(services)) {
    return services.find((/** @type {any} */ item) => item?.id === serviceId) ?? null;
  }
  if (services instanceof Map) {
    return services.get(serviceId) ?? null;
  }
  if (typeof services === 'object' && Object.hasOwn(services, serviceId)) {
    return services[serviceId] ?? null;
  }
  return null;
}

export function resolveServiceThemeParam(/** @type {any} */ services, /** @type {any} */ serviceId) {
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
export function resolveExpandableSource(/** @type {any} */ sourceBoard, /** @type {any} */ rawSourceScene) {
  if (isExpandableUrlSource(sourceBoard?.source)) return sourceBoard.source;
  if (isExpandableUrlSource(rawSourceScene?.source)) return rawSourceScene.source;
  return null;
}

/**
 * 规范化目标页面路径：严格拒绝前导 // 与含反斜杠的 authority 混淆路径及非 http(s) 协议，
 * 移除 __miyoo* 与 themeParam 内部参数，统一尾斜杠与查询参数排序供查重比对。
 */
export function normalizeTargetPath(/** @type {any} */ rawPath, /** @type {any} */ { themeParam = '' } = {}) {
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
  const sortedEntries = [...cleanSearch.entries()].sort((/** @type {any} */ a, /** @type {any} */ b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]));
  const canonicalSearch = new URLSearchParams(sortedEntries).toString();
  const hash = parsed.hash && parsed.hash !== '#' ? parsed.hash : '';
  return {
    cleanPath: cleanPathname + (cleanQuery ? `?${cleanQuery}` : '') + hash,
    canonicalPath: canonicalPathname + (canonicalSearch ? `?${canonicalSearch}` : '') + hash,
  };
}

function originOfUrl(/** @type {any} */ rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveBoardTargetKey(/** @type {any} */ board, /** @type {any} */ { themeParam = '' } = {}) {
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
export function findExistingTargetBoard(/** @type {any} */ {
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

export function findExistingLink(/** @type {any} */ { edges = [], fromId, toId }) {
  if (!fromId || !toId) return null;
  return (edges ?? []).find((/** @type {any} */ edge) => edge?.from === fromId && edge?.to === toId) ?? null;
}

function rectsOverlap(/** @type {any} */ a, /** @type {any} */ b, /** @type {any} */ headingHeight = DEFAULT_HEADING_HEIGHT) {
  return a.x < b.x + b.w
    && a.x + a.w > b.x
    && a.y < b.y + b.h + headingHeight
    && a.y + a.h + headingHeight > b.y;
}

/**
 * 在源画板右侧寻找不与现有画板重叠的同尺寸空位，遇阻挡依次向下错位。
 */
export function computeExpandedBoardPlacement(/** @type {any} */ {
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
  const others = (sceneBoards ?? []).filter((/** @type {any} */ item) => item && item.id !== sourceBoard.id);

  for (let guard = 0; guard < 100; guard += 1) {
    const hits = others.filter((/** @type {any} */ other) => rectsOverlap({ x, y, w, h }, other, headingHeight));
    if (!hits.length) return { x, y };
    y = Math.round(Math.max(...hits.map((/** @type {any} */ hit) => hit.y + hit.h)) + headingHeight + rowGap);
  }
  return { x, y };
}

export function collectCanvasItemIds(/** @type {any} */ canvas) {
  const ids = new Set();
  for (const group of ['groups', 'pages', 'scenes', 'links', 'elements']) {
    for (const item of canvas?.[group] ?? []) {
      if (typeof item?.id === 'string' && item.id) ids.add(item.id);
    }
  }
  return ids;
}

export function makeUniqueCanvasId(/** @type {any} */ base, /** @type {any} */ existingIds, fallbackPrefix = 'board') {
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

function readableSegmentFromPath(/** @type {any} */ targetPath) {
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

export function deriveExpandedBoardTitle(/** @type {any} */ { elementText, targetPath, fallback = '展开页面' }) {
  const cleanText = typeof elementText === 'string'
    ? elementText.trim().replace(/\s+/g, ' ').slice(0, 24)
    : '';
  if (cleanText && /[a-zA-Z0-9\u4e00-\u9fff]/.test(cleanText)) return cleanText;
  const seg = readableSegmentFromPath(targetPath);
  if (seg) return seg.slice(0, 24);
  return fallback;
}

export function buildAnchorFromElement(/** @type {any} */ { element, sourceRoute, viewport }) {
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

export function buildExpandedLink(/** @type {any} */ {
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

const isPlainObject = (/** @type {any} */ v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isComputedDevice = (/** @type {any} */ d) => isPlainObject(d) && ('isPc' in d || 'defaultOrientation' in d || 'isCustomSize' in d);
function pickSchemaDevice(/** @type {any} */ raw) {
  if (typeof raw === 'string' && raw.trim()) return raw;
  if (!isPlainObject(raw)) return undefined;
  if (isComputedDevice(raw)) {
    if (typeof raw.presetId === 'string' && raw.presetId.trim()) return raw.presetId;
    if (!raw.isCustomSize) return undefined;
  }
  if (!(Number.isFinite(raw.w) && raw.w > 0 && Number.isFinite(raw.h) && raw.h > 0)) return undefined;
  return { w: raw.w, h: raw.h, ...(Number.isFinite(raw.radius) && raw.radius >= 0 ? { radius: raw.radius } : {}) };
}
function mergeContext(/** @type {any} */ rawCtx, /** @type {any} */ boardCtx) {
  if (!isPlainObject(rawCtx) && !isPlainObject(boardCtx)) return undefined;
  if (!isPlainObject(rawCtx)) return structuredClone(boardCtx);
  if (!isPlainObject(boardCtx)) return structuredClone(rawCtx);
  const merged = { ...structuredClone(rawCtx), ...structuredClone(boardCtx) };
  if (isPlainObject(rawCtx.safeArea) && isPlainObject(boardCtx.safeArea)) {
    merged.safeArea = { ...structuredClone(rawCtx.safeArea), ...structuredClone(boardCtx.safeArea) };
  }
  return merged;
}

export function inheritExpandedSceneProps(/** @type {any} */ { rawSourceScene, viewSourceScene = null, sourceBoard }) {
  const props = {};
  const hasViewScene = isPlainObject(viewSourceScene);
  const parent = rawSourceScene?.parent || viewSourceScene?.parent || sourceBoard?.parent;
  if (parent) props.parent = parent;

  const inheritedDevice = hasViewScene && viewSourceScene.device !== undefined
    ? structuredClone(viewSourceScene.device)
    : rawSourceScene?.device !== undefined
      ? structuredClone(rawSourceScene.device)
      : (!hasViewScene ? pickSchemaDevice(sourceBoard?.device) : undefined);
  if (inheritedDevice !== undefined) props.device = inheritedDevice;

  const inheritedRadius = hasViewScene && viewSourceScene.radius !== undefined
    ? viewSourceScene.radius
    : rawSourceScene?.radius !== undefined
      ? rawSourceScene.radius
      : (!hasViewScene && Number.isFinite(sourceBoard?.radius) && sourceBoard.radius >= 0 ? sourceBoard.radius : undefined);
  if (inheritedRadius !== undefined) props.radius = inheritedRadius;

  const inheritedTheme = hasViewScene && viewSourceScene.theme !== undefined
    ? viewSourceScene.theme
    : rawSourceScene?.theme !== undefined
      ? rawSourceScene.theme
      : (!hasViewScene && typeof sourceBoard?.theme === 'string' && sourceBoard.theme ? sourceBoard.theme : undefined);
  if (inheritedTheme !== undefined) props.theme = inheritedTheme;

  if (hasViewScene) {
    const viewContext = viewSourceScene.context !== undefined ? viewSourceScene.context : rawSourceScene?.context;
    if (viewContext !== undefined) props.context = structuredClone(viewContext);
  } else {
    const mergedContext = mergeContext(rawSourceScene?.context, sourceBoard?.context);
    if (mergedContext !== undefined) props.context = mergedContext;
  }
  return props;
}

export function buildExpandedSceneAndLink(/** @type {any} */ {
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
    ...inheritExpandedSceneProps({ rawSourceScene, viewSourceScene, sourceBoard }),
  };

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

export const runExpandSelectedElement = createExpandSelectedElementRunner({
  resolveExpandableSource,
  resolveServiceThemeParam,
  collectCanvasItemIds,
  findExistingTargetBoard,
  findExistingLink,
  buildExpandedLink,
  buildExpandedSceneAndLink,
  computeExpandedBoardPlacement,
});
