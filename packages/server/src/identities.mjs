// @ts-check
import {
  credentialConfigHash,
  formatCookieHeader,
  isValidIdentityId,
  normalizeCredentialCookies,
  normalizeCredentialHeaders,
  parseCookieString,
  summarizeIdentities,
} from '@miyoo/schema/identity-credentials';
import { UNSAFE_HEADER_CHARS } from '@miyoo/schema/security-constants';

export {
  credentialConfigHash,
  formatCookieHeader,
  isValidIdentityId,
  normalizeCredentialCookies,
  normalizeCredentialHeaders,
  parseCookieString,
  summarizeIdentities,
};

export const DEFAULT_VISITOR_KEY = 'local';
export const DEFAULT_IDENTITY_STORE_LIMITS = Object.freeze({
  maxVisitors: 256,
  maxIdentitiesPerVisitor: 16,
  maxCookiesPerJar: 64,
  maxJarBytes: 16 * 1024,
  idleTtlMs: 2 * 60 * 60 * 1000,
  sweepIntervalMs: 60_000,
});

function cookieEntryByteSize(/** @type {string} */ name, /** @type {string} */ value) {
  return Buffer.byteLength(name, 'utf8') + Buffer.byteLength(value, 'utf8') + 2;
}

function measureCookieMapBytes(/** @type {Map<string, string>} */ cookieMap) {
  let total = 0;
  for (const [name, value] of cookieMap) {
    total += cookieEntryByteSize(name, value);
  }
  return total;
}

/**
 * 将上游响应的 Set-Cookie 同步到指定身份的隔离 Cookie Jar（支持 Max-Age=0 / Expires 过期删除与容量上限保护）。
 */
/** @param {Map<string, string>} cookieMap @param {string | string[] | undefined} setCookieHeader @param {{ maxCookies?: number, maxBytes?: number, now?: () => number }} [options] */
export function applySetCookieToJar(cookieMap, setCookieHeader, options = {}) {
  const {
    maxCookies = Infinity,
    maxBytes = Infinity,
    now = Date.now,
  } = options && typeof options === 'object' ? options : {};
  const enforceBytes = Number.isFinite(maxBytes);
  let currentBytes = enforceBytes ? measureCookieMapBytes(cookieMap) : 0;
  const currentNow = typeof now === 'function' ? now : Date.now;

  const list = Array.isArray(setCookieHeader) ? setCookieHeader : (setCookieHeader ? [setCookieHeader] : []);
  let changed = false;
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const parts = raw.split(';');
    const first = parts[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!name || UNSAFE_HEADER_CHARS.test(name) || /[=;\s]/.test(name) || UNSAFE_HEADER_CHARS.test(value)) {
      continue;
    }
    let expired = false;
    for (let i = 1; i < parts.length; i++) {
      const attr = parts[i].trim();
      const attrEq = attr.indexOf('=');
      const attrKey = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase();
      const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : '';
      if (attrKey === 'max-age') {
        const seconds = Number(attrVal);
        if (Number.isFinite(seconds) && seconds <= 0) expired = true;
      } else if (attrKey === 'expires') {
        const ts = Date.parse(attrVal);
        if (Number.isFinite(ts) && ts <= currentNow()) expired = true;
      }
    }
    if (expired) {
      if (cookieMap.has(name)) {
        const prevVal = cookieMap.get(name) ?? '';
        cookieMap.delete(name);
        if (enforceBytes) currentBytes = Math.max(0, currentBytes - cookieEntryByteSize(name, prevVal));
        changed = true;
      }
      continue;
    }
    const hasExisting = cookieMap.has(name);
    const prevVal = hasExisting ? cookieMap.get(name) : null;
    if (hasExisting && prevVal === value) continue;

    if (!hasExisting && cookieMap.size >= maxCookies) continue;
    if (enforceBytes) {
      const prevBytes = hasExisting ? cookieEntryByteSize(name, prevVal ?? '') : 0;
      const nextBytes = cookieEntryByteSize(name, value);
      const candidateBytes = currentBytes - prevBytes + nextBytes;
      if (candidateBytes > maxBytes) continue;
      currentBytes = candidateBytes;
    }
    cookieMap.set(name, value);
    changed = true;
  }
  return changed;
}

export function collectManagedHeaderNames(/** @type {Record<string, any> | null | undefined} */ profileIdentities) {
  const names = new Set(['authorization', 'proxy-authorization']);
  if (!profileIdentities || typeof profileIdentities !== 'object') return [...names];
  for (const cred of Object.values(profileIdentities)) {
    for (const [headerName] of normalizeCredentialHeaders(cred?.headers)) {
      names.add(headerName);
    }
  }
  return [...names];
}

