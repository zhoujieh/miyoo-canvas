const DEFAULT_COL_GAP = 160;
const DEFAULT_ROW_GAP = 120;
const DEFAULT_HEADING_HEIGHT = 44;

function clamp01(value) {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, Math.round(value * 10000) / 10000));
}

/**
 * 规范化目标页面路径：移除 __miyoo* 与 themeParam 内部参数，统一尾斜杠与查询参数排序供查重比对。
 */
export function normalizeTargetPath(rawPath, { themeParam = '' } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawPath.trim(), 'http://miyoo.local');
  } catch {
    return null;
  }
  const cleanSearch = new URLSearchParams();
  for (const [key, value] of parsed.searchParams.entries()) {
    if (/^__miyoo/i.test(key) || (themeParam && key === themeParam)) continue;
    cleanSearch.append(key, value);
  }
  const cleanPathname = parsed.pathname || '/';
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
  if (!source || typeof source !== 'object') return null;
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

export function buildExpandedSceneAndLink({
  rawSourceScene,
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

  const rawSource = rawSourceScene?.source ?? sourceBoard.source;
  let source;
  if (typeof rawSource?.service === 'string' && rawSource.service) {
    source = { kind: 'url', service: rawSource.service, path: normalized.cleanPath };
  } else if (typeof rawSource?.url === 'string' && rawSource.url) {
    try {
      source = { kind: 'url', url: new URL(normalized.cleanPath, rawSource.url).href };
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
  if (rawSourceScene?.parent) scene.parent = rawSourceScene.parent;
  else if (sourceBoard.parent) scene.parent = sourceBoard.parent;
  if (rawSourceScene?.device !== undefined) scene.device = structuredClone(rawSourceScene.device);
  if (rawSourceScene?.radius !== undefined) scene.radius = rawSourceScene.radius;
  if (rawSourceScene?.theme !== undefined) scene.theme = rawSourceScene.theme;
  if (rawSourceScene?.context !== undefined) scene.context = structuredClone(rawSourceScene.context);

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
