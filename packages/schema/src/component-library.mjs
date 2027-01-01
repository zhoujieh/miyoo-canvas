// @ts-check
import {
  hasHostAbsolutePath,
  isPublicHttpsUrl,
  sanitizePreviewImageUrl,
  sanitizeRelativePath,
  sanitizeSafeUrl,
} from './component-library-sanitize.mjs';

export {
  collectAllowedFrameOrigins,
  extractSafeFrameOrigin,
  formatComponentAgentPrompt,
  hasHostAbsolutePath,
  isPrivateOrLoopbackHost,
  isPublicHttpsUrl,
  sanitizePreviewImageUrl,
  sanitizeRelativePath,
  sanitizeSafeUrl,
} from './component-library-sanitize.mjs';

export const COMPONENT_LIBRARY_SCHEMA_VERSION = 1;
export const COMPONENT_LIBRARY_FILENAME = 'component-library.json';
export const COMPONENT_LIBRARY_LOCAL_FILENAME = 'component-library.local.json';
export const COMPONENT_LIBRARY_SCHEMA_UNSUPPORTED_CODE = 'SCHEMA_VERSION_UNSUPPORTED';

/**
 * 判断组件库文档的 schemaVersion 是否高于当前客户端支持版本。
 * @param {unknown} raw
 * @param {number} [maxSupported]
 * @returns {boolean}
 */
export function isUnsupportedComponentLibrarySchemaVersion(raw, maxSupported = COMPONENT_LIBRARY_SCHEMA_VERSION) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const ver = /** @type {{ schemaVersion?: unknown }} */ (raw).schemaVersion;
  return typeof ver === 'number' && Number.isFinite(ver) && ver > maxSupported;
}

export const COMPONENT_RULE_SEVERITIES = Object.freeze(['error', 'warn']);
export const COMPONENT_PROMPT_MODES = Object.freeze(['summary', 'select', 'fix']);
export const COMPONENT_STAGE_VIEWPORTS = Object.freeze(['auto', 'mobile']);
export const COMPONENT_STAGE_THEMES = Object.freeze(['light', 'dark']);

export const COMPONENT_LIBRARY_LIMITS = Object.freeze({
  maxCategories: 32,
  maxComponents: 400,
  maxProps: 60,
  maxWhenItems: 12,
  maxPreviewDemos: 12,
  maxPreviewImages: 12,
  maxRules: 20,
  maxMatchHintItems: 24,
  maxUsageExample: 4000,
  maxUsageNotes: 4000,
});

const CTRL_SINGLE_LINE_RE = /[\u0000-\u001f\u007f]+/g;
const CTRL_MULTI_LINE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g;
const FORBIDDEN_SOURCE_KEYS = new Set(['repoPath', 'localPreviewBaseUrl', 'localPath', 'manifestPathOverride']);
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** @param {unknown} value @returns {value is Record<string, any>} */
const isPlainObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

/** @param {unknown} raw @param {number} maxLength @param {{ multiline?: boolean }} [options] */
function cleanText(raw, maxLength, { multiline = false } = {}) {
  if (typeof raw !== 'string') return '';
  const stripped = raw.replace(multiline ? CTRL_MULTI_LINE_RE : CTRL_SINGLE_LINE_RE, multiline ? '' : ' ').trim();
  return stripped.length <= maxLength ? stripped : stripped.slice(0, maxLength);
}

/** @param {unknown} raw @param {number} maxLength @param {{ multiline?: boolean }} [options] */
const cleanOptionalText = (raw, maxLength, options) => cleanText(raw, maxLength, options) || undefined;

