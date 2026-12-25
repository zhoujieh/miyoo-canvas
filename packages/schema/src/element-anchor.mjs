/**
 * 跨评论、样式修改、随行 AI 指令统一的跨端元素深度绑定与现场还原契约（ElementAnchorV2）。
 * 纯 ESM、零 Node/DOM 依赖，支持 Web / 小程序 MiniApp / 原生 App（iOS/Android/HarmonyOS）。
 */
import {
  MAX_ANCHOR_FRAMES,
  MAX_SOURCE_COMPONENTS,
  SUPPORTED_SOURCE_REF_EXTENSIONS,
  classifyClasses,
  forcePublicAnnotationTrust,
  isDynamicOrAtomicClass,
  isEphemeralId,
  normalizeNativeLocator,
  parseLegacyNestedSelector,
  redactSensitiveText,
  sanitizeAnchorRoute,
  sanitizeRelativeSourceFile,
  sanitizeSourceHint,
  sanitizeSourceRef,
  stripPublicAnchorFields,
} from './element-anchor-sanitize.mjs';
import { SURFACE_UNITS, normalizeNativePlatform, normalizeSurfaceKind } from './surface-model.mjs';

export {
  MAX_ANCHOR_FRAMES,
  MAX_SOURCE_COMPONENTS,
  SUPPORTED_SOURCE_REF_EXTENSIONS,
  classifyClasses,
  forcePublicAnnotationTrust,
  isDynamicOrAtomicClass,
  isEphemeralId,
  normalizeNativeLocator,
  parseLegacyNestedSelector,
  sanitizeAnchorRoute,
  sanitizeRelativeSourceFile,
  sanitizeSourceHint,
  sanitizeSourceRef,
  stripPublicAnchorFields,
};

export const ELEMENT_ANCHOR_VERSION = 2;
export const ANCHOR_TRUST_DOMAINS = Object.freeze(['local', 'public']);
export const ANCHOR_TRAIL_ACTIONS = Object.freeze(['navigate', 'tap', 'scroll', 'input']);
export const MAX_ANCHOR_TRAIL_STEPS = 20;
export const MAX_CROP_BYTES = 16 * 1024;

const SURFACE_UNIT_SET = new Set(SURFACE_UNITS);
const VALID_TRAIL_ACTIONS = new Set(ANCHOR_TRAIL_ACTIONS);
const VALID_TRAIL_KINDS = new Set([
  'click', 'disclosure', 'tab', 'accordion', 'popover', 'navigate',
  'tap', 'scroll', 'input',
]);

