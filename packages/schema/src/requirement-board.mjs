export const REQUIREMENT_BOARD_SCHEMA_VERSION = 1;
export const REQUIREMENT_BOARD_FILENAME = 'requirement-board.json';
export const METRICS_SNAPSHOTS_FILENAME = 'metrics-snapshots.json';
export const SCHEMA_VERSION_UNSUPPORTED_CODE = 'SCHEMA_VERSION_UNSUPPORTED';

/**
 * 判断次级文档（需求看板 / 指标快照）的 schemaVersion 是否高于当前客户端支持版本。
 * @param {unknown} raw
 * @param {number} [maxSupported]
 * @returns {boolean}
 */
export function isUnsupportedRequirementSchemaVersion(raw, maxSupported = REQUIREMENT_BOARD_SCHEMA_VERSION) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const ver = /** @type {{ schemaVersion?: unknown }} */ (raw).schemaVersion;
  return typeof ver === 'number' && Number.isFinite(ver) && ver > maxSupported;
}

/** @param {string} label @param {{ schemaVersion?: unknown }} raw */
function unsupportedVersionError(label, raw) {
  return {
    ok: false, code: SCHEMA_VERSION_UNSUPPORTED_CODE, data: null,
    errors: [`${label} schemaVersion (${raw.schemaVersion}) 高于当前支持版本 (${REQUIREMENT_BOARD_SCHEMA_VERSION})，仅允许只读访问`],
  };
}

export const REQUIREMENT_BOARD_STAGES = Object.freeze(['draft', 'review', 'dev', 'launched', 'retro']);
export const SCOPE_ITEM_STATUSES = Object.freeze(['planned', 'in-progress', 'done', 'deferred']);
export const TRACKING_STATUSES = Object.freeze(['ready', 'pending', 'legacy']);
export const REFERENCE_KINDS = Object.freeze(['prd', 'design', 'analytics', 'other']);
export const SNAPSHOT_PHASES = Object.freeze(['baseline', 'target', 'post-launch', 'custom']);
export const KPI_STATUSES = Object.freeze(['achieved', 'on-track', 'at-risk', 'baseline']);
export const CHART_KINDS = Object.freeze(['comparison-bar', 'trend-line', 'distribution-bar', 'funnel']);
export const CHART_TONES = Object.freeze(['baseline', 'target', 'current', 'accent', 'muted']);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CTRL_SINGLE_LINE_RE = /[\u0000-\u001f\u007f]+/g;
const CTRL_MULTI_LINE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g;
const MAX_GOALS = 20, MAX_OVERVIEW_MARKDOWN = 64000, MAX_SCOPE_ITEMS = 80, MAX_TRACKING = 120, MAX_REFERENCES = 60;
const MAX_SNAPSHOTS = 40, MAX_KPIS = 40, MAX_CHARTS = 30, MAX_CATEGORIES = 60, MAX_SERIES = 8, MAX_CHART_ITEMS = 40;
const MAX_DETAIL_ROWS = 120, MAX_DETAIL_ROW_KEYS = 20;

/** @param {unknown} value @returns {value is Record<string, any>} */
const isPlainObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

/** @param {any} value @returns {any} */
function stripForbiddenKeys(value) {
  if (Array.isArray(value)) return value.map(stripForbiddenKeys);
  if (!isPlainObject(value)) return value;
  /** @type {Record<string, any>} */
  const clean = {};
  for (const [key, entry] of Object.entries(value)) if (!FORBIDDEN_KEYS.has(key)) clean[key] = stripForbiddenKeys(entry);
  return clean;
}

/** @param {unknown} raw @param {number} maxLength @param {{ multiline?: boolean }} [options] */
function cleanText(raw, maxLength, { multiline = false } = {}) {
  if (typeof raw !== 'string') return '';
  const stripped = raw.replace(multiline ? CTRL_MULTI_LINE_RE : CTRL_SINGLE_LINE_RE, multiline ? '' : ' ').trim();
  return stripped.length <= maxLength ? stripped : stripped.slice(0, maxLength);
}

/** @param {unknown} raw @param {number} maxLength @param {{ multiline?: boolean }} [options] */
function cleanOptionalText(raw, maxLength, options) {
  const value = cleanText(raw, maxLength, options);
  return value || undefined;
}

/**
 * @param {unknown} raw
 * @param {string} fallback
 */
