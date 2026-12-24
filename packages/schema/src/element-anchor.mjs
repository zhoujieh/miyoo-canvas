/**
 * 跨评论、样式修改、随行 AI 指令统一的 5 层元素深度绑定与现场还原契约（ElementAnchorV2）。
 * 纯 ESM、零 Node/DOM 依赖，供 `@miyoo/schema`、`@miyoo/server`（含浏览器内桥）、`@miyoo/mcp` 与 `@miyoo/canvas` 共用。
 */
import {
  CORE_JWT_RE,
  CORE_KNOWN_TOKEN_RE,
  CORE_SENSITIVE_KEY_EXACT,
  CORE_SENSITIVE_KEY_SUFFIX_RE,
  CORE_URL_USERINFO_RE,
} from './redaction.mjs';

export const ELEMENT_ANCHOR_VERSION = 2;
export const ANCHOR_TRUST_DOMAINS = Object.freeze(['local', 'public']);
export const MAX_ANCHOR_TRAIL_STEPS = 20;
export const MAX_ANCHOR_FRAMES = 8;
export const MAX_SOURCE_COMPONENTS = 8;
export const MAX_CROP_BYTES = 16 * 1024;

// --- 统一选择器净化器（评论与样式共享） ---

const EPHEMERAL_ID_PATTERNS = [
  /^:r[a-z0-9]+:$/i, // React 18 useId
  /^_r_[a-z0-9]+_$/i, // React 19 useId
  /^«r[a-z0-9]+»$/i, // React 19 guillemet useId
  /^radix-(?:«|:)?[a-z0-9_-]+(?:»|:)?$/i, // Radix UI
  /^headlessui-[a-z0-9-]+$/i, // Headless UI
  /^mui-[a-z0-9_-]*\d+$/i, // MUI generated id
  /^:R[a-z0-9]+:$/i, // React RSC id
  /^react-aria\d*-[a-z0-9-]+$/i, // React Aria
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // UUID
  /^[0-9a-f]{16,}$/i, // long hex hash
  /^\d+$/, // pure numeric id
];

const STYLEX_ATOMIC_RE = /^x[a-z0-9]{5,7}$/;
const CSS_IN_JS_HASH_RE = /^(?:css|sc|emotion|styled|go|tw|c|s)-[a-z0-9]{5,}$/i;
const CSS_MODULES_TRIPLE_RE = /^[a-zA-Z0-9_-]+__[a-zA-Z0-9_-]+___[a-zA-Z0-9_-]{4,}$/;
const CSS_MODULES_HASH_SUFFIX_RE = /^[a-zA-Z][a-zA-Z0-9-]*_[a-zA-Z0-9_-]+_[a-zA-Z0-9]{5,10}$/;
const TAILWIND_ARBITRARY_RE = /\[[^\]]+\]/;
const TAILWIND_VARIANT_PREFIX_RE = /^(?:hover|focus|focus-visible|focus-within|active|disabled|checked|selected|open|closed|group-hover|peer-hover|dark|light|sm|md|lg|xl|2xl|first|last|odd|even|before|after|placeholder|aria-[a-z0-9-]+|data-\[[^\]]+\]):/;
const TAILWIND_UTILITY_RE = /^-?!?(?:(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|w|h|min-w|max-w|min-h|max-h|size|gap|gap-x|gap-y|space-x|space-y|inset|inset-x|inset-y|top|right|bottom|left|z|basis|scale|rotate|translate-x|translate-y|skew-x|skew-y|duration|delay|opacity|leading|tracking|columns|col-span|row-span|col-start|col-end|row-start|row-end)-(?:\d+(?:\.\d+)?|px|auto|full|screen|svh|dvh|lvh|min|max|fit|none|\d+\/\d+)|order-(?:\d+|first|last|none)|(?:flex|inline-flex|grid|inline-grid|block|inline-block|inline|hidden|contents|relative|absolute|fixed|sticky|static|truncate|underline|no-underline|uppercase|lowercase|capitalize|sr-only|not-sr-only|isolate|visible|invisible|collapse|grow|shrink)(?:-(?:0|1|row|col|wrap|nowrap|none|auto|initial))?|(?:items|justify|content|self|place-items|place-content|place-self)-(?:start|end|center|between|around|evenly|stretch|baseline|auto)|overflow(?:-[xy])?-(?:auto|hidden|clip|visible|scroll)|whitespace-(?:normal|nowrap|pre|pre-line|pre-wrap|break-spaces)|text-(?:xs|sm|base|lg|xl|[2-9]xl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|transparent|current|black|white|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})|font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black|sans|serif|mono)|(?:bg|border|ring|outline|from|via|to|fill|stroke)-(?:transparent|current|black|white|none|solid|dashed|dotted|double|hidden|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/\d+)?)|border(?:-[trblxy])?(?:-\d+)?|rounded(?:-[trblse]{1,2})?(?:-(?:none|sm|md|lg|xl|2xl|3xl|full))?|shadow(?:-(?:sm|md|lg|xl|2xl|inner|none))?|transition(?:-(?:none|all|colors|opacity|shadow|transform))?|cursor-(?:auto|default|pointer|wait|text|move|help|not-allowed|none|grab|grabbing)|pointer-events-(?:none|auto)|select-(?:none|text|all|auto))$/i;