function fnv1a32(str, seed = 2166136261) {
  let hash = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

function stableHash64Hex(payload) {
  const h1 = fnv1a32(payload, 0x811c9dc5);
  const h2 = fnv1a32(`${payload.length}:${payload}`, 0x9e3779b1);
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function normalizeTextForHash(text) {
  return String(text ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
}

function normalizeSelectorForHash(selector) {
  if (typeof selector !== 'string') return '';
  return selector.trim().replace(/\s+/g, ' ');
}

function normalizePoint(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: Math.round(Math.min(1, Math.max(0, x)) * 10000) / 10000,
    y: Math.round(Math.min(1, Math.max(0, y)) * 10000) / 10000,
  };
}

function isNormalizedUnitPoint(raw) {
  if (!raw || typeof raw !== 'object') return false;
  const x = Number(raw.x);
  const y = Number(raw.y);
  return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1;
}

/**
 * 归一化自由画布世界像素坐标（严禁 clamp 到 `[0, 1]`）。
 */
export function normalizeWorldPoint(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: Math.round(x * 100) / 100,
    y: Math.round(y * 100) / 100,
  };
}

/**
 * 归一化路由比较键：统一执行敏感参数脱敏并剥离 `theme=light|dark` 与 `__miyoo_board`，
 * 确保画布切换深浅主题或 URL 含脱敏 token 时跨端路由比对零假失配。
 */
export function normalizeAnchorRouteKey(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const cleaned = sanitizeAnchorRoute(raw);
  try {
    const u = new URL(cleaned, 'http://local');
    if (u.searchParams.get('theme') === 'light' || u.searchParams.get('theme') === 'dark') {
      u.searchParams.delete('theme');
    }
    if (u.searchParams.has('__miyoo_board')) u.searchParams.delete('__miyoo_board');
    return u.pathname + u.search + u.hash;
  } catch {
    return cleaned;
  }
}

/**
 * 从 `ElementAnchorV2` 的 `element.bbox` + `element.point`（元素内相对落点）+ `runtime.viewport`
 * 推导画板视口归一化坐标 `[0, 1] × [0, 1]`（供静态快照兜底，严禁直接把 `element.point` 当画板坐标）。
 */
export function deriveBoardPointFromAnchor(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw.anchor && typeof raw.anchor === 'object'
    ? raw.anchor
    : (raw['x-anchor'] && typeof raw['x-anchor'] === 'object' ? raw['x-anchor'] : raw);
  const bbox = src?.element?.bbox;
  const vp = src?.runtime?.viewport;
  if (
    !bbox || typeof bbox !== 'object'
    || !Number.isFinite(bbox.w) || !Number.isFinite(bbox.h)
    || !vp || typeof vp !== 'object'
    || !Number.isFinite(vp.w) || vp.w <= 0
    || !Number.isFinite(vp.h) || vp.h <= 0
  ) {
    return null;
  }
  const rel = src?.element?.point
    ?? (Number.isFinite(src?.x) && Number.isFinite(src?.y) ? { x: src.x, y: src.y } : null);
  const relX = Number.isFinite(rel?.x) ? Math.min(1, Math.max(0, Number(rel.x))) : 0.5;
  const relY = Number.isFinite(rel?.y) ? Math.min(1, Math.max(0, Number(rel.y))) : 0.5;
  const bx = Number.isFinite(Number(bbox.x)) ? Number(bbox.x) : 0;
  const by = Number.isFinite(Number(bbox.y)) ? Number(bbox.y) : 0;
  return normalizePoint({
    x: (bx + bbox.w * relX) / vp.w,
    y: (by + bbox.h * relY) / vp.h,
  });
}

function normalizeLocator(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const css = typeof raw.css === 'string' && raw.css.trim()
    ? raw.css.trim().slice(0, 512)
    : (typeof raw.selector === 'string' && raw.selector.trim() ? raw.selector.trim().slice(0, 512) : null);
  const tag = typeof raw.tag === 'string' && raw.tag.trim() ? raw.tag.trim().toUpperCase().slice(0, 32) : null;
  const text = normalizeTextForHash(raw.text ?? '');
  const nativeLoc = normalizeNativeLocator(raw.nativeLocator);
  if (!css && !tag && !text && !nativeLoc) return null;
  return {
    css: css ?? '',
    tag: tag ?? '',
    text,
    ...(typeof raw.testId === 'string' && raw.testId.trim() ? { testId: raw.testId.trim().slice(0, 128) } : {}),
    ...(typeof raw.role === 'string' && raw.role.trim() ? { role: raw.role.trim().slice(0, 48) } : {}),
    ...(nativeLoc ? { nativeLocator: nativeLoc } : {}),
  };
}

function normalizeFrames(rawFrames, legacyFrames = []) {
  const source = Array.isArray(rawFrames) && rawFrames.length ? rawFrames : legacyFrames;
  const out = [];
  for (const frame of source) {
    if (!frame || typeof frame !== 'object') continue;
    const selector = typeof frame.selector === 'string' ? frame.selector.trim().slice(0, 512) : '';
    if (!selector) continue;
    out.push({
      selector,
      route: sanitizeAnchorRoute(frame.route ?? '/'),
      ...(typeof frame.name === 'string' && frame.name.trim() ? { name: frame.name.trim().slice(0, 64) } : {}),
      ...(Number.isInteger(frame.index) && frame.index >= 0 ? { index: frame.index } : {}),
    });
    if (out.length >= MAX_ANCHOR_FRAMES) break;
  }
  return out;
}

function resolveTrailActionAndKind(step) {
  const rawAction = typeof step.action === 'string' ? step.action.trim().toLowerCase() : '';
  const rawKind = typeof step.kind === 'string' ? step.kind.trim().toLowerCase() : '';
  const action = VALID_TRAIL_ACTIONS.has(rawAction)
    ? rawAction
    : rawKind === 'navigate'
      ? 'navigate'
      : rawKind === 'scroll'
        ? 'scroll'
        : rawKind === 'input'
          ? 'input'
          : 'tap';
  const kind = VALID_TRAIL_KINDS.has(rawKind)
    ? rawKind
    : VALID_TRAIL_ACTIONS.has(rawAction)
      ? rawAction
      : (step.overlay ? 'disclosure' : 'click');
  return { action, kind };
}

function normalizeTrail(rawTrail, trustDomain) {
  if (!Array.isArray(rawTrail)) return [];
  const out = [];
  for (const step of rawTrail) {
    if (!step || typeof step !== 'object') continue;
    const { action, kind } = resolveTrailActionAndKind(step);
    const target = normalizeLocator(step.target);
    const overlay = normalizeLocator(step.overlay);
    const nativeLocator = normalizeNativeLocator(step.nativeLocator);
    if (!target && !nativeLocator && action !== 'navigate' && action !== 'scroll') continue;
    const route = sanitizeAnchorRoute(step.route ?? '/');
    const replayable = trustDomain === 'public'
      ? false
      : (step.replayable !== false && action !== 'navigate');
    const scrollOffset = (action === 'scroll' && step.scrollTo && typeof step.scrollTo === 'object')
      ? { x: Math.round(Number(step.scrollTo.x) || 0), y: Math.round(Number(step.scrollTo.y) || 0) }
      : undefined;
    const inputValue = (action === 'input' && typeof step.value === 'string')
      ? (trustDomain === 'public' || step.sensitive === true ? '[REDACTED]' : redactSensitiveText(step.value.slice(0, 120)))
      : undefined;
    out.push({
      kind,
      action,
      route,
      target,
      ...(nativeLocator ? { nativeLocator } : {}),
      ...(overlay ? { overlay } : {}),
      ...(scrollOffset ? { scrollTo: scrollOffset } : {}),
      ...(inputValue !== undefined ? { value: inputValue } : {}),
      replayable,
      ...(Number.isFinite(step.ts) ? { ts: Math.trunc(step.ts) } : {}),
    });
    if (out.length >= MAX_ANCHOR_TRAIL_STEPS) break;
  }
  return out;
}

function normalizeScroll(rawScroll, fallbackScrollY = 0) {
  const winX = Number.isFinite(rawScroll?.window?.x) ? Math.max(0, Math.round(rawScroll.window.x)) : 0;
  const winY = Number.isFinite(rawScroll?.window?.y)
    ? Math.max(0, Math.round(rawScroll.window.y))
    : (Number.isFinite(fallbackScrollY) ? Math.max(0, Math.round(fallbackScrollY)) : 0);
  const containers = [];
  if (Array.isArray(rawScroll?.containers)) {
    for (const c of rawScroll.containers) {
      if (!c || typeof c !== 'object') continue;
      const target = normalizeLocator(c.target);
      if (!target) continue;
      containers.push({
        target,
        top: Number.isFinite(c.top) ? Math.max(0, Math.round(c.top)) : 0,
        left: Number.isFinite(c.left) ? Math.max(0, Math.round(c.left)) : 0,
      });
      if (containers.length >= 12) break;
    }
  }
  return { window: { x: winX, y: winY }, containers };
}

function normalizeCropRef(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 128) : null;
  if (!id) return null;
  const mime = ['image/webp', 'image/png', 'image/jpeg'].includes(raw.mime) ? raw.mime : 'image/webp';
  const width = Number.isFinite(raw.width) && raw.width > 0 ? Math.round(raw.width) : 0;
  const height = Number.isFinite(raw.height) && raw.height > 0 ? Math.round(raw.height) : 0;
  const bytes = Number.isFinite(raw.bytes) && raw.bytes >= 0 ? Math.round(raw.bytes) : undefined;
  const url = typeof raw.url === 'string' && raw.url.startsWith('/') ? raw.url.slice(0, 256) : undefined;
  return {
    id,
    mime,
    width,
    height,
    ...(bytes !== undefined ? { bytes } : {}),
    ...(url !== undefined ? { url } : {}),
  };
}