function cleanId(raw, fallback) {
  const cleaned = cleanText(raw, 80)
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

/**
 * @template T
 * @param {unknown} raw
 * @param {T} fallback
 * @returns {string | T}
 */
function cleanIsoDate(raw, fallback) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed) {
      const time = Date.parse(trimmed);
      if (Number.isFinite(time)) return new Date(time).toISOString();
    }
  }
  return fallback;
}

/**
 * @param {unknown} raw
 * @param {readonly string[]} allowed
 * @param {string | undefined} [fallback]
 */
function cleanEnum(raw, allowed, fallback = undefined) {
  if (typeof raw === 'string' && allowed.includes(raw)) return raw;
  return fallback;
}

/**
 * @param {unknown} raw
 * @param {number | undefined} [fallback]
 */
function cleanFiniteNumber(raw, fallback = undefined) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const num = Number(raw);
    if (Number.isFinite(num)) return num;
  }
  return fallback;
}

/** @param {unknown} raw */
function cleanMetricValue(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const value = cleanText(raw, 64);
    return value || undefined;
  }
  return undefined;
}

/**
 * 校验并清洗外部参考链接：仅允许 http/https，禁止嵌入账号密码或控制字符。
 * @param {unknown} raw
 */
export function sanitizeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (/[\s\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  return parsed.href;
}

export function createEmptyMetricsDoc() {
  return { schemaVersion: REQUIREMENT_BOARD_SCHEMA_VERSION, updatedAt: /** @type {string | null} */ (null), snapshots: /** @type {any[]} */ ([]) };
}

/**
 * @param {any} raw
 * @param {number} index
 * @param {string[]} [errors]
 */
function normalizeScopeItem(raw, index, errors) {
  if (!isPlainObject(raw)) {
    errors?.push(`overview.scopeItems[${index}] 必须是对象`);
    return null;
  }
  const title = cleanText(raw.title, 160);
  if (!title) {
    errors?.push(`overview.scopeItems[${index}].title 不能为空`);
    return null;
  }
  /** @type {Record<string, any>} */
  const item = { id: cleanId(raw.id, `scope-${index + 1}`), title };
  const summary = cleanOptionalText(raw.summary, 400, { multiline: true });
  if (summary) item.summary = summary;
  const detail = cleanOptionalText(raw.detail, 4000, { multiline: true });
  if (detail) item.detail = detail;
  const status = cleanEnum(raw.status, SCOPE_ITEM_STATUSES);
  if (status) item.status = status;
  const linkedSceneId = cleanOptionalText(raw.linkedSceneId, 128);
  if (linkedSceneId) item.linkedSceneId = linkedSceneId;
  const linkedBoardId = cleanOptionalText(raw.linkedBoardId, 128);
  if (linkedBoardId) item.linkedBoardId = linkedBoardId;
  return item;
}

/**
 * @param {any} raw
 * @param {number} index
 * @param {string[]} [errors]
 */
function normalizeTrackingItem(raw, index, errors) {
  if (!isPlainObject(raw)) {
    errors?.push(`tracking[${index}] 必须是对象`);
    return null;
  }
  const event = cleanText(raw.event, 160);
  if (!event) {
    errors?.push(`tracking[${index}].event 不能为空`);
    return null;
  }
  /** @type {Record<string, any>} */
  const item = {
    id: cleanId(raw.id, `track-${index + 1}`), event,
    description: cleanText(raw.description, 500, { multiline: true }),
  };
  const status = cleanEnum(raw.status, TRACKING_STATUSES);
  if (status) item.status = status;
  const detail = cleanOptionalText(raw.detail, 3000, { multiline: true });
  if (detail) item.detail = detail;
  return item;
}

/**
 * @param {any} raw
 * @param {number} index
 * @param {string[]} [errors]
 */
function normalizeReferenceItem(raw, index, errors) {
  if (!isPlainObject(raw)) {
    errors?.push(`references[${index}] 必须是对象`);
    return null;
  }
  const safeUrl = sanitizeHttpUrl(raw.url);
  if (!safeUrl) {
    errors?.push(`references[${index}].url 仅支持有效的 http/https 链接`);
    return null;
  }
  const title = cleanText(raw.title, 160) || safeUrl;
  /** @type {Record<string, any>} */
  const item = { id: cleanId(raw.id, `ref-${index + 1}`), title, url: safeUrl };
  const kind = cleanEnum(raw.kind, REFERENCE_KINDS);
  if (kind) item.kind = kind;
  return item;
}

/** @param {any[]} items */
function dedupeById(items) {
  const seen = new Set();
  const result = [];
  for (const item of items) {
    if (!item) continue;
    let id = item.id;
    let seq = 2;
    while (seen.has(id)) {
      id = `${item.id}-${seq}`;
      seq += 1;
    }
    seen.add(id);
    result.push(id === item.id ? item : { ...item, id });
  }
  return result;
}

/**
 * @param {any} raw
 * @param {{ now?: () => string, strict?: boolean }} [options]
 * @returns {any}
 */
export function normalizeRequirementBoard(raw, { now = () => new Date().toISOString(), strict = false } = {}) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(raw)) return strict ? { ok: false, data: null, errors: ['需求看板必须是 JSON 对象'] } : null;
  if (strict && isUnsupportedRequirementSchemaVersion(raw)) return unsupportedVersionError('需求看板', raw);
  const title = cleanText(raw.title, 120);
  if (!title) {
    errors.push('title 不能为空');
    if (strict) return { ok: false, data: null, errors };
    return null;
  }
  const rawOverview = isPlainObject(raw.overview) ? raw.overview : {};
  const goals = Array.isArray(rawOverview.goals)
    ? rawOverview.goals.slice(0, MAX_GOALS).map(/** @param {any} item */ item => cleanText(item, 300)).filter(Boolean)
    : [];
  const scopeItems = Array.isArray(rawOverview.scopeItems)
    ? dedupeById(rawOverview.scopeItems.slice(0, MAX_SCOPE_ITEMS).map(/** @param {any} item @param {number} idx */ (item, idx) => normalizeScopeItem(item, idx, errors)))
    : [];
  /** @type {Record<string, any>} */
  const overview = {
    summary: cleanText(rawOverview.summary, 500, { multiline: true }),
    background: cleanText(rawOverview.background, 4000, { multiline: true }),
    goals,
    scopeItems,
  };
  const currentState = cleanOptionalText(rawOverview.currentState, 1500, { multiline: true });
  if (currentState) overview.currentState = currentState;
  const progress = cleanOptionalText(rawOverview.progress, 1500, { multiline: true });
  if (progress) overview.progress = progress;
  const markdown = cleanOptionalText(rawOverview.markdown, MAX_OVERVIEW_MARKDOWN, { multiline: true });
  if (markdown) overview.markdown = markdown;
  const notes = cleanOptionalText(rawOverview.notes, 6000, { multiline: true });
  if (notes) overview.notes = notes;

  const tracking = Array.isArray(raw.tracking)
    ? dedupeById(raw.tracking.slice(0, MAX_TRACKING).map(/** @param {any} item @param {number} idx */ (item, idx) => normalizeTrackingItem(item, idx, errors)))
    : [];
  const references = Array.isArray(raw.references)
    ? dedupeById(raw.references.slice(0, MAX_REFERENCES).map(/** @param {any} item @param {number} idx */ (item, idx) => normalizeReferenceItem(item, idx, errors)))
    : [];

  /** @type {Record<string, any>} */
  const doc = {
    schemaVersion: isUnsupportedRequirementSchemaVersion(raw) ? raw.schemaVersion : REQUIREMENT_BOARD_SCHEMA_VERSION,
    updatedAt: cleanIsoDate(raw.updatedAt, now()),
    title, overview, tracking, references,
  };
  const iteration = cleanOptionalText(raw.iteration, 64);
  if (iteration) doc.iteration = iteration;
  const stage = cleanEnum(raw.stage, REQUIREMENT_BOARD_STAGES);
  if (stage) doc.stage = stage;

  if (strict) {
    return errors.length > 0 ? { ok: false, data: null, errors } : { ok: true, data: doc, errors: [] };
  }
  return doc;
}