export function isEphemeralId(id) {
  if (typeof id !== 'string') return true;
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 96) return true;
  return EPHEMERAL_ID_PATTERNS.some(re => re.test(trimmed));
}

export function isDynamicOrAtomicClass(className) {
  if (typeof className !== 'string') return true;
  const trimmed = className.trim();
  if (!trimmed) return true;
  if (STYLEX_ATOMIC_RE.test(trimmed)) return true;
  if (CSS_IN_JS_HASH_RE.test(trimmed)) return true;
  if (CSS_MODULES_TRIPLE_RE.test(trimmed)) return true;
  if (CSS_MODULES_HASH_SUFFIX_RE.test(trimmed)) {
    const suffix = trimmed.split('_').at(-1) ?? '';
    if (/[0-9]/.test(suffix) && /[a-zA-Z]/.test(suffix)) return true;
  }
  if (TAILWIND_ARBITRARY_RE.test(trimmed)) return true;
  if (TAILWIND_VARIANT_PREFIX_RE.test(trimmed)) return true;
  if (TAILWIND_UTILITY_RE.test(trimmed)) return true;
  return false;
}

/**
 * 将类名拆分为稳定的语义类（用于主选择器）与关键样式类副线索（用于辅助定位与样式归因）。
 */
export function classifyClasses(classList, { maxSemantic = 4, maxUtilityHints = 6 } = {}) {
  const semanticClasses = [];
  const utilityHints = [];
  if (!classList) return { semanticClasses, utilityHints };
  const seenSemantic = new Set();
  const seenUtility = new Set();
  for (const raw of classList) {
    if (typeof raw !== 'string') continue;
    const name = raw.trim();
    if (!name || name.length > 64) continue;
    if (isDynamicOrAtomicClass(name)) {
      if (utilityHints.length < maxUtilityHints && !seenUtility.has(name)) {
        seenUtility.add(name);
        utilityHints.push(name);
      }
    } else if (semanticClasses.length < maxSemantic && !seenSemantic.has(name)) {
      seenSemantic.add(name);
      semanticClasses.push(name);
    }
  }
  return { semanticClasses, utilityHints };
}

// --- 脱敏与路径归一化 ---