function resolveAnchorSurfaceAndUnit(input, fallbackContext, nativeLocator) {
  const rawSurface = input.surfaceKind ?? input.topology?.surfaceKind ?? fallbackContext.surfaceKind ?? null;
  let surfaceKind;
  if (rawSurface) {
    surfaceKind = normalizeSurfaceKind(rawSurface, 'web');
  } else if (nativeLocator?.platform === 'miniapp') {
    surfaceKind = 'miniapp';
  } else if (nativeLocator?.platform && ['ios', 'android', 'harmony', 'harmonyos', 'ohos'].includes(nativeLocator.platform.toLowerCase())) {
    surfaceKind = 'native-app';
  } else {
    surfaceKind = 'web';
  }

  const rawUnit = typeof (input.unit ?? input.element?.unit ?? fallbackContext.unit) === 'string'
    ? String(input.unit ?? input.element?.unit ?? fallbackContext.unit).trim().toLowerCase()
    : '';
  let unit;
  if (SURFACE_UNIT_SET.has(rawUnit)) {
    unit = rawUnit;
  } else if (surfaceKind === 'miniapp') {
    unit = 'rpx';
  } else if (surfaceKind === 'native-app') {
    const plat = normalizeNativePlatform(nativeLocator?.platform ?? fallbackContext.platform, 'ios');
    unit = plat === 'android' ? 'dp' : plat === 'harmony' ? 'vp' : 'pt';
  } else {
    unit = 'px';
  }
  return { surfaceKind, unit };
}

