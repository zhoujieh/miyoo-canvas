// @ts-check
import { projectSlugFromLocation } from '../canvas/project-path.mjs';
import { boardIdFromSnapshotKey } from './snapshot-cache.mjs';

export const SNAPSHOT_STORE_DB_NAME = 'miyoo-board-snapshots';
export const SNAPSHOT_STORE_NAME = 'snapshots';
export const SNAPSHOT_STORE_DB_VERSION = 1;
export const SNAPSHOT_FORMAT_VERSION = 3;
export const SNAPSHOT_STORE_MAX_ENTRIES = 150;
export const SNAPSHOT_STORE_MAX_BYTES = 80 * 1024 * 1024;
export const SNAPSHOT_STORE_TTL_MS = 24 * 60 * 60 * 1000;
export const LOCAL_SNAPSHOT_STALE_MS = 30 * 60 * 1000;
export const PUBLIC_SNAPSHOT_STALE_MS = 6 * 60 * 60 * 1000;

export function normalizeStoredSnapshotQuality(/** @type {any} */ quality) {
  return quality === 'partial' ? 'partial' : 'good';
}

function isCurrentSnapshotFormat(/** @type {any} */ record) {
  const version = Number(record?.formatVersion ?? 1);
  return Number.isFinite(version) && version >= SNAPSHOT_FORMAT_VERSION;
}

const SESSION_KEY_PREFIX = 'miyoo-snapshot-aes:';
const AUTH_EPOCH_PREFIX = 'miyoo-snapshot-auth-epoch:';
const VIEWER_SCOPE_PREFIX = 'miyoo-snapshot-viewer-scope:';
const AES_KEY_BYTES = 32;
const AES_IV_BYTES = 12;

export function defaultOrigin() {
  try {
    return typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
  } catch {
    return '';
  }
}

export function defaultProjectSlug() {
  try {
    return projectSlugFromLocation() || 'default';
  } catch {
    return 'default';
  }
}

export function defaultSessionStorage() {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : undefined;
  } catch {
    return undefined;
  }
}