const SENSITIVE_KEY_EXACT_SET = new Set(CORE_SENSITIVE_KEY_EXACT);
const HOST_ABS_PATH_PREFIX_RE = /^(?:file:\/\/\/?|webpack-internal:\/\/\/|webpack:\/\/[^/]*\/|vite:\/\/\/|\/@fs\/)?(?:(?:\/(?:Users|home|srv|var|tmp|private|etc|opt|root|Volumes)\/[^/\s"'`<>)]+(?:\/[^/\s"'`<>)]+)*)|(?:[A-Za-z]:\\[^\s"'`<>)]+))/;
const HOST_ABS_PATH_GLOBAL_RE = /(?:\/(?:Users|home|srv|var|tmp|private|etc|opt|root|Volumes)\/[^\s"'`<>)]+|[A-Za-z]:\\[^\s"'`<>)]+)/g;

function isSensitiveParamKey(key) {
  const normalized = String(key ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!normalized) return false;
  return SENSITIVE_KEY_EXACT_SET.has(normalized) || CORE_SENSITIVE_KEY_SUFFIX_RE.test(normalized);
}

function redactParamValue(value) {
  if (typeof value !== 'string') return '';
  if (CORE_JWT_RE.test(value) || CORE_KNOWN_TOKEN_RE.test(value) || CORE_URL_USERINFO_RE.test(value)) {
    return '[REDACTED]';
  }
  return value;
}

/**
 * 对路由中的敏感查询参数与凭据值进行脱敏，保持路径与业务路由参数不变。
 */
export function sanitizeAnchorRoute(rawRoute) {
  if (typeof rawRoute !== 'string') return '/';
  let trimmed = rawRoute.trim();
  if (!trimmed) return '/';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      trimmed = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return '/';
    }
  }
  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  let hash = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';
  const queryIdx = beforeHash.indexOf('?');
  const pathname = (queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash) || '/';
  const rawQuery = queryIdx >= 0 ? beforeHash.slice(queryIdx + 1) : '';

  const redactQueryString = qs => {
    if (!qs) return '';
    return qs
      .split('&')
      .map(part => {
        if (!part) return '';
        const eq = part.indexOf('=');
        const rawKey = eq >= 0 ? part.slice(0, eq) : part;
        const rawVal = eq >= 0 ? part.slice(eq + 1) : '';
        let decodedKey = rawKey;
        let decodedVal = rawVal;
        try { decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' ')); } catch { /* keep raw */ }
        try { decodedVal = decodeURIComponent(rawVal.replace(/\+/g, ' ')); } catch { /* keep raw */ }
        if (isSensitiveParamKey(decodedKey)) {
          return `${rawKey}=[REDACTED]`;
        }
        const safeVal = redactParamValue(decodedVal);
        if (safeVal === '[REDACTED]') return `${rawKey}=[REDACTED]`;
        return part;
      })
      .filter(Boolean)
      .join('&');
  };

  const safeQuery = redactQueryString(rawQuery);
  if (hash.includes('?')) {
    const hq = hash.indexOf('?');
    const hashPath = hash.slice(0, hq);
    const hashQuery = redactQueryString(hash.slice(hq + 1));
    hash = hashQuery ? `${hashPath}?${hashQuery}` : hashPath;
  } else if (CORE_JWT_RE.test(hash) || CORE_KNOWN_TOKEN_RE.test(hash)) {
    hash = '#[REDACTED]';
  }
  return `${pathname}${safeQuery ? `?${safeQuery}` : ''}${hash}`;
}

/**
 * 将框架提取的文件路径清洗为相对源码路径，严禁泄露本机绝对路径或内网域名。
 */