/**
 * @param {any} raw
 * @param {{ now?: () => string }} [options]
 */
export function validateRequirementBoard(raw, options = {}) {
  return normalizeRequirementBoard(raw, { ...options, strict: true });
}

/**
 * @param {any} existing
 * @param {any} patch
 * @param {{ now?: () => string }} [options]
 */
export function mergeRequirementBoard(existing, patch, { now = () => new Date().toISOString() } = {}) {
  const base = isPlainObject(existing) ? stripForbiddenKeys(existing) : {};
  const incoming = isPlainObject(patch) ? stripForbiddenKeys(patch) : {};
  const baseOverview = isPlainObject(base.overview) ? base.overview : {};
  const incomingOverview = isPlainObject(incoming.overview) ? incoming.overview : {};
  /** @type {Record<string, any>} */
  const merged = {
    ...base,
    ...incoming,
    schemaVersion: REQUIREMENT_BOARD_SCHEMA_VERSION,
    updatedAt: now(),
    overview: { ...baseOverview, ...incomingOverview },
  };
  if (incoming.title === undefined && base.title !== undefined) merged.title = base.title;
  if (incoming.tracking === undefined && base.tracking !== undefined) merged.tracking = base.tracking;
  if (incoming.references === undefined && base.references !== undefined) merged.references = base.references;
  if (incomingOverview.goals === undefined && baseOverview.goals !== undefined) merged.overview.goals = baseOverview.goals;
  if (incomingOverview.scopeItems === undefined && baseOverview.scopeItems !== undefined) merged.overview.scopeItems = baseOverview.scopeItems;
  if (incomingOverview.summary === undefined && baseOverview.summary !== undefined) merged.overview.summary = baseOverview.summary;
  if (incomingOverview.background === undefined && baseOverview.background !== undefined) merged.overview.background = baseOverview.background;
  if (incomingOverview.currentState === undefined && baseOverview.currentState !== undefined) merged.overview.currentState = baseOverview.currentState;
  if (incomingOverview.progress === undefined && baseOverview.progress !== undefined) merged.overview.progress = baseOverview.progress;
  if (incomingOverview.markdown === undefined && baseOverview.markdown !== undefined) merged.overview.markdown = baseOverview.markdown;
  if (incomingOverview.notes === undefined && baseOverview.notes !== undefined) merged.overview.notes = baseOverview.notes;
  return merged;
}

