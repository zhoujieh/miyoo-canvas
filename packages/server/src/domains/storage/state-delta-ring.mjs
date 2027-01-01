// @ts-check
export const DEFAULT_DELTA_RING_SIZE = 256;
export const PUBLIC_ETAG_DOCS = Object.freeze(['canvas', 'layout', 'annotations', 'profile', 'mocks']);

/** @param {string} doc */
export function normalizeStateDocKey(doc) {
  return doc === 'agent-sessions' ? 'agentSessions' : doc;
}

/**
 * 创建纯内存 ETag 快照、`rev` 单调序号与 `deltaLog` 环形缓冲状态机
 * @param {{
 *   trackedWritable: string[],
 *   isPublicReview?: boolean,
 *   ringCapacity?: number,
 *   initialRev?: number,
 *   onRevChange?: ((rev: number, meta: { doc: string, etag: string | null, source: string }) => void) | null,
 *   metrics: { diskReads: number, statChecks: number, mutations: number, externalChanges: number },
 * }} options
 */
export function createStateDeltaRing({
  trackedWritable,
  isPublicReview = false,
  ringCapacity = DEFAULT_DELTA_RING_SIZE,
  initialRev = 0,
  onRevChange = null,
  metrics,
}) {
  const cap = Math.max(16, Number(ringCapacity) || DEFAULT_DELTA_RING_SIZE);
  /** @type {Record<string, string | null>} */
  const etags = {
    canvas: null,
    layout: null,
    annotations: null,
    profile: null,
    mocks: null,
    changes: null,
    agentSessions: null,
  };
  for (const doc of trackedWritable) {
    if (!Object.hasOwn(etags, doc)) etags[doc] = null;
  }

  let rev = Number.isInteger(initialRev) && initialRev > 0 ? initialRev : 0;
  /** @type {any} */
  let lastDelta = null;
  /** @type {any[]} */
  const deltaLog = [];

  /** @param {string} docKey */
  function isPublicDoc(docKey) {
    return PUBLIC_ETAG_DOCS.includes(docKey) || trackedWritable.includes(docKey);
  }

  function getPublicEtags() {
    /** @type {Record<string, string | null>} */
    const out = {};
    for (const key of PUBLIC_ETAG_DOCS) {
      out[key] = isPublicReview && key === 'profile' ? null : (etags[key] ?? null);
    }
    for (const key of trackedWritable) {
      if (!Object.hasOwn(out, key)) out[key] = etags[key] ?? null;
    }
    return out;
  }

  function getAllEtags() {
    return { ...etags, ...(isPublicReview ? { profile: null, changes: null, agentSessions: null } : {}) };
  }

  /** @param {any} [deltaOverride] */
  function getSsePayload(deltaOverride = undefined) {
    const pubEtags = getPublicEtags();
    const delta = deltaOverride !== undefined ? deltaOverride : lastDelta;
    return {
      ...pubEtags,
      rev,
      etags: pubEtags,
      delta: isPublicReview && delta
        ? { rev: delta.rev, doc: delta.doc, etag: delta.etag, source: delta.source }
        : (delta ?? null),
    };
  }

  /** @param {{ doc: string, etag: string | null | undefined, patch?: any, source?: string }} params */
  function recordDelta({ doc, etag, patch = null, source = 'mutation' }) {
    if (source === 'mutation') metrics.mutations += 1;
    else metrics.externalChanges += 1;
    rev += 1;
    onRevChange?.(rev, { doc, etag: etag ?? null, source });
    const entry = {
      rev,
      doc,
      etag: etag ?? null,
      patch: patch ?? null,
      source,
      timestamp: Date.now(),
    };
    deltaLog.push(entry);
    if (deltaLog.length > cap) {
      deltaLog.splice(0, deltaLog.length - cap);
    }
    lastDelta = entry;
    return entry;
  }

  /** @param {number} sinceRev */
  function getDeltaSince(sinceRev) {
    if (!Number.isInteger(sinceRev) || sinceRev < 0 || sinceRev > rev) {
      return { fullReloadRequired: true, currentRev: rev, deltas: [], etags: getPublicEtags() };
    }
    if (sinceRev === rev) {
      return { fullReloadRequired: false, currentRev: rev, deltas: [], etags: getPublicEtags() };
    }
    if (!deltaLog.length || sinceRev < deltaLog[0].rev - 1) {
      return { fullReloadRequired: true, currentRev: rev, deltas: [], etags: getPublicEtags() };
    }
    return {
      fullReloadRequired: false,
      currentRev: rev,
      deltas: deltaLog.filter(item => item.rev > sinceRev),
      etags: getPublicEtags(),
    };
  }

  function ensurePrimedRev() {
    if (rev === 0) rev = 1;
  }

  return {
    etags,
    isPublicDoc,
    getRev: () => rev,
    ensurePrimedRev,
    getPublicEtags,
    getAllEtags,
    getSsePayload,
    recordDelta,
    getDeltaSince,
  };
}