export function sanitizeRelativeSourceFile(rawFile) {
  if (typeof rawFile !== 'string') return null;
  let cleaned = rawFile.trim().replace(/\\/g, '/');
  if (!cleaned) return null;
  // Strip query string and line/col suffixes if embedded
  cleaned = cleaned.replace(/[?#].*$/, '');
  // Strip webpack / vite / http origins (keep leading slash for absolute file URIs)
  cleaned = cleaned.replace(/^(?:https?:\/\/[^/]+|webpack-internal:\/\/\/|webpack:\/\/[^/]*\/|vite:\/\/\/|file:\/\/)/i, '');
  cleaned = cleaned.replace(/^\/@fs\//i, '/');
  cleaned = cleaned.replace(/^\.\/+/, '');

  // If absolute host path remains, trim to known project source anchor segments
  if (
    /^(?:\/|[A-Za-z]:\/)/.test(cleaned)
    || /^(?:Users|home|srv|var|tmp|private|etc|opt|root|Volumes)\//.test(cleaned)
    || HOST_ABS_PATH_PREFIX_RE.test(cleaned)
  ) {
    const marker = /(?:^|\/)((?:packages|apps)\/[^/]+\/src\/.+)$/.exec(cleaned)
      ?? /(?:^|\/)(src\/.+)$/i.exec(cleaned)
      ?? /(?:^|\/)((?:packages|apps|pages|views|components|modules|client|web|frontend|lib)\/.+)$/i.exec(cleaned);
    if (marker) {
      cleaned = marker[1];
    } else {
      const parts = cleaned.split('/').filter(Boolean);
      if (parts.length >= 2) {
        cleaned = parts.slice(-2).join('/');
      } else {
        return null;
      }
    }
  }
  cleaned = cleaned.replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('..') || cleaned.length > 200) return null;
  return cleaned;
}

export function sanitizeSourceHint(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const framework = raw.framework === 'react' || raw.framework === 'vue' ? raw.framework : null;
  const components = Array.isArray(raw.components)
    ? raw.components
      .filter(name => typeof name === 'string')
      .map(name => name.replace(/[\x00-\x1f\x7f<>]/g, '').trim().slice(0, 64))
      .filter(Boolean)
      .slice(0, MAX_SOURCE_COMPONENTS)
    : [];
  const file = sanitizeRelativeSourceFile(raw.file ?? raw.fileName ?? null);
  const line = Number.isInteger(raw.line ?? raw.lineNumber) && (raw.line ?? raw.lineNumber) > 0
    ? (raw.line ?? raw.lineNumber)
    : null;
  const column = Number.isInteger(raw.column ?? raw.columnNumber) && (raw.column ?? raw.columnNumber) > 0
    ? (raw.column ?? raw.columnNumber)
    : null;
  if (!framework && !components.length && !file) return null;
  return { framework, components, file, line, column };
}

/**
 * 解析历史 `miyoo-frame:["iframeSelector","innerSelector"]` 拼接选择器为结构化嵌套链。
 */
export function parseLegacyNestedSelector(selector) {
  if (typeof selector !== 'string') return { frames: [], selector: null };
  const trimmed = selector.trim();
  if (!trimmed) return { frames: [], selector: null };
  const frames = [];
  let current = trimmed;
  let guard = 0;
  while (current.startsWith('miyoo-frame:') && guard < MAX_ANCHOR_FRAMES) {
    guard += 1;
    try {
      const parsed = JSON.parse(current.slice('miyoo-frame:'.length));
      if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
        frames.push({ selector: parsed[0].trim(), route: '/' });
        current = parsed[1].trim();
        continue;
      }
    } catch { /* fallback to literal */ }
    break;
  }
  return { frames, selector: current || null };
}

// --- 纯 JS 确定性哈希（零 Node 依赖，前后端/桥端一致） ---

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

function normalizeLocator(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const css = typeof raw.css === 'string' && raw.css.trim()
    ? raw.css.trim().slice(0, 512)
    : (typeof raw.selector === 'string' && raw.selector.trim() ? raw.selector.trim().slice(0, 512) : null);
  const tag = typeof raw.tag === 'string' && raw.tag.trim() ? raw.tag.trim().toUpperCase().slice(0, 32) : null;
  const text = normalizeTextForHash(raw.text ?? '');
  if (!css && !tag && !text) return null;
  return {
    css: css ?? '',
    tag: tag ?? '',
    text,
    ...(typeof raw.testId === 'string' && raw.testId.trim() ? { testId: raw.testId.trim().slice(0, 128) } : {}),
    ...(typeof raw.role === 'string' && raw.role.trim() ? { role: raw.role.trim().slice(0, 48) } : {}),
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

const VALID_TRAIL_KINDS = new Set(['click', 'disclosure', 'tab', 'accordion', 'popover', 'navigate']);

function normalizeTrail(rawTrail, trustDomain) {
  if (!Array.isArray(rawTrail)) return [];
  const out = [];
  for (const step of rawTrail) {
    if (!step || typeof step !== 'object') continue;
    const kind = VALID_TRAIL_KINDS.has(step.kind)
      ? step.kind
      : (step.overlay ? 'disclosure' : 'click');
    const target = normalizeLocator(step.target);
    const overlay = normalizeLocator(step.overlay);
    if (!target && kind !== 'navigate') continue;
    const route = sanitizeAnchorRoute(step.route ?? '/');
    const replayable = trustDomain === 'public'
      ? false
      : (step.replayable !== false && kind !== 'navigate');
    out.push({
      kind,
      route,
      target,
      ...(overlay ? { overlay } : {}),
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

/**
 * 计算确定性规范 `anchorId`：保证针对同一元素的 comment / style / prompt 算出完全一致的 `anchorId`。
 */
export function computeCanonicalAnchorId(input, fallbackContext = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const nestedAnchor = src.anchor && typeof src.anchor === 'object' ? src.anchor : (src['x-anchor'] && typeof src['x-anchor'] === 'object' ? src['x-anchor'] : src);

  const boardId = String(
    nestedAnchor.topology?.boardId
    ?? src.topology?.boardId
    ?? src.sceneId
    ?? src.scene
    ?? fallbackContext.boardId
    ?? fallbackContext.sceneId
    ?? '',
  ).trim();

  const route = sanitizeAnchorRoute(
    nestedAnchor.topology?.route
    ?? nestedAnchor.route
    ?? src.route
    ?? fallbackContext.route
    ?? '/',
  );

  const rawSelector = nestedAnchor.element?.selector
    ?? nestedAnchor.target?.css
    ?? src.selector
    ?? fallbackContext.selector
    ?? null;
  const parsedLegacy = parseLegacyNestedSelector(rawSelector);
  const frames = normalizeFrames(nestedAnchor.topology?.frames ?? nestedAnchor.frames, parsedLegacy.frames);
  const framesKey = frames.map(f => normalizeSelectorForHash(f.selector)).join('>>');

  const testId = String(nestedAnchor.element?.testId ?? nestedAnchor.target?.testId ?? src.testId ?? '').trim();
  const selector = normalizeSelectorForHash(parsedLegacy.selector ?? '');
  const tag = String(nestedAnchor.element?.tag ?? nestedAnchor.target?.tag ?? src.tag ?? '').trim().toLowerCase();
  const text = normalizeTextForHash(
    nestedAnchor.element?.ariaLabel
    ?? nestedAnchor.element?.text
    ?? nestedAnchor.target?.text
    ?? src.elementText
    ?? '',
  );

  // 优先 testId，否则使用净化选择器 + tag；若无选择器（仅坐标锚点），优先自由画布世界坐标，再回退归一化坐标
  let elementKey;
  if (testId) {
    elementKey = `testid:${testId}`;
  } else if (selector) {
    elementKey = `sel:${selector}|tag:${tag}`;
  } else if (tag || text) {
    elementKey = `txt:${tag}:${text}`;
  } else {
    const rawPt = nestedAnchor.element?.point
      ?? (Number.isFinite(nestedAnchor.x) && Number.isFinite(nestedAnchor.y) ? { x: nestedAnchor.x, y: nestedAnchor.y } : null)
      ?? src.point;
    const explicitWorldPt = normalizeWorldPoint(
      nestedAnchor.worldPoint
      ?? nestedAnchor.element?.worldPoint
      ?? src.worldPoint
      ?? fallbackContext.worldPoint,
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
 * 惰性升版器：将 v1 标注/修改单锚点或残缺对象无损归一化为 `ElementAnchorV2`，
 * 同时保留 v1 兼容字段（`route`, `target`, `x`, `y`, `frames`, `scroll`, `trail`, `overlay`）。
 */
export function normalizeElementAnchor(raw, fallbackContext = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const trustDomain = (
    input['x-trust-domain'] === 'public'
    || fallbackContext.trustDomain === 'public'
    || fallbackContext['x-trust-domain'] === 'public'
  ) ? 'public' : 'local';

  const rawSelector = input.element?.selector
    ?? input.target?.css
    ?? input.selector
    ?? fallbackContext.selector
    ?? null;
  const parsedLegacy = parseLegacyNestedSelector(rawSelector);

  const route = sanitizeAnchorRoute(
    input.topology?.route ?? input.route ?? fallbackContext.route ?? '/',
  );
  const entryRoute = input.topology?.entryRoute != null
    ? sanitizeAnchorRoute(input.topology.entryRoute)
    : (fallbackContext.entryRoute != null ? sanitizeAnchorRoute(fallbackContext.entryRoute) : route);
  const boardId = (typeof (input.topology?.boardId ?? input.boardId ?? fallbackContext.boardId ?? fallbackContext.sceneId ?? fallbackContext.scene) === 'string')
    ? String(input.topology?.boardId ?? input.boardId ?? fallbackContext.boardId ?? fallbackContext.sceneId ?? fallbackContext.scene).trim() || null
    : null;
  const serviceId = (typeof (input.topology?.serviceId ?? input.serviceId ?? fallbackContext.serviceId) === 'string')
    ? String(input.topology?.serviceId ?? input.serviceId ?? fallbackContext.serviceId).trim() || null
    : null;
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

  const tag = (typeof (input.element?.tag ?? input.target?.tag ?? input.tag ?? fallbackContext.tag) === 'string')
    ? String(input.element?.tag ?? input.target?.tag ?? input.tag ?? fallbackContext.tag).trim().toUpperCase().slice(0, 32) || null
    : null;
  const text = normalizeTextForHash(
    input.element?.text ?? input.target?.text ?? input.elementText ?? fallbackContext.elementText ?? '',
  );
  const testId = typeof (input.element?.testId ?? input.target?.testId ?? input.testId) === 'string'
    ? String(input.element?.testId ?? input.target?.testId ?? input.testId).trim().slice(0, 128) || null
    : null;
  const ariaLabel = typeof input.element?.ariaLabel === 'string'
    ? input.element.ariaLabel.trim().slice(0, 160) || null
    : null;
  const role = typeof input.element?.role === 'string'
    ? input.element.role.trim().slice(0, 48) || null
    : null;
  const rawPointCandidate = input.element?.point
    ?? (Number.isFinite(input.x) && Number.isFinite(input.y) ? { x: input.x, y: input.y } : null)
    ?? input.point
    ?? fallbackContext.point;
  const explicitWorldPoint = normalizeWorldPoint(
    input.worldPoint
    ?? input.element?.worldPoint
    ?? fallbackContext.worldPoint,
  );
  // 向后兼容旧数据：若未提供独立 worldPoint 且旧 point 超出 [0,1]，按世界坐标读取而不 clamp 污染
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
  const cropRef = normalizeCropRef(input.cropRef);

  const target = cleanSelector || tag || text
    ? { css: cleanSelector ?? '', tag: tag ?? '', text }
    : null;

  const normalized = {
    version: ELEMENT_ANCHOR_VERSION,
    anchorId: '',
    topology: {
      boardId,
      serviceId,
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
      semanticClasses: classified.semanticClasses,
      utilityHints: classified.utilityHints,
      ...(Number.isInteger(input.element?.nthOfType) && input.element.nthOfType > 0 ? { nthOfType: input.element.nthOfType } : {}),
      point,
      ...(worldPoint ? { worldPoint } : {}),
      ...(bbox ? { bbox } : {}),
    },
    ...(worldPoint ? { worldPoint } : {}),
    sourceHint,
    cropRef,
    // v1 兼容字段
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

// --- 公网安全脱敏与信任域强制 ---

const PUBLIC_STRIPPED_KEYS = new Set([
  'sourceHint',
  'sourceHints',
  'stack',
  'errorStack',
  'componentStack',
  '_debugStack',
  '_debugSource',
]);

function scrubHostPathsInString(value, knownDirs = []) {
  if (typeof value !== 'string' || !value) return value;
  let out = value;
  for (const dir of knownDirs) {
    if (typeof dir === 'string' && dir) {
      out = out.split(dir).join('[project]');
    }
  }
  return out.replace(HOST_ABS_PATH_GLOBAL_RE, '[path]');
}

/**
 * 公网评审出站递归剥离：`sourceHint`、错误堆栈与内部本机目录。
 */
export function stripPublicAnchorFields(value, { knownDirs = [] } = {}) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubHostPathsInString(value, knownDirs);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map(item => stripPublicAnchorFields(item, { knownDirs }));
  }
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (PUBLIC_STRIPPED_KEYS.has(key)) continue;
    out[key] = stripPublicAnchorFields(val, { knownDirs });
  }
  return out;
}

function disableTrailReplay(anchor) {
  if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) return anchor;
  const cleaned = stripPublicAnchorFields(anchor);
  if (Array.isArray(cleaned.trail)) {
    cleaned.trail = cleaned.trail.map(step => (
      step && typeof step === 'object' ? { ...step, replayable: false } : step
    ));
  }
  cleaned['x-trust-domain'] = 'public';
  return cleaned;
}

/**
 * 对公网写入/同步的标注强制标记 `'x-trust-domain': 'public'`、剥离 `sourceHint` 并物理禁用 `trail[].replayable`。
 */
export function forcePublicAnnotationTrust(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const next = { ...item, 'x-trust-domain': 'public' };
  if (Object.hasOwn(next, 'x-anchor') && next['x-anchor'] && typeof next['x-anchor'] === 'object') {
    next['x-anchor'] = disableTrailReplay(next['x-anchor']);
  }
  if (Object.hasOwn(next, 'anchor') && next.anchor && typeof next.anchor === 'object') {
    next.anchor = disableTrailReplay(next.anchor);
  }
  if (Object.hasOwn(next, 'sourceHint')) {
    delete next.sourceHint;
  }
  return next;
}