/**
 * @param {any} raw
 * @param {number} index
 * @param {string[]} [errors]
 */
function normalizeKpi(raw, index, errors) {
  if (!isPlainObject(raw)) {
    errors?.push(`kpis[${index}] 必须是对象`);
    return null;
  }
  const label = cleanText(raw.label, 120);
  if (!label) {
    errors?.push(`kpis[${index}].label 不能为空`);
    return null;
  }
  /** @type {Record<string, any>} */
  const kpi = { id: cleanId(raw.id, `kpi-${index + 1}`), label };
  const unit = cleanOptionalText(raw.unit, 24);
  if (unit) kpi.unit = unit;
  const baselineValue = cleanMetricValue(raw.baselineValue);
  if (baselineValue !== undefined) kpi.baselineValue = baselineValue;
  const targetValue = cleanMetricValue(raw.targetValue);
  if (targetValue !== undefined) kpi.targetValue = targetValue;
  const currentValue = cleanMetricValue(raw.currentValue);
  if (currentValue !== undefined) kpi.currentValue = currentValue;
  const deltaLabel = cleanOptionalText(raw.deltaLabel, 48);
  if (deltaLabel) kpi.deltaLabel = deltaLabel;
  const status = cleanEnum(raw.status, KPI_STATUSES);
  if (status) kpi.status = status;
  const detail = cleanOptionalText(raw.detail, 2000, { multiline: true });
  if (detail) kpi.detail = detail;
  const priority = cleanFiniteNumber(raw.priority);
  if (priority !== undefined) kpi.priority = priority;
  return kpi;
}

/** @param {any} rawRows */
function normalizeDetailRows(rawRows) {
  if (!Array.isArray(rawRows)) return undefined;
  const rows = [];
  for (const rawRow of rawRows.slice(0, MAX_DETAIL_ROWS)) {
    if (!isPlainObject(rawRow)) continue;
    /** @type {Record<string, string | number>} */
    const cleanRow = {};
    let count = 0;
    for (const [key, value] of Object.entries(rawRow)) {
      if (count >= MAX_DETAIL_ROW_KEYS) break;
      if (FORBIDDEN_KEYS.has(key)) continue;
      const safeKey = cleanText(key, 64);
      if (!safeKey) continue;
      if (typeof value === 'number' && Number.isFinite(value)) {
        cleanRow[safeKey] = value;
        count += 1;
      } else if (typeof value === 'string') {
        cleanRow[safeKey] = cleanText(value, 240);
        count += 1;
      }
    }
    if (count > 0) rows.push(cleanRow);
  }
  return rows.length > 0 ? rows : undefined;
}

/**
 * @param {any} raw
 * @param {number} index
 * @param {string[]} [errors]
 */