function nativeLocatorHashKey(nativeLoc) {
  if (!nativeLoc) return '';
  const idPart = nativeLoc.accessibilityId ?? nativeLoc.resourceId ?? nativeLoc.testId ?? nativeLoc.selector ?? nativeLoc.xpath ?? nativeLoc.path ?? '';
  const typePart = nativeLoc.className ?? nativeLoc.type ?? '';
  if (!idPart && !typePart) return '';
  return `nloc:${nativeLoc.platform ?? ''}:${idPart}:${typePart}:${nativeLoc.index ?? ''}`;
}

/**
 * 计算确定性规范 `anchorId`：保证针对同一元素的 comment / style / prompt 算出完全一致的 `anchorId`（100% 兼容历史 Web 哈希）。
 */
export function computeCanonicalAnchorId(input, fallbackContext = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const nestedAnchor = src.anchor && typeof src.anchor === 'object'
    ? src.anchor
    : (src['x-anchor'] && typeof src['x-anchor'] === 'object' ? src['x-anchor'] : src);

  const boardId = String(
    nestedAnchor.topology?.boardId ?? src.topology?.boardId ?? src.sceneId ?? src.scene ?? fallbackContext.boardId ?? fallbackContext.sceneId ?? '',
  ).trim();
  const route = sanitizeAnchorRoute(
    nestedAnchor.topology?.route ?? nestedAnchor.route ?? src.route ?? fallbackContext.route ?? '/',
  );

  const rawSelector = nestedAnchor.element?.selector ?? nestedAnchor.target?.css ?? src.selector ?? fallbackContext.selector ?? null;
  const parsedLegacy = parseLegacyNestedSelector(rawSelector);
  const frames = normalizeFrames(nestedAnchor.topology?.frames ?? nestedAnchor.frames, parsedLegacy.frames);
  const framesKey = frames.map(f => normalizeSelectorForHash(f.selector)).join('>>');

  const testId = String(nestedAnchor.element?.testId ?? nestedAnchor.target?.testId ?? src.testId ?? '').trim();
  const selector = normalizeSelectorForHash(parsedLegacy.selector ?? '');
  const tag = String(nestedAnchor.element?.tag ?? nestedAnchor.target?.tag ?? src.tag ?? '').trim().toLowerCase();
  const text = normalizeTextForHash(
    nestedAnchor.element?.ariaLabel ?? nestedAnchor.element?.text ?? nestedAnchor.target?.text ?? src.elementText ?? '',
  );
  const nativeLoc = normalizeNativeLocator(nestedAnchor.nativeLocator ?? nestedAnchor.element?.nativeLocator ?? src.nativeLocator);
  const nlocKey = nativeLocatorHashKey(nativeLoc);

  let elementKey;
  if (testId) {
    elementKey = `testid:${testId}`;
  } else if (selector) {
    elementKey = `sel:${selector}|tag:${tag}`;
  } else if (nlocKey) {
    elementKey = nlocKey;
  } else if (tag || text) {
    elementKey = `txt:${tag}:${text}`;
  } else {
    const rawPt = nestedAnchor.element?.point
      ?? (Number.isFinite(nestedAnchor.x) && Number.isFinite(nestedAnchor.y) ? { x: nestedAnchor.x, y: nestedAnchor.y } : null)
      ?? src.point;
    const explicitWorldPt = normalizeWorldPoint(
      nestedAnchor.worldPoint ?? nestedAnchor.element?.worldPoint ?? src.worldPoint ?? fallbackContext.worldPoint,
    );
    const legacyWorldPt = !explicitWorldPt && rawPt && !isNormalizedUnitPoint(rawPt)
      ? normalizeWorldPoint(rawPt)
      : null;
    const wp = explicitWorldPt ?? legacyWorldPt;
    if (wp) {
      elementKey = `wp:${Math.round(wp.x)}:${Math.round(wp.y)}`;
    } else {
      const pt = normalizePoint(rawPt);
      elementKey = pt ? `pt:${Math.round(pt.x * 100)}:${Math.round(pt.y * 100)}` : 'board';
    }
  }

  const canonical = JSON.stringify([boardId, route, framesKey, elementKey]);
  return `anc_${stableHash64Hex(canonical)}`;
}