/** @param {unknown} raw @param {string} fallback */
function cleanId(raw, fallback) {
  return cleanText(raw, 80).toLowerCase().replace(/[^a-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '') || fallback;
}

/** @template T @param {unknown} raw @param {T} fallback @returns {string | T} */
function cleanIsoDate(raw, fallback) {
  if (typeof raw === 'string' && raw.trim()) {
    const time = Date.parse(raw.trim());
    if (Number.isFinite(time)) return new Date(time).toISOString();
  }
  return fallback;
}

/** @param {unknown} raw @param {number} maxItems @param {number} maxItemLength */
function cleanStringList(raw, maxItems, maxItemLength) {
  if (!Array.isArray(raw)) return [];
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (out.length >= maxItems) break;
    const text = cleanText(item, maxItemLength);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/** @param {any[]} items */
function dedupeByIdLastWins(items) {
  /** @type {Map<string, any>} */
  const byId = new Map();
  for (const item of items) {
    if (item?.id) byId.set(item.id, item);
  }
  return [...byId.values()];
}

export function createEmptyComponentLibrary() {
  return {
    schemaVersion: COMPONENT_LIBRARY_SCHEMA_VERSION,
    revision: 0,
    source: { name: '', version: '', standard: '', updatedAt: /** @type {string | null} */ (null) },
    categories: /** @type {any[]} */ ([]),
    components: /** @type {any[]} */ ([]),
  };
}

/** @param {any} raw @param {number} index @param {string[]} errors */
function normalizeCategory(raw, index, errors) {
  if (!isPlainObject(raw)) return errors.push(`categories[${index}] 必须是对象`), null;
  const id = cleanId(raw.id, '');
  const label = cleanText(raw.label, 80);
  if (!id) errors.push(`categories[${index}].id 不能为空`);
  if (!label) errors.push(`categories[${index}].label 不能为空`);
  if (!id || !label) return null;
  /** @type {Record<string, any>} */
  const out = { id, label };
  const description = cleanOptionalText(raw.description, 240, { multiline: true });
  if (description) out.description = description;
  if (typeof raw.order === 'number' && Number.isFinite(raw.order)) out.order = Math.round(raw.order);
  return out;
}

/** @param {any} raw @param {number} index @param {string} compId @param {string[]} errors */
function normalizeProp(raw, index, compId, errors) {
  if (!isPlainObject(raw)) return errors.push(`components[${compId}].props[${index}] 必须是对象`), null;
  const name = cleanText(raw.name, 80);
  if (!name) return errors.push(`components[${compId}].props[${index}].name 不能为空`), null;
  /** @type {Record<string, any>} */
  const out = { name };
  const type = cleanOptionalText(raw.type, 160);
  if (type) out.type = type;
  if (typeof raw.required === 'boolean') out.required = raw.required;
  const defaultValue = cleanOptionalText(raw.defaultValue, 160);
  if (defaultValue) out.defaultValue = defaultValue;
  const description = cleanOptionalText(raw.description, 400, { multiline: true });
  if (description) out.description = description;
  return out;
}

/** @param {any} raw @param {number} index @param {string} compId @param {string[]} errors */
function normalizeRule(raw, index, compId, errors) {
  if (!isPlainObject(raw)) return errors.push(`components[${compId}].rules[${index}] 必须是对象`), null;
  const summary = cleanText(raw.summary, 300);
  if (!summary) return errors.push(`components[${compId}].rules[${index}].summary 不能为空`), null;
  return { id: cleanId(raw.id, `rule-${index + 1}`), severity: raw.severity === 'error' ? 'error' : 'warn', summary };
}

/** @param {any} raw @param {string} compId @param {string[]} errors */
function normalizeMatchHints(raw, compId, errors) {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) return errors.push(`components[${compId}].matchHints 必须是对象`), undefined;
  const max = COMPONENT_LIBRARY_LIMITS.maxMatchHintItems;
  const legacyNames = cleanStringList(raw.legacyNames, max, 80);
  const keywords = cleanStringList(raw.keywords, max, 60);
  const slots = cleanStringList(raw.slots, max, 60);
  if (!legacyNames.length && !keywords.length && !slots.length) return undefined;
  return {
    ...(legacyNames.length ? { legacyNames } : {}),
    ...(keywords.length ? { keywords } : {}),
    ...(slots.length ? { slots } : {}),
  };
}

/** @param {any} raw @param {string} compId @param {string[]} errors @param {boolean} strict */
function normalizePreviewDemos(raw, compId, errors, strict) {
  if (!Array.isArray(raw)) return [];
  /** @type {Array<{ url: string, label?: string }>} */
  const out = [];
  const seen = new Set();
  for (const [idx, item] of raw.slice(0, COMPONENT_LIBRARY_LIMITS.maxPreviewDemos).entries()) {
    if (!isPlainObject(item)) {
      if (strict) errors.push(`components[${compId}].previewDemos[${idx}] 必须是对象`);
      continue;
    }
    const url = sanitizeSafeUrl(item.url);
    if (!url) {
      if (strict) errors.push(`components[${compId}].previewDemos[${idx}].url 仅支持有效的 http/https 链接`);
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    const label = cleanOptionalText(item.label, 80);
    out.push(label ? { url, label } : { url });
  }
  return out;
}

/** @param {any} raw @param {string} compId @param {string[]} errors @param {boolean} strict */
function normalizePreviewImages(raw, compId, errors, strict) {
  if (!Array.isArray(raw)) return [];
  /** @type {Array<{ url: string, label?: string }>} */
  const out = [];
  for (const [idx, item] of raw.slice(0, COMPONENT_LIBRARY_LIMITS.maxPreviewImages).entries()) {
    if (!isPlainObject(item)) {
      if (strict) errors.push(`components[${compId}].previewImages[${idx}] 必须是对象`);
      continue;
    }
    const url = sanitizePreviewImageUrl(item.url);
    if (!url) {
      if (strict) errors.push(`components[${compId}].previewImages[${idx}].url 协议不安全或路径非法`);
      continue;
    }
    const label = cleanOptionalText(item.label, 80);
    out.push(label ? { url, label } : { url });
  }
  return out;
}

/**
 * @param {any} raw
 * @param {number} index
 * @param {string[]} errors
 * @param {{ strict: boolean, now: () => string }} ctx
 */
function normalizeComponent(raw, index, errors, { strict, now }) {
  if (!isPlainObject(raw)) return errors.push(`components[${index}] 必须是对象`), null;
  const id = cleanId(raw.id, '');
  const name = cleanText(raw.name, 120);
  const category = cleanId(raw.category, '');
  const summary = cleanText(raw.summary, 300);
  if (!id) errors.push(`components[${index}].id 不能为空`);
  if (!name) errors.push(`components[${index}].name 不能为空`);
  if (!category) errors.push(`components[${index}].category 不能为空`);
  if (!summary) errors.push(`components[${index}].summary 不能为空`);
  if (!id || !name || !category || !summary) return null;

  /** @type {Record<string, any>} */
  const out = {
    id, name, category, summary,
    whenToUse: cleanStringList(raw.whenToUse, COMPONENT_LIBRARY_LIMITS.maxWhenItems, 200),
    whenNotToUse: cleanStringList(raw.whenNotToUse, COMPONENT_LIBRARY_LIMITS.maxWhenItems, 200),
  };
  const zhName = cleanOptionalText(raw.zhName, 80);
  if (zhName) out.zhName = zhName;
  const usageNotes = cleanOptionalText(raw.usageNotes, COMPONENT_LIBRARY_LIMITS.maxUsageNotes, { multiline: true });
  if (usageNotes) out.usageNotes = usageNotes;
  const usageExample = cleanOptionalText(raw.usageExample, COMPONENT_LIBRARY_LIMITS.maxUsageExample, { multiline: true });
  if (usageExample) out.usageExample = usageExample;
  if (Array.isArray(raw.props) && raw.props.length) {
    const props = raw.props.slice(0, COMPONENT_LIBRARY_LIMITS.maxProps)
      .map((/** @type {any} */ item, /** @type {number} */ i) => normalizeProp(item, i, id, errors)).filter(Boolean);
    if (props.length) out.props = props;
  }
  for (const field of ['sourceFile', 'docFile']) {
    if (raw[field] === undefined || raw[field] === null || raw[field] === '') continue;
    const rel = sanitizeRelativePath(raw[field]);
    if (rel) out[field] = rel;
    else if (strict) errors.push(`components[${id}].${field} 必须是安全的相对路径`);
  }
  for (const urlField of ['previewUrl', 'docUrl']) {
    if (raw[urlField] === undefined || raw[urlField] === null || raw[urlField] === '') continue;
    const safeUrl = sanitizeSafeUrl(raw[urlField]);
    if (safeUrl) out[urlField] = safeUrl;
    else if (strict) errors.push(`components[${id}].${urlField} 仅支持有效的 http/https 链接`);
  }
  const previewDemos = normalizePreviewDemos(raw.previewDemos, id, errors, strict);
  if (previewDemos.length) out.previewDemos = previewDemos;
  const previewImages = normalizePreviewImages(raw.previewImages, id, errors, strict);
  if (previewImages.length) out.previewImages = previewImages;
  if (Array.isArray(raw.rules) && raw.rules.length) {
    const rules = raw.rules.slice(0, COMPONENT_LIBRARY_LIMITS.maxRules)
      .map((/** @type {any} */ item, /** @type {number} */ i) => normalizeRule(item, i, id, errors)).filter(Boolean);
    if (rules.length) out.rules = rules;
  }
  const matchHints = normalizeMatchHints(raw.matchHints, id, errors);
  if (matchHints) out.matchHints = matchHints;
  const updatedAt = cleanIsoDate(raw.updatedAt, null);
  if (updatedAt) out.updatedAt = updatedAt;
  else if (strict) out.updatedAt = now();
  return out;
}

/** @param {any} rawStage @param {string[]} errors @param {boolean} strict */
function normalizeStage(rawStage, errors, strict) {
  if (rawStage === undefined || rawStage === null) return undefined;
  if (!isPlainObject(rawStage)) {
    if (strict) errors.push('source.stage 必须是对象');
    return undefined;
  }
  /** @type {Record<string, any>} */
  const out = {};
  if (rawStage.viewport !== undefined && rawStage.viewport !== null && rawStage.viewport !== '') {
    if (COMPONENT_STAGE_VIEWPORTS.includes(rawStage.viewport)) {
      out.viewport = rawStage.viewport;
    } else if (strict) {
      errors.push('source.stage.viewport 仅支持 auto 或 mobile');
    }
  }
  if (rawStage.themes !== undefined && rawStage.themes !== null) {
    if (!Array.isArray(rawStage.themes)) {
      if (strict) errors.push('source.stage.themes 必须是数组');
    } else {
      /** @type {string[]} */
      const themes = [];
      const seen = new Set();
      for (const item of rawStage.themes) {
        if (!COMPONENT_STAGE_THEMES.includes(item)) {
          if (strict) errors.push('source.stage.themes 仅支持 light 或 dark');
          continue;
        }
        if (seen.has(item)) continue;
        seen.add(item);
        themes.push(item);
      }
      if (themes.length) out.themes = themes;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** @param {any} rawSource @param {string[]} errors @param {{ strict: boolean, now: () => string }} ctx */
function normalizeSource(rawSource, errors, { strict, now }) {
  const src = isPlainObject(rawSource) ? rawSource : {};
  if (strict) {
    for (const key of Object.keys(src)) {
      if (!FORBIDDEN_PROTO_KEYS.has(key) && FORBIDDEN_SOURCE_KEYS.has(key) && src[key] !== undefined && src[key] !== null && src[key] !== '') {
        errors.push(`source.${key} 禁止写入项目级 component-library.json，请改用 localMount`);
      }
    }
  }
  const name = cleanText(src.name, 120);
  const version = cleanText(src.version, 64);
  const standard = cleanText(src.standard, 120);
  if (strict && !name) errors.push('source.name 不能为空');
  if (strict && (hasHostAbsolutePath(name) || hasHostAbsolutePath(version) || hasHostAbsolutePath(standard))) {
    errors.push('source 元数据禁止包含宿主机绝对路径');
  }
  /** @type {Record<string, any>} */
  const out = {
    name: hasHostAbsolutePath(name) ? '' : name,
    version: hasHostAbsolutePath(version) ? '' : version,
    standard: hasHostAbsolutePath(standard) ? '' : standard,
    updatedAt: cleanIsoDate(src.updatedAt, now()),
  };
  if (src.manifestPath !== undefined && src.manifestPath !== null && src.manifestPath !== '') {
    const rel = sanitizeRelativePath(src.manifestPath);
    if (rel) out.manifestPath = rel;
    else if (strict) errors.push('source.manifestPath 必须是安全的相对路径');
  }
  for (const field of ['previewBaseUrl', 'docsUrl']) {
    if (src[field] === undefined || src[field] === null || src[field] === '') continue;
    const safeUrl = sanitizeSafeUrl(src[field]);
    if (safeUrl) out[field] = safeUrl;
    else if (strict) errors.push(`source.${field} 仅支持有效的 http/https 链接`);
  }
  const stage = normalizeStage(src.stage, errors, strict);
  if (stage) out.stage = stage;
  return out;
}

/** @param {any} raw @param {{ now?: () => string, strict?: boolean }} [options] @returns {any} */
export function normalizeComponentLibrary(raw, { now = () => new Date().toISOString(), strict = false } = {}) {
  if (!isPlainObject(raw)) {
    return strict ? { ok: false, data: null, errors: ['组件库配置必须是 JSON 对象'] } : createEmptyComponentLibrary();
  }
  if (isUnsupportedComponentLibrarySchemaVersion(raw) && strict) {
    return {
      ok: false,
      code: COMPONENT_LIBRARY_SCHEMA_UNSUPPORTED_CODE,
      data: null,
      errors: [`组件库 schemaVersion (${raw.schemaVersion}) 高于当前支持版本 (${COMPONENT_LIBRARY_SCHEMA_VERSION})，仅允许只读访问`],
    };
  }
  /** @type {string[]} */
  const errors = [];
  const source = normalizeSource(raw.source, errors, { strict, now });
  if (strict && raw.categories !== undefined && !Array.isArray(raw.categories)) errors.push('categories 必须是数组');
  if (strict && raw.components !== undefined && !Array.isArray(raw.components)) errors.push('components 必须是数组');
  const categories = dedupeByIdLastWins((Array.isArray(raw.categories) ? raw.categories : [])
    .slice(0, COMPONENT_LIBRARY_LIMITS.maxCategories)
    .map((/** @type {any} */ item, /** @type {number} */ i) => normalizeCategory(item, i, errors)).filter(Boolean));
  const components = dedupeByIdLastWins((Array.isArray(raw.components) ? raw.components : [])
    .slice(0, COMPONENT_LIBRARY_LIMITS.maxComponents)
    .map((/** @type {any} */ item, /** @type {number} */ i) => normalizeComponent(item, i, errors, { strict, now })).filter(Boolean));
  const revision = Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0;
  const resolvedSchemaVersion = isUnsupportedComponentLibrarySchemaVersion(raw)
    ? raw.schemaVersion
    : COMPONENT_LIBRARY_SCHEMA_VERSION;
  const doc = { schemaVersion: resolvedSchemaVersion, revision, source, categories, components };
  if (strict) return errors.length > 0 ? { ok: false, data: null, errors } : { ok: true, data: doc, errors: [] };
  return doc;
}

/** @param {any} doc @param {{ now?: () => string }} [options] */
export function validateComponentLibrary(doc, options = {}) {
  return normalizeComponentLibrary(doc, { ...options, strict: true });
}

/**
 * 按 `id` 增量合并组件库，支持通过 `removeComponentIds` 显式剔除废弃组件。
 * @param {any} existing
 * @param {any} patch
 * @param {{ now?: () => string, removeComponentIds?: string[] }} [options]
 */
export function mergeComponentLibrary(existing, patch, { now = () => new Date().toISOString(), removeComponentIds = [] } = {}) {
  const base = normalizeComponentLibrary(existing, { now, strict: false });
  const incoming = isPlainObject(patch) ? patch : {};
  const ts = now();
  /** @type {Record<string, any>} */
  const nextSource = { ...base.source };
  if (isPlainObject(incoming.source)) {
    for (const [key, value] of Object.entries(incoming.source)) {
      if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_SOURCE_KEYS.has(key) || value === undefined) continue;
      if (value === null) delete nextSource[key];
      else if (key === 'stage' && isPlainObject(value)) {
        /** @type {Record<string, any>} */
        const mergedStage = { ...(isPlainObject(nextSource.stage) ? nextSource.stage : {}) };
        for (const [sKey, sVal] of Object.entries(value)) {
          if (FORBIDDEN_PROTO_KEYS.has(sKey) || sVal === undefined) continue;
          if (sVal === null) delete mergedStage[sKey];
          else mergedStage[sKey] = sVal;
        }
        nextSource.stage = mergedStage;
      } else nextSource[key] = value;
    }
  }
  nextSource.updatedAt = ts;
  /** @type {Map<string, any>} */
  const catMap = new Map(base.categories.map((/** @type {any} */ c) => [c.id, c]));
  for (const item of Array.isArray(incoming.categories) ? incoming.categories : []) {
    const id = isPlainObject(item) ? cleanId(item.id, '') : '';
    if (id) catMap.set(id, { ...(catMap.get(id) ?? {}), ...item, id });
  }
  /** @type {Map<string, any>} */
  const compMap = new Map(base.components.map((/** @type {any} */ c) => [c.id, c]));
  for (const item of Array.isArray(incoming.components) ? incoming.components : []) {
    const id = isPlainObject(item) ? cleanId(item.id, '') : '';
    if (!id) continue;
    /** @type {Record<string, any>} */
    const merged = { ...(compMap.get(id) ?? {}), id, updatedAt: ts };
    for (const [key, value] of Object.entries(item)) {
      if (FORBIDDEN_PROTO_KEYS.has(key) || key === 'id' || value === undefined) continue;
      if (value === null) delete merged[key];
      else merged[key] = value;
    }
    compMap.set(id, merged);
  }
  const removeList = Array.isArray(removeComponentIds) ? removeComponentIds : (Array.isArray(incoming.removeComponentIds) ? incoming.removeComponentIds : []);
  for (const rawId of removeList) {
    const id = cleanId(rawId, '');
    if (id) compMap.delete(id);
  }
  return normalizeComponentLibrary({
    schemaVersion: COMPONENT_LIBRARY_SCHEMA_VERSION,
    revision: base.revision,
    source: nextSource,
    categories: [...catMap.values()].slice(0, COMPONENT_LIBRARY_LIMITS.maxCategories),
    components: [...compMap.values()].slice(0, COMPONENT_LIBRARY_LIMITS.maxComponents),
  }, { now: () => ts, strict: false });
}

/**
 * 公网评审字段白名单投影：剔除本机路径、仓内文件路径、loopback/私网/非 HTTPS 链接。
 * @param {any} doc
 */
export function projectPublicComponentLibrary(doc) {
  if (!doc) return null;
  const norm = normalizeComponentLibrary(doc, { strict: false });
  /** @type {Record<string, any>} */
  const source = { name: norm.source.name, version: norm.source.version, standard: norm.source.standard, updatedAt: norm.source.updatedAt };
  if (isPublicHttpsUrl(norm.source.previewBaseUrl)) source.previewBaseUrl = sanitizeSafeUrl(norm.source.previewBaseUrl);
  if (isPublicHttpsUrl(norm.source.docsUrl)) source.docsUrl = sanitizeSafeUrl(norm.source.docsUrl);
  if (norm.source.stage) source.stage = norm.source.stage;
  const categories = norm.categories.map((/** @type {any} */ c) => ({
    id: c.id, label: c.label,
    ...(c.description ? { description: c.description } : {}),
    ...(typeof c.order === 'number' ? { order: c.order } : {}),
  }));
  const components = norm.components.map((/** @type {any} */ c) => {
    /** @type {Record<string, any>} */
    const out = { id: c.id, name: c.name, category: c.category, summary: c.summary, whenToUse: c.whenToUse, whenNotToUse: c.whenNotToUse };
    for (const key of ['zhName', 'usageNotes', 'usageExample', 'props', 'rules', 'matchHints', 'updatedAt']) {
      if (c[key]) out[key] = c[key];
    }
    if (isPublicHttpsUrl(c.previewUrl)) out.previewUrl = sanitizeSafeUrl(c.previewUrl);
    if (Array.isArray(c.previewDemos)) {
      const publicDemos = c.previewDemos
        .filter((/** @type {any} */ demo) => isPublicHttpsUrl(demo?.url))
        .map((/** @type {any} */ demo) => {
          const url = sanitizeSafeUrl(demo.url);
          return demo.label ? { url, label: demo.label } : { url };
        });
      if (publicDemos.length) out.previewDemos = publicDemos;
    }
    if (isPublicHttpsUrl(c.docUrl)) out.docUrl = sanitizeSafeUrl(c.docUrl);
    if (Array.isArray(c.previewImages)) {
      const publicImgs = c.previewImages.filter((/** @type {any} */ img) => {
        const url = img?.url;
        if (typeof url !== 'string') return false;
        return (url.startsWith('./assets/') || url.startsWith('assets/')) ? Boolean(sanitizePreviewImageUrl(url)) : isPublicHttpsUrl(url);
      });
      if (publicImgs.length) out.previewImages = publicImgs;
    }
    return out;
  });
  return { schemaVersion: COMPONENT_LIBRARY_SCHEMA_VERSION, revision: norm.revision, source, categories, components };
}
