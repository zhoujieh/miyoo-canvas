import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createExternalFetchCache } from '../src/domains/proxy-snapshot/external-fetch-cache.mjs';
import { SnapshotFetchError } from '../src/domains/proxy-snapshot/safe-fetch.mjs';

const result = (text, mime = 'text/css') => ({ kind: 'resource', mime, body: Buffer.from(text) });

test('[代理] external-fetch-cache：同键重复读取与过期 → 期内命中缓存，过期后重新回源（#210）', async () => {
  let now = 1_000;
  let calls = 0;
  const cache = createExternalFetchCache({ ttlMs: 100, now: () => now });
  const run = async () => result('v' + ++calls);
  assert.equal((await cache.getOrFetch('css\nhttp://a/x.css', run)).body.toString(), 'v1');
  assert.equal((await cache.getOrFetch('css\nhttp://a/x.css', run)).body.toString(), 'v1');
  now += 99;
  assert.equal((await cache.getOrFetch('css\nhttp://a/x.css', run)).body.toString(), 'v1');
  now += 1;
  assert.equal((await cache.getOrFetch('css\nhttp://a/x.css', run)).body.toString(), 'v2');
  assert.equal(calls, 2);
});

test('[代理] external-fetch-cache：超出容量上限 → 按最近最少使用顺序淘汰旧项（#210）', async () => {
  const cache = createExternalFetchCache({ maxEntries: 2, maxBytes: 8 });
  const put = (key, text) => cache.getOrFetch(key, async () => result(text));
  await put('a', 'aaa');
  await put('b', 'bbb');
  await cache.getOrFetch('a', async () => assert.fail('a 应命中'));
  await put('c', 'ccc');
  assert.deepEqual(cache.stats(), { bytes: 6, entries: 2, inflight: 0 });
  let refetched = false;
  await cache.getOrFetch('b', async () => { refetched = true; return result('bbb'); });
  assert.equal(refetched, true, 'b 最久未用，应已被淘汰');
  await put('huge', '123456789');
  assert.ok(cache.stats().bytes <= 8, '单项超过总字节上限时不入缓存');
  cache.clear();
  assert.deepEqual(cache.stats(), { bytes: 0, entries: 0, inflight: 0 });
});

test('[代理] external-fetch-cache：回源失败 → 不写入缓存，下次请求重新回源（#210）', async () => {
  const cache = createExternalFetchCache();
  let calls = 0;
  const run = async () => {
    if (++calls === 1) throw new SnapshotFetchError(502, '失败');
    return result('ok');
  };
  await assert.rejects(cache.getOrFetch('k', run), error => error.status === 502);
  assert.equal((await cache.getOrFetch('k', run)).body.toString(), 'ok');
  assert.equal(calls, 2);
});

test('[代理] external-fetch-cache：并发同键请求 → 在途合并，领头取消后自动重试（#210）', async () => {
  const cache = createExternalFetchCache();
  let calls = 0;
  let releaseLeader;
  const leader = cache.getOrFetch('k', () => new Promise((_resolve, reject) => {
    calls++;
    releaseLeader = () => reject(new SnapshotFetchError(499, '请求已取消'));
  }));
  const follower = cache.getOrFetch('k', async () => { calls++; return result('mine'); });
  assert.equal(cache.stats().inflight, 1);
  releaseLeader();
  await assert.rejects(leader, error => error.status === 499);
  assert.equal((await follower).body.toString(), 'mine');
  assert.equal(calls, 2);

  let merged = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const run = async () => { merged++; await gate; return result('shared'); };
  const pair = Promise.all([cache.getOrFetch('m', run), cache.getOrFetch('m', run)]);
  release();
  assert.deepEqual((await pair).map(item => item.body.toString()), ['shared', 'shared']);
  assert.equal(merged, 1);
});