export function defaultLocalStorage() {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

function defaultIndexedDB() {
  try {
    return typeof globalThis !== 'undefined' ? globalThis.indexedDB : undefined;
  } catch {
    return undefined;
  }
}

function defaultCrypto() {
  try {
    return typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  } catch {
    return undefined;
  }
}

function encodeBase64(/** @type {any} */ bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function decodeBase64(/** @type {any} */ text) {
  if (typeof text !== 'string' || !text) return null;
  try {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function toHex(/** @type {any} */ buffer, maxBytes = 8) {
  const bytes = new Uint8Array(buffer);
  const len = Math.min(bytes.length, maxBytes);
  let hex = '';
  for (let i = 0; i < len; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

async function blobToArrayBuffer(/** @type {any} */ input) {
  if (!input) return null;
  if (input instanceof ArrayBuffer) return input;
  if (ArrayBuffer.isView(input)) {
    return input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
  }
  if (typeof input.arrayBuffer === 'function') {
    return input.arrayBuffer();
  }
  return null;
}

/**
 * 构建持久化快照分桶信息，确保跨站点、跨项目、跨模式、跨访客与跨登录代际严格隔离防串图。
 */
export function buildPersistentSnapshotBucket(/** @type {any} */ {
  origin = defaultOrigin(),
  projectSlug = defaultProjectSlug(),
  isPublicReview = false,
  viewerScope = '',
  authEpoch = 0,
} = {}) {
  const normOrigin = typeof origin === 'string' ? origin : '';
  const normSlug = typeof projectSlug === 'string' && projectSlug ? projectSlug : 'default';
  const projectKey = `${normOrigin}\0${normSlug}`;
  const mode = isPublicReview ? 'public' : 'local';
  const normViewer = typeof viewerScope === 'string' && viewerScope.trim() ? viewerScope.trim() : '';
  const viewer = isPublicReview ? (normViewer || 'anonymous') : 'local';
  const epoch = Number.isFinite(authEpoch) && authEpoch >= 0 ? Math.floor(authEpoch) : 0;
  return {
    origin: normOrigin,
    projectSlug: normSlug,
    projectKey,
    mode,
    viewer,
    authEpoch: epoch,
    isPublicReview: Boolean(isPublicReview),
    bucket: `${projectKey}\0${mode}\0${viewer}\0${epoch}`,
  };
}

/**
 * 构建带严格分桶前缀的持久化快照主键：`origin + projectSlug + mode + viewerScope + authEpoch + boardSnapshotKey`。
 */
export function buildPersistentSnapshotId(/** @type {any} */ context, /** @type {any} */ snapshotKey) {
  const info = buildPersistentSnapshotBucket(context);
  return `${info.bucket}\0${snapshotKey ?? ''}`;
}

/**
 * 判断持久化快照是否已超龄（本地 > 30 分钟，公网 > 6 小时）。
 * 超龄快照仍可 0ms 展示旧图，但允许画板进入视口时挂载一次活页静默刷新覆盖。
 */
export function isSnapshotStale(/** @type {any} */ capturedAt, /** @type {any} */ {
  isPublicReview = false,
  now = Date.now(),
  staleMs,
} = {}) {
  if (!Number.isFinite(capturedAt)) return false;
  const threshold = Number.isFinite(staleMs)
    ? staleMs
    : (isPublicReview ? PUBLIC_SNAPSHOT_STALE_MS : LOCAL_SNAPSHOT_STALE_MS);
  return (now - capturedAt) > threshold;
}

/**
 * 异步 IDB 回填竞态守卫：仅当画板 activeCaptureKey 未漂移且尚无更新的活页截图被采纳时允许采用旧图。
 */
export function canAdoptHydratedSnapshot(/** @type {any} */ {
  activeKey,
  currentActiveKey,
  hydrateSeq,
  adoptedSeq,
  hasCurrentImage = false,
  cancelled = false,
}) {
  if (cancelled || !activeKey || currentActiveKey !== activeKey) return false;
  if (hasCurrentImage) return false;
  return adoptedSeq < hydrateSeq;
}

export function readStoredAuthEpoch(/** @type {any} */ storage, /** @type {any} */ projectKey, /** @type {any} */ isPublicReview) {
  if (!storage || !projectKey) return 0;
  try {
    const raw = storage.getItem(`${AUTH_EPOCH_PREFIX}${projectKey}:${isPublicReview ? 'public' : 'local'}`);
    const parsed = Number.parseInt(raw ?? '', 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export function writeStoredAuthEpoch(/** @type {any} */ storage, /** @type {any} */ projectKey, /** @type {any} */ isPublicReview, /** @type {any} */ epoch) {
  if (!storage || !projectKey) return;
  try {
    storage.setItem(`${AUTH_EPOCH_PREFIX}${projectKey}:${isPublicReview ? 'public' : 'local'}`, String(epoch));
  } catch {
    // 存储被禁用或配额满时静默退回当前内存代际，不中断主流程。
  }
}

export function readStoredViewerScope(/** @type {any} */ storage, /** @type {any} */ projectKey) {
  if (!storage || !projectKey) return '';
  try {
    const raw = storage.getItem(`${VIEWER_SCOPE_PREFIX}${projectKey}`);
    return typeof raw === 'string' ? raw.trim() : '';
  } catch {
    return '';
  }
}

export function writeStoredViewerScope(/** @type {any} */ storage, /** @type {any} */ projectKey, /** @type {any} */ viewer) {
  if (!storage || !projectKey || !viewer) return;
  try {
    storage.setItem(`${VIEWER_SCOPE_PREFIX}${projectKey}`, viewer);
  } catch {
    // sessionStorage 不可写时静默忽略，仍保留内存态检测。
  }
}

/**
 * 统一清理当前项目的持久化快照与公网会话密钥（用于 401 退回口令页或换口令重登）。
 */
export async function clearProjectPersistentSnapshots(/** @type {any} */ {
  origin = defaultOrigin(),
  projectSlug = defaultProjectSlug(),
  isPublicReview = true,
  store = null,
  sessionStorage = defaultSessionStorage(),
  indexedDB = defaultIndexedDB(),
  crypto = defaultCrypto(),
} = {}) {
  const info = buildPersistentSnapshotBucket({
    origin,
    projectSlug,
    isPublicReview,
    viewerScope: '',
    authEpoch: 0,
  });
  if (sessionStorage) {
    try {
      sessionStorage.removeItem(`${SESSION_KEY_PREFIX}${info.projectKey}`);
      sessionStorage.removeItem(`${VIEWER_SCOPE_PREFIX}${info.projectKey}`);
      sessionStorage.removeItem(`${AUTH_EPOCH_PREFIX}${info.projectKey}:public`);
    } catch {
      // sessionStorage 不可访问时静默忽略。
    }
  }
  const targetStore = store ?? createSnapshotStore({ indexedDB, crypto, sessionStorage });
  try {
    targetStore.rotateSessionKey({ context: info });
    await targetStore.clearProject({ context: info });
  } catch {
    // IDB 清理失败时静默降级，不阻断鉴权主流程。
  } finally {
    if (!store) {
      await targetStore.close?.().catch?.(() => {});
    }
  }
}

function requestPromise(/** @type {any} */ request) {
  return new Promise((/** @type {any} */ resolve, /** @type {any} */ reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(/** @type {any} */ tx) {
  return new Promise((/** @type {any} */ resolve, /** @type {any} */ reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

/**
 * 创建基于 IndexedDB 的双模式浏览器持久化快照存储：
 * - 本地模式：明文存取 Blob（ArrayBuffer + mime）+ capturedAt + 24h TTL；
 * - 公网评审模式：自动经 sessionStorage 256-bit 密钥 + WebCrypto AES-GCM 加密存取，
 *   刷新同标签页 0ms 解密秒开，关闭/换会话后密钥失效自动清理不可读密文；
 * - 容量裁剪：LRU 上限 150 张 / 总字节 <= 80MB，写入时自动清理过期（>24h）与最久未读记录；
 * - 任何环境不支持或存储被禁用时静默降级为无持久化（零报错）。
 */
export function createSnapshotStore(/** @type {any} */ {
  indexedDB = defaultIndexedDB(),
  crypto = defaultCrypto(),
  sessionStorage = defaultSessionStorage(),
  now = () => Date.now(),
  dbName = SNAPSHOT_STORE_DB_NAME,
  maxEntries = SNAPSHOT_STORE_MAX_ENTRIES,
  maxBytes = SNAPSHOT_STORE_MAX_BYTES,
  ttlMs = SNAPSHOT_STORE_TTL_MS,
} = {}) {
  /** @type {any} */
  let dbPromise = null;
  let dbDisabled = false;
  const cachedKeys = new Map();
  const ephemeralRawKeys = new Map();

  function openDb() {
    if (dbDisabled || !indexedDB || typeof indexedDB.open !== 'function') return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((/** @type {any} */ resolve) => {
      try {
        const req = indexedDB.open(dbName, SNAPSHOT_STORE_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(SNAPSHOT_STORE_NAME)) {
            db.createObjectStore(SNAPSHOT_STORE_NAME, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            try { db.close(); } catch { /* 静默关闭旧连接 */ }
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          dbDisabled = true;
          dbPromise = null;
          resolve(null);
        };
      } catch {
        dbDisabled = true;
        dbPromise = null;
        resolve(null);
      }
    });
    return dbPromise;
  }

  async function resolveSessionKey(/** @type {any} */ projectKey, /** @type {any} */ { createIfMissing = true } = {}) {
    if (!crypto?.subtle || typeof crypto.getRandomValues !== 'function') return null;
    const storageKey = `${SESSION_KEY_PREFIX}${projectKey}`;
    let rawB64 = null;
    if (sessionStorage) {
      try {
        rawB64 = sessionStorage.getItem(storageKey);
      } catch {
        rawB64 = null;
      }
    }
    if (!rawB64 && ephemeralRawKeys.has(projectKey)) {
      rawB64 = ephemeralRawKeys.get(projectKey);
    }
    let rawBytes = decodeBase64(rawB64);
    if (!rawBytes || rawBytes.byteLength !== AES_KEY_BYTES) {
      if (!createIfMissing) return null;
      rawBytes = crypto.getRandomValues(new Uint8Array(AES_KEY_BYTES));
      rawB64 = encodeBase64(rawBytes);
      ephemeralRawKeys.set(projectKey, rawB64);
      if (sessionStorage) {
        try {
          sessionStorage.setItem(storageKey, rawB64);
        } catch {
          // sessionStorage 不可写时保留当前标签页内存密钥。
        }
      }
    } else {
      ephemeralRawKeys.set(projectKey, rawB64);
    }
    const cached = cachedKeys.get(projectKey);
    if (cached && cached.rawB64 === rawB64) return cached;
    try {
      const cryptoKey = await crypto.subtle.importKey(
        'raw',
        rawBytes,
        { name: 'AES-GCM' },
        false,
        ['encrypt', 'decrypt'],
      );
      const digest = await crypto.subtle.digest('SHA-256', rawBytes);
      const entry = { rawB64, cryptoKey, keyId: toHex(digest, 8) };
      cachedKeys.set(projectKey, entry);
      return entry;
    } catch {
      return null;
    }
  }

  async function deleteIds(/** @type {any} */ db, /** @type {any} */ ids) {
    if (!db || !ids.length) return;
    try {
      const tx = db.transaction(SNAPSHOT_STORE_NAME, 'readwrite');
      const store = tx.objectStore(SNAPSHOT_STORE_NAME);
      for (const id of ids) store.delete(id);
      await transactionDone(tx);
    } catch {
      // 清理失败静默忽略，等待下次写入或读取时重试。
    }
  }

  async function getAllRecords(/** @type {any} */ db) {
    if (!db) return [];
    try {
      const tx = db.transaction(SNAPSHOT_STORE_NAME, 'readonly');
      const store = tx.objectStore(SNAPSHOT_STORE_NAME);
      const all = await requestPromise(store.getAll());
      return Array.isArray(all) ? all : [];
    } catch {
      return [];
    }
  }

  return {
    async set(/** @type {any} */ snapshotKey, /** @type {any} */ blob, /** @type {any} */ { capturedAt = now(), quality = 'good', context = {} } = {}) {
      if (quality === 'bad') return false;
      const boardId = boardIdFromSnapshotKey(snapshotKey);
      if (!boardId) return false;
      const db = await openDb();
      if (!db) return false;
      const plainBuffer = await blobToArrayBuffer(blob);
      if (!plainBuffer || plainBuffer.byteLength <= 0 || plainBuffer.byteLength > maxBytes) return false;

      const info = buildPersistentSnapshotBucket(context);
      const normalizedQuality = normalizeStoredSnapshotQuality(quality);
      const mime = (typeof blob?.type === 'string' && blob.type) ? blob.type : 'image/webp';
      const id = `${info.bucket}\0${snapshotKey}`;
      let payload;

      if (info.isPublicReview) {
        // 公网评审模式严禁明文落盘；WebCrypto 不可用时直接跳过持久化。
        const sessionKey = await resolveSessionKey(info.projectKey, { createIfMissing: true });
        if (!sessionKey) return false;
        try {
          const iv = crypto.getRandomValues(new Uint8Array(AES_IV_BYTES));
          const ciphertext = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv },
            sessionKey.cryptoKey,
            plainBuffer,
          );
          if (ciphertext.byteLength > maxBytes) return false;
          payload = {
            encrypted: true,
            keyId: sessionKey.keyId,
            iv,
            ciphertext,
            bytes: ciphertext.byteLength,
          };
        } catch {
          return false;
        }
      } else {
        payload = {
          encrypted: false,
          data: plainBuffer,
          bytes: plainBuffer.byteLength,
        };
      }

      const record = {
        id,
        formatVersion: SNAPSHOT_FORMAT_VERSION,
        projectKey: info.projectKey,
        bucket: info.bucket,
        boardId,
        snapshotKey,
        capturedAt,
        lastReadAt: capturedAt,
        ttlMs,
        mime,
        quality: normalizedQuality,
        ...payload,
      };

      try {
        const tx = db.transaction(SNAPSHOT_STORE_NAME, 'readwrite');
        const store = tx.objectStore(SNAPSHOT_STORE_NAME);
        store.put(record);
        const all = await requestPromise(store.getAll());
        const currentNow = now();
        const alive = [];
        for (const item of all ?? []) {
          if (!item?.id) continue;
          const itemTtl = Number.isFinite(item.ttlMs) ? item.ttlMs : ttlMs;
          if (!isCurrentSnapshotFormat(item) || (currentNow - (item.capturedAt ?? 0)) > itemTtl) {
            store.delete(item.id);
          } else {
            alive.push(item);
          }
        }
        let totalBytes = alive.reduce((/** @type {any} */ sum, /** @type {any} */ item) => sum + (item.bytes ?? 0), 0);
        if (alive.length > maxEntries || totalBytes > maxBytes) {
          const evictable = alive
            .filter((/** @type {any} */ item) => item.id !== id)
            .sort((/** @type {any} */ a, /** @type {any} */ b) => (a.lastReadAt ?? a.capturedAt ?? 0) - (b.lastReadAt ?? b.capturedAt ?? 0));
          let count = alive.length;
          for (const victim of evictable) {
            if (count <= maxEntries && totalBytes <= maxBytes) break;
            store.delete(victim.id);
            count -= 1;
            totalBytes -= (victim.bytes ?? 0);
          }
        }
        await transactionDone(tx);
        return true;
      } catch {
        return false;
      }
    },

    async get(/** @type {any} */ snapshotKey, /** @type {any} */ { context = {} } = {}) {
      if (!snapshotKey) return null;
      const db = await openDb();
      if (!db) return null;
      const info = buildPersistentSnapshotBucket(context);
      const id = `${info.bucket}\0${snapshotKey}`;
      let record;
      try {
        const tx = db.transaction(SNAPSHOT_STORE_NAME, 'readonly');
        record = await requestPromise(tx.objectStore(SNAPSHOT_STORE_NAME).get(id));
      } catch {
        return null;
      }
      if (!record) return null;
      const currentNow = now();
      const itemTtl = Number.isFinite(record.ttlMs) ? record.ttlMs : ttlMs;
      if (!isCurrentSnapshotFormat(record) || (currentNow - (record.capturedAt ?? 0)) > itemTtl) {
        await deleteIds(db, [id]);
        return null;
      }

      let plainBuffer = null;
      if (info.isPublicReview) {
        if (!record.encrypted || !record.iv || !record.ciphertext) {
          await deleteIds(db, [id]);
          return null;
        }
        const sessionKey = await resolveSessionKey(info.projectKey, { createIfMissing: false });
        if (!sessionKey || (record.keyId && record.keyId !== sessionKey.keyId)) {
          await deleteIds(db, [id]);
          return null;
        }
        try {
          plainBuffer = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: record.iv },
            sessionKey.cryptoKey,
            record.ciphertext,
          );
        } catch {
          // 会话密钥已换或密文损坏：自动清理旧加密记录，绝不报错。
          await deleteIds(db, [id]);
          return null;
        }
      } else {
        if (record.encrypted || !record.data) return null;
        plainBuffer = record.data;
      }

      // 刷新最近读取时间戳供 LRU 排序，单条更新失败时静默忽略不影响返回。
      try {
        const tx = db.transaction(SNAPSHOT_STORE_NAME, 'readwrite');
        tx.objectStore(SNAPSHOT_STORE_NAME).put({ ...record, lastReadAt: currentNow });
        await transactionDone(tx);
      } catch {
        // 忽略只读更新失败。
      }

      return {
        blob: new Blob([plainBuffer], { type: record.mime || 'image/webp' }),
        capturedAt: record.capturedAt ?? currentNow,
        quality: normalizeStoredSnapshotQuality(record.quality),
      };
    },

    async listSnapshotMeta(/** @type {any} */ { context = {} } = {}) {
      /** @type {any[]} */
      const entries = [];
      const db = await openDb();
      if (!db) return entries;
      const info = buildPersistentSnapshotBucket(context);
      const sessionKey = info.isPublicReview
        ? await resolveSessionKey(info.projectKey, { createIfMissing: false })
        : null;
      const all = await getAllRecords(db);
      const currentNow = now();
      const staleOrBrokenIds = [];
      for (const item of all) {
        if (!item?.id) continue;
        const itemTtl = Number.isFinite(item.ttlMs) ? item.ttlMs : ttlMs;
        if (!isCurrentSnapshotFormat(item) || (currentNow - (item.capturedAt ?? 0)) > itemTtl) {
          staleOrBrokenIds.push(item.id);
          continue;
        }
        if (item.bucket !== info.bucket) continue;
        if (info.isPublicReview) {
          if (!item.encrypted || !sessionKey || (item.keyId && item.keyId !== sessionKey.keyId)) {
            staleOrBrokenIds.push(item.id);
            continue;
          }
        } else if (item.encrypted) {
          continue;
        }
        entries.push({
          boardId: item.boardId,
          snapshotKey: item.snapshotKey,
          capturedAt: item.capturedAt ?? 0,
          quality: normalizeStoredSnapshotQuality(item.quality),
        });
      }
      if (staleOrBrokenIds.length) await deleteIds(db, staleOrBrokenIds);
      return entries;
    },

    async listBoardStates(/** @type {any} */ { context = {} } = {}) {
      const result = new Map();
      const entries = await this.listSnapshotMeta({ context });
      for (const item of entries) {
        const prev = result.get(item.boardId);
        if (prev === undefined || item.capturedAt > prev) result.set(item.boardId, item.capturedAt);
      }
      return result;
    },

    async deleteByBoard(/** @type {any} */ boardId, /** @type {any} */ { context = {} } = {}) {
      if (!boardId) return 0;
      const db = await openDb();
      if (!db) return 0;
      const info = buildPersistentSnapshotBucket(context);
      const all = await getAllRecords(db);
      const ids = all
        .filter((/** @type {any} */ item) => item?.projectKey === info.projectKey && item.boardId === boardId)
        .map((/** @type {any} */ item) => item.id);
      if (ids.length) await deleteIds(db, ids);
      return ids.length;
    },

    async clearProject(/** @type {any} */ { context = {} } = {}) {
      const db = await openDb();
      if (!db) return 0;
      const info = buildPersistentSnapshotBucket(context);
      const all = await getAllRecords(db);
      const ids = all
        .filter((/** @type {any} */ item) => item?.projectKey === info.projectKey)
        .map((/** @type {any} */ item) => item.id);
      if (ids.length) await deleteIds(db, ids);
      return ids.length;
    },

    rotateSessionKey(/** @type {any} */ { context = {} } = {}) {
      const info = buildPersistentSnapshotBucket(context);
      cachedKeys.delete(info.projectKey);
      ephemeralRawKeys.delete(info.projectKey);
      if (sessionStorage) {
        try {
          sessionStorage.removeItem(`${SESSION_KEY_PREFIX}${info.projectKey}`);
        } catch {
          // 忽略 storage 不可访问。
        }
      }
    },

    async close() {
      const db = dbPromise ? await dbPromise : null;
      dbPromise = null;
      if (db) {
        try { db.close(); } catch { /* 静默关闭 */ }
      }
    },
  };
}
