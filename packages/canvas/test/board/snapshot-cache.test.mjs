import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSnapshotCache } from '../../src/board/snapshot-cache.mjs';

test('[撤销] 超过 96 条上限淘汰时不撤销仍在显示的 URL，释放后再回收', () => {
  const revoked = [];
  const cache = createSnapshotCache({ limit: 3, revoke: url => revoked.push(url) });
  cache.set('k1', 'blob:1');
  cache.retain('blob:1');
  cache.set('k2', 'blob:2');
  cache.set('k3', 'blob:3');
  cache.set('k4', 'blob:4');
  // k1 仍在显示（已 retain），应越过 k1 淘汰未被引用的 k2。
  assert.equal(cache.get('k1'), 'blob:1');
  assert.equal(cache.get('k2'), null);
  assert.deepEqual(revoked, ['blob:2']);

  // 通过 deleteByPrefix 删除正在显示的 k1 时，也不能立即 revoke。
  assert.equal(cache.deleteByPrefix('k1'), true);
  assert.equal(cache.get('k1'), null);
  assert.deepEqual(revoked, ['blob:2']);

  // 组件卸载释放后，才真正 revoke blob:1。
  cache.release('blob:1');
  assert.deepEqual(revoked, ['blob:2', 'blob:1']);
});

test('[业务] 所有缓存项均在显示时不会误撤旧图，释放后自动裁剪回上限', () => {
  const revoked = [];
  const cache = createSnapshotCache({ limit: 2, revoke: url => revoked.push(url) });
  cache.set('a', 'blob:a');
  cache.set('b', 'blob:b');
  cache.retain('blob:a');
  cache.retain('blob:b');
  cache.set('c', 'blob:c');
  assert.equal(cache.size, 3);
  assert.deepEqual(revoked, []);

  cache.release('blob:a');
  assert.equal(cache.size, 2);
  assert.deepEqual(revoked, ['blob:a']);
});

test('[隔离] snapshot-cache：实例级 hasBoard 互不耦合，clear 后立即归零（#198）', () => {
  const cacheA = createSnapshotCache({ revoke() {} });
  const cacheB = createSnapshotCache({ revoke() {} });
  cacheA.set('home\0v1', 'blob:home');
  assert.equal(cacheA.hasBoard('home'), true);
  assert.equal(cacheB.hasBoard('home'), false);
  cacheA.deleteByPrefix('home\0');
  assert.equal(cacheA.hasBoard('home'), false);
  cacheA.set('detail\0v1', 'blob:detail');
  cacheA.clear();
  assert.equal(cacheA.hasBoard('detail'), false);
});