function normalizeChart(raw, index, errors) {
  if (!isPlainObject(raw)) {
    errors?.push(`charts[${index}] 必须是对象`);
    return null;
  }
  const title = cleanText(raw.title, 120);
  const kind = cleanEnum(raw.kind, CHART_KINDS);
  if (!title) {
    errors?.push(`charts[${index}].title 不能为空`);
    return null;
  }
  if (!kind) {
    errors?.push(`charts[${index}].kind 必须是 ${CHART_KINDS.join(' / ')}`);
    return null;
  }
  /** @type {Record<string, any>} */
  const chart = { id: cleanId(raw.id, `chart-${index + 1}`), title, kind };
  const subtitle = cleanOptionalText(raw.subtitle, 240);
  if (subtitle) chart.subtitle = subtitle;
  const launchMarker = cleanOptionalText(raw.launchMarker, 64);
  if (launchMarker) chart.launchMarker = launchMarker;
  if (Array.isArray(raw.categories)) {
    chart.categories = raw.categories.slice(0, MAX_CATEGORIES).map(item => cleanText(String(item ?? ''), 64)).filter(Boolean);
  }
  if (Array.isArray(raw.series)) {
    chart.series = raw.series.slice(0, MAX_SERIES).map((series, sIdx) => {
      if (!isPlainObject(series)) return null;
      const name = cleanText(series.name, 64) || `系列 ${sIdx + 1}`;
      const values = Array.isArray(series.values)
        ? series.values.slice(0, MAX_CATEGORIES).map(v => cleanFiniteNumber(v, 0))
        : [];
      /** @type {Record<string, any>} */
      const out = { name, values };
      const tone = cleanEnum(series.tone, CHART_TONES);
      if (tone) out.tone = tone;
      return out;
    }).filter(Boolean);
  }
  if (Array.isArray(raw.items)) {
    chart.items = raw.items.slice(0, MAX_CHART_ITEMS).map(item => {
      if (!isPlainObject(item)) return null;
      const label = cleanText(item.label, 80);
      const value = cleanFiniteNumber(item.value);
      if (!label || value === undefined) return null;
      /** @type {Record<string, any>} */
      const out = { label, value };
      const share = cleanFiniteNumber(item.share);
      if (share !== undefined) out.share = share;
      const baselineValue = cleanFiniteNumber(item.baselineValue);
      if (baselineValue !== undefined) out.baselineValue = baselineValue;
      const detail = cleanOptionalText(item.detail, 400, { multiline: true });
      if (detail) out.detail = detail;
      return out;
    }).filter(Boolean);
  }
  const detailRows = normalizeDetailRows(raw.detailRows);
  if (detailRows) chart.detailRows = detailRows;
  return chart;
}

/**
 * @param {any} raw
 * @param {{ now?: () => string, strict?: boolean }} [options]
 * @returns {any}
 */
export function normalizeMetricsSnapshot(raw, { now = () => new Date().toISOString(), strict = false } = {}) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(raw)) {
    return strict ? { ok: false, data: null, errors: ['指标快照必须是对象'] } : null;
  }
  const id = cleanId(raw.id, '');
  const label = cleanText(raw.label, 120);
  const phase = cleanEnum(raw.phase, SNAPSHOT_PHASES);
  if (!id) errors.push('snapshot.id 不能为空');
  if (!label) errors.push('snapshot.label 不能为空');
  if (!phase) errors.push(`snapshot.phase 必须是 ${SNAPSHOT_PHASES.join(' / ')}`);
  if (!id || !label || !phase) {
    return strict ? { ok: false, data: null, errors } : null;
  }
  const kpis = Array.isArray(raw.kpis)
    ? dedupeById(raw.kpis.slice(0, MAX_KPIS).map(/** @param {any} item @param {number} idx */ (item, idx) => normalizeKpi(item, idx, errors)))
    : [];
  const charts = Array.isArray(raw.charts)
    ? dedupeById(raw.charts.slice(0, MAX_CHARTS).map(/** @param {any} item @param {number} idx */ (item, idx) => normalizeChart(item, idx, errors)))
    : [];
  /** @type {Record<string, any>} */
  const snapshot = {
    id, label, phase, capturedAt: cleanIsoDate(raw.capturedAt, now()), kpis, charts,
  };
  const windowLabel = cleanOptionalText(raw.windowLabel, 120);
  if (windowLabel) snapshot.windowLabel = windowLabel;
  const sourceSummary = cleanOptionalText(raw.sourceSummary, 240);
  if (sourceSummary) snapshot.sourceSummary = sourceSummary;
  const summaryNote = cleanOptionalText(raw.summaryNote, 1500, { multiline: true });
  if (summaryNote) snapshot.summaryNote = summaryNote;

  if (strict) {
    return errors.length > 0 ? { ok: false, data: null, errors } : { ok: true, data: snapshot, errors: [] };
  }
  return snapshot;
}

