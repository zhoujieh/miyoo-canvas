import test from 'node:test';
import assert from 'node:assert/strict';
import { clamp, getSafeStorage, sameJson } from '../../src/canvas/shared-utils.mjs';

test('[业务] shared-utils：sameJson 保持 JSON.stringify 相等语义', () => {
  assert.equal(sameJson({ a: 1, b: [2, 3] }, { a: 1, b: [2, 3] }), true);
  assert.equal(sameJson({ a: 1, b: 2 }, { b: 2, a: 1 }), false);
  assert.equal(sameJson(null, undefined), false);
});

test('[业务] shared-utils：getSafeStorage 在无 window 或受限环境安全回退 undefined', () => {
  assert.equal(getSafeStorage('local'), undefined);
  assert.equal(getSafeStorage('session'), undefined);
});

test('[业务] shared-utils：clamp 按 [min, max] 闭区间夹紧数值', () => {
  assert.equal(clamp(-5, 0, 100), 0);
  assert.equal(clamp(42, 0, 100), 42);
  assert.equal(clamp(150, 0, 100), 100);
});
