/**
 * 元素锚点与跨端控件树共享的选择器净化、源码定位清洗、原生定位器归一化及公网脱敏模块。
 * 纯 ESM、零 Node/DOM 依赖。
 */
import { isForbiddenPrototypeKey } from './container.mjs';
import {
  CORE_JWT_RE,
  CORE_KNOWN_TOKEN_RE,
  CORE_SENSITIVE_KEY_EXACT,
  CORE_SENSITIVE_KEY_SUFFIX_RE,
  CORE_URL_USERINFO_RE,
} from './redaction.mjs';

export const MAX_ANCHOR_FRAMES = 8;
export const MAX_SOURCE_COMPONENTS = 8;
export const SUPPORTED_SOURCE_REF_EXTENSIONS = Object.freeze([
  '.tsx', '.jsx', '.vue', '.wxml', '.wxss', '.swift', '.kt', '.ets',
  '.ts', '.js', '.mjs', '.css', '.scss', '.less', '.html',
]);

const EPHEMERAL_ID_PATTERNS = [
  /^:r[a-z0-9]+:$/i,
  /^_r_[a-z0-9]+_$/i,
  /^«r[a-z0-9]+»$/i,
  /^radix-(?:«|:)?[a-z0-9_-]+(?:»|:)?$/i,
  /^headlessui-[a-z0-9-]+$/i,
  /^mui-[a-z0-9_-]*\d+$/i,
  /^:R[a-z0-9]+:$/i,
  /^react-aria\d*-[a-z0-9-]+$/i,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{16,}$/i,
  /^\d+$/,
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

const SENSITIVE_KEY_EXACT_SET = new Set(CORE_SENSITIVE_KEY_EXACT);
const HOST_ABS_PATH_PREFIX_RE = /^(?:file:\/\/\/?|webpack-internal:\/\/\/|webpack:\/\/[^/]*\/|vite:\/\/\/|\/@fs\/)?(?:(?:\/(?:Users|home|srv|var|tmp|private|etc|opt|root|Volumes)\/[^/\s"'`<>)]+(?:\/[^/\s"'`<>)]+)*)|(?:[A-Za-z]:\\[^\s"'`<>)]+))/;
const HOST_ABS_PATH_GLOBAL_RE = /(?:\/(?:Users|home|srv|var|tmp|private|etc|opt|root|Volumes)\/[^\s"'`<>)]+|[A-Za-z]:\\[^\s"'`<>)]+)/g;

export function isSensitiveParamKey(key) {
  const normalized = String(key ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!normalized) return false;
  return SENSITIVE_KEY_EXACT_SET.has(normalized) || CORE_SENSITIVE_KEY_SUFFIX_RE.test(normalized);
}

export function redactSensitiveText(value) {
  if (typeof value !== 'string') return '';
  if (CORE_JWT_RE.test(value) || CORE_KNOWN_TOKEN_RE.test(value) || CORE_URL_USERINFO_RE.test(value)) {
    return '[REDACTED]';
  }
  return value;
}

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
        if (isSensitiveParamKey(decodedKey)) return `${rawKey}=[REDACTED]`;
        const safeVal = redactSensitiveText(decodedVal);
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
 * 将跨端提取的文件路径（`.tsx/.jsx/.vue/.wxml/.wxss/.swift/.kt/.ets` 等）清洗为相对源码路径，
 * 严禁泄露本机绝对路径或内网域名。
 */
export function sanitizeRelativeSourceFile(rawFile) {
  if (typeof rawFile !== 'string') return null;
  let cleaned = rawFile.trim().replace(/\\/g, '/');
  if (!cleaned) return null;
  cleaned = cleaned.replace(/[?#].*$/, '');
  cleaned = cleaned.replace(/^(?:https?:\/\/[^/]+|webpack-internal:\/\/\/|webpack:\/\/[^/]*\/|vite:\/\/\/|file:\/\/)/i, '');
  cleaned = cleaned.replace(/^\/@fs\//i, '/');
  cleaned = cleaned.replace(/^\.\/+/, '');

  if (
    /^(?:\/|[A-Za-z]:\/)/.test(cleaned)
    || /^(?:Users|home|srv|var|tmp|private|etc|opt|root|Volumes)\//.test(cleaned)
    || HOST_ABS_PATH_PREFIX_RE.test(cleaned)
  ) {
    const marker = /(?:^|\/)((?:packages|apps)\/[^/]+\/src\/.+)$/.exec(cleaned)
      ?? /(?:^|\/)((?:entry|app)\/src\/(?:main|ohosTest|test|androidTest)\/.+)$/i.exec(cleaned)
      ?? /(?:^|\/)(src\/.+)$/i.exec(cleaned)
      ?? /(?:^|\/)((?:packages|apps|pages|views|components|modules|client|web|frontend|lib|miniprogram|subpackages|sources|features|ets)\/.+)$/i.exec(cleaned);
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
  const validFw = new Set(['react', 'vue', 'miniapp', 'swiftui', 'uikit', 'compose', 'android-view', 'arkui']);
  const framework = typeof raw.framework === 'string' && validFw.has(raw.framework) ? raw.framework : null;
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
 * 归一化跨端源码定位引用 `sourceRef: { file, line, column, component }`
 * （支持 `.tsx/.jsx/.vue/.wxml/.wxss/.swift/.kt/.ets` 等多端源码）。
 */
export function sanitizeSourceRef(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const file = sanitizeRelativeSourceFile(raw.file ?? raw.fileName ?? null);
  const line = Number.isInteger(raw.line ?? raw.lineNumber) && (raw.line ?? raw.lineNumber) > 0
    ? (raw.line ?? raw.lineNumber)
    : null;
  const column = Number.isInteger(raw.column ?? raw.columnNumber) && (raw.column ?? raw.columnNumber) > 0
    ? (raw.column ?? raw.columnNumber)
    : null;
  const componentRaw = typeof raw.component === 'string'
    ? raw.component
    : (Array.isArray(raw.components) && typeof raw.components.at(-1) === 'string' ? raw.components.at(-1) : '');
  const component = componentRaw.replace(/[\x00-\x1f\x7f<>]/g, '').trim().slice(0, 96) || null;
  if (!file && !component) return null;
  return { file, line, column, component };
}

/**
 * 归一化跨端原生控件定位描述符（iOS / Android / HarmonyOS / 小程序 WXML）。
 */
export function normalizeNativeLocator(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  const strFields = [
    ['platform', 24],
    ['className', 128],
    ['type', 128],
    ['accessibilityId', 128],
    ['resourceId', 160],
    ['testId', 128],
    ['selector', 512],
    ['xpath', 512],
    ['path', 512],
    ['predicate', 512],
    ['hierarchy', 512],
    ['text', 120],
  ];
  for (const [key, maxLen] of strFields) {
    if (typeof raw[key] === 'string' && raw[key].trim()) {
      out[key] = raw[key].trim().slice(0, maxLen);
    }
  }
  if (Number.isInteger(raw.index) && raw.index >= 0) {
    out.index = raw.index;
  }
  if (raw.attributes && typeof raw.attributes === 'object' && !Array.isArray(raw.attributes)) {
    const attrs = {};
    let count = 0;
    for (const [k, v] of Object.entries(raw.attributes)) {
      if (count >= 16) break;
      if (!k || isForbiddenPrototypeKey(k) || isSensitiveParamKey(k)) continue;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        attrs[k.slice(0, 64)] = redactSensitiveText(String(v).slice(0, 160));
        count += 1;
      }
    }
    if (count > 0) out.attributes = attrs;
  }
  return Object.keys(out).length > 0 ? out : null;
}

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

const PUBLIC_STRIPPED_KEYS = new Set([
  'sourceHint',
  'sourceHints',
  'sourceRef',
  'sourceRefs',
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
 * 公网评审出站递归剥离：`sourceHint`、`sourceRef`、错误堆栈与内部本机目录。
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
 * 对公网写入/同步的标注强制标记 `'x-trust-domain': 'public'`、剥离 `sourceHint` / `sourceRef` 并物理禁用 `trail[].replayable`。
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
  delete next.sourceHint;
  delete next.sourceRef;
  return next;
}