/** @param {any[]} list */
function trimSnapshotsPreservingAnchors(list) {
  while (list.length > MAX_SNAPSHOTS) {
    const evictIdx = list.findIndex(item => item.phase !== 'baseline' && item.phase !== 'target');
    list.splice(evictIdx >= 0 ? evictIdx : 0, 1);
  }
  return list;
}

/**
 * @param {any} raw
 * @param {{ now?: () => string, strict?: boolean }} [options]
 * @returns {any}
 */
export function normalizeMetricsSnapshotsDoc(raw, { now = () => new Date().toISOString(), strict = false } = {}) {
  if (!isPlainObject(raw)) return strict ? { ok: false, data: null, errors: ['指标快照文件必须是 JSON 对象'] } : createEmptyMetricsDoc();
  if (strict && isUnsupportedRequirementSchemaVersion(raw)) return unsupportedVersionError('指标快照', raw);
  /** @type {string[]} */
  const errors = [];
  const rawList = Array.isArray(raw.snapshots) ? raw.snapshots : [];
  if (strict && !Array.isArray(raw.snapshots)) {
    return { ok: false, data: null, errors: ['snapshots 必须是数组'] };
  }
  /** @type {any[]} */
  const snapshots = [];
  const seen = new Set();
  for (const [idx, item] of rawList.slice(0, MAX_SNAPSHOTS * 4).entries()) {
    const res = normalizeMetricsSnapshot(item, { now, strict: true });
    if (!res.ok) {
      if (strict) {
        errors.push(...res.errors.map(/** @param {string} err */ err => `snapshots[${idx}]: ${err}`));
      }
      continue;
    }
    if (seen.has(res.data.id)) {
      const existingIdx = snapshots.findIndex(s => s.id === res.data.id);
      if (existingIdx >= 0) snapshots[existingIdx] = res.data;
    } else {
      seen.add(res.data.id);
      snapshots.push(res.data);
    }
  }
  trimSnapshotsPreservingAnchors(snapshots);
  const doc = {
    schemaVersion: isUnsupportedRequirementSchemaVersion(raw) ? raw.schemaVersion : REQUIREMENT_BOARD_SCHEMA_VERSION,
    updatedAt: snapshots.length > 0 ? cleanIsoDate(raw.updatedAt, now()) : (raw.updatedAt ? cleanIsoDate(raw.updatedAt, null) : null),
    snapshots,
  };
  if (strict) {
    return errors.length > 0 ? { ok: false, data: null, errors } : { ok: true, data: doc, errors: [] };
  }
  return doc;
}

/**
 * @param {any} raw
 * @param {{ now?: () => string }} [options]
 */
export function validateMetricsSnapshotsDoc(raw, options = {}) {
  return normalizeMetricsSnapshotsDoc(raw, { ...options, strict: true });
}

/**
 * @param {any} existingDoc
 * @param {any} rawSnapshot
 * @param {{ now?: () => string }} [options]
 */
export function upsertMetricsSnapshotInDoc(existingDoc, rawSnapshot, { now = () => new Date().toISOString() } = {}) {
  if (isUnsupportedRequirementSchemaVersion(existingDoc)) return { ...unsupportedVersionError('指标快照', existingDoc), snapshot: null };
  const checked = normalizeMetricsSnapshot(rawSnapshot, { now, strict: true });
  if (!checked.ok) return checked;
  const base = normalizeMetricsSnapshotsDoc(existingDoc, { now, strict: false });
  const nextSnapshots = [...base.snapshots];
  const existingIdx = nextSnapshots.findIndex(/** @param {any} item */ item => item.id === checked.data.id);
  if (existingIdx >= 0) nextSnapshots[existingIdx] = checked.data;
  else nextSnapshots.push(checked.data);
  trimSnapshotsPreservingAnchors(nextSnapshots);
  return {
    ok: true, snapshot: checked.data,
    data: { schemaVersion: REQUIREMENT_BOARD_SCHEMA_VERSION, updatedAt: now(), snapshots: nextSnapshots },
    errors: [],
  };
}
