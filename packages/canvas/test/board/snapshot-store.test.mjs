import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  LOCAL_SNAPSHOT_STALE_MS,
  PUBLIC_SNAPSHOT_STALE_MS,
  SNAPSHOT_STORE_MAX_BYTES,
  SNAPSHOT_STORE_MAX_ENTRIES,
  SNAPSHOT_STORE_NAME,
  SNAPSHOT_STORE_TTL_MS,
  buildPersistentSnapshotBucket,
  buildPersistentSnapshotId,
  canAdoptHydratedSnapshot,
  clearProjectPersistentSnapshots,
  createBoardSnapshotController,
  createSnapshotStore,
  isSnapshotStale,
} from '../../src/board/snapshot-store.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
    clear: () => map.clear(),
    _map: map,
  };
}

/**
 * 轻量级内存 IndexedDB 夹具，完整模拟 open / onupgradeneeded / transaction / get / put / delete / getAll。
 */
function createFakeIndexedDB() {
  const databases = new Map();

  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  }

  return {
    _databases: databases,
    open(name) {
      const req = { result: undefined, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        let stores = databases.get(name);
        const created = !stores;
        if (!stores) {
          stores = new Map();
          databases.set(name, stores);
        }
        const db = {
          objectStoreNames: { contains: storeName => stores.has(storeName) },
          createObjectStore: storeName => {
            if (!stores.has(storeName)) stores.set(storeName, new Map());
            return {};
          },
          close() {},
          transaction(storeName) {
            const tx = { oncomplete: null, onerror: null, onabort: null };
            const table = stores.get(storeName);
            let pending = 0;
            let scheduledComplete = false;
            const maybeComplete = () => {
              if (pending === 0 && !scheduledComplete) {
                scheduledComplete = true;
                queueMicrotask(() => tx.oncomplete?.());
              }
            };
            const wrap = fn => {
              pending += 1;
              const opReq = { result: undefined, error: null, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                try {
                  opReq.result = fn();
                  opReq.onsuccess?.({ target: opReq });
                } catch (err) {
                  opReq.error = err;
                  opReq.onerror?.({ target: opReq });
                  tx.error = err;
                  tx.onerror?.({ target: tx });
                } finally {
                  pending -= 1;
                  maybeComplete();
                }
              });
              return opReq;
            };
            queueMicrotask(() => maybeComplete());
            return {
              ...tx,
              set oncomplete(fn) { tx.oncomplete = fn; },
              get oncomplete() { return tx.oncomplete; },
              set onerror(fn) { tx.onerror = fn; },
              get onerror() { return tx.onerror; },
              set onabort(fn) { tx.onabort = fn; },
              get onabort() { return tx.onabort; },
              objectStore() {
                return {
                  get: key => wrap(() => table.get(key)),
                  put: value => wrap(() => { table.set(value.id, structuredClone(value)); return value.id; }),
                  delete: key => wrap(() => { table.delete(key); }),
                  getAll: () => wrap(() => [...table.values()].map(item => structuredClone(item))),
                };
              },
            };
          },
        };
        req.result = db;
        if (created) req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
}

function getRawRecords(fakeIdb, dbName = 'miyoo-board-snapshots') {
  const table = fakeIdb._databases.get(dbName)?.get(SNAPSHOT_STORE_NAME);
  return table ? [...table.values()] : [];
}

function makeBlob(text, type = 'image/webp') {
  return new Blob([new TextEncoder().encode(text)], { type });
}

describe('snapshot-store 持久化读写与加密隔离（#198）', () => {
  test('[持久化] snapshot-store：本地模式明文读写往返，IDB 不可用时静默降级零报错', async () => {
    const fakeIdb = createFakeIndexedDB();
    let clock = 10_000;
    const store = createSnapshotStore({ indexedDB: fakeIdb, now: () => clock });
    const context = { origin: 'http://127.0.0.1:47631', projectSlug: 'shop', isPublicReview: false, authEpoch: 0 };
    const key = 'home\0["http://app.local/"]';

    const ok = await store.set(key, makeBlob('local-webp-bytes'), { context });
    assert.equal(ok, true);
    const raw = getRawRecords(fakeIdb);
    assert.equal(raw.length, 1);
    assert.equal(raw[0].encrypted, false);
    assert.equal(raw[0].capturedAt, 10_000);

    const loaded = await store.get(key, { context });
    assert.ok(loaded);
    assert.equal(loaded.capturedAt, 10_000);
    assert.equal(await loaded.blob.text(), 'local-webp-bytes');
    assert.equal(loaded.blob.type, 'image/webp');

    // IDB 不可用或抛错时静默降级纯内存，零报错。
    const disabledStore = createSnapshotStore({ indexedDB: undefined });
    assert.equal(await disabledStore.set(key, makeBlob('x'), { context }), false);
    assert.equal(await disabledStore.get(key, { context }), null);
    assert.equal((await disabledStore.listBoardStates({ context })).size, 0);
  });

  test('[鉴权] snapshot-store：公网模式 AES-GCM 加密读写，换 sessionStorage 密钥后不可读且自动清理', async () => {
    const fakeIdb = createFakeIndexedDB();
    const sessionA = createMemoryStorage();
    const clock = 50_000;
    const context = {
      origin: 'https://canvas.example.com',
      projectSlug: 'demo',
      isPublicReview: true,
      viewerScope: 'reviewer-1',
      authEpoch: 0,
    };
    const key = 'cart\0["https://p--web--demo.example.com/cart"]';
    const secretPayload = 'PRIVATE-REVIEW-SCREENSHOT-PAYLOAD-12345';

    const storeA = createSnapshotStore({ indexedDB: fakeIdb, sessionStorage: sessionA, now: () => clock });
    assert.equal(await storeA.set(key, makeBlob(secretPayload), { context }), true);

    // 落盘记录必须是密文，绝不含明文数据。
    const raw = getRawRecords(fakeIdb);
    assert.equal(raw.length, 1);
    assert.equal(raw[0].encrypted, true);
    assert.equal(raw[0].data, undefined);
    assert.ok(raw[0].iv instanceof Uint8Array && raw[0].iv.byteLength === 12);
    assert.ok(raw[0].ciphertext instanceof ArrayBuffer);
    assert.equal(new TextDecoder().decode(raw[0].ciphertext).includes(secretPayload), false);

    // 同一标签页刷新（保留 sessionStorage 密钥）：0ms 解密还原原文。
    const storeReloaded = createSnapshotStore({ indexedDB: fakeIdb, sessionStorage: sessionA, now: () => clock + 1000 });
    const reloaded = await storeReloaded.get(key, { context });
    assert.ok(reloaded);
    assert.equal(await reloaded.blob.text(), secretPayload);
    const listed = await storeReloaded.listBoardStates({ context });
    assert.equal(listed.get('cart'), clock);

    // 更换会话/清空 sessionStorage 密钥：无法解密且自动清理旧加密记录。
    const sessionB = createMemoryStorage();
    const storeNewSession = createSnapshotStore({ indexedDB: fakeIdb, sessionStorage: sessionB, now: () => clock + 2000 });
    assert.equal(await storeNewSession.get(key, { context }), null);
    assert.equal(getRawRecords(fakeIdb).length, 0, '无法解密的旧加密记录必须自动清理');

    // WebCrypto 不可用时，公网模式严禁降级写明文。
    const noCryptoStore = createSnapshotStore({ indexedDB: fakeIdb, sessionStorage: sessionB, crypto: {} });
    assert.equal(await noCryptoStore.set(key, makeBlob(secretPayload), { context }), false);
    assert.equal(getRawRecords(fakeIdb).length, 0);
  });

  test('[持久化] snapshot-store：24h TTL 过期自动淘汰，LRU 按条数与总字节裁剪', async () => {
    assert.equal(SNAPSHOT_STORE_MAX_ENTRIES, 150);
    assert.equal(SNAPSHOT_STORE_MAX_BYTES, 80 * 1024 * 1024);
    assert.equal(SNAPSHOT_STORE_TTL_MS, 24 * 60 * 60 * 1000);

    const fakeIdb = createFakeIndexedDB();
    let clock = 1_000;
    const context = { origin: 'http://127.0.0.1:47631', projectSlug: 'shop', isPublicReview: false };
    const store = createSnapshotStore({
      indexedDB: fakeIdb,
      now: () => clock,
      maxEntries: 3,
      maxBytes: 25,
    });

    // 写入 b0(10B)、b1(10B)，然后读取 b0 刷新其 lastReadAt，使 b1 成为最久未读。
    await store.set('b0\0v1', makeBlob('0123456789'), { context });
    clock += 100;
    await store.set('b1\0v1', makeBlob('abcdefghij'), { context });
    clock += 100;
    assert.ok(await store.get('b0\0v1', { context }));

    // 再写入 b2(10B) 触发 maxBytes=25（10+10+10=30 > 25）：应淘汰最久未读的 b1，保留 b0 与 b2。
    clock += 100;
    await store.set('b2\0v1', makeBlob('klmnopqrst'), { context });
    assert.equal(await store.get('b1\0v1', { context }), null, '超出字节上限应按 LRU 淘汰最久未读项');
    assert.ok(await store.get('b0\0v1', { context }));
    assert.ok(await store.get('b2\0v1', { context }));

    // 写入超过 maxEntries=3 的短记录（每次 2B）：最老项被淘汰，总数严格 <= 3。
    clock += 100;
    await store.set('b3\0v1', makeBlob('xx'), { context });
    clock += 100;
    await store.set('b4\0v1', makeBlob('yy'), { context });
    assert.ok(getRawRecords(fakeIdb).length <= 3, '条数上限裁剪后记录数 <= maxEntries');

    // 推进时间超过 24h TTL：读取立即返回 null 并自动删除过期记录。
    clock += SNAPSHOT_STORE_TTL_MS + 1;
    assert.equal(await store.get('b4\0v1', { context }), null);
    assert.equal((await store.listBoardStates({ context })).size, 0);
    assert.equal(getRawRecords(fakeIdb).length, 0);
  });

  test('[隔离] snapshot-store：viewerScope 与 authEpoch 严格分桶防串图，登出清空项目 IDB', async () => {
    const fakeIdb = createFakeIndexedDB();
    const session = createMemoryStorage();
    const store = createSnapshotStore({ indexedDB: fakeIdb, sessionStorage: session, now: () => 10_000 });
    const key = 'profile\0v1';

    const ctxViewerA = { origin: 'https://c.example.com', projectSlug: 'p1', isPublicReview: true, viewerScope: 'alice', authEpoch: 0 };
    const ctxViewerB = { origin: 'https://c.example.com', projectSlug: 'p1', isPublicReview: true, viewerScope: 'bob', authEpoch: 0 };
    const ctxEpoch1 = { ...ctxViewerA, authEpoch: 1 };
    const ctxOtherProj = { ...ctxViewerA, projectSlug: 'p2' };

    assert.notEqual(buildPersistentSnapshotId(ctxViewerA, key), buildPersistentSnapshotId(ctxViewerB, key));
    assert.notEqual(buildPersistentSnapshotId(ctxViewerA, key), buildPersistentSnapshotId(ctxEpoch1, key));
    assert.notEqual(buildPersistentSnapshotBucket(ctxViewerA).projectKey, buildPersistentSnapshotBucket(ctxOtherProj).projectKey);

    await store.set(key, makeBlob('alice-data'), { context: ctxViewerA });
    await store.set(key, makeBlob('other-project-data'), { context: ctxOtherProj });

    assert.equal(await store.get(key, { context: ctxViewerB }), null, '不同 viewerScope 严格隔离');
    assert.equal(await store.get(key, { context: ctxEpoch1 }), null, 'authEpoch 递增后旧代际不可读');
    assert.equal(await (await store.get(key, { context: ctxViewerA })).blob.text(), 'alice-data');

    // 清空 p1 项目缓存：仅清 p1，不影响 p2。
    await store.clearProject({ context: ctxViewerA });
    assert.equal(await store.get(key, { context: ctxViewerA }), null);
    assert.equal(await (await store.get(key, { context: ctxOtherProj })).blob.text(), 'other-project-data');
  });
});

describe('snapshot-store 超龄、竞态守卫与实例级控制器（#198）', () => {
  test('[持久化] snapshot-store：超龄判定与 canAdoptHydratedSnapshot 防止 IDB 旧图覆盖新活页截图', () => {
    assert.equal(LOCAL_SNAPSHOT_STALE_MS, 30 * 60 * 1000);
    assert.equal(PUBLIC_SNAPSHOT_STALE_MS, 6 * 60 * 60 * 1000);
    assert.equal(isSnapshotStale(1000, { isPublicReview: false, now: 1000 + LOCAL_SNAPSHOT_STALE_MS }), false);
    assert.equal(isSnapshotStale(1000, { isPublicReview: false, now: 1000 + LOCAL_SNAPSHOT_STALE_MS + 1 }), true);
    assert.equal(isSnapshotStale(1000, { isPublicReview: true, now: 1000 + PUBLIC_SNAPSHOT_STALE_MS }), false);
    assert.equal(isSnapshotStale(1000, { isPublicReview: true, now: 1000 + PUBLIC_SNAPSHOT_STALE_MS + 1 }), true);

    // 正常回填允许采纳。
    assert.equal(canAdoptHydratedSnapshot({
      activeKey: 'b1\u0000v1\u00000\u00000',
      currentActiveKey: 'b1\u0000v1\u00000\u00000',
      hydrateSeq: 1,
      adoptedSeq: 0,
      hasCurrentImage: false,
      cancelled: false,
    }), true);
    // activeCaptureKey 已变化（切参数/失效/换 authEpoch）：拒绝回填。
    assert.equal(canAdoptHydratedSnapshot({
      activeKey: 'b1\u0000v1\u00000\u00000',
      currentActiveKey: 'b1\u0000v2\u00000\u00000',
      hydrateSeq: 1,
      adoptedSeq: 0,
    }), false);
    // 已有更新的活页截图被采纳（adoptedSeq >= hydrateSeq）：绝不旧盖新。
    assert.equal(canAdoptHydratedSnapshot({
      activeKey: 'b1\u0000v1\u00000\u00000',
      currentActiveKey: 'b1\u0000v1\u00000\u00000',
      hydrateSeq: 1,
      adoptedSeq: 2,
    }), false);
    // 组件已卸载或当前已有图像：拒绝覆盖。
    assert.equal(canAdoptHydratedSnapshot({
      activeKey: 'b1\u0000v1\u00000\u00000',
      currentActiveKey: 'b1\u0000v1\u00000\u00000',
      hydrateSeq: 1,
      adoptedSeq: 0,
      hasCurrentImage: true,
    }), false);
    assert.equal(canAdoptHydratedSnapshot({
      activeKey: 'b1\u0000v1\u00000\u00000',
      currentActiveKey: 'b1\u0000v1\u00000\u00000',
      hydrateSeq: 1,
      adoptedSeq: 0,
      cancelled: true,
    }), false);
  });

  test('[隔离] createBoardSnapshotController：实例级 hasSnapshot/hasFreshSnapshot 隔离，bumpAuthEpoch 登出清 IDB', async () => {
    const fakeIdb = createFakeIndexedDB();
    const local = createMemoryStorage();
    const session = createMemoryStorage();
    let clock = 100_000;
    const store = createSnapshotStore({ indexedDB: fakeIdb, sessionStorage: session, now: () => clock });

    const ctrlA = createBoardSnapshotController({
      isPublicReviewRef: { current: false },
      store,
      localStorage: local,
      sessionStorage: session,
      fetchImpl: null,
      now: () => clock,
    });
    const ctrlB = createBoardSnapshotController({
      isPublicReviewRef: { current: false },
      store: createSnapshotStore({ indexedDB: createFakeIndexedDB(), now: () => clock }),
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      fetchImpl: null,
      now: () => clock,
    });

    ctrlA.configureSnapshotStore({ origin: 'http://127.0.0.1:47631', projectSlug: 'shop', isPublicReview: false });
    ctrlA.setSnapshot('home\0v1', 'blob:home', { blob: makeBlob('fresh-home'), capturedAt: clock });

    // 实例级隔离：ctrlA 有快照不影响独立实例 ctrlB。
    assert.equal(ctrlA.hasSnapshot('home'), true);
    assert.equal(ctrlA.hasFreshSnapshot('home', clock), true);
    assert.equal(ctrlB.hasSnapshot('home'), false);

    // 超过 30 分钟后：hasSnapshot 仍为 true（可 0ms 展示旧图），但 hasFreshSnapshot 变为 false（允许静默刷新）。
    clock += LOCAL_SNAPSHOT_STALE_MS + 10;
    assert.equal(ctrlA.hasSnapshot('home'), true);
    assert.equal(ctrlA.hasFreshSnapshot('home', clock), false);

    // 登出清空（clearStore: true）：authEpoch 递增且清空项目 IDB。
    const flushAsync = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    };
    await flushAsync();
    const nextEpoch = ctrlA.bumpAuthEpoch({ clearStore: true });
    assert.equal(nextEpoch, 1);
    assert.equal(ctrlA.snapshotEpoch(), 1);
    assert.equal(ctrlA.hasSnapshot('home'), false);
    await flushAsync();
    assert.equal(getRawRecords(fakeIdb).length, 0);
  });

  test('[鉴权] createBoardSnapshotController：公网 viewerScope 变化自动轮换密钥并清空旧 IDB，401 统一清理（#198）', async () => {
    const fakeIdb = createFakeIndexedDB();
    const session = createMemoryStorage();
    let clock = 200_000;
    const flushAsync = async () => {
      for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
    };

    const storeA = createSnapshotStore({ indexedDB: fakeIdb, sessionStorage: session, now: () => clock });
    const ctrlA = createBoardSnapshotController({
      isPublicReviewRef: { current: true },
      store: storeA,
      sessionStorage: session,
      fetchImpl: null,
      now: () => clock,
    });
    ctrlA.configureSnapshotStore({
      origin: 'https://review.example.com',
      projectSlug: 'demo',
      isPublicReview: true,
      viewerScope: 'aaaa1111bbbb2222',
    });
    ctrlA.setSnapshot('home\0v1', 'blob:home-a', { blob: makeBlob('secret-visitor-a'), capturedAt: clock });
    await flushAsync();
    assert.equal(getRawRecords(fakeIdb).length, 1);
    const keyA = session.getItem('miyoo-snapshot-aes:https://review.example.com\0demo');
    assert.ok(keyA);

    // 同标签页同 viewerScope 刷新：保留密钥并可 0ms 解密恢复。
    const storeReloadSame = createSnapshotStore({ indexedDB: fakeIdb, sessionStorage: session, now: () => clock });
    const ctrlReloadSame = createBoardSnapshotController({
      isPublicReviewRef: { current: true },
      store: storeReloadSame,
      sessionStorage: session,
      fetchImpl: null,
      now: () => clock,
    });
    ctrlReloadSame.configureSnapshotStore({
      origin: 'https://review.example.com',
      projectSlug: 'demo',
      isPublicReview: true,
      viewerScope: 'aaaa1111bbbb2222',
    });
    await flushAsync();
    assert.equal(ctrlReloadSame.hasSnapshot('home'), true);
    assert.equal(session.getItem('miyoo-snapshot-aes:https://review.example.com\0demo'), keyA);

    // 换口令/切新会话（viewerScope 变化）：自动轮换 sessionStorage AES 密钥并清空旧 IDB 记录。
    ctrlReloadSame.configureSnapshotStore({
      origin: 'https://review.example.com',
      projectSlug: 'demo',
      isPublicReview: true,
      viewerScope: 'cccc3333dddd4444',
    });
    await flushAsync();
    assert.equal(session.getItem('miyoo-snapshot-aes:https://review.example.com\0demo'), null);
    assert.equal(ctrlReloadSame.hasSnapshot('home'), false);
    assert.equal(getRawRecords(fakeIdb).length, 0);

    // 新会话落盘后再触发 401/重登统一清理出口 clearProjectPersistentSnapshots：清空密钥与本项目 IDB，不影响他项目。
    ctrlReloadSame.setSnapshot('home\0v1', 'blob:home-b', { blob: makeBlob('secret-visitor-b'), capturedAt: clock });
    await storeReloadSame.set('other\0v1', makeBlob('other-project'), {
      context: { origin: 'https://review.example.com', projectSlug: 'other', isPublicReview: true, viewerScope: 'eeee5555ffff6666' },
    });
    await flushAsync();
    assert.equal(getRawRecords(fakeIdb).length, 2);

    await clearProjectPersistentSnapshots({
      origin: 'https://review.example.com',
      projectSlug: 'demo',
      isPublicReview: true,
      sessionStorage: session,
      indexedDB: fakeIdb,
    });
    assert.equal(session.getItem('miyoo-snapshot-aes:https://review.example.com\0demo'), null);
    assert.equal(session.getItem('miyoo-snapshot-viewer-scope:https://review.example.com\0demo'), null);
    assert.equal(getRawRecords(fakeIdb).length, 1);
    assert.equal(getRawRecords(fakeIdb)[0].projectKey, 'https://review.example.com\0other');
  });
});