/**
 * 惰性升版器：将 v1 标注/修改单锚点或跨端原生对象无损归一化为 `ElementAnchorV2`。
 */
export function normalizeElementAnchor(raw, fallbackContext = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const trustDomain = (
    input['x-trust-domain'] === 'public'
    || fallbackContext.trustDomain === 'public'
    || fallbackContext['x-trust-domain'] === 'public'
  ) ? 'public' : 'local';

  const rawSelector = input.element?.selector ?? input.target?.css ?? input.selector ?? fallbackContext.selector ?? null;
  const parsedLegacy = parseLegacyNestedSelector(rawSelector);
  const nativeLocator = normalizeNativeLocator(input.nativeLocator ?? input.element?.nativeLocator ?? fallbackContext.nativeLocator);
  const { surfaceKind, unit } = resolveAnchorSurfaceAndUnit(input, fallbackContext, nativeLocator);

  const route = sanitizeAnchorRoute(input.topology?.route ?? input.route ?? fallbackContext.route ?? '/');
  const entryRoute = input.topology?.entryRoute != null
    ? sanitizeAnchorRoute(input.topology.entryRoute)
    : (fallbackContext.entryRoute != null ? sanitizeAnchorRoute(fallbackContext.entryRoute) : route);
  const boardCandidate = input.topology?.boardId ?? input.boardId ?? fallbackContext.boardId ?? fallbackContext.sceneId ?? fallbackContext.scene;
  const boardId = typeof boardCandidate === 'string' ? boardCandidate.trim() || null : null;
  const serviceCandidate = input.topology?.serviceId ?? input.serviceId ?? fallbackContext.serviceId;
  const serviceId = typeof serviceCandidate === 'string' ? serviceCandidate.trim() || null : null;
  const stackDepth = Number.isInteger(input.topology?.stackDepth) && input.topology.stackDepth >= 0
    ? input.topology.stackDepth
    : (Number.isInteger(fallbackContext.stackDepth) && fallbackContext.stackDepth >= 0 ? fallbackContext.stackDepth : 0);
  const frames = normalizeFrames(input.topology?.frames ?? input.frames, parsedLegacy.frames);

  const rawClasses = Array.isArray(input.element?.semanticClasses) ? input.element.semanticClasses : [];
  const rawUtilities = Array.isArray(input.element?.utilityHints) ? input.element.utilityHints : [];
  const classified = rawClasses.length || rawUtilities.length
    ? {
        semanticClasses: rawClasses.filter(c => typeof c === 'string' && c.trim()).slice(0, 8),
        utilityHints: rawUtilities.filter(c => typeof c === 'string' && c.trim()).slice(0, 8),
      }
    : classifyClasses(input.element?.classes ?? []);

  const tagCandidate = input.element?.tag ?? input.target?.tag ?? input.tag ?? fallbackContext.tag;
  const tag = typeof tagCandidate === 'string' ? tagCandidate.trim().toUpperCase().slice(0, 32) || null : null;
  const text = normalizeTextForHash(
    input.element?.text ?? input.target?.text ?? input.elementText ?? fallbackContext.elementText ?? '',
  );
  const testIdCandidate = input.element?.testId ?? input.target?.testId ?? input.testId;
  const testId = typeof testIdCandidate === 'string' ? testIdCandidate.trim().slice(0, 128) || null : null;
  const ariaLabel = typeof input.element?.ariaLabel === 'string' ? input.element.ariaLabel.trim().slice(0, 160) || null : null;
  const role = typeof input.element?.role === 'string' ? input.element.role.trim().slice(0, 48) || null : null;

  const rawPointCandidate = input.element?.point
    ?? (Number.isFinite(input.x) && Number.isFinite(input.y) ? { x: input.x, y: input.y } : null)
    ?? input.point
    ?? fallbackContext.point;
  const explicitWorldPoint = normalizeWorldPoint(input.worldPoint ?? input.element?.worldPoint ?? fallbackContext.worldPoint);
  const legacyWorldPoint = !explicitWorldPoint && rawPointCandidate && !isNormalizedUnitPoint(rawPointCandidate)
    ? normalizeWorldPoint(rawPointCandidate)
    : null;
  const worldPoint = explicitWorldPoint ?? legacyWorldPoint;
  const point = legacyWorldPoint ? null : normalizePoint(rawPointCandidate);
  const bbox = input.element?.bbox && typeof input.element.bbox === 'object'
    && Number.isFinite(input.element.bbox.w) && Number.isFinite(input.element.bbox.h)
    ? {
        x: Math.round(Number(input.element.bbox.x) || 0),
        y: Math.round(Number(input.element.bbox.y) || 0),
        w: Math.max(0, Math.round(Number(input.element.bbox.w))),
        h: Math.max(0, Math.round(Number(input.element.bbox.h))),
      }
    : null;

  const cleanSelector = parsedLegacy.selector ? parsedLegacy.selector.slice(0, 512) : null;
  const fallbackSelector = typeof input.element?.fallbackSelector === 'string' && input.element.fallbackSelector.trim()
    ? input.element.fallbackSelector.trim().slice(0, 512)
    : null;

  const trail = normalizeTrail(input.trail, trustDomain);
  const scroll = normalizeScroll(input.scroll, fallbackContext.scrollY);
  const overlay = normalizeLocator(input.overlay);
  const runtime = {
    identityId: typeof (input.runtime?.identityId ?? fallbackContext.identityId) === 'string'
      ? String(input.runtime?.identityId ?? fallbackContext.identityId).trim().slice(0, 64) || null
      : null,
    mockId: typeof (input.runtime?.mockId ?? fallbackContext.mockId) === 'string'
      ? String(input.runtime?.mockId ?? fallbackContext.mockId).trim().slice(0, 64) || null
      : null,
    theme: typeof (input.runtime?.theme ?? fallbackContext.theme) === 'string'
      ? String(input.runtime?.theme ?? fallbackContext.theme).trim().slice(0, 32) || null
      : null,
    ...(input.runtime?.viewport && Number.isFinite(input.runtime.viewport.w) && Number.isFinite(input.runtime.viewport.h)
      ? { viewport: { w: Math.round(input.runtime.viewport.w), h: Math.round(input.runtime.viewport.h) } }
      : {}),
  };

  const sourceHint = trustDomain === 'public' ? null : sanitizeSourceHint(input.sourceHint);
  const sourceRef = trustDomain === 'public' ? null : sanitizeSourceRef(input.sourceRef ?? input.element?.sourceRef ?? fallbackContext.sourceRef);
  const cropRef = normalizeCropRef(input.cropRef);
  const target = cleanSelector || tag || text ? { css: cleanSelector ?? '', tag: tag ?? '', text } : null;

  const normalized = {
    version: ELEMENT_ANCHOR_VERSION,
    anchorId: '',
    surfaceKind,
    unit,
    topology: {
      boardId,
      serviceId,
      surfaceKind,
      entryRoute,
      route,
      stackDepth,
      frames,
    },
    trail,
    scroll,
    overlay,
    runtime,
    element: {
      selector: cleanSelector,
      ...(fallbackSelector ? { fallbackSelector } : {}),
      tag,
      text,
      testId,
      ariaLabel,
      role,
      unit,
      ...(nativeLocator ? { nativeLocator } : {}),
      semanticClasses: classified.semanticClasses,
      utilityHints: classified.utilityHints,
      ...(Number.isInteger(input.element?.nthOfType) && input.element.nthOfType > 0 ? { nthOfType: input.element.nthOfType } : {}),
      point,
      ...(worldPoint ? { worldPoint } : {}),
      ...(bbox ? { bbox } : {}),
    },
    ...(nativeLocator ? { nativeLocator } : { nativeLocator: null }),
    ...(worldPoint ? { worldPoint } : {}),
    sourceHint,
    sourceRef,
    cropRef,
    route,
    ...(typeof input.title === 'string' && input.title.trim() ? { title: input.title.trim().slice(0, 160) } : {}),
    target,
    ...(point ? { x: point.x, y: point.y } : {}),
    ...(frames.length ? { frames: frames.map(f => ({ selector: f.selector, route: f.route })) } : {}),
    'x-trust-domain': trustDomain,
  };

  normalized.anchorId = computeCanonicalAnchorId(normalized, fallbackContext);
  return normalized;
}