function positiveIntOption(/** @type {unknown} */ value, /** @type {number} */ fallback) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

function positiveMsOption(/** @type {unknown} */ value, /** @type {number} */ fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function resolveScope(/** @type {any} */ scope) {
  if (typeof scope === 'string' && scope) {
    return { visitorKey: scope, sessionExp: null };
  }
  if (scope && typeof scope === 'object') {
    const visitorKey = typeof scope.visitorKey === 'string' && scope.visitorKey
      ? scope.visitorKey
      : DEFAULT_VISITOR_KEY;
    const sessionExp = typeof scope.sessionExp === 'number' && Number.isFinite(scope.sessionExp)
      ? scope.sessionExp
      : null;
    return { visitorKey, sessionExp };
  }
  return { visitorKey: DEFAULT_VISITOR_KEY, sessionExp: null };
}

/**
 * 项目级场景身份运行时 Cookie Jar：按 (visitorKey -> identityId) 二级严格隔离，
 * 本机模式默认复用 `visitorKey = 'local'`，公网模式按服务端派生 `visitorKey` 隔离；
 * 内置四重容量硬上限（maxVisitors / maxIdentitiesPerVisitor / maxCookiesPerJar / maxJarBytes）、
 * O(1) LRU 淘汰与闲置 TTL 惰性清扫，并按访客独立跟踪同画板身份切换清存储状态。
 */
/** @param {Record<string, any>} [options] */
export function createIdentityStore(options = {}) {
  const maxVisitors = positiveIntOption(options?.maxVisitors, DEFAULT_IDENTITY_STORE_LIMITS.maxVisitors);
  const maxIdentitiesPerVisitor = positiveIntOption(
    options?.maxIdentitiesPerVisitor,
    DEFAULT_IDENTITY_STORE_LIMITS.maxIdentitiesPerVisitor,
  );
  const maxCookiesPerJar = positiveIntOption(options?.maxCookiesPerJar, DEFAULT_IDENTITY_STORE_LIMITS.maxCookiesPerJar);
  const maxJarBytes = positiveIntOption(options?.maxJarBytes, DEFAULT_IDENTITY_STORE_LIMITS.maxJarBytes);
  const idleTtlMs = positiveMsOption(options?.idleTtlMs, DEFAULT_IDENTITY_STORE_LIMITS.idleTtlMs);
  const sweepIntervalMs = options?.sweepIntervalMs === 0 || options?.sweepIntervalMs === false
    ? 0
    : positiveMsOption(options?.sweepIntervalMs, DEFAULT_IDENTITY_STORE_LIMITS.sweepIntervalMs);
  const maxBoardStates = Math.max(64, maxIdentitiesPerVisitor * 8);
  const currentNow = typeof options?.now === 'function' ? options.now : Date.now;

  // Map<visitorKey, VisitorBucket>（按最近访问维护 Map 插入序实现 O(1) LRU）
  /** @type {Map<string, any>} */
  const visitors = new Map();

  function sweepExpired(ts = currentNow()) {
    let evicted = 0;
    for (const [key, bucket] of visitors) {
      if (bucket.expiresAt <= ts) {
        visitors.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  /** @type {ReturnType<typeof setInterval> | null} */
  let sweepTimer = null;
  if (sweepIntervalMs > 0) {
    sweepTimer = setInterval(() => {
      sweepExpired();
    }, sweepIntervalMs);
    sweepTimer.unref?.();
  }

  function computeExpiresAt(/** @type {number} */ ts, /** @type {number | null} */ sessionExp) {
    const idleDeadline = ts + idleTtlMs;
    return sessionExp !== null ? Math.min(idleDeadline, sessionExp) : idleDeadline;
  }

  /** @param {string} visitorKey @param {{ touch?: boolean, sessionExp?: number | null }} [opts] */
  function getLiveBucket(visitorKey, { touch = false, sessionExp = null } = {}) {
    const bucket = visitors.get(visitorKey);
    if (!bucket) return null;
    const ts = currentNow();
    if (bucket.expiresAt <= ts) {
      visitors.delete(visitorKey);
      return null;
    }
    if (touch) {
      visitors.delete(visitorKey);
      visitors.set(visitorKey, bucket);
      bucket.lastAccessAt = ts;
      if (sessionExp !== null) bucket.sessionExp = sessionExp;
      bucket.expiresAt = computeExpiresAt(ts, bucket.sessionExp);
    }
    return bucket;
  }

  function ensureBucket(/** @type {string} */ visitorKey, /** @type {number | null} */ sessionExp = null) {
    const existing = getLiveBucket(visitorKey, { touch: true, sessionExp });
    if (existing) return existing;
    const ts = currentNow();
    if (visitors.size >= maxVisitors) {
      sweepExpired(ts);
      while (visitors.size >= maxVisitors) {
        const oldestKey = visitors.keys().next().value;
        if (oldestKey === undefined) break;
        visitors.delete(oldestKey);
      }
    }
    const bucket = {
      visitorKey,
      createdAt: ts,
      lastAccessAt: ts,
      sessionExp,
      expiresAt: computeExpiresAt(ts, sessionExp),
      jars: new Map(),
      boardStates: new Map(),
    };
    visitors.set(visitorKey, bucket);
    return bucket;
  }

  function seedCookiesWithLimits(/** @type {unknown} */ rawCookies) {
    const normalized = normalizeCredentialCookies(rawCookies);
    const cookies = new Map();
    let byteSize = 0;
    for (const [name, value] of normalized) {
      if (cookies.size >= maxCookiesPerJar) break;
      const entryBytes = cookieEntryByteSize(name, value);
      if (byteSize + entryBytes > maxJarBytes) continue;
      cookies.set(name, value);
      byteSize += entryBytes;
    }
    return { cookies, byteSize };
  }

  function ensureJar(/** @type {any} */ bucket, /** @type {string} */ identityId, /** @type {Record<string, any> | null | undefined} */ profileIdentities) {
    const cred = profileIdentities && Object.hasOwn(profileIdentities, identityId)
      ? profileIdentities[identityId]
      : null;
    const configHash = credentialConfigHash(cred);
    let entry = bucket.jars.get(identityId);
    if (entry && entry.configHash === configHash) {
      bucket.jars.delete(identityId);
      bucket.jars.set(identityId, entry);
      return { entry, cred };
    }
    if (entry) {
      bucket.jars.delete(identityId);
    } else if (bucket.jars.size >= maxIdentitiesPerVisitor) {
      const oldestIdentityId = bucket.jars.keys().next().value;
      if (oldestIdentityId !== undefined) bucket.jars.delete(oldestIdentityId);
    }
    const { cookies, byteSize } = seedCookiesWithLimits(cred?.cookies);
    entry = { configHash, cookies, byteSize };
    bucket.jars.set(identityId, entry);
    return { entry, cred };
  }

  function cookieNamesFor(/** @type {any} */ bucket, /** @type {string | null} */ identityId, /** @type {Record<string, any> | null | undefined} */ profileIdentities) {
    const names = new Set();
    if (!identityId || !isValidIdentityId(identityId)) return names;
    const jar = bucket.jars.get(identityId);
    if (jar) {
      for (const name of jar.cookies.keys()) names.add(name);
    }
    const cred = profileIdentities && Object.hasOwn(profileIdentities, identityId)
      ? profileIdentities[identityId]
      : null;
    for (const name of normalizeCredentialCookies(cred?.cookies).keys()) {
      names.add(name);
    }
    return names;
  }

  function clearBucketIdentity(/** @type {any} */ bucket, /** @type {string | null | undefined} */ identityId) {
    if (identityId) {
      const jar = bucket.jars.get(identityId);
      for (const state of bucket.boardStates.values()) {
        if (state.identityId === identityId) {
          if (jar) {
            for (const name of jar.cookies.keys()) state.staleCookies.add(name);
          }
          state.pendingReset = true;
        }
      }
      bucket.jars.delete(identityId);
    } else {
      for (const state of bucket.boardStates.values()) {
        const jar = state.identityId ? bucket.jars.get(state.identityId) : null;
        if (jar) {
          for (const name of jar.cookies.keys()) state.staleCookies.add(name);
        }
        state.pendingReset = true;
      }
      bucket.jars.clear();
    }
  }

  return {
    prepareUpstream(/** @type {string | null | undefined} */ identityId, /** @type {Record<string, any> | null | undefined} */ profileIdentities, /** @type {any} */ scope) {
      if (!identityId || !isValidIdentityId(identityId)) return null;
      const { visitorKey, sessionExp } = resolveScope(scope);
      const bucket = ensureBucket(visitorKey, sessionExp);
      const { entry, cred } = ensureJar(bucket, identityId, profileIdentities);
      return {
        identityId,
        visitorKey,
        cookieHeader: formatCookieHeader(entry.cookies),
        headers: normalizeCredentialHeaders(cred?.headers),
        managedHeaderNames: collectManagedHeaderNames(profileIdentities),
      };
    },
    recordSetCookies(/** @type {string | null | undefined} */ identityId, /** @type {any} */ setCookieHeaders, /** @type {Record<string, any> | null | undefined} */ profileIdentities, /** @type {any} */ scope) {
      if (!identityId || !isValidIdentityId(identityId)) return false;
      const { visitorKey, sessionExp } = resolveScope(scope);
      const bucket = ensureBucket(visitorKey, sessionExp);
      const { entry } = ensureJar(bucket, identityId, profileIdentities);
      const changed = applySetCookieToJar(entry.cookies, setCookieHeaders, {
        maxCookies: maxCookiesPerJar,
        maxBytes: maxJarBytes,
        now: currentNow,
      });
      if (changed) entry.byteSize = measureCookieMapBytes(entry.cookies);
      return changed;
    },
    observeBoardIdentity(/** @type {string} */ boardId, /** @type {string | null | undefined} */ nextIdentityId, /** @type {Record<string, any> | null | undefined} */ profileIdentities, /** @type {any} */ scope) {
      if (!boardId) return;
      const { visitorKey, sessionExp } = resolveScope(scope);
      const bucket = ensureBucket(visitorKey, sessionExp);
      const normalizedNext = nextIdentityId && isValidIdentityId(nextIdentityId) ? nextIdentityId : null;
      const nextCred = normalizedNext && profileIdentities && Object.hasOwn(profileIdentities, normalizedNext)
        ? profileIdentities[normalizedNext]
        : null;
      const nextHash = credentialConfigHash(nextCred);
      const prev = bucket.boardStates.get(boardId);
      if (!prev) {
        if (bucket.boardStates.size >= maxBoardStates) {
          const oldestBoardId = bucket.boardStates.keys().next().value;
          if (oldestBoardId !== undefined) bucket.boardStates.delete(oldestBoardId);
        }
        bucket.boardStates.set(boardId, {
          identityId: normalizedNext,
          configHash: nextHash,
          pendingReset: false,
          staleCookies: new Set(),
        });
        return;
      }
      bucket.boardStates.delete(boardId);
      bucket.boardStates.set(boardId, prev);
      if (prev.identityId !== normalizedNext || (normalizedNext && prev.configHash !== nextHash)) {
        for (const name of cookieNamesFor(bucket, prev.identityId, profileIdentities)) {
          prev.staleCookies.add(name);
        }
        prev.identityId = normalizedNext;
        prev.configHash = nextHash;
        prev.pendingReset = true;
      }
    },
    consumeBoardStorageReset(/** @type {string} */ boardId, /** @type {any} */ scope) {
      if (!boardId) return null;
      const { visitorKey, sessionExp } = resolveScope(scope);
      const bucket = getLiveBucket(visitorKey, { touch: true, sessionExp });
      if (!bucket) return null;
      const state = bucket.boardStates.get(boardId);
      if (!state?.pendingReset) return null;
      const expireCookieNames = [...state.staleCookies].sort();
      state.pendingReset = false;
      state.staleCookies.clear();
      return { clearStorage: true, expireCookieNames };
    },
    evictVisitor(/** @type {unknown} */ visitorKey) {
      if (typeof visitorKey !== 'string' || !visitorKey) return false;
      return visitors.delete(visitorKey);
    },
    hasVisitor(/** @type {unknown} */ visitorKey) {
      if (typeof visitorKey !== 'string' || !visitorKey) return false;
      return Boolean(getLiveBucket(visitorKey, { touch: false }));
    },
    clear(/** @type {string | null | undefined} */ identityId, /** @type {any} */ scope) {
      if (!identityId && scope === undefined) {
        visitors.clear();
        return;
      }
      if (scope !== undefined) {
        const { visitorKey } = resolveScope(scope);
        const bucket = getLiveBucket(visitorKey, { touch: false });
        if (bucket) clearBucketIdentity(bucket, identityId);
        return;
      }
      for (const bucket of visitors.values()) {
        clearBucketIdentity(bucket, identityId);
      }
    },
    snapshotCookieNames(/** @type {string} */ identityId, /** @type {any} */ scope) {
      const { visitorKey } = resolveScope(scope);
      const bucket = getLiveBucket(visitorKey, { touch: false });
      const entry = bucket?.jars.get(identityId);
      return entry ? [...entry.cookies.keys()].sort() : [];
    },
    sweep(/** @type {number} */ ts) {
      return sweepExpired(ts);
    },
    size() {
      sweepExpired();
      return visitors.size;
    },
    stats() {
      sweepExpired();
      let totalJars = 0;
      let totalCookies = 0;
      let totalBytes = 0;
      for (const bucket of visitors.values()) {
        totalJars += bucket.jars.size;
        for (const jar of bucket.jars.values()) {
          totalCookies += jar.cookies.size;
          totalBytes += jar.byteSize;
        }
      }
      return {
        visitors: visitors.size,
        totalJars,
        totalCookies,
        totalBytes,
        limits: {
          maxVisitors,
          maxIdentitiesPerVisitor,
          maxCookiesPerJar,
          maxJarBytes,
          idleTtlMs,
        },
      };
    },
    close() {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      visitors.clear();
    },
  };
}
